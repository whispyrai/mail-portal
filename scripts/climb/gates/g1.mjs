import { api } from "../lib/runtime.mjs";
import { corpus } from "../lib/corpus.mjs";

const FOLDERS = ["inbox", "archive"];

/**
 * What every count should be, computed from the fixture definitions rather than from the database. A conversation is
 * in one place: Done ("archive") when every message of it was filed there, else the Inbox. A folder's badge counts its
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
	const placeOf = (entry) => (entry.messages.every((message) => message.folder === "archive") ? "archive" : "inbox");
	const folders = Object.fromEntries(FOLDERS.map((folder) => [folder, {
		conversations: [...conversations].filter(([, entry]) => placeOf(entry) === folder).map(([key]) => key),
		unread: [...conversations].filter(([, entry]) => placeOf(entry) === folder && entry.unread > 0).map(([key]) => key),
	}]));
	return { conversations, folders };
}

async function listAll(app, folder) {
	const rows = [];
	let total = null;
	for (let page = 1; ; page++) {
		const response = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails?folder=${folder}&threaded=true&limit=25&page=${page}`);
		total ??= response.totalCount;
		rows.push(...response.emails);
		if (response.emails.length < 25) return { rows, total };
	}
}

export default {
	title: "Counts are true",
	threshold: "0 mismatches between list thread_count/unread/total, the sidebar badge and a reference computation",
	async run(ctx) {
		const app = await ctx.app();
		const messages = corpus({ mailbox: app.mailbox });
		const expected = reference(messages);
		const conversationOf = new Map(messages.map((message) => [app.ids[message.messageId], message.thread ?? message.messageId]));
		const mismatches = [];
		const folders = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/folders`);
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
				if (row.thread_unread_count !== conversation.unread) mismatches.push(`${folder}: ${key} thread_unread_count ${row.thread_unread_count}, expected ${conversation.unread}`);
			}
			for (const key of want.conversations) if (!seen.has(key)) mismatches.push(`${folder}: conversation ${key} missing from the list`);
			const wantBadge = want.unread.filter((key) => seen.has(key)).length;
			const badge = folders.find((entry) => entry.id === folder)?.unreadCount ?? 0;
			if (badge !== wantBadge) mismatches.push(`${folder}: sidebar badge ${badge}, expected ${wantBadge} unread conversations`);
		}
		return {
			status: mismatches.length === 0 ? "pass" : "fail",
			value: mismatches.length,
			detail: mismatches.length ? mismatches.join("; ") : `${messages.length} messages in ${expected.conversations.size} conversations across ${FOLDERS.join(", ")}: every count matches`,
		};
	},
};
