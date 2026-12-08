import { Hono, type Context } from "hono";
import { z } from "zod";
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
import { AiPaused } from "./usage.ts";
import {
	companySchema, learnVoice, mailWritingText, readCompanyNotes, voiceSchema, writeBriefCorrection, writeCompanyNotes,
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
	id: string; actor: string; shared: boolean; stub: ReturnType<typeof getMailboxStub>;
}) => Promise<T>) {
	const session = c.var.session;
	if (!session) throw new AiRequestError(401, "Unauthorized");
	const id = c.var.authorizedMailboxId;
	const actor = session.sub;
	return runLiveMailboxAuthorizedRead(c.env, { mailboxId: id, userId: actor, sessionVersion: session.sessionVersion }, async () => {
		const row = await c.env.DB.prepare("SELECT type FROM mailboxes WHERE id = ?").bind(id).first<{ type: string }>();
		if (!row) throw new AiRequestError(404, "Mailbox was not found");
		return callback({ id, actor, shared: row.type === "SHARED", stub: getMailboxStub(c.env, id) });
	});
}

async function historyFrom(stub: ReturnType<typeof getMailboxStub>, actor: string) {
	return (stub as typeof stub & { getOwnSentWriting(userId: string): Promise<SentWritingHistory> }).getOwnSentWriting(actor);
}

export async function threadFrom(stub: ReturnType<typeof getMailboxStub>, id: string) {
	const { messages } = await getFullThread(stub, id);
	const evidence = (m: Pick<NonNullable<Awaited<ReturnType<typeof getFullEmail>>>, "id" | "sender" | "sender_name" | "subject" | "recipient" | "folder_id" | "body" | "body_text">) => ({
		id: m.id, sender: m.sender ?? "", senderName: m.sender_name ?? undefined, subject: m.subject ?? "", recipient: m.recipient ?? "",
		folderId: m.folder_id ?? undefined, body: mailWritingText(m.body ?? m.body_text),
	});
	if (messages.length) return messages.map(evidence);
	const email = await getFullEmail(stub, id);
	if (!email) throw new AiRequestError(404, "Conversation was not found");
	return [evidence(email)];
}

mailboxRoutes.post("/draft", async (c) => {
	const request = await jsonInput(c, draftSchema);
	const result = await mailbox(c, async ({ id, actor, shared, stub }) => {
		const threadId = "conversationId" in request ? request.conversationId : undefined;
		const [company, history, thread, settings] = await Promise.all([
			readCompanyNotes(c.env),
			shared || request.kind === "refine" ? null : historyFrom(stub, actor),
			threadId ? threadFrom(stub, threadId) : [],
			c.env.BUCKET.get(`mailboxes/${id}.json`).then((object) => object?.json<{ signature?: unknown }>()),
		]);
		const signature = normalizeEffectiveSignature(settings?.signature);
		const voice = history ? await learnVoice(c.env, id, actor, history, company) : null;
		return makeDraft(c.env, { request, mailboxId: id, actorUserId: actor, shared, company,
			voice: voice?.card ?? null, voiceSource: voice?.source, examples: voice?.examples ?? [],
			signature: signature.enabled ? signature.text : "", thread });
	});
	return c.json({ state: "ready", ...result, body: textToHtml(result.text) });
});

mailboxRoutes.get("/voice", async (c) => {
	const result = await mailbox(c, async ({ id, actor, shared, stub }) => {
		if (shared) return { state: "company", card: null };
		const [history, company] = await Promise.all([historyFrom(stub, actor), readCompanyNotes(c.env)]);
		const { card, source, edited } = await learnVoice(c.env, id, actor, history, company);
		return { state: "ready", card, source, edited };
	});
	return c.json(result);
});
mailboxRoutes.put("/voice", async (c) => {
	const card = await jsonInput(c, voiceSchema);
	const result = await mailbox(c, async ({ id, actor, shared, stub }) => {
		if (shared) throw new AiRequestError(403, "Shared mailboxes use company writing notes");
		const { total } = await historyFrom(stub, actor);
		await writeVoiceCard(c.env, id, actor, total, card);
		return { state: "ready", card, source: "settings", edited: true };
	});
	return c.json(result);
});
mailboxRoutes.get("/conversations/:id/brief", async (c) => {
	const id = c.req.param("id");
	const brief = await mailbox(c, async (scope) => conversationBrief(c.env, scope.id, id, await threadFrom(scope.stub, id)));
	return c.json(brief ? { state: "ready", brief } : { state: "not_needed" });
});
mailboxRoutes.put("/conversations/:id/brief/correction", async (c) => {
	const id = c.req.param("id");
	const { correction } = await jsonInput(c, z.object({ correction: z.string().trim().min(1).max(900) }));
	await mailbox(c, async (scope) => {
		await threadFrom(scope.stub, id);
		await writeBriefCorrection(c.env, scope.id, correction);
	});
	return c.json({ state: "saved" });
});
mailboxRoutes.post("/messages/:id/translate", async (c) => {
	const id = c.req.param("id");
	const { target } = await jsonInput(c, z.object({ target: z.enum(["en", "ar"]).optional() }));
	const result = await mailbox(c, async ({ id: mailboxId, stub }) => {
		const m = await getFullEmail(stub, id);
		if (!m) throw new AiRequestError(404, "Message was not found");
		return translateMessage(c.env, mailboxId, { id, sender: m.sender ?? "", subject: m.subject ?? "", body: m.body_text }, target);
	});
	return c.json({ state: "ready", ...result });
});

mailboxRoutes.post("/search", async (c) => {
	const input = await jsonInput(c, z.object({
		query: z.string().trim().min(1).max(500), timezone: z.string().trim().min(1).max(80),
		page: z.number().int().min(1).max(1000).default(1), limit: z.number().int().min(1).max(50).default(25),
	}));
	const result = await mailbox(c, ({ id, actor, stub }) => searchWithAi(c.env, {
		mailboxId: id, actorUserId: actor, stub, ...input, waitUntil: (work) => c.executionCtx.waitUntil(work),
	}));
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
