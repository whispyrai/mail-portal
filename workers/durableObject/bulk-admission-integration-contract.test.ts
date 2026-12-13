import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { mailboxDOSource } from "../testing/typescript-source.ts";

const source = mailboxDOSource();
const start = source.indexOf("async enqueueBulkJob(");
const end = source.indexOf("async getBulkJob(", start);
const admission = source.slice(start, end);
const preparationStart = source.indexOf("async _processBulkAdmissionPreparation");
const preparationEnd = source.indexOf("async enqueueBulkJob(", preparationStart);
const preparation = source.slice(preparationStart, preparationEnd);
const alarmStart = source.indexOf("async alarm()", end);
const alarmEnd = source.indexOf(
	"// ── Deterministic inbound Automation Rules",
	alarmStart,
);
const alarm = source.slice(alarmStart, alarmEnd);

test("bulk admission durably claims the immutable job before the alarm owns R2", () => {
	const claim = admission.indexOf("planBulkAdmissionClaim");
	const admissionWrite = admission.indexOf("kv.put(admissionKey, planned.record)");
	const jobWrite = admission.indexOf("`bulk:job:${planned.record.jobId}`", admissionWrite);
	const rowsWrite = admission.indexOf(
		"`bulk:rows:${planned.record.jobId}:",
		jobWrite,
	);

	assert.ok(start >= 0 && end > start);
	assert.ok(claim >= 0 && admissionWrite > claim && jobWrite > admissionWrite && rowsWrite > jobWrite);
	assert.doesNotMatch(admission, /this\.env\.BUCKET\.(?:get|put|delete)/);
	assert.doesNotMatch(admission, /_expireBulkPreparationsSync/);
	assert.match(admission, /_scheduleAlarmAt\(Date\.now\(\) \+ 100\)/);
});

test("fresh admission atomically consumes one matching live reservation", () => {
	const reservationRead = admission.indexOf("BULK_RESERVATION_PREFIX");
	const reservationValidation = admission.indexOf(
		"reservation.expiresAt <= now",
		reservationRead,
	);
	const admissionWrite = admission.indexOf(
		"kv.put(admissionKey, planned.record)",
		reservationValidation,
	);
	const reservationDelete = admission.indexOf(
		"`${BULK_RESERVATION_PREFIX}${input.operationId}`",
		admissionWrite,
	);
	assert.ok(
		reservationRead >= 0 &&
			reservationValidation > reservationRead &&
			admissionWrite > reservationValidation &&
			reservationDelete > admissionWrite,
	);
	assert.match(
		admission.slice(admissionWrite, reservationDelete + 80),
		/kv\.delete\(\s*`\$\{BULK_RESERVATION_PREFIX\}\$\{input\.operationId\}`,?\s*\)/,
	);
	assert.match(admission, /status: "reservation_invalid" as const/);
});

test("the bounded alarm creates a cleanup-backed generation copy before ownership commit", () => {
	assert.match(
		preparation,
		/this\.env\.BUCKET\.get\(sourceKey\)/,
	);
	const intent = admission.indexOf("generationCleanupIntentId =");
	const write = preparation.indexOf("this.env.BUCKET.put");
	assert.ok(intent >= 0 && write >= 0);
	assert.match(admission, /bulkAttachmentPreparationKey/);
	assert.match(admission, /protectAdmissionKey: admissionKey/);
	assert.match(admission, /protectGeneration: planned\.record\.generation/);
	assert.match(preparation, /ownerId: `\$\{job\.id\}:staging`/);
	assert.match(preparation, /completeBulkAdmission/);
	assert.match(alarm, /_processBulkAdmissionPreparation\(\)/);
	assert.match(preparation, /15-minute hard wall-time limit/);
	assert.match(
		alarm,
		/const idempotencyKey = `bulk:\$\{job\.id\}:\$\{job\.cursor\}`/,
	);
});

test("bulk alarm never overwrites a concurrent queue append", () => {
	assert.doesNotMatch(alarm, /storage\.put\(BULK_QUEUE_KEY, queue\)/);
	assert.match(
		source,
		/_commitBulkTerminalSync[\s\S]*removeBulkQueueMembership/,
	);
	assert.match(admission, /_repairBulkQueueMembership\(claim\.record\.jobId\)/);
});

test("exact HTTP retry only re-arms the one alarm-owned preparation", () => {
	assert.match(admission, /claim\.status === "preparing"[\s\S]*_scheduleAlarmAt\(Date\.now\(\) \+ 100\)/);
	assert.doesNotMatch(admission, /generation:\s*existing\.generation \+ 1/);
	assert.match(preparation, /_markBulkCleanupDueSync/);
});

test("recipient attachment bytes have a durable cleanup intent before R2 and transfer with outbox commit", () => {
	const preparation = source.indexOf("_createBulkRecipientPreparationSync");
	const intent = source.indexOf("_createBulkCleanupIntentSync", preparation);
	const recipientPut = alarm.indexOf("this.env.BUCKET.put");
	assert.ok(preparation >= 0 && intent > preparation && recipientPut >= 0);
	assert.match(
		alarm,
		/_ensureBulkMaintenanceAlarm\(\)[\s\S]*this\.env\.BUCKET\.put/,
	);
	assert.match(
		alarm,
		/_enqueueOutboundInternal[\s\S]*_finishBulkRecipientPreparationSync/,
	);
	assert.match(source, /completeBulkCleanupClaim/);
	assert.match(source, /retryBulkCleanupClaim/);
});

test("bulk progress and cleanup have independent alarm repair", () => {
	assert.match(
		source,
		/_bulkMaintenanceAtSync[\s\S]*head\.nextEnqueueAt \?\? head\.createdAt/,
	);
	assert.doesNotMatch(alarm, /await Promise\.all\(/);
	assert.match(
		source,
		/claim\.intent\.verifyAt[\s\S]*deleteConfirmedAt: deletedAt/,
	);
});

test("terminal replay truth is scheduled for a full retention window without a count cap", () => {
	const terminalStart = source.indexOf("_recordBulkTerminalSync");
	const pruneStart = source.indexOf("_pruneBulkTerminalSync", terminalStart);
	const retention = source.slice(
		terminalStart,
		source.indexOf("_expireBulkPreparationsSync", pruneStart),
	);
	assert.doesNotMatch(retention, /\.slice\(-/);
	assert.match(retention, /completedAt \+ BULK_LIMITS\.terminalRetentionMs/);
	assert.match(alarm, /_pruneBulkTerminalSync\(alarmNow\)/);
});

test("bulk progress returns a strict public projection rather than the stored job", () => {
	const getStart = source.indexOf("async getBulkJob(");
	const getEnd = source.indexOf("async getBulkJobByOperation", getStart);
	const getter = source.slice(getStart, getEnd);
	// Progress is counted from the outbox, in the tally Sent's campaign row reads too.
	const tally = source.slice(source.indexOf("_bulkTally(jobId: string"), getStart);
	assert.match(getter, /BULK_JOB_ID_PATTERN/);
	assert.match(getter, /this\._bulkTally\(jobId, job\)/);
	assert.match(tally, /count\("sent"\)/);
	assert.doesNotMatch(getter, /slice\(0, 10\)/);
	assert.doesNotMatch(getter, /return job/);
	assert.doesNotMatch(getter, /subject:|html:|text:|actorUserId:|attachments:/);
});

test("opaque operation recovery is actor-private and content-free", () => {
	const recoveryStart = source.indexOf("async getBulkJobByOperation");
	const recoveryEnd = source.indexOf("_bulkRecipientPreparationKey", recoveryStart);
	const recovery = source.slice(recoveryStart, recoveryEnd);
	assert.match(recovery, /job\.actorUserId !== actorUserId/);
	assert.match(recovery, /jobId: admission\.jobId/);
	assert.match(recovery, /state: "reserved"/);
	assert.match(recovery, /_scheduleAlarmAt\(Date\.now\(\) \+ 100\)/);
	assert.doesNotMatch(recovery, /subject:|html:|text:|recipients:|attachments:/);
});

test("bulk boundaries emit content-free success, retry, and failure events", () => {
	assert.match(source, /\[bulk-send\]/);
	assert.match(source, /operation:\s*"bulk_admission_prepare"/);
	assert.match(source, /operation:\s*"bulk_attachment_cleanup"/);
	assert.match(source, /operation:\s*"bulk_recipient_enqueue"/);
	assert.match(source, /operation:\s*"bulk_job_authorization"/);
	assert.match(source, /operation:\s*"bulk_job_terminal"/);
	assert.match(source, /operation:\s*"bulk_alarm_pass"/);
	assert.match(source, /stage:\s*"idempotency_lookup"/);
	assert.match(source, /durationMs/);
	assert.doesNotMatch(source, /\[bulk-send\][\s\S]{0,240}(?:subject|recipient|filename|attachmentData):/);
});
