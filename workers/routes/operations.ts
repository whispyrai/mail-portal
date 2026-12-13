import { Hono, type Context } from "hono";
import type { Operation } from "../../shared/operation.ts";
import { actorFromSession } from "../lib/activity.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { listStableLiveMailboxes } from "../lib/live-mailbox-authorization.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import type { Env } from "../types.ts";
import { cancelDelivery, retryDelivery } from "./outbound-deliveries.ts";

export const operationRoutes = new Hono<{ Bindings: Env; Variables: { session?: SessionClaims } }>();

/**
 * Every live operation in the person's mailboxes: what a tab holds before the feed tells it what moved. A reload or a
 * second tab reads this, so a send's Undo and a campaign's count are never lost.
 */
operationRoutes.get("/api/v1/operations", async (c) => {
	const session = c.var.session;
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	const mailboxes = await listStableLiveMailboxes(c.env, session.sub, session.sessionVersion);
	const entries = await Promise.all(mailboxes.map(async ({ id }) => [id, await getMailboxStub(c.env, id).listOperations()] as const));
	return c.json({ mailboxes: Object.fromEntries(entries) as Record<string, Operation[]> });
});

type AppContext = Context<MailboxContext>;

async function operationOr404(c: AppContext) {
	return c.var.mailboxStub.getOperation(c.req.param("operationId")!);
}

/**
 * Undo or stop: a send still waiting goes back to its draft, a campaign stops (copies not yet gone are cancelled), a
 * draft or Brief being written stops.
 */
export async function handleCancelOperation(c: AppContext) {
	const operation = await operationOr404(c);
	if (!operation) return c.json({ error: "Operation not found" }, 404);
	if (operation.kind === "send") return cancelDelivery(c, operation.id);
	if (operation.kind === "campaign") {
		const stopped = await c.var.mailboxStub.cancelCampaign(operation.id, actorFromSession(c.get("session")));
		return stopped ? c.json({ operation: stopped }) : c.json({ error: "Every copy has already gone." }, 409);
	}
	const cancelled = await c.var.mailboxStub.recordWork({
		id: operation.id, kind: operation.kind, conversationId: operation.subject.id, state: "cancelled", actor: actorFromSession(c.get("session")),
	});
	return c.json({ operation: cancelled });
}

/** Retry: a failed send goes again as it was; a campaign's failed copies go again. */
export async function handleRetryOperation(c: AppContext) {
	const operation = await operationOr404(c);
	if (!operation) return c.json({ error: "Operation not found" }, 404);
	if (operation.kind === "send") return retryDelivery(c, operation.id);
	if (operation.kind === "campaign") return c.json(await c.var.mailboxStub.retryCampaign(operation.id, actorFromSession(c.get("session"))));
	return c.json({ error: "Ask for a new draft or Brief instead." }, 409);
}

/** A send's answer carries its operation, so its toast and row show at once, before the feed's next word. */
export async function withOperation<T extends { deliveryId: string }>(stub: MailboxContext["Variables"]["mailboxStub"], response: T) {
	return { ...response, operation: await stub.getOperation(response.deliveryId) };
}
