import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import {
	encodeMailboxChangeCursor,
	type MailboxChange,
} from "../../shared/mailbox-change-feed.ts";
import { ApiError } from "../services/api.ts";
import {
	exitRevokedMailbox,
	invalidateMailboxChangeQueries,
	mailboxChangeCursorStorageKey,
	reconcileMailboxChangeFeedOnce,
	resolveMailboxChangeFeedStorage,
	resetMailboxChangeFeedBaseline,
	type MailboxChangeFeedStorage,
} from "./mailbox-change-feed.ts";
import {
	readSemanticSearchSession,
	writeSemanticSearchSession,
} from "../lib/semantic-search-session.ts";

test("each feed resource invalidates only its deterministic non-AI mailbox projections", async () => {
	const mailboxId = "team@example.com";
	const otherMailboxId = "private@example.com";
	const queryClient = new QueryClient();
	const keys = {
		emails: ["emails", mailboxId, { folder: "inbox" }],
		folders: ["folders", mailboxId],
		search: ["search", mailboxId, "invoice", 1, ""],
		savedResults: ["saved-view-results", mailboxId, "view-1", "{}", 1],
		recipients: ["recipient-suggestions", mailboxId, "a", 10],
		activity: ["conversation-activity", mailboxId, "message-1"],
		attachments: ["attachments", mailboxId, "list", { q: "", kind: "", folder: "" }],
		attachmentDetail: ["attachments", mailboxId, "detail", "attachment-1"],
		attachmentBytes: ["attachments", mailboxId, "bytes", "message-1", "attachment-1"],
		peopleList: ["people", mailboxId, "list", { q: "", sort: "recent" }],
		peopleDetail: ["people", mailboxId, "detail", "person-1"],
		peopleTimeline: ["people", mailboxId, "timeline", "person-1"],
		relationshipBrief: ["relationship-brief", mailboxId, "person-1"],
		labels: ["labels", mailboxId],
		outbound: ["outbound", mailboxId, "message-1"],
		ai: ["conversation-intelligence", mailboxId, "message-1"],
		today: ["today-brief", mailboxId, "Africa/Cairo"],
		settings: ["mailbox-signature-settings", mailboxId],
		reminders: ["follow-up-reminders", mailboxId],
		otherMailbox: ["emails", otherMailboxId, { folder: "inbox" }],
	} as const;
	for (const key of Object.values(keys)) queryClient.setQueryData(key, { ready: true });

	await invalidateMailboxChangeQueries(queryClient, mailboxId, [
		{
			sequence: 8,
			schemaVersion: 1,
			committedAt: "2026-07-12T12:30:00.000Z",
			resource: "message",
			entityId: "message-1",
			parentId: null,
			operation: "updated",
		},
		{
			sequence: 9,
			schemaVersion: 1,
			committedAt: "2026-07-12T12:30:01.000Z",
			resource: "attachment",
			entityId: "attachment-1",
			parentId: "message-1",
			operation: "updated",
		},
		{
			sequence: 10,
			schemaVersion: 1,
			committedAt: "2026-07-12T12:30:02.000Z",
			resource: "label",
			entityId: "label-1",
			parentId: null,
			operation: "updated",
		},
		{
			sequence: 11,
			schemaVersion: 1,
			committedAt: "2026-07-12T12:30:03.000Z",
			resource: "delivery",
			entityId: "delivery-1",
			parentId: "message-1",
			operation: "updated",
		},
	]);

	for (const key of [
		keys.emails,
		keys.folders,
		keys.search,
		keys.savedResults,
		keys.recipients,
		keys.activity,
		keys.attachments,
		keys.attachmentDetail,
		keys.peopleList,
		keys.peopleDetail,
		keys.peopleTimeline,
		keys.labels,
		keys.outbound,
	]) {
		assert.equal(queryClient.getQueryState(key)?.isInvalidated, true, JSON.stringify(key));
	}
	for (const key of [
		keys.attachmentBytes,
		keys.ai,
		keys.today,
		keys.relationshipBrief,
		keys.settings,
		keys.reminders,
		keys.otherMailbox,
	]) {
		assert.equal(queryClient.getQueryState(key)?.isInvalidated, false, JSON.stringify(key));
	}
});

function memoryStorage(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial));
	const storage: MailboxChangeFeedStorage = {
		getItem: (key) => values.get(key) ?? null,
		setItem: (key, value) => {
			values.set(key, value);
		},
		removeItem: (key) => {
			values.delete(key);
		},
	};
	return { storage, values };
}

async function settle() {
	await Promise.resolve();
	await Promise.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
}

function change(resource: MailboxChange["resource"]): MailboxChange {
	return {
		sequence: 1,
		schemaVersion: 1,
		committedAt: "2026-07-12T12:30:00.000Z",
		resource,
		entityId: `${resource}-1`,
		parentId: resource === "attachment" ? "message-1" : null,
		operation: "updated",
	};
}

test("message and folder changes refresh Files metadata while attachment changes refresh Conversation Activity", async () => {
	const mailboxId = "team@example.com";
	for (const scenario of [
		{ resource: "message", target: ["attachments", mailboxId, "list", {}] },
		{ resource: "folder", target: ["attachments", mailboxId, "list", {}] },
		{ resource: "attachment", target: ["conversation-activity", mailboxId, "message-1"] },
	] satisfies Array<{
		resource: MailboxChange["resource"];
		target: readonly unknown[];
	}>) {
		const queryClient = new QueryClient();
		queryClient.setQueryData(scenario.target, { ready: true });
		await invalidateMailboxChangeQueries(queryClient, mailboxId, [change(scenario.resource)]);
		assert.equal(
			queryClient.getQueryState(scenario.target)?.isInvalidated,
			true,
			scenario.resource,
		);
	}
});

test("content-bearing changes clear represented semantic evidence before query invalidation", async () => {
	const mailboxId = "team@example.com";
	for (const resource of ["message", "attachment", "folder"] as const) {
		writeSemanticSearchSession({
			actorEmail: "operator@example.com",
			createdAt: "2026-07-13T10:00:00.000Z",
			draftQuery: "renewal risk",
			submittedQuery: "renewal risk",
			response: {
				state: "complete",
				accessChanged: false,
				results: [],
				mailboxes: [{ mailboxId, mailboxAddress: mailboxId, state: "complete" }],
			},
			expandedResultIds: [],
			scrollTop: 0,
		});
		await invalidateMailboxChangeQueries(new QueryClient(), mailboxId, [change(resource)]);
		assert.equal(readSemanticSearchSession(), null, resource);
	}

	writeSemanticSearchSession({
		actorEmail: "operator@example.com",
		createdAt: "2026-07-13T10:00:00.000Z",
		draftQuery: "renewal risk",
		submittedQuery: "renewal risk",
		response: {
			state: "complete",
			accessChanged: false,
			results: [],
			mailboxes: [{ mailboxId, mailboxAddress: mailboxId, state: "complete" }],
		},
		expandedResultIds: [],
		scrollTop: 0,
	});
	await invalidateMailboxChangeQueries(new QueryClient(), mailboxId, [change("label")]);
	assert.ok(readSemanticSearchSession());
});

test("attachment changes refresh People evidence without refetching the People list", async () => {
	const mailboxId = "team@example.com";
	const queryClient = new QueryClient();
	const list = ["people", mailboxId, "list", { q: "", sort: "recent" }] as const;
	const detail = ["people", mailboxId, "detail", "person-1"] as const;
	const timeline = ["people", mailboxId, "timeline", "person-1"] as const;
	for (const key of [list, detail, timeline]) queryClient.setQueryData(key, { ready: true });

	await invalidateMailboxChangeQueries(queryClient, mailboxId, [change("attachment")]);

	assert.equal(queryClient.getQueryState(list)?.isInvalidated, false);
	assert.equal(queryClient.getQueryState(detail)?.isInvalidated, true);
	assert.equal(queryClient.getQueryState(timeline)?.isInvalidated, true);
});

test("Automation Rule and Run changes refresh only the mailbox Automation workspace", async () => {
	const mailboxId = "team@example.com";
	for (const resource of ["automation_rule", "automation_run"] as const) {
		const queryClient = new QueryClient();
		const automations = ["automations", mailboxId, "rules"] as const;
		const otherMailbox = ["automations", "other@example.com", "rules"] as const;
		const emailList = ["emails", mailboxId, "inbox"] as const;
		for (const key of [automations, otherMailbox, emailList]) {
			queryClient.setQueryData(key, { ready: true });
		}

		await invalidateMailboxChangeQueries(queryClient, mailboxId, [change(resource)]);

		assert.equal(queryClient.getQueryState(automations)?.isInvalidated, true);
		assert.equal(queryClient.getQueryState(otherMailbox)?.isInvalidated, false);
		assert.equal(queryClient.getQueryState(emailList)?.isInvalidated, false);
	}
});

test("deterministic Message and attachment changes never auto-invalidate a paid relationship brief", async () => {
	const mailboxId = "team@example.com";
	const queryClient = new QueryClient();
	const brief = ["relationship-brief", mailboxId, "person-1"] as const;
	queryClient.setQueryData(brief, { state: "cached" });

	await invalidateMailboxChangeQueries(queryClient, mailboxId, [
		change("message"),
		change("attachment"),
	]);

	assert.equal(queryClient.getQueryState(brief)?.isInvalidated, false);
});

test("a fresh semantic result resets stale feed cursors to an authorized current baseline", async () => {
	const mailboxId = "team@example.com";
	const key = mailboxChangeCursorStorageKey(mailboxId);
	const memory = memoryStorage({
		[key]: JSON.stringify({ version: 1, cursor: encodeMailboxChangeCursor(2) }),
	});
	const currentCursor = encodeMailboxChangeCursor(90);
	const requests: Array<string | null> = [];
	const baseline = await resetMailboxChangeFeedBaseline({
		mailboxId,
		storage: memory.storage,
		request: async (_mailboxId, cursor) => {
			requests.push(cursor);
			return { changes: [], nextCursor: currentCursor };
		},
	});
	assert.deepEqual(requests, [null]);
	assert.equal(baseline, currentCursor);
	assert.equal(memory.values.get(key), JSON.stringify({ version: 1, cursor: currentCursor }));
});

test("semantic reconciliation uses its captured cursor even if another feed advances storage", async () => {
	const mailboxId = "team@example.com";
	const key = mailboxChangeCursorStorageKey(mailboxId);
	const baseline = encodeMailboxChangeCursor(90);
	const memory = memoryStorage({
		[key]: JSON.stringify({ version: 1, cursor: encodeMailboxChangeCursor(99) }),
	});
	let requestedCursor: string | null = null;
	const changes = await reconcileMailboxChangeFeedOnce({
		mailboxId,
		queryClient: new QueryClient(),
		storage: memory.storage,
		cursor: baseline,
		request: async (_mailboxId, cursor) => {
			requestedCursor = cursor;
			return {
				changes: [change("message")],
				nextCursor: encodeMailboxChangeCursor(100),
			};
		},
	});
	assert.equal(requestedCursor, baseline);
	assert.equal(changes[0]?.resource, "message");
});

test("a superseded semantic reconciliation cannot clear evidence, invalidate mail, or move its cursor", async () => {
	const mailboxId = "team@example.com";
	const key = mailboxChangeCursorStorageKey(mailboxId);
	const originalCursor = encodeMailboxChangeCursor(90);
	const memory = memoryStorage({
		[key]: JSON.stringify({ version: 1, cursor: originalCursor }),
	});
	const queryClient = new QueryClient();
	const emailKey = ["emails", mailboxId, { folder: "inbox" }] as const;
	queryClient.setQueryData(emailKey, { ready: true });
	writeSemanticSearchSession({
		actorEmail: "operator@example.com",
		createdAt: "2026-07-13T10:00:00.000Z",
		draftQuery: "renewal risk",
		submittedQuery: "renewal risk",
		response: {
			state: "complete",
			accessChanged: false,
			results: [],
			mailboxes: [{ mailboxId, mailboxAddress: mailboxId, state: "complete" }],
		},
		expandedResultIds: [],
		scrollTop: 0,
	});
	const controller = new AbortController();
	let receivedSignal: AbortSignal | undefined;
	const changes = await reconcileMailboxChangeFeedOnce({
		mailboxId,
		queryClient,
		storage: memory.storage,
		signal: controller.signal,
		isCurrent: () => false,
		request: async (_mailboxId, _cursor, options) => {
			receivedSignal = options?.signal;
			return {
				changes: [change("message")],
				nextCursor: encodeMailboxChangeCursor(91),
			};
		},
	});

	assert.equal(receivedSignal, controller.signal);
	assert.deepEqual(changes, []);
	assert.ok(readSemanticSearchSession());
	assert.equal(queryClient.getQueryState(emailKey)?.isInvalidated, false);
	assert.equal(
		memory.values.get(key),
		JSON.stringify({ version: 1, cursor: originalCursor }),
	);
});

test("a superseded semantic baseline forwards cancellation and cannot move its cursor", async () => {
	const mailboxId = "team@example.com";
	const key = mailboxChangeCursorStorageKey(mailboxId);
	const originalCursor = encodeMailboxChangeCursor(2);
	const nextCursor = encodeMailboxChangeCursor(90);
	const memory = memoryStorage({
		[key]: JSON.stringify({ version: 1, cursor: originalCursor }),
	});
	const controller = new AbortController();
	let receivedSignal: AbortSignal | undefined;
	const baseline = await resetMailboxChangeFeedBaseline({
		mailboxId,
		storage: memory.storage,
		signal: controller.signal,
		isCurrent: () => false,
		request: async (_mailboxId, _cursor, options) => {
			receivedSignal = options?.signal;
			return { changes: [], nextCursor };
		},
	});

	assert.equal(receivedSignal, controller.signal);
	assert.equal(baseline, nextCursor);
	assert.equal(
		memory.values.get(key),
		JSON.stringify({ version: 1, cursor: originalCursor }),
	);
});

test("a direct feature 403 reuses the revoked-mailbox exit without waiting for refresh", () => {
	const mailboxId = "revoked@example.com";
	const queryClient = new QueryClient();
	queryClient.setQueryData(["people", mailboxId, "list", {}], { secret: true });
	queryClient.setQueryData(["relationship-brief", mailboxId, "person-1"], { secret: true });
	let refreshStarted = false;
	let exited = false;
	queryClient.invalidateQueries = (() => {
		refreshStarted = true;
		return new Promise(() => undefined);
	}) as typeof queryClient.invalidateQueries;

	exitRevokedMailbox({
		queryClient,
		mailboxId,
		storage: memoryStorage().storage,
		onExit: () => {
			exited = true;
		},
	});

	assert.equal(queryClient.getQueryData(["people", mailboxId, "list", {}]), undefined);
	assert.equal(queryClient.getQueryData(["relationship-brief", mailboxId, "person-1"]), undefined);
	assert.equal(refreshStarted, true);
	assert.equal(exited, true);
});
