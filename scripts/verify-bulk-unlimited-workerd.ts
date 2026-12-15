import assert from "node:assert/strict";
import test from "node:test";
import { startBulkRuntime } from "../workers/testing/bulk-do-runtime.ts";

const RECIPIENTS = 10_000;
// Below what local workerd sustains (about 24 ms a send), so the configured rate is the bottleneck, as SES is in
// production, and the ETA can be held to account. It runs for minutes, so it lives outside `npm test`:
// `npm run test:workerd:bulk-unlimited`.
const RATE = 25;

type Progress = {
	status: string;
	total: number;
	sent: number;
	queued: number;
	failed: number;
	unconfirmed: number;
	etaAt: string | null;
	ratePerSecond: number;
};

test(
	"10,000 recipients are accepted with an ETA, never refused, and each reaches SES exactly once",
	{ timeout: 900_000 },
	async () => {
		// The fake SES: every accepted call is one message out. Every 1,500th call is throttled first, the way SES
		// answers when the account's rate is exceeded, so the throttle path is part of the count.
		let throttled = 0;
		const accepted = new Map<string, number>();
		const recipients = new Set<string>();
		const runtime = await startBulkRuntime({
			rate: RATE,
			ses: (call, body) => {
				if (call % 1_500 === 0) {
					throttled += 1;
					return Response.json({ message: "Maximum sending rate exceeded." }, { status: 429 });
				}
				const delivery = body.EmailTags?.find((tag) => tag.Name === "DeliveryId")?.Value ?? "missing";
				accepted.set(delivery, (accepted.get(delivery) ?? 0) + 1);
				for (const address of body.Destination?.ToAddresses ?? []) recipients.add(address);
				return null;
			},
		});
		try {
			const { rpc } = runtime;
			const list = Array.from({ length: RECIPIENTS }, (_, index) => ({ email: `person-${index}@partner.example` }));
			const jobId = await runtime.startCampaign(list);
			const progress = () => rpc<Progress>("/job", { jobId });
			const scheduled = await progress();
			assert.equal(scheduled.total, RECIPIENTS);
			assert.equal(scheduled.ratePerSecond, RATE);
			assert.ok(scheduled.etaAt, "an accepted campaign carries an ETA");
			const eta = Date.parse(scheduled.etaAt!) - Date.now();
			assert.ok(eta > 0 && eta <= (RECIPIENTS / RATE) * 1_000 + 2_000, `ETA ${eta} ms is the queue at ${RATE}/s`);
			const promised = Date.parse(scheduled.etaAt!);

			const deadline = promised + 120_000;
			let state = scheduled;
			while (Date.now() < deadline) {
				state = await progress();
				if (state.queued === 0) break;
				await new Promise((resolve) => setTimeout(resolve, 500));
			}
			assert.deepEqual(
				{ status: state.status, sent: state.sent, failed: state.failed, unconfirmed: state.unconfirmed, queued: state.queued, etaAt: state.etaAt },
				{ status: "done", sent: RECIPIENTS, failed: 0, unconfirmed: 0, queued: 0, etaAt: null },
			);
			// SES throttles a few calls along the way; each pause is at most a second or two past the promise.
			assert.ok(Date.now() <= promised + 30_000, `done ${Math.round((Date.now() - promised) / 1_000)} s after the ETA it gave`);
			assert.ok(throttled >= 5, `SES throttled ${throttled} calls along the way`);
			assert.equal(accepted.size, RECIPIENTS, "every recipient's delivery reached SES");
			assert.deepEqual([...accepted.values()].filter((count) => count !== 1), [], "no delivery was accepted twice");
			assert.equal(recipients.size, RECIPIENTS);
		} finally {
			await runtime.dispose();
		}
	},
);
