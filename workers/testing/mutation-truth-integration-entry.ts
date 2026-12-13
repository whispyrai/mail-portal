import type { ActivityActor } from "../lib/activity.ts";
import type { ConversationCommand } from "../../shared/conversation-state.ts";
import type { Env } from "../types.ts";
import { MailboxDO } from "../durableObject/index.ts";

const customer = (id: string, threadId: string | null, minute: number, read = false) => ({
	id,
	subject: "Customer question",
	sender: "customer@example.com",
	recipient: "team@example.com",
	date: new Date(Date.parse("2026-07-14T10:00:00.000Z") + minute * 60_000).toISOString(),
	body: "<p>Hello, can you help?</p>",
	read,
	thread_id: threadId,
});

/** The mailbox under workerd's own SQLite: the commands the app sends, and every row they leave behind. */
export class MutationTruthMailboxDO extends MailboxDO {
	async seedMutationTruthForTest() {
		const messages = [
			customer("message-1", "thread-1", 0),
			customer("message-2", "thread-1", 1, true),
			customer("message-3", null, 2),
			customer("message-4", "thread-2", 3),
		];
		for (const message of messages) await this.createEmail("inbox", message, [], { kind: "system" });
		return { status: "seeded" as const };
	}

	async replyForTest(id: string, threadId: string) {
		await this.createEmail("inbox", customer(id, threadId, 60), [], { kind: "system" });
	}

	mutationTruthStateForTest() {
		const sql = this.ctx.storage.sql;
		return {
			emails: sql.exec("SELECT id, folder_id AS folderId, read FROM emails ORDER BY id").toArray(),
			states: sql.exec("SELECT conversation_id AS conversationId, place, owed, read, later_until AS laterUntil FROM conversation_state ORDER BY conversation_id").toArray(),
			events: sql.exec("SELECT seq, conversation_id AS conversationId, batch, kind, actor_id AS actorId, undoes FROM conversation_events ORDER BY seq").toArray(),
			changes: sql.exec("SELECT sequence, resource, entity_id AS entityId, operation FROM mailbox_changes ORDER BY sequence").toArray(),
		};
	}
}

type MutationTruthStub = DurableObjectStub<MutationTruthMailboxDO>;

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		const stub = env.MAILBOX.get(env.MAILBOX.idFromName(url.searchParams.get("mailbox") ?? "team@example.com")) as MutationTruthStub;
		const body = request.method === "POST" ? await request.json() as unknown : null;
		if (url.pathname === "/seed") return Response.json(await stub.seedMutationTruthForTest());
		if (url.pathname === "/state") return Response.json(await stub.mutationTruthStateForTest());
		if (url.pathname === "/reply" && body) {
			const { id, threadId } = body as { id: string; threadId: string };
			await stub.replyForTest(id, threadId);
			return Response.json({ status: "created" });
		}
		if (url.pathname === "/command" && body) {
			const { actor, ...input } = body as {
				command: ConversationCommand | { kind: "undo"; batch: string }; conversationIds: string[]; batch?: string; actor: ActivityActor;
			};
			return Response.json(await stub.command(input, actor));
		}
		return Response.json({ error: "Not found" }, { status: 404 });
	},
};
