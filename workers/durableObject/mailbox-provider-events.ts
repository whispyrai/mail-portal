import { eq, and, desc, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { type BounceDetail } from "../../shared/delivery-failure";
import { aggregateAcceptedAttemptProviderTruth } from "../lib/outbound-delivery-service";
import { deserializeOutboundSnapshot } from "./outbound-storage";
import { privacySafeRecipientHash } from "./mailbox-support.ts";
import { MailboxOutboundRecovery } from "./mailbox-outbound-recovery.ts";

export abstract class MailboxProviderEvents extends MailboxOutboundRecovery {
  async recordSesProviderEvent(input: {
	eventId: string;
	deliveryId: string;
	attemptId: string;
    sesMessageId: string;
	eventType: "delivery" | "bounce" | "complaint";
	recipientHashes: string[];
	/** For a bounce, what the other side said; kept as the delivery's failure detail. */
	bounceDetail?: BounceDetail;
	occurredAt: string;
	receivedAt: string;
  }) {
	const correlation = this.db
	  .select({ rawHeaders: schema.emails.raw_headers })
	  .from(schema.outboundDeliveries)
	  .innerJoin(
		schema.emails,
		eq(schema.emails.id, schema.outboundDeliveries.email_id),
	  )
	  .where(eq(schema.outboundDeliveries.id, input.deliveryId))
	  .get();
	const snapshot = deserializeOutboundSnapshot(correlation?.rawHeaders ?? null);
	const intendedRecipientHashes = new Set(
	  snapshot
		? await Promise.all(
			[...snapshot.to, ...snapshot.cc, ...snapshot.bcc].map(
			  privacySafeRecipientHash,
			),
		  )
		: [],
	);
	const normalizedRecipientHashes = [...new Set(input.recipientHashes)].sort();
	if (
		normalizedRecipientHashes.length !== input.recipientHashes.length ||
		normalizedRecipientHashes.some((hash) => !/^[0-9a-f]{64}$/.test(hash))
	) {
		return { status: "invalid_correlation" as const };
	}
	const recorded = this.ctx.storage.transactionSync(() => {
		const deliveryRow = this.db
			.select()
			.from(schema.outboundDeliveries)
			.where(eq(schema.outboundDeliveries.id, input.deliveryId))
			.get();
		const attemptRow = this.db
			.select()
			.from(schema.outboundDeliveryAttempts)
			.where(
				and(
					eq(schema.outboundDeliveryAttempts.id, input.attemptId),
					eq(schema.outboundDeliveryAttempts.delivery_id, input.deliveryId),
				),
			)
			.get();
		if (!deliveryRow || !attemptRow) return { status: "not_found" as const };
		if (
			attemptRow.ses_message_id !== null &&
			attemptRow.ses_message_id !== input.sesMessageId
		) {
			return { status: "invalid_correlation" as const };
		}
		const priorEvent = this.db
			.select()
			.from(schema.outboundProviderEvents)
			.where(eq(schema.outboundProviderEvents.id, input.eventId))
			.get();
		if (priorEvent) {
			return priorEvent.attempt_id === input.attemptId &&
				priorEvent.ses_message_id === input.sesMessageId &&
				priorEvent.event_class === input.eventType &&
				priorEvent.recipient_hashes_json === JSON.stringify(normalizedRecipientHashes)
				? { status: "already_recorded" as const }
				: { status: "invalid_correlation" as const };
		}

		this.db.insert(schema.outboundProviderEvents).values({
			id: input.eventId,
			attempt_id: input.attemptId,
			ses_message_id: input.sesMessageId,
			event_class: input.eventType,
			recipient_hashes_json: JSON.stringify(normalizedRecipientHashes),
			occurred_at: input.occurredAt,
			received_at: input.receivedAt,
		}).run();
		const attemptEvents = this.db
			.select()
			.from(schema.outboundProviderEvents)
			.where(eq(schema.outboundProviderEvents.attempt_id, input.attemptId))
			.orderBy(desc(schema.outboundProviderEvents.occurred_at))
			.all();
		const hashesFor = (event: (typeof attemptEvents)[number]) => {
			try {
				const parsed: unknown = JSON.parse(event.recipient_hashes_json);
				return Array.isArray(parsed)
					? parsed.filter(
							(hash): hash is string =>
								typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash),
						)
					: [];
			} catch {
				return [];
			}
		};
		const attemptOutcome = (
			events: typeof attemptEvents,
		): "successful" | "bounced" | "unknown" => {
			if (
				events.length === 0 ||
				events.some(
					(event) =>
						event.event_class === "delivery" ||
						event.event_class === "complaint",
				)
			) {
				return "successful";
			}
			const bounced = new Set(
				events
					.filter((event) => event.event_class === "bounce")
					.flatMap(hashesFor),
			);
			if (bounced.size === 0 || intendedRecipientHashes.size === 0) {
				return "unknown";
			}
			return [...intendedRecipientHashes].every((hash) => bounced.has(hash))
				? "bounced"
				: "successful";
		};
		const currentAttemptOutcome = attemptOutcome(attemptEvents);
		const authoritativeEvent =
			attemptEvents.find((event) => event.event_class === "complaint") ??
			attemptEvents.find((event) => event.event_class === "delivery") ??
			attemptEvents.find((event) => event.event_class === "bounce")!;
		const providerState =
			attemptEvents.some((event) => event.event_class === "complaint")
				? "complained"
				: currentAttemptOutcome === "successful"
					? "delivered"
					: currentAttemptOutcome === "bounced"
						? "bounced"
						: "bounce_scope_unknown";
		this.db
			.update(schema.outboundDeliveryAttempts)
			.set({
				status: "accepted",
				finished_at: attemptRow.finished_at ?? input.occurredAt,
				ses_message_id: input.sesMessageId,
				provider_state: providerState,
				provider_event_at: authoritativeEvent.occurred_at,
				provider_event_id: authoritativeEvent.id,
			})
			.where(eq(schema.outboundDeliveryAttempts.id, input.attemptId))
			.run();

		const attempts = this.db
			.select()
			.from(schema.outboundDeliveryAttempts)
			.where(eq(schema.outboundDeliveryAttempts.delivery_id, input.deliveryId))
			.orderBy(desc(schema.outboundDeliveryAttempts.attempt_number))
			.all();
		const accepted = attempts.filter((attempt) => attempt.status === "accepted");
		const acceptedIds = accepted.map((attempt) => attempt.id);
		const acceptedEvents = acceptedIds.length > 0
			? this.db
					.select()
					.from(schema.outboundProviderEvents)
					.where(inArray(schema.outboundProviderEvents.attempt_id, acceptedIds))
					.all()
			: [];
		const eventsForAttempt = (attemptId: string) =>
			acceptedEvents.filter((event) => event.attempt_id === attemptId);
		const outcomes = accepted.map((attempt) => ({
			attempt,
			outcome: attemptOutcome(eventsForAttempt(attempt.id)),
		}));
		const successful = outcomes.filter(({ outcome }) => outcome === "successful");
		const ambiguous = outcomes.filter(({ outcome }) => outcome === "unknown");
		const aggregateStatus = aggregateAcceptedAttemptProviderTruth(
			outcomes.map(({ outcome }) =>
				outcome === "successful"
					? "delivered"
					: outcome === "unknown"
						? "bounce_scope_unknown"
						: "bounced",
			),
		);
		const authoritativeAttempt =
			successful[0]?.attempt ??
			ambiguous[0]?.attempt ??
			accepted[0] ??
			attemptRow;
		const hasComplaint = acceptedEvents.some(
			(event) => event.event_class === "complaint",
		);
		const hasBounce = acceptedEvents.some(
			(event) => event.event_class === "bounce",
		);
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
				ses_message_id:
					authoritativeAttempt.ses_message_id ?? input.sesMessageId,
				sent_at: authoritativeAttempt.finished_at ?? input.occurredAt,
				failed_at: null,
				unknown_at: aggregateStatus === "unknown" ? input.receivedAt : null,
				accepted_attempt_count: accepted.length,
				duplicate_acceptance_at:
					accepted.length > 1
						? deliveryRow.duplicate_acceptance_at ?? input.occurredAt
						: deliveryRow.duplicate_acceptance_at,
				last_error_code: hasComplaint
					? "ses_complaint"
					: aggregateStatus === "unknown"
						? "ses_bounce_scope_unknown"
					: aggregateStatus === "bounced"
						? "ses_bounce"
						: hasBounce
							? "ses_partial_bounce"
							: null,
				last_error_message:
					aggregateStatus === "bounced"
						? input.bounceDetail ?? deliveryRow.last_error_message
						: null,
				updated_at: input.receivedAt,
			})
			.where(eq(schema.outboundDeliveries.id, input.deliveryId))
			.run();
		this.db
			.insert(schema.outboundAcceptanceRecovery)
			.values({
				delivery_id: input.deliveryId,
				email_id: deliveryRow.email_id,
				attempt_id: authoritativeAttempt.id,
				ses_message_id:
					authoritativeAttempt.ses_message_id ?? input.sesMessageId,
				accepted_at: authoritativeAttempt.finished_at ?? input.occurredAt,
				source_draft_id: deliveryRow.source_draft_id,
				source_draft_version: deliveryRow.source_draft_version,
				actor_kind: deliveryRow.actor_kind,
				actor_id: deliveryRow.actor_id,
				state: "pending",
				generation: 0,
				attempt_count: 0,
				next_attempt_at: input.receivedAt,
				created_at: input.receivedAt,
				updated_at: input.receivedAt,
			})
			.onConflictDoUpdate({
				target: schema.outboundAcceptanceRecovery.delivery_id,
				set: {
					attempt_id: authoritativeAttempt.id,
					ses_message_id:
						authoritativeAttempt.ses_message_id ?? input.sesMessageId,
					accepted_at:
						authoritativeAttempt.finished_at ?? input.occurredAt,
					state: "pending",
					generation: sql`${schema.outboundAcceptanceRecovery.generation} + 1`,
					attempt_count: 0,
					next_attempt_at: input.receivedAt,
					message_projected_at: null,
					last_error_code: null,
					updated_at: input.receivedAt,
					completed_at: null,
				},
			})
			.run();
		this._recordActivity(
			{ kind: "system" },
			`outbound_${input.eventType}_recorded`,
			"outbound_delivery_attempt",
			input.attemptId,
			{ deliveryId: input.deliveryId, sesMessageId: input.sesMessageId },
			input.receivedAt,
		);
		return { status: "recorded" as const };
	});
	if (recorded.status !== "recorded" && recorded.status !== "already_recorded") {
		return recorded;
	}
	const delivery = this._outboxService().get(input.deliveryId);
	if (!delivery) return { status: "not_found" as const };
	try {
		await this._scheduleAlarmAt(Date.now() + 100);
	} catch (error) {
		console.error("SES event committed while projection recovery is pending", error);
		return { ...recorded, delivery, recoveryPending: true as const };
	}
		const projection = await this._moveAcceptedOutboundToSent(
			delivery.emailId,
			delivery.sesMessageId ?? input.sesMessageId,
			delivery.actor,
			delivery.sentAt ?? input.occurredAt,
		);
		if (projection.status !== "projected") {
			this._parkOutboundAcceptanceRecovery(
				delivery.id,
				projection.status,
				input.receivedAt,
			);
			return { ...recorded, delivery, recoveryPending: true as const };
		}
    await this._consumeAcceptedSourceDraft(
	  delivery.draftId,
	  delivery.draftVersion,
	  delivery.actor,
    );
	this._outboxService().completeAcceptedReconciliation(delivery.id);
	return { ...recorded, delivery };
  }

  protected _recordConcurrentAcceptedProviderOutcome(input: {
	deliveryId: string;
	attemptId: string;
	leaseToken: string;
	sesMessageId: string;
	acceptedAt: string;
  }): boolean {
	return this.ctx.storage.transactionSync(() => {
	  const delivery = this.db
		.select()
		.from(schema.outboundDeliveries)
		.where(eq(schema.outboundDeliveries.id, input.deliveryId))
		.get();
	  const attempt = this.db
		.select()
		.from(schema.outboundDeliveryAttempts)
		.where(
		  and(
			eq(schema.outboundDeliveryAttempts.id, input.attemptId),
			eq(schema.outboundDeliveryAttempts.delivery_id, input.deliveryId),
		  ),
		)
		.get();
	  if (!delivery || !attempt) return false;
	  if (attempt.status === "accepted") {
		return attempt.ses_message_id === input.sesMessageId;
	  }
	  if (attempt.status !== "sending" || attempt.lease_token !== input.leaseToken) {
		return false;
	  }
	  this.db
		.update(schema.outboundDeliveryAttempts)
		.set({
		  status: "accepted",
		  finished_at: input.acceptedAt,
		  ses_message_id: input.sesMessageId,
		})
		.where(eq(schema.outboundDeliveryAttempts.id, input.attemptId))
		.run();
	  const accepted = this.db
		.select()
		.from(schema.outboundDeliveryAttempts)
		.where(
		  and(
			eq(schema.outboundDeliveryAttempts.delivery_id, input.deliveryId),
			eq(schema.outboundDeliveryAttempts.status, "accepted"),
		  ),
		)
		.all();
	  const hasPartialFailure = accepted.some(
		(candidate) =>
		  candidate.provider_state === "bounced" ||
		  candidate.provider_state === "complained" ||
		  candidate.provider_state === "bounce_scope_unknown",
	  );
	  const aggregateStatus = aggregateAcceptedAttemptProviderTruth(
		accepted.map((candidate) => candidate.provider_state),
	  );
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
		  ses_message_id: input.sesMessageId,
		  sent_at: input.acceptedAt,
		  failed_at: null,
		  unknown_at: aggregateStatus === "unknown" ? input.acceptedAt : null,
		  accepted_attempt_count: accepted.length,
		  duplicate_acceptance_at:
			accepted.length > 1
			  ? delivery.duplicate_acceptance_at ?? input.acceptedAt
			  : delivery.duplicate_acceptance_at,
		  last_error_code: hasPartialFailure
			? "ses_duplicate_attempt_partial_failure"
			: null,
		  last_error_message: null,
		  updated_at: input.acceptedAt,
		})
		.where(eq(schema.outboundDeliveries.id, input.deliveryId))
		.run();
	  this.db
		.insert(schema.outboundAcceptanceRecovery)
		.values({
		  delivery_id: input.deliveryId,
		  email_id: delivery.email_id,
		  attempt_id: input.attemptId,
		  ses_message_id: input.sesMessageId,
		  accepted_at: input.acceptedAt,
		  source_draft_id: delivery.source_draft_id,
		  source_draft_version: delivery.source_draft_version,
		  actor_kind: delivery.actor_kind,
		  actor_id: delivery.actor_id,
		  state: "pending",
		  generation: 0,
		  attempt_count: 0,
		  next_attempt_at: input.acceptedAt,
		  created_at: input.acceptedAt,
		  updated_at: input.acceptedAt,
		})
		.onConflictDoUpdate({
		  target: schema.outboundAcceptanceRecovery.delivery_id,
		  set: {
			attempt_id: input.attemptId,
			ses_message_id: input.sesMessageId,
			accepted_at: input.acceptedAt,
			state: "pending",
			generation: sql`${schema.outboundAcceptanceRecovery.generation} + 1`,
			attempt_count: 0,
			next_attempt_at: input.acceptedAt,
			message_projected_at: null,
			last_error_code: null,
			updated_at: input.acceptedAt,
			completed_at: null,
		  },
		})
		.run();
	  this._recordActivityOnce(
		`outbound_duplicate_acceptance:${input.attemptId}`,
		{ kind: "system" },
		"outbound_duplicate_acceptance_recorded",
		"outbound_delivery_attempt",
		input.attemptId,
		{ deliveryId: input.deliveryId },
		input.acceptedAt,
	  );
	  return true;
	});
  }

  protected _recordConcurrentNonAcceptedProviderOutcome(input: {
	deliveryId: string;
	attemptId: string;
	leaseToken: string;
	at: string;
	outcome:
	  | { kind: "unknown"; code: string }
	  | {
		  kind: "rejected";
		  code: string;
		  automaticRetry: boolean;
		  httpStatus?: number;
		};
  }): boolean {
	return this.ctx.storage.transactionSync(() => {
	  const delivery = this.db
		.select()
		.from(schema.outboundDeliveries)
		.where(eq(schema.outboundDeliveries.id, input.deliveryId))
		.get();
	  const attempt = this.db
		.select()
		.from(schema.outboundDeliveryAttempts)
		.where(
		  and(
			eq(schema.outboundDeliveryAttempts.id, input.attemptId),
			eq(schema.outboundDeliveryAttempts.delivery_id, input.deliveryId),
		  ),
		)
		.get();
	  if (!delivery || !attempt) return false;
	  if (attempt.status !== "sending" || attempt.lease_token !== input.leaseToken) {
		return attempt.status !== "sending";
	  }
	  const attemptStatus =
		input.outcome.kind === "unknown"
		  ? "unknown"
		  : input.outcome.automaticRetry
			? "rejected_retryable"
			: "rejected_permanent";
	  this.db
		.update(schema.outboundDeliveryAttempts)
		.set({
		  status: attemptStatus,
		  finished_at: input.at,
		  error_code: input.outcome.code,
		  http_status:
			input.outcome.kind === "rejected"
			  ? input.outcome.httpStatus ?? null
			  : null,
		})
		.where(eq(schema.outboundDeliveryAttempts.id, input.attemptId))
		.run();
	  const accepted = this.db
		.select()
		.from(schema.outboundDeliveryAttempts)
		.where(
		  and(
			eq(schema.outboundDeliveryAttempts.delivery_id, input.deliveryId),
			eq(schema.outboundDeliveryAttempts.status, "accepted"),
		  ),
		)
		.all();
	  const acceptedTruth = accepted.length > 0
		? aggregateAcceptedAttemptProviderTruth(
			accepted.map((candidate) => candidate.provider_state),
		  )
		: null;
	  const nextStatus =
		acceptedTruth === "sent"
		  ? "sent"
		  : acceptedTruth === "unknown" || input.outcome.kind === "unknown"
			? "unknown"
			: acceptedTruth === "bounced"
			  ? "bounced"
			  : delivery.status;
	  this.db
		.update(schema.outboundDeliveries)
			.set({
			  status: nextStatus,
			  retry_origin_status: ["queued", "retrying", "sending"].includes(nextStatus)
				? delivery.retry_origin_status
				: null,
		  dispatch_phase: null,
		  active_attempt_id: null,
		  lease_token: null,
		  lease_expires_at: null,
		  next_attempt_at: null,
		  failed_at: null,
		  unknown_at: nextStatus === "unknown" ? input.at : null,
		  last_error_code:
			input.outcome.kind === "unknown" && acceptedTruth === "sent"
			  ? "ses_duplicate_attempt_outcome_unknown"
			  : acceptedTruth === "unknown"
				? "ses_bounce_scope_unknown"
			  : input.outcome.code,
		  last_error_message: null,
		  updated_at: input.at,
		})
		.where(eq(schema.outboundDeliveries.id, input.deliveryId))
		.run();
	  this._recordActivityOnce(
		`outbound_concurrent_attempt_terminal:${input.attemptId}`,
		{ kind: "system" },
		"outbound_concurrent_attempt_terminal_recorded",
		"outbound_delivery_attempt",
		input.attemptId,
		{ outcome: attemptStatus },
		input.at,
	  );
	  return true;
	});
  }
}
