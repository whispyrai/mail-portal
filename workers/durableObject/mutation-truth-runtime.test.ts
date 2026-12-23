import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { Log, LogLevel, Miniflare } from "miniflare";
import type { MailboxFeed } from "../../shared/mailbox-change-feed.ts";

const execFileAsync = promisify(execFile);
const ROOT = process.cwd();

type State = {
	emails: Array<{ id: string; folderId: string; read: number | null }>;
	states: Array<{ conversationId: string; place: string; owed: string; read: number }>;
	events: Array<{ seq: number; conversationId: string; batch: string; kind: string; actorId: string | null; undoes: number | null }>;
	changes: Array<{ sequence: number; resource: string; entityId: string; operation: string }>;
};

test(
	"Conversation commands under workerd's SQLite: one event per change, retries change nothing, Undo is exact",
	{ timeout: 30_000 },
	async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "mail-mutation-truth-"));
		let runtime: Miniflare | undefined;
		try {
			await execFileAsync(
				join(ROOT, "node_modules/.bin/wrangler"),
				[
					"deploy",
					"workers/testing/mutation-truth-integration-entry.ts",
					"--dry-run",
					"--outdir",
					outputDirectory,
					"--compatibility-date",
					"2026-07-14",
					"--compatibility-flag",
					"nodejs_compat",
					"--config",
					"wrangler.jsonc",
					"--env=",
					"--upload-source-maps=false",
				],
				{
					cwd: ROOT,
					env: {
						...process.env,
						WRANGLER_LOG_PATH: join(outputDirectory, "wrangler.log"),
					},
				},
			);
			const bundle = await readFile(
				join(outputDirectory, "mutation-truth-integration-entry.js"),
				"utf8",
			);
			runtime = new Miniflare({
				log: new Log(LogLevel.ERROR),
				modules: true,
				script: bundle,
				compatibilityDate: "2026-07-14",
				compatibilityFlags: ["nodejs_compat"],
				durableObjects: {
					MAILBOX: { className: "MutationTruthMailboxDO", useSQLite: true },
				},
				r2Buckets: ["BUCKET"],
				d1Databases: ["DB"],
				kvNamespaces: ["OAUTH_KV"],
				bindings: {
					BRAND: "wiser",
					FEATURES: [],
					DOMAINS: "wiserchat.ai",
					EMAIL_ADDRESSES: [],
					AWS_REGION: "eu-west-2",
					SES_CONFIGURATION_SET: "mail-portal-events",
					AI_CHEAP_MODEL: "test",
					AI_STRONG_MODEL: "test",
					AI_COST_ALERT_USD: "25",
					AI_COST_REVIEW_USD: "50",
					VAPID_SUBJECT: "mailto:test@example.com",
				},
			});

			const mailboxId = "team@example.com";
			const request = async <T>(path: string, body?: unknown): Promise<T> => {
				const response = await runtime!.dispatchFetch(
					`http://mutation.test${path}?mailbox=${encodeURIComponent(mailboxId)}`,
					body === undefined
						? undefined
						: {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify(body),
							},
				);
				const text = await response.text();
				assert.equal(response.status, 200, text);
				return JSON.parse(text) as T;
			};
			const actor = { kind: "user", id: "user-1" };
			await request("/seed");
			const state = () => request<State>("/state");
			const place = (current: State, id: string) => current.states.find((row) => row.conversationId === id)?.place;
			const command = (body: Record<string, unknown>) => request<{ batch: string; conversations: Array<{ conversationId: string; seq: number }> }>("/command", { ...body, actor });
			let before = await state();

			// Every conversation has its state from its messages' arrivals, each one an event and a change.
			assert.deepEqual(before.states.map((row) => [row.conversationId, row.place, row.owed]), [
				["message-3", "inbox", "us"], ["thread-1", "inbox", "us"], ["thread-2", "inbox", "us"],
			]);
			assert.deepEqual(before.events.map((event) => event.kind), ["arrive", "arrive", "arrive", "arrive"]);
			assert.ok(before.emails.every((email) => email.folderId === "inbox"), "a message's folder is only its kind");

			// Read: one event, and a change for the message and for its conversation; the same command again writes nothing.
			const read = await command({ command: { kind: "read", read: true }, conversationIds: ["thread-1"] });
			let after = await state();
			assert.deepEqual(read.conversations.map((row) => row.conversationId), ["thread-1"]);
			assert.equal(after.emails.find((email) => email.id === "message-1")?.read, 1);
			assert.equal(after.events.length - before.events.length, 1);
			assert.deepEqual(after.changes.slice(before.changes.length).map((change) => [change.resource, change.entityId]), [
				["message", "message-1"], ["conversation", "thread-1"],
			]);
			before = after;
			await command({ command: { kind: "read", read: true }, conversationIds: ["thread-1"] });
			assert.deepEqual(await state(), before);

			// Done over two conversations is one command: one event each under one batch, and a retry writes nothing.
			const batch = crypto.randomUUID();
			await command({ command: { kind: "place", place: "done" }, conversationIds: ["thread-1", "message-3"], batch });
			after = await state();
			assert.equal(place(after, "thread-1"), "done");
			assert.equal(place(after, "message-3"), "done");
			assert.deepEqual(after.events.slice(before.events.length).map((event) => [event.kind, event.batch, event.actorId]), [
				["place", batch, "user-1"], ["place", batch, "user-1"],
			]);
			before = after;
			await command({ command: { kind: "place", place: "done" }, conversationIds: ["thread-1", "message-3"], batch });
			assert.deepEqual(await state(), before);

			// Undo is one more command: both conversations back where they were, each its own event, the log kept.
			await command({ command: { kind: "undo", batch }, conversationIds: [] });
			after = await state();
			assert.equal(place(after, "thread-1"), "inbox");
			assert.equal(place(after, "message-3"), "inbox");
			assert.deepEqual(after.events.slice(before.events.length).map((event) => event.kind), ["place", "place"]);
			assert.ok(after.events.slice(before.events.length).every((event) => event.undoes !== null));
			assert.deepEqual(after.events.slice(0, before.events.length), before.events, "the log is only ever appended to");
			before = after;
			await command({ command: { kind: "undo", batch }, conversationIds: [] });
			assert.deepEqual(await state(), before, "an Undo already undone changes nothing");

			// Mail from them brings a Done conversation back to the Inbox.
			await command({ command: { kind: "place", place: "done" }, conversationIds: ["thread-2"] });
			await request("/reply", { id: "message-5", threadId: "thread-2" });
			after = await state();
			assert.equal(place(after, "thread-2"), "inbox");
			assert.equal(after.events.at(-1)?.kind, "arrive");

			// A teammate's unsent draft is theirs: no list, count, open, badge or search gives it to anyone else.
			const drafts = await runtime!.dispatchFetch(`http://mutation.test/drafts?mailbox=shared%40example.com&viewer=hesham`);
			assert.deepEqual(await drafts.json(), { listed: ["draft-hesham"], counted: 1, opened: ["draft-hesham"], badge: 1, found: ["draft-hesham"] });

			// A blocked sender's mail lands in Junk and is never suggested in To or kept as a person.
			assert.deepEqual(await request("/junk"), {
				places: [{ id: "from-blocked@example.com", place: "junk" }, { id: "from-known@example.com", place: "inbox" }],
				remembered: ["known@example.com"],
				people: ["known@example.com"],
			});

			// Blocking puts their Inbox mail in Junk; its Undo puts it back and what was decided before stands again.
			// The answer names each conversation it moved, and an open message says where it is as of which event.
			const block = await request<{ blocked: Record<string, any>; undone: Record<string, unknown> }>("/block");
			const { answered, message, ...blocked } = block.blocked;
			assert.deepEqual([answered.conversationId, answered.state.place], ["from-known@example.com", "junk"]);
			assert.deepEqual(message, { place: "junk", seq: answered.seq, trust: "blocked" });
			assert.deepEqual({ blocked, undone: block.undone }, { blocked: { decision: "blocked", place: "junk" }, undone: { decision: "allowed", place: "inbox" } });

			// The feed carries what is unread at the start and only when mail changed, and names what just arrived; a teammate's mailbox gives neither.
			const { first, next, quiet, teammate } = await request<Record<"first" | "next" | "quiet" | "teammate", MailboxFeed>>("/feed");
			const unread = (await state()).states.filter((row) => row.place === "inbox" && !row.read).map((row) => row.conversationId);
			assert.deepEqual(Object.keys(first.unread!.conversations).toSorted(), unread.filter((id) => id !== "just-in"));
			assert.deepEqual(Object.keys(next.unread!.conversations).toSorted(), unread);
			assert.equal(first.arrivals, undefined, "what was there before the first answer is not news");
			assert.deepEqual(next.arrivals?.map(({ sender, subject }) => ({ sender, subject })), [{ sender: "customer@example.com", subject: "Your code is 4821" }]);
			assert.equal(next.arrivals?.[0]?.message, next.unread!.conversations["just-in"]);
			assert.deepEqual([quiet.unread, quiet.arrivals, teammate.unread, teammate.arrivals], [undefined, undefined, undefined, undefined]);

		} finally {
			await runtime?.dispose();
			await rm(outputDirectory, { recursive: true, force: true });
		}
	},
);
