import type { Context } from "hono";
import {
	classifyAttachmentPreparationFailure,
	completeAttachmentPromotion,
	outboundAttachmentByteIdentities,
	resolveAndPromoteAttachments,
	rollbackAttachmentPromotion,
	sourceDraftAttachmentIds,
} from "../lib/attachments.ts";
import { actorFromSession } from "../lib/activity.ts";
import {
	generateMessageId,
	getMailboxStub,
	SenderValidationError,
	validateSender,
} from "../lib/email-helpers.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import { hasExactLiveMailboxAccess } from "../lib/live-mailbox-authorization.ts";
import { normalizeMailAddress } from "../lib/mail-address.ts";
import { reconcileAmbiguousOutboundEnqueue } from "../lib/outbound-enqueue-recovery.ts";
import { SendEmailRequestSchema } from "../lib/schemas.ts";
import { validateOutboundSchedule } from "../../shared/outbound-schedule.ts";
import { outboundEnqueueOutcome } from "../lib/outbound-delivery-service.ts";
import { validateResolvedInlineImages } from "../lib/inline-image-authority.ts";
import {
	stableOutboundAttachmentReferences,
	withOutboundCommandFingerprint,
} from "../lib/outbound-command-fingerprint.ts";

type AppContext = Context<MailboxContext>;

export async function handleSendEmail(c: AppContext) {
	const mailboxId = c.var.authorizedMailboxId;
	const parsed = SendEmailRequestSchema.safeParse(await c.req.json());
	if (!parsed.success) {
		return c.json(
			{ error: parsed.error.issues[0]?.message ?? "Invalid send request" },
			400,
		);
	}
	const {
		to,
		cc,
		bcc,
		from,
		subject,
		html,
		text,
		attachments,
		in_reply_to,
		references,
		thread_id,
		source_draft_id,
		source_draft_version,
		corrects_email_id,
		idempotency_key,
		scheduled_for,
		thread_mailbox_id,
	} = parsed.data;
	const stub = c.var.mailboxStub;

	let fromEmail: string;
	let fromDomain: string;
	try {
		({ fromEmail, fromDomain } = validateSender(to, from, mailboxId));
	} catch (error) {
		if (error instanceof SenderValidationError) {
			return c.json({ error: error.message }, 400);
		}
		throw error;
	}
	const sourceDraft = source_draft_id
		? { draftId: source_draft_id, draftVersion: source_draft_version! }
		: undefined;
	const actor = actorFromSession(c.get("session"));
	const stableAttachmentReferences = stableOutboundAttachmentReferences(
		attachments,
	);
	const replayCommand = await withOutboundCommandFingerprint(
		{
			idempotencyKey: idempotency_key,
			source: "ui",
			...(corrects_email_id ? { correctsEmailId: corrects_email_id } : {}),
			actor,
			snapshot: {
				mailboxId: mailboxId.toLowerCase(),
				...sourceDraft,
				kind: "compose",
				to: Array.isArray(to)
					? to.map((address) => address.toLowerCase())
					: [to.toLowerCase()],
				cc: cc
					? Array.isArray(cc)
						? cc.map((address) => address.toLowerCase())
						: [cc.toLowerCase()]
					: [],
				bcc: bcc
					? Array.isArray(bcc)
						? bcc.map((address) => address.toLowerCase())
						: [bcc.toLowerCase()]
					: [],
				from: fromEmail,
				subject,
				...(html !== undefined ? { html } : {}),
				...(text !== undefined ? { text } : {}),
				...(in_reply_to ? { inReplyTo: in_reply_to } : {}),
				...(references ? { references } : {}),
				threadId: thread_id || in_reply_to || "generated",
				attachmentIds: [],
				attachmentByteIdentities: [],
				...(source_draft_id
					? {
							sourceDraftAttachmentIds: sourceDraftAttachmentIds(
								source_draft_id,
								attachments,
							),
						}
					: {}),
			},
			requestedAt: "1970-01-01T00:00:00.000Z",
			undoUntil: "1970-01-01T00:00:00.000Z",
			...(scheduled_for ? { scheduledFor: scheduled_for } : {}),
		},
		stableAttachmentReferences,
		{ ...(thread_id ? { callerThreadId: thread_id } : {}) },
	);
	const replay = await stub.resolveOutboundReplay({
		idempotencyKey: idempotency_key,
		commandFingerprint: replayCommand.commandFingerprint,
		...(sourceDraft ? { sourceDraft } : {}),
	});
	if (replay.status === "exact") {
		return c.json(
			{
				deliveryId: replay.delivery.id,
				id: replay.delivery.emailId,
				emailId: replay.delivery.emailId,
				status: replay.delivery.status,
				undoUntil: replay.delivery.undoUntil,
				scheduledFor: replay.delivery.scheduledFor ?? null,
				replayed: true,
				outcome: outboundEnqueueOutcome(replay.delivery, true),
			},
			202,
		);
	}
	if (replay.status === "conflict") {
		return c.json(
			{
				error: "This send identity is already bound to another command.",
				code: replay.reason,
			},
			409,
		);
	}
	const schedulePreflight = validateOutboundSchedule(scheduled_for);
	if (!schedulePreflight.ok) {
		return c.json({ error: schedulePreflight.error }, 400);
	}

	const { messageId } = generateMessageId(fromDomain);
	// A reply sent without its conversation's id joins the conversation that holds the message it answers.
	const storedThreadId =
		thread_id ||
		(in_reply_to || references?.length
			? await stub.resolveCanonicalThreadId([...(references ?? []), ...(in_reply_to ? [in_reply_to] : [])])
			: null) ||
		messageId;
	const rateLimitError = await stub.checkSendRateLimit();
	if (rateLimitError) return c.json({ error: rateLimitError }, 429);

	const resolved = await resolveAndPromoteAttachments(
		c.env.BUCKET,
		stub,
		mailboxId,
		messageId,
		attachments,
		actor,
		{
			promotionOwner: messageId,
			recordDestinationIntent: async (keys) => {
				await stub.recordOutboundPromotionIntent(messageId, keys);
			},
		},
	).then(
		(result) => ({ ok: true as const, ...result }),
		(error) => ({
			ok: false as const,
			failure: classifyAttachmentPreparationFailure(error),
		}),
	);
	if (!resolved.ok) {
		return c.json(
			{ error: resolved.failure.message, code: resolved.failure.code },
			resolved.failure.status,
		);
	}
	const inlineMapping = validateResolvedInlineImages(html ?? "", resolved.storedMetadata);
	if (!inlineMapping.ok) {
		await rollbackAttachmentPromotion(
			c.env.BUCKET,
			stub,
			messageId,
			resolved,
			actor,
		);
		return c.json(
			{ error: inlineMapping.error, code: inlineMapping.code },
			400,
		);
	}
	const timing = validateOutboundSchedule(scheduled_for);
	if (!timing.ok) {
		await rollbackAttachmentPromotion(
			c.env.BUCKET,
			stub,
			messageId,
			resolved,
			actor,
		);
		return c.json({ error: timing.error }, 400);
	}

	let result;
	let promotionFinalized = false;
	try {
		result = await stub.enqueueOutbound(
			{
				...replayCommand,
				snapshot: {
					...replayCommand.snapshot,
					threadId: storedThreadId,
					attachmentIds: resolved.storedMetadata.map(
						(attachment) => attachment.id,
					),
					attachmentByteIdentities: outboundAttachmentByteIdentities(
						resolved.storedMetadata,
					),
				},
				requestedAt: timing.requestedAt,
				undoUntil: timing.undoUntil,
				...(timing.scheduledFor
					? { scheduledFor: timing.scheduledFor }
					: {}),
			},
			resolved.storedMetadata,
			messageId,
			resolved.stagingKeys,
		);
	} catch (error) {
		const reconciliation = await reconcileAmbiguousOutboundEnqueue({
			bucket: c.env.BUCKET,
			stub,
			idempotencyKey: idempotency_key,
			commandFingerprint: replayCommand.commandFingerprint,
			...(sourceDraft ? { sourceDraft } : {}),
			attemptedEmailId: messageId,
			promotion: resolved,
			actor,
		});
		if (reconciliation.status === "committed") {
			result = reconciliation;
			promotionFinalized = true;
		} else if (reconciliation.status === "indeterminate") {
			throw error;
		}
		if (reconciliation.status === "conflict") {
			return c.json(
				{
					error: "This send identity is already bound to another command.",
					code: reconciliation.reason,
				},
				409,
			);
		}
		if (
			reconciliation.status === "not_committed" &&
			error instanceof Error &&
			(error.name === "SourceDraftConflictError" ||
				error.message.startsWith("Source draft "))
		) {
			return c.json(
				{ error: "Source draft changed. Review it before sending." },
				409,
			);
		}
		if (reconciliation.status === "not_committed") throw error;
	}
	if (!promotionFinalized) {
		try {
			await completeAttachmentPromotion(
				c.env.BUCKET,
				stub,
				messageId,
				resolved,
				actor,
			);
		} catch (error) {
			console.error("Committed send staging cleanup deferred", error);
		}
	}
	if (!result.replayed && !scheduled_for) await recordInThreadMailbox(c, parsed.data, { id: result.delivery.emailId, deliveryId: result.delivery.id, sender: fromEmail, threadMailboxId: thread_mailbox_id });

	return c.json(
		{
			deliveryId: result.delivery.id,
			id: result.delivery.emailId,
			emailId: result.delivery.emailId,
			status: result.delivery.status,
			undoUntil: result.delivery.undoUntil,
			scheduledFor: result.delivery.scheduledFor ?? null,
			replayed: result.replayed,
			outcome: result.outcome,
		},
		202,
	);
}

/**
 * A reply sent as yourself from a teammate's conversation is recorded there too, so their thread shows the answer,
 * leaves Needs Reply and Team Activity says who replied. The send has already been accepted; this never undoes it.
 */
async function recordInThreadMailbox(
	c: AppContext,
	request: { subject: string; html?: string; text?: string; to: string | string[]; cc?: string | string[] | null; bcc?: string | string[] | null; from: string | { email: string; name: string }; in_reply_to?: string | null; references?: string[] | null },
	sent: { id: string; deliveryId: string; sender: string; threadMailboxId?: string },
) {
	const threadMailboxId = sent.threadMailboxId && normalizeMailAddress(sent.threadMailboxId);
	const session = c.get("session");
	if (!threadMailboxId || threadMailboxId === c.var.authorizedMailboxId || !session || !request.in_reply_to) return;
	try {
		if (!(await hasExactLiveMailboxAccess(c.env, threadMailboxId, session.sub, session.sessionVersion))) return;
		const list = (field: string | string[] | null | undefined) => (Array.isArray(field) ? field.join(", ") : field) || null;
		await getMailboxStub(c.env, threadMailboxId).recordTeammateReply({
			id: sent.id,
			subject: request.subject,
			sender: sent.sender,
			senderName: typeof request.from === "string" ? null : request.from.name,
			recipient: list(request.to) ?? "",
			cc: list(request.cc),
			bcc: list(request.bcc),
			body: request.html ?? request.text ?? "",
			inReplyTo: request.in_reply_to,
			references: request.references ?? [],
			date: new Date().toISOString(),
		}, actorFromSession(session));
		await c.var.mailboxStub.noteTeammateReplyCopy(sent.deliveryId, threadMailboxId);
	} catch (error) {
		console.error("A reply sent from another mailbox was not recorded in its conversation", error);
	}
}
