import type { ActivityActor } from "../lib/activity.ts";
import type { ConversationCommand } from "../../shared/conversation-state.ts";
import type { Env } from "../types.ts";
import { MailboxDO } from "../durableObject/index.ts";
import { apply } from "../durableObject/commands.ts";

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

	/** A blocked sender's mail and an ordinary one, arriving live: who each teaches the mailbox. */
	async junkArrivalForTest() {
		this.ctx.storage.sql.exec("INSERT INTO sender_decisions (address, decision, decided_at) VALUES ('blocked@example.com', 'blocked', '2026-07-14T09:00:00.000Z')");
		for (const sender of ["blocked@example.com", "known@example.com"]) {
			await this.createEmail("inbox", { ...customer(`from-${sender}`, null, 90), sender, recipient_memory_origin: "live_inbound" }, [], { kind: "system" }, "team@example.com");
		}
		const sql = this.ctx.storage.sql;
		return {
			places: sql.exec("SELECT conversation_id AS id, place FROM conversation_state WHERE conversation_id LIKE 'from-%' ORDER BY 1").toArray(),
			remembered: sql.exec("SELECT DISTINCT address FROM recipient_interactions ORDER BY 1").toArray().map((row) => row.address),
			people: sql.exec("SELECT address FROM mail_people ORDER BY 1").toArray().map((row) => row.address),
		};
	}

	/** One person's mailbox as the feed gives it: first, after one live arrival, and again with nothing new. */
	async feedForTest() {
		const viewer = { userId: "hesham", email: "hesham@example.com", conversationId: null, state: "viewing" as const };
		const first = await this.feed(null, viewer, null, true);
		await this.createEmail("inbox", { ...customer("just-in", null, 200), subject: "Your code is 4821", recipient_memory_origin: "live_inbound" }, [], { kind: "system" }, "team@example.com");
		const next = await this.feed(first.nextCursor, viewer, null, true);
		return { first, next, quiet: await this.feed(next.nextCursor, viewer, null, true), teammate: await this.feed(first.nextCursor, viewer, null, false) };
	}

	/** Someone allowed long ago is blocked, then the block is undone. */
	async blockForTest() {
		const sql = this.ctx.storage.sql;
		const actor = { kind: "user" as const, id: "hesham" };
		const now = () => ({
			decision: sql.exec("SELECT decision FROM sender_decisions WHERE address = 'known@example.com'").toArray()[0]?.decision ?? null,
			place: sql.exec("SELECT place FROM conversation_state WHERE conversation_id = 'from-known@example.com'").one().place,
		});
		sql.exec("INSERT INTO sender_decisions (address, decision, decided_at) VALUES ('known@example.com', 'allowed', '2026-07-14T09:00:00.000Z')");
		const { conversations } = await this.decideSender("known@example.com", "blocked", "batch-1", actor);
		const [message] = await this.getThreadEmails("from-known@example.com");
		const blocked = { ...now(), answered: conversations.at(-1), message: { place: message.place, seq: message.state_seq, trust: message.sender_trust } };
		await this.decideSender("known@example.com", null, "batch-1", actor);
		return { blocked, undone: now() };
	}

	/** Two teammates' unsent drafts on one shared mailbox: what each read path gives one of them. */
	async draftsForTest(viewer: string) {
		for (const [id, author] of [["draft-hesham", "hesham"], ["draft-ibrahem", "ibrahem"]] as const) {
			await this.createEmail("draft", { ...customer(id, `thread-${id}`, 120), sender: "team@example.com", body: "<p>Budget for Q1</p>" }, [], { kind: "user", id: author });
			apply(this.ctx.storage.sql, { actor: { kind: "user", id: author }, command: { kind: "draft", emailId: id }, conversationIds: [`thread-${id}`] });
		}
		const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();
		return {
			listed: ids(await this.getEmails({ folder: "draft", viewer })),
			counted: await this.countEmails({ folder: "draft", viewer }),
			opened: ids([await this.getEmail("draft-hesham", viewer), await this.getEmail("draft-ibrahem", viewer)].filter((row) => row !== null)),
			badge: (await this.getFolders(viewer)).find((folder) => folder.id === "draft")?.unreadCount,
			found: ids(await this.searchEmails({ query: "budget", viewer })),
		};
	}

	mutationTruthStateForTest() {
		const sql = this.ctx.storage.sql;
		return {
			emails: sql.exec("SELECT id, folder_id AS folderId, read FROM emails ORDER BY id").toArray(),
			states: sql.exec("SELECT conversation_id AS conversationId, place, owed, read FROM conversation_state ORDER BY conversation_id").toArray(),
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
		if (url.pathname === "/drafts") return Response.json(await stub.draftsForTest(String(url.searchParams.get("viewer"))));
		if (url.pathname === "/junk") return Response.json(await stub.junkArrivalForTest());
		if (url.pathname === "/block") return Response.json(await stub.blockForTest());
		if (url.pathname === "/feed") return Response.json(await stub.feedForTest());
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
