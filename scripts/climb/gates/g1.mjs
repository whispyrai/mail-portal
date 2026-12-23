import { api } from "../lib/runtime.mjs";
import { corpus } from "../lib/corpus.mjs";

const FOLDERS = ["inbox", "done"];

/**
 * What every count should be, computed from the fixture definitions rather than from the database. A conversation is
 * in one place: Done when every message of it was imported from an Archive folder, else the Inbox. A folder's badge counts its
 * unread conversations, as its list shows them.
 */
function reference(messages) {
	const conversations = new Map();
	for (const message of messages) {
		const key = message.thread ?? message.messageId;
		const entry = conversations.get(key) ?? { messages: [], unread: 0 };
		entry.messages.push(message);
		if (!message.read) entry.unread += 1;
		conversations.set(key, entry);
	}
	const placeOf = (entry) => (entry.messages.every((message) => message.folder === "archive") ? "done" : "inbox");
	const folders = Object.fromEntries(FOLDERS.map((folder) => [folder, {
		conversations: [...conversations].filter(([, entry]) => placeOf(entry) === folder).map(([key]) => key),
		unread: [...conversations].filter(([, entry]) => placeOf(entry) === folder && entry.unread > 0).map(([key]) => key),
	}]));
	return { conversations, folders };
}

/** Every row of a list, through every keyset page of it, and the total it reports. */
async function listAll(app, list) {
	const rows = [];
	let total = 0;
	let cursor = null;
	do {
		const query = new URLSearchParams({ mailbox: app.mailbox, limit: "25", ...(cursor ? { cursor } : {}) });
		const page = await api(app.baseUrl, app.cookie, `/api/v1/lists/${list}?${query}`);
		if (!cursor) total = page.total;
		rows.push(...page.items);
		cursor = page.nextCursor;
	} while (cursor);
	return { rows, total };
}

export default {
	title: "Counts are true",
	threshold: "0 mismatches between list thread_count/unread/total, the folder and sidebar counts and a reference computation",
	async run(ctx) {
		const app = await ctx.app();
		const messages = corpus({ mailbox: app.mailbox });
		const expected = reference(messages);
		const conversationOf = new Map(messages.map((message) => [app.ids[message.messageId], message.thread ?? message.messageId]));
		const mismatches = [];
		const folders = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/folders`);
		const feed = await api(app.baseUrl, app.cookie, "/api/v1/changes", { method: "POST", body: { cursors: {} } });
		for (const folder of FOLDERS) {
			const want = expected.folders[folder];
			const { rows, total } = await listAll(app, folder);
			if (total !== want.conversations.length) mismatches.push(`${folder}: totalCount ${total}, expected ${want.conversations.length}`);
			if (rows.length !== want.conversations.length) mismatches.push(`${folder}: ${rows.length} rows listed, expected ${want.conversations.length}`);
			const seen = new Set();
			for (const row of rows) {
				const key = conversationOf.get(row.id);
				if (!key) {
					mismatches.push(`${folder}: row ${row.id} "${row.subject}" is not the latest message of any expected conversation`);
					continue;
				}
				if (seen.has(key)) mismatches.push(`${folder}: conversation ${key} listed twice`);
				seen.add(key);
				const conversation = expected.conversations.get(key);
				if (row.thread_count !== conversation.messages.length) mismatches.push(`${folder}: ${key} thread_count ${row.thread_count}, expected ${conversation.messages.length}`);
				if (row.thread_unread_count > 0 !== conversation.unread > 0) mismatches.push(`${folder}: ${key} reads ${row.thread_unread_count > 0 ? "unread" : "read"}, expected ${conversation.unread} unread messages`);
			}
			for (const key of want.conversations) if (!seen.has(key)) mismatches.push(`${folder}: conversation ${key} missing from the list`);
			const wantBadge = want.unread.filter((key) => seen.has(key)).length;
			const badge = folders.find((entry) => entry.id === folder)?.unreadCount ?? 0;
			if (badge !== wantBadge) mismatches.push(`${folder}: folder count ${badge}, expected ${wantBadge} unread conversations`);
			if (folder !== "inbox") continue;
			const counted = Object.keys(feed.mailboxes[app.mailbox].unread.conversations).length;
			const listed = rows.filter((row) => row.thread_unread_count > 0).length;
			if (counted !== listed) mismatches.push(`inbox: the change feed counts ${counted} unread, the list shows ${listed}`);
		}
		return {
			status: mismatches.length === 0 ? "pass" : "fail",
			value: mismatches.length,
			detail: mismatches.length ? mismatches.join("; ") : `${messages.length} messages in ${expected.conversations.size} conversations across ${FOLDERS.join(", ")}: every count matches`,
		};
	},
};
