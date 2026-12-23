// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { resolveBrand, type BrandConfig } from "../routes/brand";
import {
	hasExactLiveMailboxAccess,
	listExactLiveMailboxes,
} from "../lib/live-mailbox-authorization.ts";
import {
	toolListEmails,
	toolGetEmail,
	toolGetThread,
	toolSearchEmails,
	toolDraftReply,
	toolDraftEmail,
	toolUpdateDraft,
} from "../lib/tools";
import { Folders, FOLDER_TOOL_DESCRIPTION } from "../../shared/folders";
import { mailIcons } from "../../shared/mail-icons";
import type { UserRole } from "../db/users-schema";
import { getUserById } from "../lib/users";
import {
	LiveReadAuthorizationError,
	LiveReadAuthorizationUnavailableError,
	runLiveAuthorizedMutation,
	runLiveAuthorizedRead,
} from "../lib/live-authorized-read.ts";
import {
	hasQuizScope,
	mcpCredentialSessionVersion,
	mcpCredentialVersionMatches,
} from "../lib/mcp-authorization";
import type { Env } from "../types";
import { quizFeatureOn } from "../lib/features.ts";
import { getQuizById, getQuizByKey, listAttempts, listQuizzes } from "../quiz/queries.ts";
import { markShortAnswer, quizMarkQueue } from "../quiz/admin-routes.ts";

/** Per-connection identity, injected via ctx.props by the /mcp auth handler. */
interface McpProps {
	userId: string;
	role: UserRole;
	mailbox: string;
	scopes: string[];
	sessionVersion?: number;
	// McpAgent's props generic requires an index signature (Record<string, unknown>).
	[key: string]: unknown;
}

/** Wrap a plain result object into MCP content format. */
function mcpText(result: unknown) {
	return {
		content: [
			{ type: "text" as const, text: JSON.stringify(result, null, 2) },
		],
	};
}

/** Wrap an error string into MCP error format. */
function mcpError(message: string) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
		isError: true as const,
	};
}

/**
 * Wrap a result that may contain an `error` field into MCP format,
 * automatically setting isError when appropriate.
 */
function mcpResult(result: Record<string, unknown>) {
	if ("error" in result) {
		return {
			content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
			isError: true as const,
		};
	}
	return mcpText(result);
}

const MAILBOX_ARG_DESCRIPTION =
	"The mailbox email address. Omit to use your Personal Mailbox, or provide any mailbox you can access — call list_mailboxes to see them.";

/** MCP server identity for a brand — name, title, marketing URL, connector icons. */
function mcpServerInfo(b: BrandConfig) {
	return {
		name: `${b.id}-mail`,
		version: "1.0.0",
		title: b.appName,
		websiteUrl: b.websiteUrl,
		// MCP-native server icons (spec 2025-11-25). Best-effort connector branding:
		// clients that honor serverInfo.icons show the brand mark. Absolute https URLs
		// on the brand's prod host; PNG first (universally supported) then SVG fallback.
		icons: [
			{
				src: `${b.mailOrigin}${mailIcons(b.id).app512}`,
				mimeType: "image/png",
				sizes: ["512x512"],
			},
			{
				src: `${b.mailOrigin}${b.mark}`,
				mimeType: "image/svg+xml",
				sizes: ["any"],
			},
		],
	};
}

/**
 * EmailMCP — exposes email tools over the Model Context Protocol, scoped per
 * authenticated user (locked-decisions D-64). Identity arrives as `this.props`,
 * set from the bearer token by the /mcp auth handler:
 * Every operation is authorized from live mailbox access, meaning Personal
 * ownership, Shared membership, or an active administrator's role, before
 * mailbox content or storage metadata is retrieved. Email
 * tools are intentionally limited to read, search, and reviewable Draft
 * creation. Sending and destructive actions stay in the human-operated portal.
 */
export class EmailMCP extends McpAgent<Env, unknown, McpProps> {
	// Brand-aware connector identity. `this.env` is set by the McpAgent base
	// constructor before this field initializes; resolveBrand fails safe to
	// whispyr if the BRAND var is ever absent.
	server = new McpServer(mcpServerInfo(resolveBrand(this.env.BRAND)));

	/**
	 * Resolve the requested mailbox identity. Live owner/membership authorization
	 * is enforced immediately afterward, before mailbox data is retrieved.
	 */
	#resolveMailbox(
		requested: string | undefined,
		_mode: "read" | "write",
	): { mailboxId: string } | { error: string } {
		const props = this.props;
		if (!props?.mailbox) return { error: "Unauthenticated MCP session." };
		const requiredScope = _mode === "read" ? "email.read" : "email.send";
		if (!props.scopes?.includes(requiredScope)) {
			return { error: `Forbidden: this connection lacks ${requiredScope}.` };
		}
		return { mailboxId: (requested || props.mailbox).toLowerCase() };
	}

	async init() {
		const env = this.env;

		const verifyLiveIdentity = async () => {
			const props = this.props;
			if (!props?.userId) return mcpError("Unauthenticated MCP session.");
			const user = await getUserById(env, props.userId);
			if (
				!user ||
				user.role !== "ADMIN" ||
				user.is_active !== 1 ||
				!mcpCredentialVersionMatches(props, user)
			) {
				return mcpError(
					"This MCP connection was revoked. Reconnect it before accessing mail.",
				);
			}
			return null;
		};

		const hasLiveMailboxAccess = async (mailboxId: string) => {
			const props = this.props;
			return Boolean(
				props?.userId &&
					!(await verifyLiveIdentity()) &&
					(await hasExactLiveMailboxAccess(
						env,
						mailboxId,
						props.userId,
						mcpCredentialSessionVersion(props),
					)),
			);
		};

		const liveReadFailure = (error: unknown) => {
			if (error instanceof LiveReadAuthorizationError) {
				return mcpError(
					"This MCP connection or mailbox access changed during the read. Reconnect or choose an accessible mailbox.",
				);
			}
			if (error instanceof LiveReadAuthorizationUnavailableError) {
				return mcpError("Mail authorization is temporarily unavailable.");
			}
			return null;
		};

		const runMailboxRead = async <T>(mailboxId: string, read: () => Promise<T>) => {
			try {
				const result = await runLiveAuthorizedRead(
					() => hasLiveMailboxAccess(mailboxId),
					async () => {
						const object = await env.BUCKET.head(`mailboxes/${mailboxId}.json`);
						return object
							? { status: "found" as const, value: await read() }
							: { status: "missing" as const };
					},
				);
				return result.status === "found"
					? { status: "success" as const, value: result.value }
					: {
						status: "denied" as const,
						response: mcpError(`Mailbox "${mailboxId}" not found. Use list_mailboxes to see available mailboxes.`),
					};
			} catch (error) {
				const response = liveReadFailure(error);
				if (response) {
					return {
						status: "denied" as const,
						response,
					};
				}
				throw error;
			}
		};
		const runMailboxMutation = async <T>(
			mailboxId: string,
			mutate: () => Promise<T>,
		) => {
			try {
				const result = await runLiveAuthorizedMutation(
					() => hasLiveMailboxAccess(mailboxId),
					async () => {
						const object = await env.BUCKET.head(`mailboxes/${mailboxId}.json`);
						return object
							? { status: "found" as const, value: await mutate() }
							: { status: "missing" as const };
					},
				);
				return result.status === "found"
					? { status: "success" as const, value: result.value }
					: {
						status: "denied" as const,
						response: mcpError(`Mailbox "${mailboxId}" not found. Use list_mailboxes to see available mailboxes.`),
					};
			} catch (error) {
				const response = liveReadFailure(error);
				if (response) return { status: "denied" as const, response };
				throw error;
			}
		};

		// ── list_mailboxes ─────────────────────────────────────────
		this.server.tool(
			"list_mailboxes",
			"List the Personal and Shared Mailboxes you can access.",
			{},
			async () => {
				const userId = this.props?.userId;
				if (!userId) return mcpError("Unauthenticated MCP session.");
				if (!this.props?.scopes?.includes("email.read")) {
					return mcpError("Forbidden: this connection lacks email.read.");
				}
				let listedMailboxIds: string[] | undefined;
				let visible;
				try {
					visible = await runLiveAuthorizedRead(
						async () => {
							if (await verifyLiveIdentity()) return false;
							if (!listedMailboxIds) return true;
							const current = await listExactLiveMailboxes(
								env,
								userId,
								mcpCredentialSessionVersion(this.props ?? {}),
							);
							const currentIds = new Set(current.map((mailbox) => mailbox.id));
							return listedMailboxIds.every((mailboxId) => currentIds.has(mailboxId));
						},
						async () => {
							const rows = await listExactLiveMailboxes(
								env,
								userId,
								mcpCredentialSessionVersion(this.props ?? {}),
							);
							listedMailboxIds = rows.map((mailbox) => mailbox.id);
							return rows;
						},
					);
				} catch (error) {
					const response = liveReadFailure(error);
					if (response) return response;
					throw error;
				}
				return mcpText(
					visible.map((mailbox) => ({
						id: mailbox.address,
						email: mailbox.address,
						type: mailbox.type,
					})),
				);
			},
		);

		// ── list_emails ────────────────────────────────────────────
		this.server.tool(
			"list_emails",
			"List emails in a mailbox folder. Returns email metadata (id, subject, sender, recipient, date, read status, thread_id).",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				folder: z
					.string()
					.default(Folders.INBOX)
					.describe(FOLDER_TOOL_DESCRIPTION),
				limit: z
					.number()
					.default(20)
					.describe("Maximum number of emails to return"),
				page: z
					.number()
					.default(1)
					.describe("Page number for pagination"),
			},
			async ({ mailboxId, folder, limit, page }) => {
				const scoped = this.#resolveMailbox(mailboxId, "read");
				if ("error" in scoped) return mcpError(scoped.error);
				const result = await runMailboxRead(
					scoped.mailboxId,
					() => toolListEmails(env, scoped.mailboxId, { folder, limit, page }),
				);
				return result.status === "success"
					? mcpText(result.value)
					: result.response;
			},
		);

		// ── get_email ──────────────────────────────────────────────
		this.server.tool(
			"get_email",
			"Get a single email with its full body content. Use this to read the actual content of an email.",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				emailId: z.string().describe("The email ID to retrieve"),
			},
			async ({ mailboxId, emailId }) => {
				const scoped = this.#resolveMailbox(mailboxId, "read");
				if ("error" in scoped) return mcpError(scoped.error);
				const read = await runMailboxRead(
					scoped.mailboxId,
					() => toolGetEmail(env, scoped.mailboxId, emailId),
				);
				if (read.status !== "success") return read.response;
				if ("error" in read.value) {
					return {
						content: [{ type: "text" as const, text: "Email not found" }],
						isError: true,
					};
				}
				return mcpText(read.value);
			},
		);

		// ── get_thread ─────────────────────────────────────────────
		this.server.tool(
			"get_thread",
			"Get all emails in a conversation thread. Returns all messages sorted chronologically.",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				threadId: z
					.string()
					.describe("The thread_id to retrieve all messages for"),
			},
			async ({ mailboxId, threadId }) => {
				const scoped = this.#resolveMailbox(mailboxId, "read");
				if ("error" in scoped) return mcpError(scoped.error);
				const result = await runMailboxRead(
					scoped.mailboxId,
					() => toolGetThread(env, scoped.mailboxId, threadId),
				);
				return result.status === "success"
					? mcpText(result.value)
					: result.response;
			},
		);

		// ── search_emails ──────────────────────────────────────────
		this.server.tool(
			"search_emails",
			"Search for emails matching a query across subject and body fields.",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				query: z.string().describe("Search query to match against subject and body"),
				folder: z
					.string()
					.optional()
					.describe("Optional folder to restrict search to"),
			},
			async ({ mailboxId, query, folder }) => {
				const scoped = this.#resolveMailbox(mailboxId, "read");
				if ("error" in scoped) return mcpError(scoped.error);
				const result = await runMailboxRead(
					scoped.mailboxId,
					() => toolSearchEmails(env, scoped.mailboxId, { query, folder }),
				);
				return result.status === "success"
					? mcpText(result.value)
					: result.response;
			},
		);

		// ── draft_reply ────────────────────────────────────────────
		this.server.tool(
			"draft_reply",
			"Draft a reply to an email and save it to the Drafts folder. Does NOT send — saves a draft for review.",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				originalEmailId: z
					.string()
					.describe("The ID of the email being replied to"),
				to: z.string().email().describe("Recipient email address"),
				subject: z.string().describe("Subject line (usually 'Re: ...')"),
				bodyHtml: z
					.string()
					.describe("The HTML body of the reply"),
			},
			async ({ mailboxId, originalEmailId, to, subject, bodyHtml }, extra) => {
				const scoped = this.#resolveMailbox(mailboxId, "write");
				if ("error" in scoped) return mcpError(scoped.error);
				const actor = { kind: "mcp" as const, id: this.props?.userId };
				const result = await runMailboxMutation(
					scoped.mailboxId,
					() => toolDraftReply(env, scoped.mailboxId, {
						originalEmailId,
						to,
						subject,
						body: bodyHtml,
						isPlainText: false,
						runVerifyDraft: true,
					}, actor, {
						surface: "mcp",
						toolName: "draft_reply",
						sessionId: extra.sessionId ?? this.getSessionId(),
						requestId: extra.requestId,
					}),
				);
				return result.status === "success"
					? mcpResult(result.value)
					: result.response;
			},
		);

		// ── create_draft ───────────────────────────────────────────
		this.server.tool(
			"create_draft",
			"Create a new draft email. Can be a new email or a reply draft.",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				to: z
					.string()
					.optional()
					.describe("Recipient email address (optional for early drafts)"),
				subject: z.string().describe("Subject line"),
				bodyHtml: z.string().describe("The HTML body of the draft"),
				in_reply_to: z
					.string()
					.optional()
					.describe("The ID of the email this draft is replying to (optional)"),
				thread_id: z
					.string()
					.optional()
					.describe("Thread ID to attach this draft to (optional)"),
			},
			async ({ mailboxId, to, subject, bodyHtml, in_reply_to, thread_id }, extra) => {
				const scoped = this.#resolveMailbox(mailboxId, "write");
				if ("error" in scoped) return mcpError(scoped.error);
				const actor = { kind: "mcp" as const, id: this.props?.userId };
				const read = await runMailboxMutation(
					scoped.mailboxId,
					() => toolDraftEmail(env, scoped.mailboxId, {
						to: to || "",
						subject,
						body: bodyHtml,
						isPlainText: false,
						runVerifyDraft: true,
						in_reply_to,
						thread_id,
					}, actor, {
						surface: "mcp",
						toolName: "create_draft",
						sessionId: extra.sessionId ?? this.getSessionId(),
						requestId: extra.requestId,
					}),
				);
				if (read.status !== "success") return read.response;
				if ("error" in read.value) {
					return mcpResult(read.value);
				}
				return mcpText({
					status: "draft_created",
					draftId: read.value.draftId,
					threadId: read.value.threadId,
					replayed: read.value.replayed,
					message: read.value.message,
				});
			},
		);

		// ── update_draft ───────────────────────────────────────────
		this.server.tool(
			"update_draft",
			"Update an existing draft email's content.",
			{
				mailboxId: z.string().optional().describe(MAILBOX_ARG_DESCRIPTION),
				draftId: z.string().describe("The ID of the draft to update"),
				draftVersion: z
					.number()
					.int()
					.min(1)
					.describe("The exact draft_version returned when the draft was read"),
				to: z
					.string()
					.optional()
					.describe("Updated recipient email address"),
				subject: z.string().optional().describe("Updated subject line"),
				bodyHtml: z.string().optional().describe("Updated HTML body"),
			},
			async (input, extra) => {
				const { mailboxId } = input;
				const scoped = this.#resolveMailbox(mailboxId, "write");
				if ("error" in scoped) return mcpError(scoped.error);
				const actor = { kind: "mcp" as const, id: this.props?.userId };
				const read = await runMailboxMutation(
					scoped.mailboxId,
					() => toolUpdateDraft(env, scoped.mailboxId, input, actor, {
						surface: "mcp",
						toolName: "update_draft",
						sessionId: extra.sessionId ?? this.getSessionId(),
						requestId: extra.requestId,
					}),
				);
				if (read.status !== "success") return read.response;
				if ("error" in read.value) {
					if (read.value.error === "Draft not found") {
						return {
							content: [{ type: "text" as const, text: "Draft not found" }],
							isError: true,
						};
					}
					return mcpResult(read.value);
				}
				return mcpText(read.value);
			},
		);

		const quizEnabled = quizFeatureOn(env);
		if (!quizEnabled || this.props?.role !== "ADMIN") return;
		const quizAllowed = (scope: "quiz.read" | "quiz.write") =>
			hasQuizScope(quizEnabled, this.props, scope, (id) => getUserById(env, id));
		const readQuizzes = async (read: () => Promise<unknown>) => {
			try {
				return mcpText(await runLiveAuthorizedRead(() => quizAllowed("quiz.read"), read));
			} catch (error) {
				const response = liveReadFailure(error);
				if (response) return response;
				throw error;
			}
		};
		this.server.tool("quiz_overview", "List quizzes and their release status. Admin only.", {}, () => readQuizzes(async () =>
			(await listQuizzes(env)).map((quiz) => ({
				id: quiz.id, title: quiz.title_en, status: quiz.status, released: quiz.results_released_at !== null,
			})),
		));
		this.server.tool("quiz_results", "Read marks and submission status for a quiz. Admin only.", {
			quiz: z.string().describe("Quiz id or key"),
		}, ({ quiz: ref }) => readQuizzes(async () => {
			const quiz = await getQuizById(env, ref) ?? await getQuizByKey(env, ref);
			if (!quiz) return { error: "Quiz could not be found." };
			return (await listAttempts(env, quiz.id)).map((attempt) => ({
				personId: attempt.user_id, status: attempt.status, score: attempt.total_score, total: attempt.total_max,
			}));
		}));
		this.server.tool("quiz_mark_queue", "Read the next unmarked short answer and its rubric. Admin only.", {
			quizId: z.string().describe("Quiz id from quiz_overview"),
		}, ({ quizId }) => readQuizzes(() => quizMarkQueue(env, quizId)));
		this.server.tool("quiz_grade_answer", "Mark an unmarked short answer and optionally leave a note. Admin only.", {
			quizId: z.string(), personId: z.string(), questionId: z.string(), points: z.number(), note: z.string().max(20_000).optional(),
		}, async ({ quizId, personId, questionId, points, note }) => {
			if (!(await quizAllowed("quiz.write"))) return mcpError("Quiz marking requires an active admin with quiz.write access.");
			const quiz = await getQuizById(env, quizId);
			if (!quiz) return mcpError("Quiz could not be found.");
			const result = await markShortAnswer(env, quiz, questionId, personId, points, note ?? "");
			return result === "saved" ? mcpText({ saved: true }) : mcpError(result === "invalid"
				? "Choose a score in half-point steps within the question's range." : "This answer is no longer waiting for a mark.");
		});

	}
}
