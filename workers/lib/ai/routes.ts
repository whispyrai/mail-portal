import { Hono, type Context } from "hono";
import { z } from "zod";
import { Folders } from "../../../shared/folders.ts";
import { listSenderTrust } from "./mail-signals.ts";
import type { Env } from "../../types.ts";
import type { SessionClaims } from "../auth.ts";
import { draftBodyHtml, getFullEmail, getMailboxStub } from "../email-helpers.ts";
import { resolveLiveSessionUser } from "../live-session.ts";
import { LiveReadAuthorizationError, LiveReadAuthorizationUnavailableError, runLiveAuthorizedRead } from "../live-authorized-read.ts";
import { runLiveMailboxAuthorizedRead } from "../live-mailbox-authorization.ts";
import { searchWithAi } from "../semantic-unified-search.ts";
import { SearchQueryError } from "../../../shared/mail-search.ts";
import { writingBody } from "./thread.ts";
import { prepareMailboxDraft, readDraftGreeting, readDraftThread, replyAvailability, writeDraftGreeting } from "./prepare-draft.ts";
import { conversationBrief, translateMessage } from "./conversation.ts";
import { draftSchema, NothingToAnswer, UnsupportedDraft } from "./drafts.ts";
import { readAiUsage } from "./projection.ts";
import { AiPaused, AiTimedOut, aiDeadline } from "./usage.ts";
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

const draftThread = (c: AiContext, from: string, mailboxId: string, actor: string, id: string) => {
	const read = () => readDraftThread(getMailboxStub(c.env, from), id, c.env);
	return from === mailboxId ? read() : runLiveMailboxAuthorizedRead(c.env, {
		mailboxId: from, userId: actor, sessionVersion: c.var.session?.sessionVersion,
	}, read);
};

mailboxRoutes.get("/conversations/:id/draft-availability", async (c) => {
	const from = c.req.query("threadMailboxId")?.toLowerCase();
	const availability = await mailbox(c, async (scope) => {
		const source = from || scope.id;
		const thread = await draftThread(c, source, scope.id, scope.actor, c.req.param("id"));
		const result = await replyAvailability(c.env, source, thread, c.req.query("messageId"));
		return result === "automatic" && source !== scope.id ? "manual" : result;
	});
	return c.json({ availability }, 200, { "cache-control": "no-store" });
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
	const signal = AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(12_000)]);
	const result = await aiDeadline(mailbox(c, async (scope) => {
		const thread = "conversationId" in request
			? await draftThread(c, request.threadMailboxId?.toLowerCase() || scope.id, scope.id, scope.actor, request.conversationId)
			: [];
		return prepareMailboxDraft(c.env, scope, request, thread, signal, false,
			(work) => c.executionCtx.waitUntil(work.catch(() => undefined)));
	}), 12_000);
	return c.json({ state: "ready", ...result, body: draftBodyHtml(result.text, result.ownerBlanks) }, 200, { "cache-control": "no-store" });
});

const brief = (fresh: boolean) => async (c: AiContext) => {
	const id = c.req.param("id")!;
	const result = await mailbox(c, async (scope) => {
		const value = await conversationBrief(c.env, scope.id, id, await threadFrom(scope.stub, id, c.env),
			(work) => c.executionCtx.waitUntil(work.catch(() => undefined)), false, fresh);
		if (value) await scope.stub.setBriefLine(id, value.about.text);
		return value;
	});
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
		if (m.folder_id === Folders.SENT || m.folder_id === Folders.DRAFT) return null;
		// A person's report lives in Suspicious with what the app caught itself (older reports in Spam still read as reported).
		return listSenderTrust(m, m.raw_headers);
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
		if (message.folder_id !== Folders.JUNK && await stub.moveEmail(id, Folders.JUNK, { kind: "user", id: actor }) !== true) {
			throw new AiRequestError(400, "Move the message out of Later before reporting it");
		}
		return message.folder_id === Folders.JUNK ? null : message.folder_id;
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
