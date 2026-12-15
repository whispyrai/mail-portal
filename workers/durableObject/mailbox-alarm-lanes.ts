import { conversationBrief } from "../lib/ai/conversation.ts";
import { readDraftThread } from "../lib/ai/prepare-draft.ts";
import { conversationSubject, runAiOperation } from "../lib/ai/operation.ts";
import { processMessageClassificationQueue } from "./mailbox-classification.ts";
import { backfillMessageUnderstanding } from "./migrations-message-understanding.ts";
import { and, or, sql } from "drizzle-orm";
import { generateMessageId, escapeHtml, getMailboxStub } from "../lib/email-helpers";
import { attachmentSha256, outboundAttachmentByteIdentities } from "../lib/attachments";
import { pushDeliveryPreferences } from "../lib/push/delivery-preferences";
import { ALARM_LANE_ALERT_FAILURES, raiseAlert } from "../lib/admin-alerts";
import { vapidConfig } from "../lib/push/transport";
import { sendWebPush } from "../lib/push/send";
import { processPushOutbox } from "../lib/push/outbox.ts";
import { mailboxAccess } from "../lib/mailbox-access";
import { classifyOutboundReplay, OutboundIdempotencyConflictError, type StoredOutboundDelivery } from "../lib/outbound-delivery-service";
import { planBulkEnqueueReconciliation } from "../lib/outbound-enqueue-recovery.ts";
import { nextBulkEnqueueAt, sesSendRate } from "../lib/bulk-pace.ts";
import { renderBulkTemplate } from "../../shared/bulk-template.ts";
import { withOutboundCommandFingerprint } from "../lib/outbound-command-fingerprint.ts";
import { BulkRecipientAttachmentUnavailableError, planBulkRecipientEnqueueDisposition } from "../lib/bulk-job-admission.ts";
import { runOutboundAlarmLane } from "../lib/outbound-liveness.ts";
import { earliestMailboxAlarm, ALARM_LANE_RETRY_MS, BULK_QUEUE_KEY, BULK_ROW_CHUNK, type BulkRecipient, type BulkJob, type BulkRecipientPreparation, OUTBOUND_PASS_BUDGET_MS } from "./mailbox-support.ts";
import { MailboxR2Deletion } from "./mailbox-r2-deletion.ts";
import { syncCampaign } from "./operations.ts";

export abstract class MailboxAlarmLanes extends MailboxR2Deletion {
  /**
   * Every lane runs on every pass. A lane that throws is logged and recorded
   * in alarm_lane_failures, the other lanes still run, and the alarm re-arms
   * so the failed lane is retried.
   */
  async alarm(): Promise<void> {
    const alarmNow = Date.now();
    const lanes: Array<[string, () => Promise<unknown> | unknown]> = [
      [
        "outbound",
        () =>
          runOutboundAlarmLane({
            process: () => this._processOutboundAlarm(),
            ensureAlarm: () => this._ensureOutboundAlarm(),
            logFailure: ({ stage, error }) =>
              console.error("[outbound] alarm lane failed", {
                operation: "outbound_alarm_lane",
                stage,
                status: "failure",
                errorName: error instanceof Error ? error.name : "UnknownError",
                retryDecision:
                  stage === "rearm" ? "cloudflare_alarm_retry" : "durable_rearm",
              }),
          }),
      ],
      ["later", () => this._bringBackLater(alarmNow)],
      [
        "understanding_backfill",
        async () => {
          if (this.ctx.storage.transactionSync(() => backfillMessageUnderstanding(this.ctx.storage.sql))) await this._scheduleAlarmAt(Date.now() + 50);
        },
      ],
      [
        "ai_label",
        async () => {
          const mailboxId = this._mailboxId;
          const warmBrief = (id: string) => {
            this.ctx.waitUntil((async () => {
              const thread = await readDraftThread(this, id, this.env);
              const ledger = await this.getConversationLedger(id);
              const stub = getMailboxStub(this.env, mailboxId);
              await runAiOperation(stub, { kind: "system", id: null }, "brief", conversationSubject(id), undefined, async (writing) => {
                const brief = await conversationBrief(this.env, mailboxId, thread, (work) => this.ctx.waitUntil(work.catch(() => undefined)), false, false, ledger,
                  { onStart: async () => writing(), background: true });
                if (brief && thread.at(-1)) await this.setBriefLine(id, thread.at(-1)!.id, brief.about.text);
              }, true);
            })().catch(() => undefined));
          };
          if (await processMessageClassificationQueue(this.env, this.ctx.storage, mailboxId, warmBrief)) {
            await this._scheduleAlarmAt(Date.now() + 5_000);
          }
        },
      ],
      ["prepared_reply", () => this._prepareNextReply()],
      ["import_promotion", () => this._processImportPromotionIntents(alarmNow)],
      [
        "r2_deletion",
        async () => {
          const next = await this._processR2DeletionOutbox(Date.now());
          // Alarms are at-least-once with bounded automatic retries, so every
          // handled pass schedules its own durable follow-up.
          if (next !== null) {
            await this._scheduleAlarmAt(Math.max(Date.now() + 100, next));
          }
        },
      ],
      [
        "semantic_index",
        async () => {
          const next = await this._processSemanticIndexAlarm(alarmNow);
          if (next !== null) await this._scheduleAlarmAt(next);
        },
      ],
      [
        "automation_rules",
        async () => {
          const next = this._processAutomationRulesAlarm();
          if (next !== null) {
            await this._scheduleAlarmAt(Math.max(Date.now() + 100, next));
          }
        },
      ],
      ["push", () => this._processPushAlarm()],
      ["draft_save_cleanup", () => this._processDraftSaveCleanupAlarm()],
      [
        "attachment_cleanup",
        async () => {
          const next = await this._processAttachmentCleanup();
          if (next !== null) {
            await this._scheduleAlarmAt(Math.max(Date.now() + 100, next));
          }
        },
      ],
      [
        "bulk_maintenance",
        async () => {
          this.ctx.storage.transactionSync(() => {
            this._expireBulkPreparationsSync(alarmNow);
            this._pruneBulkTerminalSync(alarmNow);
            this._pruneBulkReservationsSync(alarmNow);
          });
          await this._ensureBulkMaintenanceAlarm();
          await this._processBulkAdmissionPreparation();
          await this._processBulkAttachmentCleanup();
        },
      ],
      [
        "bulk_send",
        async () => {
          // Recipients enter the outbox at the SES rate: as many per pass as are due, within the pass budget.
          const passEnds = Date.now() + OUTBOUND_PASS_BUDGET_MS;
          while ((await this._processBulkSendAlarm(alarmNow)) && Date.now() < passEnds);
        },
      ],
    ];
    lanes.push(["settle", () => this._settle()]);
    let failed = false;
    for (const [lane, run] of lanes) {
      try {
        await run();
        this.ctx.storage.sql.exec(
          "DELETE FROM alarm_lane_failures WHERE lane = ?",
          lane,
        );
      } catch (error) {
        failed = true;
        const message = error instanceof Error ? error.message : String(error);
        console.error("[alarm] lane failed", {
          operation: "alarm_lane",
          lane,
          status: "failure",
          errorName: error instanceof Error ? error.name : "UnknownError",
          error: message.slice(0, 500),
          retryDecision: "durable_rearm",
        });
        const failures = this.ctx.storage.sql
          .exec<{ failures: number }>(
            `INSERT INTO alarm_lane_failures (lane, failures, last_error, first_failed_at, last_failed_at)
					 VALUES (?1, 1, ?2, ?3, ?3)
					 ON CONFLICT(lane) DO UPDATE SET failures = failures + 1,
						last_error = excluded.last_error, last_failed_at = excluded.last_failed_at
					 RETURNING failures`,
            lane,
            message.slice(0, 500),
            new Date().toISOString(),
          )
          .one().failures;
        if (failures === ALARM_LANE_ALERT_FAILURES) {
          const mailboxId = this._mailboxId;
          await raiseAlert(
            this.env,
            "alarm_lane",
            `${mailboxId}:${lane}`,
            `The ${lane.replaceAll("_", " ")} timer of ${mailboxId} failed ${failures} times in a row: ${message.slice(0, 200)}`,
          ).catch((alertError) =>
            console.error("[admin-alerts] raise failed", { kind: "alarm_lane", lane, errorName: alertError instanceof Error ? alertError.name : "UnknownError" }),
          );
        }
      }
    }
    if (failed) await this._scheduleAlarmAt(Date.now() + ALARM_LANE_RETRY_MS);
  }

  protected async _processPushAlarm() {
    const pushVapid = vapidConfig(this.env);
    const nextPushAt = await processPushOutbox({
      storage: {
        sql: this.ctx.storage.sql,
        transactionSync: (run) => this.ctx.storage.transactionSync(run),
      },
      vapidConfigured: pushVapid !== null,
      createToken: () => crypto.randomUUID(),
      canAccess: (userId, mailboxId) =>
        mailboxAccess(this.env).canAccessMailbox(userId, mailboxId),
      shouldDeliver: pushDeliveryPreferences({
        db: this.env.DB,
        sql: this.ctx.storage.sql,
        now: Date.now,
      }),
      send: (subscription, payload, options) => {
        if (!pushVapid) {
          return Promise.resolve({
            ok: false as const,
            reason: "CONFIG_ERROR" as const,
            shouldDelete: false,
            statusCode: null,
          });
        }
        return sendWebPush(subscription, payload, pushVapid, {
          signal: options.signal,
          timeoutMs: Math.max(1, options.deadlineMs - Date.now()),
        });
      },
      scheduleAlarmAt: (timestamp) => this._scheduleAlarmAt(timestamp),
    });
    if (nextPushAt !== null) await this._scheduleAlarmAt(nextPushAt);
  }

  protected async _processDraftSaveCleanupAlarm() {
    const draftSaveNow = Date.now();
    const expiredDraftSaveClaims =
      this._promoteExpiredDraftSaveClaimsToCleanup(draftSaveNow);
    if (expiredDraftSaveClaims.integrityFailures > 0) {
      console.error("[draft-save-cleanup] invalid plans are durably parked", {
        code: "draft_save_destination_plan_invalid",
        operationCount: expiredDraftSaveClaims.integrityFailures,
      });
    }
    const nextDraftSaveCleanupAt =
      await this._processDraftSaveCleanup(draftSaveNow);
    const nextDraftSaveAlarm = earliestMailboxAlarm([
      expiredDraftSaveClaims.moreDue ? Date.now() + 100 : null,
      nextDraftSaveCleanupAt,
      this._nextDraftSaveClaimExpiryAt(),
    ]);
    if (nextDraftSaveAlarm !== null) {
      await this._scheduleAlarmAt(
        Math.max(Date.now() + 100, nextDraftSaveAlarm),
      );
    }
  }

  /** Enqueue the next recipient of the head job, persist progress, reschedule. */
  protected async _processBulkSendAlarm(alarmNow: number): Promise<boolean> {
    let queue: string[];
    try {
      queue = (await this.ctx.storage.get<string[]>(BULK_QUEUE_KEY)) ?? [];
    } catch (error) {
      console.error("[bulk-send] alarm pass failed", {
        operation: "bulk_alarm_pass",
        stage: "queue_read",
        result: "failure",
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry_alarm",
        durationMs: Date.now() - alarmNow,
      });
      throw error;
    }
    if (queue.length === 0) {
      await this._ensureBulkMaintenanceAlarm();
      return false;
    }

    const jobId = queue[0];
    let job: BulkJob | undefined;
    try {
      job = await this.ctx.storage.get<BulkJob>(`bulk:job:${jobId}`);
    } catch (error) {
      console.error("[bulk-send] alarm pass failed", {
        operation: "bulk_alarm_pass",
        stage: "job_read",
        jobId,
        result: "failure",
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry_alarm",
        durationMs: Date.now() - alarmNow,
      });
      throw error;
    }
    let row: BulkRecipient | undefined;
    if (job && job.cursor < job.total) {
      const chunk = await this.ctx.storage.get<BulkRecipient[]>(
        `bulk:rows:${jobId}:${Math.floor(job.cursor / BULK_ROW_CHUNK)}`,
      );
      row = chunk?.[job.cursor % BULK_ROW_CHUNK] ??
        (await this.ctx.storage.get<BulkRecipient[]>(`bulk:rows:${jobId}`))?.[job.cursor];
    }
    if (job) job.enqueued ??= job.sent ?? 0;

    // Drop a finished/missing job and move on.
    if (
      !job ||
      job.status === "done" ||
      job.status === "cancelled" ||
      job.cursor >= job.total
    ) {
      if (job && job.cursor >= job.total) {
        job.status = "done";
        job.updatedAt = Date.now();
      }
      const remainingJobs = this._commitBulkTerminalSync(
        jobId,
        job ?? undefined,
      );
      if (job) {
        console.info("[bulk-send] job reached terminal state", {
          operation: "bulk_job_terminal",
          mailboxId: job.fromEmail,
          actorUserId: job.actorUserId,
          operationId: job.operationId,
          jobId,
          status: job.status,
          result: "reconciled_terminal",
          terminalReason:
            job.cursor >= job.total ? "cursor_exhausted" : "already_terminal",
          total: job.total,
          cursor: job.cursor,
          enqueued: job.enqueued,
          failed: job.failed,
          remainingJobs,
          retryDecision: remainingJobs > 0 ? "next_job" : "maintenance_only",
          durationMs: Date.now() - job.createdAt,
        });
      } else {
        console.error("[bulk-send] job reached terminal state", {
          operation: "bulk_job_terminal",
          jobId,
          result: "missing_job",
          terminalReason: "queue_entry_without_job",
          action: "removed_from_queue",
          remainingJobs,
          retryDecision: remainingJobs > 0 ? "next_job" : "maintenance_only",
          durationMs: Date.now() - alarmNow,
        });
      }
      await this._ensureBulkMaintenanceAlarmForJob({
        startedAt: alarmNow,
        jobId,
        ...(job ? { job } : {}),
      });
      if (remainingJobs > 0) {
        await this._scheduleBulkAlarmAt(Date.now() + 100, {
          stage: "next_job_schedule",
          startedAt: alarmNow,
          jobId,
          ...(job ? { job } : {}),
        });
      }
      return false;
    }

    let canAccess = false;
    if (job.actorUserId) {
      const authorizationStartedAt = Date.now();
      try {
        canAccess = await mailboxAccess(this.env).canAccessMailbox(
          job.actorUserId,
          job.fromEmail,
        );
      } catch (error) {
        console.error("[bulk-send] job authorization failed", {
          operation: "bulk_job_authorization",
          mailboxId: job.fromEmail,
          actorUserId: job.actorUserId,
          operationId: job.operationId,
          jobId,
          result: "failure",
          target: "mailbox_access",
          errorName: error instanceof Error ? error.name : "UnknownError",
          retryDecision: "retry_alarm",
          durationMs: Date.now() - authorizationStartedAt,
        });
        throw error;
      }
    }
    if (!job.actorUserId || !canAccess) {
      job.status = "cancelled";
      job.updatedAt = Date.now();
      job.errors.push({
        email: "",
        error:
          "Job cancelled because the initiating user's mailbox access ended.",
      });
      const remainingJobs = this._commitBulkTerminalSync(jobId, job);
      console.warn("[bulk-send] job reached terminal state", {
        operation: "bulk_job_terminal",
        mailboxId: job.fromEmail,
        actorUserId: job.actorUserId || undefined,
        operationId: job.operationId,
        jobId,
        status: job.status,
        result: "cancelled",
        terminalReason: job.actorUserId ? "access_revoked" : "missing_actor",
        total: job.total,
        cursor: job.cursor,
        enqueued: job.enqueued,
        failed: job.failed,
        remainingJobs,
        retryDecision: remainingJobs > 0 ? "next_job" : "maintenance_only",
        durationMs: Date.now() - job.createdAt,
      });
      await this._ensureBulkMaintenanceAlarmForJob({
        startedAt: alarmNow,
        jobId,
        job,
      });
      if (remainingJobs > 0) {
        await this._scheduleBulkAlarmAt(Date.now() + 100, {
          stage: "next_job_schedule",
          startedAt: alarmNow,
          jobId,
          job,
        });
      }
      return false;
    }

    const currentTime = Date.now();
    const nextEnqueueAt = Math.max(job.nextEnqueueAt ?? job.createdAt, this.ctx.storage.kv.get<number>("ses:paused-until") ?? 0);
    if (nextEnqueueAt > currentTime) {
      await this._scheduleBulkAlarmAt(nextEnqueueAt, {
        stage: "throttle_schedule",
        startedAt: alarmNow,
        jobId,
        job,
      });
      return false;
    }

    if (job.status === "queued") job.status = "running";

    if (!row) throw new Error("Missing queued bulk recipient");
    const to = row.email;
    const subject = renderBulkTemplate(job.subject, row)
      .replace(/[\r\n]+/g, " ")
      .trim();
    const html = job.html ? renderBulkTemplate(job.html, row, escapeHtml) : undefined;
    const text = job.text
      ? renderBulkTemplate(job.text, row)
      : undefined;

    const idempotencyKey = `bulk:${job.id}:${job.cursor}`;
	const replayCommand = await withOutboundCommandFingerprint(
	  {
		idempotencyKey,
		source: "bulk",
		actor: { kind: "user", id: job.actorUserId },
		snapshot: {
		  mailboxId: job.fromEmail,
		  kind: "bulk",
		  to: [to.toLowerCase()],
		  cc: [],
		  bcc: [],
		  from: job.fromEmail,
		  subject,
		  ...(html !== undefined ? { html } : {}),
		  ...(text !== undefined ? { text } : {}),
		  threadId: "generated",
		  attachmentIds: [],
          attachmentByteIdentities: [],
		},
		requestedAt: "1970-01-01T00:00:00.000Z",
		undoUntil: "1970-01-01T00:00:00.000Z",
	  },
	  (job.attachments ?? []).map((attachment) => attachment.key),
	);
    const recipientStartedAt = Date.now();
    let authoritative: StoredOutboundDelivery | null;
    try {
      authoritative =
        await this.getOutboundDeliveryByIdempotencyKey(idempotencyKey);
    } catch (error) {
      console.error("[bulk-send] recipient enqueue completed", {
        operation: "bulk_recipient_enqueue",
        mailboxId: job.fromEmail,
        operationId: job.operationId,
        jobId: job.id,
        cursor: job.cursor,
        stage: "idempotency_lookup",
        result: "failure",
        target: "outbound_delivery_store",
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry_alarm",
        durationMs: Date.now() - recipientStartedAt,
      });
      throw error;
    }
    let preparation: BulkRecipientPreparation | null = null;
    let messageId = authoritative?.emailId ?? "";
    const replayResolution = classifyOutboundReplay(
      authoritative,
      replayCommand.commandFingerprint,
    );
    const replayConflict =
      replayResolution.status === "conflict"
        ? new OutboundIdempotencyConflictError(replayResolution.reason)
        : null;
    if (authoritative) {
      try {
        this.ctx.storage.transactionSync(() => {
          const stalePreparation =
            this.ctx.storage.kv.get<BulkRecipientPreparation>(
              this._bulkRecipientPreparationKey(job.id, job.cursor),
            );
          if (stalePreparation) {
            this._finishBulkRecipientPreparationSync(
              stalePreparation,
			  replayConflict ? null : authoritative!.emailId,
            );
          }
        });
      } catch (error) {
        console.error("[bulk-send] recipient enqueue completed", {
          operation: "bulk_recipient_enqueue",
          mailboxId: job.fromEmail,
          operationId: job.operationId,
          jobId: job.id,
          cursor: job.cursor,
          stage: "replay_cleanup",
          result: "failure",
          target: "durable_storage",
          errorName: error instanceof Error ? error.name : "UnknownError",
          retryDecision: "retry_alarm",
          durationMs: Date.now() - recipientStartedAt,
        });
        throw error;
      }
    }

    try {
	  if (replayConflict) throw replayConflict;
      if (!authoritative) {
        const fromDomain = job.fromEmail.split("@")[1] || "";
        const generated = generateMessageId(fromDomain).messageId;
        preparation = this.ctx.storage.transactionSync(() =>
          this._createBulkRecipientPreparationSync(job, generated),
        );
        messageId = preparation?.messageId ?? generated;
        if (preparation) {
          const activePreparation = preparation;
          // Cloudflare alarms are at-least-once but have a bounded automatic
          // retry count. Persist and schedule cleanup before external R2 I/O.
          // https://developers.cloudflare.com/durable-objects/api/alarms/
          await this._ensureBulkMaintenanceAlarm();
          for (const [index, attachment] of (job.attachments ?? []).entries()) {
            const source = await this.env.BUCKET.get(attachment.key);
            if (!source) {
              throw new BulkRecipientAttachmentUnavailableError(
                attachment.filename,
              );
            }
            const sourceBytes = await source.arrayBuffer();
            const sourceDigest = await attachmentSha256(sourceBytes);
            if (sourceDigest.hex !== attachment.contentSha256) {
              throw new BulkRecipientAttachmentUnavailableError(
                attachment.filename,
              );
            }
            await this.env.BUCKET.put(
              activePreparation.keys[index],
              sourceBytes,
              {
                httpMetadata: { contentType: attachment.type },
                customMetadata: { contentSha256: sourceDigest.hex },
                sha256: sourceDigest.binary,
              },
            );
          }
        }
        const pendingAttachments = preparation?.attachments ?? [];
        const activePreparation = preparation;
        const requestedAt = new Date().toISOString();
        await this._enqueueOutboundInternal(
		  {
			...replayCommand,
            snapshot: {
			  ...replayCommand.snapshot,
              threadId: messageId,
              attachmentIds: pendingAttachments.map(
                (attachment) => attachment.id,
              ),
              attachmentByteIdentities:
                outboundAttachmentByteIdentities(pendingAttachments),
            },
            requestedAt,
            undoUntil: requestedAt,
		  },
          pendingAttachments,
          messageId,
          activePreparation
            ? (result) =>
                this._finishBulkRecipientPreparationSync(
                  activePreparation,
                  result.delivery.emailId,
                )
            : undefined,
        );
      }
      // This counter now records rows durably accepted into the truthful outbox.
      // Provider acceptance remains visible on each outbound delivery record.
      job.enqueued += 1;
      console.info("[bulk-send] recipient enqueue completed", {
        operation: "bulk_recipient_enqueue",
        mailboxId: job.fromEmail,
        operationId: job.operationId,
        jobId: job.id,
        cursor: job.cursor,
        result: authoritative ? "replay" : "committed",
        target: "outbound_delivery_store",
        durationMs: Date.now() - recipientStartedAt,
      });
    } catch (e) {
      try {
        authoritative =
          await this.getOutboundDeliveryByIdempotencyKey(idempotencyKey);
      } catch (reconciliationError) {
        // The alarm must retry while commit state is indeterminate. Deleting
        // bytes or advancing the cursor could corrupt an accepted snapshot.
        console.error("[bulk-send] recipient enqueue completed", {
          operation: "bulk_recipient_enqueue",
          mailboxId: job.fromEmail,
          operationId: job.operationId,
          jobId: job.id,
          cursor: job.cursor,
          result: "commit_state_unknown",
          target: "outbound_delivery_store",
          errorName:
            reconciliationError instanceof Error
              ? reconciliationError.name
              : "UnknownError",
          retryDecision: "retry_alarm",
          durationMs: Date.now() - recipientStartedAt,
        });
        throw e;
      }
      const reconciliation = planBulkEnqueueReconciliation(
        authoritative,
        messageId,
		replayCommand.commandFingerprint,
      );
      const disposition = planBulkRecipientEnqueueDisposition(
        reconciliation.status,
        e,
      );
      if (disposition === "retry") {
        console.error("[bulk-send] recipient enqueue completed", {
          operation: "bulk_recipient_enqueue",
          mailboxId: job.fromEmail,
          operationId: job.operationId,
          jobId: job.id,
          cursor: job.cursor,
          result: "transient_failure",
          target: "outbound_delivery_store",
          errorName: e instanceof Error ? e.name : "UnknownError",
          retryDecision: "retry_alarm",
          durationMs: Date.now() - recipientStartedAt,
        });
        throw e;
      }
      if (preparation) {
        const activePreparation = preparation;
        this.ctx.storage.transactionSync(() =>
          this._finishBulkRecipientPreparationSync(
            activePreparation,
            disposition === "committed"
              ? (authoritative?.emailId ?? null)
              : null,
          ),
        );
      }
      if (disposition === "committed") {
        job.enqueued += 1;
        console.info("[bulk-send] recipient enqueue completed", {
          operation: "bulk_recipient_enqueue",
          mailboxId: job.fromEmail,
          operationId: job.operationId,
          jobId: job.id,
          cursor: job.cursor,
          result: "recovered_commit",
          target: "outbound_delivery_store",
          retryDecision: "continue",
          durationMs: Date.now() - recipientStartedAt,
        });
        await this._ensureOutboundAlarm();
      } else {
        job.failed += 1;
        if (job.errors.length < 100) job.errors.push({ email: to, error: "Recipient could not be queued." });
        console.error("[bulk-send] recipient enqueue completed", {
          operation: "bulk_recipient_enqueue",
          mailboxId: job.fromEmail,
          operationId: job.operationId,
          jobId: job.id,
          cursor: job.cursor,
          result: "failed",
          target: "outbound_delivery_store",
          errorName: e instanceof Error ? e.name : "UnknownError",
          retryDecision: "terminal_for_recipient",
          durationMs: Date.now() - recipientStartedAt,
        });
      }
    }

    // The campaign was stopped while this copy was being queued: the copy stops too, and the stopped job stands.
    if (this.ctx.storage.kv.get<BulkJob>(`bulk:job:${jobId}`)?.status === "cancelled") {
      await this._stopCampaignCopies(jobId, { kind: "user", id: job.actorUserId });
      return false;
    }

    job.cursor += 1;
    job.updatedAt = Date.now();
    job.startedAt ??= job.updatedAt;
    job.nextEnqueueAt = nextBulkEnqueueAt(job.nextEnqueueAt, job.updatedAt, sesSendRate(this.env));
    if (job.cursor >= job.total) {
      job.status = "done";
      const remainingJobs = this._commitBulkTerminalSync(jobId, job);
      console.info("[bulk-send] job reached terminal state", {
        operation: "bulk_job_terminal",
        mailboxId: job.fromEmail,
        actorUserId: job.actorUserId,
        operationId: job.operationId,
        jobId,
        status: job.status,
        result: "completed",
        terminalReason: "all_recipients_processed",
        total: job.total,
        cursor: job.cursor,
        enqueued: job.enqueued,
        failed: job.failed,
        remainingJobs,
        retryDecision: remainingJobs > 0 ? "next_job" : "maintenance_only",
        durationMs: Date.now() - job.createdAt,
      });
      await this._ensureBulkMaintenanceAlarmForJob({
        startedAt: alarmNow,
        jobId,
        job,
      });
      if (remainingJobs > 0) {
        await this._scheduleBulkAlarmAt(Date.now() + 100, {
          stage: "next_job_schedule",
          startedAt: alarmNow,
          jobId,
          job,
        });
      }
      return false;
    }
    try {
      await this.ctx.storage.put(`bulk:job:${jobId}`, job);
      syncCampaign(this.ctx.storage.sql, job, (remaining) => this._bulkEtaSync(jobId, remaining));
    } catch (error) {
      console.error("[bulk-send] alarm pass failed", {
        operation: "bulk_alarm_pass",
        stage: "progress_persist",
        mailboxId: job.fromEmail,
        operationId: job.operationId,
        jobId,
        result: "failure",
        errorName: error instanceof Error ? error.name : "UnknownError",
        retryDecision: "retry_alarm",
        durationMs: Date.now() - alarmNow,
      });
      throw error;
    }
    await this._scheduleBulkAlarmAt(job.nextEnqueueAt, {
      stage: "next_job_schedule",
      startedAt: alarmNow,
      jobId,
      job,
    });
    return job.nextEnqueueAt <= Date.now();
  }
}
