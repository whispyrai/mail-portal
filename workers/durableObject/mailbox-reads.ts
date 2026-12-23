import { mailboxDisplayName } from "../lib/mailbox.ts";
import { readConversationLedger } from "./conversation-ledger.ts";
import { DurableObject } from "cloudflare:workers";
import { warmArrivalDraft } from "../lib/ai/prepare-draft.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";
import { apply, changedBy, settleQueued } from "./commands.ts";
import { appendEvent, eventsOfBatch, readAdminActivity, sentBy } from "./events.ts";
import { junkReasonSql, messagesOfListSql } from "./lists.ts";
import { readLists, type ListAnswer, type ListRequest } from "./list-engine.ts";
import { locationOf, messageNamedBy, stateOf } from "./state.ts";
import { type Owed, type Place } from "../../shared/conversation-state.ts";
import { readOwnSentWriting } from "../lib/ai/writing.ts";
import { signatureSamplesSql } from "../lib/mailbox-signature-settings.ts";
import { messageTrust } from "../../shared/message-classification.ts";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { eq, and, or, asc, desc, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders, InternalFolders, placeOfList } from "../../shared/folders";
import { type Env } from "../types";
import { migrateMailbox, restoreMailbox } from "./migrate-mailbox.ts";
import { linkResend, syncCampaign } from "./operations.ts";

const OPERATIONS_CARRIED_KEY = "operations:carried";
const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
import { htmlToSnippet } from "../lib/push/payload";
import { type ConversationListRow } from "../../shared/conversation";
import { hasAttachmentsSql, SNIPPET_LENGTH, snippetSourceSql } from "../lib/list-projection";
import { type ActivityActor } from "../lib/activity";
import { type PresenceEntry } from "../../shared/mailbox-change-feed.ts";
import { createAutomationRulesModule } from "../lib/automation-rules/index.ts";
import { type SemanticIndexReadiness } from "../lib/semantic-index.ts";
import { MAILBOX_ID_KEY, PREPARED_REPLY_GAP_MS, ALLOWED_SORT_COLUMNS, type SortColumn, SORT_COLUMN_MAP, type GetEmailsOptions, type BulkJob } from "./mailbox-support.ts";
import type { MailboxAlarms } from "./mailbox-alarms.ts";
import type { MailboxInbound } from "./mailbox-inbound.ts";
import type { MailboxArrivals } from "./mailbox-arrivals.ts";
import type { MailboxFeedImports } from "./mailbox-feed-imports.ts";
import type { MailboxDraftCleanup } from "./mailbox-draft-cleanup.ts";
import type { MailboxCreate } from "./mailbox-create.ts";
import type { MailboxOutboundRecovery } from "./mailbox-outbound-recovery.ts";
import type { MailboxBulk } from "./mailbox-bulk.ts";

export abstract class MailboxReads extends DurableObject<Env> {
  protected abstract _scheduleAlarmAt(...args: Parameters<MailboxAlarms["_scheduleAlarmAt"]>): ReturnType<MailboxAlarms["_scheduleAlarmAt"]>;
  protected abstract _selfHealCleanupAlarm(...args: Parameters<MailboxAlarms["_selfHealCleanupAlarm"]>): ReturnType<MailboxAlarms["_selfHealCleanupAlarm"]>;
  protected abstract _isDuplicateDelivery(...args: Parameters<MailboxInbound["_isDuplicateDelivery"]>): ReturnType<MailboxInbound["_isDuplicateDelivery"]>;
  abstract resolveCanonicalThreadId(...args: Parameters<MailboxArrivals["resolveCanonicalThreadId"]>): ReturnType<MailboxArrivals["resolveCanonicalThreadId"]>;
  protected abstract _recordActivity(...args: Parameters<MailboxFeedImports["_recordActivity"]>): ReturnType<MailboxFeedImports["_recordActivity"]>;
  protected abstract _nextDraftSaveCleanupAt(...args: Parameters<MailboxDraftCleanup["_nextDraftSaveCleanupAt"]>): ReturnType<MailboxDraftCleanup["_nextDraftSaveCleanupAt"]>;
  protected abstract _nextDraftSaveClaimExpiryAt(...args: Parameters<MailboxDraftCleanup["_nextDraftSaveClaimExpiryAt"]>): ReturnType<MailboxDraftCleanup["_nextDraftSaveClaimExpiryAt"]>;
  protected abstract _consumeDraftVersionSync(...args: Parameters<MailboxDraftCleanup["_consumeDraftVersionSync"]>): ReturnType<MailboxDraftCleanup["_consumeDraftVersionSync"]>;
  protected abstract _recordActivityOnce(...args: Parameters<MailboxFeedImports["_recordActivityOnce"]>): ReturnType<MailboxFeedImports["_recordActivityOnce"]>;
  abstract createEmail(...args: Parameters<MailboxCreate["createEmail"]>): ReturnType<MailboxCreate["createEmail"]>;
  protected abstract _ensureOutboundAlarm(...args: Parameters<MailboxAlarms["_ensureOutboundAlarm"]>): ReturnType<MailboxAlarms["_ensureOutboundAlarm"]>;
  protected abstract _recoverCancelledOutboundSnapshot(...args: Parameters<MailboxOutboundRecovery["_recoverCancelledOutboundSnapshot"]>): ReturnType<MailboxOutboundRecovery["_recoverCancelledOutboundSnapshot"]>;
  protected abstract _moveAcceptedOutboundToSent(...args: Parameters<MailboxAlarms["_moveAcceptedOutboundToSent"]>): ReturnType<MailboxAlarms["_moveAcceptedOutboundToSent"]>;
  protected abstract _parkOutboundAcceptanceRecovery(...args: Parameters<MailboxAlarms["_parkOutboundAcceptanceRecovery"]>): ReturnType<MailboxAlarms["_parkOutboundAcceptanceRecovery"]>;
  protected abstract _consumeAcceptedSourceDraft(...args: Parameters<MailboxAlarms["_consumeAcceptedSourceDraft"]>): ReturnType<MailboxAlarms["_consumeAcceptedSourceDraft"]>;
  protected abstract _ensureBulkMaintenanceAlarm(...args: Parameters<MailboxBulk["_ensureBulkMaintenanceAlarm"]>): ReturnType<MailboxBulk["_ensureBulkMaintenanceAlarm"]>;
  db: ReturnType<typeof drizzle>;
  protected _semanticPreparation: Promise<SemanticIndexReadiness> | null = null;
  /** Who has which conversation open, kept in memory: it is only true for the next heartbeat. */
  protected _presence = new Map<string, PresenceEntry & { until: number }>();

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.db = drizzle(this.ctx.storage, { schema });
    void this.ctx.blockConcurrencyWhile(async () => {
      await migrateMailbox(this.ctx, this.env);
      this._carryIntoOperations();
      if (this.ctx.id.name) this._rememberAddress(this.ctx.id.name);
      // A reply left to prepare (queued on upgrade, or cut short when this object last stopped) resumes on wake.
      if (this.ctx.storage.sql.exec("SELECT 1 FROM prepared_reply_queue LIMIT 1").toArray().length) {
        await this._scheduleAlarmAt(Date.now() + PREPARED_REPLY_GAP_MS);
      }
      // After an upgrade, the messages still to understand are worked through by the alarm, a chunk at a time.
      if (this.ctx.storage.sql.exec("SELECT 1 FROM message_understanding_backfill LIMIT 1").toArray().length) {
        await this._scheduleAlarmAt(Date.now() + 50);
      }
      if (this.ctx.storage.sql.exec("SELECT 1 FROM message_classification_queue LIMIT 1").toArray().length) {
        await this._scheduleAlarmAt(Date.now() + 1_000);
      }
    });
  }

  /** Puts this mailbox back to how it was before this release's migrations ran (migrate-mailbox.ts). */
  async restoreBeforeMigrations(by: string): Promise<boolean> {
    return restoreMailbox(this.ctx, this.env, by);
  }

  /**
   * Once, after 60_operations: what the mailbox kept outside SQL becomes operation rows. A Fix-and-resend link held in
   * KV becomes the failed send's link, and a campaign still in KV gets its operation.
   */
  protected _carryIntoOperations() {
    const kv = this.ctx.storage.kv;
    if (kv.get(OPERATIONS_CARRIED_KEY)) return;
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      for (const [key, resendId] of kv.list<string>({ prefix: "outbound:correction:" })) {
        const failed = sql.exec<{ id: string }>("SELECT id FROM outbound_deliveries WHERE email_id = ?", key.slice("outbound:correction:".length)).toArray()[0];
        if (failed) linkResend(sql, failed.id, resendId);
        kv.delete(key);
      }
      for (const [, job] of kv.list<BulkJob>({ prefix: "bulk:job:" })) syncCampaign(sql, job);
      kv.put(OPERATIONS_CARRIED_KEY, true);
    });
  }

  /**
   * This mailbox's address. An alarm may wake the object without the name it is reached by (and older runtimes never
   * give it), so the address is kept once a caller names it.
   */
  protected get _address(): string | undefined {
    return this.ctx.id.name ?? this.ctx.storage.kv.get<string>(MAILBOX_ID_KEY);
  }

  protected get _mailboxId() {
    return this._address ?? this.ctx.id.toString();
  }

  protected _rememberAddress(address: string) {
    if (this.ctx.storage.kv.get(MAILBOX_ID_KEY) !== address) this.ctx.storage.kv.put(MAILBOX_ID_KEY, address);
  }

  protected _preparingReply = false;

  /**
   * Prepares the newest queued reply, one at a time, beside the alarm rather than inside it: the draft reads this
   * mailbox through short calls of its own and waits on the model outside them, so the person's own requests here
   * (a send, a move) are served between those calls.
   */
  protected _prepareNextReply() {
    if (this._preparingReply) return;
    const sql = this.ctx.storage.sql;
    const next = sql.exec<{ conversation_id: string; email_id: string }>(
      "SELECT conversation_id, email_id FROM prepared_reply_queue ORDER BY queued_at DESC LIMIT 1").toArray()[0];
    const mailboxId = this._address;
    if (!next || !mailboxId) return;
    this._preparingReply = true;
    this.ctx.waitUntil(warmArrivalDraft(this.env, mailboxId, next.conversation_id, next.email_id,
      (work) => this.ctx.waitUntil(work.catch(() => undefined)))
      .catch((error) => console.error("[prepared-reply] draft failed", { mailboxId, error: error instanceof Error ? error.message : String(error) }))
      .finally(async () => {
        this._preparingReply = false;
        sql.exec("DELETE FROM prepared_reply_queue WHERE conversation_id = ? AND email_id = ?", next.conversation_id, next.email_id);
        if (sql.exec("SELECT 1 FROM prepared_reply_queue LIMIT 1").toArray().length) {
          await this._scheduleAlarmAt(Date.now() + PREPARED_REPLY_GAP_MS);
        }
      }));
  }

  protected headR2Object(r2Key: string): Promise<R2Object | null> {
    return this.env.BUCKET.head(r2Key);
  }

  protected _automationRules() {
    return createAutomationRulesModule({
      storage: {
        sql: this.ctx.storage.sql,
        transactionSync: (run) => this.ctx.storage.transactionSync(run),
      },
    });
  }

  // ── Email CRUD (Drizzle) ───────────────────────────────────────
  async getEmails(options: GetEmailsOptions = {}) {
    await this._selfHealCleanupAlarm();
    this._settle();
    const {
      folder,
      thread_id,
      page = 1,
      limit: rawLimit = 25,
      sortColumn: rawSortColumn = "date",
      sortDirection = "DESC",
      viewer,
    } = options;

    // Cap pagination limit to prevent unbounded queries
    const limit = Math.min(Math.max(rawLimit, 1), 100);

    const sortColumn: SortColumn = ALLOWED_SORT_COLUMNS.includes(
      rawSortColumn as SortColumn,
    )
      ? rawSortColumn
      : "date";

    const offset = (page - 1) * limit;

    const conditions: SQL[] = [
      sql`${schema.emails.folder_id} <> ${InternalFolders.RETIRED_OUTBOUND}`,
    ];
    if (folder) conditions.push(sql.raw(messagesOfListSql("emails", folder)));
    if (thread_id) {
      conditions.push(eq(schema.emails.thread_id, thread_id));
    }
    if (viewer) conditions.push(sql.raw(`NOT ${draftOfAnotherSql("emails", quoted(viewer))}`));

    const orderCol = SORT_COLUMN_MAP[sortColumn];
    const orderDir = sortDirection === "ASC" ? asc(orderCol) : desc(orderCol);

    const result = this.db
      .select({
        id: schema.emails.id,
        subject: schema.emails.subject,
        sender: schema.emails.sender,
        sender_name: schema.emails.sender_name,
        recipient: schema.emails.recipient,
        cc: schema.emails.cc,
        bcc: schema.emails.bcc,
        date: schema.emails.date,
        read: schema.emails.read,
        in_reply_to: schema.emails.in_reply_to,
        email_references: schema.emails.email_references,
        thread_id: schema.emails.thread_id,
        folder_id: schema.emails.folder_id,
        snippet: sql<string>`${sql.raw(snippetSourceSql("emails"))}`,
        has_attachments: sql<number>`${sql.raw(hasAttachmentsSql("emails"))}`,
      })
      .from(schema.emails)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(orderDir)
      .limit(limit)
      .offset(offset)
      .all();

    return result.map((email) => ({
      ...email,
      read: !!email.read,
      has_attachments: !!email.has_attachments,
      snippet: htmlToSnippet(email.snippet, SNIPPET_LENGTH),
    }));
  }

  /**
   * Count total emails matching the given filters (for pagination).
   */
  async countEmails(
    options: { folder?: string; thread_id?: string; viewer?: string } = {},
  ) {
    this._settle();
    const { folder, thread_id, viewer } = options;
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (folder) conditions.push(messagesOfListSql("emails", folder));

    if (thread_id) {
      conditions.push(`thread_id = ?${params.length + 1}`);
      params.push(thread_id);
    }

    if (viewer) conditions.push(`NOT ${draftOfAnotherSql("emails", quoted(viewer))}`);
    conditions.unshift(`folder_id <> '${InternalFolders.RETIRED_OUTBOUND}'`);
    const where =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const row = [
      ...this.ctx.storage.sql.exec(
        `SELECT COUNT(*) as total FROM emails ${where}`,
        ...params,
      ),
    ][0] as { total: number } | undefined;

    return row?.total ?? 0;
  }

  // ── Lists (list-engine.ts): every list a person reads, by its spec ──
  /** Settle what triggers queued (a send's status, a bounce, a label, a notice that ran out) before anything reads conversations. */
  protected _settle() {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM conversation_settle_queue LIMIT 1").toArray().length) {
      this.ctx.storage.transactionSync(() => settleQueued(sql));
    }
  }

  /**
   * Pages of this mailbox's lists, in one read: rows after a position, or its copies of messages another mailbox lists.
   * `mailboxId` also tells the mailbox its own address, for the work its alarms do.
   */
  async readLists(mailboxId: string, requests: ListRequest[]): Promise<ListAnswer[]> {
    this._rememberAddress(mailboxId);
    await this._selfHealCleanupAlarm();
    this._settle();
    return readLists(this.ctx.storage.sql, requests).map((answer) => answer.kind !== "rows" ? answer : {
      ...answer,
      rows: answer.rows.map((row) => {
        if (!row.bulk_job_id) return row;
        // A campaign reads as one row under its subject; how far it has gone is its operation's.
        const id = String(row.bulk_job_id);
        const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${id}`);
        const subject = this.ctx.storage.kv.get<string>(`bulk:sent-subject:${id}`) ?? job?.displaySubject ?? job?.subject;
        return subject ? { ...row, subject } : row;
      }),
    });
  }

  /**
   * Block a sender, for good, as one batch the caller names: their conversations in the Inbox go to Junk. Null undoes
   * the batch, and what was decided about them before it stands again. Who owes the next move follows the decision.
   */
  async decideSender(address: string, decision: "blocked" | null, batch: string, actor: ActivityActor) {
    const sql = this.ctx.storage.sql;
    const at = new Date().toISOString();
    const conversations = this.ctx.storage.transactionSync(() => {
      settleQueued(sql);
      const before = decision
        ? sql.exec<{ decision: string }>("SELECT decision FROM sender_decisions WHERE address = ?", address).toArray()[0]?.decision ?? null
        : eventsOfBatch(sql, batch).find((event) => event.command.kind === "sender")?.command.before ?? null;
      const stands = decision ?? before;
      if (stands) {
        sql.exec(`INSERT INTO sender_decisions (address, decision, decided_at) VALUES (?1, ?2, ?3)
          ON CONFLICT(address) DO UPDATE SET decision = excluded.decision, decided_at = excluded.decided_at`, address, stands as string, at);
      } else sql.exec("DELETE FROM sender_decisions WHERE address = ?", address);
      appendEvent(sql, {
        conversationId: null, batch, kind: "team", actor, emailId: null, command: { kind: "sender", address, decision, before },
        before: null, after: null, inverse: null, undoes: null, at,
      });
      const theirs = sql.exec<{ id: string }>(
        `SELECT DISTINCT COALESCE(thread_id, id) AS id FROM emails WHERE folder_id = '${Folders.INBOX}' AND sender = ? COLLATE NOCASE`, address,
      ).toArray().map((row) => row.id);
      const moved = decision
        ? apply(sql, { actor, command: { kind: "place", place: "junk" }, batch, at, conversationIds: theirs.filter((id) => stateOf(sql, id)?.place === "inbox") })
        : apply(sql, { actor, command: { kind: "undo", batch }, conversationIds: [], batch: crypto.randomUUID(), at });
      return [...changedBy(moved), ...changedBy(apply(sql, { actor, command: { kind: "settle", reason: "sender" }, conversationIds: theirs, batch, at }))];
    });
    return { batch, conversations };
  }

  /** The Brief's one line, kept on the conversation for its row; it stands until a newer message arrives. */
  async setBriefLine(conversationId: string, latestId: string, text: string) {
    this.ctx.storage.sql.exec("UPDATE conversations SET brief_line = ?, brief_line_email_id = latest_email_id WHERE id = ? AND latest_email_id = ?", text.slice(0, 300), conversationId, latestId);
  }

  // ── Single email operations (Drizzle) ──────────────────────────
  /** Whether the mailbox holds this delivery: stored, or acknowledged as a redelivery of a stored copy. */
  async hasEmail(id: string): Promise<boolean> {
    return (
      Boolean(
        this.db
          .select({ id: schema.emails.id })
          .from(schema.emails)
          .where(eq(schema.emails.id, id))
          .get(),
      ) || this._isDuplicateDelivery(id)
    );
  }

  protected _externalBodyParts(emailId: string) {
    return this.db
      .select({
        id: schema.emailBodyObjects.id,
        partIndex: schema.emailBodyObjects.part_index,
        contentType: schema.emailBodyObjects.content_type,
        charset: schema.emailBodyObjects.charset,
        byteLength: schema.emailBodyObjects.byte_length,
      })
      .from(schema.emailBodyObjects)
      .where(eq(schema.emailBodyObjects.email_id, emailId))
      .orderBy(asc(schema.emailBodyObjects.part_index))
      .all();
  }

  async signatureSamples(address: string, ownerUserId: string | null) {
    return this.ctx.storage.sql.exec<{
      id: string; threadId: string; subject: string; recipients: string; body: string;
    }>(signatureSamplesSql, address, ownerUserId).toArray();
  }

  async getOwnSentWriting(userId: string) {
    return readOwnSentWriting(this.ctx.storage.sql, userId);
  }

  /** What these administrators did in this mailbox, newest first, read from the event log (events.ts). */
  async listAdminMailboxActivity(actorIds: string[], before: string | null, limit: number, ownerId: string | null = null) {
    return readAdminActivity(this.ctx.storage.sql, actorIds, ownerId, before, Math.min(Math.max(limit, 1), 200));
  }

  /** A change an administrator made for this mailbox outside its conversations (a teammate added, a password set). */
  async recordTeamEvent(action: string, actor: ActivityActor) {
    appendEvent(this.ctx.storage.sql, {
      conversationId: null, batch: crypto.randomUUID(), kind: "team", actor, emailId: null, command: { kind: "team", action },
      before: null, after: null, inverse: null, undoes: null, at: new Date().toISOString(),
    });
  }

  /**
   * A reply a teammate sent as themselves from this mailbox's conversation. It reads here as our answer at once: it
   * arrives as theirs (the event names who replied) and the conversation's owed follows it; Undo takes it back.
   */
  async recordTeammateReply(reply: { id: string; subject: string; sender: string; senderName: string | null; recipient: string; cc: string | null; bcc: string | null; body: string; inReplyTo: string | null; references: string[]; date: string }, actor: ActivityActor) {
    const threadId = await this.resolveCanonicalThreadId([...reply.references, ...(reply.inReplyTo ? [reply.inReplyTo] : [])]) ?? reply.id;
    this.ctx.storage.transactionSync(() => {
      const inserted = this.db.insert(schema.emails).values({
        id: reply.id, folder_id: Folders.SENT, subject: reply.subject, sender: reply.sender, sender_name: reply.senderName,
        recipient: reply.recipient, cc: reply.cc, bcc: reply.bcc, date: reply.date, read: 1, body: reply.body,
        in_reply_to: reply.inReplyTo, email_references: reply.references.length ? JSON.stringify(reply.references) : null, thread_id: threadId,
      }).onConflictDoNothing().returning({ id: schema.emails.id }).all();
      if (inserted.length) {
        apply(this.ctx.storage.sql, { actor, command: { kind: "arrive", emailId: reply.id, arrival: "sent" }, conversationIds: [threadId], at: reply.date });
      }
    });
  }

  /** Undo of a teammate's reply: it leaves the conversation, which settles as if it had not been sent. Its arrival stays in the log. */
  async removeTeammateReply(id: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE emails SET folder_id = ? WHERE id = ? AND folder_id = ?", InternalFolders.RETIRED_OUTBOUND, id, Folders.SENT);
      settleQueued(this.ctx.storage.sql);
    });
  }

  /** Where a send from this mailbox was also recorded as a reply, so Undo can take it back there too. */
  async noteTeammateReplyCopy(deliveryId: string, threadMailboxId: string) {
    this.ctx.storage.kv.put(`teammate-reply-copy:${deliveryId}`, threadMailboxId);
  }

  async teammateReplyCopy(deliveryId: string) {
    return this.ctx.storage.kv.get<string>(`teammate-reply-copy:${deliveryId}`) ?? null;
  }

  /** A message, or given a conversation id (what links carry), the conversation's newest message; `viewer` never reads a teammate's unsent draft. */
  async getEmail(requested: string, viewer?: string) {
    await this._selfHealCleanupAlarm();
    this._settle();
    const id = messageNamedBy(this.ctx.storage.sql, requested) ?? requested;
    const email = this.db
      .select()
      .from(schema.emails)
      .where(
        and(
          eq(schema.emails.id, id),
          sql`${schema.emails.folder_id} <> ${InternalFolders.RETIRED_OUTBOUND}`,
          viewer ? sql.raw(`NOT ${draftOfAnotherSql("emails", quoted(viewer))}`) : undefined,
        ),
      )
      .get();

    if (!email) return null;

    const emailAttachments = this.db
      .select({
        id: schema.attachments.id,
        email_id: schema.attachments.email_id,
        filename: schema.attachments.filename,
        mimetype: schema.attachments.mimetype,
        size: schema.attachments.size,
        content_id: schema.attachments.content_id,
        disposition: schema.attachments.disposition,
      })
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, id))
      .all();

    const externalBodyParts = this._externalBodyParts(id);
    const conversationId = email.thread_id ?? email.id;
    const state = this.ctx.storage.sql.exec<{ place: Place; owed: Owed; seq: number; junk_reason: "reported" | "blocked" | "junk" | null }>(
      `SELECT st.place, st.owed, st.seq, CASE WHEN st.place = 'junk' THEN ${junkReasonSql("st.conversation_id", "?2")} END AS junk_reason
       FROM conversation_state st WHERE st.conversation_id = ?1`, conversationId, email.sender).toArray()[0];
    return {
      ...email,
      conversation_id: conversationId,
      place: state?.place ?? null,
      owed: state?.owed ?? null,
      state_seq: state?.seq ?? null,
      sender_trust: messageTrust({ ...email, place: state?.place, junk_reason: state?.junk_reason }),
      read: !!email.read,
      attachments: emailAttachments,
      external_body_parts: externalBodyParts,
      body_external: externalBodyParts.length > 0,
    };
  }

  async getEmailLocation(id: string) {
    if (!id || id.length > 300) return null;
    return locationOf(this.ctx.storage.sql, id);
  }

  /**
   * What this mailbox already knows about each address, for a bulk first line: the latest conversation with that
   * person, or else with someone at the same company domain. An address with neither gets nothing.
   */
  async bulkRecipientHistory(recipients: string[]) {
    return Promise.all(recipients.map(async (email) => {
      const match = this.ctx.storage.sql.exec<{ conversation: string }>(
        `SELECT p.conversation_id AS conversation
         FROM mail_people mp JOIN mail_message_participants p ON p.person_id = mp.id
         WHERE mp.address = ?1
         ORDER BY p.role = 'from' DESC, p.occurred_at DESC LIMIT 1`, email.toLowerCase()).toArray()[0];
      if (!match) return { email, rows: [], ledger: null };
      const rows = (await this.getThreadWritingRows(match.conversation)).slice(-6);
      return { email, rows, ledger: await this.getConversationLedger(match.conversation) };
    }));
  }

  async getConversationLedger(id: string) {
    this._settle();
    const ledger = readConversationLedger(this.ctx.storage.sql, id, this._address);
    if (!ledger) return null;
    const latestAuthor = [...ledger.ours].reverse().find((party) => party.actorId);
    const user = latestAuthor?.actorId ? await this.env.DB.prepare("SELECT email, mailbox_address FROM users WHERE id = ?")
      .bind(latestAuthor.actorId).first<{ email: string; mailbox_address: string }>() : null;
    const rosterAddress = user?.mailbox_address ?? latestAuthor?.address ?? ledger.mailbox;
    const rosterName = rosterAddress ? await mailboxDisplayName(this.env, rosterAddress) : null;
    return { ...ledger, rosterName: rosterName ?? latestAuthor?.name ?? ledger.rosterName };
  }

  async getThreadWritingRows(id: string) {
    return this.ctx.storage.sql.exec<{
      id: string; sender: string | null; sender_name: string | null; recipient: string | null;
      subject: string | null; body: string | null; date: string; folder_id: string; place: string | null;
      raw_headers: string | null; classification: string | null; sent_by: string | null; body_external: number;
    }>(`
      WITH conversation(id) AS (
        SELECT COALESCE((SELECT COALESCE(thread_id, id) FROM emails WHERE id = ?1), ?1)
      )
      SELECT e.id, e.sender, e.sender_name, e.recipient, e.subject, substr(e.body, 1, 14000) AS body,
             e.date, e.folder_id, (SELECT s.place FROM conversation_state s WHERE s.conversation_id = c.id) AS place,
             e.raw_headers, e.classification,
             (SELECT d.actor_id FROM outbound_deliveries d WHERE d.email_id = e.id AND d.actor_kind = 'user') AS sent_by,
             EXISTS(SELECT 1 FROM email_body_objects p WHERE p.email_id = e.id) AS body_external
      FROM emails e, conversation c
      WHERE (e.thread_id = c.id OR (e.id = c.id AND e.thread_id IS NULL))
        AND e.folder_id NOT IN ('draft', 'outbox', ?2)
      ORDER BY e.date, e.id
    `, id, InternalFolders.RETIRED_OUTBOUND).toArray().map((row) => ({
      ...row,
      body_external: !!row.body_external,
      // A teammate's reply copied in from their own mailbox has no delivery here; its record says who wrote it.
      sent_by: row.sent_by ?? this.ctx.storage.kv.get<{ by?: string }>(`teammate-reply:${row.id}`)?.by ?? null,
    }));
  }

  /** The conversation's messages with their attachments, in batched queries; given a `viewer`, without the drafts other people are writing in it. */
  async getThreadEmails(threadId: string, viewer?: string) {
    this._settle();
    const emailRows = [
      ...this.ctx.storage.sql.exec(
        // A link may name one message of the conversation instead of the conversation; it opens the whole conversation.
        `WITH conversation(id) AS (
				   SELECT CASE WHEN EXISTS (SELECT 1 FROM emails WHERE thread_id = ?1) THEN ?1
				          ELSE COALESCE((SELECT COALESCE(thread_id, id) FROM emails WHERE id = ?1), ?1) END
				 )
				 SELECT e.*, s.place, s.owed, s.seq AS state_seq, CASE WHEN s.place = 'junk' THEN ${junkReasonSql("c.id", "e.sender")} END AS junk_reason
				 FROM emails e JOIN conversation c LEFT JOIN conversation_state s ON s.conversation_id = c.id
				 WHERE (e.thread_id = c.id OR (e.id = c.id AND e.thread_id IS NULL)) AND e.folder_id <> ?2
				   AND NOT ${draftOfAnotherSql("e", "?3")}
				 ORDER BY e.date ASC`,
        threadId,
        InternalFolders.RETIRED_OUTBOUND,
        viewer ?? null,
      ),
    ] as any[];

    if (emailRows.length === 0) return [];

    const emailIds = emailRows.map((e) => e.id as string);
    const senders = sentBy(this.ctx.storage.sql, emailIds);

    const batches = Array.from({ length: Math.ceil(emailIds.length / 90) }, (_, index) => emailIds.slice(index * 90, (index + 1) * 90));
    const attachmentRows = batches.flatMap((ids) => [
      ...this.ctx.storage.sql.exec(
        `SELECT id, email_id, filename, mimetype, size, content_id, disposition
				 FROM attachments WHERE email_id IN (${ids.map(() => "?").join(",")})`,
        ...ids,
      ),
    ]) as any[];
    const bodyPartRows = batches.flatMap((ids) => [
      ...this.ctx.storage.sql.exec(
        `SELECT id, email_id, part_index, content_type, charset, byte_length
				 FROM email_body_objects WHERE email_id IN (${ids.map(() => "?").join(",")})
				 ORDER BY email_id ASC, part_index ASC`,
        ...ids,
      ),
    ]) as Array<{
      id: string;
      email_id: string;
      part_index: number;
      content_type: "text/html" | "text/plain";
      charset: string;
      byte_length: number;
    }>;

    // Group attachments by email_id
    const attachmentsByEmail = new Map<string, any[]>();
    for (const att of attachmentRows) {
      const list = attachmentsByEmail.get(att.email_id) || [];
      list.push(att);
      attachmentsByEmail.set(att.email_id, list);
    }
    const bodyPartsByEmail = new Map<string, typeof bodyPartRows>();
    for (const part of bodyPartRows) {
      const list = bodyPartsByEmail.get(part.email_id) ?? [];
      list.push(part);
      bodyPartsByEmail.set(part.email_id, list);
    }

    return emailRows.map(({ junk_reason, ...email }) => ({
      ...email,
      sent_by: senders.get(email.id) ?? null,
      sender_trust: messageTrust({ ...email, junk_reason }),
      read: !!email.read,
      attachments: attachmentsByEmail.get(email.id) || [],
      external_body_parts: (bodyPartsByEmail.get(email.id) ?? []).map(
        (part) => ({
          id: part.id,
          partIndex: part.part_index,
          contentType: part.content_type,
          charset: part.charset,
          byteLength: part.byte_length,
        }),
      ),
      body_external: (bodyPartsByEmail.get(email.id) ?? []).length > 0,
    }));
  }

  async getEmailBodyObject(emailId: string, bodyObjectId: string) {
    if (
      !emailId ||
      !bodyObjectId ||
      emailId.length > 300 ||
      bodyObjectId.length > 300
    )
      return null;
    return (
      this.db
        .select({
          id: schema.emailBodyObjects.id,
          email_id: schema.emailBodyObjects.email_id,
          part_index: schema.emailBodyObjects.part_index,
          content_type: schema.emailBodyObjects.content_type,
          charset: schema.emailBodyObjects.charset,
          r2_key: schema.emailBodyObjects.r2_key,
          byte_length: schema.emailBodyObjects.byte_length,
        })
        .from(schema.emailBodyObjects)
        .innerJoin(
          schema.emails,
          eq(schema.emails.id, schema.emailBodyObjects.email_id),
        )
        .where(
          and(
            eq(schema.emailBodyObjects.id, bodyObjectId),
            eq(schema.emailBodyObjects.email_id, emailId),
            sql`${schema.emails.folder_id} <> ${InternalFolders.RETIRED_OUTBOUND}`,
          ),
        )
        .get() ?? null
    );
  }

  async getEmailBodySource(emailId: string) {
    if (!emailId || emailId.length > 300) return null;
    const email = this.db
      .select({ id: schema.emails.id, body: schema.emails.body })
      .from(schema.emails)
      .where(
        and(
          eq(schema.emails.id, emailId),
          sql`${schema.emails.folder_id} <> ${InternalFolders.RETIRED_OUTBOUND}`,
        ),
      )
      .get();
    if (!email) return null;
    const parts = this.db
      .select({
        contentType: schema.emailBodyObjects.content_type,
        partIndex: schema.emailBodyObjects.part_index,
        r2Key: schema.emailBodyObjects.r2_key,
        byteLength: schema.emailBodyObjects.byte_length,
      })
      .from(schema.emailBodyObjects)
      .where(eq(schema.emailBodyObjects.email_id, emailId))
      .orderBy(asc(schema.emailBodyObjects.part_index))
      .all();
    return parts.length > 0
      ? { storage: "external" as const, parts }
      : { storage: "inline" as const, body: email.body };
  }

  async isEmailDeleted(id: string): Promise<boolean> {
    return Boolean(
      this.db
        .select({ id: schema.emailDeletionTombstones.id })
        .from(schema.emailDeletionTombstones)
        .where(eq(schema.emailDeletionTombstones.id, id))
        .get(),
    );
  }
}
