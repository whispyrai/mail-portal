import { Hono, type Context } from "hono";
import { stream } from "hono/streaming";
import { z } from "zod";
import type { Env } from "../../types.ts";
import type { SessionClaims } from "../auth.ts";
import { getFullEmail, getMailboxStub } from "../email-helpers.ts";
import { resolveLiveSessionUser } from "../live-session.ts";
import { LiveReadAuthorizationError, LiveReadAuthorizationUnavailableError, runLiveAuthorizedRead } from "../live-authorized-read.ts";
import { hasExactLiveMailboxAccess, runLiveMailboxAuthorizedRead } from "../live-mailbox-authorization.ts";
import { SearchQueryError } from "../../../shared/mail-search.ts";
import { writingBody } from "./thread.ts";
import { prepareMailboxDraft, readDraftGreeting, readDraftThread, readPreparedReply, readyDraft, writeDraftGreeting } from "./prepare-draft.ts";
import { conversationBrief, translateMessage } from "./conversation.ts";
import { draftSchema, NothingToAnswer, UnsupportedDraft, type DraftProgress } from "./drafts.ts";
import { readAiUsage } from "./projection.ts";
import { AiPaused, AiTimedOut } from "./usage.ts";
import {
	companySchema, readCompanyNotes, writeCompanyNotes,
} from "./writing.ts";

type AiRouteContext = { Bindings: Env; Variables: { session?: SessionClaims; authorizedMailboxId: string } };
type AiContext = Context<AiRouteContext>;
const mailboxRoutes = new Hono<AiRouteContext>();
export const mailAiRoutes = new Hono<AiRouteContext>();
const BOX = "/api/v1/mailboxes/:mailboxId/ai";
const TEAM = "/api/v1/admin/ai";
class AiRequestError extends Error {
	readonly status: 400 | 401 | 403 | 404 | 409 | 413;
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
	if (error instanceof AiTimedOut) return c.json({ error: "Couldn’t write this one. Try again." }, 504);
	if (error instanceof AiPaused) return c.json({ state: "budget_paused", message: error.message }, 200);
	if (error instanceof NothingToAnswer) return c.json({ state: "nothing_to_answer", message: error.message, canWriteAnyway: error.canWriteAnyway }, 200);
	if (error instanceof UnsupportedDraft) return c.json({ state: "unsupported", message: error.message }, 200);
	if (error instanceof SearchQueryError) return c.json({ error: error.message, code: error.code }, 400);
	if (error instanceof AiRequestError) return c.json({ error: error.message }, error.status);
	if (error instanceof LiveReadAuthorizationError) return c.json({ error: "Forbidden" }, 403);
	if (error instanceof LiveReadAuthorizationUnavailableError) return c.json({ error: "Authorization unavailable" }, 503);
	return c.json({ error: "AI is temporarily unavailable" }, 502);
};
mailAiRoutes.onError(errors);
mailboxRoutes.onError(errors);

/** Why an AI draft or Brief came back without one, as its operation records it. */
const failureCode = (error: unknown) =>
	error instanceof AiTimedOut ? "timeout"
	: error instanceof AiPaused ? "budget_paused"
	: error instanceof NothingToAnswer ? "nothing_to_answer"
	: error instanceof UnsupportedDraft ? "unsupported"
	: "unavailable";

/**
 * An AI draft or Brief about a conversation is an operation: its row says requested, writing, ready or failed to every
 * open tab, and to this one after a reload. The words themselves still stream on the request. A Brief already written
 * answers from cache at once, so it only gets a row once it has taken longer than a moment (`after`).
 */
async function asOperation<T>(c: AiContext, kind: "draft" | "brief", conversationId: string | null, signal: AbortSignal, run: (writing: () => void) => Promise<T>, after = 0) {
	const actor = c.var.session?.sub;
	if (!conversationId || !actor) return run(() => {});
	const stub = getMailboxStub(c.env, c.var.authorizedMailboxId);
	const id = `${kind}_${crypto.randomUUID()}`;
	let written = Promise.resolve();
	let opened = false;
	// Rows are written one after another, so "ready" never lands before the "writing" it follows.
	const record = (state: "queued" | "running" | "done" | "failed" | "cancelled", error?: unknown) => {
		if (state === "queued" || state === "running") opened = true;
		else if (!opened) return written;
		written = written.then(() => stub.recordWork({
			id, kind, conversationId, state, actor: { kind: "user", id: actor },
			error: state === "failed" ? { code: failureCode(error), retryable: !(error instanceof UnsupportedDraft || error instanceof NothingToAnswer) } : null,
		})).then(() => undefined, (failure: unknown) => console.warn("[ai] operation row not written", { kind, state, error: failure instanceof Error ? failure.name : "Unknown" }));
		return written;
	};
	const slow = after ? setTimeout(() => void record("running"), after) : (void record("queued"), undefined);
	let writing = false;
	try {
		const result = await run(() => {
			if (writing) return;
			writing = true;
			void record("running");
		});
		clearTimeout(slow);
		await record("done");
		return result;
	} catch (error) {
		clearTimeout(slow);
		await record(signal.aborted ? "cancelled" : "failed", error);
		throw error;
	}
}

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

export const threadFrom = readDraftThread;

mailboxRoutes.get("/conversations/:id/prepared-reply", async (c) => {
	const messageId = c.req.query("messageId");
	const draft = messageId ? await mailbox(c, ({ id }) => readPreparedReply(c.env, id, c.req.param("id"), messageId)) : null;
	return c.json(draft ? readyDraft(draft) : null, 200, { "cache-control": "no-store" });
});

const greetingInput = z.object({ greeting: z.string().trim().max(80).refine((value) => !/[\r\n]/u.test(value)) });
mailboxRoutes.get("/greeting", async (c) => c.json(await mailbox(c, async ({ id, owner, actor }) => ({
	greeting: await readDraftGreeting(c.env, id) ?? "",
	canManage: owner === actor || await adminAccess(c)(),
}))));
mailboxRoutes.put("/greeting", async (c) => {
	const { greeting } = await jsonInput(c, greetingInput);
	return c.json(await mailbox(c, async ({ id, owner, actor }) => {
		if (owner !== actor && !await adminAccess(c)()) throw new AiRequestError(403, "Administrator access is required");
		return { greeting: await writeDraftGreeting(c.env, id, greeting), canManage: true };
	}));
});

mailboxRoutes.post("/draft", async (c) => {
	const request = await jsonInput(c, draftSchema);
	const id = c.var.authorizedMailboxId;
	const source = ("threadMailboxId" in request && request.threadMailboxId?.toLowerCase()) || id;
	const session = c.var.session;
	if (!session) throw new AiRequestError(401, "Unauthorized");
	const generate = (signal: AbortSignal, progress?: DraftProgress) => mailbox(c, async (scope) => {
		const draft = async () => {
			const thread = "conversationId" in request
				? await readDraftThread(source === scope.id ? scope.stub : getMailboxStub(c.env, source), request.conversationId, c.env)
				: [];
			return prepareMailboxDraft(c.env, scope, request, thread, {
				signal, progress, defer: (work) => c.executionCtx.waitUntil(work.catch(() => undefined)),
			});
		};
		return source === scope.id ? draft() : runLiveMailboxAuthorizedRead(c.env, {
			mailboxId: source, userId: scope.actor, sessionVersion: session.sessionVersion,
		}, draft);
	});

	const conversationId = "conversationId" in request ? request.conversationId : null;
	c.header("cache-control", "no-store");
	if (c.req.header("accept") !== "application/x-ndjson") {
		return c.json(readyDraft(await asOperation(c, "draft", conversationId, c.req.raw.signal, () => generate(c.req.raw.signal))));
	}

	c.header("content-type", "application/x-ndjson; charset=UTF-8");
	return stream(c, async (output) => {
		const cancelled = new AbortController();
		output.onAbort(() => cancelled.abort());
		const signal = AbortSignal.any([c.req.raw.signal, cancelled.signal]);
		const authorize = () => Promise.all([...new Set([id, source])].map((mailboxId) =>
			hasExactLiveMailboxAccess(c.env, mailboxId, session.sub, session.sessionVersion)));
		let lastUpdate = 0;
		try {
			const result = await asOperation(c, "draft", conversationId, signal, (writing) => generate(signal, async (text) => {
				signal.throwIfAborted();
				if (text) writing();
				if (text && Date.now() - lastUpdate < 150) return;
				if (!(await authorize()).every(Boolean)) {
					const error = new LiveReadAuthorizationError();
					cancelled.abort(error);
					throw error;
				}
				lastUpdate = Date.now();
				await output.writeln(JSON.stringify({ state: "writing", text }));
			}));
			if (!signal.aborted) await output.writeln(JSON.stringify(readyDraft(result)));
		} catch (error) {
			if (output.aborted || c.req.raw.signal.aborted) return;
			const response = errors(error instanceof Error ? error : new Error(), c);
			const body = await response.json<object>();
			await output.writeln(JSON.stringify(response.ok ? body : { ...body, status: response.status }));
		}
	});
});

const brief = (fresh: boolean) => async (c: AiContext) => {
	const id = c.req.param("id")!;
	const result = await asOperation(c, "brief", id, c.req.raw.signal, () => mailbox(c, async (scope) => {
		const value = await conversationBrief(c.env, scope.id, id, await threadFrom(scope.stub, id, c.env),
			(work) => c.executionCtx.waitUntil(work.catch(() => undefined)), false, fresh, await scope.stub.getConversationLedger(id));
		if (value) await scope.stub.setBriefLine(id, value.about.text);
		return value;
	}), 400);
	return c.json(result ? { state: "ready", brief: result } : { state: "not_needed" });
};
mailboxRoutes.get("/conversations/:id/brief", brief(false));
// "Not right": write the Brief again from the mail.
mailboxRoutes.post("/conversations/:id/brief", brief(true));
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
		return m.sender_trust;
	});
	return c.json({ trust });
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
