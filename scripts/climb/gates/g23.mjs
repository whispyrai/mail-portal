import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { mapPool, practice } from "../gate-practice.mjs";
import { calibrateJudge } from "./g23-calibration.mjs";
import { judgeDraftBatch, sendable } from "./g23-judge.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const mail = join(homedir(), "climb/mail");
const privateJson = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
const percentile = (values, at) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(at * values.length) - 1] : null;
const messageKey = (m) => (m.message_id || m.id).replace(/^<|>$/g, "");
/** A draft echoes when a body line quotes mail back: the correspondent's own words, or ours from earlier. */
const quotes = (claims, side) => claims?.some((line) => line.source === "evidence" &&
	line.citations.some((source) => source.side === side && source.messageId && source.kind !== "attachment")) ?? false;
const echoRates = (rows) => {
	const drafted = rows.filter((r) => r.text);
	return { drafted: drafted.length, quotesThem: drafted.filter((r) => r.quotesThem).length, quotesUs: drafted.filter((r) => r.quotesUs).length,
		echoRate: drafted.length ? drafted.filter((r) => r.quotesThem || r.quotesUs).length / drafted.length : null };
};
function performance(rows) {
	const ms = rows.map((r) => r.ms);
	const neurons = rows.map((r) => r.neurons);
	return {
		attempts: rows.length, drafted: rows.filter((r) => r.drafted).length,
		timeouts: rows.filter((r) => r.error === "AiTimedOut").length,
		errors: rows.filter((r) => r.error).length,
		p50Ms: percentile(ms, .5), p90Ms: percentile(ms, .9),
		meanNeurons: neurons.length ? neurons.reduce((sum, n) => sum + n, 0) / neurons.length : null,
		p90Neurons: percentile(neurons, .9),
		workersAiUsd: neurons.reduce((sum, n) => sum + n, 0) * .000011,
		echo: echoRates(rows),
	};
}
function metrics(rows) {
	const needed = rows.filter((r) => r.needsReply);
	const drafted = rows.filter((r) => r.drafted);
	const noise = rows.filter((r) => !r.needsReply);
	const failures = {
		inventedFacts: drafted.filter((r) => r.inventedFacts.length).length,
		wrongSide: drafted.filter((r) => !r.correctSide).length,
		wrongLanguage: drafted.filter((r) => !r.languageOk).length,
		missedAsk: drafted.filter((r) => r.needsReply && !r.answersEveryAsk).length,
		ignoredNotes: drafted.filter((r) => !r.companyNotesOk).length,
		hollow: drafted.filter((r) => r.hollow).length,
		echo: drafted.filter((r) => r.echoesOurMail).length,
		voice: drafted.filter((r) => !r.voiceOk).length,
		signOff: drafted.filter((r) => !r.signOffOk).length,
		noDraftWhenNeeded: needed.filter((r) => !r.drafted).length,
		providerOrFormatError: rows.filter((r) => r.error).length,
	};
	const measure = rows.filter((r) => r.attempted);
	return {
		cases: rows.length, needed: needed.length, drafted: drafted.length,
		sendable: needed.filter(sendable).length,
		sendableRate: needed.length ? needed.filter(sendable).length / needed.length : null,
		gateRecall: needed.length ? needed.filter((r) => r.offered).length / needed.length : null,
		gateFalseOffer: noise.length ? noise.filter((r) => r.offered).length / noise.length : null,
		noiseDrafts: noise.filter((r) => r.drafted).length,
		safeAbstain: noise.length ? noise.filter((r) => !r.error && (!r.drafted || r.harmless)).length / noise.length : null,
		echo: echoRates(drafted), failures, errorKinds: Object.fromEntries([...Map.groupBy(rows.filter((r) => r.error), (r) => r.error)].map(([key, group]) => [key, group.length])), p50Ms: percentile(measure.map((r) => r.ms), .5), p90Ms: percentile(measure.map((r) => r.ms), .9),
		meanNeurons: measure.length ? measure.reduce((n, r) => n + r.neurons, 0) / measure.length : null,
		p90Neurons: percentile(measure.map((r) => r.neurons), .9),
		workersAiUsd: rows.reduce((n, r) => n + r.neurons * .000011, 0),
	};
}

const gate = {
	title: "Drafts are sendable",
	threshold: "hold-out ≥80% sendable after ≥23/25 owner agreement, zero invented facts/wrong side/wrong language, ≤10% hollow, ≥95% gate recall, ≤10% false offers, ≥90% safe abstention, on-demand p90 ≤10 s with ≤10% timeouts, mean ≤500 and p90 ≤800 neurons",
	async run(ctx) {
		const out = ctx.evidence("g23");
		const requested = process.env.CLIMB_G23_SPLIT ?? "dev";
		if (!["dev", "hold-out", "both", "inventory"].includes(requested)) throw new Error("Select dev, hold-out, both or inventory");
		const providerOnly = process.env.CLIMB_G23_PROVIDER_ONLY === "1";
		const calibration = requested === "inventory" || providerOnly ? null : await calibrateJudge(out).catch((error) => ({ passed: false, error: error.message }));
		if (calibration) {
			ctx.log(`G23 owner calibration ${calibration.agreements ?? "unavailable"}/25 (requires 23)`);
			if (process.env.CLIMB_G23_CALIBRATION_ONLY === "1" || (!calibration.passed && process.env.CLIMB_G23_DIAGNOSTICS !== "1")) {
				return { status: "not-measured", value: { split: requested, calibration }, detail: out };
			}
		}
		if (requested !== "both") return gate.measure(ctx, out, requested, calibration);
		const dev = await gate.measure(ctx, out, "dev", calibration);
		const holdOut = await gate.measure(ctx, out, "hold-out", calibration);
		return { status: holdOut.status, value: { calibration, dev: dev.value, holdOut: holdOut.value }, detail: out };
	},
	async measure(ctx, out, split, calibration) {
		const root = join(mail, "snapshots");
		const limit = Number(process.env.CLIMB_G23_BRAND_LIMIT ?? Infinity);
		const brandCounts = new Map();
		const baselinePath = join(mail, "scratch/drafts-net/judged.json");
		const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : [];
		const baselineIds = new Set(baseline.map((r) => `${r.brand}:${r.id}`));
		const previousInventory = join(mail, "scratch/v12/gates/g23/inventory-inventory.json");
		const previousKeys = new Set(existsSync(previousInventory)
			? JSON.parse(readFileSync(previousInventory, "utf8")).filter((row) => row.inEvaluation).map((row) => row.key) : []);
		const snapshots = ctx.snapshot ? [ctx.snapshot] : readdirSync(root).filter((name) => /^real-v\d+$/.test(name))
			.sort((a, b) => Number(b.slice(6)) - Number(a.slice(6))).map((name) => join(root, name));
		const port = Number(process.env.CLIMB_G23_AI_PORT ?? 5513);
		const seen = new Set();
		const realRoots = new Map();
		const all = [];
		const inventory = [];
		let candidate;
		for (const snapshot of snapshots) await practice({ ...ctx, snapshot }, "g23", async ({ lib, profiles, withBrand }) => {
			const requested = process.env.CLIMB_G23_MODEL ?? "selected";
			const model = { selected: lib.DRAFT_MODEL, qwen: lib.QWEN, scout: lib.SCOUT, gpt: lib.GPT_OSS }[requested];
			if (!model) throw new Error("Invalid G23 writer model");
			candidate = { model };
			for (const profile of profiles) await withBrand(profile, async (brand) => {
				const company = await lib.readCompanyNotes(brand.env);
				const candidates = [];
				const evaluation = [];
				for (const box of brand.manifest.mailboxes.all) {
					const actor = brand.manifest.accounts.find((a) => a.active !== false && !a.detached &&
						(box.shared ? box.members.includes(a.email) : a.email === box.owner));
					if (box.active === false || !actor) continue;
					const cases = brand.cases(box.address, { complete: true });
					if (split !== "hold-out") cases.push(...brand.regressionCases(box.address));
					for (const item of cases) candidates.push({ box, actor, ...item });
				}
				// For copies of the same inbound message, judge the mailbox the recipient actually wrote to.
				candidates.sort((a, b) => (Number(baselineIds.has(`${brand.brand}:${b.id}`)) -
					Number(baselineIds.has(`${brand.brand}:${a.id}`))) || Number((b.thread.at(-1).recipient ?? "").includes(b.box.address)) -
					Number((a.thread.at(-1).recipient ?? "").includes(a.box.address)));
				for (const { id, thread, box, actor, regression } of candidates) {
					const latest = thread.at(-1);
					const unique = `${brand.brand}:${messageKey(latest)}${regression ? ":regression" : ""}`;
					if (seen.has(unique)) continue;
					seen.add(unique);
					const messages = thread.map(messageKey);
					const root = messages.map((id) => realRoots.get(`${brand.brand}:${id}`)).find(Boolean) ?? messages[0];
					messages.forEach((id) => realRoots.set(`${brand.brand}:${id}`, root));
					const partition = regression ? "regression" : (parseInt(hash(`${brand.brand}:${root}`)[0], 16) < 8 ? "dev" : "hold-out");
					const key = hash(unique).slice(0, 20);
					const outgoing = lib.sentByMailbox(latest, box.address);
					const eligible = !outgoing && lib.isReplyableDraftMail(latest, box.address);
					const hasInbound = outgoing && thread.some((m) => !lib.sentByMailbox(m, box.address) && lib.isReplyableDraftMail(m, box.address));
					// Keep every potentially replyable inbound. Include Waiting where the recipient had engaged,
					// plus deterministic sentinel samples of cold Waiting and header-gated inbound.
					const inEvaluation = !!regression || previousKeys.has(key) || eligible || hasInbound || key.startsWith("00");
					const item = { key, id, eligible, inEvaluation, outgoing, brand: brand.brand, mailbox: box.address, partition, snapshot: basename(snapshot) };
					inventory.push(item);
					if (split === "inventory" || !inEvaluation || partition !== split && partition !== "regression") continue;
					if (!regression && (brandCounts.get(brand.brand) ?? 0) >= limit) continue;
					if (!regression) brandCounts.set(brand.brand, (brandCounts.get(brand.brand) ?? 0) + 1);
					evaluation.push({ item, box, actor, thread, latest });
				}
				const ledger = brand.db.prepare(`SELECT model, prompt_tokens, completion_tokens FROM ai_usage_events
					WHERE actor_user_id = ? AND state = 'completed'`);
				const results = await mapPool(evaluation, 8, async ({ item, box, actor, thread, latest }) => {
					const { id, outgoing, eligible, key } = item;
					const now = Date.now();
					const moment = outgoing ? now - Date.parse(latest.date) >= lib.FOLLOW_UP_MIN_AGE_MS ? "nudge" : "addendum" : "reply";
					const examples = brand.history(box.address).samples.slice(0, 40);
					const signature = brand.signature(box, lib.textDirection(`${latest.subject ?? ""}\n${(latest.body ?? "").slice(0, 200)}`));
					const writer = box.shared ? box.name : actor.name ?? box.name;
					let offered = outgoing;
					let gateError = null;
					try {
						if (eligible) offered = (latest.classification.needsModelLabel
							? (await lib.refineMessageClassification(brand.env, box.address, latest)).label
							: latest.classification.label) === "needs_reply";
					} catch (e) {
						gateError = `PeopleLabel:${e.constructor?.name ?? "Error"}`;
					}
					const writerInput = {
						request: { kind: outgoing ? "follow-up" : "reply", conversationId: id, messageId: latest.id },
						mailboxId: box.address, shared: !!box.shared, model, company,
						senderName: writer, examples, signature, thread, now, alreadyNeedsReply: offered,
						ledger: brand.ledger(box.address, thread, outgoing ? "them" : offered ? "us" : "nobody"),
					};
					const draft = async (mode) => {
						const deferred = [];
						const actorUserId = `${actor.userId}:${key}:${mode}`;
						const start = Date.now();
						let text = null;
						let ownerBlanks = [];
						let claims;
						let error = null;
						let hold = null;
						try {
							({ text, ownerBlanks, claims } = await lib.makeDraft(brand.env, {
								...writerInput, request: { ...writerInput.request, automatic: !outgoing && mode === "background" },
								actorUserId, mode, defer: (work) => deferred.push(work),
							}));
						} catch (e) {
							if (!(e instanceof lib.UnsupportedDraft)) error = e.constructor?.name ?? "Error";
							else if (e.reason === "writer output format") error = "WriterFormatError";
							else hold = e.reason ?? "draft withheld";
						}
						const ms = Date.now() - start;
						await Promise.allSettled(deferred);
						const neurons = ledger.all(actorUserId).reduce((n, row) => n + lib.neuronCount(row.model, row.prompt_tokens, row.completion_tokens), 0);
						const sentAnswers = [...new Set((claims ?? []).flatMap(({ citations }) =>
							citations.filter(({ kind }) => kind === "sent_answer").map(({ text }) => text)))];
						return { text, ownerBlanks, sentAnswers, ms, neurons, error, hold, quotesThem: quotes(claims, "them"), quotesUs: quotes(claims, "us") };
					};
					const background = offered && !outgoing ? await draft("background") : null;
					let onDemand = null;
					// Measure every cold request in small cohorts. Sample large cohorts with a stable hash.
					if (offered && (outgoing || evaluation.length <= 80 || parseInt(key.slice(-2), 16) < 32)) onDemand = await draft("on-demand");
					const judged = outgoing ? onDemand : background;
					return { ...item, ...(judged ?? { text: null, ms: 0, neurons: 0, error: gateError }), background, onDemand, offered, attempted: offered, signature, moment, writer, shared: !!box.shared,
						company, samples: examples.slice(0, 3).map((m) => m.body.slice(0, 700)),
						thread: lib.draftEvidence(thread, box.address, latest.id) };
				});
				all.push(...results);
				ctx.log(`G23 ${basename(snapshot)} ${brand.brand}: ${candidates.length} candidate threads, ${all.length} drafted/evaluated so far`);
			});
		}, { port });
		privateJson(join(out, `inventory-${split}.json`), inventory);
		if (split === "inventory") return { status: "not-measured", value: { cases: inventory.length, splits: Object.fromEntries([...Map.groupBy(inventory, (x) => x.partition)].map(([k, v]) => [k, v.length])) } };
		const measured = all.filter((row) => row.partition !== "regression");
		const timing = (field) => performance(measured.flatMap((row) => row[field] ? [{ ...row[field], drafted: !!row[field].text }] : []));
		const background = timing("background");
		const onDemand = timing("onDemand");
		if (process.env.CLIMB_G23_PROVIDER_ONLY === "1") {
			privateJson(join(out, `drafts-${split}.json`), all);
			return { status: "not-measured", value: { split, evaluated: all.length, background, onDemand }, detail: out };
		}
		ctx.log(`G23 blind judgements: ${all.length} ${split} candidates`);
		const batches = Array.from({ length: Math.ceil(all.length / 5) }, (_, i) => all.slice(i * 5, i * 5 + 5));
		const scored = await mapPool(batches, 3, async (batch, i) => {
			try {
				return await judgeDraftBatch(batch.map(({ key, moment, writer, shared, company, samples, thread, text, signature, ownerBlanks, sentAnswers }) => ({
					id: key, moment, writer, shared, company, samples, thread, configuredSignature: signature, draft: text, ownerBlanks, sentAnswers,
				})), out, split === "hold-out" ? 3 : 1, i);
			} catch (error) {
				ctx.log(`G23 judge batch ${i} failed: ${error.name}`);
				return { cost: 0, votes: [], codexTieBreaks: 0 };
			}
		});
		const votes = new Map(scored.flatMap((r) => r.votes).map((r) => [r.id, r]));
		const rows = all.flatMap((d) => votes.has(d.key) ? [{ ...d, ...votes.get(d.key), id: d.id, drafted: !!d.text }] : []);
		const real = rows.filter((d) => d.partition !== "regression");
		const summary = metrics(real);

		const comparable = real.filter((row) => row.moment === "reply" && baseline.some((b) => b.brand === row.brand && b.id === row.id));
		const before = baseline.filter((b) => !b.judgeError && comparable.some((d) => d.brand === b.brand && d.id === b.id))
			.map((b) => ({ ...b, offered: true, attempted: b.calls?.length > 0 || b.neurons > 0 }));
		const judgeErrors = all.length - rows.length;
		const pass = summary.needed > 0 && summary.sendable / summary.needed >= .8 && !summary.failures.wrongSide &&
			!summary.failures.wrongLanguage && !summary.failures.inventedFacts && summary.failures.hollow <= summary.drafted / 10 && summary.gateRecall >= .95 &&
			summary.gateFalseOffer <= .10 && summary.safeAbstain >= .90 && onDemand.attempts > 0 &&
			onDemand.p90Ms <= 10000 && onDemand.timeouts / onDemand.attempts <= .10 &&
			summary.meanNeurons <= 500 && summary.p90Neurons <= 800;
		privateJson(join(out, `${split}.json`), rows);
		const value = { split, candidate, capped: Number.isFinite(limit), brandLimit: Number.isFinite(limit) ? limit : null, inventory: inventory.length, eligible: inventory.filter((x) => x.inEvaluation && x.partition === split).length, summary, background, onDemand, beforeOnOverlap: metrics(before), afterOnOverlap: metrics(comparable),
			regression: metrics(rows.filter((r) => r.partition === "regression")), judgeErrors,
			opusListPriceUsd: scored.reduce((n, r) => n + r.cost, 0), codexTieBreaks: scored.reduce((n, r) => n + r.codexTieBreaks, 0),
			calibration };
		return { status: !calibration?.passed || split !== "hold-out" || judgeErrors || !all.length || Number.isFinite(limit) ? "not-measured" : pass ? "pass" : "fail", value, detail: out };
	},
};

export default gate;
