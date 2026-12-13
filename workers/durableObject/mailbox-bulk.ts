import { and, or } from "drizzle-orm";
import { attachmentSha256 } from "../lib/attachments";
import { ATTACHMENT_LIMITS, validateAttachmentSet } from "../../shared/attachments";
import { bulkCleanupNextAt, type BulkCleanupIntent } from "../lib/bulk-cleanup-intent.ts";
import { bulkAttachmentPreparationKey, BULK_OPERATION_ID_PATTERN, BULK_LIMITS, BULK_PREPARATION_MAX_AGE_MS, completeBulkAdmission, ensureBulkQueueMembership, failBulkAdmission, planBulkAdmissionReservation, type BulkAdmissionRecord, type BulkAdmissionReservation, type BulkReservationResult } from "../lib/bulk-job-admission.ts";
import { BULK_QUEUE_KEY, BULK_ACTIVE_KEY, BULK_TERMINAL_HISTORY_KEY, BULK_RESERVATION_PREFIX, BULK_ATTACHMENT_CLEANUP_PREFIX, BULK_RECIPIENT_PREPARATION_PREFIX, type BulkAttachment, type BulkJob, type BulkActiveEntry, type BulkTerminalEntry, type BulkRecipientPreparation } from "./mailbox-support.ts";
import { MailboxOutboundDispatch } from "./mailbox-outbound-dispatch.ts";
import { bulkEtaAt, sesSendRate } from "../lib/bulk-pace.ts";
import { syncCampaign } from "./operations.ts";
import { InvalidDeliveryTransitionError, type OutboundDeliveryActor } from "../lib/outbound-delivery-contract.ts";

export abstract class MailboxBulk extends MailboxOutboundDispatch {
  // ── Bulk send (mail merge) — alarm-scheduled, throttled (F-06) ──

  /** Extract {{placeholder}} variable names from a template string. */
  protected _extractVars(tpl: string): string[] {
    const out = new Set<string>();
    for (const m of tpl.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) out.add(m[1]);
    return [...out];
  }

  /** A job is written only with its campaign's operation, so what the app shows is the job as stored. */
  protected _waitingCampaignCopies(jobId: string) {
    return this.ctx.storage.sql.exec<{ id: string }>(
      `SELECT id FROM outbound_deliveries WHERE kind = 'bulk' AND status IN ('queued', 'retrying') AND idempotency_key GLOB ?`,
      `bulk:${jobId}:*`,
    ).toArray().map((row) => row.id);
  }

  /** Cancel a stopped campaign's copies that have not left; one that left meanwhile lands and counts. */
  protected async _stopCampaignCopies(jobId: string, actor: OutboundDeliveryActor) {
    const at = new Date().toISOString();
    for (const id of this._waitingCampaignCopies(jobId)) {
      let cancelled;
      try {
        cancelled = this._outboxService().cancel(id, actor, at).delivery;
      } catch (error) {
        if (error instanceof InvalidDeliveryTransitionError) continue;
        throw error;
      }
      try {
        await this._recoverCancelledOutboundSnapshot(cancelled, actor, at);
        this._completeCancelledOutboundRecovery(id);
      } catch (error) {
        // The outbox alarm retires the copy's snapshot later; the copy is already cancelled and will not go.
        await this._deferCancelledOutboundRecovery(id, error);
      }
    }
  }

  protected _putBulkJobSync(job: BulkJob): void {
    this.ctx.storage.kv.put(`bulk:job:${job.id}`, job);
    syncCampaign(this.ctx.storage.sql, job, (remaining) => this._bulkEtaSync(job.id, remaining));
  }

  /** When a campaign's last `remaining` copies will have gone: campaigns ahead of it in the queue go first, at the same rate. */
  protected _bulkEtaSync(jobId: string, remaining: number, now = Date.now()): string {
    const pausedUntil = this.ctx.storage.kv.get<number>("ses:paused-until") ?? 0;
    const queue = this.ctx.storage.kv.get<string[]>(BULK_QUEUE_KEY) ?? [];
    const position = queue.indexOf(jobId);
    const ahead = queue.slice(0, position < 0 ? queue.length : position).reduce((sum, id) => {
      const other = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${id}`);
      return sum + (other ? Math.max(0, other.total - other.cursor) : 0);
    }, 0);
    return new Date(bulkEtaAt(ahead + remaining, sesSendRate(this.env), now, pausedUntil)).toISOString();
  }

  protected _removeBulkActiveSync(jobId: string): void {
    const active =
      this.ctx.storage.kv.get<BulkActiveEntry[]>(BULK_ACTIVE_KEY) ?? [];
    this.ctx.storage.kv.put(
      BULK_ACTIVE_KEY,
      active.filter((entry) => entry.jobId !== jobId),
    );
  }

  protected _recordBulkTerminalSync(
    jobId: string,
    admissionKey: string,
    completedAt: number,
  ): void {
    const prior =
      this.ctx.storage.kv.get<BulkTerminalEntry[]>(BULK_TERMINAL_HISTORY_KEY) ??
      [];
    const existing = prior.find((entry) => entry.jobId === jobId);
    this.ctx.storage.kv.put(BULK_TERMINAL_HISTORY_KEY, [
      ...prior.filter((entry) => entry.jobId !== jobId),
      {
        jobId,
        admissionKey,
        completedAt: existing?.completedAt ?? completedAt,
      },
    ]);
  }

  protected _bulkCleanupEntriesSync(): Array<[string, BulkCleanupIntent]> {
    return [
      ...this.ctx.storage.kv.list<BulkCleanupIntent>({
        prefix: BULK_ATTACHMENT_CLEANUP_PREFIX,
      }),
    ];
  }

  protected _bulkReservationEntriesSync(): Array<[string, BulkAdmissionReservation]> {
    return [
      ...this.ctx.storage.kv.list<BulkAdmissionReservation>({
        prefix: BULK_RESERVATION_PREFIX,
      }),
    ];
  }

  protected _pruneBulkReservationsSync(now: number): void {
    for (const [key, reservation] of this._bulkReservationEntriesSync()) {
      if (reservation.expiresAt <= now) {
        this.ctx.storage.kv.delete(key);
      }
    }
  }

  protected _createBulkCleanupIntentSync(input: {
    ownerId: string;
    keys: string[];
    dueAt: number;
    verifyAt?: number;
    protectAdmissionKey?: string;
    protectGeneration?: number;
    protectDeliveryKey?: string;
    protectEmailId?: string;
    protectPreparationKey?: string;
  }): string | null {
    const keys = [...new Set(input.keys)].slice(0, ATTACHMENT_LIMITS.maxFiles);
    if (keys.length === 0) return null;
    const id = crypto.randomUUID();
    const intent: BulkCleanupIntent = {
      id,
      ownerId: input.ownerId,
      keys,
      dueAt: input.dueAt,
      leaseToken: null,
      leaseExpiresAt: null,
      attempts: 0,
      createdAt: Date.now(),
      ...(input.verifyAt ? { verifyAt: input.verifyAt } : {}),
      ...(input.protectAdmissionKey
        ? { protectAdmissionKey: input.protectAdmissionKey }
        : {}),
      ...(input.protectGeneration !== undefined
        ? { protectGeneration: input.protectGeneration }
        : {}),
      ...(input.protectDeliveryKey
        ? { protectDeliveryKey: input.protectDeliveryKey }
        : {}),
      ...(input.protectEmailId ? { protectEmailId: input.protectEmailId } : {}),
      ...(input.protectPreparationKey
        ? { protectPreparationKey: input.protectPreparationKey }
        : {}),
    };
    this.ctx.storage.kv.put(`${BULK_ATTACHMENT_CLEANUP_PREFIX}${id}`, intent);
    return id;
  }

  protected _markBulkCleanupDueSync(id: string, dueAt: number): void {
    const key = `${BULK_ATTACHMENT_CLEANUP_PREFIX}${id}`;
    const intent = this.ctx.storage.kv.get<BulkCleanupIntent>(key);
    if (!intent) return;
    const next: BulkCleanupIntent = {
      ...intent,
      dueAt,
      leaseToken: null,
      leaseExpiresAt: null,
    };
    delete next.deleteConfirmedAt;
    this.ctx.storage.kv.put(key, next);
  }

  protected _markBulkGenerationCleanupDueSync(jobId: string, dueAt: number): void {
    for (const [, intent] of this._bulkCleanupEntriesSync()) {
      if (!intent.ownerId.startsWith(`${jobId}:generation-`)) continue;
      this._markBulkCleanupDueSync(intent.id, dueAt);
    }
  }

  protected _dropBulkRowsSync(jobId: string): void {
    this.ctx.storage.kv.delete(`bulk:rows:${jobId}`);
    for (const [key] of this.ctx.storage.kv.list({ prefix: `bulk:rows:${jobId}:` })) {
      this.ctx.storage.kv.delete(key);
    }
  }

  protected _abandonBulkRecipientPreparationSync(
    jobId: string,
    cursor: number,
    now: number,
  ): void {
    const key = `${BULK_RECIPIENT_PREPARATION_PREFIX}${jobId}:${cursor}`;
    const preparation = this.ctx.storage.kv.get<BulkRecipientPreparation>(key);
    if (!preparation) return;
    this._markBulkCleanupDueSync(preparation.cleanupIntentId, now);
    this.ctx.storage.kv.delete(key);
  }

  protected _pruneBulkTerminalSync(now: number): void {
    const history =
      this.ctx.storage.kv.get<BulkTerminalEntry[]>(BULK_TERMINAL_HISTORY_KEY) ??
      [];
    const retained: BulkTerminalEntry[] = [];
    for (const entry of history) {
      if (entry.completedAt + BULK_LIMITS.terminalRetentionMs > now) {
        retained.push(entry);
        continue;
      }
      const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${entry.jobId}`);
      if (job?.enqueued) this.ctx.storage.kv.put(`bulk:sent-subject:${entry.jobId}`, job.displaySubject ?? job.subject);
      this.ctx.storage.kv.delete(`bulk:job:${entry.jobId}`);
      this._dropBulkRowsSync(entry.jobId);
      this.ctx.storage.kv.delete(entry.admissionKey);
    }
    this.ctx.storage.kv.put(BULK_TERMINAL_HISTORY_KEY, retained);
  }

  protected _expireBulkPreparationsSync(now: number): void {
    const prior =
      this.ctx.storage.kv.get<BulkActiveEntry[]>(BULK_ACTIVE_KEY) ?? [];
    const active: BulkActiveEntry[] = [];
    for (const entry of prior) {
      const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${entry.jobId}`);
      if (
        !job ||
        job.status === "done" ||
        job.status === "failed" ||
        job.status === "cancelled"
      ) {
        continue;
      }
      if (
        job.status !== "preparing" ||
        now < job.createdAt + BULK_PREPARATION_MAX_AGE_MS
      ) {
        active.push(entry);
        continue;
      }
      const admission = this.ctx.storage.kv.get<BulkAdmissionRecord>(
        entry.admissionKey,
      );
      if (admission?.status === "preparing") {
        const failed = failBulkAdmission(
          admission,
          admission.generation,
          "Bulk job preparation expired. Start a new submission.",
          now,
        );
        if (failed) this.ctx.storage.kv.put(entry.admissionKey, failed);
      }
      const failedJob: BulkJob = {
        ...job,
        status: "failed",
        errors: [
          {
            email: "",
            error: "Bulk job preparation expired. Start a new submission.",
          },
        ],
        updatedAt: now,
      };
      this._putBulkJobSync(failedJob);
      this._dropBulkRowsSync(entry.jobId);
      this._createBulkCleanupIntentSync({
        ownerId: `${entry.jobId}:expired-preparation`,
        keys: job.preparationAttachmentKeys ?? [],
        dueAt: now,
      });
      this._markBulkGenerationCleanupDueSync(entry.jobId, now);
      this._recordBulkTerminalSync(entry.jobId, entry.admissionKey, now);
      console.error("[bulk-send] admission preparation completed", {
        operation: "bulk_admission_prepare",
        mailboxId: job.fromEmail,
        operationId: job.operationId,
        jobId: job.id,
        stage: "preparation_deadline",
        result: "expired",
        errorCode: "preparation_expired",
        retryDecision: "terminal",
        durationMs: now - job.createdAt,
      });
    }
    this.ctx.storage.kv.put(BULK_ACTIVE_KEY, active);
  }

  protected _bulkMaintenanceAtSync(): number | null {
    const candidates: number[] = [];
    for (const [, reservation] of this._bulkReservationEntriesSync()) {
      candidates.push(reservation.expiresAt);
    }
    const cleanupAt = bulkCleanupNextAt(
      this._bulkCleanupEntriesSync().map(([, intent]) => intent),
    );
    if (cleanupAt !== null) candidates.push(cleanupAt);
    const active =
      this.ctx.storage.kv.get<BulkActiveEntry[]>(BULK_ACTIVE_KEY) ?? [];
    for (const entry of active) {
      const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${entry.jobId}`);
      if (job?.status === "preparing") {
        candidates.push(job.createdAt + BULK_PREPARATION_MAX_AGE_MS);
      }
    }
    const queue = this.ctx.storage.kv.get<string[]>(BULK_QUEUE_KEY) ?? [];
    const head = queue[0]
      ? this.ctx.storage.kv.get<BulkJob>(`bulk:job:${queue[0]}`)
      : null;
    if (head?.status === "queued" || head?.status === "running") {
      candidates.push(head.nextEnqueueAt ?? head.createdAt);
    }
    const history =
      this.ctx.storage.kv.get<BulkTerminalEntry[]>(BULK_TERMINAL_HISTORY_KEY) ??
      [];
    for (const entry of history) {
      candidates.push(entry.completedAt + BULK_LIMITS.terminalRetentionMs);
    }
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  protected async _ensureBulkMaintenanceAlarm(): Promise<void> {
    const next = this.ctx.storage.transactionSync(() =>
      this._bulkMaintenanceAtSync(),
    );
    if (next !== null) await this._scheduleAlarmAt(Math.max(Date.now(), next));
  }

  protected async _processBulkAdmissionPreparation(): Promise<boolean> {
    const preparation = this.ctx.storage.transactionSync(() => {
      const active =
        this.ctx.storage.kv.get<BulkActiveEntry[]>(BULK_ACTIVE_KEY) ?? [];
      for (const entry of active) {
        const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${entry.jobId}`);
        const admission = this.ctx.storage.kv.get<BulkAdmissionRecord>(
          entry.admissionKey,
        );
        if (
          job?.status === "preparing" &&
          admission?.status === "preparing" &&
          job.preparationGeneration === admission.generation
        ) {
          return { entry, job, admission };
        }
      }
      return null;
    });
    if (!preparation) return false;

    const startedAt = Date.now();
    const { entry, job, admission } = preparation;
    const attachments: BulkAttachment[] = [];
    try {
      const staged: Array<{
        bytes: ArrayBuffer;
        filename: string;
        type: string;
        size: number;
		acceptedContentSha256: string;
      }> = [];
      for (const sourceKey of job.preparationAttachmentKeys ?? []) {
        const object = await this.env.BUCKET.get(sourceKey);
        if (!object) {
          throw new Error("missing_bulk_upload");
        }
        const metadata = object.customMetadata ?? {};
		if (!/^[a-f0-9]{64}$/.test(metadata.contentSha256 ?? "")) {
			throw new Error("invalid_bulk_attachment_identity");
		}
        staged.push({
          bytes: await object.arrayBuffer(),
          filename: (metadata.filename || "untitled").replace(
            /[\/\\:*?"<>|\x00-\x1f]/g,
            "_",
          ),
          type:
            metadata.type ||
            object.httpMetadata?.contentType ||
            "application/octet-stream",
          size: object.size,
		  acceptedContentSha256: metadata.contentSha256!,
        });
      }
      const setError = validateAttachmentSet(
        staged.map((attachment) => ({
          filename: attachment.filename,
          size: attachment.size,
        })),
      );
      if (setError) throw new Error("invalid_bulk_attachment_set");

      // This is the sole R2 writer for admission copies. Durable Object alarm
      // invocations have a 15-minute hard wall-time limit, so the later
      // 20-minute deletion verification cannot race an unbounded HTTP writer.
      // https://developers.cloudflare.com/workers/platform/limits/#wall-time-limits-by-invocation-type
      for (const [index, attachment] of staged.entries()) {
        const key = bulkAttachmentPreparationKey(
          job.id,
          admission.generation,
          index,
        );
        const digest = await attachmentSha256(attachment.bytes);
		if (digest.hex !== attachment.acceptedContentSha256) {
			throw new Error("bulk_attachment_content_changed");
		}
        await this.env.BUCKET.put(key, attachment.bytes, {
          httpMetadata: { contentType: attachment.type },
          customMetadata: { contentSha256: digest.hex },
          sha256: digest.binary,
        });
        attachments.push({
          key,
          filename: attachment.filename,
          type: attachment.type,
          size: attachment.size,
          contentSha256: digest.hex,
        });
      }
    } catch (error) {
      const failedAt = Date.now();
      const missing =
        error instanceof Error && error.message === "missing_bulk_upload";
      const publicError = missing
        ? "An attachment upload was not found or has expired. Re-attach and try again."
        : "Bulk attachments could not be prepared. Re-attach them and try again.";
      const committed = this.ctx.storage.transactionSync(() => {
        const current = this.ctx.storage.kv.get<BulkAdmissionRecord>(
          entry.admissionKey,
        );
        if (!current) return false;
        const failed = failBulkAdmission(
          current,
          admission.generation,
          publicError,
          failedAt,
        );
        if (!failed) return false;
        this.ctx.storage.kv.put(entry.admissionKey, failed);
        this._putBulkJobSync({
          ...job,
          status: "failed",
          errors: [{ email: "", error: publicError }],
          updatedAt: failedAt,
        });
        this._dropBulkRowsSync(job.id);
        this._createBulkCleanupIntentSync({
          ownerId: `${job.id}:failed-preparation`,
          keys: job.preparationAttachmentKeys ?? [],
          dueAt: failedAt + BULK_PREPARATION_MAX_AGE_MS,
        });
        if (job.preparationCleanupIntentId) {
          this._markBulkCleanupDueSync(
            job.preparationCleanupIntentId,
            failedAt,
          );
        }
        this._removeBulkActiveSync(job.id);
        this._recordBulkTerminalSync(job.id, entry.admissionKey, failedAt);
        return true;
      });
      console.error("[bulk-send] admission preparation completed", {
        operation: "bulk_admission_prepare",
        mailboxId: job.fromEmail,
        operationId: job.operationId,
        jobId: job.id,
        stage: "r2_generation_copy",
        result: committed ? "failed" : "fence_lost",
        errorCode: missing ? "missing_upload" : "r2_or_validation_failure",
        errorName: error instanceof Error ? error.name : "UnknownError",
        durationMs: failedAt - startedAt,
        retryDecision: "terminal",
      });
      await this._ensureBulkMaintenanceAlarm();
      await this._scheduleAlarmAt(Date.now() + 100);
      return true;
    }

    const committedAt = Date.now();
    const committed = this.ctx.storage.transactionSync(() => {
      const currentAdmission = this.ctx.storage.kv.get<BulkAdmissionRecord>(
        entry.admissionKey,
      );
      const currentJob = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${job.id}`);
      if (!currentAdmission || !currentJob) return false;
      const nextAdmission = completeBulkAdmission(
        currentAdmission,
        admission.generation,
        committedAt,
      );
      if (!nextAdmission || currentJob.status !== "preparing") return false;
      const queuedJob: BulkJob = {
        ...currentJob,
        status: "queued",
        updatedAt: committedAt,
        nextEnqueueAt: committedAt + 100,
        attachments: attachments.length > 0 ? attachments : undefined,
      };
      delete queuedJob.preparationCleanupIntentId;
      delete queuedJob.preparationGeneration;
      const queue = this.ctx.storage.kv.get<string[]>(BULK_QUEUE_KEY) ?? [];
      this._putBulkJobSync(queuedJob);
      this.ctx.storage.kv.put(
        BULK_QUEUE_KEY,
        ensureBulkQueueMembership(queue, job.id),
      );
      this.ctx.storage.kv.put(entry.admissionKey, nextAdmission);
      this._createBulkCleanupIntentSync({
        ownerId: `${job.id}:staging`,
        keys: currentJob.preparationAttachmentKeys ?? [],
        dueAt: committedAt + BULK_PREPARATION_MAX_AGE_MS,
      });
      return true;
    });
    if (!committed && job.preparationCleanupIntentId) {
      this.ctx.storage.transactionSync(() =>
        this._markBulkCleanupDueSync(
          job.preparationCleanupIntentId!,
          committedAt,
        ),
      );
    }
    console.info("[bulk-send] admission preparation completed", {
      operation: "bulk_admission_prepare",
      mailboxId: job.fromEmail,
      operationId: job.operationId,
      jobId: job.id,
      stage: "r2_generation_copy",
      result: committed ? "success" : "fence_lost",
      durationMs: committedAt - startedAt,
      retryDecision: committed ? "queue" : "cleanup",
    });
    await this._ensureBulkMaintenanceAlarm();
    await this._scheduleAlarmAt(Date.now() + 100);
    return true;
  }

  /**
   * Enqueue a bulk-send job: validate the template against the CSV columns,
   * persist recipients + template, and kick the alarm. The alarm sends one
   * message per tick, independent of how many recipients the job has
   * stays well within per-invocation Worker limits and survives restarts.
   */
  async reserveBulkOperation(input: {
    operationId: string;
    actorUserId: string;
    fingerprint: string;
    total: number;
  }): Promise<BulkReservationResult> {
    if (
      !BULK_OPERATION_ID_PATTERN.test(input.operationId) ||
      typeof input.actorUserId !== "string" ||
      input.actorUserId.length === 0 ||
      input.actorUserId.length > BULK_LIMITS.actorIdChars ||
      !/^[0-9a-f]{64}$/.test(input.fingerprint) ||
      !Number.isInteger(input.total) ||
      input.total < 1
    ) {
      return { status: "forbidden" };
    }

    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      this._pruneBulkReservationsSync(now);
      const reservationKey = `${BULK_RESERVATION_PREFIX}${input.operationId}`;
      const existingReservation =
        this.ctx.storage.kv.get<BulkAdmissionReservation>(reservationKey) ??
        null;
      const existingAdmission =
        this.ctx.storage.kv.get<BulkAdmissionRecord>(
          `bulk:admission:${input.operationId}`,
        ) ?? null;
      const planned = planBulkAdmissionReservation({
        existingReservation,
        existingAdmission,
        ...input,
        now,
      });
      if (planned.status !== "reserved" || planned.replayed) return planned;
      const reservations = this._bulkReservationEntriesSync();
      const activeReservations = reservations.filter(
        ([, reservation]) => reservation.expiresAt > now,
      );
      const actorActiveReservations = activeReservations.filter(
        ([, reservation]) => reservation.actorUserId === input.actorUserId,
      );
      if (reservations.length >= BULK_LIMITS.maxReservationRecords) {
        const retryAt = Math.min(
          ...reservations.map(([, reservation]) => reservation.expiresAt),
        );
        return {
          status: "capacity" as const,
          retryAt: Number.isFinite(retryAt) ? retryAt : now + 60_000,
        };
      }
      if (activeReservations.length >= BULK_LIMITS.maxPendingReservations) {
        const retryAt = Math.min(
          ...activeReservations.map(([, reservation]) => reservation.expiresAt),
        );
        return {
          status: "capacity" as const,
          retryAt: Number.isFinite(retryAt) ? retryAt : now + 60_000,
        };
      }
      if (
        actorActiveReservations.length >=
        BULK_LIMITS.maxPendingReservationsPerActor
      ) {
        const retryAt = Math.min(
          ...actorActiveReservations.map(
            ([, reservation]) => reservation.expiresAt,
          ),
        );
        return {
          status: "capacity" as const,
          retryAt: Number.isFinite(retryAt) ? retryAt : now + 60_000,
        };
      }
      this.ctx.storage.kv.put(reservationKey, planned.record);
      return planned;
    });
    await this._ensureBulkMaintenanceAlarm();
    return result;
  }

  async cancelBulkReservation(operationId: string, actorUserId: string) {
    if (
      !BULK_OPERATION_ID_PATTERN.test(operationId) ||
      typeof actorUserId !== "string" ||
      actorUserId.length === 0 ||
      actorUserId.length > BULK_LIMITS.actorIdChars
    ) {
      return { status: "forbidden" as const };
    }
    const now = Date.now();
    const result = this.ctx.storage.transactionSync(() => {
      const admission = this.ctx.storage.kv.get<BulkAdmissionRecord>(
        `bulk:admission:${operationId}`,
      );
      if (admission) {
        if (admission.actorUserId !== actorUserId) {
          return { status: "forbidden" as const };
        }
        return {
          status: "admitted" as const,
          jobId: admission.jobId,
          total: admission.total,
          admissionStatus: admission.status,
        };
      }
      const key = `${BULK_RESERVATION_PREFIX}${operationId}`;
      const reservation =
        this.ctx.storage.kv.get<BulkAdmissionReservation>(key);
      if (!reservation) return { status: "missing" as const };
      if (reservation.actorUserId !== actorUserId) {
        return { status: "forbidden" as const };
      }
      if (reservation.expiresAt <= now) {
        return { status: "expired" as const };
      }
      this.ctx.storage.kv.delete(key);
      return { status: "cancelled" as const };
    });
    await this._ensureBulkMaintenanceAlarm();
    return result;
  }
}
