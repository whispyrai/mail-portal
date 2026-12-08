import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mapPool, practice } from "../../../workers/lib/ai/gate-practice.mjs";

const neuronMigration = new URL("../../../migrations/0018_add_ai_usage_neurons.sql", import.meta.url);

const ledger = (db) => db.prepare(`SELECT feature, model, state, prompt_tokens AS input, completion_tokens AS output,
	neurons FROM ai_usage_events WHERE provider_started_at IS NOT NULL ORDER BY created_at, id`).all();

async function calibrate(brand, lib) {
	if (!brand.db.prepare("PRAGMA table_xinfo(ai_usage_events)").all().some(({ name }) => name === "neurons")) {
		brand.db.exec(readFileSync(neuronMigration, "utf8"));
	}
	const started = ledger(brand.db).length;
	const repeats = [];
	const misses = [];
	const rejected = [];
	const repeat = async (name, action, valid) => {
		try {
			const measured = async () => {
				try { return await action(); }
				catch (error) {
					if (!(error instanceof lib.UnsupportedDraft)) throw error;
					return { refused: true };
				}
			};
			const first = await measured();
			if (first?.refused) rejected.push(name);
			else if (!valid(first)) throw new Error("Unexpected feature output");
			const paidBefore = ledger(brand.db).length;
			const second = await measured();
			const payload = (value) => name === "search_interpreter" ? value?.filters : value;
			repeats.push({ name, cached: JSON.stringify(payload(first)) === JSON.stringify(payload(second)) && ledger(brand.db).length === paidBefore });
			return first;
		} catch (error) {
			misses.push({ name, error: error.message });
			return null;
		}
	};
	const accounts = brand.manifest.accounts.filter((a) => a.active !== false && !a.detached);
	const datasets = accounts.map((account) => ({ account, cases: brand.cases(account.email), history: brand.history(account.email) }));
	const { account, cases: data, history } = datasets.find((d) => lib.qualifiesForLearnedVoice(d.history) && d.cases.length)
		?? datasets.find((d) => d.cases.length) ?? datasets[0];
	const { email: mailboxId, userId: actorUserId } = account;
	const brandBrief = datasets.flatMap((d) => d.cases.map((c) => ({ ...c, mailboxId: d.account.email })))
		.find((x) => x.thread.length >= 3 || x.thread.some((m) => m.body.length >= 1800));
	const latest = data.find((x) => x.thread.at(-1)?.body.trim())?.thread.at(-1);
	const arabic = data.flatMap((x) => x.thread).find((m) => lib.arabicText(m.body)) ?? latest;
	const query = "find PDF attachments from last month";
	const args = { mailboxId, actorUserId };
	const company = await lib.writeCompanyNotes(brand.env, brand.company);
	const voice = await repeat("writing_voice", () => lib.learnVoice(brand.env, mailboxId, actorUserId,
		{ total: history.sentCount, samples: history.samples.slice(0, 40) }, company, history), (x) => !!x?.card);
	if (latest) await repeat("people_label", () => lib.classifyPeopleConversation(brand.env, { mailboxId, newest: latest, category: "people", outgoing: false }), (x) => x?.citation === latest.id);
	if (brandBrief) await repeat("conversation_brief", () => lib.conversationBrief(brand.env, brandBrief.mailboxId, brandBrief.id, brandBrief.thread), (x) => !!x?.about?.citations.length);
	if (arabic) await repeat("message_translation", () => lib.translateMessage(brand.env, mailboxId, arabic), (x) => !!x?.text);
	const call = (feature, ...text) => lib.createSemanticEmbeddingRunner(brand.env, { ...args, feature })(text);
	await repeat("semantic_query_embedding", () => call("semantic_query_embedding", query), (x) => x[0]?.length === lib.VECTOR_DIMENSIONS);
	if (latest) await repeat("semantic_message_index", () => call("semantic_message_index", latest.body.slice(0, 3000)), (x) => x[0]?.length === lib.VECTOR_DIMENSIONS);
	const pdf = brand.smallPdf();
	const markdown = pdf && await repeat("semantic_document_markdown", () => lib.createWorkersAiSemanticRichDocumentConverter(brand.env, mailboxId).convert(pdf), (x) => !!x?.trim());
	if (markdown) await repeat("semantic_attachment_index", () => call("semantic_attachment_index", markdown.slice(0, 3000)), (x) => x[0]?.length === lib.VECTOR_DIMENSIONS);
	const searchDeps = lib.createAiSearchInterpreterRuntime(brand.env, {
		stub: { async getAiSearchInterpreterCatalog() { return { folders: [{ id: "inbox", name: "Inbox" }], labels: [] }; } }, ...args,
	});
	await repeat("search_interpreter", () => lib.runAiSearchInterpreter(searchDeps, { ...args, request: { intent: query, timezone: "Africa/Cairo" } }), (x) => x?.state === "generated" || x?.state === "cached");
	const signature = brand.signature(brand.manifest.mailboxes.all.find((b) => b.address === mailboxId));
	const draftParams = { ...args, company, voice: voice?.card ?? null, voiceSource: voice?.source, examples: voice?.examples ?? [],
		signature, shared: false, thread: data[0]?.thread ?? [] };
	const newRequest = { kind: "new", prompt: "Write a quick introduction and ask if they'd like to discuss their needs." };
	for (const model of [lib.SCOUT, lib.LLAMA]) {
		await repeat(`writing_draft:${model}`, () => lib.makeDraft(brand.env, { ...draftParams, model,
			request: data[0] ? { kind: "reply", conversationId: data[0].id } : newRequest,
		}), (x) => x?.text.endsWith(draftParams.signature));
	}
	if (data[0]) {
		await repeat("followup", () => lib.makeDraft(brand.env, { ...draftParams,
			request: { kind: "follow-up", conversationId: data[0].id },
		}), (x) => x?.text.endsWith(draftParams.signature));
		await repeat("new", () => lib.makeDraft(brand.env, { ...draftParams, thread: [], request: newRequest }),
			(x) => x?.text.endsWith(draftParams.signature));
	}
	await repeat("draft_refinement", () => lib.makeDraft(brand.env, { ...draftParams, thread: [],
		request: { kind: "refine", action: "shorter", text: "Thanks for getting in touch. Would you have time for a short conversation to talk through what you need?" },
	}), (x) => !!x?.text && !x.signature);
	return { brand: brand.brand, ledger: ledger(brand.db).slice(started), repeats, misses, rejected, dailyInbound: brand.dailyInbound(),
		people: accounts.length, learnedWriters: datasets.filter((d) => lib.qualifiesForLearnedVoice(d.history)).length, counts: brand.month(), storedVectors: Object.values(brand.manifest.counts).reduce((a, b) => a + b, 0) + brand.attachmentCount(),
		attachments: brand.attachmentCount(), usage: await lib.readAiUsage(brand.env) };
}

function replay(brands, model, lib) {
	const daily = Array(30).fill(0);
	const detail = [];
	for (const brand of brands) {
		const cost = (feature, onlyModel) => {
			const matches = (rows) => rows.filter((r) => r.state === "completed" && r.feature === feature && (!onlyModel || r.model === onlyModel));
			const local = matches(brand.ledger);
			const match = local.length ? local : matches(brands.flatMap((b) => b.ledger));
			return match.length ? Math.max(...match.map((r) => r.neurons)) : null;
		};
		const people = brand.people;
		const expected = {
			people_label: brand.dailyInbound.reduce((a, b) => a + b, 0),
			semantic_message_index: brand.dailyInbound.reduce((a, b) => a + b, 0) + brand.counts.sent,
			semantic_attachment_index: brand.attachments,
			semantic_document_markdown: brand.attachments,
			writing_voice: brand.learnedWriters ? Math.max(brand.learnedWriters, Math.ceil(brand.counts.sent / 25)) : 0,
			writing_draft: people * 30 * 5,
			draft_refinement: people * 30 * 2,
			draft_grounding: people * 30 * 7,
			conversation_brief: people * 30 * 12,
			message_translation: people * 30 * 4,
			search_interpreter: people * 30 * 8,
			semantic_query_embedding: people * 30 * 8,
		};
		const units = Object.fromEntries(Object.entries(expected).map(([feature, count]) => [feature, count ? cost(feature, feature === "writing_draft" ? model : undefined) : 0]));
		daily.forEach((_, day) => {
			daily[day] += Object.entries(expected).reduce((sum, [feature, count]) => {
				const calls = feature === "people_label" ? brand.dailyInbound[day]
					: feature === "semantic_message_index" ? brand.dailyInbound[day] + brand.counts.sent / 30 : count / 30;
				return sum + (units[feature] ?? 0) * calls;
			}, 0);
		});
		detail.push({ brand: brand.brand, expected, measuredNeuronsPerCall: units });
	}
	const searches = brands.reduce((n, b) => n + b.people * 30 * 8 * Math.max(1, b.people + (b.brand === "wiser" ? 2 : 0)), 0);
	const stored = brands.reduce((n, b) => n + b.storedVectors, 0);
	const vectorize = lib.projectVectorize(searches, stored);
	const workersAiUsd = lib.pricedNeurons(daily, lib.DAILY_FREE_NEURONS);
	return {
		model, complete: detail.every((x) => Object.values(x.measuredNeuronsPerCall).every((n) => n !== null)),
		workersAiUsd, vectorize, totalUsd: workersAiUsd + vectorize.usd, daily, detail,
	};
}

export default {
	title: "AI cost",
	threshold: "replay across four brands <= $2 per month after 10,000 free neurons/day and included Vectorize dimensions; all replayed features cached",
	async run(ctx) {
		return practice(ctx, "g21", async ({ lib, world, runDir }) => {
			const measured = await mapPool(world, 4, (brand) => calibrate(brand, lib));
			const replayed = [lib.SCOUT, lib.LLAMA].map((model) => replay(measured, model, lib));
			const compare = replayed.map(({ daily, detail, ...summary }) => summary.complete ? summary : { model: summary.model, complete: false });
			const callLog = join(runDir, "ai-calls.jsonl");
			const observed = existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
			const booked = measured.flatMap((b) => b.ledger);
			const meterKey = (model, input, output, neurons) =>
				[model, input, output, typeof neurons === "number" ? neurons.toFixed(4) : neurons].join(":");
			const providerMeter = observed.map((r) =>
				r.kind === "toMarkdown" ? meterKey(r.model, 0, r.tokens, 0)
					: meterKey(r.model, r.usage?.prompt_tokens, r.usage?.completion_tokens, r.neurons),
			).sort();
			const ledgerMeter = booked.map((r) => meterKey(r.model, r.input, r.output, r.neurons)).sort();
			const hasMeter = observed.length > 0 && observed.every((r) => r.status === 200) && booked.every((r) => r.feature && r.neurons !== null)
				&& JSON.stringify(providerMeter) === JSON.stringify(ledgerMeter);
			const allMisses = measured.flatMap((b) => b.misses.map((m) => ({ brand: b.brand, ...m })));
			const caches = measured.flatMap((b) => b.repeats);
			const cacheHits = caches.filter((x) => x.cached).length;
			writeFileSync(join(runDir, "replay.json"), JSON.stringify({ measured, replayed, observedCalls: observed.length }, null, 2));
			return {
				status: !observed.length ? "not-measured" : hasMeter && !allMisses.length && cacheHits === caches.length && compare.every((r) => r.complete && r.totalUsd <= lib.MONTHLY_AI_LIMIT_USD) ? "pass" : "fail",
				value: { brands: measured.length, observedCalls: observed.length, ledgerCalls: booked.length, meterMatches: hasMeter, cacheHits, cacheChecks: caches.length, models: compare, errors: allMisses.map(({ brand, name }) => ({ brand, name })), groundedRefusals: measured.flatMap((b) => b.rejected.map((name) => ({ brand: b.brand, name }))) },
				detail: runDir,
			};
		});
	},
};
