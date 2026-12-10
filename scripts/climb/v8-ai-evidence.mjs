import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createContext } from "./lib/context.mjs";
import { mapPool, practice } from "../../workers/lib/ai/gate-practice.mjs";

const [snapshot, out] = process.argv.slice(2);
const ctx = createContext({ evidence: join(dirname(out), "case-runs"), snapshot });
const results = await practice(ctx, "sample", async ({ lib, profiles, withBrand }) => {
	const anchors = {
		wiser: { "wiser-vendor": "Anthropic", "shared-buyer-answered": "Mahmoud", "shared-buyer-open": "Sara" },
		marquista: { "producer-mrsool": "Mrsool", "producer-brief": "MIT" },
		whispyr: { "rep-routing": "Kiran", "rep-price": "Mohamed", "rep-arabic": "Ismail" },
	};
	const settled = [];
	const records = [];
	for (const profile of profiles) await withBrand(profile, async (brand) => {
		const tasks = Object.entries(anchors[brand.brand]).flatMap(([key, name]) =>
			Object.entries(brand.manifest.keys[key].emailIds).map(([mailboxId, emailId]) => ({ name, mailboxId, emailId })));
		records.push(...await mapPool(tasks, 4, async ({ name, mailboxId, emailId }) => {
			const thread = brand.thread(mailboxId, emailId);
			const box = brand.manifest.mailboxes.all.find(({ address }) => address === mailboxId);
			const context = { mailboxId, actorUserId: "evidence", senderName: box.name, company: lib.COMPANY_NOTES[brand.brand], shared: Boolean(box.shared),
				voice: null, signature: brand.signature(box), voiceSource: "sent", examples: brand.history(mailboxId).samples, thread,
				defer: (work) => settled.push(work) };
			const id = thread[0]?.thread_id ?? emailId;
			const started = Date.now();
			const timings = [];
			const durationMail = name === "MIT" ? thread.find(({ body }) => /ثانيت(?:ين|ان)/u.test(body)) : undefined;
			const result = await Promise.allSettled([
				lib.makeDraft(brand.env, { ...context, timing: (step, ms) => timings.push({ step, ms }), request: { kind: "reply", conversationId: id } }),
				durationMail ? lib.translateMessage(brand.env, mailboxId, durationMail, "en") : null,
			]);
			const display = (entry) => entry.status === "fulfilled" ? entry.value : { held: entry.reason?.message, reason: entry.reason?.reason };
			return { name, mailboxId, source: brand.manifest.keys[Object.keys(anchors[brand.brand]).find((key) => anchors[brand.brand][key] === name)]?.source,
				ms: Date.now() - started, timings, draft: display(result[0]), translation: display(result[1]),
				recipientNames: thread.map(({ senderName }) => senderName).filter(Boolean),
				subject: thread.at(-1)?.subject,
				latest: thread.at(-1)?.body,
				learnedSignature: box.shared ? undefined : lib.learnMailboxSignature(brand.signatureSamples(mailboxId), mailboxId),
			};

		}));
		await Promise.allSettled(settled.splice(0));
	});
	return records;
}, { brands: ["wiser", "marquista", "whispyr"], port: Number(process.env.CLIMB_CASE_AI_PORT ?? 5417) });
writeFileSync(out, JSON.stringify(results, null, 2), { mode: 0o600 });
