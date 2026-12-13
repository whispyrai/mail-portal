import { eq, and, or, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { storedAttachmentKey } from "../lib/attachments";
import { type InboundDerivedContentRepairAttemptIdentity, type InboundDerivedContentRepairAttemptTerminal, type InboundDerivedContentRepairCommand, type InboundDerivedContentRepairResult } from "../lib/inbound-projection-contract.ts";
import { inboundDerivedContentRepairCommandFingerprint } from "../lib/inbound-derived-content-repair-attempt.ts";
import { classifyInboundDerivedContentCleanup, projectionAttemptIdFromDerivedContentKey, validateInboundDerivedContentCleanupProof, validateInboundDerivedContentProjectionProof, validateInboundDerivedContentCleanupRequest, type InboundDerivedContentCleanupInput } from "../lib/inbound-derived-content-cleanup.ts";
import { readAiSearchInterpreterCatalog } from "../lib/ai-search-interpreter-catalog.ts";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import { normalizeMailAddress } from "../lib/mail-address.ts";
import { createSemanticIndex } from "../lib/semantic-index.ts";
import { SEMANTIC_SCHEDULER_MAILBOX_KEY, SEMANTIC_SCHEDULER_FAILURES_KEY, insertSqliteRowsBounded } from "./mailbox-support.ts";
import { MailboxInbound } from "./mailbox-inbound.ts";

export abstract class MailboxDerivedContent extends MailboxInbound {
  async repairInboundDerivedContent(
    command: InboundDerivedContentRepairCommand,
  ): Promise<InboundDerivedContentRepairResult> {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        command.attemptId,
      ) ||
      !/^[a-f0-9]{64}$/.test(command.commandFingerprint) ||
      !command.emailId ||
      command.emailId.length > 300 ||
      !Number.isSafeInteger(command.expectedGeneration) ||
      command.expectedGeneration < 1 ||
      !/^[a-zA-Z0-9_-]{8,100}$/.test(command.markerId) ||
      command.attachments.some(
        (attachment) =>
          attachment.email_id !== command.emailId ||
          !attachment.r2_key ||
          attachment.size < 0,
      ) ||
      command.bodyObjects.some(
        (bodyObject) =>
          bodyObject.email_id !== command.emailId || bodyObject.byte_length < 0,
      )
    )
      throw new Error("Inbound derived-content repair command is invalid");
    const repairProof = validateInboundDerivedContentProjectionProof({
      emailId: command.emailId,
      projectionAttemptId: command.attemptId,
      objects: [
        ...command.attachments.map((attachment) => ({
          r2Key: attachment.r2_key!,
          byteLength: attachment.size,
        })),
        ...command.bodyObjects.map((bodyObject) => ({
          r2Key: bodyObject.r2_key,
          byteLength: bodyObject.byte_length,
        })),
      ],
    });
    const attachmentPrefix = `attachments/${command.emailId}/${command.attemptId}/`;
    const bodyPrefix = `email-bodies/${command.emailId}/${command.attemptId}/`;
    if (
      !command.attachments.every((attachment) =>
        attachment.r2_key!.startsWith(attachmentPrefix),
      ) ||
      !command.bodyObjects.every((bodyObject) =>
        bodyObject.r2_key.startsWith(bodyPrefix),
      )
    ) {
      throw new Error("Inbound derived-content repair command is invalid");
    }

    const newKeys = new Set(repairProof.map(({ r2Key }) => r2Key));
    if (
      newKeys.size !==
      command.attachments.length + command.bodyObjects.length
    )
      throw new Error("Inbound derived-content repair keys must be unique");
    const { commandFingerprint, ...commandWithoutFingerprint } = command;
    if (
      (await inboundDerivedContentRepairCommandFingerprint(
        commandWithoutFingerprint,
      )) !== commandFingerprint
    )
      throw new Error("Inbound derived-content repair fingerprint is invalid");

    // Register cleanup delivery before accepting a repair. The input gate keeps
    // the alarm from running until this event completes; a rejected or stale
    // repair leaves only a harmless alarm with no due work.
    await this._scheduleAlarmAt(Date.now() + 100);
    const repairedAt = new Date().toISOString();
    const result =
      this.ctx.storage.transactionSync<InboundDerivedContentRepairResult>(
        () => {
          const existingAttempt = this.db
            .select()
            .from(schema.inboundDerivedContentRepairAttempts)
            .where(
              eq(
                schema.inboundDerivedContentRepairAttempts.attempt_id,
                command.attemptId,
              ),
            )
            .get();
          if (existingAttempt) {
            if (
              existingAttempt.email_id !== command.emailId ||
              existingAttempt.expected_generation !==
                command.expectedGeneration ||
              existingAttempt.marker_id !== command.markerId ||
              existingAttempt.command_fingerprint !== command.commandFingerprint
            )
              throw new Error(
                "Inbound repair attempt identity cannot be reused",
              );
            if (existingAttempt.outcome === "committed") {
              if (existingAttempt.result_generation === null) {
                throw new Error(
                  "Committed inbound repair attempt has no generation",
                );
              }
              return {
                status: "repaired",
                generation: existingAttempt.result_generation,
              };
            }
            if (
              existingAttempt.outcome === "abandoned" ||
              existingAttempt.outcome === "rejected"
            )
              return { status: "stale_marker" };
          }
          const finishAttempt = (
            outcome: "committed" | "rejected",
            result: InboundDerivedContentRepairResult,
          ) => {
            const resultGeneration =
              outcome === "committed" ? (result.generation ?? null) : null;
            if (outcome === "committed" && resultGeneration === null) {
              throw new Error(
                "Committed inbound repair result has no generation",
              );
            }
            this.db
              .insert(schema.inboundDerivedContentRepairAttempts)
              .values({
                attempt_id: command.attemptId,
                email_id: command.emailId,
                expected_generation: command.expectedGeneration,
                marker_id: command.markerId,
                command_fingerprint: command.commandFingerprint,
                outcome,
                result_generation: resultGeneration,
                recorded_at: repairedAt,
              })
              .onConflictDoUpdate({
                target: schema.inboundDerivedContentRepairAttempts.attempt_id,
                set: {
                  outcome,
                  result_generation: resultGeneration,
                  recorded_at: repairedAt,
                },
              })
              .run();
            return result;
          };
          if (
            this.db
              .select({ id: schema.emailDeletionTombstones.id })
              .from(schema.emailDeletionTombstones)
              .where(eq(schema.emailDeletionTombstones.id, command.emailId))
              .get()
          )
            return finishAttempt("rejected", { status: "deleted" });
          const email = this.db
            .select({
              id: schema.emails.id,
              recipientMemoryOrigin: schema.emails.recipient_memory_origin,
            })
            .from(schema.emails)
            .where(eq(schema.emails.id, command.emailId))
            .get();
          if (!email) return finishAttempt("rejected", { status: "missing" });
          if (
            email.recipientMemoryOrigin !== RecipientMemoryOrigins.LIVE_INBOUND
          ) {
            return finishAttempt("rejected", { status: "not_live_inbound" });
          }
          this.db
            .insert(schema.inboundDerivedContentState)
            .values({ email_id: command.emailId })
            .onConflictDoNothing()
            .run();
          const state = this.db
            .select()
            .from(schema.inboundDerivedContentState)
            .where(
              eq(schema.inboundDerivedContentState.email_id, command.emailId),
            )
            .get();
          if (!state)
            throw new Error("Inbound derived-content state is unavailable");
          if (state.last_repair_marker_id === command.markerId) {
            return finishAttempt("rejected", {
              status: "already_repaired",
              generation: state.generation,
            });
          }
          if (state.generation !== command.expectedGeneration) {
            return finishAttempt("rejected", {
              status: "stale_marker",
              generation: state.generation,
            });
          }
          const oldAttachments = this.db
            .select()
            .from(schema.attachments)
            .where(eq(schema.attachments.email_id, command.emailId))
            .all();
          const oldBodyObjects = this.db
            .select({ r2Key: schema.emailBodyObjects.r2_key })
            .from(schema.emailBodyObjects)
            .where(eq(schema.emailBodyObjects.email_id, command.emailId))
            .all();
          const currentAuthoritativeKeys = new Set([
            ...oldAttachments.map((attachment) =>
              storedAttachmentKey(attachment),
            ),
            ...oldBodyObjects.map((bodyObject) => bodyObject.r2Key),
          ]);
          if (
            !this._adoptR2OwnershipSync(
              [...newKeys].map((r2Key) => ({
                r2Key,
                projectionAttemptId: command.attemptId,
              })),
            )
          ) {
            this._enqueueUnownedR2DeletionSync(
              [...newKeys]
                .filter((r2Key) => !currentAuthoritativeKeys.has(r2Key))
                .map((r2Key) => ({
                  r2Key,
                  emailId: command.emailId,
                  projectionAttemptId: command.attemptId,
                })),
              repairedAt,
            );
            return finishAttempt("rejected", {
              status: "cleanup_conflict",
              generation: state.generation,
            });
          }
          const supersededKeys = [
            ...oldAttachments.map((attachment) =>
              storedAttachmentKey(attachment),
            ),
            ...oldBodyObjects.map((bodyObject) => bodyObject.r2Key),
          ].filter((key) => !newKeys.has(key));
          for (const key of supersededKeys) {
            this._enqueueR2DeletionSync({
              r2Key: key,
              emailId: command.emailId,
              projectionAttemptId: projectionAttemptIdFromDerivedContentKey(
                command.emailId,
                key,
              ),
              createdAt: repairedAt,
            });
          }
          this.db
            .delete(schema.attachments)
            .where(eq(schema.attachments.email_id, command.emailId))
            .run();
          this.db
            .delete(schema.emailBodyObjects)
            .where(eq(schema.emailBodyObjects.email_id, command.emailId))
            .run();
          if (command.attachments.length > 0) {
            insertSqliteRowsBounded(command.attachments, 10, (chunk) => {
              this.db.insert(schema.attachments).values(chunk).run();
            });
          }
          if (command.bodyObjects.length > 0) {
            insertSqliteRowsBounded(command.bodyObjects, 8, (chunk) => {
              this.db.insert(schema.emailBodyObjects).values(chunk).run();
            });
          }
          this.db
            .update(schema.emails)
            .set({ body: command.body })
            .where(eq(schema.emails.id, command.emailId))
            .run();
          const generation = state.generation + 1;
          this.db
            .update(schema.inboundDerivedContentState)
            .set({
              generation,
              last_repair_marker_id: command.markerId,
              last_repaired_at: repairedAt,
            })
            .where(
              eq(schema.inboundDerivedContentState.email_id, command.emailId),
            )
            .run();
          return finishAttempt("committed", { status: "repaired", generation });
        },
      );
    return result;
  }

  async enqueueUnownedInboundDerivedContentCleanup(
    input: InboundDerivedContentCleanupInput,
  ): Promise<{ queued: number; retained: number; absent: number }> {
    const proof =
      "objects" in input
        ? validateInboundDerivedContentCleanupProof(input)
        : validateInboundDerivedContentCleanupRequest(input).map((r2Key) => ({
            r2Key,
            byteLength: null,
          }));
    const observedSizes = new Map<string, number | null>();
    for (const candidate of proof) {
      const object = await this.env.BUCKET.head(candidate.r2Key);
      observedSizes.set(candidate.r2Key, object?.size ?? null);
    }

    await this._scheduleAlarmAt(Date.now() + 100);
    const createdAt = new Date().toISOString();
    return this.ctx.storage.transactionSync(() => {
      const owned = new Map([
        ...this.db
          .select()
          .from(schema.attachments)
          .where(eq(schema.attachments.email_id, input.emailId))
          .all()
          .map(
            (attachment) =>
              [storedAttachmentKey(attachment), attachment.size] as const,
          ),
        ...this.db
          .select({
            r2Key: schema.emailBodyObjects.r2_key,
            byteLength: schema.emailBodyObjects.byte_length,
          })
          .from(schema.emailBodyObjects)
          .where(eq(schema.emailBodyObjects.email_id, input.emailId))
          .all()
          .map(
            (bodyObject) => [bodyObject.r2Key, bodyObject.byteLength] as const,
          ),
      ]);
      const cleanup = classifyInboundDerivedContentCleanup(
        proof,
        observedSizes,
        owned,
      );
      for (const candidate of cleanup.queued) {
        this._enqueueR2DeletionSync({
          r2Key: candidate.r2Key,
          emailId: input.emailId,
          projectionAttemptId: input.projectionAttemptId,
          createdAt,
        });
      }
      return {
        queued: cleanup.queued.length,
        retained: cleanup.retained,
        absent: cleanup.absent,
      };
    });
  }

  async finalizeInboundDerivedContentRepairAttempt(
    identity: InboundDerivedContentRepairAttemptIdentity,
  ): Promise<InboundDerivedContentRepairAttemptTerminal> {
    if (
      !/^[a-zA-Z0-9_-]{8,100}$/.test(identity.attemptId) ||
      !/^[a-f0-9]{64}$/.test(identity.commandFingerprint) ||
      !identity.emailId ||
      identity.emailId.length > 300 ||
      !Number.isSafeInteger(identity.expectedGeneration) ||
      identity.expectedGeneration < 1 ||
      !/^[a-zA-Z0-9_-]{8,100}$/.test(identity.markerId)
    )
      throw new Error("Inbound repair attempt identity is invalid");
    const recordedAt = new Date().toISOString();
    // Per Cloudflare Durable Objects SQLite storage docs
    // (developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactions),
    // transactionSync accepts only synchronous storage work and rolls back on throw.
    // Keep this terminal race wholly inside that transaction.
    return this.ctx.storage.transactionSync(() => {
      const existing = this.db
        .select()
        .from(schema.inboundDerivedContentRepairAttempts)
        .where(
          eq(
            schema.inboundDerivedContentRepairAttempts.attempt_id,
            identity.attemptId,
          ),
        )
        .get();
      if (existing) {
        if (
          existing.email_id !== identity.emailId ||
          existing.expected_generation !== identity.expectedGeneration ||
          existing.marker_id !== identity.markerId ||
          existing.command_fingerprint !== identity.commandFingerprint
        )
          throw new Error("Inbound repair attempt identity cannot be reused");
        if (existing.outcome === "committed") {
          if (existing.result_generation === null) {
            throw new Error(
              "Committed inbound repair attempt has no generation",
            );
          }
          return {
            outcome: "committed",
            generation: existing.result_generation,
          };
        }
        return { outcome: existing.outcome };
      }
      this.db
        .insert(schema.inboundDerivedContentRepairAttempts)
        .values({
          attempt_id: identity.attemptId,
          email_id: identity.emailId,
          expected_generation: identity.expectedGeneration,
          marker_id: identity.markerId,
          command_fingerprint: identity.commandFingerprint,
          outcome: "abandoned",
          result_generation: null,
          recorded_at: recordedAt,
        })
        .run();
      return { outcome: "abandoned" };
    });
  }

  /** Read folder and label identity only, without healing or changing mail. */
  async getAiSearchInterpreterCatalog() {
    return readAiSearchInterpreterCatalog(this.ctx.storage.sql);
  }

  /** Advance the bounded local semantic projection and return truthful readiness. */
  async prepareSemanticIndex() {
    if (!this._semanticPreparation) {
      this._semanticPreparation = createSemanticIndex({
        store: this.ctx.storage,
      })
        .prepare()
        .finally(() => {
          this._semanticPreparation = null;
        });
    }
    return this._semanticPreparation;
  }

  async readSemanticIndexReadiness() {
    return createSemanticIndex({ store: this.ctx.storage }).readiness();
  }

  /** Persist one autonomous semantic continuation lane for this Mailbox. */
  async scheduleSemanticIndexAdvance(mailboxId: string) {
    const normalized = normalizeMailAddress(mailboxId);
    if (!normalized || normalized !== mailboxId) {
      throw new Error(
        "Semantic scheduler received an invalid Mailbox identity",
      );
    }
    const existing = await this.ctx.storage.get<string>(
      SEMANTIC_SCHEDULER_MAILBOX_KEY,
    );
    if (existing && existing !== normalized) {
      throw new Error("Semantic scheduler Mailbox identity changed");
    }
    if (!existing)
      await this.ctx.storage.put(SEMANTIC_SCHEDULER_MAILBOX_KEY, normalized);
    await this._scheduleAlarmAt(Date.now() + 100);
  }

  /** Operator repair primitive. The next alarm rebuilds solely from current mail truth. */
  async rebuildSemanticIndex(mailboxId: string) {
    const normalized = normalizeMailAddress(mailboxId);
    if (!normalized || normalized !== mailboxId) {
      throw new Error("Semantic rebuild received an invalid Mailbox identity");
    }
    const existing = await this.ctx.storage.get<string>(
      SEMANTIC_SCHEDULER_MAILBOX_KEY,
    );
    if (existing && existing !== normalized) {
      throw new Error("Semantic rebuild Mailbox identity changed");
    }
    createSemanticIndex({ store: this.ctx.storage }).rebuild();
    await this.ctx.storage.put(SEMANTIC_SCHEDULER_MAILBOX_KEY, normalized);
    await this.ctx.storage.delete(SEMANTIC_SCHEDULER_FAILURES_KEY);
    await this._scheduleAlarmAt(Date.now() + 100);
  }

  /** Lease bounded opaque vector mutations. Content never persists outside this RPC. */
  async leaseSemanticIndexJobs(
    leaseToken: string,
    nowMs: number,
    leaseMs: number,
    limit: number,
  ) {
    return createSemanticIndex({ store: this.ctx.storage }).leaseJobs(
      leaseToken,
      nowMs,
      leaseMs,
      limit,
    );
  }

  async submitSemanticIndexJobs(
    jobs: Array<{ vectorId: string; leaseToken: string }>,
    mutationId: string,
    submittedAt: number,
  ) {
    return createSemanticIndex({ store: this.ctx.storage }).submitJobs(
      jobs,
      mutationId,
      submittedAt,
    );
  }

  async retrySemanticIndexJobs(
    jobs: Array<{
      vectorId: string;
      leaseToken: string;
      nextAttemptAt: number;
      errorCode: string;
      failedAt: number;
    }>,
  ) {
    return createSemanticIndex({ store: this.ctx.storage }).retryJobs(jobs);
  }

  async deferSemanticIndexJobs(
    jobs: Array<{
      vectorId: string;
      leaseToken: string;
      nextAttemptAt: number;
      reasonCode: string;
      deferredAt: number;
    }>,
  ) {
    return createSemanticIndex({ store: this.ctx.storage }).deferJobs(jobs);
  }

  async listSubmittedSemanticIndexJobs(limit: number, observedAt: number) {
    return createSemanticIndex({ store: this.ctx.storage }).dueSubmittedJobs(
      observedAt,
      limit,
    );
  }

  async confirmSemanticIndexVisibility(
    observations: Array<{ vectorId: string; visible: boolean }>,
    observedAt: number,
  ) {
    createSemanticIndex({ store: this.ctx.storage }).confirmVisibility(
      observations,
      observedAt,
    );
  }

  async leaseSemanticAttachmentExtraction(
    leaseToken: string,
    nowMs: number,
    leaseMs: number,
  ) {
    return createSemanticIndex({
      store: this.ctx.storage,
    }).leaseAttachmentExtraction(leaseToken, nowMs, leaseMs);
  }

  async completeSemanticAttachmentExtraction(
    completion: Parameters<
      ReturnType<typeof createSemanticIndex>["completeAttachmentExtraction"]
    >[0],
  ) {
    return createSemanticIndex({
      store: this.ctx.storage,
    }).completeAttachmentExtraction(completion);
  }

  async rejectSemanticAttachmentExtraction(
    input: Parameters<
      ReturnType<typeof createSemanticIndex>["rejectAttachmentExtraction"]
    >[0],
  ) {
    return createSemanticIndex({
      store: this.ctx.storage,
    }).rejectAttachmentExtraction(input);
  }

  async retrySemanticAttachmentExtraction(
    input: Parameters<
      ReturnType<typeof createSemanticIndex>["retryAttachmentExtraction"]
    >[0],
  ) {
    return createSemanticIndex({
      store: this.ctx.storage,
    }).retryAttachmentExtraction(input);
  }

  async resolveSemanticCandidates(
    candidates: ReadonlyArray<{ vectorId: string; score: number }>,
  ) {
    const semanticIndex = createSemanticIndex({ store: this.ctx.storage });
    const initiallyResolved = semanticIndex.resolveCandidates(candidates);
    const attachmentAuthority = new Map<string, boolean>();
    await Promise.all(
      initiallyResolved.map(async (candidate) => {
        if (
          candidate.source !== "attachment" ||
          !candidate.attachmentId ||
          !candidate.attachmentStorageFilename
        )
          return;
        const attachment = this.db
          .select()
          .from(schema.attachments)
          .where(
            and(
              eq(schema.attachments.id, candidate.attachmentId),
              eq(schema.attachments.email_id, candidate.messageId),
            ),
          )
          .get();
        const object = attachment
          ? await this.env.BUCKET.head(storedAttachmentKey(attachment))
          : null;
        const authoritative = Boolean(
          object &&
          object.version === candidate.r2Version &&
          object.etag === candidate.r2Etag &&
          object.size === candidate.actualSize,
        );
        if (!authoritative) {
          semanticIndex.invalidateAttachmentAuthority({
            vectorId: candidate.vectorId,
            attachmentId: candidate.attachmentId,
            sourceFingerprint: candidate.sourceFingerprint,
            r2Version: candidate.r2Version,
            r2Etag: candidate.r2Etag,
            actualSize: candidate.actualSize,
            errorCode: object ? "r2_authority_changed" : "r2_object_missing",
          });
        }
        attachmentAuthority.set(candidate.vectorId, authoritative);
      }),
    );
    const current = semanticIndex
      .resolveCandidates(candidates)
      .filter(
        (candidate) =>
          candidate.source === "message" ||
          attachmentAuthority.get(candidate.vectorId) === true,
      );
    return {
      candidates: current,
      readiness: semanticIndex.readiness(),
    };
  }

  /** Coordinate paid brief inference across every Worker isolate for this mailbox. */
  protected async _claimBriefGeneration(
    cacheKey: string,
    ownerUserId: string,
    claimToken: string,
    expiresAt: number,
  ) {
    const now = Date.now();
    if (
      cacheKey.length < 20 ||
      cacheKey.length > 300 ||
      ownerUserId.length < 1 ||
      ownerUserId.length > 200 ||
      claimToken.length < 16 ||
      claimToken.length > 200 ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now ||
      expiresAt > now + 5 * 60 * 1_000
    ) {
      throw new Error("Today brief generation claim is invalid");
    }
    const current = [
      ...this.ctx.storage.sql.exec<{
        owner_user_id: string;
        claim_token: string;
        expires_at: number;
      }>(
        `SELECT owner_user_id, claim_token, expires_at
				 FROM today_brief_generation_claims
				 WHERE cache_key = ?1 LIMIT 1`,
        cacheKey,
      ),
    ][0];
    if (current && current.expires_at > now) {
      const sameOwner =
        current.owner_user_id === ownerUserId &&
        current.claim_token === claimToken;
      if (sameOwner && expiresAt > current.expires_at) {
        this.ctx.storage.sql.exec(
          `UPDATE today_brief_generation_claims SET expires_at = ?2
					 WHERE cache_key = ?1 AND owner_user_id = ?3 AND claim_token = ?4`,
          cacheKey,
          expiresAt,
          ownerUserId,
          claimToken,
        );
      }
      return sameOwner;
    }
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO today_brief_generation_claims
			 (cache_key, owner_user_id, claim_token, expires_at, created_at)
			 VALUES (?1, ?2, ?3, ?4, ?5)`,
      cacheKey,
      ownerUserId,
      claimToken,
      expiresAt,
      now,
    );
    return true;
  }

  protected async _releaseBriefGeneration(
    cacheKey: string,
    ownerUserId: string,
    claimToken: string,
  ) {
    if (
      cacheKey.length < 20 ||
      cacheKey.length > 300 ||
      ownerUserId.length < 1 ||
      ownerUserId.length > 200 ||
      claimToken.length < 16 ||
      claimToken.length > 200
    ) {
      return false;
    }
    const before =
      [
        ...this.ctx.storage.sql.exec<{ total: number }>(
          `SELECT COUNT(*) AS total FROM today_brief_generation_claims
				 WHERE cache_key = ?1 AND owner_user_id = ?2 AND claim_token = ?3`,
          cacheKey,
          ownerUserId,
          claimToken,
        ),
      ][0]?.total ?? 0;
    if (before === 0) return false;
    this.ctx.storage.sql.exec(
      `DELETE FROM today_brief_generation_claims
			 WHERE cache_key = ?1 AND owner_user_id = ?2 AND claim_token = ?3`,
      cacheKey,
      ownerUserId,
      claimToken,
    );
    return true;
  }
}
