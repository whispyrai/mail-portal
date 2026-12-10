import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContext } from "./lib/context.mjs";
import { mapPool, practice } from "../../workers/lib/ai/gate-practice.mjs";

const [snapshot, out] = process.argv.slice(2);
const ctx = createContext({ evidence: join(dirname(out), "case-runs"), snapshot });
const anchors = {
	wiser: { "shared-buyer-answered": "Mahmoud", "shared-buyer-open": "Sara", "wiser-vendor": "Anthropic", "wiser-commitments": "City Edge" },
	marquista: { "producer-mrsool": "Mrsool" },
	whispyr: { "rep-price": "Mohamed" },
};
const evidence = await practice(ctx, "v10", async ({ lib, profiles, withBrand }) => {
	const records = [];
	for (const profile of profiles) await withBrand(profile, async (brand) => {
		const company = await lib.readCompanyNotes(brand.env);
		const tasks = Object.entries(anchors[brand.brand]).flatMap(([key, name]) =>
			Object.entries(brand.manifest.keys[key].emailIds).map(([mailboxId, emailId]) => ({ name, mailboxId, emailId })));
		const deferred = [];
		records.push(...await mapPool(tasks, 4, async ({ name, mailboxId, emailId }) => {
			const thread = brand.thread(mailboxId, emailId);
			const box = brand.manifest.mailboxes.all.find(({ address }) => address === mailboxId);
			const conversationId = thread[0]?.thread_id ?? emailId;
			const started = Date.now();
			const defer = (work) => deferred.push(work);
			const run = async (automatic) => {
				try {
					return await lib.makeDraft(brand.env, {
						mailboxId, actorUserId: "evidence", senderName: box.name, company, shared: Boolean(box.shared),
						voice: null, signature: brand.signature(box), voiceSource: "sent", examples: brand.history(mailboxId).samples,
						thread, defer, request: { kind: "reply", conversationId, ...(automatic ? { automatic } : {}) },
					});
				} catch (error) { return { held: error.message, reason: error.reason }; }
			};
			if (name === "City Edge") return { name, mailboxId, brief: await lib.conversationBrief(brand.env, mailboxId, conversationId, thread, defer) };
			const draft = await run(false);
			const auto = name === "Anthropic" || name === "Mrsool" ? await run(true) : undefined;
			return { name, mailboxId, draft, auto, ms: Date.now() - started };
		}));
		await Promise.allSettled(deferred);
	});
	return records;
}, { brands: Object.keys(anchors), port: Number(process.env.CLIMB_CASE_AI_PORT ?? 5463) });
writeFileSync(out, JSON.stringify(evidence, null, 2), { mode: 0o600 });
