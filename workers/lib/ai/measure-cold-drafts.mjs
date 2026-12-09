import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mapPool, practice } from "./gate-practice.mjs";

const [, , snapshot, evidence] = process.argv;
if (!snapshot || !evidence) throw new Error("Usage: node workers/lib/ai/measure-cold-drafts.mjs SNAPSHOT EVIDENCE");
const results = await practice({
	snapshot,
	evidence(gate) {
		const dir = join(evidence, gate);
		mkdirSync(dir, { recursive: true });
		return dir;
	},
}, "cold-drafts", async ({ lib, profiles: [profile], withBrand }) => withBrand(profile, async (wiser) => {
	wiser.db.exec("DELETE FROM ai_response_cache WHERE feature IN ('checked_draft', 'writing_draft', 'draft_claim_check')");
	const boxes = wiser.manifest.mailboxes.all.flatMap((box) => {
		const actor = wiser.manifest.accounts.find((account) => account.active !== false &&
			(box.shared ? box.members.includes(account.email) : box.owner === account.email));
		const cases = actor && wiser.cases(box.address).filter(({ thread }) => lib.isReplyableDraftMail(thread.at(-1)));
		return cases?.length ? [{ box, actor, cases, signature: wiser.signature(box), history: wiser.history(box.address) }] : [];
	});
	const cases = [];
	for (let i = 0; cases.length < 30 && boxes.some((box) => i < box.cases.length); i++) {
		for (const { cases: available, ...box } of boxes) {
			if (cases.length < 30 && available[i]) cases.push({ ...box, ...available[i] });
		}
	}
	if (cases.length !== 30) throw new Error(`Only ${cases.length} distinct real reply threads available`);
	const deferred = [];
	const measured = await mapPool(cases, 10, async ({ box, actor, id, thread, history, signature }) => {
		const started = performance.now();
		const timing = {};
		try {
			const result = await lib.makeDraft(wiser.env, {
				mailboxId: box.address, actorUserId: actor.userId, shared: box.shared, signature, thread,
				company: lib.COMPANY_NOTES.wiser, voice: null, voiceSource: "sent", examples: history.samples.slice(0, 40),
				defer: (work) => deferred.push(work),
				timing: (key, ms) => { timing[key] = (timing[key] ?? 0) + ms; },
				request: { kind: "reply", conversationId: id, messageId: thread.at(-1).id },
			});
			return { ms: Math.round(performance.now() - started), ready: Boolean(result.text.trim()), timing };
		} catch (error) {
			return { ms: Math.round(performance.now() - started), ready: false, error: error instanceof Error ? error.name : "UnknownError", timing };
		}
	});
	await Promise.allSettled(deferred);
	const sorted = measured.map(({ ms }) => ms).sort((a, b) => a - b);
	const result = {
		n: measured.length, concurrency: 10, p50Ms: sorted[Math.ceil(sorted.length * 0.5) - 1],
		p90Ms: sorted[Math.ceil(sorted.length * 0.9) - 1], maxMs: sorted.at(-1),
		failures: measured.filter(({ ready }) => !ready).length,
		starters: measured.filter(({ timing }) => timing.thread_starter).length, measured,
	};
	return result;
}), { brands: ["wiser"] });
writeFileSync(join(evidence, "cold-drafts.json"), JSON.stringify(results, null, 2));
const { measured: _measured, ...summary } = results;
console.log(summary);
