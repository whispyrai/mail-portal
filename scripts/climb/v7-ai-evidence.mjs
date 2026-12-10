import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContext } from "./lib/context.mjs";
import { mapPool, practice } from "../../workers/lib/ai/gate-practice.mjs";

const [snapshot, out] = process.argv.slice(2);
const ctx = createContext({ evidence: join(dirname(out), "case-runs"), snapshot });
const results = await practice(ctx, "sample", async ({ lib, profiles, withBrand }) => {
	const anchors = {
		wiser: { "wiser-vendor": "Anthropic", "shared-buyer-answered": "Mahmoud", "wiser-rollout-14-3": "Handoff" },
		marquista: { "producer-mrsool": "Mrsool", "producer-brief": "MIT" },
		whispyr: { "rep-reply": "Kiran", "rep-price": "Mohamed", "rep-arabic": "Ismail" },
	};
	const settled = [];
	const records = [];
	for (const profile of profiles) await withBrand(profile, async (brand) => {
		const tasks = Object.entries(anchors[brand.brand]).flatMap(([key, name]) =>
			Object.entries(brand.manifest.keys[key].emailIds).map(([mailboxId, emailId]) => ({ name, mailboxId, emailId })));
		records.push(...await mapPool(tasks, 4, async ({ name, mailboxId, emailId }) => {
			const anchored = brand.thread(mailboxId, emailId);
			const candidates = name === "Kiran" ? brand.cases(mailboxId).filter(({ thread }) =>
				thread.some(({ senderName, body }) => /\bKiran\b/i.test(senderName ?? "") && /duplicat/i.test(body))) : [];
			const thread = candidates.length ? brand.thread(mailboxId, candidates[0].thread.at(-1).id) : anchored;
			const box = brand.manifest.mailboxes.all.find(({ address }) => address === mailboxId);
			const context = { mailboxId, actorUserId: "evidence", company: lib.COMPANY_NOTES[brand.brand], shared: Boolean(box.shared),
				voice: null, signature: brand.signature(box), voiceSource: "sent", examples: brand.history(mailboxId).samples, thread,
				defer: (work) => settled.push(work) };
			const id = thread[0]?.thread_id ?? emailId;
			const started = Date.now();
			const [draft, brief] = await Promise.allSettled([
				lib.makeDraft(brand.env, { ...context, request: { kind: "reply", conversationId: id } }),
				lib.conversationBrief(brand.env, mailboxId, id, thread, context.defer),
			]);
			const display = (result) => result.status === "fulfilled" ? result.value : { held: result.reason?.message, reason: result.reason?.reason };
			return { name, mailboxId, exactDuplicateQuestion: name === "Kiran" ? candidates.length > 0 : undefined, messageCount: thread.length, subject: thread.at(-1)?.subject, latest: thread.slice(-2).map(({ id, folderId }) => ({ id, folderId })), ms: Date.now() - started,
				draft: display(draft), brief: display(brief) };
		}));
		await Promise.allSettled(settled.splice(0));
	});
	return records;
}, { brands: ["wiser", "marquista", "whispyr"], port: 5453 });
writeFileSync(out, JSON.stringify(results, null, 2), { mode: 0o600 });
