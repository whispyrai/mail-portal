import { Hono, type Context } from "hono";
import { z } from "zod";
import { Folders } from "../../../shared/folders.ts";
import { FOLLOW_UP_PREWARM_PER_WEEK } from "./follow-up.ts";
import { listSenderTrust } from "./mail-signals.ts";
import type { CrossMailboxRow } from "../../../shared/conversation.ts";
import type { Env } from "../../types.ts";
import type { SessionClaims } from "../auth.ts";
import { getFullEmail, getFullThread, getMailboxStub, textToHtml } from "../email-helpers.ts";
import { resolveLiveSessionUser } from "../live-session.ts";
import { LiveReadAuthorizationError, LiveReadAuthorizationUnavailableError, runLiveAuthorizedRead } from "../live-authorized-read.ts";
import { runLiveMailboxAuthorizedRead } from "../live-mailbox-authorization.ts";
import { normalizeEffectiveSignature } from "../mailbox-signature-settings.ts";
import { searchWithAi } from "../semantic-unified-search.ts";
import { SearchQueryError } from "../../../shared/mail-search.ts";
import { conversationBrief, translateMessage } from "./conversation.ts";
import { draftSchema, makeDraft, UnsupportedDraft } from "./drafts.ts";
import { readAiUsage } from "./projection.ts";
import { AiPaused, AiTimedOut, aiDeadline } from "./usage.ts";
import {
	companySchema, extractSentSignature, learnVoice, mailWritingText, readCompanyNotes, voiceSchema, writeBriefCorrection, writeCompanyNotes,
	writeVoiceCard, type SentWritingHistory,
} from "./writing.ts";

type AiRouteContext = { Bindings: Env; Variables: { session?: SessionClaims; authorizedMailboxId: string } };
type AiContext = Context<AiRouteContext>;
const mailboxRoutes = new Hono<AiRouteContext>();
export const mailAiRoutes = new Hono<AiRouteContext>();
const BOX = "/api/v1/mailboxes/:mailboxId/ai";
const TEAM = "/api/v1/admin/ai";
class AiRequestError extends Error {
	readonly status: 400 | 401 | 403 | 404 | 413;
	constructor(status: AiRequestError["status"], message: string) {
		super(message);
		this.status = status;
	}
}

async function jsonInput<S extends z.ZodTypeAny>(c: AiContext, schema: S): Promise<z.output<S>> {
	const reader = c.req.raw.body?.getReader();
	if (!reader) throw new AiRequestError(400, "A request body is required");
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	while (true) {
		const part = await reader.read();
		if (part.done) break;
		bytes += part.value.byteLength;
		if (bytes > 24_000) {
			await reader.cancel();
			throw new AiRequestError(413, "Request is too large");
		}
		text += decoder.decode(part.value, { stream: true });
	}
	try { return schema.parse(JSON.parse(text + decoder.decode())); }
	catch { throw new AiRequestError(400, "Request is invalid"); }
}

function adminAccess(c: AiContext) {
	const session = c.var.session;
	if (!session) throw new AiRequestError(401, "Unauthorized");
	return async () => (await resolveLiveSessionUser(c.env, session))?.role === "ADMIN";
}

const errors = (error: Error, c: AiContext) => {
	if (error instanceof AiTimedOut) return c.json({ error: "Draft took too long. Regenerate to try again." }, 504);
	if (error instanceof AiPaused) return c.json({ state: "budget_paused", message: error.message }, 200);
	if (error instanceof UnsupportedDraft) return c.json({ state: "unsupported", message: error.message }, 200);
	if (error instanceof SearchQueryError) return c.json({ error: error.message, code: error.code }, 400);
	if (error instanceof AiRequestError) return c.json({ error: error.message }, error.status);
	if (error instanceof LiveReadAuthorizationError) return c.json({ error: "Forbidden" }, 403);
	if (error instanceof LiveReadAuthorizationUnavailableError) return c.json({ error: "Authorization unavailable" }, 503);
	return c.json({ error: "AI is temporarily unavailable" }, 502);
};
mailAiRoutes.onError(errors);
mailboxRoutes.onError(errors);

async function mailbox<T>(c: AiContext, callback: (scope: {
	id: string; actor: string; owner: string | null; shared: boolean; stub: ReturnType<typeof getMailboxStub>;
}) => Promise<T>) {
	const session = c.var.session;
	if (!session) throw new AiRequestError(401, "Unauthorized");
	const id = c.var.authorizedMailboxId;
	const actor = session.sub;
	return runLiveMailboxAuthorizedRead(c.env, { mailboxId: id, userId: actor, sessionVersion: session.sessionVersion }, async () => {
		const row = await c.env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ?").bind(id).first<{ type: string; owner_user_id: string | null }>();
		if (!row) throw new AiRequestError(404, "Mailbox was not found");
		return callback({ id, actor, owner: row.owner_user_id, shared: row.type === "SHARED", stub: getMailboxStub(c.env, id) });
	});
}

type MailStub = ReturnType<typeof getMailboxStub>;
async function historyFrom(stub: MailStub, actor: string) {
	return stub.getOwnSentWriting(actor);
}

async function personalHistory(env: Env, stub: MailStub, mailboxId: string, owner: string) {
	const own = await historyFrom(stub, owner);
	if (own.samples.length >= 40) return own;
	const recent = (await stub.getEmails({ folder: Folders.SENT, limit: 40 }))
		.filter((mail) => mail.sender?.toLowerCase() === mailboxId.toLowerCase() && !own.samples.some(({ id }) => id === mail.id));
	const key = `ai/imported-writing/${mailboxId}.json`;
	const prior = await (await env.BUCKET.get(key))?.json<{ ids: string[]; samples: SentWritingHistory["samples"] }>();
	const ids = recent.map(({ id }) => id);
	if (prior && JSON.stringify(prior.ids) === JSON.stringify(ids)) {
		return { total: own.total, samples: [...own.samples, ...prior.samples].slice(0, 40) };
	}
	const samples: SentWritingHistory["samples"] = [];
	for (let i = 0; i < recent.length; i += 8) {
		const batch = await Promise.all(recent.slice(i, i + 8).map(async (mail) => {
			const stored = await stub.getEmail(mail.id);
			if (stored?.recipient_memory_origin !== "admin_import") return null;
			const body = await writingBody(env, stub, stored, 2400);
			return body ? { id: mail.id, threadId: mail.thread_id ?? mail.id, subject: mail.subject ?? "",
				recipients: mail.recipient ?? "", body } : null;
		}));
		samples.push(...batch.filter((sample) => sample !== null));
	}
	await env.BUCKET.put(key, JSON.stringify({ ids, samples }));
	return { total: own.total, samples: [...own.samples, ...samples].slice(0, 40) };
}

async function writingBody(env: Env, stub: MailStub, mail: { id: string; body?: string | null; body_external?: boolean }, limit = 14_000) {
	if (mail.body_external) {
		const source = await stub.getEmailBodySource(mail.id);
		const part = source?.storage === "external"
			? [...source.parts].sort((a, b) => Number(a.contentType !== "text/plain") - Number(b.contentType !== "text/plain"))[0] : undefined;
		if (part) {
			const object = await env.BUCKET.get(part.r2Key, { range: { offset: 0, length: Math.min(part.byteLength, limit * 4) } });
			if (object) return mailWritingText(await object.text()).slice(0, limit);
		}
	}
	return mailWritingText(mail.body ?? "").slice(0, limit);
}

export async function threadFrom(stub: MailStub, id: string, env?: Env) {
	const { messages } = await getFullThread(stub, id);
	const evidence = async (m: Omit<NonNullable<Awaited<ReturnType<typeof getFullEmail>>>, "body_html">) => ({
		id: m.id, sender: m.sender ?? "", senderName: m.sender_name ?? undefined, subject: m.subject ?? "", recipient: m.recipient ?? "",
		folderId: m.folder_id ?? undefined, rawHeaders: m.raw_headers, body: env
			? await writingBody(env, stub, m) : mailWritingText(m.body ?? m.body_text),
	});
	const list = messages.length ? messages : [await getFullEmail(stub, id)].filter((mail) => mail !== null);
	if (!list.length) throw new AiRequestError(404, "Conversation was not found");
	return Promise.all(list.filter((mail) => ![Folders.DRAFT, Folders.OUTBOX].some((folder) => folder === mail.folder_id)).map(evidence));
}

type DraftScope = { id: string; actor: string; owner: string | null; shared: boolean; stub: MailStub };

async function prepareDraft(
	env: Env, scope: DraftScope, request: z.output<typeof draftSchema>, sessionVersion: number | undefined,
	live?: { onText(body: string): void; defer(work: Promise<unknown>): void },
) {
	const { id, actor, owner, shared, stub } = scope;
	const threadId = "conversationId" in request ? request.conversationId : undefined;
	const threadMailboxId = "threadMailboxId" in request ? request.threadMailboxId?.toLowerCase() ?? id : id;
	const threadRead = () => threadId ? threadFrom(getMailboxStub(env, threadMailboxId), threadId, env) : [];
	const [company, history, thread, settings] = await Promise.all([
		readCompanyNotes(env),
		owner && request.kind !== "refine" ? personalHistory(env, stub, id, owner) : null,
		threadMailboxId === id ? threadRead() : runLiveMailboxAuthorizedRead(env, {
			mailboxId: threadMailboxId, userId: actor, sessionVersion,
		}, async () => threadRead()),
		env.BUCKET.get(`mailboxes/${id}.json`).then((object) => object?.json<{ signature?: unknown; fromName?: string }>()),
	]);
	const signature = normalizeEffectiveSignature(settings?.signature);
	const voice = history && owner ? await learnVoice(env, id, owner, history, company, undefined, live?.defer) : null;
	const sourced = history?.samples.map((sample) => ({ ...sample, body: mailWritingText(sample.body) }))
		.filter(({ body }) => body.length >= 15) ?? [];
	const extracted = owner && !signature.text ? extractSentSignature(sourced, id) : "";
	const senderName = settings?.fromName?.trim() || thread.find((mail) => mail.sender.toLowerCase() === id)?.senderName ||
		(!shared ? id.split("@")[0]?.replace(/[._-]+/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) : undefined);
	return makeDraft(env, { request, mailboxId: id, actorUserId: actor, shared, company, senderName,
		voice: voice?.card ?? null, voiceSource: !voice?.edited && sourced.length ? "sent" : voice?.source,
		examples: voice?.examples.length ? voice.examples : !voice?.edited ? sourced : [],
		signature: signature.enabled ? signature.text : extracted, thread, threadMailboxId, onText: live?.onText });
}

/** Cache the highest candidates on the first Follow Up visit each week. No compose or send state is created. */
export async function prewarmFollowUpDrafts(env: Env, session: SessionClaims, rows: CrossMailboxRow[]) {
	if (!env.AI) return;
	const byMailbox = new Map<string, CrossMailboxRow[]>();
	for (const row of rows) {
		const candidates = byMailbox.get(row.mailboxId) ?? [];
		candidates.push(row);
		byMailbox.set(row.mailboxId, candidates);
	}
	await Promise.allSettled([...byMailbox].map(async ([id, candidates]) => {
		await runLiveMailboxAuthorizedRead(env, { mailboxId: id, userId: session.sub, sessionVersion: session.sessionVersion }, async () => {
			const box = await env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ? AND is_active = 1")
				.bind(id).first<{ type: string; owner_user_id: string | null }>();
			if (!box || (box.type !== "SHARED" && box.owner_user_id !== session.sub)) return;
			const cutoff = Math.floor(Date.now() / (7 * 86_400_000));
			const key = `ai/follow-up-warm/${id}.json`;
			const prior = await env.BUCKET.get(key);
			if (await prior?.json<number>() === cutoff) return;
			const claimed = await env.BUCKET.put(key, JSON.stringify(cutoff),
				{ onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" } });
			if (!claimed) return;
			const scope = { id, actor: session.sub, owner: box.owner_user_id, shared: box.type === "SHARED", stub: getMailboxStub(env, id) };
			await Promise.allSettled(candidates.slice(0, FOLLOW_UP_PREWARM_PER_WEEK).map(({ conversation_id }) =>
				prepareDraft(env, scope, { kind: "follow-up", conversationId: conversation_id }, session.sessionVersion)));
		});
	}));
}

/** Newline-delimited JSON: the body as it is written ({delta} or, after a restart, {text}), then one final line, the ready draft, a held state or {error, status}. */
mailboxRoutes.post("/draft", async (c) => {
	const request = await jsonInput(c, draftSchema);
	const encoder = new TextEncoder();
	return new Response(new ReadableStream<Uint8Array>({
		async start(stream) {
			const send = (line: object) => stream.enqueue(encoder.encode(`${JSON.stringify(line)}\n`));
			let shown = "";
			const onText = (text: string) => {
				send(text.startsWith(shown) ? { delta: text.slice(shown.length) } : { text });
				shown = text;
			};
			try {
				const result = await aiDeadline(mailbox(c, (scope) => prepareDraft(c.env, scope, request, c.var.session?.sessionVersion,
					{ onText, defer: (work) => c.executionCtx.waitUntil(work) })), 15_000);
				send({ state: "ready", ...result, body: textToHtml(result.text) });
			} catch (error) {
				const answer = errors(error as Error, c);
				send({ ...await answer.json(), status: answer.status });
			}
			stream.close();
		},
	}), { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
});

mailboxRoutes.get("/voice", async (c) => {
	const result = await mailbox(c, async ({ id, owner, shared, stub }) => {
		if (shared || !owner) return { state: "company", card: null };
		const [history, company] = await Promise.all([personalHistory(c.env, stub, id, owner), readCompanyNotes(c.env)]);
		const { card, source, edited } = await learnVoice(c.env, id, owner, history, company);
		return { state: "ready", card, source, edited };
	});
	return c.json(result);
});
mailboxRoutes.get("/signature-suggestion", async (c) => {
	const signature = await mailbox(c, async ({ id, owner, stub }) =>
		owner ? extractSentSignature((await personalHistory(c.env, stub, id, owner)).samples, id) : "");
	return c.json({ signature });
});
mailboxRoutes.put("/voice", async (c) => {
	const card = await jsonInput(c, voiceSchema);
	const result = await mailbox(c, async ({ id, actor, owner, shared, stub }) => {
		if (shared || actor !== owner) throw new AiRequestError(403, "Shared mailboxes use company writing notes");
		const { total } = await historyFrom(stub, actor);
		await writeVoiceCard(c.env, id, actor, total, card);
		return { state: "ready", card, source: "settings", edited: true };
	});
	return c.json(result);
});
mailboxRoutes.get("/conversations/:id/brief", async (c) => {
	const id = c.req.param("id");
	const brief = await mailbox(c, async (scope) => conversationBrief(c.env, scope.id, id, await threadFrom(scope.stub, id, c.env)));
	return c.json(brief ? { state: "ready", brief } : { state: "not_needed" });
});
mailboxRoutes.put("/conversations/:id/brief/correction", async (c) => {
	const id = c.req.param("id");
	const { correction } = await jsonInput(c, z.object({ correction: z.string().trim().min(1).max(900) }));
	await mailbox(c, async (scope) => {
		await threadFrom(scope.stub, id, c.env);
		await writeBriefCorrection(c.env, scope.id, correction, id);
	});
	return c.json({ state: "saved" });
});
mailboxRoutes.post("/messages/:id/translate", async (c) => {
	const id = c.req.param("id");
	const { target } = await jsonInput(c, z.object({ target: z.enum(["en", "ar"]).optional() }));
	const result = await mailbox(c, async ({ id: mailboxId, stub }) => {
		const m = await getFullEmail(stub, id);
		if (!m) throw new AiRequestError(404, "Message was not found");
		return translateMessage(c.env, mailboxId, { id, sender: m.sender ?? "", subject: m.subject ?? "", body: await writingBody(c.env, stub, m) }, target);
	});
	return c.json({ state: "ready", ...result });
});

mailboxRoutes.get("/messages/:id/trust", async (c) => {
	const trust = await mailbox(c, async ({ stub }) => {
		const m = await stub.getEmail(c.req.param("id"));
		if (!m) throw new AiRequestError(404, "Message was not found");
		if (m.folder_id === Folders.SENT || m.folder_id === Folders.DRAFT) return null;
		return m.folder_id === Folders.SPAM ? "reported" : listSenderTrust(m, m.raw_headers);
	});
	return c.json({ trust });
});
mailboxRoutes.post("/messages/:id/report-phishing", async (c) => {
	const previousFolderId = await mailbox(c, async ({ stub, actor }) => {
		const id = c.req.param("id");
		const message = await stub.getEmail(id);
		if (!message || !message.folder_id || message.folder_id === Folders.SENT || message.folder_id === Folders.DRAFT) {
			throw new AiRequestError(404, "Message was not found");
		}
		if (message.folder_id !== Folders.SPAM && await stub.moveEmail(id, Folders.SPAM, { kind: "user", id: actor }) !== true) {
			throw new AiRequestError(400, "Move the message out of Later before reporting it");
		}
		return message.folder_id === Folders.SPAM ? null : message.folder_id;
	});
	return c.json({ state: "reported", previousFolderId });
});

mailboxRoutes.post("/search", async (c) => {
	const input = await jsonInput(c, z.object({
		query: z.string().trim().min(1).max(500), timezone: z.string().trim().min(1).max(80),
		page: z.number().int().min(1).max(1000).default(1), limit: z.number().int().min(1).max(50).default(25),
		files: z.boolean().optional(),
	}));
	const result = await mailbox(c, async ({ id, actor, stub }) => {
		const results = await searchWithAi(c.env, {
			mailboxId: id, actorUserId: actor, stub, ...input, waitUntil: (work) => c.executionCtx.waitUntil(work),
		});
		if (!input.files) return results;
		const filenames = results.filters?.filename ?? [];
		const files = await Promise.all(results.results.map(async ({ lexical }) => {
			if (!lexical) return [];
			const message = await stub.getEmail(lexical.id);
			const attachments = (message?.attachments ?? []).filter(({ filename, disposition }) =>
				disposition?.toLowerCase() !== "inline" && (!filenames.length || filenames.some((filter) =>
					filename?.toLowerCase().includes(filter.toLowerCase()))));
			return (await Promise.all(attachments.map((attachment) => stub.getMailboxAttachment(attachment.id)))).filter((file) => file !== null);
		}));
		return { files: files.flat(), totalCount: results.totalCount, filters: results.filters };
	});
	return c.json(result);
});

mailAiRoutes.route(BOX, mailboxRoutes);
mailAiRoutes.get(`${TEAM}/company`, async (c) => {
	const notes = await runLiveAuthorizedRead(adminAccess(c), () => readCompanyNotes(c.env));
	return c.json({ notes });
});
mailAiRoutes.put(`${TEAM}/company`, async (c) => {
	const data = await jsonInput(c, companySchema);
	if (!await adminAccess(c)()) throw new AiRequestError(403, "Administrator access is required");
	return c.json({ notes: await writeCompanyNotes(c.env, data) });
});
mailAiRoutes.get(`${TEAM}/usage`, async (c) => {
	const usage = await runLiveAuthorizedRead(adminAccess(c), () => readAiUsage(c.env));
	return c.json(usage);
});
