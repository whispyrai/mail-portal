// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Shared types and Zod schemas for email data.
 *
 * Types (from email-types.ts): used by the agent, MCP server, and route
 * handlers to avoid `as any` casting.
 *
 * Zod schemas: used across route handlers to eliminate duplication.
 */
import { z } from "zod";
import { isCanonicalAttachmentUploadId } from "./attachment-upload-id.ts";
import { RECIPIENT_MEMORY_LIMITS } from "../../shared/recipient-suggestions.ts";
import { ATTACHMENT_LIMITS } from "../../shared/attachments.ts";
import { decodeBase64Url } from "../../shared/base64url.ts";
import { isSesAttachmentContentId } from "./ses-attachment.ts";
import { ownerBlankCount, ownerBlankMessage } from "../../shared/owner-blanks.ts";
import { composedHtml, composedText } from "../../shared/html-text.ts";

// ── TypeScript Interfaces ──────────────────────────────────────────

export interface EmailMetadata {
	id: string;
	subject: string;
	sender: string;
	recipient: string;
	cc?: string | null;
	bcc?: string | null;
	date: string;
	read: boolean;
	in_reply_to?: string | null;
	email_references?: string | null;
	thread_id?: string | null;
	folder_id?: string | null;
	snippet?: string | null;
}

export interface EmailFull extends EmailMetadata {
	sender_name?: string | null;
	body?: string | null;
	body_external?: boolean;
	message_id?: string | null;
	raw_headers?: string | null;
	attachments?: AttachmentInfo[];
}

export interface AttachmentInfo {
	id: string;
	filename: string;
	mimetype: string;
	size: number;
	content_id?: string | null;
	disposition?: string | null;
}

// ── Zod Schemas ────────────────────────────────────────────────────

/** A stored draft says "none" as null or an empty string; both mean the same as leaving the field out. */
const orNone = <T extends z.ZodTypeAny>(schema: T) =>
	z.preprocess((value) => (value === null || value === "" ? undefined : value), schema.optional());

const RecipientFieldSchema = z.union([
	z.string().email(),
	z.array(z.string().email())
		.min(1)
		.max(RECIPIENT_MEMORY_LIMITS.maxRecipientsPerMessage),
]);

function recipientCount(value: string | string[] | undefined): number {
	if (!value) return 0;
	return Array.isArray(value) ? value.length : 1;
}

export const ErrorResponseSchema = z.object({
	error: z.string(),
});

/**
 * A reference to a file to attach (the upload-first model). The client sends
 * these instead of the bytes; the server resolves them from R2 at send time.
 */
const UploadAttachmentRefSchema = z
	.object({
		kind: z.literal("upload"),
		uploadId: z.string().refine(isCanonicalAttachmentUploadId, {
			message: "Upload identity must be a canonical UUIDv4",
		}),
		disposition: z.enum(["attachment", "inline"]).optional(),
		contentId: z.string().optional(),
	})
	.strict()
	.superRefine((ref, context) => {
		if (ref.disposition === "inline") {
				if (!ref.contentId || !isSesAttachmentContentId(ref.contentId)) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["contentId"],
					message: "Inline uploads require a valid Content-ID",
				});
			}
		} else if (ref.contentId !== undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["contentId"],
				message: "Content-ID is only valid for inline uploads",
			});
		}
	});

const ExistingAttachmentRefSchema = z
	.object({
		kind: z.literal("existing"),
		emailId: z.string().min(1),
		attachmentId: z.string().min(1),
		disposition: z.enum(["attachment", "inline"]).optional(),
		contentId: z.never().optional(),
	})
	.strict();

export const AttachmentRefSchema = z.union([
	UploadAttachmentRefSchema,
	ExistingAttachmentRefSchema,
]);

export const SaveDraftRequestSchema = z
	.object({
		to: orNone(z.string()),
		cc: orNone(z.string()),
		bcc: orNone(z.string()),
		subject: orNone(z.string()),
		body: z.string(),
		in_reply_to: orNone(z.string()),
		thread_id: orNone(z.string()),
			draft_create_key: z.string().min(1).max(128).optional(),
			draft_save_key: z.string().uuid().optional(),
			draft_id: z.string().optional(),
		draft_version: z.number().int().min(1).optional(),
		attachments: z
			.array(AttachmentRefSchema)
			.max(ATTACHMENT_LIMITS.maxFiles)
			.optional(),
	})
	.refine(
		(data) =>
			(data.draft_id === undefined) ===
			(data.draft_version === undefined),
		{
			message: "Draft ID and version must be provided together",
			path: ["draft_version"],
		},
	)
	.refine((data) => !(data.draft_create_key && data.draft_id), {
		message: "Draft create key cannot be combined with an existing draft identity",
		path: ["draft_create_key"],
	});

export const SendEmailRequestSchema = z
	.object({
		to: RecipientFieldSchema,
		cc: orNone(RecipientFieldSchema),
		bcc: orNone(RecipientFieldSchema),
		from: z.union([
			z.string().email(),
			z.object({ email: z.string().email(), name: z.string() }),
		]),
		subject: z.string().nullish().transform((value) => value ?? ""),
		html: orNone(z.string()),
		text: orNone(z.string()),
		attachments: orNone(z.array(AttachmentRefSchema).max(ATTACHMENT_LIMITS.maxFiles)),
		in_reply_to: orNone(z.string()),
		references: orNone(z.array(z.string().min(1))),
		thread_id: orNone(z.string()),
		/** The mailbox the answered conversation lives in, when the reply goes out from another one. */
		thread_mailbox_id: z.string().email().optional(),
		source_draft_id: z.string().optional(),
		source_draft_version: z.number().int().min(1).optional(),
		corrects_email_id: z.string().min(1).max(700).optional(),
		idempotency_key: z.string().min(8),
		scheduled_for: orNone(z.string().datetime()),
	})
	.refine((data) => data.html || data.text, {
		message: "Either 'html' or 'text' must be provided",
	})
	.refine(
		(data) =>
			recipientCount(data.to) +
			recipientCount(data.cc) +
			recipientCount(data.bcc) <=
			RECIPIENT_MEMORY_LIMITS.maxRecipientsPerMessage,
		{
			message: `A message cannot contain more than ${RECIPIENT_MEMORY_LIMITS.maxRecipientsPerMessage} recipients`,
			path: ["to"],
		},
	)
	.refine(
		(data) =>
			(data.source_draft_id === undefined) ===
			(data.source_draft_version === undefined),
		{
			message: "Source draft ID and version must be provided together",
			path: ["source_draft_version"],
		},
	)
	.superRefine(({ html }, context) => {
		const blanks = ownerBlankCount(html ?? "");
		if (blanks) context.addIssue({ code: "custom", path: ["html"], message: ownerBlankMessage(blanks) });
	})
	.transform((data) => ({
		...data,
		html: data.html === undefined ? undefined : composedHtml(data.html),
		// The plain part is read from the HTML that goes out, so the two always say the same thing.
		text: data.html ? composedText(data.html) : data.text,
	}));

export const SendEmailResponseSchema = z.object({
	deliveryId: z.string(),
	id: z.string(),
	emailId: z.string(),
	status: z.string(),
	undoUntil: z.string().datetime(),
	scheduledFor: z.string().datetime().nullable(),
	replayed: z.boolean(),
});

const P256dhSchema = z.string().refine(
	(value) => {
		const bytes = decodeBase64Url(value);
		return bytes?.byteLength === 65 && bytes[0] === 0x04;
	},
	{ message: "p256dh must be a 65-byte uncompressed P-256 public key" },
);

const PushAuthSecretSchema = z.string().refine(
	(value) => decodeBase64Url(value)?.byteLength === 16,
	{ message: "auth must be a 16-byte Web Push authentication secret" },
);

const PushEndpointSchema = z.string().url().refine(
	(value) => {
		try {
			return new URL(value).protocol === "https:";
		} catch {
			return false;
		}
	},
	{ message: "endpoint must use HTTPS" },
);

/**
 * A device push subscription as the browser's PushManager serialises it
 * (`subscription.toJSON()`). userAgent + deviceLabel are derived server-side
 * from the request, never trusted from the client (WISER-240).
 */
export const PushSubscriptionSchema = z.object({
	endpoint: PushEndpointSchema,
	keys: z.object({
		p256dh: P256dhSchema,
		auth: PushAuthSecretSchema,
	}),
});
