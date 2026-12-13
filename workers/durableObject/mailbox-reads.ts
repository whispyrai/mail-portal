import { DurableObject } from "cloudflare:workers";
import { warmArrivalDraft } from "../lib/ai/prepare-draft.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";
import { apply, settleQueued } from "./commands.ts";
import { appendEvent, readAdminActivity, sentBy } from "./events.ts";
import { conversationRows, CONVERSATION_ROW_COLUMNS, draftPageSql, messagesOfListSql, ownMailPageSql, ownMailRows, PLACE_COUNT_SQL, PLACE_PAGE_SQL, ROW_JOINS, WAITING_PAGE_SQL } from "./lists.ts";
import { locationOf, messageNamedBy, stateOf } from "./state.ts";
import { type Owed, type Place } from "../../shared/conversation-state.ts";
import { readSentAnswers, type SentAnswerQuery } from "../lib/ai/sent-answers.ts";
import { readOwnSentWriting } from "../lib/ai/writing.ts";
import { signatureSamplesSql } from "../lib/mailbox-signature-settings.ts";
import { listSenderTrust } from "../lib/ai/mail-signals.ts";
import { MACHINE_ROWS_SQL, markUrgent, PEOPLE_FACTS_SQL, type MachineRow, type PeopleFact } from "../lib/inbox-sections.ts";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { eq, and, or, asc, desc, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders, InternalFolders, placeOfList } from "../../shared/folders";
import { type Env } from "../types";
import { applyMigrations, mailboxMigrations } from "./migrations";
import { htmlToSnippet } from "../lib/push/payload";
import { type ConversationListRow } from "../../shared/conversation";
import { hasAttachmentsSql, SNIPPET_LENGTH, snippetSourceSql } from "../lib/list-projection";
import { type ActivityActor } from "../lib/activity";
import { type PresenceEntry } from "../../shared/mailbox-change-feed.ts";
import { createAutomationRulesModule } from "../lib/automation-rules/index.ts";
import { type SemanticIndexReadiness } from "../lib/semantic-index.ts";
import { MAILBOX_ID_KEY, PREPARED_REPLY_GAP_MS, ALLOWED_SORT_COLUMNS, type SortColumn, SORT_COLUMN_MAP, type GetEmailsOptions, type BulkJob } from "./mailbox-support.ts";
import type { MailboxAlarms } from "./mailbox-alarms.ts";
import type { MailboxConversations } from "./mailbox-conversations.ts";
import type { MailboxBulkJobs } from "./mailbox-bulk-jobs.ts";
import type { MailboxInbound } from "./mailbox-inbound.ts";
import type { MailboxArrivals } from "./mailbox-arrivals.ts";
import type { MailboxFeedImports } from "./mailbox-feed-imports.ts";
import type { MailboxDraftCleanup } from "./mailbox-draft-cleanup.ts";
import type { MailboxCreate } from "./mailbox-create.ts";
import type { MailboxOutboundRecovery } from "./mailbox-outbound-recovery.ts";
import type { MailboxBulk } from "./mailbox-bulk.ts";

export abstract class MailboxReads extends DurableObject<Env> {
  protected abstract _scheduleAlarmAt(...args: Parameters<MailboxAlarms["_scheduleAlarmAt"]>): ReturnType<MailboxAlarms["_scheduleAlarmAt"]>;
  protected abstract _scheduleLaterAlarm(...args: Parameters<MailboxConversations["_scheduleLaterAlarm"]>): ReturnType<MailboxConversations["_scheduleLaterAlarm"]>;
  protected abstract _selfHealCleanupAlarm(...args: Parameters<MailboxAlarms["_selfHealCleanupAlarm"]>): ReturnType<MailboxAlarms["_selfHealCleanupAlarm"]>;
  protected abstract _bulkTally(...args: Parameters<MailboxBulkJobs["_bulkTally"]>): ReturnType<MailboxBulkJobs["_bulkTally"]>;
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
    applyMigrations(this.ctx.storage.sql, mailboxMigrations, this.ctx.storage);
    if (this.ctx.id.name) this._rememberAddress(this.ctx.id.name);
    // A reply left to prepare (queued on upgrade, or cut short when this object last stopped) resumes on wake.
    if (this.ctx.storage.sql.exec("SELECT 1 FROM prepared_reply_queue LIMIT 1").toArray().length) {
      void this.ctx.blockConcurrencyWhile(() => this._scheduleAlarmAt(Date.now() + PREPARED_REPLY_GAP_MS));
    }
    // Later comes back on time even when nothing else wakes the mailbox (one upgraded with conversations in Later).
    void this.ctx.blockConcurrencyWhile(() => this._scheduleLaterAlarm());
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
    options: { folder?: string; thread_id?: string } = {},
  ) {
    this._settle();
    const { folder, thread_id } = options;
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (folder) conditions.push(messagesOfListSql("emails", folder));

    if (thread_id) {
      conditions.push(`thread_id = ?${params.length + 1}`);
      params.push(thread_id);
    }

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

  // ── Lists (lists.ts): a place's conversations, Waiting on Them, the mail we wrote ──
  /** Settle what triggers queued (a send's status, a bounce, a label) before anything reads conversations. */
  protected _settle() {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM conversation_settle_queue LIMIT 1").toArray().length) {
      this.ctx.storage.transactionSync(() => settleQueued(sql));
    }
  }

  async getThreadedEmails(
    options: GetEmailsOptions = {},
  ): Promise<ConversationListRow[] | Awaited<ReturnType<MailboxReads["getEmails"]>>> {
    const { folder, page = 1, limit: rawLimit = 25 } = options;
    const limit = Math.min(Math.max(rawLimit, 1), 100);
    if (!folder) return this.getEmails(options);
    await this._selfHealCleanupAlarm();
    this._settle();
    const sql = this.ctx.storage.sql;
    const offset = (page - 1) * limit;
    const place = placeOfList(folder);
    if (place) return conversationRows(sql.exec(PLACE_PAGE_SQL, place, limit, offset).toArray());
    if (folder === Folders.DRAFT) {
      return conversationRows(sql.exec(draftPageSql(draftOfAnotherSql("e", "?3")), limit, offset, options.viewer ?? null).toArray());
    }
    if (folder !== Folders.SENT && folder !== Folders.OUTBOX) return [];
    return conversationRows(sql.exec(ownMailPageSql(folder), limit, offset).toArray()).map((row) => {
      if (!row.bulk_job_id) return row;
      const id = String(row.bulk_job_id);
      const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${id}`);
      const subject = this.ctx.storage.kv.get<string>(`bulk:sent-subject:${id}`) ?? job?.displaySubject ?? job?.subject;
      const { sent, queued, failed } = this._bulkTally(id, job);
      return { ...row, ...(subject ? { subject } : {}), ...(job ? { bulk_total: job.total } : {}), bulk_sent: sent, bulk_queued: queued, bulk_failed: failed };
    });
  }

  /**
   * What the one Inbox list is built from in this mailbox (`mailboxId`, which also tells it its own address): light
   * facts for every conversation from a person in the Inbox, and every machine one, so the list can rank, gate new
   * senders and bundle the rest. Unscreened first contacts get their outreach answer on the next alarm.
   */
  async getInboxFacts(mailboxId: string): Promise<{ people: PeopleFact[]; machine: MachineRow[] }> {
    this._rememberAddress(mailboxId);
    this._settle();
    const sql = this.ctx.storage.sql;
    const people = sql.exec<PeopleFact>(PEOPLE_FACTS_SQL).toArray();
    if (people.some((row) => row.outreach === null && !row.we_wrote && !row.decision)) await this._scheduleAlarmAt(Date.now() + 100);
    return { people, machine: markUrgent(sql, sql.exec<Omit<MachineRow, "urgent">>(MACHINE_ROWS_SQL).toArray()) };
  }

  /** Full list rows for these Inbox conversations, in the order asked, dated by their newest activity. */
  async getInboxRows(conversationIds: string[]): Promise<ConversationListRow[]> {
    if (!conversationIds.length) return [];
    this._settle();
    const ids = conversationIds.slice(0, 100);
    const rows = conversationRows(this.ctx.storage.sql.exec(
      `WITH page AS MATERIALIZED (
				SELECT conversation_id, latest_at, latest_email_id FROM conversation_folders
				WHERE folder_id = '${Folders.INBOX}' AND conversation_id IN (SELECT value FROM json_each(?1))
			)
			SELECT ${CONVERSATION_ROW_COLUMNS}, page.latest_at FROM page ${ROW_JOINS}`,
      JSON.stringify(ids),
    ).toArray(), true);
    const order = new Map(ids.map((id, index) => [id, index]));
    return rows.sort((a, b) => order.get(a.conversation_id)! - order.get(b.conversation_id)!);
  }

  /**
   * Allow or Block a sender once, for good, as one batch the caller names. Block puts their conversations that are in
   * the Inbox into Junk; clearing the decision (Undo) undoes the batch. Who owes the next move follows the decision.
   */
  async decideSender(address: string, decision: "allowed" | "blocked" | null, batch: string, actor: ActivityActor) {
    const sql = this.ctx.storage.sql;
    const at = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      settleQueued(sql);
      if (decision) {
        sql.exec(`INSERT INTO sender_decisions (address, decision, decided_at) VALUES (?1, ?2, ?3)
          ON CONFLICT(address) DO UPDATE SET decision = excluded.decision, decided_at = excluded.decided_at`, address, decision, at);
      } else sql.exec("DELETE FROM sender_decisions WHERE address = ?", address);
      appendEvent(sql, {
        conversationId: null, batch, kind: "team", actor, emailId: null, command: { kind: "sender", address, decision },
        before: null, after: null, inverse: null, undoes: null, at,
      });
      const theirs = sql.exec<{ id: string }>(
        `SELECT DISTINCT COALESCE(thread_id, id) AS id FROM emails WHERE folder_id = '${Folders.INBOX}' AND sender = ? COLLATE NOCASE`, address,
      ).toArray().map((row) => row.id);
      if (decision === "blocked") {
        apply(sql, { actor, command: { kind: "place", place: "junk" }, batch, at, conversationIds: theirs.filter((id) => stateOf(sql, id)?.place === "inbox") });
      }
      if (!decision) apply(sql, { actor, command: { kind: "undo", batch }, conversationIds: [], batch: crypto.randomUUID(), at });
      apply(sql, { actor, command: { kind: "settle", reason: "sender" }, conversationIds: theirs, batch, at });
    });
    return { batch };
  }

  /** The Brief's one line, kept on the conversation for its row; it stands until a newer message arrives. */
  async setBriefLine(conversationId: string, text: string) {
    this.ctx.storage.sql.exec("UPDATE conversations SET brief_line = ?, brief_line_email_id = latest_email_id WHERE id = ?", text.slice(0, 300), conversationId);
  }

  /** One keyset page of Waiting on Them, newest first; `ties` admits rows at `at` after `after`. */
  async listWaiting(page: { at: string | null; ties: boolean; after: string; limit: number }): Promise<ConversationListRow[]> {
    this._settle();
    return conversationRows(this.ctx.storage.sql.exec(
      WAITING_PAGE_SQL, page.at, page.ties ? 1 : 0, page.after, Math.min(Math.max(page.limit, 1), 100),
    ).toArray());
  }

  /** How many conversations Waiting on Them holds: the section's count, never only the rows it shows. */
  async countWaiting() {
    this._settle();
    return Number(this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM conversation_state WHERE place = 'inbox' AND owed = 'them'").one().n);
  }

  /** How many conversations a list holds (for pagination): a place's, or the conversations of the mail we wrote. */
  async countThreadedEmails(folder: string, viewer?: string) {
    this._settle();
    const sql = this.ctx.storage.sql;
    const total = (query: string, ...bindings: SqlStorageValue[]) => Number(sql.exec<{ total: number }>(query, ...bindings).one().total);
    const place = placeOfList(folder);
    if (place) return total(PLACE_COUNT_SQL, place);
    if (folder === Folders.DRAFT) {
      return total(`SELECT COUNT(DISTINCT COALESCE(thread_id, id)) AS total FROM emails e
        WHERE folder_id = '${Folders.DRAFT}' AND NOT ${draftOfAnotherSql("e", "?1")}`, viewer ?? null);
    }
    if (folder !== Folders.SENT && folder !== Folders.OUTBOX) return 0;
    return total(`WITH rows AS (${ownMailRows(folder)})
      SELECT COUNT(CASE WHEN bulk_job_id IS NULL THEN 1 END) + COUNT(DISTINCT bulk_job_id) AS total FROM rows`);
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

  async getSentDraftAnswers(query: SentAnswerQuery) {
    return readSentAnswers(this.ctx.storage.sql, query);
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

  /** A message, or given a conversation id (what links carry), the conversation's newest message. */
  async getEmail(requested: string) {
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
    const state = this.ctx.storage.sql.exec<{ place: Place; owed: Owed; later_until: string | null; seq: number }>(
      "SELECT place, owed, later_until, seq FROM conversation_state WHERE conversation_id = ?", conversationId).toArray()[0];
    return {
      ...email,
      conversation_id: conversationId,
      place: state?.place ?? null,
      owed: state?.owed ?? null,
      later_until: state?.later_until ?? null,
      state_seq: state?.seq ?? null,
      sender_trust: listSenderTrust({ ...email, place: state?.place }, email.raw_headers),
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
  async bulkRecipientHistory(recipients: { email: string; companyDomain: string | null }[]) {
    // Indexed through the people projection; a conversation where they wrote to us comes before one we only sent.
    const latest = (match: "address" | "domain", value: string) => this.ctx.storage.sql.exec<{ conversation: string }>(
      `SELECT p.conversation_id AS conversation
       FROM mail_people mp JOIN mail_message_participants p ON p.person_id = mp.id
       WHERE mp.${match} = ?1
       ORDER BY p.role = 'from' DESC, p.occurred_at DESC LIMIT 1`, value).toArray()[0]?.conversation;
    return Promise.all(recipients.map(async ({ email, companyDomain }) => {
      const conversation = latest("address", email.toLowerCase()) ??
        (companyDomain ? latest("domain", companyDomain) : undefined);
      return { email, rows: conversation ? (await this.getThreadWritingRows(conversation)).slice(-6) : [] };
    }));
  }

  async getThreadWritingRows(id: string) {
    return this.ctx.storage.sql.exec<{
      id: string; sender: string | null; sender_name: string | null; recipient: string | null;
      subject: string | null; body: string | null; date: string; folder_id: string;
      raw_headers: string | null; sent_by: string | null; body_external: number;
    }>(`
      WITH conversation(id) AS (
        SELECT COALESCE((SELECT COALESCE(thread_id, id) FROM emails WHERE id = ?1), ?1)
      )
      SELECT e.id, e.sender, e.sender_name, e.recipient, e.subject, substr(e.body, 1, 14000) AS body,
             e.date, e.folder_id, e.raw_headers,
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

  /**
   * Fetch a thread's email rows, bounded body previews, external-body metadata,
   * and attachments in batched queries instead of N+1 getEmail calls.
   */
  /** The conversation's messages; given a `viewer`, without the drafts other people are writing in it. */
  async getThreadEmails(threadId: string, viewer?: string) {
    this._settle();
    const emailRows = [
      ...this.ctx.storage.sql.exec(
        // A link may name one message of the conversation instead of the conversation; it opens the whole conversation.
        `WITH conversation(id) AS (
				   SELECT CASE WHEN EXISTS (SELECT 1 FROM emails WHERE thread_id = ?1) THEN ?1
				          ELSE COALESCE((SELECT COALESCE(thread_id, id) FROM emails WHERE id = ?1), ?1) END
				 )
				 SELECT e.*, (SELECT s.place FROM conversation_state s WHERE s.conversation_id = c.id) AS place
				 FROM emails e, conversation c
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

    return emailRows.map(({ place, ...email }) => ({
      ...email,
      sent_by: senders.get(email.id) ?? null,
      sender_trust: listSenderTrust({ ...email, place }, email.raw_headers),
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
