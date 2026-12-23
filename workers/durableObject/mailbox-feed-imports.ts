import { apply } from "./commands.ts";
import { arrivalsBySeq, eventsBySeq, readActivity, type MailboxFeedSlice } from "./events.ts";
import { unreadInbox } from "./list-engine.ts";
import { liveOperations, operationsById, settleAbandonedWork } from "./operations.ts";
import { eq, and, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { InternalFolders } from "../../shared/folders";
import { type ActivityActor } from "../lib/activity";
import { validateNormalizedMailboxAttachmentListOptions, type NormalizedMailboxAttachmentListOptions } from "../../shared/mailbox-attachments.ts";
import { claimImportedEmail as claimImportedEmailRecord, releaseImportedEmailClaim as releaseImportedEmailClaimRecord, renewImportedEmailClaim as renewImportedEmailClaimRecord } from "../lib/import-email-claims.ts";
import { advanceImportPromotionFingerprint, appendImportPromotionIntent, beginImportPromotionIntent, importPromotionInitialFingerprint, readImportPromotionAppendSnapshot, sealImportPromotionIntent, type ImportPromotionObject } from "../lib/import-promotion-intent.ts";
import { readMailboxAttachmentDetail, readMailboxAttachmentForEmail, readMailboxAttachmentPage } from "../lib/mailbox-attachments.ts";
import { readMailboxChanges, readMailboxCurrentSequence } from "../lib/mailbox-change-feed.ts";
import { decodeMailboxChangeCursor, encodeMailboxChangeCursor, validateNormalizedMailboxChangeQuery, type PresenceEntry } from "../../shared/mailbox-change-feed.ts";
import { PRESENCE_TTL_MS, IMPORT_PROMOTION_RECONCILE_BATCH_SIZE, IMPORT_PROMOTION_LEASE_MS, IMPORT_PROMOTION_ABANDONED_WATCH_MS } from "./mailbox-support.ts";
import { MailboxDraftCleanup } from "./mailbox-draft-cleanup.ts";

export abstract class MailboxFeedImports extends MailboxDraftCleanup {
  protected _recordActivity(
    actor: ActivityActor,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown>,
    occurredAt = new Date().toISOString(),
  ) {
    this.db
      .insert(schema.activityEvents)
      .values({
        id: crypto.randomUUID(),
        actor_kind: actor.kind,
        actor_id: actor.id ?? null,
        action,
        entity_type: entityType,
        entity_id: entityId,
        metadata_json: JSON.stringify(metadata),
        occurred_at: occurredAt,
      })
      .run();
  }

  protected _recordActivityOnce(
    id: string,
    actor: ActivityActor,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown>,
    occurredAt: string,
  ) {
    this.db
      .insert(schema.activityEvents)
      .values({
        id,
        actor_kind: actor.kind,
        actor_id: actor.id ?? null,
        action,
        entity_type: entityType,
        entity_id: entityId,
        metadata_json: JSON.stringify(metadata),
        occurred_at: occurredAt,
      })
      .onConflictDoNothing()
      .run();
  }

  async getAttachment(id: string) {
    return (
      this.db
        .select({ attachment: schema.attachments })
        .from(schema.attachments)
        .innerJoin(
          schema.emails,
          eq(schema.emails.id, schema.attachments.email_id),
        )
        .where(
          and(
            eq(schema.attachments.id, id),
            sql`${schema.emails.folder_id} <> ${InternalFolders.RETIRED_OUTBOUND}`,
          ),
        )
        .get()?.attachment ?? null
    );
  }

  async listMailboxAttachments(
    options: NormalizedMailboxAttachmentListOptions,
  ) {
    return readMailboxAttachmentPage(
      this.ctx.storage.sql,
      validateNormalizedMailboxAttachmentListOptions(options),
    );
  }

  async getMailboxAttachment(attachmentId: string) {
    if (!attachmentId || attachmentId.length > 300) return null;
    return readMailboxAttachmentDetail(this.ctx.storage.sql, attachmentId);
  }

  /** Exact byte authority: path email and attachment identities must match one visible row. */
  async getAttachmentForEmail(emailId: string, attachmentId: string) {
    return readMailboxAttachmentForEmail(
      this.ctx.storage.sql,
      emailId,
      attachmentId,
    );
  }

  /**
   * One mailbox's slice of the unified feed: what changed (with the conversation events and operations among it), who is here,
   * on a shared mailbox what teammates did, and in the person's own and shared mailboxes (`mine`) what is unread and
   * what just arrived. An open of a shared conversation is an event, recorded once per person per conversation per ten minutes.
   */
  async feed(after: string | null, viewer: Omit<PresenceEntry, "conversationId"> & { conversationId: string | null }, shared: { activity: string | null } | null, mine: boolean, now = Date.now()): Promise<MailboxFeedSlice> {
    const sql = this.ctx.storage.sql;
    this._settle();
    settleAbandonedWork(sql, now);
    if (shared && viewer.conversationId) {
      const conversationId = viewer.conversationId;
      this.ctx.storage.transactionSync(() => apply(sql, {
        actor: { kind: "user", id: viewer.userId }, command: { kind: "open" }, conversationIds: [conversationId], at: new Date(now).toISOString(),
      }));
    }
    const page = after
      ? readMailboxChanges(sql, validateNormalizedMailboxChangeQuery({ after: decodeMailboxChangeCursor(after), limit: 100 }))
      : { changes: [], nextCursor: encodeMailboxChangeCursor(readMailboxCurrentSequence(sql)) };
    this._presence.delete(viewer.userId);
    if (viewer.conversationId) {
      this._presence.set(viewer.userId, { ...viewer, conversationId: viewer.conversationId, until: now + PRESENCE_TTL_MS });
    }
    const presence = [...this._presence.values()]
      .filter((entry) => entry.until > now || !this._presence.delete(entry.userId))
      .map(({ until: _until, ...entry }) => entry);
    const read = shared && readActivity(sql, now);
    const activity = read && read.version !== shared.activity ? read : undefined;
    if (after && page.changes.length === 0) return { ...page, presence, activity };
    // The first answer carries every live operation, so a reload keeps a send's Undo and a campaign's count; later
    // answers carry the operations that moved.
    const operations = after
      ? operationsById(sql, this._mailboxId, page.changes.flatMap((change) => change.resource === "operation" ? [change.entityId] : []))
      : liveOperations(sql, this._mailboxId);
    const seqs = page.changes.flatMap((change) => change.resource === "conversation" && change.parentId ? [Number(change.parentId)] : []);
    const events = eventsBySeq(sql, seqs);
    const arrivals = mine ? arrivalsBySeq(sql, seqs, now) : [];
    const mailChanged = !after || page.changes.some((change) => change.resource === "message" || change.resource === "conversation");
    return {
      ...page,
      ...(mine && mailChanged ? { unread: { through: readMailboxCurrentSequence(sql), ...unreadInbox(sql) } } : {}),
      ...(arrivals.length ? { arrivals } : {}),
      ...(events.length ? { events } : {}),
      ...(operations.length ? { operations } : {}),
      presence,
      activity,
    };
  }

  async claimImportedEmail(
    emailId: string,
    legacyId: string,
    token: string,
    identitySource: "message-id" | "raw-sha256",
    rawSha256: string | null,
  ) {
    if (
      !emailId ||
      emailId.length > 300 ||
      !legacyId ||
      legacyId.length > 300 ||
      token.length < 16 ||
      token.length > 100 ||
      !["message-id", "raw-sha256"].includes(identitySource) ||
      (identitySource === "raw-sha256" &&
        (legacyId !== emailId ||
          !rawSha256 ||
          !/^[0-9a-f]{64}$/.test(rawSha256))) ||
      (identitySource === "message-id" && rawSha256 !== null)
    )
      throw new Error("Import claim identity is invalid");
    const now = Date.now();
    await this._scheduleAlarmAt(now + 100);
    return this.ctx.storage.transactionSync(() =>
      claimImportedEmailRecord(
        this.ctx.storage.sql,
        emailId,
        legacyId,
        token,
        now,
        now + 15 * 60_000,
        identitySource,
        rawSha256,
      ),
    );
  }

  async releaseImportedEmailClaim(emailId: string, token: string) {
    if (
      !emailId ||
      emailId.length > 300 ||
      token.length < 16 ||
      token.length > 100
    )
      return false;
    return this.ctx.storage.transactionSync(() =>
      releaseImportedEmailClaimRecord(this.ctx.storage.sql, emailId, token),
    );
  }

  async renewImportedEmailClaim(emailId: string, token: string) {
    if (
      !emailId ||
      emailId.length > 300 ||
      token.length < 16 ||
      token.length > 100
    )
      return false;
    const now = Date.now();
    const expiresAt = now + 15 * 60_000;
    await this._scheduleAlarmAt(expiresAt);
    return this.ctx.storage.transactionSync(() =>
      renewImportedEmailClaimRecord(
        this.ctx.storage.sql,
        emailId,
        token,
        now,
        expiresAt,
      ),
    );
  }

  async beginImportedEmailPromotionIntent(
    emailId: string,
    claimToken: string,
    objectCount: number,
    totalByteLength: number,
  ) {
    const now = Date.now();
    const initialFingerprint = await importPromotionInitialFingerprint({
      emailId,
      claimToken,
    });
    return this.ctx.storage.transactionSync(() =>
      beginImportPromotionIntent(
        this.ctx.storage.sql,
        { emailId, claimToken },
        objectCount,
        totalByteLength,
        initialFingerprint,
        now,
      ),
    );
  }

  async appendImportedEmailPromotionIntent(
    emailId: string,
    claimToken: string,
    objects: ImportPromotionObject[],
  ) {
    const identity = { emailId, claimToken };
    const snapshot = this.ctx.storage.transactionSync(() =>
      readImportPromotionAppendSnapshot(this.ctx.storage.sql, identity),
    );
    const nextFingerprint = await advanceImportPromotionFingerprint(
      identity,
      snapshot.rollingFingerprint,
      objects,
    );
    const now = Date.now();
    return this.ctx.storage.transactionSync(() =>
      appendImportPromotionIntent(
        this.ctx.storage.sql,
        identity,
        objects,
        snapshot,
        nextFingerprint,
        now,
      ),
    );
  }

  async sealImportedEmailPromotionIntent(emailId: string, claimToken: string) {
    const identity = { emailId, claimToken };
    const now = Date.now();
    await this._scheduleAlarmAt(now + 100);
    return this.ctx.storage.transactionSync(() =>
      sealImportPromotionIntent(this.ctx.storage.sql, identity, now),
    );
  }

  async finalizeImportedEmailPromotionIntent(
    emailId: string,
    claimToken: string,
    proofFingerprint: string,
  ) {
    return this._reconcileImportedEmailPromotionIntent(
      emailId,
      claimToken,
      proofFingerprint,
      true,
    );
  }

  protected async _reconcileImportedEmailPromotionIntent(
    emailId: string,
    claimToken: string,
    proofFingerprint: string,
    closeWriter: boolean,
  ): Promise<{
    status: "pending" | "finalized" | "integrity_blocked";
    proofFingerprint: string;
  }> {
    if (!/^[0-9a-f]{64}$/.test(proofFingerprint)) {
      throw new Error("Import promotion proof fingerprint is invalid");
    }
    const now = Date.now();
    await this._scheduleAlarmAt(now + 100);
    const leaseToken = crypto.randomUUID();
    const claim = this.ctx.storage.transactionSync(() => {
      const intent = [
        ...this.ctx.storage.sql.exec<{
          state: string;
          proof_fingerprint: string | null;
          writer_closed: number;
          claim_generation: number;
          lease_expires_at: number | null;
          reconciliation_phase: "validation" | "settlement" | null;
          reconciliation_cycle: number;
          validation_cursor: number;
          settlement_cursor: number;
          object_count: number;
        }>(
          `SELECT state, proof_fingerprint, writer_closed, claim_generation,
           lease_expires_at, reconciliation_phase, reconciliation_cycle,
           validation_cursor, settlement_cursor, object_count
           FROM import_promotion_intents
           WHERE email_id = ? AND claim_token = ? LIMIT 1`,
          emailId,
          claimToken,
        ),
      ][0];
      if (!intent || intent.proof_fingerprint !== proofFingerprint) {
        throw new Error(
          "Import promotion finalizer does not match durable intent",
        );
      }
      if (intent.state === "integrity_blocked") {
        return { terminal: "integrity_blocked" as const, objects: [] };
      }
      if (intent.state === "finalized") {
        return { terminal: "finalized" as const, objects: [] };
      }
      if (
        intent.state === "reconciling" &&
        intent.lease_expires_at !== null &&
        intent.lease_expires_at > now
      ) {
        return { terminal: "pending" as const, objects: [] };
      }
      if (
        !["recorded", "reconciling", "abandoned_watching"].includes(
          intent.state,
        )
      ) {
        throw new Error("Import promotion intent is not sealed");
      }
      if (!intent.reconciliation_phase) {
        throw new Error("Import promotion reconciliation phase is invalid");
      }
      const generation = intent.claim_generation + 1;
      this.ctx.storage.sql.exec(
        `UPDATE import_promotion_intents SET state = 'reconciling',
         writer_closed = CASE WHEN ? = 1 THEN 1 ELSE writer_closed END,
         claim_generation = ?, lease_token = ?, lease_expires_at = ?, updated_at = ?
         WHERE email_id = ? AND claim_token = ?`,
        closeWriter ? 1 : 0,
        generation,
        leaseToken,
        now + IMPORT_PROMOTION_LEASE_MS,
        now,
        emailId,
        claimToken,
      );
      const writerClosed = closeWriter || intent.writer_closed === 1;
      const cursor =
        intent.reconciliation_phase === "validation"
          ? intent.validation_cursor
          : intent.settlement_cursor;
      const objects = [
        ...this.ctx.storage.sql.exec<{
          ordinal: number;
          r2_key: string;
          byte_length: number;
          observation_state:
            | "authoritative"
            | "unowned_present"
            | "absent"
            | null;
          observation_cycle: number | null;
          observed_byte_length: number | null;
        }>(
          `SELECT ordinal, r2_key, byte_length, observation_state,
           observation_cycle, observed_byte_length
           FROM import_promotion_intent_objects
           WHERE email_id = ? AND claim_token = ? AND ordinal >= ?
           ORDER BY ordinal LIMIT ?`,
          emailId,
          claimToken,
          cursor,
          IMPORT_PROMOTION_RECONCILE_BATCH_SIZE,
        ),
      ];
      return {
        generation,
        writerClosed,
        phase: intent.reconciliation_phase,
        cycle: intent.reconciliation_cycle,
        cursor,
        objectCount: intent.object_count,
        objects,
      };
    });
    if ("terminal" in claim && claim.terminal) {
      return { status: claim.terminal, proofFingerprint };
    }

    // Durable Objects may interleave while this R2 network wait is pending. The
    // generation and lease below fence the result before any SQL is committed.
    // https://developers.cloudflare.com/durable-objects/reference/in-memory-state/
    const observations =
      claim.phase === "validation"
        ? await Promise.all(
            claim.objects.map(async (object) => ({
              object,
              present: await this.headR2Object(object.r2_key),
            })),
          )
        : [];
    const outcome = this.ctx.storage.transactionSync(() => {
      const current = [
        ...this.ctx.storage.sql.exec<{
          state: string;
          claim_generation: number;
          lease_token: string | null;
          reconciliation_phase: string | null;
          reconciliation_cycle: number;
          validation_cursor: number;
          settlement_cursor: number;
        }>(
          `SELECT state, claim_generation, lease_token, reconciliation_phase,
           reconciliation_cycle, validation_cursor, settlement_cursor
           FROM import_promotion_intents
           WHERE email_id = ? AND claim_token = ? LIMIT 1`,
          emailId,
          claimToken,
        ),
      ][0];
      if (
        !current ||
        current.state !== "reconciling" ||
        current.claim_generation !== claim.generation ||
        current.lease_token !== leaseToken ||
        current.reconciliation_phase !== claim.phase ||
        current.reconciliation_cycle !== claim.cycle ||
        (claim.phase === "validation"
          ? current.validation_cursor
          : current.settlement_cursor) !== claim.cursor
      )
        return { status: "pending" as const, nextAt: now + 100 };

      const blockIntent = () => {
        this.ctx.storage.sql.exec(
          `UPDATE import_promotion_intents SET state = 'integrity_blocked',
           reconciliation_phase = 'validation', validation_cursor = 0,
           settlement_cursor = 0, lease_token = NULL, lease_expires_at = NULL,
           updated_at = ?
           WHERE email_id = ? AND claim_token = ?`,
          now,
          emailId,
          claimToken,
        );
        return { status: "integrity_blocked" as const, nextAt: null };
      };

      if (claim.objects.length === 0 && claim.cursor < claim.objectCount) {
        return blockIntent();
      }

      if (claim.phase === "validation") {
        let blocked = false;
        const recordedObservations: Array<{
          ordinal: number;
          state: "authoritative" | "unowned_present" | "absent";
          observedByteLength: number | null;
        }> = [];
        for (const { object, present } of observations) {
          const authoritative = [
            ...this.ctx.storage.sql.exec<{ size: number }>(
              `SELECT size FROM attachments
               WHERE email_id = ?
               AND COALESCE(r2_key,
                 'attachments/' || email_id || '/' || id || '/' || filename) = ?
               LIMIT 1`,
              emailId,
              object.r2_key,
            ),
          ][0];
          if (authoritative) {
            if (
              authoritative.size !== object.byte_length ||
              !present ||
              present.size !== object.byte_length
            ) {
              blocked = true;
              this.ctx.storage.sql.exec(
                `UPDATE import_promotion_intent_objects
                 SET resolution = 'integrity_blocked', last_observed_at = ?
                 WHERE email_id = ? AND claim_token = ? AND ordinal = ?`,
                now,
                emailId,
                claimToken,
                object.ordinal,
              );
              continue;
            }
            recordedObservations.push({
              ordinal: object.ordinal,
              state: "authoritative",
              observedByteLength: present.size,
            });
          } else if (present && present.size !== object.byte_length) {
            blocked = true;
            this.ctx.storage.sql.exec(
              `UPDATE import_promotion_intent_objects
               SET resolution = 'integrity_blocked', last_observed_at = ?
               WHERE email_id = ? AND claim_token = ? AND ordinal = ?`,
              now,
              emailId,
              claimToken,
              object.ordinal,
            );
          } else {
            recordedObservations.push({
              ordinal: object.ordinal,
              state: present ? "unowned_present" : "absent",
              observedByteLength: present?.size ?? null,
            });
          }
        }
        if (blocked) return blockIntent();
        if (
          !this._adoptR2OwnershipSync(
            observations
              .filter(({ object }) =>
                recordedObservations.some(
                  (observation) =>
                    observation.ordinal === object.ordinal &&
                    observation.state === "authoritative",
                ),
              )
              .map(({ object }) => ({
                r2Key: object.r2_key,
                projectionAttemptId: null,
              })),
          )
        ) {
          return blockIntent();
        }
        for (const observation of recordedObservations) {
          this.ctx.storage.sql.exec(
            `UPDATE import_promotion_intent_objects
             SET observation_state = ?, observation_cycle = ?,
                 observed_byte_length = ?, last_observed_at = ?
             WHERE email_id = ? AND claim_token = ? AND ordinal = ?`,
            observation.state,
            claim.cycle,
            observation.observedByteLength,
            now,
            emailId,
            claimToken,
            observation.ordinal,
          );
        }
        const nextCursor = claim.cursor + claim.objects.length;
        const validationComplete = nextCursor === claim.objectCount;
        if (validationComplete) {
          const validationCount =
            [
            ...this.ctx.storage.sql.exec<{ total: number }>(
              `SELECT COUNT(*) AS total
               FROM import_promotion_intent_objects
               WHERE email_id = ? AND claim_token = ?
               AND observation_cycle = ?
               AND (
                 (observation_state = 'absent' AND observed_byte_length IS NULL)
                 OR (observation_state IN ('authoritative', 'unowned_present')
                   AND observed_byte_length = byte_length)
               )`,
              emailId,
              claimToken,
              claim.cycle,
            ),
          ][0]?.total ?? 0;
          if (validationCount !== claim.objectCount) return blockIntent();
        }
        const nextAt = now + 100;
        this.ctx.storage.sql.exec(
          `UPDATE import_promotion_intents SET state = ?,
           reconciliation_phase = ?, validation_cursor = ?,
           settlement_cursor = 0, lease_token = NULL, lease_expires_at = NULL,
           next_reconcile_at = ?, updated_at = ?
           WHERE email_id = ? AND claim_token = ?`,
          claim.writerClosed ? "recorded" : "abandoned_watching",
          validationComplete ? "settlement" : "validation",
          nextCursor,
          nextAt,
          now,
          emailId,
          claimToken,
        );
        return { status: "pending" as const, nextAt };
      }

      if (
        claim.objects.some(
          (object) =>
            object.observation_cycle !== claim.cycle ||
            object.observation_state === null ||
            (object.observation_state !== "absent" &&
              object.observed_byte_length !== object.byte_length),
        )
      ) {
        throw new Error("Import promotion settlement evidence is incomplete");
      }
      this._enqueueUnownedR2DeletionSync(
        claim.objects
          .filter((object) => object.observation_state === "unowned_present")
          .map((object) => ({
            r2Key: object.r2_key,
            emailId,
            projectionAttemptId: null,
          })),
        new Date(now).toISOString(),
      );
      for (const object of claim.objects) {
        const resolution =
          object.observation_state === "authoritative"
            ? "retained"
            : object.observation_state === "unowned_present"
              ? "outboxed"
              : "absent";
        this.ctx.storage.sql.exec(
          `UPDATE import_promotion_intent_objects
           SET resolution = ?, last_observed_at = ?
           WHERE email_id = ? AND claim_token = ? AND ordinal = ?`,
          resolution,
          now,
          emailId,
          claimToken,
          object.ordinal,
        );
      }
      const nextCursor = claim.cursor + claim.objects.length;
      if (nextCursor === claim.objectCount) {
        const counts = [
          ...this.ctx.storage.sql.exec<{
            retained: number;
            outboxed: number;
            absent: number;
          }>(
            `SELECT
             COALESCE(SUM(CASE WHEN resolution = 'retained' THEN 1 ELSE 0 END), 0) AS retained,
             COALESCE(SUM(CASE WHEN resolution = 'outboxed' THEN 1 ELSE 0 END), 0) AS outboxed,
             COALESCE(SUM(CASE WHEN resolution = 'absent' THEN 1 ELSE 0 END), 0) AS absent
             FROM import_promotion_intent_objects
             WHERE email_id = ? AND claim_token = ?`,
            emailId,
            claimToken,
          ),
        ][0] ?? { retained: 0, outboxed: 0, absent: 0 };
        if (!claim.writerClosed && (counts.outboxed > 0 || counts.absent > 0)) {
          const nextAt = now + IMPORT_PROMOTION_ABANDONED_WATCH_MS;
          this.ctx.storage.sql.exec(
            `UPDATE import_promotion_intents SET state = 'abandoned_watching',
             reconciliation_phase = 'validation',
             reconciliation_cycle = reconciliation_cycle + 1,
             validation_cursor = 0, settlement_cursor = 0,
             lease_token = NULL, lease_expires_at = NULL,
             next_reconcile_at = ?, updated_at = ?
             WHERE email_id = ? AND claim_token = ?`,
            nextAt,
            now,
            emailId,
            claimToken,
          );
          return { status: "pending" as const, nextAt };
        }
        this.ctx.storage.sql.exec(
          `UPDATE import_promotion_intents SET state = 'finalized',
           reconciliation_phase = NULL, settlement_cursor = ?,
           lease_token = NULL, lease_expires_at = NULL,
           retained_count = ?, outboxed_count = ?, absent_count = ?,
           finalized_at = ?, updated_at = ?
           WHERE email_id = ? AND claim_token = ?`,
          nextCursor,
          counts.retained,
          counts.outboxed,
          counts.absent,
          now,
          now,
          emailId,
          claimToken,
        );
        this.ctx.storage.sql.exec(
          `DELETE FROM import_generation_claims
           WHERE message_id = ? AND claim_token = ?`,
          emailId,
          claimToken,
        );
        return { status: "finalized" as const, nextAt: null };
      }
      const nextAt = now + 100;
      this.ctx.storage.sql.exec(
        `UPDATE import_promotion_intents SET state = ?, lease_token = NULL,
         lease_expires_at = NULL, settlement_cursor = ?,
         next_reconcile_at = ?, updated_at = ?
         WHERE email_id = ? AND claim_token = ?`,
        claim.writerClosed ? "recorded" : "abandoned_watching",
        nextCursor,
        nextAt,
        now,
        emailId,
        claimToken,
      );
      return { status: "pending" as const, nextAt };
    });
    if (outcome.nextAt !== null) await this._scheduleAlarmAt(outcome.nextAt);
    return { status: outcome.status, proofFingerprint };
  }
}
