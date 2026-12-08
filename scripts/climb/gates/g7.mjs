import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { api, delay } from "../lib/runtime.mjs";

function mailboxDatabases(stateDir) {
	const doRoot = join(stateDir, "v3/do");
	const dir = join(doRoot, readdirSync(doRoot).find((name) => name.endsWith("-MailboxDO")));
	return readdirSync(dir).filter((name) => name.endsWith(".sqlite")).map((name) => join(dir, name));
}

/** Make the bulk-send lane throw on every alarm pass: its queue key holds bytes that cannot be deserialized. */
function poisonBulkLane(stateDir) {
	for (const file of mailboxDatabases(stateDir)) {
		const db = new DatabaseSync(file);
		db.prepare("INSERT OR REPLACE INTO _cf_KV (key, value) VALUES ('bulk:queue', ?)").run(Buffer.from([0xff, 0x0d, 0x6f, 0x22, 0xde, 0xad]));
		db.close();
	}
}

/** Read the folder straight from storage: any mailbox API read self-heals due snoozes and would hide a dead alarm. */
function storedFolder(stateDir, emailId) {
	for (const file of mailboxDatabases(stateDir)) {
		const db = new DatabaseSync(file, { readOnly: true });
		const row = db.prepare("SELECT folder_id FROM emails WHERE id = ?").get(emailId);
		db.close();
		if (row) return row.folder_id;
	}
	return null;
}

/** A follow-up is a Later with "only if nobody replies" on sent mail; it fires when its stored row turns due. */
function storedLaterState(stateDir, conversationId) {
	for (const file of mailboxDatabases(stateDir)) {
		const db = new DatabaseSync(file, { readOnly: true });
		const migrated = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'later'").get();
		const row = migrated && db.prepare("SELECT state FROM later WHERE conversation_id = ?").get(conversationId);
		db.close();
		if (row) return row.state;
	}
	return null;
}

const LEAD_MS = 65_000;
const ALLOWED_MS = 60_000;

export default {
	title: "Timers fire",
	threshold: "snooze, send-later and follow-up each fire within 60 s of their time while another alarm lane throws",
	async run(ctx) {
		const app = await ctx.privateApp(poisonBulkLane);
		const list = (folder) => api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails?folder=${folder}&threaded=true&limit=1&page=1`).then((page) => page.emails[0]);
		await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails`, { method: "POST", body: { to: "waiting@partner.example", from: app.mailbox, subject: "G7 follow up", text: "Any news?", idempotency_key: `g7-${randomUUID()}` } });
		const anchorDeadline = Date.now() + ALLOWED_MS;
		let anchor = await list("sent");
		while (!anchor && Date.now() < anchorDeadline) {
			await delay(500);
			anchor = await list("sent");
		}
		if (!anchor) throw new Error("G7 setup send never reached Sent");
		const snoozed = await list("inbox");
		const due = new Date(Date.now() + LEAD_MS).toISOString();
		const later = (row, onlyIfNoReply) => api(app.baseUrl, app.cookie, `${app.mailboxPath}/later`, { method: "POST", body: { conversationId: row.conversation_id, emailId: row.id, folderId: row.folder_id, until: due, onlyIfNoReply } });
		await later(snoozed, false);
		await later(anchor, true);
		const sent = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails`, { method: "POST", body: { to: "later@partner.example", from: app.mailbox, subject: "G7 send later", text: "Scheduled send.", idempotency_key: `g7-${randomUUID()}`, scheduled_for: due } });
		const dueAt = Date.parse(due);
		const fired = {};
		while (Date.now() < dueAt + ALLOWED_MS && Object.keys(fired).length < 3) {
			await delay(1_000);
			const now = Date.now();
			if (!fired.snooze && storedFolder(app.dir, snoozed.id) === "inbox") fired.snooze = now;
			const send = app.outbound.sends.find((entry) => entry.deliveryId === sent.deliveryId);
			if (!fired.sendLater && send) fired.sendLater = send.at;
			if (!fired.followUp && storedLaterState(app.dir, anchor.conversation_id) === "due") fired.followUp = now;
		}
		const throwingPasses = (app.log().match(/\[error\][^\n]*failed to deserialize stored value[^\n]*key = bulk:queue/g) ?? []).length;
		const lines = ["snooze", "sendLater", "followUp"].map((name) => fired[name] ? `${name} fired ${((fired[name] - dueAt) / 1000).toFixed(1)} s after its time` : `${name} did not fire within 60 s`);
		const late = ["snooze", "sendLater", "followUp"].filter((name) => !fired[name] || fired[name] - dueAt > ALLOWED_MS);
		return {
			status: throwingPasses === 0 ? "not-measured" : late.length === 0 ? "pass" : "fail",
			value: `${3 - late.length}/3`,
			detail: `${lines.join("; ")}. Throwing lane: the bulk-send lane's queue was made undeserializable and threw ${throwingPasses} time(s)${throwingPasses ? "" : ", so the fault condition did not take hold"}. Snooze is read from storage, not the API (API reads self-heal due snoozes). Snooze and follow-up are both Later: snooze on an Inbox conversation, follow-up with only-if-nobody-replies on a Sent one, fired when its stored row turns due.`,
		};
	},
};
