import { and, or, type SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { type StoredEmailBodyObject } from "../lib/inbound-projection-contract.ts";
import { ATTACHMENT_LIMITS } from "../../shared/attachments";
import { type PushPayload } from "../lib/push/types";
import { type OutboundDeliveryStatus } from "../lib/outbound-delivery-contract";
import { type PendingOutboundAttachment } from "./outbound-storage";
import { type RecipientMemoryOrigin } from "../../shared/recipient-suggestions.ts";


export class OutboundAttachmentIntegrityError extends Error {
  constructor(
    readonly code:
      | "snapshot_missing"
      | "attachment_missing"
      | "attachment_metadata_mismatch"
      | "attachment_size_mismatch"
      | "attachment_integrity_unverifiable"
      | "attachment_content_mismatch",
  ) {
    super(code);
    this.name = "OutboundAttachmentIntegrityError";
  }
}

export const MAILBOX_ID_KEY = "mailbox-id";

/** The pause between two prepared replies, so a mailbox catching up on several leaves room for its person. */
export const PREPARED_REPLY_GAP_MS = 1_000;

export const ALLOWED_SORT_COLUMNS = [
  "id",
  "subject",
  "sender",
  "recipient",
  "date",
  "read",
] as const;

/** The soonest of several alarm times, ignoring the ones that are not set. */
export function earliestMailboxAlarm(candidates: Array<number | null | undefined>): number | null {
  const times = candidates.filter((candidate): candidate is number => Number.isFinite(candidate) && candidate! >= 0);
  return times.length ? Math.min(...times) : null;
}

/** One command acts on at most this many conversations; a larger selection is sent in parts under one batch. */

/** How soon the alarm re-runs after a lane failed. */
export const ALARM_LANE_RETRY_MS = 10_000;

/** A presence heartbeat holds for this long; the client beats with each feed call. */
export const PRESENCE_TTL_MS = 45_000;

export const SEMANTIC_SCHEDULER_MAILBOX_KEY = "semantic:index:mailbox";
export const SEMANTIC_SCHEDULER_FAILURES_KEY = "semantic:index:failures";
export const SEMANTIC_SCHEDULER_MAX_FAILURES = 5;

export function semanticSchedulerErrorCode(error: unknown): string {
  const name = error instanceof Error ? error.name : "unknown";
  return `scheduler_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`.slice(
    0,
    64,
  );
}

export type SortColumn = (typeof ALLOWED_SORT_COLUMNS)[number];

/**
 * Map SortColumn string names to Drizzle column references for safe
 * ORDER BY construction (no string interpolation into SQL).
 */
export const SORT_COLUMN_MAP = {
  id: schema.emails.id,
  subject: schema.emails.subject,
  sender: schema.emails.sender,
  recipient: schema.emails.recipient,
  date: schema.emails.date,
  read: schema.emails.read,
} satisfies Record<
  SortColumn,
  (typeof schema.emails)[keyof typeof schema.emails]
>;

export interface GetEmailsOptions {
  folder?: string;
  thread_id?: string;
  page?: number;
  limit?: number;
  sortColumn?: SortColumn;
  sortDirection?: "ASC" | "DESC";
  /** The reader's user id: the Drafts list leaves out drafts other people are writing. */
  viewer?: string;
}

export interface EmailData {
  id: string;
  subject: string;
  sender: string;
  sender_name?: string | null;
  recipient: string;
  cc?: string | null;
  bcc?: string | null;
  date: string;
  body: string;
  read?: boolean;
  in_reply_to?: string | null;
  email_references?: string | null;
  thread_id?: string | null;
  message_id?: string | null;
  raw_headers?: string | null;
  recipient_memory_origin?: RecipientMemoryOrigin | null;
  automation_trigger?: "live_inbound";
  push_notification?: PushPayload;
}

export interface AttachmentData {
  id: string;
  email_id: string;
  filename: string;
  mimetype: string;
  size: number;
  content_id?: string | null;
  disposition?: string | null;
  r2_key?: string | null;
}

export type EmailDeletionArtifacts = {
  attachments: Array<{
    id: string;
    email_id: string;
    filename: string;
    r2_key: string | null;
  }>;
  bodyObjects: StoredEmailBodyObject[];
};

// ── Bulk send (mail merge, F-06) ───────────────────────────────────

export const ATTACHMENT_CLEANUP_QUEUE_KEY = "attachment-cleanup:queue";
export const DRAFT_SAVE_REPLAY_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const DRAFT_SAVE_PRUNE_BATCH = 100;
export const DRAFT_SAVE_EXPIRY_SWEEP_BATCH = 100;
export const DRAFT_SAVE_CLEANUP_INITIAL_DELAY_MS = 5 * 60_000;
export const DRAFT_SAVE_CLEANUP_MAX_DELAY_MS = 24 * 60 * 60_000;

export type DraftSaveDestinationPlan =
  | { ok: true; keys: string[] }
  | { ok: false; code: "draft_save_destination_plan_invalid" };

export function decodeDraftSaveDestinationPlan(
  value: string,
): DraftSaveDestinationPlan {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !Array.isArray(parsed) ||
      parsed.length > ATTACHMENT_LIMITS.maxFiles ||
      parsed.some((key) => typeof key !== "string" || key.length === 0)
    ) {
      return { ok: false, code: "draft_save_destination_plan_invalid" };
    }
    const keys = parsed as string[];
    if (new Set(keys).size !== keys.length) {
      return { ok: false, code: "draft_save_destination_plan_invalid" };
    }
    return { ok: true, keys };
  } catch {
    return { ok: false, code: "draft_save_destination_plan_invalid" };
  }
}

export async function privacySafeRecipientHash(address: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(address.trim().toLowerCase()),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export type AttachmentCleanupJob = {
  id: string;
  emailId: string;
  keys: string[];
  promotionOwner?: string;
  attempts: number;
  createdAt: number;
  state?: "pending" | "parked";
  generation?: number;
  nextAttemptAt?: number;
  lastErrorCode?: string;
  parkedAt?: number;
};
export const BULK_QUEUE_KEY = "bulk:queue";
export const BULK_ACTIVE_KEY = "bulk:active";
export const BULK_TERMINAL_HISTORY_KEY = "bulk:terminal-history";
export const BULK_ROW_CHUNK = 16;
export const BULK_RESERVATION_PREFIX = "bulk:reservation:";
export const BULK_ATTACHMENT_CLEANUP_PREFIX = "bulk:attachment-cleanup:";
export const BULK_RECIPIENT_PREPARATION_PREFIX = "bulk:recipient-preparation:";
export const SAFE_BULK_ERRORS = new Set([
  "An attachment upload was not found or has expired. Re-attach and try again.",
  "Bulk attachments could not be prepared. Re-attach them and try again.",
  "Bulk job preparation expired. Start a new submission.",
  "Job cancelled because the initiating user's mailbox access ended.",
  "Recipient could not be queued.",
]);

export type BulkRecipient = Record<string, string>; // must include `email`

/** One shared attachment for a bulk job: its immutable raw bytes live in R2. */
export interface BulkAttachment {
  key: string; // R2 key holding immutable raw bytes
  filename: string;
  type: string;
  size: number;
  contentSha256: string;
}

export interface BulkJob {
  id: string;
  operationId: string;
  status: "preparing" | "queued" | "running" | "done" | "failed" | "cancelled";
  actorUserId: string;
  fromEmail: string;
  fromName: string;
  subject: string;
  displaySubject?: string;
  html?: string;
  text?: string;
  total: number;
  /** Recipient rows durably accepted into the truthful outbox. */
  enqueued: number;
  /** Legacy pre-Outbox counter, read only while an in-flight job upgrades. */
  sent?: number;
  failed: number;
  cursor: number;
  errors: { email: string; error: string }[];
  createdAt: number;
  updatedAt: number;
  /** Earliest time another recipient may be accepted into the outbox. */
  nextEnqueueAt?: number;
  /** When the first recipient entered the outbox. */
  startedAt?: number;
  /** Shared attachments delivered to every recipient (manifest only; bytes in R2). */
  attachments?: BulkAttachment[];
  /** Original upload objects retained until the fenced admission commit. */
  preparationAttachmentKeys?: string[];
  /** Cleanup authority for the alarm-owned generation copy. */
  preparationCleanupIntentId?: string;
  preparationGeneration?: number;
}

export type BulkActiveEntry = {
  jobId: string;
  admissionKey: string;
  total: number;
  createdAt: number;
};

export type BulkTerminalEntry = {
  jobId: string;
  admissionKey: string;
  completedAt: number;
};

export type BulkRecipientPreparation = {
  jobId: string;
  cursor: number;
  idempotencyKey: string;
  messageId: string;
  attachments: PendingOutboundAttachment[];
  keys: string[];
  cleanupIntentId: string;
  createdAt: number;
};

export type BulkJobProgress = Pick<
  BulkJob,
  | "id"
  | "status"
  | "total"
  | "enqueued"
  | "failed"
  | "cursor"
  | "createdAt"
  | "updatedAt"
> & {
  errors: Array<{ email: string; error: string }>;
  errorCount: number;
  errorsTruncated: boolean;
  sent: number;
  queued: number;
  unconfirmed: number;
  retryable: { id: string; email: string }[];
  /** Sent copies whose conversation has mail back from them since; counted in `sent` too. */
  replied: number;
  recipients: { emailId: string; email: string; status: "replied" | OutboundDeliveryStatus }[];
  ratePerSecond: number;
  /** When every queued recipient will have gone to SES at the configured rate; null once nothing is queued. */
  etaAt: string | null;
  /** SES asked this mailbox to wait until then (a 429); sending resumes on its own. */
  pausedUntil: string | null;
  finishedAt: string | null;
};

export const MAX_DO_SQL_BOUND_PARAMETERS = 100;
export const OUTBOUND_PASS_BUDGET_MS = 1_000;
export const R2_DELETION_BATCH_SIZE = 100;
export const R2_DELETION_LEASE_MS = 5 * 60 * 1_000;
export const RETIRED_PROJECTION_ATTEMPT_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const R2_CLAIM_KEY_CHUNK_SIZE = 48;
export const R2_ATTEMPT_FENCE_INSERT_CHUNK_SIZE = 18;
export const R2_LEGACY_FENCE_INSERT_CHUNK_SIZE = 24;
export const IMPORT_PROMOTION_RECONCILE_BATCH_SIZE = 20;
export const IMPORT_PROMOTION_LEASE_MS = 5 * 60_000;
export const IMPORT_PROMOTION_ABANDONED_WATCH_MS = 24 * 60 * 60_000;

export function sqlParameterChunks<T>(
  values: readonly T[],
  maximum = MAX_DO_SQL_BOUND_PARAMETERS,
): T[][] {
  const chunks: T[][] = [];
  for (let offset = 0; offset < values.length; offset += maximum) {
    chunks.push(values.slice(offset, offset + maximum));
  }
  return chunks;
}

export function insertSqliteRowsBounded<T>(
  rows: readonly T[],
  maximumBindingsPerRow: number,
  insert: (chunk: T[]) => void,
): void {
  const rowsPerStatement = Math.max(
    1,
    Math.floor(MAX_DO_SQL_BOUND_PARAMETERS / maximumBindingsPerRow),
  );
  for (const chunk of sqlParameterChunks(rows, rowsPerStatement)) insert(chunk);
}

export function assertInboundProjectionDeadlineIsActive(
  projectionExpiresAt: number | undefined,
): void {
  if (projectionExpiresAt === undefined) return;
  if (
    !Number.isSafeInteger(projectionExpiresAt) ||
    projectionExpiresAt <= Date.now()
  ) {
    throw Object.assign(new Error("Inbound projection command expired"), {
      code: "INBOUND_PROJECTION_EXPIRED",
    });
  }
}
