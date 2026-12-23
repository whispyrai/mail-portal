import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { apply } from "../../durableObject/commands.ts";
import { arrivalsBySeq } from "../../durableObject/events.ts";
import { mailboxMigrations } from "../../durableObject/migrations.ts";
import { classifyMessage } from "../classify-message.ts";
import { isMailboxMine } from "../live-mailbox-authorization.ts";
import { applySqliteMigrations, sqlStorage, transactions } from "../../testing/sqlite-migrations.test.ts";
import { sqliteD1 } from "../../testing/sqlite-d1.mjs";
import { identityHash, messageIdentitySql } from "../../../shared/message-identity.ts";
import { pushDeliveryPreferences } from "./delivery-preferences.ts";
import { enqueuePushNotification, processPushOutbox } from "./outbox.ts";
import { buildPushPayload } from "./payload.ts";

const NOW = Date.parse("2026-12-22T09:00:00.000Z");
const SARA = "sara@mail.example", TEAM = "contact@mail.example", OMAR = "omar@mail.example";

/** Sara owns a mailbox and belongs to the shared one; she is an admin, so she can open Omar's, where her device was once registered. */
function world() {
	const accounts = new DatabaseSync(":memory:");
	for (const file of readdirSync(new URL("../../../migrations/", import.meta.url)).filter((name) => /^00(01|03|05|17)_/.test(name)).sort()) {
		accounts.exec(readFileSync(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
	}
	accounts.exec(`
		INSERT INTO users (id, email, password_hash, password_salt, role, is_active, mailbox_address, session_version, created_at, updated_at) VALUES
			('sara', '${SARA}', 'h', 's', 'ADMIN', 1, '${SARA}', 1, 1, 1), ('omar', '${OMAR}', 'h', 's', 'AGENT', 1, '${OMAR}', 1, 1, 1);
		INSERT INTO mailboxes (id, address, type, owner_user_id, is_active, created_at, updated_at) VALUES
			('${SARA}', '${SARA}', 'PERSONAL', 'sara', 1, 1, 1), ('${OMAR}', '${OMAR}', 'PERSONAL', 'omar', 1, 1, 1), ('${TEAM}', '${TEAM}', 'SHARED', NULL, 1, 1, 1);
		INSERT INTO mailbox_memberships (mailbox_id, user_id, created_at) VALUES ('${TEAM}', 'sara', 1)`);
	const db = sqliteD1(accounts) as unknown as D1Database;
	const sent: Array<{ mailbox: string; title: string; tag?: string }> = [];
	const mailboxes = new Map([SARA, TEAM, OMAR].map((address) => {
		const box = new DatabaseSync(":memory:");
		applySqliteMigrations(box, mailboxMigrations);
		box.exec(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES ('sara-phone', 'sara', 'https://push.example/1', 'p', 'a')`);
		return [address, box] as const;
	}));
	const arrive = (address: string, mail: { id: string; from: string; subject: string; body: string; conversation?: string; messageId?: string }) => {
		const box = mailboxes.get(address)!;
		const sql = sqlStorage(box);
		const classification = classifyMessage({ sender: mail.from, subject: mail.subject, body: mail.body });
		box.prepare(`INSERT INTO emails (id, thread_id, folder_id, date, sender, recipient, subject, body, read, classification, category, message_id, recipient_memory_origin)
			VALUES (?, ?, 'inbox', ?, ?, ?, ?, ?, 0, ?, ?, ?, 'live_inbound')`).run(mail.id, mail.conversation ?? mail.id, new Date(NOW).toISOString(), mail.from, address,
			mail.subject, mail.body, JSON.stringify(classification), classification.kind === "person" ? "people" : "updates", mail.messageId ?? `<${mail.id}>`);
		const { applied } = apply(sql, { actor: { kind: "system" }, command: { kind: "arrive", emailId: mail.id, arrival: "received" }, conversationIds: [mail.conversation ?? mail.id], at: new Date(NOW).toISOString() });
		const payload = buildPushPayload({ emailId: mail.id, mailboxId: address, fromAddress: mail.from, subject: mail.subject, body: mail.body, icon: "/i.png", badge: "/b.png" });
		const { identity } = sql.exec<{ identity: string }>(`SELECT ${messageIdentitySql("e")} AS identity FROM emails e WHERE id = ?`, mail.id).one();
		enqueuePushNotification(sql, { emailId: mail.id, mailboxId: address, payload: { ...payload, data: { ...payload.data, message: identityHash(identity) } }, now: new Date(NOW).toISOString() });
		return applied.at(-1)!.seq;
	};
	const deliver = async () => {
		for (const [mailbox, box] of mailboxes) {
			await processPushOutbox({
				storage: { sql: sqlStorage(box), ...transactions(box) }, vapidConfigured: true, now: () => NOW, createToken: () => crypto.randomUUID(),
				isMine: (userId, mailboxId) => isMailboxMine({ DB: db }, userId, mailboxId),
				shouldDeliver: pushDeliveryPreferences({ db, sql: sqlStorage(box), now: () => NOW }),
				send: async (_subscription, body) => {
					const payload = JSON.parse(body) as { title: string; data: { message?: string } };
					sent.push({ mailbox, title: payload.title, tag: payload.data.message });
					return { ok: true };
				},
			});
		}
		return sent.splice(0);
	};
	return { mailboxes, arrive, deliver };
}

test("a code and a newsletter alert in own and shared mailboxes", async () => {
	const w = world();
	w.arrive(SARA, { id: "code", from: "no-reply@accounts.example", subject: "Your verification code is 481920", body: "481920" });
	w.arrive(TEAM, { id: "news", from: "newsletter@weekly.example", subject: "This week in property", body: "Unsubscribe any time." });
	assert.deepEqual((await w.deliver()).map(({ mailbox, title }) => [mailbox, title]), [[SARA, "no-reply"], [TEAM, "newsletter"]]);
});

test("a reply in a Junk conversation does not alert, nor does mail in a teammate's mailbox, whose old registration goes", async () => {
	const w = world();
	w.arrive(SARA, { id: "pitch", from: "seo@pitch.example", subject: "Rank first", body: "Hello" });
	await w.deliver();
	apply(sqlStorage(w.mailboxes.get(SARA)!), { actor: { kind: "user", id: "sara" }, command: { kind: "place", place: "junk" }, conversationIds: ["pitch"] });
	const seq = w.arrive(SARA, { id: "again", conversation: "pitch", from: "seo@pitch.example", subject: "Re: Rank first", body: "Any thoughts?" });
	w.arrive(OMAR, { id: "his", from: "client@deal.example", subject: "Offer", body: "Can we talk?" });
	assert.deepEqual(await w.deliver(), []);
	assert.deepEqual(arrivalsBySeq(sqlStorage(w.mailboxes.get(SARA)!), [seq], NOW + 1_000), [], "and no toast");
	assert.equal(w.mailboxes.get(OMAR)!.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get()!.n, 0);
	assert.equal(w.mailboxes.get(SARA)!.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get()!.n, 1);
});

test("a message that reached two of the person's mailboxes carries one tag, in the alert and in the toast", async () => {
	const w = world();
	const seqs = [SARA, TEAM].map((address) => w.arrive(address, { id: `copy-${address}`, messageId: "<deal@client.example>", from: "client@deal.example", subject: "Offer", body: "Hi both" }));
	const tags = (await w.deliver()).map((alert) => alert.tag);
	assert.equal(tags.length, 2);
	assert.equal(new Set(tags).size, 1);
	const toasts = [SARA, TEAM].flatMap((address, index) => arrivalsBySeq(sqlStorage(w.mailboxes.get(address)!), [seqs[index]!], NOW + 1_000));
	assert.deepEqual(toasts.map((arrival) => arrival.message), tags);
	assert.deepEqual(arrivalsBySeq(sqlStorage(w.mailboxes.get(SARA)!), [seqs[0]!], NOW + 6 * 60_000), [], "a tab that slept does not replay the night's mail");
});
