import { eq, and, or, asc, inArray, isNull, lte, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { dispatchPreparedSesSend, prepareSesSend } from "../email-sender";
import { buildThreadToken, buildThreadingHeaders } from "../lib/email-helpers";
import { classifySesOutcome, type OutboundDeliveryActor } from "../lib/outbound-delivery-contract";
import { canReconcileConcurrentProviderTerminal, type StoredOutboundDelivery, TruthfulOutboxService } from "../lib/outbound-delivery-service";
import { isCanonicalUtcTimestamp } from "./outbound-storage";
import { OutboundAttachmentIntegrityError, OUTBOUND_PASS_BUDGET_MS } from "./mailbox-support.ts";
import { MailboxAlarms } from "./mailbox-alarms.ts";

export abstract class MailboxOutboundDispatch extends MailboxAlarms {
  protected async _processOutboundAcceptanceRecovery(now: string) {
	const rows = this.db
	  .select()
	  .from(schema.outboundAcceptanceRecovery)
	  .where(
		and(
		  inArray(schema.outboundAcceptanceRecovery.state, ["pending", "retrying"]),
		  or(
			isNull(schema.outboundAcceptanceRecovery.next_attempt_at),
			lte(schema.outboundAcceptanceRecovery.next_attempt_at, now),
			sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.outboundAcceptanceRecovery.next_attempt_at}) IS NULL`,
			sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.outboundAcceptanceRecovery.next_attempt_at}) <> ${schema.outboundAcceptanceRecovery.next_attempt_at}`,
		  ),
		),
	  )
	  .orderBy(
		asc(schema.outboundAcceptanceRecovery.next_attempt_at),
		asc(schema.outboundAcceptanceRecovery.delivery_id),
	  )
	  .limit(10)
	  .all();
	const actorKinds = new Set(["user", "mcp", "agent", "rule", "system"]);
	for (const row of rows) {
	  const acceptedAt = row.accepted_at;
	  const acceptedAtMs = acceptedAt ? Date.parse(acceptedAt) : Number.NaN;
	  const acceptedAtValid =
		acceptedAt !== null &&
		Number.isFinite(acceptedAtMs) &&
		new Date(acceptedAtMs).toISOString() === acceptedAt;
	  const sourcePairValid =
		(row.source_draft_id === null && row.source_draft_version === null) ||
		(Boolean(row.source_draft_id) &&
		  Number.isInteger(row.source_draft_version) &&
		  (row.source_draft_version ?? 0) >= 1);
	  const deliveryEvidence = this.db
		.select()
		.from(schema.outboundDeliveries)
		.where(eq(schema.outboundDeliveries.id, row.delivery_id))
		.get();
	  const attemptEvidence = row.attempt_id
		? this.db
			.select()
			.from(schema.outboundDeliveryAttempts)
			.where(eq(schema.outboundDeliveryAttempts.id, row.attempt_id))
			.get()
		: null;
	  const recoveryIdentityMatchesDelivery =
		Boolean(deliveryEvidence) &&
		deliveryEvidence!.email_id === row.email_id &&
		deliveryEvidence!.source_draft_id === row.source_draft_id &&
		deliveryEvidence!.source_draft_version === row.source_draft_version &&
		deliveryEvidence!.actor_kind === row.actor_kind &&
		(deliveryEvidence!.actor_id ?? null) === (row.actor_id ?? null);
	  const acceptedEvidence = this._acceptedOutboundProviderEvidence(row.delivery_id);
	  const acceptedAttemptEvidenceValid =
		acceptedEvidence.status === "valid" &&
		attemptEvidence?.delivery_id === row.delivery_id &&
		attemptEvidence.status === "accepted" &&
		acceptedEvidence.attempts.some(
		  (attempt) => attempt.id === attemptEvidence.id,
		);
	  if (
		!deliveryEvidence ||
		!recoveryIdentityMatchesDelivery ||
		!acceptedAttemptEvidenceValid ||
		!actorKinds.has(row.actor_kind) ||
		!sourcePairValid
	  ) {
		this._parkOutboundAcceptanceRecovery(
		  row.delivery_id,
		  "outbound_repair_evidence_mismatch",
		  now,
		);
		continue;
	  }
	  if (acceptedEvidence.status !== "valid") {
		this._parkOutboundAcceptanceRecovery(
		  row.delivery_id,
		  "outbound_repair_evidence_mismatch",
		  now,
		);
		continue;
	  }
	  const acceptedAttempts = acceptedEvidence.attempts;
	  const acceptedEvents = acceptedEvidence.events;
	  const acceptedTruth = acceptedEvidence.truth;
	  const authoritativeAttempt = acceptedEvidence.authoritativeAttempt;
	  const newerAmbiguousAttempt = this.db
		.select({ id: schema.outboundDeliveryAttempts.id })
		.from(schema.outboundDeliveryAttempts)
		.where(
		  and(
			eq(schema.outboundDeliveryAttempts.delivery_id, row.delivery_id),
			eq(schema.outboundDeliveryAttempts.status, "unknown"),
			sql`${schema.outboundDeliveryAttempts.attempt_number} > ${authoritativeAttempt.attempt_number}`,
		  ),
		)
		.get();
	  const aggregateStatus =
		acceptedTruth === "sent"
		  ? "sent"
		  : acceptedTruth === "unknown" || newerAmbiguousAttempt
			? "unknown"
			: "bounced";
	  const aggregateErrorCode = acceptedEvents.some(
		(event) => event.event_class === "complaint",
	  )
		? "ses_complaint"
		: aggregateStatus === "unknown" && acceptedTruth === "unknown"
		  ? "ses_bounce_scope_unknown"
		  : aggregateStatus === "bounced"
			? "ses_bounce"
			: aggregateStatus === "sent" && acceptedEvents.some(
				(event) => event.event_class === "bounce",
			  )
			  ? "ses_partial_bounce"
			  : aggregateStatus === "sent" && acceptedAttempts.some(
				  (attempt) =>
					attempt.provider_state === "bounced" ||
					attempt.provider_state === "bounce_scope_unknown",
				)
				? "ses_duplicate_attempt_partial_failure"
				: aggregateStatus === "unknown"
				  ? newerAmbiguousAttempt
					? "ses_duplicate_attempt_outcome_unknown"
					: deliveryEvidence.last_error_code ?? "ses_duplicate_attempt_outcome_unknown"
				  : null;
	  const duplicateAcceptanceAt = acceptedAttempts.length > 1
		? isCanonicalUtcTimestamp(deliveryEvidence.duplicate_acceptance_at)
		  ? deliveryEvidence.duplicate_acceptance_at
		  : acceptedAttempts[acceptedAttempts.length - 2]!.finished_at
		: null;
	  // A bounce keeps what the other side said about it; every other accepted outcome carries no message.
	  const keptBounceDetail = aggregateStatus === "bounced" ? deliveryEvidence.last_error_message : null;
	  const deliveryPreservesAcceptedTruth =
		deliveryEvidence.status === aggregateStatus &&
		deliveryEvidence.retry_origin_status === null &&
		deliveryEvidence.dispatch_phase === null &&
		deliveryEvidence.active_attempt_id === null &&
		deliveryEvidence.lease_token === null &&
		deliveryEvidence.lease_expires_at === null &&
		deliveryEvidence.next_attempt_at === null &&
		deliveryEvidence.accepted_attempt_count === acceptedAttempts.length &&
		deliveryEvidence.duplicate_acceptance_at === duplicateAcceptanceAt &&
		deliveryEvidence.ses_message_id === authoritativeAttempt.ses_message_id &&
		deliveryEvidence.sent_at === authoritativeAttempt.finished_at &&
		deliveryEvidence.failed_at === null &&
		deliveryEvidence.cancelled_at === null &&
		deliveryEvidence.last_error_code === aggregateErrorCode &&
		deliveryEvidence.last_error_message === keptBounceDetail &&
		(aggregateStatus === "unknown"
		  ? isCanonicalUtcTimestamp(deliveryEvidence.unknown_at)
		  : deliveryEvidence.unknown_at === null);
	  if (
		!deliveryPreservesAcceptedTruth ||
		row.attempt_id !== authoritativeAttempt.id ||
		row.accepted_at !== authoritativeAttempt.finished_at ||
		row.ses_message_id !== authoritativeAttempt.ses_message_id
	  ) {
		this.ctx.storage.transactionSync(() => {
		  this.db
			.update(schema.outboundDeliveries)
			.set({
			  status: aggregateStatus,
			  retry_origin_status: null,
			  dispatch_phase: null,
			  active_attempt_id: null,
			  lease_token: null,
			  lease_expires_at: null,
			  next_attempt_at: null,
			  ses_message_id: authoritativeAttempt.ses_message_id,
			  sent_at: authoritativeAttempt.finished_at,
			  failed_at: null,
			  unknown_at: aggregateStatus === "unknown" ? now : null,
			  cancelled_at: null,
			  duplicate_acceptance_at: duplicateAcceptanceAt,
			  last_error_code: aggregateErrorCode,
			  last_error_message: keptBounceDetail,
			  accepted_attempt_count: acceptedAttempts.length,
			  updated_at: now,
			})
			.where(eq(schema.outboundDeliveries.id, row.delivery_id))
			.run();
		  this.db
			.update(schema.outboundAcceptanceRecovery)
			.set({
			  attempt_id: authoritativeAttempt.id,
			  ses_message_id: authoritativeAttempt.ses_message_id,
			  accepted_at: authoritativeAttempt.finished_at,
			  next_attempt_at: now,
			  last_error_code: null,
			  updated_at: now,
			})
			.where(eq(schema.outboundAcceptanceRecovery.delivery_id, row.delivery_id))
			.run();
		});
		continue;
	  }
	  const structuralEvidenceValid =
		deliveryEvidence !== undefined &&
		deliveryPreservesAcceptedTruth &&
		recoveryIdentityMatchesDelivery &&
		attemptEvidence.id === authoritativeAttempt.id &&
		attemptEvidence.ses_message_id === row.ses_message_id &&
		attemptEvidence.finished_at === row.accepted_at;
	  if (
		!row.ses_message_id?.trim() ||
		!acceptedAtValid ||
		!actorKinds.has(row.actor_kind) ||
		!sourcePairValid ||
		!structuralEvidenceValid
	  ) {
		this._parkOutboundAcceptanceRecovery(
		  row.delivery_id,
		  structuralEvidenceValid
			? "outbound_repair_evidence_insufficient"
			: "outbound_repair_evidence_mismatch",
		  now,
		);
		continue;
	  }
	  const actor: OutboundDeliveryActor = {
		kind: row.actor_kind as OutboundDeliveryActor["kind"],
		...(row.actor_id ? { id: row.actor_id } : {}),
	  };
	  try {
			if (!row.message_projected_at) {
			  const projection = await this._moveAcceptedOutboundToSent(
				row.email_id,
				row.ses_message_id,
				actor,
				acceptedAt,
			  );
			  if (projection.status !== "projected") {
				this._parkOutboundAcceptanceRecovery(
					row.delivery_id,
					projection.status,
					now,
				);
				continue;
			  }
		  this.db
			.update(schema.outboundAcceptanceRecovery)
			.set({ message_projected_at: now, updated_at: now })
			.where(eq(schema.outboundAcceptanceRecovery.delivery_id, row.delivery_id))
			.run();
		}
		if (!row.draft_consumed_at) {
		  await this._consumeAcceptedSourceDraft(
			row.source_draft_id ?? undefined,
			row.source_draft_version ?? undefined,
			actor,
		  );
		  this.db
			.update(schema.outboundAcceptanceRecovery)
			.set({ draft_consumed_at: now, updated_at: now })
			.where(eq(schema.outboundAcceptanceRecovery.delivery_id, row.delivery_id))
			.run();
		}
		this.db
		  .update(schema.outboundAcceptanceRecovery)
		  .set({
			state: "completed",
			next_attempt_at: null,
			last_error_code: null,
			updated_at: now,
			completed_at: now,
		  })
		  .where(eq(schema.outboundAcceptanceRecovery.delivery_id, row.delivery_id))
		  .run();
	  } catch {
		this._deferOutboundAcceptanceRecovery(row, now);
	  }
	}
  }

  protected async _processOutboundAlarm(): Promise<void> {
    const service = this._outboxService();
    const now = new Date().toISOString();
    service.recoverExpiredLeases(now);
	await this._processOutboundAcceptanceRecovery(now);

	for (const delivery of service.listPendingCancellationRecovery(now, 10)) {
	  try {
		await this._recoverCancelledOutboundSnapshot(
		  delivery,
		  this._cancelledOutboundRecoveryActor(delivery.id),
		  delivery.cancelledAt ?? delivery.updatedAt,
		);
		this._completeCancelledOutboundRecovery(delivery.id);
	  } catch (error) {
		await this._deferCancelledOutboundRecovery(delivery.id, error);
	  }
	}

    // Reconcile both the Sent move and exact draft-version consumption. The
    // latter also runs after the email already moved, covering a crash between
    // those two idempotent steps.
    for (const delivery of service.listUnreconciledAccepted(now, 10)) {
		try {
			if (!delivery.sesMessageId?.trim()) {
				service.deferAcceptedReconciliation(
					delivery.id,
					new Date(Date.parse(now) + 5 * 60_000).toISOString(),
					"outbound_acceptance_identity_missing",
					"Provider acceptance is preserved, but its local message identity requires audited repair.",
				);
				continue;
			}
			const projection = await this._moveAcceptedOutboundToSent(
	            delivery.emailId,
	            delivery.sesMessageId,
	            delivery.actor,
	            delivery.sentAt ?? now,
			);
			if (projection.status !== "projected") {
				const evidence = this._acceptedOutboundProviderEvidence(delivery.id);
				if (evidence.status === "valid") {
					const attempt = evidence.authoritativeAttempt;
					this.db
						.insert(schema.outboundAcceptanceRecovery)
						.values({
							delivery_id: delivery.id,
							email_id: delivery.emailId,
							attempt_id: attempt.id,
							ses_message_id: attempt.ses_message_id,
							accepted_at: attempt.finished_at,
							source_draft_id: delivery.draftId ?? null,
							source_draft_version: delivery.draftVersion ?? null,
							actor_kind: delivery.actor.kind,
							actor_id: delivery.actor.id ?? null,
							state: "pending",
							generation: 0,
							attempt_count: 0,
							next_attempt_at: now,
							created_at: now,
							updated_at: now,
						})
						.onConflictDoNothing()
						.run();
					this._parkOutboundAcceptanceRecovery(
						delivery.id,
						projection.status,
						now,
					);
				} else {
					service.deferAcceptedReconciliation(
						delivery.id,
						new Date(Date.parse(now) + 5 * 60_000).toISOString(),
						"outbound_reconciliation_record_invalid",
						"Provider acceptance is preserved, but its local recovery evidence requires audited repair.",
					);
				}
				continue;
			}
        await this._consumeAcceptedSourceDraft(
          delivery.draftId,
          delivery.draftVersion,
          delivery.actor,
        );
		service.completeAcceptedReconciliation(delivery.id);
		} catch {
			service.deferAcceptedReconciliation(
				delivery.id,
				new Date(Date.parse(now) + 60_000).toISOString(),
				"outbound_reconciliation_deferred",
				"The accepted message remains safe while local reconciliation retries.",
			);
		}
    }

    // Due sends go out back to back in one pass. Bulk recipients are let into the outbox at the configured SES rate
    // (_processBulkSendAlarm), so draining what is due never outruns it; the budget keeps the other lanes on time.
    // Each acceptance leaves a recovery row, finished right after it so that queue stays as short as the outbox.
    const passEnds = Date.now() + OUTBOUND_PASS_BUDGET_MS;
    while (
      (await this._dispatchNextOutbound(service)) &&
      Date.now() < passEnds &&
      (this.ctx.storage.kv.get<number>("ses:paused-until") ?? 0) <= Date.now()
    ) {
      await this._processOutboundAcceptanceRecovery(new Date().toISOString());
    }
  }

  /** Whether `delivery` is a copy of a campaign that was stopped (its operation ended cancelled). */
  protected _stoppedCampaignOf(delivery: { kind: string; idempotencyKey: string }) {
    return delivery.kind === "bulk" && this.ctx.storage.sql.exec(
      "SELECT 1 FROM operations WHERE kind = 'campaign' AND state = 'cancelled' AND ?1 GLOB 'bulk:' || id || ':*'", delivery.idempotencyKey,
    ).toArray().length > 0;
  }

  /** A stopped campaign's copy, cancelled: its snapshot is retired with no draft left behind (the outbox alarm retries if this fails). */
  protected async _retireStoppedCopy(cancelled: StoredOutboundDelivery, actor: OutboundDeliveryActor, at: string) {
    try {
      await this._recoverCancelledOutboundSnapshot(cancelled, actor, at);
      this._completeCancelledOutboundRecovery(cancelled.id);
    } catch (error) {
      await this._deferCancelledOutboundRecovery(cancelled.id, error);
    }
  }

  /** Claims the next due delivery and takes it to the provider; false when nothing is due. */
  protected async _dispatchNextOutbound(service: TruthfulOutboxService): Promise<boolean> {
    const preflight = service.claimNextForPreflight(new Date().toISOString(), 60_000);
    if (!preflight) return false;
    // Per Cloudflare Durable Objects alarm docs, alarms run at least once and
    // only one alarm is scheduled per object. Persist and schedule the local
    // lease before any external preflight I/O so a restart has a recovery wake.
    await this._scheduleAlarmAt(Date.parse(preflight.delivery.leaseExpiresAt!));

    const leaseToken = preflight.delivery.leaseToken!;
    const snapshot = preflight.snapshot;
      let actorAuthorized: boolean;
      try {
        actorAuthorized = await this._outboundActorStillAuthorized(
        preflight.delivery.actor,
        preflight.delivery.mailboxId,
        );
    } catch {
        const failedAt = new Date().toISOString();
      service.deferPreflight(preflight.delivery.id, leaseToken, {
            at: failedAt,
            retryAt: new Date(Date.parse(failedAt) + 60_000).toISOString(),
            code: "authority_check_unavailable",
        message: "Mailbox authorization could not be verified.",
      });
        return true;
      }
      if (!actorAuthorized) {
        const failedAt = new Date().toISOString();
      service.failPreflight(preflight.delivery.id, leaseToken, {
            at: failedAt,
            code: "authorization_revoked",
        message: "The initiating actor no longer has access to this mailbox.",
      });
        this._recordActivity(
          { kind: "system" },
          "outbound_authorization_revoked",
          "outbound_delivery",
        preflight.delivery.id,
          {
          actorKind: preflight.delivery.actor.kind,
          actorId: preflight.delivery.actor.id,
          },
          failedAt,
        );
        return true;
      }

    const pausedUntil = this.ctx.storage.kv.get<number>("ses:paused-until") ?? 0;
    if (pausedUntil > Date.now()) {
      service.deferPreflight(preflight.delivery.id, leaseToken, {
        at: new Date().toISOString(),
        retryAt: new Date(pausedUntil).toISOString(),
        code: "ses_throttled",
        message: "The email provider asked us to wait.",
      });
      return true;
    }

    let attachments;
    try {
      attachments = await this._loadOutboundAttachments(
        preflight.delivery.emailId,
        snapshot.attachmentIds,
        snapshot.attachmentByteIdentities,
      );
    } catch (error) {
      const failedAt = new Date().toISOString();
      if (error instanceof OutboundAttachmentIntegrityError) {
        service.failPreflight(preflight.delivery.id, leaseToken, {
          at: failedAt,
          code: error.code,
          message:
            error.code === "attachment_integrity_unverifiable"
              ? "This queued message predates exact attachment verification. Re-attach the files and send again."
              : "The immutable outbound snapshot is incomplete or corrupt.",
        });
      } else {
        service.deferPreflight(preflight.delivery.id, leaseToken, {
          at: failedAt,
          retryAt: new Date(Date.parse(failedAt) + 60_000).toISOString(),
          code: "attachment_store_unavailable",
          message: "Attachment storage could not be read.",
        });
      }
      return true;
    }

    const fromDomain = snapshot.from.split("@")[1] ?? "";
    const attemptId = `attempt_${crypto.randomUUID()}`;
    const preparation = await prepareSesSend(this.env, {
        to: snapshot.to,
        cc: snapshot.cc,
        bcc: snapshot.bcc,
        from: snapshot.from,
        subject: snapshot.subject,
        html: snapshot.html,
        text: snapshot.text,
        attachments,
        headers: buildThreadingHeaders(
          snapshot.inReplyTo ?? null,
          snapshot.references ?? [],
          buildThreadToken(snapshot.threadId, fromDomain),
        ),
        tracking: {
          mailboxId: snapshot.mailboxId,
        deliveryId: preflight.delivery.id,
        attemptId,
        },
      });
    if (!preparation.ok) {
      const failedAt = new Date().toISOString();
      if (preparation.stage === "request") {
        service.failPreflight(preflight.delivery.id, leaseToken, {
          at: failedAt,
          code: "ses_request_invalid",
          message:
            "The immutable outbound snapshot cannot form a valid request.",
        });
      } else {
        service.deferPreflight(preflight.delivery.id, leaseToken, {
          at: failedAt,
          retryAt: new Date(Date.parse(failedAt) + 60_000).toISOString(),
          code: "ses_signing_unavailable",
          message: "The provider request could not be prepared.",
        });
      }
      return true;
    }

	// Attachment reads, hashing, and signing can be slow. Revalidate access and
	// capacity at the final pre-provider boundary so revoked actors and expired
	// reservations cannot cross into an external send.
	let stillAuthorized: boolean;
	try {
		stillAuthorized = await this._outboundActorStillAuthorized(
			preflight.delivery.actor,
			preflight.delivery.mailboxId,
		);
	} catch {
		const deferredAt = new Date().toISOString();
		service.deferPreflight(preflight.delivery.id, leaseToken, {
			at: deferredAt,
			retryAt: new Date(Date.parse(deferredAt) + 60_000).toISOString(),
			code: "authority_check_unavailable",
			message: "Mailbox authorization could not be verified.",
		});
		return true;
	}
	if (!stillAuthorized) {
		const failedAt = new Date().toISOString();
		service.failPreflight(preflight.delivery.id, leaseToken, {
			at: failedAt,
			code: "authorization_revoked",
			message: "The initiating actor no longer has access to this mailbox.",
		});
		return true;
	}
    // The point of no return. A copy whose campaign was stopped while it was being prepared stops here: nothing of it
    // has reached the provider. No await stands between this check and the provider begin, so a Stop either lands
    // before it (the copy stops) or after (the copy was already on its way and lands, counted).
    if (this._stoppedCampaignOf(preflight.delivery)) {
      const stoppedAt = new Date().toISOString();
      const { delivery: stopped } = service.stopPreflight(preflight.delivery.id, leaseToken, preflight.delivery.actor, stoppedAt);
      if (stopped.status === "cancelled") await this._retireStoppedCopy(stopped, preflight.delivery.actor, stoppedAt);
      return true;
    }
    // Keep the durable provider begin and single-use fetch adjacent. Once the
    // attempt begins, a missing response is ambiguous and must not auto-retry.
    const claimed = service.beginProviderAttempt(
      preflight.delivery.id,
      leaseToken,
      attemptId,
      new Date().toISOString(),
      5 * 60_000,
    );
    const observed = await dispatchPreparedSesSend(preparation.prepared);

    const classified = classifySesOutcome(observed);
    const finishedAt = new Date().toISOString();
	try {
	if (classified.kind === "sent") {
      const finalized = service.finalizeAccepted(
        claimed.delivery.id,
        claimed.attempt.leaseToken,
        classified.sesMessageId,
        finishedAt,
      );
	      const projection = await this._moveAcceptedOutboundToSent(
	        finalized.delivery.emailId,
	        classified.sesMessageId,
	        finalized.delivery.actor,
	        finishedAt,
	      );
	      if (projection.status !== "projected") {
			this._parkOutboundAcceptanceRecovery(
				finalized.delivery.id,
				projection.status,
				finishedAt,
			);
			return true;
	      }
      await this._consumeAcceptedSourceDraft(
        finalized.delivery.draftId,
        finalized.delivery.draftVersion,
        finalized.delivery.actor,
      );
    } else if (classified.kind === "unknown") {
      service.finalizeUnknown(claimed.delivery.id, claimed.attempt.leaseToken, {
        at: finishedAt,
        code: classified.code,
      });
    } else if (classified.automaticRetry) {
      const backoffMs = Math.min(
        30 * 60_000,
        30_000 * 2 ** Math.max(0, claimed.delivery.attemptCount - 1),
      );
      const throttled = observed.kind === "http_error" && observed.status === 429;
      const rateBackoffMs = Math.min(60_000, 1_000 * 2 ** Math.max(0, claimed.delivery.attemptCount - 1));
      const retryAt = Date.now() + (throttled ? Math.max(rateBackoffMs, observed.retryAfterMs ?? 0) : backoffMs);
      if (throttled) this.ctx.storage.kv.put("ses:paused-until", retryAt);
      service.finalizeRetryableFailure(
        claimed.delivery.id,
        claimed.attempt.leaseToken,
        {
          at: finishedAt,
          retryAt: new Date(retryAt).toISOString(),
          code: classified.code,
          // The provider's pace is never the message's fault: a throttle waits and never uses up its attempts.
          ...(throttled ? { providerThrottled: true } : {}),
          ...(observed.kind === "http_error"
            ? { httpStatus: observed.status }
            : {}),
        },
      );
    } else {
      service.finalizeDefinitiveFailure(
        claimed.delivery.id,
        claimed.attempt.leaseToken,
        {
          at: finishedAt,
          code: classified.code,
          ...(observed.kind === "http_error"
            ? { httpStatus: observed.status }
            : {}),
        },
      );
	}
	} catch (error) {
		const eventReconciled = service.get(claimed.delivery.id);
		if (canReconcileConcurrentProviderTerminal(eventReconciled?.status)) {
			const terminalized = classified.kind === "sent"
			  ? this._recordConcurrentAcceptedProviderOutcome({
				deliveryId: claimed.delivery.id,
				attemptId: claimed.attempt.id,
				leaseToken: claimed.attempt.leaseToken,
				sesMessageId: classified.sesMessageId,
				acceptedAt: finishedAt,
			  })
			  : this._recordConcurrentNonAcceptedProviderOutcome({
				deliveryId: claimed.delivery.id,
				attemptId: claimed.attempt.id,
				leaseToken: claimed.attempt.leaseToken,
				at: finishedAt,
				outcome:
				  classified.kind === "unknown"
					? { kind: "unknown", code: classified.code }
					: {
						kind: "rejected",
						code: classified.code,
						automaticRetry: classified.automaticRetry,
						...(observed.kind === "http_error"
						  ? { httpStatus: observed.status }
						  : {}),
					  },
			  });
			if (!terminalized) {
			  throw error;
			}
			return true;
		}
		throw error;
	}
    return true;
  }
}
