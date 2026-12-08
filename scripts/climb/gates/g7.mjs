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

const LEAD_MS = 65_000;
const ALLOWED_MS = 60_000;

export default {
	title: "Timers fire",
	threshold: "snooze, send-later and follow-up each fire within 60 s of their time while another alarm lane throws",
	async run(ctx) {
		const app = await ctx.privateApp(poisonBulkLane);
		const { emails } = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails?folder=inbox&limit=5&page=1`);
		const [snoozed, anchor] = emails;
		const due = new Date(Date.now() + LEAD_MS).toISOString();
		await api(app.baseUrl, app.cookie, `${app.mailboxPath}/snooze`, { method: "POST", body: { scope: { kind: "message", emailId: snoozed.id }, wakeAt: due } });
		const sent = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails`, { method: "POST", body: { to: "later@partner.example", from: app.mailbox, subject: "G7 send later", text: "Scheduled send.", idempotency_key: `g7-${randomUUID()}`, scheduled_for: due } });
		const { reminder } = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/follow-up-reminders`, { method: "POST", body: { emailId: anchor.id, remindAt: due, idempotencyKey: `g7-${randomUUID()}` } });
		const dueAt = Date.parse(due);
		const fired = {};
		while (Date.now() < dueAt + ALLOWED_MS && Object.keys(fired).length < 3) {
			await delay(1_000);
			const now = Date.now();
			if (!fired.snooze && storedFolder(app.dir, snoozed.id) === "inbox") fired.snooze = now;
			const send = app.outbound.sends.find((entry) => entry.deliveryId === sent.deliveryId);
			if (!fired.sendLater && send) fired.sendLater = send.at;
			if (fired.snooze && fired.sendLater) break;
		}
		// Follow-up has no firing event of its own: it is due when Today lists it, asked only now so the read cannot heal the snooze above.
		const today = await api(app.baseUrl, app.cookie, "/api/v1/today?timeZone=Africa%2FCairo");
		if (JSON.stringify(today).includes(reminder.id)) fired.followUp = dueAt;
		const throwingPasses = (app.log().match(/\[error\][^\n]*failed to deserialize stored value[^\n]*key = bulk:queue/g) ?? []).length;
		const lines = ["snooze", "sendLater", "followUp"].map((name) => fired[name] ? `${name} fired ${((fired[name] - dueAt) / 1000).toFixed(1)} s after its time` : `${name} did not fire within 60 s`);
		const late = ["snooze", "sendLater", "followUp"].filter((name) => !fired[name] || fired[name] - dueAt > ALLOWED_MS);
		return {
			status: throwingPasses === 0 ? "not-measured" : late.length === 0 ? "pass" : "fail",
			value: `${3 - late.length}/3`,
			detail: `${lines.join("; ")}. Throwing lane: the bulk-send lane's queue was made undeserializable and threw ${throwingPasses} time(s)${throwingPasses ? "" : ", so the fault condition did not take hold"}. Snooze is read from storage, not the API (API reads self-heal due snoozes). Follow-up has no firing event; it counts as fired when /api/v1/today lists it after its time.`,
		};
	},
};
