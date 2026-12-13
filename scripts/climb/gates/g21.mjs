import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { practice } from "../../../workers/lib/ai/gate-practice.mjs";

const neuronMigration = new URL("../../../migrations/0018_add_ai_usage_neurons.sql", import.meta.url);

const ledger = (db, lib) => db.prepare(`SELECT feature, model, state, prompt_tokens AS input, completion_tokens AS output,
	actual_cost_micros AS charge, neurons FROM ai_usage_events WHERE provider_started_at IS NOT NULL ORDER BY created_at, id`).all()
	.map((row) => ({
		...row,
		// Deployed migration 0018 only knows the original models. New models are metered
		// by the runtime from the stored token counts and their published rates.
		neurons: row.neurons ?? (Object.hasOwn(lib.NEURON_RATES, row.model) ? lib.neuronCount(row.model, row.input, row.output) : null),
	}));

async function calibrate(brand, lib, models) {
	if (!brand.db.prepare("PRAGMA table_xinfo(ai_usage_events)").all().some(({ name }) => name === "neurons")) {
		brand.db.exec(readFileSync(neuronMigration, "utf8"));
	}
	const rows = () => ledger(brand.db, lib);
	const started = rows().length;
	const repeats = [];
	const misses = [];
	const rejected = [];
	const fallbacks = [];
	// Account for every provider call, including a hedge that lost the race.
	const deferred = [];
	const defer = (work) => deferred.push(work);
	const settle = () => Promise.allSettled(deferred.splice(0));
	const repeat = async (name, action, valid) => {
		try {
			const measured = async () => {
				try { return await action(); }
				catch (error) {
					if (!(error instanceof lib.UnsupportedDraft)) throw error;
					return { refused: true };
				} finally { await settle(); }
			};
			// A first call whose models all missed the deadline or failed their checks shows the owner-blank fallback, which is rightly not
			// cached; reopening it tries again. Reported apart, not as a cache miss.
			const lastWrite = () => brand.db.prepare("SELECT max(created_at) AS at FROM ai_response_cache").get().at ?? 0;
			const [paidStart, writtenBefore] = [rows().length, lastWrite()];
			const first = await measured();
			const paidFirst = rows().slice(paidStart);
			if (paidFirst.length && paidFirst.every((row) => row.state === "completed" && !/bge|markdown/.test(row.model)) && lastWrite() === writtenBefore) {
				fallbacks.push({ name, calls: paidFirst.map((row) => `${row.feature}:${row.model}`) });
				return first;
			}
			if (first?.refused) rejected.push(name);
			else if (!valid(first)) throw new Error("Unexpected feature output");
			const paidBefore = rows().length;
			const second = await measured();
			const payload = (value) => name === "search_interpreter" ? value?.filters : value;
			const same = JSON.stringify(payload(first)) === JSON.stringify(payload(second));
			const paidAgain = rows().slice(paidBefore).map((row) => `${row.feature}:${row.model}:${row.state}`);
			repeats.push({ name, cached: same && !paidAgain.length, ...(same ? {} : { changed: Object.keys({ ...first, ...second }).filter((key) => JSON.stringify(first?.[key]) !== JSON.stringify(second?.[key])) }), ...(paidAgain.length ? { paidAgain } : {}) });
			return first;
		} catch (error) {
			misses.push({ name, error: error.message });
			return null;
		}
	};
	const accounts = brand.manifest.accounts.filter((a) => a.active !== false && !a.detached);
	const datasets = accounts.map((account) => ({ account, cases: brand.cases(account.email), history: brand.history(account.email) }));
	const { account, cases: data, history } = datasets.find((d) => d.history.samples.length >= 10 && d.cases.length)
		?? datasets.find((d) => d.cases.length) ?? datasets[0];
	const { email: mailboxId, userId: actorUserId } = account;
	const brandBrief = datasets.flatMap((d) => d.cases.map((c) => ({ ...c, mailboxId: d.account.email })))
		.find((x) => lib.qualifiesForBrief(x.thread));
	const latest = data.find((x) => x.thread.at(-1)?.body.trim())?.thread.at(-1);
	const arabic = data.flatMap((x) => x.thread).find((m) => lib.arabicText(m.body)) ?? latest;
	const ambiguous = datasets.flatMap((d) => d.cases).map((c) => c.thread.at(-1))
		.find((m) => m?.body.trim() && m.classification?.needsModelLabel);
	const query = "find PDF attachments from last month";
	const args = { mailboxId, actorUserId };
	const company = await lib.readCompanyNotes(brand.env);
	if (ambiguous) await repeat("people_label", () => lib.refineMessageClassification(brand.env, mailboxId, ambiguous), (x) => x?.citation === ambiguous.id);
	const ledgerMail = ambiguous ?? datasets.flatMap((d) => d.cases).map((case_) => case_.thread.at(-1))
		.find((m) => m?.body.trim() && m.classification?.kind === "person");
	if (ledgerMail) {
		const evidence = { ...lib.emptyLedger(mailboxId), latest: { id: ledgerMail.id, at: ledgerMail.date }, eventSeq: 0, owed: "us" };
		await repeat("conversation_ledger", () => lib.reviewLedgerArrival(brand.env, mailboxId, evidence, ledgerMail.id,
			ledgerMail.body, "them", true), (value) => Array.isArray(value?.resolved));
	}
	if (brandBrief) await repeat("conversation_brief", () => lib.conversationBrief(brand.env, brandBrief.mailboxId, brandBrief.id, brandBrief.thread, defer), (x) => !!x?.about?.citations.length);
	if (arabic) await repeat("message_translation", () => lib.translateMessage(brand.env, mailboxId, arabic), (x) => !!x?.text);
	const call = (feature, ...text) => lib.createSemanticEmbeddingRunner(brand.env, { ...args, feature })(text);
	await repeat("semantic_query_embedding", () => call("semantic_query_embedding", query), (x) => x[0]?.length === lib.VECTOR_DIMENSIONS);
	if (latest) await repeat("semantic_message_index", () => call("semantic_message_index", latest.body.slice(0, 3000)), (x) => x[0]?.length === lib.VECTOR_DIMENSIONS);
	const pdf = brand.smallPdf();
	const markdown = pdf && await repeat("semantic_document_markdown", () => lib.createWorkersAiSemanticRichDocumentConverter(brand.env, mailboxId).convert(pdf), (x) => !!x?.trim());
	if (markdown) await repeat("semantic_attachment_index", () => call("semantic_attachment_index", markdown.slice(0, 3000)), (x) => x[0]?.length === lib.VECTOR_DIMENSIONS);
	const searchDeps = lib.createAiSearchInterpreterRuntime(brand.env, {
		stub: { async getAiSearchInterpreterCatalog() { return { folders: [{ id: "inbox", name: "Inbox" }] }; } }, ...args,
	});
	await repeat("search_interpreter", () => lib.runAiSearchInterpreter(searchDeps, { ...args, request: { intent: query, timezone: "Africa/Cairo" } }), (x) => x?.state === "generated" || x?.state === "cached");
	const signature = brand.signature(brand.manifest.mailboxes.all.find((b) => b.address === mailboxId));
	const sample = data.find(({ thread }) => lib.isReplyableDraftMail(thread.at(-1)));
	const sentSample = brand.cases(mailboxId, { complete: true }).find(({ thread }) => lib.sentByMailbox(thread.at(-1), mailboxId));
	const draftParams = { ...args, company, examples: history.samples.slice(0, 40),
		signature, shared: false, defer };
	const draftCosts = [];
	// The frame answers from any model's validated result, so a candidate is measured on a fresh write (as "write
	// again" asks) and its repeat reads that write back from the cache.
	const draft = (label, input) => {
		let fresh = true;
		return repeat(label, async () => {
		const before = rows().length;
		const request = fresh && input.request.kind !== "refine" ? { ...input.request, regeneration: { id: crypto.randomUUID() } } : input.request;
		fresh = false;
		try { return await lib.makeDraft(brand.env, { ...draftParams, ...input, request }); }
		finally {
			await settle();
			const calls = rows().slice(before).filter((row) => row.state === "completed" && ["writing_draft", "draft_claim_check"].includes(row.feature));
			if (calls.length) draftCosts.push({ model: input.model, neurons: calls.reduce((sum, row) => sum + row.neurons, 0) });
		}
	}, (x) => Boolean(x?.text) && (!draftParams.signature || !x.text.includes(draftParams.signature)));
	};
	const newRequest = { kind: "new", prompt: "Write a quick introduction and ask if they'd like to discuss their needs." };
	for (const model of models) {
		await draft(`writing_draft:${model}`, { model, thread: sample?.thread ?? [],
			request: sample ? { kind: "reply", conversationId: sample.id, automatic: true } : newRequest });
		if (sentSample) await draft(`followup:${model}`, { model, thread: sentSample.thread, request: { kind: "follow-up", conversationId: sentSample.id } });
		if (sample) await draft(`new:${model}`, { model, thread: [], request: newRequest });
	}
	await repeat("draft_refinement", () => lib.makeDraft(brand.env, { ...draftParams, thread: [],
		request: { kind: "refine", action: "shorter", text: "Thanks for getting in touch. Would you have time for a short conversation to talk through what you need?" },
	}), (x) => !!x?.text);
	return { brand: brand.brand, ledger: rows().slice(started), draftCosts, repeats, misses, rejected, fallbacks, activity: brand.activity(),
		activeMailboxCount: brand.activeMailboxCount, people: accounts.length, counts: brand.month(), storedVectors: Object.values(brand.manifest.counts).reduce((a, b) => a + b, 0) + brand.attachmentCount(),
		attachments: brand.attachmentCount(), usage: await lib.readAiUsage(brand.env) };
}

const assumptions = {
	window: "Busiest rolling 30-day window per brand by human sends plus People arrivals. Active human-owned mailboxes and shared mailboxes with an active member; real mail only. Windows are aligned for a conservative shared daily credit.",
	headroom: 3,
	drafts: "One background draft per inbound survivor of the header and People rules (including every ambiguous arrival), one Waiting draft and one on-demand draft per human sent message, plus one refinement per sent message, before headroom.",
	labels: "Paid only for messages the runtime rules cannot classify. Ledger projection budgets one evidence review per People arrival.",
	briefs: "One first open for every qualifying incoming People message, even if nobody opens it.",
	translations: "One translation per predominantly Arabic People message.",
	search: "One natural-language search per human send or five People arrivals, whichever is greater. One interpretation per mailbox searched. Assumes every search also embeds the query.",
	index: "All live inbound plus human sent messages and indexed attachments. Existing stored vectors counted without headroom; writes and queries with headroom.",
	cache: "Reopen with unchanged content is free. Projection uses the highest measured neuron count per feature and model within a brand, or the highest other-brand sample if none exists. Draft costs include any retries and claim checks for that draft.",
	pricing: "Published Cloudflare neuron rates. Cached provider input is charged at the full published input rate in the projection.",
};

function replay(brands, model, lib) {
	const daily = Array(30).fill(0);
	const detail = [];
	let searches = 0;
	for (const brand of brands) {
		const cost = (feature, onlyModel) => {
			if (feature === "writing_draft") {
				const local = brand.draftCosts.filter((r) => r.model === onlyModel);
				const samples = local.length ? local : brands.flatMap((b) => b.draftCosts.filter((r) => r.model === onlyModel));
				return samples.length ? Math.max(...samples.map((r) => r.neurons)) : null;
			}
			const matches = (rows) => rows.filter((r) => r.state === "completed" && r.feature === feature && (!onlyModel || r.model === onlyModel));
			const local = matches(brand.ledger);
			const match = local.length ? local : matches(brands.flatMap((b) => b.ledger));
			return match.length ? Math.max(...match.map((r) => r.neurons)) : null;
		};
		const boxes = Math.max(1, brand.people + (brand.brand === "wiser" ? 2 : 0));
		const calls = brand.activity.days.map(({ sent, inbound, people, ambiguous, briefs, translations, files, draftArrivals }) => {
			const searchCount = Math.max(sent, people / 5);
			searches += searchCount * boxes * assumptions.headroom;
			return {
				people_label: ambiguous, conversation_ledger: people, semantic_message_index: inbound + sent,
				semantic_attachment_index: files, semantic_document_markdown: files,
				writing_draft: draftArrivals + 2 * sent, draft_refinement: sent, conversation_brief: briefs, message_translation: translations,
				search_interpreter: searchCount * boxes, semantic_query_embedding: searchCount,
			};
		});
		const expected = Object.fromEntries(Object.keys(calls[0]).map((feature) => [feature,
			calls.reduce((sum, day) => sum + day[feature] * assumptions.headroom, 0)]));
		const units = Object.fromEntries(Object.entries(expected).map(([feature, count]) => [feature, count ? cost(feature, feature === "writing_draft" ? model : undefined) : 0]));
		daily.forEach((_, day) => {
			daily[day] += Object.entries(calls[day]).reduce((sum, [feature, count]) =>
				sum + (units[feature] ?? 0) * count * assumptions.headroom, 0);
		});
		detail.push({ brand: brand.brand, endingSnapshotDay: brand.activity.endingSnapshotDay, expected, measuredNeuronsPerCall: units });
	}
	const stored = brands.reduce((n, b) => n + b.storedVectors, 0);
	const vectorize = lib.projectVectorize(Math.ceil(searches), stored);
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
		return practice(ctx, "g21", async ({ lib, profiles, withBrand, runDir }) => {
			const models = [...new Set([lib.SCOUT, lib.DRAFT_MODEL, ...lib.DRAFT_CANDIDATES])];
			const measured = [];
			for (const profile of profiles) measured.push(await withBrand(profile, (brand) => calibrate(brand, lib, models)));
			const replayed = models.map((model) => replay(measured, model, lib));
			const compare = replayed.map(({ daily, detail, ...summary }) => summary.complete ? summary : { model: summary.model, complete: false });
			const callLog = join(runDir, "ai-calls.jsonl");
			const observed = existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
			const booked = measured.flatMap((b) => b.ledger);
			const meterKey = (model, input, output, neurons) =>
				[model, input, output, typeof neurons === "number" ? neurons.toFixed(4) : neurons].join(":");
			const providerMeter = observed.map((r) =>
				r.kind === "toMarkdown" ? meterKey(r.model, 0, r.tokens, 0)
				: meterKey(r.model, r.usage?.prompt_tokens, r.usage?.completion_tokens, r.neurons ??
					(r.usage && Object.hasOwn(lib.NEURON_RATES, r.model) ? lib.neuronCount(r.model, r.usage.prompt_tokens, r.usage.completion_tokens) : null)),
			).sort();
			const ledgerMeter = booked.map((r) => meterKey(r.model, r.input, r.output, r.neurons)).sort();
			const hasMeter = observed.length > 0 && observed.every((r) => r.status === 200)
				&& booked.every((r) => r.feature && r.neurons !== null && r.charge === lib.neuronMicros(r.neurons))
				&& JSON.stringify(providerMeter) === JSON.stringify(ledgerMeter);
			const allMisses = measured.flatMap((b) => b.misses.map((m) => ({ brand: b.brand, ...m })));
			const caches = measured.flatMap((b) => b.repeats);
			const cacheHits = caches.filter((x) => x.cached).length;
			writeFileSync(join(runDir, "replay.json"), JSON.stringify({ assumptions, measured, replayed, observedCalls: observed.length }, null, 2));
			return {
				status: !observed.length ? "not-measured" : hasMeter && !allMisses.length && cacheHits === caches.length && compare.every((r) => r.complete && r.totalUsd <= lib.MONTHLY_AI_LIMIT_USD) ? "pass" : "fail",
				value: { assumptions, brands: measured.length, observedCalls: observed.length, ledgerCalls: booked.length, meterMatches: hasMeter, cacheHits, cacheChecks: caches.length, models: compare, errors: allMisses.map(({ brand, name }) => ({ brand, name })), groundedRefusals: measured.flatMap((b) => b.rejected.map((name) => ({ brand: b.brand, name }))), uncachedFallbacks: measured.flatMap((b) => b.fallbacks.map((x) => ({ brand: b.brand, ...x }))) },
				detail: runDir,
			};
		});
	},
};
