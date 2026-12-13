import { or, sql } from "drizzle-orm";
import { attachmentKey, attachmentKeyPrefix, uploadKey } from "../lib/attachments";
import { safeAttachmentStorageFilename } from "../../shared/attachment-filename.ts";
import { isCanonicalAttachmentUploadId } from "../lib/attachment-upload-id.ts";
import { ATTACHMENT_LIMITS } from "../../shared/attachments";
import { type OutboundDeliveryStatus } from "../lib/outbound-delivery-contract";
import { type PendingOutboundAttachment } from "./outbound-storage";
import { bulkEtaAt, sesSendRate } from "../lib/bulk-pace.ts";
import { bulkAdmissionFingerprint, bulkAttachmentPreparationKey, bulkPersonalizedHtmlValidationError, BULK_JOB_ID_PATTERN, BULK_OPERATION_ID_PATTERN, BULK_LIMITS, BULK_PREPARATION_MAX_AGE_MS, BULK_STALE_WRITER_VERIFY_MS, ensureBulkQueueMembership, planBulkAdmissionClaim, type BulkAdmissionRecord, type BulkAdmissionReservation, type BulkEnqueueResult } from "../lib/bulk-job-admission.ts";
import { BULK_QUEUE_KEY, BULK_ACTIVE_KEY, BULK_ROW_CHUNK, BULK_RESERVATION_PREFIX, BULK_ATTACHMENT_CLEANUP_PREFIX, BULK_RECIPIENT_PREPARATION_PREFIX, SAFE_BULK_ERRORS, type BulkRecipient, type BulkJob, type BulkActiveEntry, type BulkRecipientPreparation, type BulkJobProgress } from "./mailbox-support.ts";
import { MailboxBulk } from "./mailbox-bulk.ts";

export abstract class MailboxBulkJobs extends MailboxBulk {
  async enqueueBulkJob(input: {
    operationId: string;
    actorUserId: string;
    fromEmail: string;
    fromName: string;
    subject: string;
    displaySubject?: string;
    html?: string;
    text?: string;
    recipients: BulkRecipient[];
    attachmentUploadIds?: string[];
  }): Promise<BulkEnqueueResult> {
    if (
      typeof input.operationId !== "string" ||
      typeof input.actorUserId !== "string" ||
      typeof input.fromEmail !== "string" ||
      typeof input.fromName !== "string" ||
      typeof input.subject !== "string" ||
      (input.displaySubject !== undefined && (typeof input.displaySubject !== "string" || !input.displaySubject.trim() || input.displaySubject.length > BULK_LIMITS.subjectChars)) ||
      (input.html !== undefined && typeof input.html !== "string") ||
      (input.text !== undefined && typeof input.text !== "string") ||
      !Array.isArray(input.recipients) ||
      (input.attachmentUploadIds !== undefined &&
        !Array.isArray(input.attachmentUploadIds))
    ) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Bulk request is invalid.",
      };
    }
    const recipients = input.recipients;
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (
      input.actorUserId.length === 0 ||
      input.actorUserId.length > BULK_LIMITS.actorIdChars ||
      input.fromEmail.length === 0 ||
      input.fromEmail.length > BULK_LIMITS.emailChars ||
      input.fromName.length > BULK_LIMITS.fromNameChars
    ) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Bulk sender context is invalid.",
      };
    }
    if (!uuid.test(input.operationId)) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Bulk operation identity is invalid.",
      };
    }
    if (recipients.length === 0) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "No recipients provided.",
      };
    }
    if (
      !input.subject.trim() ||
      input.subject.length > BULK_LIMITS.subjectChars
    ) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Subject is required.",
      };
    }
    if (
      (!input.html && !input.text) ||
      (input.html?.length ?? 0) > BULK_LIMITS.bodyChars ||
      (input.text?.length ?? 0) > BULK_LIMITS.bodyChars
    ) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Email body is required.",
      };
    }
    const htmlError = bulkPersonalizedHtmlValidationError(
      input.html,
      recipients,
    );
    if (htmlError) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: htmlError,
      };
    }
    if ((input.attachmentUploadIds?.length ?? 0) > ATTACHMENT_LIMITS.maxFiles) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: `Too many attachments: max ${ATTACHMENT_LIMITS.maxFiles}.`,
      };
    }
    if (
      (input.attachmentUploadIds ?? []).some(
        (uploadId) =>
          typeof uploadId !== "string" ||
          !isCanonicalAttachmentUploadId(uploadId),
      )
    ) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Attachment upload identity is invalid.",
      };
    }

    for (const r of recipients) {
      if (!r || typeof r !== "object" || Array.isArray(r)) {
        return {
          status: "rejected",
          code: "invalid_bulk_request",
          error: "Recipient rows are invalid.",
        };
      }
      const entries = Object.entries(r);
      if (
        entries.length === 0 ||
        entries.length > BULK_LIMITS.maxColumns ||
        entries.some(
          ([key, value]) =>
            key.length === 0 ||
            key.length > BULK_LIMITS.columnNameChars ||
            typeof value !== "string" ||
            value.length > BULK_LIMITS.recipientValueChars,
        )
      ) {
        return {
          status: "rejected",
          code: "invalid_bulk_request",
          error: "Recipient columns exceed the bulk request limits.",
        };
      }
      if (
        !r.email ||
        r.email.length > BULK_LIMITS.emailChars ||
        !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(r.email)
      ) {
        return {
          status: "rejected",
          code: "invalid_bulk_request",
          error: "Every recipient row needs a valid 'email' column.",
        };
      }
    }
    // Every {{var}} in the template must exist as a column in the CSV.
    const vars = new Set<string>([
      ...this._extractVars(input.subject),
      ...this._extractVars(input.html ?? ""),
      ...this._extractVars(input.text ?? ""),
    ]);
    const columns = new Set(Object.keys(recipients[0]));
    const missing = [...vars].filter((v) => !columns.has(v));
    if (missing.length > 0) {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: `Template uses columns not in the CSV: ${missing.join(", ")}`,
      };
    }

    const fingerprint = await bulkAdmissionFingerprint({
      actorUserId: input.actorUserId,
      subject: input.subject,
      displaySubject: input.displaySubject,
      html: input.html,
      text: input.text,
      recipients,
      attachmentUploadIds: input.attachmentUploadIds,
    });
    const admissionKey = `bulk:admission:${input.operationId}`;
    const now = Date.now();
    // Cloudflare's Durable Objects rules warn that input gates do not protect
    // across R2 I/O. Claim in one local storage transaction before touching R2,
    // then fence the later commit by generation.
    // https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/
    const claimResult = this.ctx.storage.transactionSync(() => {
      const active =
        this.ctx.storage.kv.get<BulkActiveEntry[]>(BULK_ACTIVE_KEY) ?? [];
      const existingAdmission =
        this.ctx.storage.kv.get<BulkAdmissionRecord>(admissionKey) ?? null;
      if (!existingAdmission) {
        const reservation = this.ctx.storage.kv.get<BulkAdmissionReservation>(
          `${BULK_RESERVATION_PREFIX}${input.operationId}`,
        );
        if (
          !reservation ||
          reservation.actorUserId !== input.actorUserId ||
          reservation.fingerprint !== fingerprint ||
          reservation.total !== recipients.length ||
          reservation.expiresAt <= now
        ) {
          return { status: "reservation_invalid" as const };
        }

      }

      const planned = planBulkAdmissionClaim({
        existing: existingAdmission,
        operationId: input.operationId,
        actorUserId: input.actorUserId,
        fingerprint,
        total: recipients.length,
        now,
        createJobId: () => `job_${crypto.randomUUID()}`,
      });
      let generationCleanupIntentId: string | null = null;
      if (planned.status === "claimed") {
        this._markBulkGenerationCleanupDueSync(planned.record.jobId, now);
        this.ctx.storage.kv.put(admissionKey, planned.record);
        this.ctx.storage.kv.delete(
          `${BULK_RESERVATION_PREFIX}${input.operationId}`,
        );
        const existingJob = this.ctx.storage.kv.get<BulkJob>(
          `bulk:job:${planned.record.jobId}`,
        );
        this.ctx.storage.kv.put(`bulk:job:${planned.record.jobId}`, {
          ...(existingJob ?? {
            id: planned.record.jobId,
            operationId: input.operationId,
            actorUserId: input.actorUserId,
            fromEmail: input.fromEmail.toLowerCase(),
            fromName: input.fromName,
            subject: input.subject,
            displaySubject: input.displaySubject,
            html: input.html,
            text: input.text,
            total: recipients.length,
            enqueued: 0,
            failed: 0,
            cursor: 0,
            errors: [],
            createdAt: planned.record.createdAt,
          }),
          status: "preparing",
          preparationAttachmentKeys: (input.attachmentUploadIds ?? []).map(
            (uploadId) => uploadKey(input.fromEmail, uploadId),
          ),
          updatedAt: now,
        } satisfies BulkJob);
        const generationKeys = (input.attachmentUploadIds ?? []).map(
          (_uploadId, index) =>
            bulkAttachmentPreparationKey(
              planned.record.jobId,
              planned.record.generation,
              index,
            ),
        );
        generationCleanupIntentId = this._createBulkCleanupIntentSync({
          ownerId: `${planned.record.jobId}:generation-${planned.record.generation}`,
          keys: generationKeys,
          dueAt: planned.record.createdAt + BULK_PREPARATION_MAX_AGE_MS,
          verifyAt: planned.record.createdAt + BULK_STALE_WRITER_VERIFY_MS,
          protectAdmissionKey: admissionKey,
          protectGeneration: planned.record.generation,
        });
        const preparingJob = this.ctx.storage.kv.get<BulkJob>(
          `bulk:job:${planned.record.jobId}`,
        );
        if (preparingJob) {
          this.ctx.storage.kv.put(`bulk:job:${planned.record.jobId}`, {
            ...preparingJob,
            preparationCleanupIntentId: generationCleanupIntentId,
            preparationGeneration: planned.record.generation,
          });
        }
        for (let offset = 0; offset < recipients.length; offset += BULK_ROW_CHUNK) {
          this.ctx.storage.kv.put(
            `bulk:rows:${planned.record.jobId}:${offset / BULK_ROW_CHUNK}`,
            recipients.slice(offset, offset + BULK_ROW_CHUNK),
          );
        }
        if (!active.some((entry) => entry.jobId === planned.record.jobId)) {
          active.push({
            jobId: planned.record.jobId,
            admissionKey,
            total: recipients.length,
            createdAt: planned.record.createdAt,
          });
        }
      }
      this.ctx.storage.kv.put(BULK_ACTIVE_KEY, active);
      return {
        status: "claim" as const,
        claim: planned,
      };
    });
    await this._ensureBulkMaintenanceAlarm();
    if (claimResult.status === "reservation_invalid") {
      return {
        status: "rejected",
        code: "bulk_reservation_expired",
        error:
          "This bulk operation reservation is unavailable or expired. Start a new submission.",
      };
    }
    const claim = claimResult.claim;
    if (claim.status === "forbidden") {
      return {
        status: "rejected",
        code: "invalid_bulk_request",
        error: "Bulk operation identity is unavailable.",
      };
    }

    if (claim.status === "conflict") {
      return {
        status: "conflict",
        jobId: claim.record.jobId,
        total: claim.record.total,
      };
    }
    if (claim.status === "failed") {
      return {
        status: "rejected",
        code: "bulk_admission_failed",
        error: claim.record.error ?? "Bulk job could not be prepared.",
        jobId: claim.record.jobId,
      };
    }
    if (claim.status === "preparing") {
      await this._scheduleAlarmAt(Date.now() + 100);
      return {
        status: "accepted",
        jobId: claim.record.jobId,
        total: claim.record.total,
        replayed: true,
        admissionStatus: "preparing",
      };
    }
    if (claim.status === "replay") {
      if (this._repairBulkQueueMembership(claim.record.jobId)) {
        await this._scheduleAlarmAt(Date.now() + 100);
      }
      return {
        status: "accepted",
        jobId: claim.record.jobId,
        total: claim.record.total,
        replayed: true,
        admissionStatus: "queued",
      };
    }
    await this._scheduleAlarmAt(Date.now() + 100);
    return {
      status: "accepted",
      jobId: claim.record.jobId,
      total: recipients.length,
      replayed: false,
      admissionStatus: "preparing",
    };
  }

  /** Where each copy of a send to many people stands, counted from the outbox. */
  protected _bulkTally(jobId: string, job: BulkJob | undefined) {
    const tally = [...this.ctx.storage.sql.exec<{ status: string; count: number; lastSentAt: string | null }>(
      `SELECT status, COUNT(*) AS count, MAX(sent_at) AS lastSentAt FROM outbound_deliveries
       WHERE kind = 'bulk' AND idempotency_key GLOB ? GROUP BY status`,
      `bulk:${jobId}:*`,
    )];
    const statuses = new Map(tally.map(({ status, count }) => [status, count]));
    const count = (status: string) => statuses.get(status) ?? 0;
    const recorded = [...statuses.values()].reduce((sum, size) => sum + size, 0);
    const failed = (job?.failed ?? 0) + count("failed") + count("bounced") + count("cancelled");
    const sent = count("sent");
    const unconfirmed = count("unknown");
    const terminal = !job || job.status === "cancelled" || job.status === "failed";
    const queued = terminal ? count("queued") + count("sending") + count("retrying") : Math.max(0, job.total - sent - failed - unconfirmed);
    return { tally, recorded, failed, sent, unconfirmed, terminal, queued };
  }

  async getBulkJob(jobId: string, page = 1): Promise<BulkJobProgress | null> {
    if (!BULK_JOB_ID_PATTERN.test(jobId)) return null;
    const job = await this.ctx.storage.get<BulkJob>(`bulk:job:${jobId}`);
    const prefix = `bulk:${jobId}:`;
    const { tally, recorded, failed, sent, unconfirmed, terminal, queued } = this._bulkTally(jobId, job);
    if (!job && recorded === 0) return null;
    const now = Date.now();
    const pausedUntil = this.ctx.storage.kv.get<number>("ses:paused-until") ?? 0;
    // Campaigns ahead of this one in the mailbox's queue go first, at the same rate.
    const queue = this.ctx.storage.kv.get<string[]>(BULK_QUEUE_KEY) ?? [];
    const position = queue.indexOf(jobId);
    const ahead = queue.slice(0, position < 0 ? queue.length : position).reduce((sum, id) => {
      const other = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${id}`);
      return sum + (other ? Math.max(0, other.total - other.cursor) : 0);
    }, 0);
    const lastSentAt = tally.find((row) => row.status === "sent")?.lastSentAt ?? null;
    const retryable = [...this.ctx.storage.sql.exec<{ id: string; email: string }>(
      `SELECT d.id, e.recipient AS email FROM outbound_deliveries d
       JOIN emails e ON e.id = d.email_id
       WHERE d.kind = 'bulk' AND d.idempotency_key GLOB ? AND d.status = 'failed'
       ORDER BY d.id LIMIT 50`,
      prefix + "*",
    )];
    // A sent copy whose conversation has mail back from them since reads as replied.
    const repliedSql = `d.status = 'sent' AND EXISTS (SELECT 1 FROM emails r WHERE r.thread_id = e.thread_id
      AND r.folder_id IN ('inbox', 'archive', 'snoozed') AND r.date > e.date)`;
    const recipients = [...this.ctx.storage.sql.exec<{ emailId: string; email: string; status: "replied" | OutboundDeliveryStatus }>(
      `SELECT d.email_id AS emailId, e.recipient AS email, CASE WHEN ${repliedSql} THEN 'replied' ELSE d.status END AS status
       FROM outbound_deliveries d JOIN emails e ON e.id = d.email_id
       WHERE d.kind = 'bulk' AND d.idempotency_key GLOB ?
       ORDER BY length(d.idempotency_key), d.idempotency_key LIMIT 25 OFFSET ?`,
      prefix + "*", (page - 1) * 25,
    )];
    const replied = this.ctx.storage.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM outbound_deliveries d JOIN emails e ON e.id = d.email_id
       WHERE d.kind = 'bulk' AND d.idempotency_key GLOB ? AND ${repliedSql}`,
      prefix + "*",
    ).one().count;
    return {
      id: jobId,
      recipients,
      status: queued > 0 && (!job || job.status === "done") ? "running" : job?.status ?? "done",
      sent, replied, queued, unconfirmed, retryable,
      ratePerSecond: sesSendRate(this.env),
      etaAt: queued > 0 && !terminal ? new Date(bulkEtaAt(ahead + queued, sesSendRate(this.env), now, pausedUntil)).toISOString() : null,
      pausedUntil: pausedUntil > now ? new Date(pausedUntil).toISOString() : null,
      finishedAt: queued === 0 ? lastSentAt : null,
      total: job?.total ?? recorded,
      enqueued: job?.enqueued ?? recorded,
      failed,
      cursor: job?.cursor ?? recorded,
      createdAt: job?.createdAt ?? 0,
      updatedAt: job?.updatedAt ?? 0,
      errorCount: job?.errors.length ?? 0,
      errorsTruncated: job ? job.failed > job.errors.length : false,
      errors: (job?.errors ?? [])
        .slice(0, 100)
        .map((error) => ({
          email: error.email.slice(0, BULK_LIMITS.emailChars),
          error: SAFE_BULK_ERRORS.has(error.error)
            ? error.error
            : "Recipient could not be queued.",
        })),
    };
  }

  async getBulkJobByOperation(operationId: string, actorUserId: string) {
    if (
      !BULK_OPERATION_ID_PATTERN.test(operationId) ||
      typeof actorUserId !== "string" ||
      actorUserId.length === 0 ||
      actorUserId.length > BULK_LIMITS.actorIdChars
    ) {
      return null;
    }
    const recovered = this.ctx.storage.transactionSync(() => {
      const admission = this.ctx.storage.kv.get<BulkAdmissionRecord>(
        `bulk:admission:${operationId}`,
      );
      if (admission) {
        if (admission.actorUserId !== actorUserId) return null;
        const job = this.ctx.storage.kv.get<BulkJob>(
          `bulk:job:${admission.jobId}`,
        );
        if (job && job.actorUserId !== actorUserId) return null;
        return {
          state: "admitted" as const,
          jobId: admission.jobId,
          total: admission.total,
          admissionStatus: admission.status,
          jobStatus: job?.status ?? null,
        };
      }
      const reservation = this.ctx.storage.kv.get<BulkAdmissionReservation>(
        `${BULK_RESERVATION_PREFIX}${operationId}`,
      );
      if (!reservation || reservation.actorUserId !== actorUserId) return null;
      if (reservation.expiresAt <= Date.now()) {
        return { state: "expired" as const };
      }
      return {
        state: "reserved" as const,
        expiresAt: reservation.expiresAt,
      };
    });
    if (!recovered) return null;
    await this._ensureBulkMaintenanceAlarm();
    if (recovered.state === "admitted") {
      if (
        recovered.jobStatus === "queued" ||
        recovered.jobStatus === "running"
      ) {
        this._repairBulkQueueMembership(recovered.jobId);
        await this._scheduleAlarmAt(Date.now() + 100);
      } else if (recovered.jobStatus === "preparing") {
        await this._scheduleAlarmAt(Date.now() + 100);
      }
      const { jobStatus: _jobStatus, ...projection } = recovered;
      return projection;
    }
    return recovered;
  }

  protected _repairBulkQueueMembership(jobId: string): boolean {
    return this.ctx.storage.transactionSync(() => {
      const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${jobId}`);
      if (!job || (job.status !== "queued" && job.status !== "running")) {
        return false;
      }
      const queue = this.ctx.storage.kv.get<string[]>(BULK_QUEUE_KEY) ?? [];
      this.ctx.storage.kv.put(
        BULK_QUEUE_KEY,
        ensureBulkQueueMembership(queue, jobId),
      );
      return true;
    });
  }

  protected _bulkRecipientPreparationKey(jobId: string, cursor: number): string {
    return `${BULK_RECIPIENT_PREPARATION_PREFIX}${jobId}:${cursor}`;
  }

  protected _createBulkRecipientPreparationSync(
    job: BulkJob,
    messageId: string,
  ): BulkRecipientPreparation | null {
    if (!job.attachments?.length) return null;
    const key = this._bulkRecipientPreparationKey(job.id, job.cursor);
    const existing = this.ctx.storage.kv.get<BulkRecipientPreparation>(key);
    if (existing) return existing;
    const attachments = job.attachments.map((attachment, index) => {
      const id = `bulk_attachment_${index}_${crypto.randomUUID()}`;
      return {
        id,
        email_id: messageId,
        filename: safeAttachmentStorageFilename(
          attachment.filename,
          attachmentKeyPrefix(messageId, id),
        ),
        mimetype: attachment.type,
        size: attachment.size,
        disposition: "attachment",
        content_sha256: attachment.contentSha256,
      } satisfies PendingOutboundAttachment;
    });
    const keys = attachments.map((attachment) =>
      attachmentKey(messageId, attachment.id, attachment.filename),
    );
    const idempotencyKey = `bulk:${job.id}:${job.cursor}`;
    const cleanupIntentId = this._createBulkCleanupIntentSync({
      ownerId: `${job.id}:recipient-${job.cursor}`,
      keys,
      dueAt: Date.now() + BULK_LIMITS.recipientCleanupDelayMs,
      protectDeliveryKey: idempotencyKey,
      protectEmailId: messageId,
      protectPreparationKey: key,
    });
    if (!cleanupIntentId) return null;
    const preparation: BulkRecipientPreparation = {
      jobId: job.id,
      cursor: job.cursor,
      idempotencyKey,
      messageId,
      attachments,
      keys,
      cleanupIntentId,
      createdAt: Date.now(),
    };
    this.ctx.storage.kv.put(key, preparation);
    return preparation;
  }

  protected _finishBulkRecipientPreparationSync(
    preparation: BulkRecipientPreparation,
    committedToEmailId: string | null,
  ): void {
    const preparationKey = this._bulkRecipientPreparationKey(
      preparation.jobId,
      preparation.cursor,
    );
    if (committedToEmailId === preparation.messageId) {
      this.ctx.storage.kv.delete(
        `${BULK_ATTACHMENT_CLEANUP_PREFIX}${preparation.cleanupIntentId}`,
      );
    } else {
      this._markBulkCleanupDueSync(preparation.cleanupIntentId, Date.now());
    }
    this.ctx.storage.kv.delete(preparationKey);
  }
}
