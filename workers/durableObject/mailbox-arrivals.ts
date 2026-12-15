import { identityHash, messageIdentitySql } from "../../shared/message-identity.ts";
import { messageTrust } from "../../shared/message-classification.ts";
import { eq, and, or, inArray, ne, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders, getFolderDisplayName, InternalFolders, listOfPlace, placeOfList } from "../../shared/folders";
import { type DirectInboundProjectionCommand, type InboundProjectionCommand, type InboundProjectionResult } from "../lib/inbound-projection-contract.ts";
import { isInboundRawKeyForIngress } from "../lib/inbound-raw-key.ts";
import { validateInboundDerivedContentProjectionProof } from "../lib/inbound-derived-content-cleanup.ts";
import { buildMailSearchPlan, searchSnippet, type MailSearchOptions } from "../lib/mail-search";
import { resolveUnambiguousThreadReference, sesProviderMessageId } from "../lib/thread-reference.ts";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import { type EmailData, type AttachmentData, assertInboundProjectionDeadlineIsActive } from "./mailbox-support.ts";
import { MailboxFeedImports } from "./mailbox-feed-imports.ts";
import { draftOfAnotherSql } from "./draft-ownership.ts";

export abstract class MailboxArrivals extends MailboxFeedImports {
  protected async _processImportPromotionIntents(now: number): Promise<void> {
    const due = this.ctx.storage.transactionSync(() => {
      const expired = [
        ...this.ctx.storage.sql.exec<{
          message_id: string;
          claim_token: string;
        }>(
          `SELECT message_id, claim_token FROM import_generation_claims
           WHERE expires_at <= ? ORDER BY expires_at, message_id LIMIT 5`,
          now,
        ),
      ];
      for (const claim of expired) {
        this.ctx.storage.sql.exec(
          `UPDATE import_promotion_intents SET state = 'abandoned_watching',
           lease_token = NULL, lease_expires_at = NULL,
           next_reconcile_at = ?, updated_at = ?
           WHERE email_id = ? AND claim_token = ?
           AND state IN ('recorded', 'reconciling', 'abandoned_watching')`,
          now,
          now,
          claim.message_id,
          claim.claim_token,
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM import_promotion_intents
           WHERE email_id = ? AND claim_token = ? AND state = 'staging'`,
          claim.message_id,
          claim.claim_token,
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM import_generation_claims
           WHERE message_id = ? AND claim_token = ? AND expires_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM import_promotion_intents
             WHERE email_id = ? AND claim_token = ?
             AND state = 'integrity_blocked'
           )`,
          claim.message_id,
          claim.claim_token,
          now,
          claim.message_id,
          claim.claim_token,
        );
      }
      return [
        ...this.ctx.storage.sql.exec<{
          email_id: string;
          claim_token: string;
          proof_fingerprint: string;
          writer_closed: number;
        }>(
          `SELECT email_id, claim_token, proof_fingerprint, writer_closed
           FROM import_promotion_intents
           WHERE proof_fingerprint IS NOT NULL AND (
             (state IN ('recorded', 'abandoned_watching') AND next_reconcile_at <= ?)
             OR (state = 'reconciling' AND lease_expires_at <= ?)
           )
           ORDER BY COALESCE(lease_expires_at, next_reconcile_at), email_id, claim_token
           LIMIT 5`,
          now,
          now,
        ),
      ];
    });
    for (const intent of due) {
      await this._reconcileImportedEmailPromotionIntent(
        intent.email_id,
        intent.claim_token,
        intent.proof_fingerprint,
        intent.writer_closed === 1,
      );
    }
    const next = [
      ...this.ctx.storage.sql.exec<{ due_at: number }>(
        `SELECT CASE WHEN state = 'reconciling'
           THEN lease_expires_at ELSE next_reconcile_at END AS due_at
         FROM import_promotion_intents
         WHERE state IN ('recorded', 'abandoned_watching', 'reconciling')
         ORDER BY due_at, email_id, claim_token LIMIT 1`,
      ),
    ][0];
    if (next) {
      await this._scheduleAlarmAt(Math.max(Date.now() + 100, next.due_at));
    }
  }

  async hasEmailOrThreadIdentity(identity: string) {
    if (!identity || identity.length > 300) return false;
    const row = [
      ...this.ctx.storage.sql.exec<{ found: number }>(
        `SELECT 1 AS found FROM emails
			 WHERE id = ?1 OR thread_id = ?1 LIMIT 1`,
        identity,
      ),
    ][0];
    return row?.found === 1;
  }

  // ── Folders (Drizzle) ──────────────────────────────────────────

  /**
   * Each list a person opens, whether it holds anything, and how many of its conversations are unread. Drafts counts
   * only the drafts `viewer` may read: a teammate's unsent draft is theirs.
   */
  async getFolders(viewer?: string) {
    this._settle();
    const sql = this.ctx.storage.sql;
    const places = new Map(sql.exec<{ place: string; total: number; unread: number }>(
      "SELECT place, COUNT(*) AS total, SUM(read = 0) AS unread FROM conversation_state GROUP BY place",
    ).toArray().map((row) => [row.place, row]));
    const kinds = new Map(sql.exec<{ folder_id: string; total: number; unread: number }>(
      `SELECT folder_id, COUNT(*) AS total, SUM(unread_count > 0) AS unread FROM conversation_folders
				WHERE folder_id IN ('${Folders.SENT}', '${Folders.OUTBOX}') GROUP BY folder_id`,
    ).toArray().map((row) => [row.folder_id, row]));
    kinds.set(Folders.DRAFT, sql.exec<{ folder_id: string; total: number; unread: number }>(
      `SELECT '${Folders.DRAFT}' AS folder_id, COUNT(DISTINCT COALESCE(e.thread_id, e.id)) AS total,
				COUNT(DISTINCT CASE WHEN e.read = 0 THEN COALESCE(e.thread_id, e.id) END) AS unread
			FROM emails e WHERE e.folder_id = '${Folders.DRAFT}' AND NOT ${draftOfAnotherSql("e", "?1")}`, viewer ?? null,
    ).one());
    return Object.values(Folders).map((id) => {
      const place = placeOfList(id);
      const count = place ? places.get(place) : kinds.get(id);
      return { id, name: getFolderDisplayName(id), unreadCount: Number(count?.unread ?? 0), hasMail: Number(count?.total ?? 0) > 0 };
    });
  }

  // ── Search ────────────────────────────────────────────────────

  async searchEmails(options: MailSearchOptions) {
    this._settle();
    const plan = buildMailSearchPlan(options);
    const result = this.ctx.storage.sql.exec(plan.dataSql, ...plan.dataParams);
    const rows = [...result] as any[];
    return rows.map((row: any) => ({
      ...row,
      folder_name: getFolderDisplayName(row.folder_id === Folders.INBOX && row.place ? listOfPlace(row.place) : row.folder_id),
      sender_trust: messageTrust(row),
      snippet: searchSnippet(String(row.snippet ?? ""), plan.needles),
      read: !!row.read,
      has_attachments: !!row.has_attachments,
    }));
  }

  /** The identity digest of every hit of a search, all pages: one per hit, so their number is the count. */
  async searchIdentities(options: MailSearchOptions) {
    this._settle();
    const plan = buildMailSearchPlan(options, true);
    return this.ctx.storage.sql.exec<{ identity: string }>(plan.dataSql, ...plan.dataParams).toArray().map((row) => identityHash(row.identity));
  }

  /** The identity of each of `emailIds` held here. */
  async messageIdentities(emailIds: string[]) {
    return this.ctx.storage.sql.exec<{ id: string; identity: string }>(
      `SELECT e.id, ${messageIdentitySql("e")} AS identity FROM emails e WHERE e.id IN (SELECT value FROM json_each(?1))`, JSON.stringify(emailIds),
    ).toArray();
  }

  /**
   * The conversations here holding any of `identities` (a search hit's copies), among the mail a search reads: not in
   * Junk, not a draft.
   */
  async messageCopies(identities: string[]) {
    if (!identities.length) return [];
    return this.ctx.storage.sql.exec<{ identity: string; conversationId: string }>(
      `SELECT DISTINCT identity, conversationId FROM (SELECT ${messageIdentitySql("e")} AS identity, COALESCE(e.thread_id, e.id) AS conversationId FROM emails e
        WHERE e.folder_id NOT IN ('${Folders.DRAFT}', '${InternalFolders.RETIRED_OUTBOUND}') AND NOT EXISTS (SELECT 1 FROM conversation_state junk
          WHERE junk.conversation_id = COALESCE(e.thread_id, e.id) AND junk.place = 'junk')) WHERE identity IN (SELECT value FROM json_each(?1))`,
      JSON.stringify(identities),
    ).toArray().map((row) => ({ identity: String(row.identity), conversationId: String(row.conversationId) }));
  }

  /**
   * Count total search results matching the given filters (for pagination).
   */
  async countSearchResults(options: MailSearchOptions) {
    this._settle();
    const plan = buildMailSearchPlan(options);
    const row = [
      ...this.ctx.storage.sql.exec(plan.countSql, ...plan.countParams),
    ][0] as { total: number } | undefined;
    return row?.total ?? 0;
  }

  // ── Threading helpers (raw SQL) ────────────────────────────────

  async resolveCanonicalThreadId(messageIds: string[]): Promise<string | null> {
    const ids = [
      ...new Set(messageIds.map((id) => id.trim()).filter(Boolean)),
    ].slice(0, 50);
    if (ids.length === 0) return null;
    const providerIds = ids.flatMap((id) => {
      const providerId = sesProviderMessageId(id);
      return providerId ? [providerId] : [];
    });
    const rows = this.db
      .select({
        id: schema.emails.id,
        messageId: schema.emails.message_id,
        threadId: schema.emails.thread_id,
      })
      .from(schema.emails)
      .where(
        or(
          inArray(schema.emails.message_id, ids),
          ...(providerIds.length ? [and(eq(schema.emails.folder_id, Folders.SENT), inArray(schema.emails.message_id, providerIds))] : []),
          inArray(schema.emails.id, ids),
        ),
      )
      .all();
    return resolveUnambiguousThreadReference(ids, rows);
  }

  // ── Email creation (Drizzle) ───────────────────────────────────
  async createInboundEmail(
    command: InboundProjectionCommand,
  ): Promise<InboundProjectionResult> {
    assertInboundProjectionDeadlineIsActive(command.projectionExpiresAt);
    if (
      command.folder !== Folders.INBOX ||
      command.email.recipient_memory_origin !==
        RecipientMemoryOrigins.LIVE_INBOUND ||
      command.email.automation_trigger !== "live_inbound" ||
      !command.mailboxAddress ||
      !command.archiveAuthority
    ) {
      throw new Error(
        "Inbound projection is not eligible for atomic acceptance",
      );
    }
    const archiveAuthority = command.archiveAuthority;
    if (
      archiveAuthority.schemaVersion !== 1 ||
      archiveAuthority.ingressId !== command.email.id ||
      archiveAuthority.mailboxId !== command.mailboxAddress ||
      !isInboundRawKeyForIngress(
        archiveAuthority.rawKey,
        archiveAuthority.ingressId,
      ) ||
      !Number.isSafeInteger(archiveAuthority.rawSize) ||
      archiveAuthority.rawSize <= 0 ||
      archiveAuthority.rawSize > 25 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(archiveAuthority.rawSha256) ||
      !Number.isFinite(Date.parse(archiveAuthority.archivedAt)) ||
      new Date(archiveAuthority.archivedAt).toISOString() !==
        archiveAuthority.archivedAt ||
      !archiveAuthority.etag ||
      !archiveAuthority.version
    ) {
      throw new Error("Inbound projection archive authority is invalid");
    }
    const hasProjectionAttempt = command.projectionAttemptId !== undefined;
    const hasDerivedContentProof = command.derivedContentProof !== undefined;
    if (hasProjectionAttempt !== hasDerivedContentProof) {
      throw new Error("Inbound projection cleanup proof is incomplete");
    }
    const projectionAttemptId = command.projectionAttemptId;
    const rawDerivedContentProof = command.derivedContentProof;
    const derivedContentProof =
      projectionAttemptId !== undefined && rawDerivedContentProof !== undefined
        ? validateInboundDerivedContentProjectionProof({
            emailId: command.email.id,
            projectionAttemptId,
            objects: rawDerivedContentProof,
          })
        : undefined;
    return this.createEmail(
      command.folder,
      command.email,
      command.attachments,
      undefined,
      command.mailboxAddress,
      {
        bodyObjects: command.bodyObjects,
        allowTerminalRecovery: command.allowTerminalRecovery,
        kind: "archive",
        archiveAuthority,
        projectionExpiresAt: command.projectionExpiresAt,
        projectionAttemptId,
        derivedContentProof,
      },
    );
  }

  async createDirectInboundEmail(
    command: DirectInboundProjectionCommand,
  ): Promise<InboundProjectionResult> {
    assertInboundProjectionDeadlineIsActive(command.projectionExpiresAt);
    const directAuthority = command.directAuthority;
    if (
      command.folder !== Folders.INBOX ||
      command.email.recipient_memory_origin !==
        RecipientMemoryOrigins.LIVE_INBOUND ||
      command.email.automation_trigger !== "live_inbound" ||
      !command.mailboxAddress ||
      command.projectionExpiresAt === undefined ||
      !this._directInboundAuthorityInputIsValid(directAuthority) ||
      directAuthority.ingressId !== command.email.id ||
      directAuthority.mailboxId !== command.mailboxAddress ||
      directAuthority.receivedAt !== command.email.date
    ) {
      throw new Error(
        "Direct inbound projection is not eligible for atomic acceptance",
      );
    }
    const hasProjectionAttempt = command.projectionAttemptId !== undefined;
    const hasDerivedContentProof = command.derivedContentProof !== undefined;
    if (hasProjectionAttempt !== hasDerivedContentProof) {
      throw new Error("Direct inbound projection cleanup proof is incomplete");
    }
    const projectionAttemptId = command.projectionAttemptId;
    const rawDerivedContentProof = command.derivedContentProof;
    const derivedContentProof =
      projectionAttemptId !== undefined && rawDerivedContentProof !== undefined
        ? validateInboundDerivedContentProjectionProof({
            emailId: command.email.id,
            projectionAttemptId,
            objects: rawDerivedContentProof,
          })
        : undefined;
    return this.createEmail(
      command.folder,
      command.email,
      command.attachments,
      undefined,
      command.mailboxAddress,
      {
        bodyObjects: command.bodyObjects,
        allowTerminalRecovery: command.allowTerminalRecovery,
        kind: "direct",
        directAuthority,
        projectionExpiresAt: command.projectionExpiresAt,
        projectionAttemptId,
        derivedContentProof,
      },
    );
  }

  async createImportedEmail(
    folder: string,
    email: EmailData,
    attachments: AttachmentData[],
    mailboxAddress: string | undefined,
    claimToken: string,
    proofFingerprint: string,
    identitySource: "message-id" | "raw-sha256",
    rawSha256: string | null,
    legacyId: string,
  ): Promise<InboundProjectionResult> {
    if (email.recipient_memory_origin !== RecipientMemoryOrigins.ADMIN_IMPORT) {
      throw new Error("Imported Message origin is invalid");
    }
    if (
      !legacyId ||
      legacyId.length > 300 ||
      !["message-id", "raw-sha256"].includes(identitySource) ||
      (identitySource === "raw-sha256" &&
        (legacyId !== email.id ||
          !rawSha256 ||
          !/^[0-9a-f]{64}$/.test(rawSha256))) ||
      (identitySource === "message-id" && rawSha256 !== null)
    ) {
      throw new Error("Imported Message source identity is invalid");
    }
    return this.createEmail(
      folder,
      email,
      attachments,
      undefined,
      mailboxAddress,
      undefined,
      { claimToken, proofFingerprint, identitySource, rawSha256, legacyId },
    );
  }

  /** The stored inbound or imported copy of the same message from the same sender, if any. */
  protected _storedCopyOfMessage(email: EmailData) {
    if (!email.message_id) return null;
    return (
      this.db
        .select({ id: schema.emails.id, folder: schema.emails.folder_id })
        .from(schema.emails)
        .where(
          and(
            eq(schema.emails.message_id, email.message_id),
            eq(schema.emails.sender, email.sender),
            inArray(schema.emails.recipient_memory_origin, [
              RecipientMemoryOrigins.LIVE_INBOUND,
              RecipientMemoryOrigins.ADMIN_IMPORT,
            ]),
            ne(schema.emails.id, email.id),
          ),
        )
        .limit(1)
        .get() ?? null
    );
  }
}
