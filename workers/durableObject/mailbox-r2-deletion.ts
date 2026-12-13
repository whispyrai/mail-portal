import { eq, and, or, asc, gt, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { type ActivityActor } from "../lib/activity";
import { completeBulkCleanupClaim, planBulkCleanupClaim, retryBulkCleanupClaim, type BulkCleanupIntent } from "../lib/bulk-cleanup-intent.ts";
import { BULK_LIMITS, removeBulkQueueMembership, type BulkAdmissionRecord } from "../lib/bulk-job-admission.ts";
import { BULK_QUEUE_KEY, BULK_ACTIVE_KEY, type BulkJob, type BulkActiveEntry, type BulkRecipientPreparation, R2_DELETION_BATCH_SIZE, R2_DELETION_LEASE_MS, RETIRED_PROJECTION_ATTEMPT_RETENTION_MS, R2_CLAIM_KEY_CHUNK_SIZE, R2_ATTEMPT_FENCE_INSERT_CHUNK_SIZE, R2_LEGACY_FENCE_INSERT_CHUNK_SIZE, sqlParameterChunks } from "./mailbox-support.ts";
import { MailboxBulkJobs } from "./mailbox-bulk-jobs.ts";

export abstract class MailboxR2Deletion extends MailboxBulkJobs {
  protected async _processBulkAttachmentCleanup(): Promise<void> {
    const claim = this.ctx.storage.transactionSync(() => {
      const planned = planBulkCleanupClaim(
        this._bulkCleanupEntriesSync(),
        Date.now(),
        crypto.randomUUID(),
        BULK_LIMITS.cleanupLeaseMs,
      );
      if (!planned) return null;
      this.ctx.storage.kv.put(planned.key, planned.intent);
      return planned;
    });
    if (!claim) return;
    const cleanupStartedAt = Date.now();

    const retry = () => {
      this.ctx.storage.transactionSync(() => {
        const current = this.ctx.storage.kv.get<BulkCleanupIntent>(claim.key);
        if (!current) return;
        const next = retryBulkCleanupClaim(
          current,
          claim.intent.leaseToken!,
          Date.now(),
          60_000,
        );
        if (next) this.ctx.storage.kv.put(claim.key, next);
      });
    };
    const complete = () => {
      this.ctx.storage.transactionSync(() => {
        const current = this.ctx.storage.kv.get<BulkCleanupIntent>(claim.key);
        if (
          current &&
          completeBulkCleanupClaim(current, claim.intent.leaseToken!)
        ) {
          this.ctx.storage.kv.delete(claim.key);
        }
      });
    };

    if (claim.intent.protectAdmissionKey) {
      const protectedByGeneration = this.ctx.storage.transactionSync(() => {
        const admission = this.ctx.storage.kv.get<BulkAdmissionRecord>(
          claim.intent.protectAdmissionKey!,
        );
        const job = admission
          ? this.ctx.storage.kv.get<BulkJob>(`bulk:job:${admission.jobId}`)
          : null;
        const preparing =
          admission?.status === "preparing" &&
          admission.generation === claim.intent.protectGeneration;
        const jobOwnsKeys =
          admission?.generation === claim.intent.protectGeneration &&
          (job?.status === "queued" || job?.status === "running") &&
          claim.intent.keys.every((key) =>
            job.attachments?.some((attachment) => attachment.key === key),
          );
        if (!preparing && !jobOwnsKeys) return false;
        const current = this.ctx.storage.kv.get<BulkCleanupIntent>(claim.key);
        if (current) {
          const next = retryBulkCleanupClaim(
            current,
            claim.intent.leaseToken!,
            Date.now(),
            BULK_LIMITS.recipientCleanupDelayMs,
          );
          if (next) this.ctx.storage.kv.put(claim.key, next);
        }
        return true;
      });
      if (protectedByGeneration) {
        console.info("[bulk-send] attachment cleanup completed", {
          operation: "bulk_attachment_cleanup",
          cleanupId: claim.intent.id,
          ownerId: claim.intent.ownerId,
          result: "deferred_for_generation",
          retryDecision: "retry",
          durationMs: Date.now() - cleanupStartedAt,
        });
        await this._ensureBulkMaintenanceAlarm();
        return;
      }
    }

    if (claim.intent.protectDeliveryKey) {
      let delivery;
      try {
        delivery = await this.getOutboundDeliveryByIdempotencyKey(
          claim.intent.protectDeliveryKey,
        );
      } catch (error) {
        retry();
        console.error("[bulk-send] attachment cleanup completed", {
          operation: "bulk_attachment_cleanup",
          cleanupId: claim.intent.id,
          ownerId: claim.intent.ownerId,
          result: "ownership_check_failure",
          target: "outbound_delivery_store",
          errorName: error instanceof Error ? error.name : "UnknownError",
          retryDecision: "retry",
          durationMs: Date.now() - cleanupStartedAt,
        });
        await this._ensureBulkMaintenanceAlarm();
        return;
      }
      if (delivery?.emailId === claim.intent.protectEmailId) {
        complete();
        console.info("[bulk-send] attachment cleanup completed", {
          operation: "bulk_attachment_cleanup",
          cleanupId: claim.intent.id,
          ownerId: claim.intent.ownerId,
          result: "transferred_to_delivery",
          retryDecision: "complete",
          durationMs: Date.now() - cleanupStartedAt,
        });
        await this._ensureBulkMaintenanceAlarm();
        return;
      }
    }

    if (claim.intent.protectPreparationKey) {
      const protectedByPreparation = this.ctx.storage.transactionSync(() => {
        const preparation = this.ctx.storage.kv.get<BulkRecipientPreparation>(
          claim.intent.protectPreparationKey!,
        );
        if (!preparation) return false;
        const job = this.ctx.storage.kv.get<BulkJob>(
          `bulk:job:${preparation.jobId}`,
        );
        if (
          job &&
          (job.status === "queued" || job.status === "running") &&
          job.cursor === preparation.cursor
        ) {
          const current = this.ctx.storage.kv.get<BulkCleanupIntent>(claim.key);
          if (current) {
            const next = retryBulkCleanupClaim(
              current,
              claim.intent.leaseToken!,
              Date.now(),
              BULK_LIMITS.recipientCleanupDelayMs,
            );
            if (next) this.ctx.storage.kv.put(claim.key, next);
          }
          return true;
        }
        this.ctx.storage.kv.delete(claim.intent.protectPreparationKey!);
        return false;
      });
      if (protectedByPreparation) {
        console.info("[bulk-send] attachment cleanup completed", {
          operation: "bulk_attachment_cleanup",
          cleanupId: claim.intent.id,
          ownerId: claim.intent.ownerId,
          result: "deferred_for_recipient",
          retryDecision: "retry",
          durationMs: Date.now() - cleanupStartedAt,
        });
        await this._ensureBulkMaintenanceAlarm();
        return;
      }
    }

    try {
      await this.env.BUCKET.delete(claim.intent.keys);
      const deletedAt = Date.now();
      if (claim.intent.verifyAt && claim.intent.verifyAt > deletedAt) {
        this.ctx.storage.transactionSync(() => {
          const current = this.ctx.storage.kv.get<BulkCleanupIntent>(claim.key);
          if (current?.leaseToken !== claim.intent.leaseToken) return;
          this.ctx.storage.kv.put(claim.key, {
            ...current,
            dueAt: claim.intent.verifyAt!,
            leaseToken: null,
            leaseExpiresAt: null,
            deleteConfirmedAt: deletedAt,
          });
        });
      } else {
        complete();
      }
      console.info("[bulk-send] attachment cleanup completed", {
        operation: "bulk_attachment_cleanup",
        cleanupId: claim.intent.id,
        ownerId: claim.intent.ownerId,
        result:
          claim.intent.verifyAt && claim.intent.verifyAt > deletedAt
            ? "verification_scheduled"
            : "deleted",
        target: "r2",
        keyCount: claim.intent.keys.length,
        retryDecision:
          claim.intent.verifyAt && claim.intent.verifyAt > deletedAt
            ? "verify"
            : "complete",
        durationMs: Date.now() - cleanupStartedAt,
      });
    } catch (error) {
      retry();
      console.error("[bulk-send] attachment cleanup completed", {
        operation: "bulk_attachment_cleanup",
        cleanupId: claim.intent.id,
        ownerId: claim.intent.ownerId,
        result: "failure",
        target: "r2",
        keyCount: claim.intent.keys.length,
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry",
        durationMs: Date.now() - cleanupStartedAt,
      });
    }
    await this._ensureBulkMaintenanceAlarm();
  }

  protected _commitBulkTerminalSync(jobId: string, job?: BulkJob): number {
    return this.ctx.storage.transactionSync(() => {
      const completedAt = Date.now();
      if (job) {
        this.ctx.storage.kv.put(`bulk:job:${jobId}`, job);
        this._createBulkCleanupIntentSync({
          ownerId: `${jobId}:terminal`,
          keys: [
            ...(job.attachments?.map((attachment) => attachment.key) ?? []),
          ],
          dueAt: completedAt,
        });
        this._markBulkGenerationCleanupDueSync(jobId, completedAt);
        this._abandonBulkRecipientPreparationSync(
          jobId,
          job.cursor,
          completedAt,
        );
      }
      this._dropBulkRowsSync(jobId);
      const queue = this.ctx.storage.kv.get<string[]>(BULK_QUEUE_KEY) ?? [];
      const remaining = removeBulkQueueMembership(queue, jobId);
      this.ctx.storage.kv.put(BULK_QUEUE_KEY, remaining);
      const active =
        this.ctx.storage.kv.get<BulkActiveEntry[]>(BULK_ACTIVE_KEY) ?? [];
      const activeEntry = active.find((entry) => entry.jobId === jobId);
      this._removeBulkActiveSync(jobId);
      const admissionKey = job?.operationId
        ? `bulk:admission:${job.operationId}`
        : activeEntry?.admissionKey;
      if (admissionKey) {
        this._recordBulkTerminalSync(jobId, admissionKey, completedAt);
      }
      return remaining.length;
    });
  }

  protected async _processR2DeletionOutbox(now: number): Promise<number | null> {
    const nowIso = new Date(now).toISOString();
    const leaseToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(now + R2_DELETION_LEASE_MS).toISOString();
    const fenceExpiresAt = new Date(
      now + RETIRED_PROJECTION_ATTEMPT_RETENTION_MS,
    ).toISOString();
    const claimed = this.ctx.storage.transactionSync(() => {
      const expiredAttemptFences = this.db
        .select({
          attemptId: schema.inboundDerivedContentRetiredAttempts.attempt_id,
        })
        .from(schema.inboundDerivedContentRetiredAttempts)
        .where(
		  or(
			lte(schema.inboundDerivedContentRetiredAttempts.expires_at, nowIso),
			sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.inboundDerivedContentRetiredAttempts.expires_at}) IS NULL`,
			sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.inboundDerivedContentRetiredAttempts.expires_at}) <> ${schema.inboundDerivedContentRetiredAttempts.expires_at}`,
		  ),
        )
        .orderBy(
          asc(schema.inboundDerivedContentRetiredAttempts.expires_at),
          asc(schema.inboundDerivedContentRetiredAttempts.attempt_id),
        )
        .limit(R2_DELETION_BATCH_SIZE)
        .all();
      if (expiredAttemptFences.length > 0) {
        this.db
          .delete(schema.inboundDerivedContentRetiredAttempts)
          .where(
            inArray(
              schema.inboundDerivedContentRetiredAttempts.attempt_id,
              expiredAttemptFences.map(({ attemptId }) => attemptId),
            ),
          )
          .run();
      }

      const dueCandidates = this.db
        .select()
        .from(schema.r2DeletionOutbox)
	        .where(
		  and(
			isNull(schema.r2DeletionOutbox.parked_at),
	          or(
	            and(
              eq(schema.r2DeletionOutbox.state, "pending"),
			  or(
				lte(schema.r2DeletionOutbox.next_attempt_at, nowIso),
				sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.r2DeletionOutbox.next_attempt_at}) IS NULL`,
				sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.r2DeletionOutbox.next_attempt_at}) <> ${schema.r2DeletionOutbox.next_attempt_at}`,
			  ),
            ),
            and(
              eq(schema.r2DeletionOutbox.state, "deleting"),
			  or(
				lte(schema.r2DeletionOutbox.lease_expires_at, nowIso),
				sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.r2DeletionOutbox.lease_expires_at}) IS NULL`,
				sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.r2DeletionOutbox.lease_expires_at}) <> ${schema.r2DeletionOutbox.lease_expires_at}`,
			  ),
            ),
	          )),
	        )
        .orderBy(
          asc(schema.r2DeletionOutbox.next_attempt_at),
          asc(schema.r2DeletionOutbox.r2_key),
        )
        .limit(R2_DELETION_BATCH_SIZE)
        .all();
      if (dueCandidates.length === 0) return [];

      const ownedKeys = this._authoritativelyOwnedR2KeysSync(
        dueCandidates.map(({ r2_key }) => r2_key),
      );
      if (ownedKeys.size > 0) {
        for (const keyChunk of sqlParameterChunks(
          [...ownedKeys],
          R2_CLAIM_KEY_CHUNK_SIZE,
        )) {
          this.db
            .delete(schema.r2DeletionOutbox)
            .where(inArray(schema.r2DeletionOutbox.r2_key, keyChunk))
            .run();
        }
      }
      const due = dueCandidates.filter((row) => !ownedKeys.has(row.r2_key));
      if (due.length === 0) return [];

      for (const keyChunk of sqlParameterChunks(
        due.map(({ r2_key }) => r2_key),
        R2_CLAIM_KEY_CHUNK_SIZE,
      )) {
        this.db
          .update(schema.r2DeletionOutbox)
          .set({
            state: "deleting",
            claim_generation: sql`${schema.r2DeletionOutbox.claim_generation} + 1`,
            lease_token: leaseToken,
            lease_expires_at: leaseExpiresAt,
            attempts: sql`${schema.r2DeletionOutbox.attempts} + 1`,
            last_error: null,
          })
          .where(inArray(schema.r2DeletionOutbox.r2_key, keyChunk))
          .run();
      }

      const attemptFences = [
        ...new Map(
          due.flatMap((row) =>
            row.projection_attempt_id
              ? [[row.projection_attempt_id, row] as const]
              : [],
          ),
        ).values(),
      ].map((row) => ({
        attempt_id: row.projection_attempt_id!,
        email_id: row.email_id,
        retired_at: nowIso,
        expires_at: fenceExpiresAt,
        reason: "r2_deletion_started" as const,
      }));
      for (const fenceChunk of sqlParameterChunks(
        attemptFences,
        R2_ATTEMPT_FENCE_INSERT_CHUNK_SIZE,
      )) {
        this.db
          .insert(schema.inboundDerivedContentRetiredAttempts)
          .values(fenceChunk)
          .onConflictDoUpdate({
            target: schema.inboundDerivedContentRetiredAttempts.attempt_id,
            set: { expires_at: fenceExpiresAt },
          })
          .run();
      }

      const legacyFences = due
        .filter((row) => row.projection_attempt_id === null)
        .map((row) => ({
          r2_key: row.r2_key,
          email_id: row.email_id,
          retired_at: nowIso,
          reason: "r2_deletion_started" as const,
        }));
      for (const fenceChunk of sqlParameterChunks(
        legacyFences,
        R2_LEGACY_FENCE_INSERT_CHUNK_SIZE,
      )) {
        this.db
          .insert(schema.r2RetiredKeyFences)
          .values(fenceChunk)
          .onConflictDoNothing()
          .run();
      }

	      return due.map((row) => ({
	        r2Key: row.r2_key,
	        claimGeneration: row.claim_generation + 1,
	        attempts: row.attempts + 1,
			recoveryRef: crypto.randomUUID(),
	      }));
	    });
	    if (claimed.length > 0) {
	  const outcomes: Array<{
		row: (typeof claimed)[number];
		succeeded: boolean;
	  }> = [];
	  // Isolate each key so one R2-specific failure cannot retain valid siblings.
	  for (const row of claimed) {
		try {
		  await this.env.BUCKET.delete(row.r2Key);
		  outcomes.push({ row, succeeded: true });
		} catch {
		  outcomes.push({ row, succeeded: false });
		}
	  }
	  this.ctx.storage.transactionSync(() => {
		for (const outcome of outcomes) {
		  const fence = and(
			eq(schema.r2DeletionOutbox.r2_key, outcome.row.r2Key),
			eq(schema.r2DeletionOutbox.state, "deleting"),
			eq(schema.r2DeletionOutbox.lease_token, leaseToken),
			eq(
			  schema.r2DeletionOutbox.claim_generation,
			  outcome.row.claimGeneration,
			),
		  );
		  if (outcome.succeeded) {
			this.db.delete(schema.r2DeletionOutbox).where(fence).run();
			continue;
		  }
		  const parked = outcome.row.attempts >= 6;
		  const delayMs = Math.min(
			3_600_000,
			2 ** Math.min(outcome.row.attempts, 10) * 1_000,
		  );
		  this.db
			.update(schema.r2DeletionOutbox)
			.set({
			  lease_expires_at: new Date(now + delayMs).toISOString(),
			  last_error: "R2_DELETION_FAILED",
			  parked_at: parked ? nowIso : null,
			  recovery_ref: parked ? outcome.row.recoveryRef : null,
			})
			.where(fence)
			.run();
		}
	  });
	  const succeeded = outcomes.filter((outcome) => outcome.succeeded).length;
	  const parked = outcomes.filter(
		(outcome) => !outcome.succeeded && outcome.row.attempts >= 6,
	  ).length;
	  console.info("[mail-cleanup] R2 deletion batch completed", {
		count: claimed.length,
		failed: claimed.length - succeeded,
		pendingReview: parked,
		operation: "r2_deletion_outbox",
		status: succeeded === claimed.length ? "succeeded" : "partial",
	  });
	  if (succeeded !== claimed.length) {
		console.error("[mail-cleanup] R2 deletion items require recovery", {
		  failed: claimed.length - succeeded,
		  pendingReview: parked,
		  operation: "r2_deletion_outbox",
		  recoveryAction: parked > 0 ? "operator_repair" : "retry",
		  errorCode: "R2_DELETION_OUTBOX_FAILED",
		});
	  }
	    }
    const nextPending = this.db
      .select({ nextAttemptAt: schema.r2DeletionOutbox.next_attempt_at })
      .from(schema.r2DeletionOutbox)
	      .where(and(
		  eq(schema.r2DeletionOutbox.state, "pending"),
		  isNull(schema.r2DeletionOutbox.parked_at),
		))
      .orderBy(
        asc(schema.r2DeletionOutbox.next_attempt_at),
        asc(schema.r2DeletionOutbox.r2_key),
      )
      .limit(1)
      .get();
    const nextDeleting = this.db
      .select({ leaseExpiresAt: schema.r2DeletionOutbox.lease_expires_at })
      .from(schema.r2DeletionOutbox)
	      .where(and(
		  eq(schema.r2DeletionOutbox.state, "deleting"),
		  isNull(schema.r2DeletionOutbox.parked_at),
		))
      .orderBy(
        asc(schema.r2DeletionOutbox.lease_expires_at),
        asc(schema.r2DeletionOutbox.r2_key),
      )
      .limit(1)
      .get();
    const nextFenceExpiry = this.db
      .select({
        expiresAt: schema.inboundDerivedContentRetiredAttempts.expires_at,
      })
      .from(schema.inboundDerivedContentRetiredAttempts)
      .orderBy(
        asc(schema.inboundDerivedContentRetiredAttempts.expires_at),
        asc(schema.inboundDerivedContentRetiredAttempts.attempt_id),
      )
      .limit(1)
      .get();
    const candidates = [
      nextPending ? Date.parse(nextPending.nextAttemptAt) : null,
      nextDeleting?.leaseExpiresAt
        ? Date.parse(nextDeleting.leaseExpiresAt)
        : null,
      nextFenceExpiry ? Date.parse(nextFenceExpiry.expiresAt) : null,
	].filter(
	  (candidate): candidate is number =>
		candidate !== null && Number.isFinite(candidate),
	);
	    return candidates.length > 0 ? Math.min(...candidates) : null;
	  }

	listParkedR2DeletionRecoveries(
	  afterRecoveryRef: string | undefined,
	  limit: number,
	) {
	  const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
	  const rows = this.db
		.select({
		  recoveryRef: schema.r2DeletionOutbox.recovery_ref,
		  emailId: schema.r2DeletionOutbox.email_id,
		  generation: schema.r2DeletionOutbox.claim_generation,
		  attempts: schema.r2DeletionOutbox.attempts,
		  lastErrorCode: schema.r2DeletionOutbox.last_error,
		  parkedAt: schema.r2DeletionOutbox.parked_at,
		})
		.from(schema.r2DeletionOutbox)
		.where(and(
		  isNotNull(schema.r2DeletionOutbox.parked_at),
		  isNotNull(schema.r2DeletionOutbox.recovery_ref),
		  ...(afterRecoveryRef
			? [gt(schema.r2DeletionOutbox.recovery_ref, afterRecoveryRef)]
			: []),
		))
		.orderBy(asc(schema.r2DeletionOutbox.recovery_ref))
		.limit(boundedLimit + 1)
		.all();
	  const hasMore = rows.length > boundedLimit;
	  const items = rows.slice(0, boundedLimit);
	  return {
		items,
		...(hasMore ? { next: items.at(-1)?.recoveryRef ?? undefined } : {}),
	  };
	}

	async repairParkedR2Deletion(
	  recoveryRef: string,
	  input: { operationKey: string; expectedGeneration: number },
	  actor: ActivityActor,
	) {
	  const auditId = `r2_deletion_repaired:${recoveryRef}:${input.operationKey}`;
	  const at = new Date().toISOString();
	  const result = this.ctx.storage.transactionSync(() => {
		const replay = this.db
		  .select({ id: schema.activityEvents.id })
		  .from(schema.activityEvents)
		  .where(eq(schema.activityEvents.id, auditId))
		  .get();
		if (replay) return { status: "replayed" as const };
		const current = this.db
		  .select()
		  .from(schema.r2DeletionOutbox)
		  .where(eq(schema.r2DeletionOutbox.recovery_ref, recoveryRef))
		  .get();
		if (!current) return { status: "not_found" as const };
		if (current.parked_at === null) return { status: "not_parked" as const };
		if (current.claim_generation !== input.expectedGeneration) {
		  return {
			status: "generation_conflict" as const,
			generation: current.claim_generation,
		  };
		}
		const generation = current.claim_generation + 1;
		this.db
		  .update(schema.r2DeletionOutbox)
		  .set({
			state: "pending",
			claim_generation: generation,
			lease_token: null,
			lease_expires_at: null,
			attempts: 0,
			next_attempt_at: at,
			last_error: null,
			parked_at: null,
			recovery_ref: null,
		  })
		  .where(and(
			eq(schema.r2DeletionOutbox.r2_key, current.r2_key),
			eq(schema.r2DeletionOutbox.recovery_ref, recoveryRef),
			eq(schema.r2DeletionOutbox.claim_generation, current.claim_generation),
		  ))
		  .run();
		this._recordActivityOnce(
		  auditId,
		  actor,
		  "r2_deletion_repaired",
		  "email",
		  current.email_id,
		  { generation },
		  at,
		);
		return { status: "repaired" as const, generation };
	  });
	  if (result.status === "repaired") {
		try {
		  await this._scheduleAlarmAt(Date.now() + 100);
		} catch {
		  console.error("R2 deletion repair remains durably pending", {
			recoveryRef,
		  });
		}
	  }
	  return result;
	}
}
