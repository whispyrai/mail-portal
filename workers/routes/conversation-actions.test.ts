import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import type { MailboxContext } from "../lib/mailbox.ts";
import { handleCommand, handleGetThread } from "./conversation-actions.ts";

const route = "/api/v1/mailboxes/:mailboxId/commands";

function appWith(command: (input: unknown, actor: unknown) => unknown) {
	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("mailboxStub", { command: async (input: unknown, actor: unknown) => command(input, actor) } as never);
		c.set("session", { sub: "user-1", email: "user@example.com", role: "MEMBER", mailbox: "user@example.com" } as never);
		await next();
	});
	app.post(route, handleCommand);
	return app;
}

const post = (app: Hono<MailboxContext>, body: unknown) => app.request("http://local/api/v1/mailboxes/team@example.com/commands", {
	method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

test("a command reaches the mailbox with who gave it", async () => {
	const seen: unknown[] = [];
	const app = appWith((input, actor) => {
		seen.push(input, actor);
		return { batch: "b", conversations: [] };
	});
	const body = { command: { kind: "place", place: "done" }, conversationIds: ["c-1", "c-2"] };
	const response = await post(app, body);
	assert.equal(response.status, 200);
	assert.deepEqual(seen, [body, { kind: "user", id: "user-1" }]);
});

test("a command the mailbox does not know, Later included, is refused before it reaches the mailbox", async () => {
	const app = appWith(() => assert.fail("must not reach the mailbox"));
	for (const body of [
		{ command: { kind: "archive" }, conversationIds: ["c-1"] },
		{ command: { kind: "later", until: "2099-01-01T00:00:00.000Z" }, conversationIds: ["c-1"] },
		{ command: { kind: "place", place: "later" }, conversationIds: ["c-1"] },
		{ command: { kind: "undo", batch: "not-a-uuid" }, conversationIds: [] },
	]) assert.equal((await post(app, body)).status, 400);
});

test("a conversation names who wrote each of our messages: the sender, a teammate's sign-off, or You", async () => {
	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("mailboxStub", {
			async getThreadEmails() {
				return [
					{ id: "in", folder_id: "inbox", sender: "mahmoud@example.com", body: "Hello" },
					{ id: "sent-by-me", folder_id: "sent", sender: "team@example.com", sent_by: "user-1", body: "Sure" },
					{ id: "sent-by-salma", folder_id: "sent", sender: "team@example.com", sent_by: "user-2", body: "Done" },
					{ id: "imported", folder_id: "sent", sender: "team@example.com", sent_by: null, body: "<p>See you then.</p><p>Hesham</p><p>WiserChat</p>" },
					{ id: "unsigned", folder_id: "sent", sender: "team@example.com", sent_by: null, body: "<p>Thanks</p>" },
				];
			},
		} as never);
		c.set("authorizedMailboxId", "team@example.com");
		c.set("session", { sub: "user-1", email: "user@example.com", role: "MEMBER", mailbox: "user@example.com" } as never);
		await next();
	});
	app.get("/api/v1/mailboxes/:mailboxId/threads/:threadId", handleGetThread);
	const users = [
		{ mailbox: "team@example.com", id: "user-1", email: "youssef@example.com", mailbox_address: "youssef@example.com" },
		{ mailbox: "team@example.com", id: "user-2", email: "salma@example.com", mailbox_address: "salma@example.com" },
		{ mailbox: "team@example.com", id: "user-3", email: "hesham@example.com", mailbox_address: "hesham@example.com" },
	];
	const env = {
		DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: users }) }) }) },
		BUCKET: { get: async (key: string) => ({ json: async () => ({ fromName: key === "mailboxes/team@example.com.json" ? "WiserChat" : key.slice(10).split("@")[0]!.replace(/^./, (letter) => letter.toUpperCase()) }) }) },
	};
	const response = await app.request("http://local/api/v1/mailboxes/team@example.com/threads/t-1", {}, env);
	const authors = (await response.json() as Array<{ id: string; sent_by_name: string | null; sent_by_you: boolean }>)
		.map(({ id, sent_by_name, sent_by_you }) => [id, sent_by_name, sent_by_you]);
	assert.deepEqual(authors, [
		["in", null, false],
		["sent-by-me", "Youssef", true],
		["sent-by-salma", "Salma", false],
		["imported", "Hesham", false],
		["unsigned", null, false],
	]);
});
