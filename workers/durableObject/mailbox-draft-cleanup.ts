import { eq, and, asc, gt, lte } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import { storedAttachmentKey } from "../lib/attachments";
import { type ActivityActor } from "../lib/activity";
import { ATTACHMENT_CLEANUP_QUEUE_KEY, DRAFT_SAVE_REPLAY_RETENTION_MS, DRAFT_SAVE_EXPIRY_SWEEP_BATCH, DRAFT_SAVE_CLEANUP_INITIAL_DELAY_MS, DRAFT_SAVE_CLEANUP_MAX_DELAY_MS, decodeDraftSaveDestinationPlan, type AttachmentCleanupJob } from "./mailbox-support.ts";
import { MailboxDraftSave } from "./mailbox-draft-save.ts";

export abstract class MailboxDraftCleanup extends MailboxDraftSave {
  /** Removes one exact draft version and retires its files; the caller owns the transaction. */
  protected _consumeDraftVersionSync(
    id: string,
    expectedVersion: number,
    actor: ActivityActor,
  ) {
      const draft = this.db
        .select({
          id: schema.emails.id,
          folder_id: schema.emails.folder_id,
          draft_version: schema.emails.draft_version,
        })
        .from(schema.emails)
        .where(eq(schema.emails.id, id))
        .get();
      if (!draft) return { status: "missing" as const };
      if (draft.folder_id !== Folders.DRAFT) {
        return { status: "not_draft" as const };
      }
      if (draft.draft_version !== expectedVersion) {
        return {
          status: "version_changed" as const,
          currentVersion: draft.draft_version,
        };
      }
      const draftAttachments = this.db
        .select({
          id: schema.attachments.id,
          email_id: schema.attachments.email_id,
          filename: schema.attachments.filename,
          r2_key: schema.attachments.r2_key,
        })
        .from(schema.attachments)
        .where(eq(schema.attachments.email_id, id))
        .all();
      const occurredAt = new Date().toISOString();
	  for (const attachment of draftAttachments) {
		this._enqueueR2DeletionSync({
			r2Key: storedAttachmentKey(attachment),
			emailId: id,
			projectionAttemptId: null,
			createdAt: occurredAt,
		});
	  }
      this._markDraftCreateOperation(
        id,
        "consumed",
        expectedVersion,
        occurredAt,
      );
      this._refreshTerminalDraftSaveRetention(id, occurredAt);
      this.db
        .delete(schema.emails)
        .where(
          and(
            eq(schema.emails.id, id),
            eq(schema.emails.draft_version, expectedVersion),
          ),
        )
        .run();
      this._recordActivity(
        actor,
        "draft_consumed_after_delivery",
        "email",
        id,
        { draftVersion: expectedVersion },
        occurredAt,
      );
      return {
        status: "consumed" as const,
        attachments: draftAttachments,
      };
  }

  protected _nextDraftSaveCleanupAt() {
    return (
      this.db
        .select({
          nextAttemptAt: schema.draftSaveCleanupIntents.next_attempt_at,
        })
        .from(schema.draftSaveCleanupIntents)
        .where(eq(schema.draftSaveCleanupIntents.state, "pending"))
        .orderBy(
          asc(schema.draftSaveCleanupIntents.next_attempt_at),
          asc(schema.draftSaveCleanupIntents.claim_token),
        )
        .limit(1)
        .get()?.nextAttemptAt ?? null
    );
  }

  protected _nextDraftSaveClaimExpiryAt() {
    return (
      this.db
        .select({
          claimExpiresAt: schema.draftSaveOperations.claim_expires_at,
        })
        .from(schema.draftSaveOperations)
        .where(eq(schema.draftSaveOperations.state, "claimed"))
        .orderBy(
          asc(schema.draftSaveOperations.claim_expires_at),
          asc(schema.draftSaveOperations.save_key),
        )
        .limit(1)
        .get()?.claimExpiresAt ?? null
    );
  }

  protected _promoteExpiredDraftSaveClaimsToCleanup(now: number) {
    return this.ctx.storage.transactionSync(() => {
      const expiredOperations = this.db
        .select({
          saveKey: schema.draftSaveOperations.save_key,
          draftId: schema.draftSaveOperations.draft_id,
          destinationKeys: schema.draftSaveOperations.destination_keys,
          claimToken: schema.draftSaveOperations.claim_token,
        })
        .from(schema.draftSaveOperations)
        .where(
          and(
            eq(schema.draftSaveOperations.state, "claimed"),
            lte(schema.draftSaveOperations.claim_expires_at, now),
          ),
        )
        .orderBy(
          asc(schema.draftSaveOperations.claim_expires_at),
          asc(schema.draftSaveOperations.save_key),
        )
        .limit(DRAFT_SAVE_EXPIRY_SWEEP_BATCH)
        .all();
      const occurredAt = new Date(now).toISOString();
      let integrityFailures = 0;

      for (const operation of expiredOperations) {
        const destinationPlan = decodeDraftSaveDestinationPlan(
          operation.destinationKeys,
        );
        const promotionOwner = operation.claimToken ?? operation.saveKey;
        if (!destinationPlan.ok) integrityFailures += 1;
        if (!destinationPlan.ok || destinationPlan.keys.length > 0) {
          const serializedDestinationKeys = destinationPlan.ok
            ? JSON.stringify(destinationPlan.keys)
            : operation.destinationKeys;
          this.db
            .insert(schema.draftSaveCleanupIntents)
            .values({
              claim_token: promotionOwner,
              draft_id: operation.draftId,
              destination_keys: serializedDestinationKeys,
              next_attempt_at: now,
              verify_until: now + DRAFT_SAVE_REPLAY_RETENTION_MS,
              attempts: 0,
              state: destinationPlan.ok ? "pending" : "parked",
              last_error_code: destinationPlan.ok
                ? null
                : "draft_save_destination_plan_invalid",
              parked_at: destinationPlan.ok ? null : now,
              updated_at: occurredAt,
            })
            .onConflictDoUpdate({
              target: schema.draftSaveCleanupIntents.claim_token,
              set: {
                draft_id: operation.draftId,
                destination_keys: serializedDestinationKeys,
                next_attempt_at: now,
                verify_until: now + DRAFT_SAVE_REPLAY_RETENTION_MS,
                state: destinationPlan.ok ? "pending" : "parked",
                last_error_code: destinationPlan.ok
                  ? null
                  : "draft_save_destination_plan_invalid",
                parked_at: destinationPlan.ok ? null : now,
                updated_at: occurredAt,
              },
            })
            .run();
        }
        this.db
          .update(schema.draftSaveOperations)
          .set({ state: "aborted", updated_at: occurredAt })
          .where(
            and(
              eq(schema.draftSaveOperations.save_key, operation.saveKey),
              eq(schema.draftSaveOperations.state, "claimed"),
              lte(schema.draftSaveOperations.claim_expires_at, now),
            ),
          )
          .run();
      }

      return {
        moreDue:
          expiredOperations.length === DRAFT_SAVE_EXPIRY_SWEEP_BATCH,
        promoted: expiredOperations.length,
        integrityFailures,
      };
    });
  }

  protected async _processDraftSaveCleanup(now: number): Promise<number | null> {
    const intent = this.db
      .select()
      .from(schema.draftSaveCleanupIntents)
      .where(
        and(
          eq(schema.draftSaveCleanupIntents.state, "pending"),
          lte(schema.draftSaveCleanupIntents.next_attempt_at, now),
        ),
      )
      .orderBy(
        asc(schema.draftSaveCleanupIntents.next_attempt_at),
        asc(schema.draftSaveCleanupIntents.claim_token),
      )
      .limit(1)
      .get();
    if (!intent) return this._nextDraftSaveCleanupAt();

    let succeeded = false;
    let integrityFailure = false;
    try {
      const destinationPlan = decodeDraftSaveDestinationPlan(
        intent.destination_keys,
      );
      if (!destinationPlan.ok) {
        integrityFailure = true;
        throw new Error(destinationPlan.code);
      }
      const ownedKeys: string[] = [];
      for (const key of destinationPlan.keys) {
        const object = await this.env.BUCKET.get(key);
        if (object?.customMetadata?.promotionOwner === intent.claim_token) {
          ownedKeys.push(key);
        }
      }
      if (ownedKeys.length > 0) await this.env.BUCKET.delete(ownedKeys);
      succeeded = true;
    } catch (error) {
      console.error("[draft-save-cleanup] verification failed", {
        draftId: intent.draft_id,
        attempts: intent.attempts + 1,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const completedAt = Date.now();
    this.ctx.storage.transactionSync(() => {
      const current = this.db
        .select()
        .from(schema.draftSaveCleanupIntents)
        .where(
          eq(schema.draftSaveCleanupIntents.claim_token, intent.claim_token),
        )
        .get();
      if (!current || current.state !== "pending") return;
      if (integrityFailure) {
        this.db
          .update(schema.draftSaveCleanupIntents)
          .set({
            state: "parked",
            generation: current.generation + 1,
            attempts: current.attempts + 1,
            last_error_code: "draft_save_destination_plan_invalid",
            parked_at: completedAt,
            updated_at: new Date(completedAt).toISOString(),
          })
          .where(
            and(
              eq(schema.draftSaveCleanupIntents.claim_token, intent.claim_token),
              eq(schema.draftSaveCleanupIntents.state, "pending"),
              eq(schema.draftSaveCleanupIntents.generation, current.generation),
            ),
          )
          .run();
        return;
      }
      if (succeeded && completedAt >= current.verify_until) {
        this.db
          .delete(schema.draftSaveCleanupIntents)
          .where(
            eq(schema.draftSaveCleanupIntents.claim_token, intent.claim_token),
          )
          .run();
        return;
      }
      const attempts = current.attempts + 1;
      const delay = Math.min(
        DRAFT_SAVE_CLEANUP_INITIAL_DELAY_MS * 2 ** Math.min(attempts, 8),
        DRAFT_SAVE_CLEANUP_MAX_DELAY_MS,
      );
      this.db
        .update(schema.draftSaveCleanupIntents)
        .set({
          attempts,
          next_attempt_at: completedAt + delay,
          last_error_code: succeeded ? null : "draft_save_cleanup_r2_failed",
          updated_at: new Date(completedAt).toISOString(),
        })
        .where(
          eq(schema.draftSaveCleanupIntents.claim_token, intent.claim_token),
        )
        .run();
    });
    return this._nextDraftSaveCleanupAt();
  }

  listParkedDraftSaveCleanupIntents(
    afterClaimToken: string | undefined,
    limit: number,
  ) {
    const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
    const rows = this.db
      .select({
        claimToken: schema.draftSaveCleanupIntents.claim_token,
        draftId: schema.draftSaveCleanupIntents.draft_id,
        generation: schema.draftSaveCleanupIntents.generation,
        attempts: schema.draftSaveCleanupIntents.attempts,
        lastErrorCode: schema.draftSaveCleanupIntents.last_error_code,
        parkedAt: schema.draftSaveCleanupIntents.parked_at,
      })
      .from(schema.draftSaveCleanupIntents)
      .where(
        and(
          eq(schema.draftSaveCleanupIntents.state, "parked"),
          ...(afterClaimToken
            ? [gt(schema.draftSaveCleanupIntents.claim_token, afterClaimToken)]
            : []),
        ),
      )
      .orderBy(asc(schema.draftSaveCleanupIntents.claim_token))
      .limit(boundedLimit + 1)
      .all();
    const hasMore = rows.length > boundedLimit;
    const items = rows.slice(0, boundedLimit);
    return {
      items,
      ...(hasMore ? { next: items.at(-1)?.claimToken } : {}),
    };
  }

  async repairParkedDraftSaveCleanupIntent(
    claimToken: string,
    input: { expectedGeneration: number; destinationKeys: string[] },
    actor: ActivityActor,
  ) {
    const destinationPlan = decodeDraftSaveDestinationPlan(
      JSON.stringify(input.destinationKeys),
    );
    if (!destinationPlan.ok || destinationPlan.keys.length === 0) {
      return { status: "invalid_plan" as const };
    }
    const repairedAt = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      const current = this.db
        .select()
        .from(schema.draftSaveCleanupIntents)
        .where(eq(schema.draftSaveCleanupIntents.claim_token, claimToken))
        .get();
      if (!current) return { status: "not_found" as const };
      if (current.state !== "parked") {
        return { status: "not_parked" as const };
      }
      if (current.generation !== input.expectedGeneration) {
        return {
          status: "generation_conflict" as const,
          generation: current.generation,
        };
      }
      const generation = current.generation + 1;
      const occurredAt = new Date(repairedAt).toISOString();
      this.db
        .update(schema.draftSaveCleanupIntents)
        .set({
          destination_keys: JSON.stringify(destinationPlan.keys),
          state: "pending",
          generation,
          attempts: 0,
          next_attempt_at: repairedAt,
          verify_until: repairedAt + DRAFT_SAVE_REPLAY_RETENTION_MS,
          last_error_code: null,
          parked_at: null,
          updated_at: occurredAt,
        })
        .where(
          and(
            eq(schema.draftSaveCleanupIntents.claim_token, claimToken),
            eq(schema.draftSaveCleanupIntents.state, "parked"),
            eq(schema.draftSaveCleanupIntents.generation, current.generation),
          ),
        )
        .run();
      this._recordActivity(
        actor,
        "draft_save_cleanup_repaired",
        "draft",
        current.draft_id,
        { generation, objectCount: destinationPlan.keys.length },
        occurredAt,
      );
      return { status: "repaired" as const, generation };
    });
    if (result.status === "repaired") {
      try {
        await this._scheduleAlarmAt(repairedAt + 100);
      } catch {
        console.error(
          "[draft-save-cleanup] repaired intent remains durably pending",
        );
      }
    }
    return result;
  }

  async queueAttachmentCleanup(
    emailId: string,
    keys: string[],
    actor: ActivityActor = { kind: "system" },
    promotionOwner?: string,
	  ) {
	    if (keys.length === 0) return;
	const createdAt = Date.now();
	await this.ctx.storage.transaction(async (transaction) => {
	  const queue =
		(await transaction.get<AttachmentCleanupJob[]>(
		  ATTACHMENT_CLEANUP_QUEUE_KEY,
		)) ?? [];
	  for (const key of [...new Set(keys)]) {
		queue.push({
		  id: crypto.randomUUID(),
		  emailId,
		  keys: [key],
		  ...(promotionOwner ? { promotionOwner } : {}),
		  attempts: 0,
		  createdAt,
		  state: "pending",
		  generation: 0,
		  nextAttemptAt: createdAt,
		});
	  }
	  await transaction.put(ATTACHMENT_CLEANUP_QUEUE_KEY, queue);
	});
	try {
	  this._recordActivity(actor, "attachment_cleanup_queued", "email", emailId, {
		objectCount: keys.length,
	  });
	} catch (error) {
	  console.error("Attachment cleanup queued without activity projection", {
		emailId,
		objectCount: keys.length,
		errorName: error instanceof Error ? error.name : "UnknownError",
	  });
	}
	try {
	  await this._scheduleAlarmAt(Date.now() + 100);
	} catch (error) {
	  console.error("Attachment cleanup remains durably pending", {
		emailId,
		objectCount: keys.length,
		errorName: error instanceof Error ? error.name : "UnknownError",
	  });
	}
  }

	protected _normalizeAttachmentCleanupQueue(
	  queue: AttachmentCleanupJob[],
	  now: number,
	): AttachmentCleanupJob[] {
	  return queue.flatMap((job) =>
		[...new Set(job.keys)]
		  .filter((key) => typeof key === "string" && key.length > 0 && key.length <= 1024)
		  .map((key, index) => ({
			...job,
			id: job.keys.length === 1 ? job.id : `${job.id}:${index}`,
			keys: [key],
			state: job.state === "parked" ? "parked" as const : "pending" as const,
			generation: Number.isInteger(job.generation) && (job.generation ?? 0) >= 0
			  ? job.generation
			  : 0,
			nextAttemptAt: Number.isFinite(job.nextAttemptAt)
			  ? job.nextAttemptAt
			  : now,
		  })),
	  );
	}

	protected _nextAttachmentCleanupAt(queue: AttachmentCleanupJob[]): number | null {
	  return queue
		.filter((job) => job.state !== "parked")
		.map((job) => job.nextAttemptAt ?? job.createdAt)
		.filter(Number.isFinite)
		.sort((a, b) => a - b)[0] ?? null;
	}

	  protected async _processAttachmentCleanup(now = Date.now()): Promise<number | null> {
	    const queue =
	      (await this.ctx.storage.get<AttachmentCleanupJob[]>(
	        ATTACHMENT_CLEANUP_QUEUE_KEY,
	      )) ?? [];
	const normalized = this._normalizeAttachmentCleanupQueue(queue, now);
	const job = normalized
	  .filter((candidate) =>
		candidate.state !== "parked" && (candidate.nextAttemptAt ?? now) <= now,
	  )
	  .sort((a, b) =>
		(a.nextAttemptAt ?? a.createdAt) - (b.nextAttemptAt ?? b.createdAt) ||
		a.createdAt - b.createdAt || a.id.localeCompare(b.id),
	  )[0];
	if (!job) {
	  if (JSON.stringify(normalized) !== JSON.stringify(queue)) {
		await this.ctx.storage.put(ATTACHMENT_CLEANUP_QUEUE_KEY, normalized);
	  }
	  return this._nextAttachmentCleanupAt(normalized);
	}
    let succeeded = false;
    try {
      if (job.promotionOwner) {
        const ownedKeys: string[] = [];
        for (const key of job.keys) {
          const object = await this.env.BUCKET.get(key);
          if (object?.customMetadata?.promotionOwner === job.promotionOwner) {
            ownedKeys.push(key);
          }
        }
        if (ownedKeys.length > 0) await this.env.BUCKET.delete(ownedKeys);
      } else {
        await this.env.BUCKET.delete(job.keys);
      }
      succeeded = true;
      this._recordActivity(
        { kind: "system" },
        "attachment_cleanup_completed",
        "email",
        job.emailId,
        { objectCount: job.keys.length, attempts: job.attempts + 1 },
      );
	} catch {
	  console.error("[mail-cleanup] legacy attachment deletion failed", {
		count: 1,
		operation: "legacy_attachment_cleanup",
		status: "pending",
		errorCode: "R2_DELETION_FAILED",
	  });
    }
    // R2 I/O yields the input gate. Re-read before finalization so a cleanup
    // queued during that yield cannot be overwritten by this job's old snapshot.
	return this.ctx.storage.transaction(async (transaction) => {
	  const latestQueue = this._normalizeAttachmentCleanupQueue(
		(await transaction.get<AttachmentCleanupJob[]>(
		  ATTACHMENT_CLEANUP_QUEUE_KEY,
		)) ?? [],
		now,
	  );
	  const latestJob = latestQueue.find(
		(candidate) => candidate.id === job.id && candidate.generation === job.generation,
	  );
	  if (succeeded) {
		const remaining = latestQueue.filter(
		  (candidate) =>
			candidate.id !== job.id || candidate.generation !== job.generation,
		);
		await transaction.put(ATTACHMENT_CLEANUP_QUEUE_KEY, remaining);
		return this._nextAttachmentCleanupAt(remaining);
	  }
	  if (latestJob) {
		latestJob.attempts += 1;
		latestJob.generation = (latestJob.generation ?? 0) + 1;
		latestJob.lastErrorCode = "attachment_cleanup_r2_failed";
		if (latestJob.attempts >= 6) {
		  latestJob.state = "parked";
		  latestJob.parkedAt = now;
		  delete latestJob.nextAttemptAt;
		} else {
		  const delays = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
		  latestJob.nextAttemptAt = now + delays[latestJob.attempts - 1]!;
		}
	  }
	  await transaction.put(ATTACHMENT_CLEANUP_QUEUE_KEY, latestQueue);
	  return this._nextAttachmentCleanupAt(latestQueue);
	});
	  }

	async listParkedAttachmentCleanupJobs(limit: number) {
	  const queue = this._normalizeAttachmentCleanupQueue(
		(await this.ctx.storage.get<AttachmentCleanupJob[]>(ATTACHMENT_CLEANUP_QUEUE_KEY)) ?? [],
		Date.now(),
	  );
	  return {
		items: queue
		  .filter((job) => job.state === "parked")
		  .sort((a, b) => (a.parkedAt ?? 0) - (b.parkedAt ?? 0) || a.id.localeCompare(b.id))
		  .slice(0, Math.max(1, Math.min(100, Math.trunc(limit))))
		  .map((job) => ({
			recoveryRef: job.id,
			emailId: job.emailId,
			generation: job.generation ?? 0,
			attempts: job.attempts,
			lastErrorCode: job.lastErrorCode ?? null,
			parkedAt: job.parkedAt ?? null,
		  })),
	  };
	}

	async repairParkedAttachmentCleanupJob(
	  recoveryRef: string,
	  input: { operationKey: string; expectedGeneration: number },
	  actor: ActivityActor,
	) {
	  const now = Date.now();
	  const result = await this.ctx.storage.transaction(async (transaction) => {
		const queue = this._normalizeAttachmentCleanupQueue(
		  (await transaction.get<AttachmentCleanupJob[]>(ATTACHMENT_CLEANUP_QUEUE_KEY)) ?? [],
		  now,
		);
		const job = queue.find((candidate) => candidate.id === recoveryRef);
		if (!job) return { status: "not_found" as const };
		if (job.state !== "parked") return { status: "not_parked" as const };
		if ((job.generation ?? 0) !== input.expectedGeneration) {
		  return { status: "generation_conflict" as const, generation: job.generation ?? 0 };
		}
		const generation = (job.generation ?? 0) + 1;
		job.state = "pending";
		job.generation = generation;
		job.attempts = 0;
		job.nextAttemptAt = now;
		delete job.lastErrorCode;
		delete job.parkedAt;
		await transaction.put(ATTACHMENT_CLEANUP_QUEUE_KEY, queue);
		return { status: "repaired" as const, generation, emailId: job.emailId };
	  });
	  if (result.status !== "repaired") return result;
	  try {
		this._recordActivityOnce(
		  `attachment_cleanup_repaired:${recoveryRef}:${input.operationKey}`,
		  actor,
		  "attachment_cleanup_repaired",
		  "email",
		  result.emailId,
		  { generation: result.generation },
		  new Date(now).toISOString(),
		);
	  } catch {
		console.error("Attachment cleanup repair committed without activity projection", {
		  recoveryRef,
		});
	  }
	  try {
		await this._scheduleAlarmAt(now + 100);
	  } catch {
		console.error("Attachment cleanup repair remains durably pending", {
		  recoveryRef,
		});
	  }
	  return { status: "repaired" as const, generation: result.generation };
	}
}
