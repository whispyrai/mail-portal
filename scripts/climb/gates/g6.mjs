import { randomUUID } from "node:crypto";
import { api, delay } from "../lib/runtime.mjs";

const KEYS = 300;
const SETTLE_MS = 180_000;

/** Deterministic fault plan per SES attempt: what a flaky provider does to a real sender. */
function faultFor(index) {
	const roll = (index * 7919) % 100;
	if (roll < 12) return "5xx";
	if (roll < 22) return "accepted-then-reset";
	if (roll < 27) return "accepted-slow";
	return "ok";
}

export default {
	title: "At most one send",
	threshold: "500 sends with SES timeouts, 5xx, double clicks and retries: <= 1 accepted send per key; 'Sent' only when actually sent",
	async run(ctx) {
		const app = await ctx.privateApp();
		let attempt = 0;
		app.outbound.answer = async (send) => {
			const fault = faultFor(attempt++);
			send.fault = fault;
			send.accepted = fault !== "5xx";
			if (fault === "5xx") return new Response(JSON.stringify({ message: "Service unavailable" }), { status: 503 });
			if (fault === "accepted-then-reset") throw new Error("connection reset after SES accepted the message");
			if (fault === "accepted-slow") await delay(2_000);
			return Response.json({ MessageId: `local-${randomUUID()}` });
		};
		// 300 keys: 150 single clicks, 100 double clicks (two concurrent posts), 50 client retries (a third post 2 s later) = 500 posts.
		const keys = Array.from({ length: KEYS }, (_, index) => ({ index, key: `g6-${randomUUID()}`, posts: index < 150 ? 1 : index < 250 ? 2 : 3 }));
		const send = (entry) => api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails`, { method: "POST", body: { to: `rcpt-${entry.index}@partner.example`, from: app.mailbox, subject: `G6 send ${entry.index}`, text: "At most once.", idempotency_key: entry.key } }).then((response) => response, (error) => ({ error: String(error.message).slice(0, 120) }));
		let posts = 0;
		const responses = new Map();
		for (let offset = 0; offset < keys.length; offset += 25) {
			await Promise.all(keys.slice(offset, offset + 25).map(async (entry) => {
				const first = await Promise.all(Array.from({ length: Math.min(entry.posts, 2) }, () => send(entry)));
				posts += first.length;
				if (entry.posts === 3) {
					await delay(2_000);
					first.push(await send(entry));
					posts += 1;
				}
				responses.set(entry.key, first);
			}));
		}
		const deliveryOf = (entry) => responses.get(entry.key).find((response) => response.deliveryId)?.deliveryId;
		const distinctDeliveries = keys.filter((entry) => new Set(responses.get(entry.key).map((response) => response.deliveryId).filter(Boolean)).size > 1);
		const deadline = Date.now() + SETTLE_MS;
		let statuses = new Map();
		while (Date.now() < deadline) {
			await delay(10_000);
			// What the person is shown: each send's operation (its id is the delivery's).
			const operations = await api(app.baseUrl, app.cookie, "/api/v1/operations").then((answer) => answer.mailboxes[app.mailbox] ?? [], () => []);
			const stateOf = new Map(operations.map((operation) => [operation.id, operation.state]));
			statuses = new Map(keys.filter(deliveryOf).map((entry) => [entry.key, stateOf.get(deliveryOf(entry)) ?? "unreadable"]));
			if ([...statuses.values()].every((state) => ["done", "failed", "cancelled"].includes(state))) break;
		}
		const acceptedByDelivery = new Map();
		for (const sent of app.outbound.sends.filter((entry) => entry.accepted)) acceptedByDelivery.set(sent.deliveryId, (acceptedByDelivery.get(sent.deliveryId) ?? 0) + 1);
		const duplicates = keys.filter((entry) => (acceptedByDelivery.get(deliveryOf(entry)) ?? 0) > 1);
		const falseSent = keys.filter((entry) => statuses.get(entry.key) === "done" && !acceptedByDelivery.get(deliveryOf(entry)));
		const rejected = keys.filter((entry) => !deliveryOf(entry));
		const tally = {};
		for (const status of statuses.values()) tally[status] = (tally[status] ?? 0) + 1;
		const violations = duplicates.length + falseSent.length + distinctDeliveries.length;
		return {
			status: rejected.length > KEYS / 2 ? "not-measured" : violations === 0 ? "pass" : "fail",
			value: violations,
			detail: `${posts} posts over ${KEYS} keys, ${attempt} SES attempts (${app.outbound.sends.filter((entry) => entry.accepted).length} accepted). Keys with >1 accepted send: ${duplicates.length}; keys shown sent (done) with no accepted send: ${falseSent.length}; keys that got 2+ deliveries: ${distinctDeliveries.length}; keys never enqueued: ${rejected.length}${rejected.length ? ` (${responses.get(rejected[0].key)[0].error})` : ""}. Final statuses: ${JSON.stringify(tally)}.`,
		};
	},
};
