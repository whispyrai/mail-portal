import { apply, settleQueued } from "./commands.ts";
import { eq, and, asc, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import { arrayBufferToBase64, storedAttachmentKey, outboundAttachmentBytesMatch } from "../lib/attachments";
import { mailboxAccess } from "../lib/mailbox-access";
import { type OutboundAttachmentByteIdentity, type OutboundDeliveryActor } from "../lib/outbound-delivery-contract";
import { deserializeOutboundSnapshot } from "./outbound-storage";
import { readRecipientSuggestions, recordRecipientInteractions, seedRecipientInteractions } from "../lib/recipient-memory.ts";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import { createMailPeopleProjector } from "../lib/people/index.ts";
import { type NormalizedMailPeopleListQuery, type NormalizedMailPersonTimelineQuery, validateMailPersonId, validateNormalizedMailPeopleListQuery, validateNormalizedMailPersonTimelineQuery } from "../../shared/mail-people.ts";
import { normalizeMailAddress } from "../lib/mail-address.ts";
import { readRelationshipBriefEvidence } from "../lib/relationship-brief-evidence.ts";
import { readAutomationPlanningContext } from "../lib/automation-rules/mailbox-runtime.ts";
import { createSemanticIndex } from "../lib/semantic-index.ts";
import { advanceSemanticMailboxIndex } from "../lib/semantic-index-runtime.ts";
import { createSemanticIndexProvider } from "../lib/semantic-provider.ts";
import { createWorkersAiSemanticRichDocumentConverter } from "../lib/semantic-attachment-converter.ts";
import { semanticMailboxNamespace } from "../lib/semantic-search.ts";
import { isSemanticSearchEnabled } from "../lib/features.ts";
import { resolveBrand } from "../routes/brand.ts";
import { OutboundAttachmentIntegrityError, SEMANTIC_SCHEDULER_MAILBOX_KEY, SEMANTIC_SCHEDULER_FAILURES_KEY, SEMANTIC_SCHEDULER_MAX_FAILURES, semanticSchedulerErrorCode, ATTACHMENT_CLEANUP_QUEUE_KEY, type AttachmentCleanupJob, type BulkJob } from "./mailbox-support.ts";
import { MailboxProviderEvents } from "./mailbox-provider-events.ts";

export abstract class MailboxAlarms extends MailboxProviderEvents {
  protected async _scheduleAlarmAt(timestamp: number) {
    const existing = await this.ctx.storage.getAlarm();
    const now = Date.now();
    if (existing !== null && existing <= now) {
      await this.ctx.storage.setAlarm(now);
    } else if (existing === null || timestamp < existing) {
      await this.ctx.storage.setAlarm(timestamp);
    }
  }

  protected async _scheduleBulkAlarmAt(
    timestamp: number,
    input: {
      stage: "throttle_schedule" | "next_job_schedule";
      startedAt: number;
      jobId: string;
      job?: BulkJob;
    },
  ): Promise<void> {
    try {
      await this._scheduleAlarmAt(timestamp);
    } catch (error) {
      console.error("[bulk-send] alarm pass failed", {
        operation: "bulk_alarm_pass",
        stage: input.stage,
        mailboxId: input.job?.fromEmail,
        operationId: input.job?.operationId,
        jobId: input.jobId,
        result: "failure",
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry_alarm",
        durationMs: Date.now() - input.startedAt,
      });
      throw error;
    }
  }

  protected async _ensureBulkMaintenanceAlarmForJob(input: {
    startedAt: number;
    jobId: string;
    job?: BulkJob;
  }): Promise<void> {
    try {
      await this._ensureBulkMaintenanceAlarm();
    } catch (error) {
      console.error("[bulk-send] alarm pass failed", {
        operation: "bulk_alarm_pass",
        stage: "terminal_maintenance_schedule",
        mailboxId: input.job?.fromEmail,
        operationId: input.job?.operationId,
        jobId: input.jobId,
        result: "failure",
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry_alarm",
        durationMs: Date.now() - input.startedAt,
      });
      throw error;
    }
  }

  protected async _processSemanticIndexAlarm(alarmNow: number): Promise<number | null> {
    const mailboxId = await this.ctx.storage.get<string>(
      SEMANTIC_SCHEDULER_MAILBOX_KEY,
    );
    if (!mailboxId) return null;
    const brand = resolveBrand(this.env.BRAND);
    if (
      !isSemanticSearchEnabled(this.env.FEATURES, brand.id) ||
      !this.env.SEMANTIC_INDEX
    ) {
      await this.ctx.storage.delete(SEMANTIC_SCHEDULER_MAILBOX_KEY);
      await this.ctx.storage.delete(SEMANTIC_SCHEDULER_FAILURES_KEY);
      return null;
    }

    try {
      await advanceSemanticMailboxIndex({
        mailbox: this,
        bucket: {
          head: (key) => this.env.BUCKET.head(key),
          get: async (key, etag) => {
            const object = await this.env.BUCKET.get(key, {
              onlyIf: { etagMatches: etag },
            });
            return object && "body" in object ? object : null;
          },
        },
        converter: createWorkersAiSemanticRichDocumentConverter(this.env, mailboxId),
        provider: createSemanticIndexProvider(this.env, mailboxId),
        namespace: await semanticMailboxNamespace(brand.id, mailboxId),
        onObservationError: (error) => {
          console.error("[semantic-index] visibility observation failed", {
            errorCode: semanticSchedulerErrorCode(error),
          });
        },
      });
      await this.ctx.storage.delete(SEMANTIC_SCHEDULER_FAILURES_KEY);
      const next = createSemanticIndex({
        store: this.ctx.storage,
      }).nextAdvanceAt(Date.now());
      if (next === null) {
        await this.ctx.storage.delete(SEMANTIC_SCHEDULER_MAILBOX_KEY);
        return null;
      }
      return Math.max(Date.now() + 100, next);
    } catch (error) {
      const failures =
        ((await this.ctx.storage.get<number>(
          SEMANTIC_SCHEDULER_FAILURES_KEY,
        )) ?? 0) + 1;
      console.error("[semantic-index] alarm turn failed", {
        errorCode: semanticSchedulerErrorCode(error),
        attempt: failures,
      });
      if (failures >= SEMANTIC_SCHEDULER_MAX_FAILURES) {
        createSemanticIndex({ store: this.ctx.storage }).failProjection(
          "scheduler_exhausted",
        );
        await this.ctx.storage.delete(SEMANTIC_SCHEDULER_MAILBOX_KEY);
        await this.ctx.storage.delete(SEMANTIC_SCHEDULER_FAILURES_KEY);
        return null;
      }
      await this.ctx.storage.put(SEMANTIC_SCHEDULER_FAILURES_KEY, failures);
      return alarmNow + Math.min(30_000 * 2 ** (failures - 1), 15 * 60_000);
    }
  }

  protected _nextAutomationAlarmAt(): number | null {
    const row = [
      ...this.ctx.storage.sql.exec<{ dueAt: string | null }>(
        `SELECT MIN(due_at) AS dueAt FROM (
			 SELECT next_attempt_at AS due_at FROM automation_runs
			 WHERE state = 'pending' AND next_attempt_at IS NOT NULL
			 UNION ALL
			 SELECT lease_expires_at AS due_at FROM automation_runs
			 WHERE state = 'processing' AND lease_expires_at IS NOT NULL
			)`,
      ),
    ][0];
    if (!row?.dueAt) return null;
    const timestamp = Date.parse(row.dueAt);
    return Number.isFinite(timestamp) ? timestamp : null;
  }

  protected _processAutomationRulesAlarm(): number | null {
    const automation = this._automationRules();
    for (let processed = 0; processed < 2; processed += 1) {
      let claim;
      try {
        claim = automation.claimNextRun();
      } catch (error) {
        console.error("[automation-rules] could not claim due work", {
          error: error instanceof Error ? error.message : String(error),
        });
        break;
      }
      if (!claim) break;
      try {
        const context = readAutomationPlanningContext(
          this.ctx.storage.sql,
          claim.triggerMessageId,
        );
        if (!context) {
          automation.failClaim(claim, "message_unavailable", false);
          continue;
        }
        const plan = automation.planRun(claim.rules, context);
        // A rule's move is Done for the conversation, recorded with the rule as its actor.
        const finalized = automation.finalizeClaim(claim, plan, (ownedPlan) => {
          if (!ownedPlan.move) return;
          apply(this.ctx.storage.sql, {
            actor: { kind: "rule", id: ownedPlan.move.ruleId },
            command: { kind: "place", place: "done" },
            conversationIds: [context.snapshot.conversationId],
          });
        });
        if (!finalized) {
          console.warn("[automation-rules] lease expired before finalization", {
            runId: claim.id,
          });
        }
      } catch (error) {
        let recorded = false;
        try {
          recorded = automation.failClaim(claim, "runtime_failure", true);
        } catch (failureError) {
          console.error(
            "[automation-rules] could not persist execution failure",
            {
              runId: claim.id,
              error:
                failureError instanceof Error
                  ? failureError.message
                  : String(failureError),
            },
          );
        }
        console.error("[automation-rules] execution failed", {
          runId: claim.id,
          retryScheduled: recorded,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return this._nextAutomationAlarmAt();
  }

  protected async _selfHealCleanupAlarm(now = Date.now()) {
    const nextPending = this.db
      .select({ nextAttemptAt: schema.r2DeletionOutbox.next_attempt_at })
	      .from(schema.r2DeletionOutbox)
	      .where(
		and(
		  eq(schema.r2DeletionOutbox.state, "pending"),
		  isNull(schema.r2DeletionOutbox.parked_at),
		),
	  )
      .orderBy(
        asc(schema.r2DeletionOutbox.next_attempt_at),
        asc(schema.r2DeletionOutbox.r2_key),
      )
      .limit(1)
      .get();
    const nextDeleting = this.db
      .select({ leaseExpiresAt: schema.r2DeletionOutbox.lease_expires_at })
      .from(schema.r2DeletionOutbox)
	      .where(
		and(
		  eq(schema.r2DeletionOutbox.state, "deleting"),
		  isNull(schema.r2DeletionOutbox.parked_at),
		),
	  )
      .orderBy(
        asc(schema.r2DeletionOutbox.lease_expires_at),
        asc(schema.r2DeletionOutbox.r2_key),
      )
      .limit(1)
      .get();
	let attachmentCleanupNextAt: number | null = null;
	try {
	  attachmentCleanupNextAt = this._nextAttachmentCleanupAt(
		this._normalizeAttachmentCleanupQueue(
		  (await this.ctx.storage.get<AttachmentCleanupJob[]>(
			ATTACHMENT_CLEANUP_QUEUE_KEY,
		  )) ?? [],
		  now,
		),
	  );
	} catch (error) {
	  console.error("failed to inspect attachment cleanup during mailbox read", {
		operation: "attachment_cleanup_queue",
		status: "unknown",
		errorName: error instanceof Error ? error.name : "UnknownError",
	  });
    }
    const nextDraftSaveCleanupAt = this._nextDraftSaveCleanupAt();
    const nextDraftSaveClaimExpiryAt = this._nextDraftSaveClaimExpiryAt();
    const candidates = [
      nextPending?.nextAttemptAt,
      nextDeleting?.leaseExpiresAt,
      nextDraftSaveCleanupAt,
	  nextDraftSaveClaimExpiryAt,
	  attachmentCleanupNextAt,
    ].flatMap((value) => {
      if (!value) return [];
      if (typeof value === "number") {
        return [Number.isFinite(value) ? value : now];
      }
      const parsed = Date.parse(value);
      return [Number.isFinite(parsed) ? parsed : now];
    });
    if (candidates.length === 0) return;
    try {
      await this._scheduleAlarmAt(Math.max(now, Math.min(...candidates)));
    } catch (error) {
      console.error("failed to re-arm mailbox cleanup during mailbox read", {
        operation: "mailbox_cleanup_alarm",
        status: "pending",
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }

  protected async _ensureOutboundAlarm() {
    const nextActionAt = this._outboxService().nextActionAt();
	const recoveryNext = this.db
	  .select({
		next: sql<string | null>`MIN(CASE
		  WHEN ${schema.outboundAcceptanceRecovery.next_attempt_at} IS NULL
			OR strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.outboundAcceptanceRecovery.next_attempt_at}) IS NULL
			OR strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.outboundAcceptanceRecovery.next_attempt_at}) <> ${schema.outboundAcceptanceRecovery.next_attempt_at}
		  THEN '1970-01-01T00:00:00.000Z'
		  ELSE ${schema.outboundAcceptanceRecovery.next_attempt_at} END)`,
	  })
	  .from(schema.outboundAcceptanceRecovery)
	  .where(
		inArray(schema.outboundAcceptanceRecovery.state, ["pending", "retrying"]),
	  )
	  .get()?.next;
	const next = [nextActionAt, recoveryNext]
	  .flatMap((value) => (value ? [Date.parse(value)] : []))
	  .filter(Number.isFinite)
	  .sort((a, b) => a - b)[0];
	if (next !== undefined) await this._scheduleAlarmAt(Math.max(Date.now(), next));
  }

	  protected async _moveAcceptedOutboundToSent(
    emailId: string,
    sesMessageId: string,
    actor: OutboundDeliveryActor,
    at: string,
  ) {
	    return this.ctx.storage.transactionSync(() => {
		  const current = this.db
			.select({
			  folderId: schema.emails.folder_id,
			  rawHeaders: schema.emails.raw_headers,
			})
			.from(schema.emails)
			.where(eq(schema.emails.id, emailId))
			.get();
		  if (!current || current.rawHeaders === null) {
			return { status: "snapshot_missing" as const };
		  }
		  const snapshot = deserializeOutboundSnapshot(current.rawHeaders);
		  if (!snapshot) {
			return { status: "outbound_snapshot_invalid" as const };
		  }
	  if (current.folderId !== Folders.OUTBOX) {
		this.db
		  .update(schema.emails)
		  .set({
			message_id: sesMessageId,
			date: at,
			recipient_memory_origin: RecipientMemoryOrigins.ACCEPTED_OUTBOUND,
		  })
		  .where(eq(schema.emails.id, emailId))
		  .run();
	  } else {
        this.db
        .update(schema.emails)
        .set({
          folder_id: Folders.SENT,
          date: at,
          message_id: sesMessageId,
          read: 1,
          recipient_memory_origin: RecipientMemoryOrigins.ACCEPTED_OUTBOUND,
        })
		.where(
		  and(
			eq(schema.emails.id, emailId),
			eq(schema.emails.folder_id, Folders.OUTBOX),
		  ),
		)
        .run();
	  }
	      settleQueued(this.ctx.storage.sql);
	      recordRecipientInteractions(this.ctx.storage.sql, {
	          sourceEmailId: emailId,
	          direction: "sent",
	          occurredAt: at,
	          mailboxAddress: snapshot.mailboxId,
	          addresses: [...snapshot.to, ...snapshot.cc, ...snapshot.bcc],
	        });
	        createMailPeopleProjector({
	          store: this.ctx.storage,
	          mailboxAddress: snapshot.mailboxId,
	        }).projectMessage(emailId);
	  this._recordActivityOnce(
		`outbound_provider_accepted:${emailId}`,
        actor,
        "outbound_provider_accepted",
        "email",
        emailId,
	        { sesMessageId },
	        at,
	      );
		  return { status: "projected" as const };
	    });
	  }

  async getRecipientSuggestions(
    mailboxAddress: string,
    query: string,
    limit: number,
  ) {
    this.ctx.storage.transactionSync(() => {
      seedRecipientInteractions(this.ctx.storage.sql, mailboxAddress);
    });
    return readRecipientSuggestions(
      this.ctx.storage.sql,
      mailboxAddress,
      query,
      limit,
    );
  }

  async listMailPeople(
    mailboxAddress: string,
    query: NormalizedMailPeopleListQuery,
  ) {
    const normalizedMailbox = normalizeMailAddress(mailboxAddress);
    if (!normalizedMailbox || normalizedMailbox !== mailboxAddress) {
      throw new Error("Mailbox address is invalid");
    }
    return createMailPeopleProjector({
      store: this.ctx.storage,
      mailboxAddress: normalizedMailbox,
    }).listPeople(validateNormalizedMailPeopleListQuery(query));
  }

  async getMailPerson(mailboxAddress: string, personId: string) {
    const normalizedMailbox = normalizeMailAddress(mailboxAddress);
    if (!normalizedMailbox || normalizedMailbox !== mailboxAddress) {
      throw new Error("Mailbox address is invalid");
    }
    return createMailPeopleProjector({
      store: this.ctx.storage,
      mailboxAddress: normalizedMailbox,
    }).getPerson(validateMailPersonId(personId));
  }

  async listMailPersonTimeline(
    mailboxAddress: string,
    personId: string,
    query: NormalizedMailPersonTimelineQuery,
  ) {
    const normalizedMailbox = normalizeMailAddress(mailboxAddress);
    if (!normalizedMailbox || normalizedMailbox !== mailboxAddress) {
      throw new Error("Mailbox address is invalid");
    }
    const id = validateMailPersonId(personId);
    return createMailPeopleProjector({
      store: this.ctx.storage,
      mailboxAddress: normalizedMailbox,
    }).listPersonTimeline(
      id,
      validateNormalizedMailPersonTimelineQuery(query, id),
    );
  }

  async getRelationshipBriefEvidence(mailboxAddress: string, personId: string) {
    const normalizedMailbox = normalizeMailAddress(mailboxAddress);
    if (!normalizedMailbox || normalizedMailbox !== mailboxAddress) {
      throw new Error("Mailbox address is invalid");
    }
    const id = validateMailPersonId(personId);
    const projector = createMailPeopleProjector({
      store: this.ctx.storage,
      mailboxAddress: normalizedMailbox,
    });
    const prepared = projector.getPerson(id);
    if (prepared.status === "building") {
      return {
        state: "building" as const,
        processedMessages: prepared.processedMessages,
        retryAfterMs: prepared.retryAfterMs,
      };
    }
    if (prepared.person === null) return { state: "not_found" as const };
    return readRelationshipBriefEvidence(this.ctx.storage.sql, id);
  }

  async claimRelationshipBriefGeneration(
    cacheKey: string,
    ownerUserId: string,
    claimToken: string,
    expiresAt: number,
  ) {
    return this._claimBriefGeneration(
      cacheKey,
      ownerUserId,
      claimToken,
      expiresAt,
    );
  }

  async releaseRelationshipBriefGeneration(
    cacheKey: string,
    ownerUserId: string,
    claimToken: string,
  ) {
    return this._releaseBriefGeneration(cacheKey, ownerUserId, claimToken);
  }

  protected async _consumeAcceptedSourceDraft(
    draftId: string | undefined,
    draftVersion: number | undefined,
    actor: OutboundDeliveryActor,
  ) {
    if (!draftId || draftVersion === undefined) return;
    const consumed = await this.consumeDraftVersion(
      draftId,
      draftVersion,
      actor,
    );
    if (consumed.status !== "consumed") return;
	// Exact R2 deletion intents were committed in the same transaction that
	// consumed the draft and retired its attachment ownership rows.
  }

  protected async _loadOutboundAttachments(
    emailId: string,
    expectedAttachmentIds: readonly string[],
    byteIdentities: readonly OutboundAttachmentByteIdentity[] | undefined,
  ) {
    const email = this.db
      .select({ id: schema.emails.id })
      .from(schema.emails)
      .where(eq(schema.emails.id, emailId))
      .get();
    if (!email) throw new OutboundAttachmentIntegrityError("snapshot_missing");
    const attachments = this.db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, emailId))
      .all();
    const storedAttachmentIds = attachments
      .map((attachment) => attachment.id)
      .sort();
    const expectedIds = [...expectedAttachmentIds].sort();
    if (expectedIds.length > 0 && byteIdentities === undefined) {
      throw new OutboundAttachmentIntegrityError(
        "attachment_integrity_unverifiable",
      );
    }
    const identityById = new Map(
      (byteIdentities ?? []).map((identity) => [identity.id, identity]),
    );
    if (
      storedAttachmentIds.length !== expectedIds.length ||
      storedAttachmentIds.some((id, index) => id !== expectedIds[index]) ||
      identityById.size !== expectedIds.length ||
      expectedIds.some((id) => !identityById.has(id))
    ) {
      throw new OutboundAttachmentIntegrityError(
        "attachment_metadata_mismatch",
      );
    }
    return Promise.all(
      attachments.map(async (attachment) => {
        const identity = identityById.get(attachment.id);
        if (!identity) {
          throw new OutboundAttachmentIntegrityError(
            "attachment_integrity_unverifiable",
          );
        }
        const object = await this.env.BUCKET.get(
          storedAttachmentKey(attachment),
        );
        if (!object) {
          throw new OutboundAttachmentIntegrityError("attachment_missing");
        }
        if (
          object.size !== attachment.size ||
          identity.byteLength !== attachment.size
        ) {
          throw new OutboundAttachmentIntegrityError(
            "attachment_size_mismatch",
          );
        }
        const bytes = await object.arrayBuffer();
        if (bytes.byteLength !== attachment.size) {
          throw new OutboundAttachmentIntegrityError(
            "attachment_size_mismatch",
          );
        }
        if (!(await outboundAttachmentBytesMatch(bytes, identity))) {
          throw new OutboundAttachmentIntegrityError(
            "attachment_content_mismatch",
          );
        }
		if (
			identity.filename !== attachment.filename ||
			identity.mimetype !== attachment.mimetype ||
			identity.disposition !== attachment.disposition ||
			(identity.contentId ?? null) !== (attachment.content_id ?? null)
		) {
			throw new OutboundAttachmentIntegrityError(
				"attachment_metadata_mismatch",
			);
		}
        return {
          content: arrayBufferToBase64(bytes),
          filename: identity.filename,
          type: identity.mimetype,
          disposition: identity.disposition,
          ...(identity.disposition === "inline" && identity.contentId
            ? { contentId: identity.contentId }
            : {}),
        };
      }),
    );
  }

  protected async _outboundActorStillAuthorized(
    actor: OutboundDeliveryActor,
    mailboxId: string,
  ): Promise<boolean> {
    if (!actor.id) return false;
    return mailboxAccess(this.env).canAccessMailbox(actor.id, mailboxId);
  }

  protected _parkOutboundAcceptanceRecovery(
	deliveryId: string,
	code: string,
	at: string,
  ) {
	this.ctx.storage.transactionSync(() => {
	  const current = this.db
		.select({ generation: schema.outboundAcceptanceRecovery.generation })
		.from(schema.outboundAcceptanceRecovery)
		.where(eq(schema.outboundAcceptanceRecovery.delivery_id, deliveryId))
		.get();
	  if (!current) return;
	  const generation = current.generation + 1;
	  this.db
		.update(schema.outboundAcceptanceRecovery)
		.set({
		  state: "parked",
		  generation,
		  next_attempt_at: null,
		  last_error_code: code,
		  updated_at: at,
		})
		.where(eq(schema.outboundAcceptanceRecovery.delivery_id, deliveryId))
		.run();
	  this._recordActivityOnce(
		`outbound_acceptance_recovery_parked:${deliveryId}:${generation}`,
		{ kind: "system" },
		"outbound_acceptance_recovery_parked",
		"outbound_delivery",
		deliveryId,
		{ code, generation },
		at,
	  );
	});
  }

  protected _deferOutboundAcceptanceRecovery(
	row: typeof schema.outboundAcceptanceRecovery.$inferSelect,
	at: string,
  ) {
	const attempts = row.attempt_count + 1;
	if (attempts >= 6) {
	  this._parkOutboundAcceptanceRecovery(
		row.delivery_id,
		"outbound_projection_retry_exhausted",
		at,
	  );
	  return;
	}
	const delays = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
	this.db
	  .update(schema.outboundAcceptanceRecovery)
	  .set({
		state: "retrying",
		attempt_count: attempts,
		next_attempt_at: new Date(Date.parse(at) + delays[attempts - 1]!).toISOString(),
		last_error_code: "outbound_projection_deferred",
		updated_at: at,
	  })
	  .where(eq(schema.outboundAcceptanceRecovery.delivery_id, row.delivery_id))
	  .run();
  }
}
