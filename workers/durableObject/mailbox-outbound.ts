import { apply } from "./commands.ts";
import { eq, and, or, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { attachmentKey } from "../lib/attachments";
import { explainDeliveryFailure } from "../lib/delivery-failure";
import { type DeliveryFailure } from "../../shared/delivery-failure";
import { parseRecipientText } from "../../shared/recipient-addresses";
import { recoveredDraftId } from "../lib/cancelled-outbound-recovery";
import { type EnqueueOutboundCommand, type OutboundDeliveryActor } from "../lib/outbound-delivery-contract";
import { assertOutboundCommandFingerprint, classifyOutboundReplay, TruthfulOutboxService, type EnqueuedDelivery } from "../lib/outbound-delivery-service";
import { DurableObjectOutboundDeliveryStorage, type PendingOutboundAttachment } from "./outbound-storage";
import { InlineImageMappingError, validateResolvedInlineImages } from "../lib/inline-image-authority.ts";
import { MailboxCreate } from "./mailbox-create.ts";

export abstract class MailboxOutbound extends MailboxCreate {
  // ── Truthful outbound delivery ─────────────────────────────────

  protected _outboxService(
    pendingAttachments: readonly PendingOutboundAttachment[] = [],
    fixedEmailId?: string,
  ) {
    const storage = new DurableObjectOutboundDeliveryStorage(
      this.db,
      this.ctx.storage,
      {
        resolvePendingAttachments: () => pendingAttachments,
      },
    );
    return new TruthfulOutboxService(storage, {
      createId: (prefix) =>
        prefix === "email" && fixedEmailId
          ? fixedEmailId
          : `${prefix}_${crypto.randomUUID()}`,
    });
  }

	async recordOutboundPromotionIntent(emailId: string, keys: string[]) {
		const createdAt = new Date().toISOString();
		const nextAttemptAt = new Date(Date.parse(createdAt) + 20 * 60_000).toISOString();
		this.ctx.storage.transactionSync(() => {
			for (const r2Key of [...new Set(keys)]) {
				this._enqueueR2DeletionSync({
					r2Key,
					emailId,
					projectionAttemptId: null,
					createdAt,
					nextAttemptAt,
				});
			}
		});
		await this._scheduleAlarmAt(Date.parse(nextAttemptAt));
		return true;
	}

  protected async _enqueueOutboundInternal(
    command: EnqueueOutboundCommand,
    attachments: readonly PendingOutboundAttachment[],
    emailId: string,
    onCommittedSync?: (result: EnqueuedDelivery) => void,
	cleanupKeys: readonly string[] = [],
  ) {
    const inlineMapping = validateResolvedInlineImages(
      command.snapshot.html ?? "",
      attachments,
    );
    if (!inlineMapping.ok) {
      throw new InlineImageMappingError(inlineMapping.error);
    }
    const result = this._outboxService(attachments, emailId).enqueue(command, (committed) => {
		const ownershipObjects = attachments.map((attachment) => ({
			r2Key: attachmentKey(emailId, attachment.id, attachment.filename),
			projectionAttemptId: null,
		}));
		if (
		  committed.delivery.emailId === emailId &&
		  !this._adoptR2OwnershipSync(ownershipObjects)
		) {
			throw new Error(
				"Outbound attachment ownership was already retired for cleanup",
			);
		}
		for (const key of cleanupKeys) {
			this._enqueueR2DeletionSync({
				r2Key: key,
				emailId: committed.delivery.emailId,
				projectionAttemptId: null,
				createdAt: command.requestedAt,
			});
		}
		onCommittedSync?.(committed);
		if (!committed.replayed && command.correctsEmailId && command.actor.kind === "user") {
			const source = command.correctsEmailId;
			const original = this._deliveryForEmail(source);
			if (original && (original.status === "bounced" || original.status === "failed")
				&& explainDeliveryFailure(original).fix === "edit" && !this._deliveryWasCorrected(source)) {
				this.ctx.storage.kv.put(`outbound:correction:${source}`, committed.delivery.id);
			}
		}
		// The send arrives in its conversation at once, as the person's; the conversation settles who owes the next move.
		if (!committed.replayed) {
		  const conversationId = this.ctx.storage.sql.exec<{ id: string }>(
			"SELECT COALESCE(thread_id, id) AS id FROM emails WHERE id = ?", committed.delivery.emailId).toArray()[0]?.id;
		  if (conversationId) {
			apply(this.ctx.storage.sql, {
			  actor: command.actor, command: { kind: "arrive", emailId: committed.delivery.emailId, arrival: "sent" }, conversationIds: [conversationId],
			});
		  }
		}
		// The send takes the draft's place at once, so the conversation never shows both; Undo restores it from the snapshot.
		if (!committed.replayed && committed.delivery.draftId && committed.delivery.draftVersion !== undefined) {
		  this._consumeDraftVersionSync(committed.delivery.draftId, committed.delivery.draftVersion, command.actor);
		}
		this._recordActivity(
          command.actor,
		  committed.replayed ? "outbound_enqueue_replayed" : "outbound_enqueued",
          "outbound_delivery",
		  committed.delivery.id,
          {
			emailId: committed.delivery.emailId,
			kind: committed.delivery.kind,
			status: committed.delivery.status,
          },
          command.requestedAt,
		);
	});
	try {
		await this._ensureOutboundAlarm();
	} catch (error) {
		console.error(
			"[outbound] enqueue committed but immediate alarm recovery is pending",
			error,
		);
	}
    if (result.replayed && result.delivery.emailId !== emailId) {
      const orphanKeys = attachments.map((attachment) =>
        attachmentKey(emailId, attachment.id, attachment.filename),
      );
      if (orphanKeys.length > 0) {
        try {
          await this.env.BUCKET.delete(orphanKeys);
        } catch {
          await this.queueAttachmentCleanup(emailId, orphanKeys, command.actor);
        }
      }
    }
    return result;
  }

  async enqueueOutbound(
    command: EnqueueOutboundCommand,
    attachments: readonly PendingOutboundAttachment[],
    emailId: string,
	cleanupKeys: readonly string[] = [],
  ) {
	return this._enqueueOutboundInternal(
		command,
		attachments,
		emailId,
		undefined,
		cleanupKeys,
	);
  }

  async listOutboundDeliveries() {
    const deliveries = this._outboxService().list();
    await this._ensureOutboundAlarm();
    return deliveries;
  }

  async listOutboundDeliveriesForEmailIds(emailIds: string[]) {
    const uniqueIds = [...new Set(emailIds.filter(Boolean))].slice(0, 100);
    if (uniqueIds.length === 0) return [];
    const rows = this.db
      .select({ id: schema.outboundDeliveries.id })
      .from(schema.outboundDeliveries)
      .where(inArray(schema.outboundDeliveries.email_id, uniqueIds))
      .all();
    const service = this._outboxService();
    // The provider's word that the mail reached the recipient's server: a send watcher says "Sent" only after it.
    const deliveredAt = new Map(
      rows.length === 0
        ? []
        : this.db
            .select({ deliveryId: schema.outboundDeliveryAttempts.delivery_id, at: schema.outboundDeliveryAttempts.provider_event_at })
            .from(schema.outboundDeliveryAttempts)
            .where(and(
              inArray(schema.outboundDeliveryAttempts.delivery_id, rows.map(({ id }) => id)),
              inArray(schema.outboundDeliveryAttempts.provider_state, ["delivered", "complained"]),
            ))
            .all()
            .map(({ deliveryId, at }) => [deliveryId, at] as const),
    );
    const deliveries = rows.flatMap(({ id }) => {
      const delivery = service.get(id);
      const at = deliveredAt.get(id);
      return delivery ? [at ? { ...delivery, deliveredAt: at } : delivery] : [];
    });
    await this._ensureOutboundAlarm();
    return deliveries;
  }

  /**
   * Return at most one bounded, server-ranked delivery highlight for each
   * represented thread. Failure states rank ahead of routine sent history so
   * an older bounce cannot disappear behind the thread's latest row.
   */
  /** What went wrong with a sent message, for Fix and resend; null when it was delivered or is still on its way. */
  protected _deliveryForEmail(emailId: string) {
    const row = this.db
      .select({ id: schema.outboundDeliveries.id })
      .from(schema.outboundDeliveries)
      .where(eq(schema.outboundDeliveries.email_id, emailId))
      .get();
    return row ? this._outboxService().get(row.id) : null;
  }

  protected _deliveryWasCorrected(emailId: string): boolean {
    const replacement = this.ctx.storage.kv.get<string>(`outbound:correction:${emailId}`);
    return !!replacement && this._outboxService().get(replacement)?.status === "sent";
  }

  async getDeliveryFailure(emailId: string): Promise<DeliveryFailure | null> {
    if (this._deliveryWasCorrected(emailId)) return null;
    const delivery = this._deliveryForEmail(emailId);
    if (!delivery || !(delivery.status === "bounced" || delivery.status === "failed" || delivery.status === "unknown")) return null;
    const email = [
      ...this.ctx.storage.sql.exec<{ recipient: string | null; cc: string | null; bcc: string | null }>(
        "SELECT recipient, cc, bcc FROM emails WHERE id = ?",
        emailId,
      ),
    ][0];
    return {
      deliveryId: delivery.id,
      emailId,
      status: delivery.status,
      recipients: [email?.recipient, email?.cc, email?.bcc].flatMap((field) => (field ? parseRecipientText(field) : [])),
      ...explainDeliveryFailure(delivery),
      failedAt: delivery.failedAt ?? delivery.unknownAt ?? null,
    };
  }

  async listOutboundDeliveryHighlights(
    emailIds: string[],
    threadIds: string[],
  ) {
    const uniqueEmailIds = [...new Set(emailIds.filter(Boolean))].slice(0, 100);
    const uniqueThreadIds = [...new Set(threadIds.filter(Boolean))].slice(
      0,
      100,
    );
    if (uniqueEmailIds.length === 0 && uniqueThreadIds.length === 0) return [];

    const params = [...uniqueEmailIds, ...uniqueThreadIds];
    const emailPlaceholders = uniqueEmailIds.map((_, index) => `?${index + 1}`);
    const threadPlaceholders = uniqueThreadIds.map(
      (_, index) => `?${uniqueEmailIds.length + index + 1}`,
    );
    const scope = [
      emailPlaceholders.length
        ? `e.id IN (${emailPlaceholders.join(",")})`
        : "",
      threadPlaceholders.length
        ? `e.thread_id IN (${threadPlaceholders.join(",")})`
        : "",
    ]
      .filter(Boolean)
      .join(" OR ");
    const rows = this.ctx.storage.sql.exec<{ id: string; email_id: string; thread_id: string | null }>(
        `WITH ranked AS (
				SELECT od.id, od.email_id, e.thread_id,
					ROW_NUMBER() OVER (
						PARTITION BY COALESCE(e.thread_id, e.id)
						ORDER BY CASE od.status
							WHEN 'bounced' THEN 0
							WHEN 'failed' THEN 1
							WHEN 'unknown' THEN 2
							WHEN 'retrying' THEN 3
							WHEN 'sending' THEN 4
							WHEN 'queued' THEN 5
							WHEN 'sent' THEN 6
							WHEN 'cancelled' THEN 7
							ELSE 8
						END,
						od.updated_at DESC
					) AS rank
				FROM outbound_deliveries od
				JOIN emails e ON e.id = od.email_id
				WHERE ${scope}
			)
			SELECT id, email_id, thread_id FROM ranked ORDER BY rank`,
        ...params,
      );
    const service = this._outboxService();
    const deliveries: Array<NonNullable<ReturnType<typeof service.get>> & { threadId?: string }> = [];
    const represented = new Set<string>();
    for (const row of rows) {
      const thread = row.thread_id ?? row.email_id;
      if (represented.has(thread) || this._deliveryWasCorrected(row.email_id)) continue;
      const delivery = service.get(row.id);
      if (!delivery) continue;
      represented.add(thread);
      deliveries.push({ ...delivery, ...(row.thread_id ? { threadId: row.thread_id } : {}) });
      if (deliveries.length === 100) break;
    }
    await this._ensureOutboundAlarm();
    return deliveries;
  }

  async getOutboundDelivery(deliveryId: string) {
    const delivery = this._outboxService().get(deliveryId);
    await this._ensureOutboundAlarm();
    return delivery;
  }

  async getOutboundDeliveryByIdempotencyKey(idempotencyKey: string) {
    const delivery = this._outboxService().getByIdempotencyKey(idempotencyKey);
    await this._ensureOutboundAlarm();
    return delivery;
  }

  async resolveOutboundReplay(input: {
    idempotencyKey: string;
    commandFingerprint: string;
    sourceDraft?: { draftId: string; draftVersion: number };
  }) {
    assertOutboundCommandFingerprint(input.commandFingerprint);
    const service = this._outboxService();
    const delivery =
      service.getByIdempotencyKey(input.idempotencyKey) ??
      (input.sourceDraft
        ? service.getBySourceDraft(
            input.sourceDraft.draftId,
            input.sourceDraft.draftVersion,
          )
        : null);
    const resolution = classifyOutboundReplay(
      delivery,
      input.commandFingerprint,
    );
	try {
		await this._ensureOutboundAlarm();
	} catch (error) {
		console.error("Outbound replay truth returned while alarm recovery is pending", error);
	}
    return resolution;
  }

  async cancelOutboundDelivery(
    deliveryId: string,
    actor: OutboundDeliveryActor,
  ) {
    const at = new Date().toISOString();
    const service = this._outboxService();
    const existing = service.get(deliveryId);
    if (existing?.status === "cancelled") {
	  this.ctx.storage.transactionSync(() => {
		const recorded = this.db
		  .select({ id: schema.activityEvents.id })
		  .from(schema.activityEvents)
		  .where(eq(schema.activityEvents.id, `outbound_cancelled:${deliveryId}`))
		  .get();
		if (recorded) return;
		this._recordActivityOnce(
		  `outbound_cancelled:${deliveryId}`,
		  { kind: "system" },
		  "outbound_cancelled",
		  "outbound_delivery",
		  deliveryId,
		  { originalActorUnavailable: true },
		  existing.cancelledAt ?? existing.updatedAt,
		);
	  });
	  const recoveryActor = this._cancelledOutboundRecoveryActor(deliveryId);
	  let recoveredDraftId: string | undefined;
	  let recoveryPending = false;
	  try {
		await this._scheduleAlarmAt(Date.now() + 100);
	  } catch (error) {
		recoveryPending = true;
		console.error("Cancelled outbound cleanup wake is pending", error);
	  }
	  if (!recoveryPending) try {
		recoveredDraftId = await this._recoverCancelledOutboundSnapshot(
			existing,
			recoveryActor,
			at,
		);
		this._completeCancelledOutboundRecovery(deliveryId);
	  } catch (error) {
		recoveryPending = true;
		await this._deferCancelledOutboundRecovery(deliveryId, error);
		console.error("Cancelled outbound draft recovery remains pending", error);
	  }
      const recoveredDelivery = service.get(deliveryId) ?? existing;
      return {
        delivery: recoveredDelivery,
        actor,
        sourceDraftAction: existing.draftId
          ? ("retain" as const)
          : ("none" as const),
        ...(recoveredDraftId ? { recoveredDraftId } : {}),
		...(recoveryPending ? { recoveryPending: true as const } : {}),
      };
    }
	await this._scheduleAlarmAt(Date.now() + 100);
	const result = service.cancel(deliveryId, actor, at, (cancelled, outcome) => {
	  if (outcome === "retry_restored") {
		this._recordActivity(
		  cancelled.actor,
		  "outbound_retry_cancelled",
		  "outbound_delivery",
		  deliveryId,
		  { restoredStatus: cancelled.status },
		  at,
		);
		return;
	  }
	  this._recordActivityOnce(
		`outbound_cancelled:${deliveryId}`,
		cancelled.actor,
		"outbound_cancelled",
		"outbound_delivery",
		deliveryId,
		{},
		at,
	  );
	});
	if (result.retryCancellationRestored) {
		return {
			...result,
			recoveredDraftId: undefined,
			recoveryPending: false as const,
		};
	}
	let recoveredDraftId: string | undefined;
	let recoveryPending = false;
	try {
		recoveredDraftId = await this._recoverCancelledOutboundSnapshot(
			result.delivery,
			result.delivery.actor,
			at,
		);
		this._completeCancelledOutboundRecovery(deliveryId);
	} catch (error) {
		recoveryPending = true;
		await this._deferCancelledOutboundRecovery(deliveryId, error);
		console.error("Cancelled outbound draft recovery remains pending", error);
	}
	const authoritativeDelivery = service.get(deliveryId) ?? result.delivery;
    return {
		...result,
		delivery: authoritativeDelivery,
		...(recoveredDraftId ? { recoveredDraftId } : {}),
		...(recoveryPending ? { recoveryPending: true as const } : {}),
	};
  }

  protected _cancelledOutboundRecoveryActor(deliveryId: string): OutboundDeliveryActor {
	const event = this.db
	  .select({
		actorKind: schema.activityEvents.actor_kind,
		actorId: schema.activityEvents.actor_id,
	  })
	  .from(schema.activityEvents)
	  .where(eq(schema.activityEvents.id, `outbound_cancelled:${deliveryId}`))
	  .get();
	if (!event) return { kind: "system" };
	return {
	  kind: event.actorKind as OutboundDeliveryActor["kind"],
	  ...(event.actorId ? { id: event.actorId } : {}),
	};
  }

  protected _completeCancelledOutboundRecovery(deliveryId: string) {
	this.db
	  .update(schema.outboundDeliveries)
	  .set({
		next_attempt_at: null,
		cancellation_recovery_attempt_count: 0,
		last_error_code: sql`CASE
		  WHEN ${schema.outboundDeliveries.last_error_code} IN (
			'outbound_cancellation_recovery_deferred',
			'outbound_cancellation_recovery_parked'
		  )
		  THEN NULL ELSE ${schema.outboundDeliveries.last_error_code} END`,
		last_error_message: sql`CASE
		  WHEN ${schema.outboundDeliveries.last_error_code} IN (
			'outbound_cancellation_recovery_deferred',
			'outbound_cancellation_recovery_parked'
		  )
		  THEN NULL ELSE ${schema.outboundDeliveries.last_error_message} END`,
	  })
	  .where(eq(schema.outboundDeliveries.id, deliveryId))
	  .run();
  }

  protected async _deferCancelledOutboundRecovery(deliveryId: string, error: unknown) {
	const current = this.db
	  .select({ attempts: schema.outboundDeliveries.cancellation_recovery_attempt_count })
	  .from(schema.outboundDeliveries)
	  .where(eq(schema.outboundDeliveries.id, deliveryId))
	  .get();
	const attempts = Math.max(0, current?.attempts ?? 0) + 1;
	if (attempts >= 6) {
	  const parkedAt = new Date().toISOString();
	  this.ctx.storage.transactionSync(() => {
		this.db
		  .update(schema.outboundDeliveries)
		  .set({
			next_attempt_at: null,
			cancellation_recovery_attempt_count: attempts,
			last_error_code: "outbound_cancellation_recovery_parked",
			last_error_message:
			  "Cancellation is committed, but draft recovery requires explicit repair.",
		  })
		  .where(eq(schema.outboundDeliveries.id, deliveryId))
		  .run();
		this._recordActivityOnce(
		  `outbound_cancellation_recovery_parked:${deliveryId}`,
		  { kind: "system" },
		  "outbound_cancellation_recovery_parked",
		  "outbound_delivery",
		  deliveryId,
		  { attempts },
		  parkedAt,
		);
	  });
	  return;
	}
	const retryDelayMs = Math.min(60 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 7));
	const retryAt = new Date(Date.now() + retryDelayMs).toISOString();
	this.db
	  .update(schema.outboundDeliveries)
	  .set({
		next_attempt_at: retryAt,
		cancellation_recovery_attempt_count: attempts,
		last_error_code: "outbound_cancellation_recovery_deferred",
		last_error_message:
		  "Cancellation is committed. Draft recovery remains safely pending.",
	  })
	  .where(
		and(
		  eq(schema.outboundDeliveries.id, deliveryId),
		  eq(schema.outboundDeliveries.status, "cancelled"),
		),
	  )
	  .run();
	console.error("Deferred cancelled outbound recovery", {
	  deliveryId,
	  error: error instanceof Error ? error.message : String(error),
	});
	await this._scheduleAlarmAt(Date.parse(retryAt)).catch((alarmError) =>
	  console.error("Cancelled outbound recovery alarm rearm remains pending", {
		deliveryId,
		error:
		  alarmError instanceof Error ? alarmError.message : String(alarmError),
	  }),
	);
  }
}
