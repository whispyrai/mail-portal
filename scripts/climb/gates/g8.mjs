import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { api, delay, deliver } from "../lib/runtime.mjs";
import { eml } from "../lib/mail.mjs";

const ALERT_FEED = "/api/v1/admin/alerts";
const POISON_SUBJECT = "G8 cannot be stored";
const WAIT_MS = 150_000;

/** Make storing one particular message fail in every mailbox, so its delivery exhausts the queue's retries into the DLQ. */
function poisonOneMessage(stateDir) {
	const doRoot = join(stateDir, "v3/do");
	const dir = join(doRoot, readdirSync(doRoot).find((name) => name.endsWith("-MailboxDO")));
	for (const name of readdirSync(dir).filter((file) => file.endsWith(".sqlite"))) {
		const db = new DatabaseSync(join(dir, name));
		db.exec(`CREATE TRIGGER IF NOT EXISTS g8_poison BEFORE INSERT ON emails WHEN NEW.subject = '${POISON_SUBJECT}' BEGIN SELECT RAISE(ABORT, 'g8 poison'); END`);
		db.close();
	}
}

export default {
	title: "Failure reaches a person",
	threshold: "a stuck inbound message, a DLQ backlog and AI budget at the alert threshold each reach an admin in the app or by push",
	async run(ctx) {
		const app = await ctx.privateApp(poisonOneMessage);
		// Stuck: the inbound reconciliation's own ledger of mail held for operator review.
		const raw = await app.mf.getR2Bucket("RAW_MAIL_BUCKET");
		const rawKey = `inbound/g8-stuck-${Date.now()}.eml`;
		await raw.put(`system/reconciliation-anomalies/${encodeURIComponent(rawKey)}.json`, JSON.stringify({ detectedAt: new Date().toISOString(), errorCode: "STORED_PROJECTION_MISSING", ingressId: "g8-stuck", mailboxId: app.mailbox, rawKey, status: "pending_operator_review" }), { customMetadata: { errorCode: "STORED_PROJECTION_MISSING", status: "pending_operator_review" } });
		// AI budget: what the cost ledger records when a completed call crosses the alert threshold.
		const d1 = await app.mf.getD1Database("DB");
		const month = new Date().toISOString().slice(0, 7);
		await d1.prepare("INSERT OR REPLACE INTO ai_usage_months (environment, month_key, spent_micros, reserved_micros, approved_budget_micros, alert_emitted_at, updated_at) VALUES ('production', ?1, 25000000, 0, 50000000, ?2, ?2)").bind(month, Date.now()).run();
		// DLQ: a real delivery the mailbox refuses to store, retried until the queue gives up.
		await deliver(app.baseUrl, { from: "stuck@partner.example", to: app.mailbox, raw: eml({ from: "Stuck Sender <stuck@partner.example>", to: app.mailbox, subject: POISON_SUBJECT, messageId: `g8-${Date.now()}@climb.example`, date: new Date().toISOString(), text: "This one never lands." }) }).catch(() => {});
		const cron = await (await app.mf.getWorker()).scheduled({ cron: "*/5 * * * *" });

		const started = Date.now();
		const reached = {};
		while (Date.now() - started < WAIT_MS && Object.keys(reached).length < 3) {
			const { alerts } = await api(app.baseUrl, app.cookie, ALERT_FEED);
			for (const alert of alerts) {
				if (["inbound_stuck", "inbound_failed", "ai_budget"].includes(alert.kind)) reached[alert.kind] ??= ((Date.now() - started) / 1000).toFixed(0);
			}
			if (Object.keys(reached).length < 3) await delay(3_000);
		}
		const kinds = { inbound_stuck: "stuck inbound", inbound_failed: "unstored inbound (DLQ path)", ai_budget: "AI budget" };
		const lines = Object.entries(kinds).map(([kind, name]) => (reached[kind] ? `${name} reached the admin feed in ${reached[kind]} s` : `${name} never reached the admin feed`));
		const count = Object.keys(reached).length;
		return {
			status: count === 3 ? "pass" : "fail",
			value: `${count}/3`,
			detail: `${lines.join("; ")}. Provocations: a pending-review entry in the inbound reconciliation ledger then the 5-minute cron (outcome ${cron.outcome}); a real delivery whose storage always fails: the inbound queue hands it to emergency forwarding and retries it toward its DLQ, and both lanes raise the same \"incoming mail could not be stored\" alert; this month's AI ledger marked at the alert threshold then the cron. Read from GET ${ALERT_FEED} as the admin; admins with push enabled on their own mailbox also get a web push per new alert.`,
		};
	},
};
