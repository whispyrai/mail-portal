import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContext } from "./lib/context.mjs";
import { mapPool, practice } from "../../workers/lib/ai/gate-practice.mjs";

const [snapshot, out] = process.argv.slice(2);
const ctx = createContext({ evidence: join(dirname(out), "case-runs"), snapshot });
const anchors = {
	wiser: { "shared-buyer-answered": "Mahmoud", "shared-buyer-open": "Sara", "wiser-vendor": "Anthropic" },
	marquista: { "producer-home-bakery": "Home Bakery", "producer-brief": "MIT", "producer-mrsool": "Mrsool" },
	whispyr: { "rep-arabic": "Ismail", "rep-price": "Mohamed" },
};
const evidence = await practice(ctx, "v9", async ({ lib, profiles, withBrand }) => {
	const records = [];
	for (const profile of profiles) await withBrand(profile, async (brand) => {
		const tasks = Object.entries(anchors[brand.brand]).flatMap(([key, name]) =>
			Object.entries(brand.manifest.keys[key].emailIds).map(([mailboxId, emailId]) => ({ name, mailboxId, emailId })));
		const deferred = [];
		records.push(...await mapPool(tasks, 4, async ({ name, mailboxId, emailId }) => {
			const thread = brand.thread(mailboxId, emailId);
			const box = brand.manifest.mailboxes.all.find(({ address }) => address === mailboxId);
			const samples = brand.signatureSamples(mailboxId);
			const learnedSignature = box.shared ? undefined : lib.learnMailboxSignature(samples, mailboxId);
			const conversationId = thread[0]?.thread_id ?? emailId;
			const latest = thread.at(-1);
			// Replay a request made two minutes after the last outbound in this fixture.
			const now = name === "MIT" ? Date.parse(latest?.date ?? "") + 120_000 : undefined;
			const started = Date.now();
			const input = { mailboxId, actorUserId: "evidence", senderName: box.name, company: lib.COMPANY_NOTES[brand.brand],
				shared: Boolean(box.shared), voice: null, signature: brand.signature(box) || learnedSignature || "",
				voiceSource: "sent", examples: brand.history(mailboxId).samples, thread, now: Number.isFinite(now) ? now : undefined,
				defer: (work) => deferred.push(work), request: { kind: "reply", conversationId } };
			const display = (r) => r.status === "fulfilled" ? r.value : { held: r.reason?.message, reason: r.reason?.reason };
			const cutdownId = brand.manifest.keys["producer-revisions"]?.emailIds[mailboxId];
			const cutdown = thread.findIndex(({ id }) => id === cutdownId);
			const [draft, brief, openBrief] = await Promise.allSettled([
				lib.makeDraft(brand.env, input),
				name === "MIT" ? lib.conversationBrief(brand.env, mailboxId, conversationId, thread, input.defer) : null,
				name === "MIT" && cutdown >= 0 ? lib.conversationBrief(brand.env, mailboxId, conversationId, thread.slice(0, cutdown + 1), input.defer) : null,
			]);
			return { name, mailboxId, ms: Date.now() - started, latest: latest && { id: latest.id, date: latest.date, folder: latest.folderId },
				draft: display(draft), brief: display(brief), openBrief: display(openBrief), learnedSignature, storedSignature: brand.signature(box) };
		}));
		await Promise.allSettled(deferred);
	});
	return records;
}, { brands: Object.keys(anchors), port: Number(process.env.CLIMB_CASE_AI_PORT ?? 5463) });
writeFileSync(out, JSON.stringify(evidence, null, 2), { mode: 0o600 });
