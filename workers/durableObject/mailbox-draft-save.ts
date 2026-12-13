import { apply } from "./commands.ts";
import { eq, and, or, desc, lte, sql, type SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import { storedAttachmentKey } from "../lib/attachments";
import { ATTACHMENT_LIMITS } from "../../shared/attachments";
import { type ActivityActor } from "../lib/activity";
import { earliestMailboxAlarm, type AttachmentData, DRAFT_SAVE_REPLAY_RETENTION_MS, DRAFT_SAVE_PRUNE_BATCH, DRAFT_SAVE_CLEANUP_INITIAL_DELAY_MS, decodeDraftSaveDestinationPlan, insertSqliteRowsBounded } from "./mailbox-support.ts";
import { MailboxConversations } from "./mailbox-conversations.ts";

export abstract class MailboxDraftSave extends MailboxConversations {
  async claimDraftSave(input: {
    saveKey: string;
    fingerprint: string;
    draftId: string;
    expectedVersion: number;
    claimToken: string;
    claimExpiresAt: number;
  }) {
    const claim = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      const retentionCutoff = new Date(
        now - DRAFT_SAVE_REPLAY_RETENTION_MS,
      ).toISOString();
      this.ctx.storage.sql.exec(
        `DELETE FROM draft_save_operations
				 WHERE save_key IN (
					SELECT save_key
					FROM draft_save_operations
					WHERE state IN ('committed', 'aborted')
					  AND updated_at <= ?
					ORDER BY updated_at, save_key
					LIMIT ?
				 )`,
        retentionCutoff,
        DRAFT_SAVE_PRUNE_BATCH,
      );
      const existingOperation = this.db
        .select()
        .from(schema.draftSaveOperations)
        .where(eq(schema.draftSaveOperations.save_key, input.saveKey))
        .get();
      if (
        existingOperation &&
        (existingOperation.fingerprint !== input.fingerprint ||
          existingOperation.draft_id !== input.draftId ||
          existingOperation.expected_version !== input.expectedVersion)
      ) {
        return { status: "key_conflict" as const };
      }
      if (existingOperation?.state === "committed") {
        return {
          status: "committed" as const,
          draftId: existingOperation.draft_id,
          committedVersion: existingOperation.committed_version,
          claimToken: existingOperation.claim_token,
		  draft: this._readDraftSnapshot(existingOperation.draft_id),
        };
      }
      if (
        existingOperation?.state === "claimed" &&
        existingOperation.claim_expires_at > now
      ) {
        return { status: "in_progress" as const };
      }

      const expiredOperations = this.db
        .select({
          saveKey: schema.draftSaveOperations.save_key,
          destinationKeys: schema.draftSaveOperations.destination_keys,
          claimToken: schema.draftSaveOperations.claim_token,
        })
        .from(schema.draftSaveOperations)
        .where(
          and(
            eq(schema.draftSaveOperations.draft_id, input.draftId),
            eq(
              schema.draftSaveOperations.expected_version,
              input.expectedVersion,
            ),
            eq(schema.draftSaveOperations.state, "claimed"),
            lte(schema.draftSaveOperations.claim_expires_at, now),
          ),
        )
        .all();
      const staleCleanupPlans = expiredOperations.flatMap((operation) => {
        const plan = decodeDraftSaveDestinationPlan(operation.destinationKeys);
        if (plan.ok && plan.keys.length === 0) return [];
        return [{
          destinationKeys: plan.ok ? plan.keys : [],
          serializedDestinationKeys: plan.ok
            ? JSON.stringify(plan.keys)
            : operation.destinationKeys,
          promotionOwner: operation.claimToken ?? operation.saveKey,
          integrityFailure: !plan.ok,
        }];
      });
      const stalePromotions = staleCleanupPlans.flatMap((plan) =>
        plan.integrityFailure
          ? []
          : [{
              destinationKeys: plan.destinationKeys,
              promotionOwner: plan.promotionOwner,
            }],
      );
      const occurredAt = new Date(now).toISOString();
      for (const stalePlan of staleCleanupPlans) {
        this.db
          .insert(schema.draftSaveCleanupIntents)
          .values({
            claim_token: stalePlan.promotionOwner,
            draft_id: input.draftId,
            destination_keys: stalePlan.serializedDestinationKeys,
            next_attempt_at: now + DRAFT_SAVE_CLEANUP_INITIAL_DELAY_MS,
            verify_until: now + DRAFT_SAVE_REPLAY_RETENTION_MS,
            attempts: 0,
            state: stalePlan.integrityFailure ? "parked" : "pending",
            last_error_code: stalePlan.integrityFailure
              ? "draft_save_destination_plan_invalid"
              : null,
            parked_at: stalePlan.integrityFailure ? now : null,
            updated_at: occurredAt,
          })
          .onConflictDoUpdate({
            target: schema.draftSaveCleanupIntents.claim_token,
            set: {
              destination_keys: stalePlan.serializedDestinationKeys,
              next_attempt_at: now + DRAFT_SAVE_CLEANUP_INITIAL_DELAY_MS,
              verify_until: now + DRAFT_SAVE_REPLAY_RETENTION_MS,
              state: stalePlan.integrityFailure ? "parked" : "pending",
              last_error_code: stalePlan.integrityFailure
                ? "draft_save_destination_plan_invalid"
                : null,
              parked_at: stalePlan.integrityFailure ? now : null,
              updated_at: occurredAt,
            },
          })
          .run();
      }
      this.db
        .update(schema.draftSaveOperations)
        .set({ state: "aborted", updated_at: new Date(now).toISOString() })
        .where(
          and(
            eq(schema.draftSaveOperations.draft_id, input.draftId),
            eq(
              schema.draftSaveOperations.expected_version,
              input.expectedVersion,
            ),
            eq(schema.draftSaveOperations.state, "claimed"),
            lte(schema.draftSaveOperations.claim_expires_at, now),
          ),
        )
        .run();
      const competingOperation = this.db
        .select({ saveKey: schema.draftSaveOperations.save_key })
        .from(schema.draftSaveOperations)
        .where(
          and(
            eq(schema.draftSaveOperations.draft_id, input.draftId),
            eq(
              schema.draftSaveOperations.expected_version,
              input.expectedVersion,
            ),
            eq(schema.draftSaveOperations.state, "claimed"),
          ),
        )
        .get();
      if (competingOperation) {
        return { status: "revision_in_progress" as const };
      }

      const draft = this.db
        .select({
          folderId: schema.emails.folder_id,
          draftVersion: schema.emails.draft_version,
        })
        .from(schema.emails)
        .where(eq(schema.emails.id, input.draftId))
        .get();
      if (input.expectedVersion === 0) {
        if (draft) {
          return {
            status: "version_conflict" as const,
            currentVersion: draft.draftVersion,
          };
        }
      } else if (!draft) {
        return { status: "not_found" as const };
      } else if (draft.folderId !== Folders.DRAFT) {
        return { status: "not_draft" as const };
      } else if (draft.draftVersion !== input.expectedVersion) {
        return {
          status: "version_conflict" as const,
          currentVersion: draft.draftVersion,
        };
      }

      this.db
        .insert(schema.draftSaveOperations)
        .values({
          save_key: input.saveKey,
          fingerprint: input.fingerprint,
          draft_id: input.draftId,
          expected_version: input.expectedVersion,
          state: "claimed",
          destination_keys: "[]",
          committed_version: null,
          claim_expires_at: input.claimExpiresAt,
          claim_token: input.claimToken,
          updated_at: occurredAt,
        })
        .onConflictDoUpdate({
          target: schema.draftSaveOperations.save_key,
          set: {
            state: "claimed",
            destination_keys: "[]",
            committed_version: null,
            claim_expires_at: input.claimExpiresAt,
            claim_token: input.claimToken,
            updated_at: occurredAt,
          },
        })
        .run();
      return { status: "claimed" as const, stalePromotions };
    });
    const nextDraftSaveAlarm = earliestMailboxAlarm([
      this._nextDraftSaveCleanupAt(),
      this._nextDraftSaveClaimExpiryAt(),
    ]);
    if (nextDraftSaveAlarm !== null) {
      try {
        await this._scheduleAlarmAt(Math.max(Date.now(), nextDraftSaveAlarm));
      } catch (error) {
        console.error("Draft save recovery remains durably pending", {
          saveKey: input.saveKey,
          objectCount:
            claim.status === "claimed"
              ? claim.stalePromotions.reduce(
                  (count, promotion) => count + promotion.destinationKeys.length,
                  0,
                )
              : 0,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    return claim;
  }

  async recordDraftSavePromotion(
    saveKey: string,
    fingerprint: string,
    claimToken: string,
    destinationKeys: string[],
  ) {
    const destinationPlan = decodeDraftSaveDestinationPlan(
      JSON.stringify(destinationKeys),
    );
    if (!destinationPlan.ok) return false;
    const recorded = this.ctx.storage.transactionSync(() => {
      const serializedDestinationKeys = JSON.stringify(destinationPlan.keys);
      this.db
        .update(schema.draftSaveOperations)
        .set({
          destination_keys: serializedDestinationKeys,
          updated_at: new Date().toISOString(),
        })
        .where(
          and(
            eq(schema.draftSaveOperations.save_key, saveKey),
            eq(schema.draftSaveOperations.fingerprint, fingerprint),
            eq(schema.draftSaveOperations.claim_token, claimToken),
            eq(schema.draftSaveOperations.state, "claimed"),
          ),
        )
        .run();
      const recorded = this.db
        .select({
          destinationKeys: schema.draftSaveOperations.destination_keys,
          claimExpiresAt: schema.draftSaveOperations.claim_expires_at,
        })
        .from(schema.draftSaveOperations)
        .where(
          and(
            eq(schema.draftSaveOperations.save_key, saveKey),
            eq(schema.draftSaveOperations.fingerprint, fingerprint),
            eq(schema.draftSaveOperations.claim_token, claimToken),
            eq(schema.draftSaveOperations.state, "claimed"),
          ),
        )
        .get();
      return recorded?.destinationKeys === serializedDestinationKeys
        ? recorded
        : null;
    });
    if (!recorded) return false;

    // This is the hard recovery gate before the caller writes any promoted R2
    // object. If the alarm cannot be armed, the save aborts without creating
    // bytes that have no autonomous expiry path.
    await this._scheduleAlarmAt(
      Math.max(Date.now(), recorded.claimExpiresAt),
    );
    return true;
  }

  async abortDraftSave(
    saveKey: string,
    fingerprint: string,
    claimToken: string,
  ) {
    let cleanupQueued = 0;
    const result = this.ctx.storage.transactionSync(() => {
      const operation = this.db
        .select({
          draftId: schema.draftSaveOperations.draft_id,
          destinationKeys: schema.draftSaveOperations.destination_keys,
        })
        .from(schema.draftSaveOperations)
        .where(
          and(
            eq(schema.draftSaveOperations.save_key, saveKey),
            eq(schema.draftSaveOperations.fingerprint, fingerprint),
            eq(schema.draftSaveOperations.claim_token, claimToken),
            eq(schema.draftSaveOperations.state, "claimed"),
          ),
        )
        .get();
      if (!operation)
        return { status: "not_claimed" as const, destinationKeys: [] };
      const destinationPlan = decodeDraftSaveDestinationPlan(
        operation.destinationKeys,
      );
      const destinationKeys = destinationPlan.ok ? destinationPlan.keys : [];
      const cleanupNow = Date.now();
      const occurredAt = new Date(cleanupNow).toISOString();
      if (!destinationPlan.ok) {
        this.db
          .insert(schema.draftSaveCleanupIntents)
          .values({
            claim_token: claimToken,
            draft_id: operation.draftId,
            destination_keys: operation.destinationKeys,
            next_attempt_at: cleanupNow,
            verify_until: cleanupNow + DRAFT_SAVE_REPLAY_RETENTION_MS,
            attempts: 0,
            state: "parked",
            last_error_code: "draft_save_destination_plan_invalid",
            parked_at: cleanupNow,
            updated_at: occurredAt,
          })
          .onConflictDoNothing()
          .run();
        cleanupQueued = 1;
      } else if (destinationKeys.length > 0) {
        this.db
          .insert(schema.draftSaveCleanupIntents)
          .values({
            claim_token: claimToken,
            draft_id: operation.draftId,
            destination_keys: JSON.stringify(destinationKeys),
            next_attempt_at: cleanupNow,
            verify_until: cleanupNow + DRAFT_SAVE_REPLAY_RETENTION_MS,
            attempts: 0,
            state: "pending",
            last_error_code: null,
            parked_at: null,
            updated_at: occurredAt,
          })
          .onConflictDoUpdate({
            target: schema.draftSaveCleanupIntents.claim_token,
            set: {
              draft_id: operation.draftId,
              destination_keys: JSON.stringify(destinationKeys),
              next_attempt_at: cleanupNow,
              verify_until: cleanupNow + DRAFT_SAVE_REPLAY_RETENTION_MS,
              state: "pending",
              last_error_code: null,
              parked_at: null,
              updated_at: occurredAt,
            },
          })
          .run();
        cleanupQueued = destinationKeys.length;
      }
      this.db
        .update(schema.draftSaveOperations)
        .set({ state: "aborted", updated_at: occurredAt })
        .where(
          and(
            eq(schema.draftSaveOperations.save_key, saveKey),
            eq(schema.draftSaveOperations.fingerprint, fingerprint),
            eq(schema.draftSaveOperations.claim_token, claimToken),
            eq(schema.draftSaveOperations.state, "claimed"),
          ),
        )
        .run();
      return {
        status: "aborted" as const,
        promotionOwner: claimToken,
        destinationKeys,
      };
    });
    if (cleanupQueued > 0) {
      try {
        await this._scheduleAlarmAt(Date.now() + 100);
      } catch (error) {
        console.error("Draft abort committed with durable attachment cleanup pending", {
          saveKey,
          objectCount: cleanupQueued,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
      }
    }
    return result;
  }

  async getDraftSaveOutcome(saveKey: string, fingerprint: string) {
    const operation = this.db
      .select()
      .from(schema.draftSaveOperations)
      .where(eq(schema.draftSaveOperations.save_key, saveKey))
      .get();
    if (!operation) return { status: "missing" as const };
    if (operation.fingerprint !== fingerprint) {
      return { status: "key_conflict" as const };
    }
    return {
      status: operation.state,
      draftId: operation.draft_id,
      committedVersion: operation.committed_version,
      claimToken: operation.claim_token,
	  ...(operation.state === "committed"
		? { draft: this._readDraftSnapshot(operation.draft_id) }
		: {}),
    };
  }

  async getCommittedDraftAttachmentScope(
    draftId: string,
    committedVersion: number,
  ) {
    const operation = this.db
      .select({
        saveKey: schema.draftSaveOperations.save_key,
        claimToken: schema.draftSaveOperations.claim_token,
      })
      .from(schema.draftSaveOperations)
      .where(
        and(
          eq(schema.draftSaveOperations.draft_id, draftId),
          eq(schema.draftSaveOperations.state, "committed"),
          eq(schema.draftSaveOperations.committed_version, committedVersion),
        ),
      )
      .orderBy(desc(schema.draftSaveOperations.updated_at))
      .limit(1)
      .get();
    return operation ? (operation.claimToken ?? operation.saveKey) : null;
  }

  /**
   * Create or replace a draft in one SQL transaction. Existing drafts require
   * an exact expected version so two browser sessions cannot silently replace
   * each other's content or attachment rows.
   */
  async upsertDraft(
    input: {
      id: string;
      expectedVersion?: number;
      createKey?: string;
      createFingerprint?: string;
      subject: string;
      sender: string;
      recipient: string;
      cc: string | null;
      bcc: string | null;
      body: string;
      in_reply_to: string | null;
      thread_id: string;
      saveKey?: string;
      saveFingerprint?: string;
      saveClaimToken?: string;
	  stagingCleanupKeys?: string[];
    },
    attachments: AttachmentData[],
    actor: ActivityActor = { kind: "system" },
  ) {
	const stagingCleanupKeys = input.stagingCleanupKeys ?? [];
	if (
		stagingCleanupKeys.length > ATTACHMENT_LIMITS.maxFiles ||
		new Set(stagingCleanupKeys).size !== stagingCleanupKeys.length ||
		stagingCleanupKeys.some(
			(key) =>
				typeof key !== "string" ||
				key.length === 0 ||
				key.length > 1_024 ||
				!key.startsWith("uploads/") ||
				key.includes(".."),
		)
	) {
		throw new Error("Draft staging cleanup scope is invalid");
	}
	let cleanupQueued = 0;
	const result = this.ctx.storage.transactionSync(() => {
      const hasSaveClaim = Boolean(
        input.saveKey || input.saveFingerprint || input.saveClaimToken,
      );
      if (
        hasSaveClaim &&
        (!input.saveKey || !input.saveFingerprint || !input.saveClaimToken)
      ) {
        return { status: "save_claim_lost" as const };
      }
      if (input.saveKey && input.saveFingerprint && input.saveClaimToken) {
        const claim = this.db
          .select()
          .from(schema.draftSaveOperations)
          .where(eq(schema.draftSaveOperations.save_key, input.saveKey))
          .get();
        if (
          !claim ||
          claim.fingerprint !== input.saveFingerprint ||
          claim.claim_token !== input.saveClaimToken ||
          claim.draft_id !== input.id ||
          claim.expected_version !== (input.expectedVersion ?? 0) ||
          claim.state !== "claimed"
        ) {
          return { status: "save_claim_lost" as const };
        }
      }
      if (input.createKey && input.createFingerprint) {
        const replay = this._getDraftCreateReplay(
          input.createKey,
          input.createFingerprint,
        );
        if (replay.status === "replay") {
          return {
            status: "creation_replay" as const,
            draftId: replay.draftId,
            draft: replay.draft,
          };
        }
        if (replay.status === "conflict") {
          return { ...replay, status: "creation_conflict" as const };
        }
        if (replay.status === "superseded") {
          return { ...replay, status: "creation_superseded" as const };
        }
        if (replay.status === "unavailable") {
          return { ...replay, status: "creation_unavailable" as const };
        }
      }
      const existing = this.db
        .select({
          id: schema.emails.id,
          folder_id: schema.emails.folder_id,
          draft_version: schema.emails.draft_version,
        })
        .from(schema.emails)
        .where(eq(schema.emails.id, input.id))
        .get();
      if (existing && existing.folder_id !== Folders.DRAFT) {
        return { status: "not_draft" as const };
      }
      if (!existing && input.expectedVersion !== undefined) {
        return { status: "not_found" as const };
      }
      if (
        existing &&
        (input.expectedVersion === undefined ||
          existing.draft_version !== input.expectedVersion)
      ) {
        return {
          status: "version_conflict" as const,
          currentVersion: existing.draft_version,
        };
      }

      const replacedAttachments = existing
        ? this.db
            .select({
          id: schema.attachments.id,
		  email_id: schema.attachments.email_id,
          filename: schema.attachments.filename,
		  r2_key: schema.attachments.r2_key,
            })
            .from(schema.attachments)
            .where(eq(schema.attachments.email_id, input.id))
            .all()
        : [];
      const draftVersion = existing ? existing.draft_version + 1 : 1;
      const occurredAt = new Date().toISOString();

      if (existing) {
        this.db
          .update(schema.emails)
          .set({
            subject: input.subject,
            sender: input.sender,
            recipient: input.recipient,
            cc: input.cc,
            bcc: input.bcc,
            date: occurredAt,
            body: input.body,
            in_reply_to: input.in_reply_to,
            thread_id: input.thread_id,
            draft_version: draftVersion,
          })
          .where(
            and(
              eq(schema.emails.id, input.id),
              eq(schema.emails.draft_version, input.expectedVersion!),
            ),
          )
          .run();
        this.db
          .delete(schema.attachments)
          .where(eq(schema.attachments.email_id, input.id))
          .run();
        this._markDraftCreateOperation(
          input.id,
          "active",
          draftVersion,
          occurredAt,
        );
      } else {
        this.db
          .insert(schema.emails)
          .values({
            id: input.id,
            folder_id: Folders.DRAFT,
            subject: input.subject,
            sender: input.sender,
            recipient: input.recipient,
            cc: input.cc,
            bcc: input.bcc,
            date: occurredAt,
            read: 0,
            body: input.body,
            in_reply_to: input.in_reply_to,
            thread_id: input.thread_id,
            draft_create_key: input.createKey ?? null,
            draft_create_fingerprint: input.createFingerprint ?? null,
            draft_version: draftVersion,
          })
          .run();
        if (input.createKey && input.createFingerprint) {
          this.db
            .insert(schema.draftCreateOperations)
            .values({
              create_key: input.createKey,
              fingerprint: input.createFingerprint,
              draft_id: input.id,
              draft_version: 1,
              state: "active",
              updated_at: occurredAt,
            })
            .run();
        }
      }
      if (attachments.length > 0) {
        insertSqliteRowsBounded(attachments, 10, (chunk) => {
          this.db.insert(schema.attachments).values(chunk).run();
        });
      }
	  const cleanupCandidates = [
		...replacedAttachments.map((attachment) => ({
		  r2Key: storedAttachmentKey(attachment),
		  emailId: input.id,
		  projectionAttemptId: null,
		})),
		...stagingCleanupKeys.map((r2Key) => ({
		  r2Key,
		  emailId: input.id,
		  projectionAttemptId: null,
		})),
	  ];
	  if (cleanupCandidates.length > 0) {
		this._enqueueUnownedR2DeletionSync(cleanupCandidates, occurredAt);
		cleanupQueued = cleanupCandidates.length;
	  }
      if (input.saveKey && input.saveFingerprint && input.saveClaimToken) {
        this.db
          .update(schema.draftSaveOperations)
          .set({
            state: "committed",
            committed_version: draftVersion,
            updated_at: occurredAt,
          })
          .where(
            and(
              eq(schema.draftSaveOperations.save_key, input.saveKey),
              eq(schema.draftSaveOperations.fingerprint, input.saveFingerprint),
              eq(schema.draftSaveOperations.claim_token, input.saveClaimToken),
              eq(schema.draftSaveOperations.state, "claimed"),
            ),
          )
          .run();
      }
      // A draft started is an event of its conversation: whose draft it is, and on a shared mailbox "has a draft".
      if (!existing) {
        const conversationId = this.ctx.storage.sql.exec<{ id: string }>(
          "SELECT COALESCE(thread_id, id) AS id FROM emails WHERE id = ?", input.id).one().id;
        apply(this.ctx.storage.sql, { actor, command: { kind: "draft", emailId: input.id }, conversationIds: [conversationId], at: occurredAt });
      } else {
        this._recordActivity(actor, "draft_updated", "email", input.id, { draftVersion }, occurredAt);
      }
	  const savedDraft = this._readDraftSnapshot(input.id);
	  if (!savedDraft || savedDraft.draft_version !== draftVersion) {
		throw new Error("Committed draft snapshot could not be materialized");
	  }
      return {
        status: "saved" as const,
        draftId: input.id,
        draftVersion,
        replacedAttachments,
		draft: savedDraft,
      };
    });
	if (cleanupQueued > 0) {
		try {
			await this._scheduleAlarmAt(Date.now() + 100);
		} catch (error) {
			console.error("Draft committed with durable attachment cleanup pending", {
				draftId: input.id,
				objectCount: cleanupQueued,
				errorName: error instanceof Error ? error.name : "UnknownError",
			});
		}
	}
	return result;
  }

  /** Consume only the exact draft revision captured by the outbound snapshot. */
  async consumeDraftVersion(
    id: string,
    expectedVersion: number,
    actor: ActivityActor = { kind: "system" },
  ) {
    return this.ctx.storage.transactionSync(() =>
      this._consumeDraftVersionSync(id, expectedVersion, actor),
    );
  }
}
