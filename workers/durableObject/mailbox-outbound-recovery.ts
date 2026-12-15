import { settleQueued } from "./commands.ts";
import { eq, and, asc, desc, gt, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders } from "../../shared/folders";
import { storedAttachmentKey } from "../lib/attachments";
import { prepareRecoveredDraftAttachments, recoveredDraftId, sourceDraftMatchesSnapshot } from "../lib/cancelled-outbound-recovery";
import { cancellationRecoveryPending, planCancelledOutboundRecovery } from "../lib/outbound-dispatch-policy";
import { type OutboundDeliveryActor } from "../lib/outbound-delivery-contract";
import { aggregateAcceptedAttemptProviderTruth, type StoredOutboundDelivery } from "../lib/outbound-delivery-service";
import { deserializeOutboundSnapshot, isCanonicalUtcTimestamp } from "./outbound-storage";
import { insertSqliteRowsBounded } from "./mailbox-support.ts";
import { MailboxOutbound } from "./mailbox-outbound.ts";

export abstract class MailboxOutboundRecovery extends MailboxOutbound {
  protected async _recoverCancelledOutboundSnapshot(
    delivery: {
	  emailId: string;
	  draftId?: string;
	  kind?: StoredOutboundDelivery["kind"];
	  cancellationRecoveryAttemptCount?: number;
	},
    actor: OutboundDeliveryActor,
    at: string,
  ) {
    const snapshot = this.db
      .select()
      .from(schema.emails)
      .where(eq(schema.emails.id, delivery.emailId))
      .get();
    if (!snapshot) {
      throw new Error(
        `Missing cancelled outbound snapshot ${delivery.emailId}`,
      );
    }
    const immutableSnapshot = deserializeOutboundSnapshot(snapshot.raw_headers);
    if (!immutableSnapshot) {
      throw new Error(
        `Invalid cancelled outbound snapshot ${delivery.emailId}`,
      );
    }
    const sourceDraft = delivery.draftId
      ? this.db
          .select()
          .from(schema.emails)
          .where(eq(schema.emails.id, delivery.draftId))
          .get()
      : null;
    const sourceDraftWithAttachments = sourceDraft
      ? {
          ...sourceDraft,
          attachments: this.db
            .select({ id: schema.attachments.id })
            .from(schema.attachments)
            .where(eq(schema.attachments.email_id, sourceDraft.id))
            .all(),
        }
      : null;
    // A campaign's copy has its campaign as its source: a stopped copy leaves no draft behind.
    const sourceDraftEquivalent = delivery.kind === "bulk" || sourceDraftMatchesSnapshot(
      sourceDraftWithAttachments,
      immutableSnapshot,
    );
    const plan = planCancelledOutboundRecovery({ sourceDraftEquivalent });
    if (!cancellationRecoveryPending("cancelled", snapshot.folder_id)) {
      if (!plan.createRecoveredDraft) return undefined;
      const recoveredId = recoveredDraftId(delivery.emailId);
      const recovered = this.db
        .select({ id: schema.emails.id })
        .from(schema.emails)
        .where(
          and(
            eq(schema.emails.id, recoveredId),
            eq(schema.emails.folder_id, Folders.DRAFT),
          ),
        )
        .get();
      return recovered ? recoveredId : undefined;
    }

    const recoveredDraftIdValue = plan.createRecoveredDraft
      ? recoveredDraftId(delivery.emailId)
      : undefined;
    const recoveredExists = recoveredDraftIdValue
      ? Boolean(
          this.db
            .select({ id: schema.emails.id })
            .from(schema.emails)
            .where(
              and(
                eq(schema.emails.id, recoveredDraftIdValue),
                eq(schema.emails.folder_id, Folders.DRAFT),
              ),
            )
            .get(),
        )
      : false;
    const snapshotAttachments = this.db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, delivery.emailId))
      .all();
    const recoveredAttachments =
      recoveredDraftIdValue && !recoveredExists
        ? (
            await prepareRecoveredDraftAttachments(
              this.env.BUCKET,
              delivery.emailId,
              snapshotAttachments,
			  {
				recordDestinationIntent: (draftId, keys) =>
				  this.recordOutboundPromotionIntent(draftId, keys).then(() => undefined),
				recoveryGeneration:
				  delivery.cancellationRecoveryAttemptCount ?? 0,
			  },
            )
          ).attachments
        : [];
    const recoveryCommitted = this.ctx.storage.transactionSync(() => {
      const currentSnapshot = this.db
        .select({ folderId: schema.emails.folder_id })
        .from(schema.emails)
        .where(eq(schema.emails.id, delivery.emailId))
        .get();
      if (
        !cancellationRecoveryPending("cancelled", currentSnapshot?.folderId)
      ) {
        return false;
      }
      if (recoveredDraftIdValue && !recoveredExists) {
		if (
		  !this._adoptR2OwnershipSync(
			recoveredAttachments.map((attachment) => ({
			  r2Key: storedAttachmentKey(attachment),
			  projectionAttemptId: null,
			})),
		  )
		) {
		  throw new Error("Recovered draft attachment ownership was already retired");
		}
        this.db
          .insert(schema.emails)
          .values({
            ...snapshot,
            id: recoveredDraftIdValue,
            folder_id: Folders.DRAFT,
            date: at,
            message_id: null,
            raw_headers: null,
            draft_version: 1,
          })
          .run();
        if (recoveredAttachments.length > 0) {
          insertSqliteRowsBounded(recoveredAttachments, 10, (chunk) => {
            this.db.insert(schema.attachments).values(chunk).run();
          });
        }
        this._recordActivity(
          actor,
          "outbound_cancelled_recovered_as_draft",
          "email",
          recoveredDraftIdValue,
          { sourceSnapshotId: delivery.emailId },
          at,
        );
      }
      this.db
        .update(schema.emails)
        .set({ folder_id: plan.folderId })
        .where(eq(schema.emails.id, delivery.emailId))
        .run();
      settleQueued(this.ctx.storage.sql);
      if (plan.deleteSnapshotAttachments) {
		for (const attachment of snapshotAttachments) {
			this._enqueueR2DeletionSync({
				r2Key: storedAttachmentKey(attachment),
				emailId: delivery.emailId,
				projectionAttemptId: null,
				createdAt: at,
			});
		}
        this.db
          .delete(schema.attachments)
          .where(eq(schema.attachments.email_id, delivery.emailId))
          .run();
      }
      this._recordActivity(
        actor,
        "outbound_cancelled_snapshot_retired",
        "email",
        delivery.emailId,
        {},
        at,
      );
      return true;
    });
    if (!recoveryCommitted) return recoveredDraftIdValue;

    return recoveredDraftIdValue;
  }

  async retryOutboundDelivery(
    deliveryId: string,
    actor: OutboundDeliveryActor,
    acknowledgeDuplicateRisk = false,
  ) {
    const at = new Date().toISOString();
    const existing = this._outboxService().get(deliveryId);
    if (!existing)
      throw new Error(`Outbound delivery ${deliveryId} was not found`);
	const authorizeRetry = (delivery: StoredOutboundDelivery) => {
		this._recordActivity(
			actor,
			"outbound_retry_requested",
			"outbound_delivery",
			deliveryId,
			{ acknowledgedDuplicateRisk: acknowledgeDuplicateRisk },
			at,
		);
	};
    const result =
      existing.status === "unknown"
        ? this._outboxService().retryUnknown(
            deliveryId,
            actor,
            acknowledgeDuplicateRisk as true,
            at,
			authorizeRetry,
          )
        : this._outboxService().retryFailed(
			deliveryId,
			actor,
			at,
			authorizeRetry,
		  );
	try {
		await this._ensureOutboundAlarm();
		return { ...result, alarmRecoveryPending: false as const };
	} catch (error) {
		console.error(
			"[outbound] retry committed but immediate alarm recovery is pending",
			error,
		);
		return { ...result, alarmRecoveryPending: true as const };
	}
  }

	protected _acceptedOutboundProviderEvidence(deliveryId: string) {
		const attempts = this.db
			.select()
			.from(schema.outboundDeliveryAttempts)
			.where(
				and(
					eq(schema.outboundDeliveryAttempts.delivery_id, deliveryId),
					eq(schema.outboundDeliveryAttempts.status, "accepted"),
				),
			)
			.orderBy(desc(schema.outboundDeliveryAttempts.attempt_number))
			.all();
		if (attempts.length === 0) {
			return {
				status: "missing" as const,
				acceptedAttemptCount: 0,
				distinctProviderIdentityCount: 0,
			};
		}
		const attemptIds = attempts.map((attempt) => attempt.id);
		const events = this.db
			.select()
			.from(schema.outboundProviderEvents)
			.where(inArray(schema.outboundProviderEvents.attempt_id, attemptIds))
			.all();
		const valid = attempts.every((attempt) => {
			const providerEvent = attempt.provider_event_id
				? events.find((event) => event.id === attempt.provider_event_id)
				: null;
			const providerEvidenceValid = attempt.provider_state === "none"
				? attempt.provider_event_at === null && attempt.provider_event_id === null
				: Boolean(
						providerEvent &&
						isCanonicalUtcTimestamp(attempt.provider_event_at) &&
						providerEvent.attempt_id === attempt.id &&
						providerEvent.ses_message_id === attempt.ses_message_id &&
						providerEvent.occurred_at === attempt.provider_event_at &&
						(attempt.provider_state === "complained"
							? providerEvent.event_class === "complaint"
							: attempt.provider_state === "delivered"
								? providerEvent.event_class === "delivery" ||
									providerEvent.event_class === "bounce"
								: providerEvent.event_class === "bounce"),
					);
			return (
				Boolean(attempt.id) &&
				attempt.delivery_id === deliveryId &&
				attempt.status === "accepted" &&
				Number.isInteger(attempt.attempt_number) &&
				attempt.attempt_number >= 1 &&
				Boolean(attempt.lease_token) &&
				Boolean(attempt.ses_message_id?.trim()) &&
				isCanonicalUtcTimestamp(attempt.started_at) &&
				isCanonicalUtcTimestamp(attempt.finished_at) &&
				(attempt.http_status === null ||
					(Number.isInteger(attempt.http_status) &&
						attempt.http_status >= 100 &&
						attempt.http_status <= 599)) &&
				[
					"none",
					"delivered",
					"bounced",
					"complained",
					"bounce_scope_unknown",
				].includes(attempt.provider_state) &&
				providerEvidenceValid
			);
		});
		const distinctProviderIdentityCount = new Set(
			attempts.map((attempt) => attempt.ses_message_id),
		).size;
		if (!valid) {
			return {
				status: "invalid" as const,
				acceptedAttemptCount: attempts.length,
				distinctProviderIdentityCount,
			};
		}
		const truth = aggregateAcceptedAttemptProviderTruth(
			attempts.map((attempt) => attempt.provider_state),
		);
		const authoritativeAttempt =
			attempts.find((attempt) =>
				truth === "sent"
					? ["none", "delivered", "complained"].includes(
							attempt.provider_state,
						)
					: truth === "unknown"
						? attempt.provider_state === "bounce_scope_unknown"
						: attempt.provider_state === "bounced",
			) ?? attempts[0]!;
		return {
			status: "valid" as const,
			attempts,
			events,
			truth,
			authoritativeAttempt,
			acceptedAttemptCount: attempts.length,
			distinctProviderIdentityCount,
		};
	}

  async recoverParkedOutboundAcceptance(
	deliveryId: string,
	input: {
	  operationKey: string;
	  expectedGeneration: number;
	  action: "reconcile_from_ledger" | "retry_projection";
	},
	actor: OutboundDeliveryActor,
  ) {
	const at = new Date().toISOString();
	const auditId = `outbound_acceptance_recovery_operator:${deliveryId}:${input.operationKey}`;
	const result = this.ctx.storage.transactionSync(() => {
	  const row = this.db
		.select()
		.from(schema.outboundAcceptanceRecovery)
		.where(eq(schema.outboundAcceptanceRecovery.delivery_id, deliveryId))
		.get();
	  if (!row) return { status: "not_found" as const };
	  const replay = this.db
		.select({ id: schema.activityEvents.id })
		.from(schema.activityEvents)
		.where(eq(schema.activityEvents.id, auditId))
		.get();
	  if (replay) return { status: "replayed" as const, generation: row.generation };
	  if (row.state !== "parked") {
		return { status: "not_parked" as const, state: row.state };
	  }
	  if (row.generation !== input.expectedGeneration) {
		return { status: "generation_conflict" as const, generation: row.generation };
	  }

	  const deliveryEvidence = this.db
		.select()
		.from(schema.outboundDeliveries)
		.where(eq(schema.outboundDeliveries.id, deliveryId))
		.get();
	  if (!deliveryEvidence) return { status: "evidence_conflict" as const };
	  const acceptedEvidence = this._acceptedOutboundProviderEvidence(deliveryId);
	  if (acceptedEvidence.status !== "valid") {
		return { status: "evidence_conflict" as const };
	  }
	  const attemptId = acceptedEvidence.authoritativeAttempt.id;
	  const sesMessageId = acceptedEvidence.authoritativeAttempt.ses_message_id;
	  const acceptedAt = acceptedEvidence.authoritativeAttempt.finished_at;
	  const generation = row.generation + 1;
	  this.db
		.update(schema.outboundAcceptanceRecovery)
		.set({
		  email_id: deliveryEvidence.email_id,
		  attempt_id: attemptId,
		  ses_message_id: sesMessageId,
		  accepted_at: acceptedAt,
		  source_draft_id: deliveryEvidence.source_draft_id,
		  source_draft_version: deliveryEvidence.source_draft_version,
		  actor_kind: ["user", "mcp", "agent", "rule", "system"].includes(
			deliveryEvidence.actor_kind,
		  )
			? deliveryEvidence.actor_kind
			: "system",
		  actor_id: ["user", "mcp", "agent", "rule", "system"].includes(
			deliveryEvidence.actor_kind,
		  )
			? deliveryEvidence.actor_id
			: null,
		  state: "pending",
		  generation,
		  attempt_count: 0,
		  next_attempt_at: at,
		  last_error_code: null,
		  updated_at: at,
		  completed_at: null,
		})
		.where(eq(schema.outboundAcceptanceRecovery.delivery_id, deliveryId))
		.run();
	  this._recordActivityOnce(
		auditId,
		actor,
		"outbound_acceptance_recovery_requested",
		"outbound_delivery",
		deliveryId,
		{
		  action: input.action,
		  generation,
		  acceptedAttemptCount: acceptedEvidence.acceptedAttemptCount,
		  distinctProviderIdentityCount:
			acceptedEvidence.distinctProviderIdentityCount,
		  duplicateAcceptanceRisk:
			acceptedEvidence.distinctProviderIdentityCount > 1,
		},
		at,
	  );
	  return { status: "committed" as const, generation };
	});
	if (result.status !== "committed" && result.status !== "replayed") return result;
	try {
	  await this._scheduleAlarmAt(Date.now() + 100);
	  return { ...result, recoveryPending: false as const };
	} catch (error) {
	  console.error("Outbound acceptance repair committed while alarm recovery is pending", {
		deliveryId,
		errorName: error instanceof Error ? error.name : "UnknownError",
	  });
	  return { ...result, recoveryPending: true as const };
	}
  }

	listParkedOutboundAcceptanceRecoveries(
		afterDeliveryId: string | undefined,
		limit: number,
	) {
		const pageSize = Math.max(1, Math.min(100, Math.trunc(limit)));
		const rows = this.db
			.select()
			.from(schema.outboundAcceptanceRecovery)
			.where(
				afterDeliveryId
					? and(
							eq(schema.outboundAcceptanceRecovery.state, "parked"),
							gt(
								schema.outboundAcceptanceRecovery.delivery_id,
								afterDeliveryId,
							),
						)
					: eq(schema.outboundAcceptanceRecovery.state, "parked"),
			)
			.orderBy(asc(schema.outboundAcceptanceRecovery.delivery_id))
			.limit(pageSize + 1)
			.all();
		const page = rows.slice(0, pageSize);
		const recoveries = page.map((row) => {
			const evidence = this._acceptedOutboundProviderEvidence(row.delivery_id);
			return {
				deliveryId: row.delivery_id,
				emailId: row.email_id,
				generation: row.generation,
				attemptCount: row.attempt_count,
				lastErrorCode: row.last_error_code,
				updatedAt: row.updated_at,
				evidence: {
					acceptedAttemptCount: evidence.acceptedAttemptCount,
					distinctProviderIdentityCount:
						evidence.distinctProviderIdentityCount,
					status:
						evidence.status === "missing"
							? ("missing" as const)
							: evidence.status === "invalid"
								? ("invalid" as const)
								: evidence.distinctProviderIdentityCount === 1
								? ("unique" as const)
								: ("duplicate_acceptance" as const),
				},
			};
		});
		return {
			recoveries,
			nextCursor:
				rows.length > pageSize ? page[page.length - 1]?.delivery_id ?? null : null,
		};
	}
}
