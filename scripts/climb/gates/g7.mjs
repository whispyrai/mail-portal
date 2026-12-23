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

const LEAD_MS = 65_000;
const ALLOWED_MS = 60_000;

export default {
	title: "Timers fire",
	threshold: "send-later fires within 60 s of its time while another alarm lane throws",
	async run(ctx) {
		const app = await ctx.privateApp(poisonBulkLane);
		const due = new Date(Date.now() + LEAD_MS).toISOString();
		const sent = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails`, { method: "POST", body: { to: "later@partner.example", from: app.mailbox, subject: "G7 send later", text: "Scheduled send.", idempotency_key: `g7-${randomUUID()}`, scheduled_for: due } });
		const dueAt = Date.parse(due);
		let fired = null;
		while (!fired && Date.now() < dueAt + ALLOWED_MS) {
			await delay(1_000);
			fired = app.outbound.sends.find((entry) => entry.deliveryId === sent.deliveryId)?.at ?? null;
		}
		const throwingPasses = (app.log().match(/lane: 'bulk_maintenance',\s+status: 'failure'/g) ?? []).length;
		return {
			status: throwingPasses === 0 ? "not-measured" : fired && fired - dueAt <= ALLOWED_MS ? "pass" : "fail",
			value: fired ? Number(((fired - dueAt) / 1000).toFixed(1)) : null,
			detail: `${fired ? `Send later fired ${((fired - dueAt) / 1000).toFixed(1)} s after its time` : "Send later did not fire within 60 s"}. Throwing lane: the bulk-send lane's queue was made undeserializable and threw ${throwingPasses} time(s)${throwingPasses ? "" : ", so the fault condition did not take hold"}.`,
		};
	},
};
