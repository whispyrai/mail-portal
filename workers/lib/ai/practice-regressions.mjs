import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { practice } from "./gate-practice.mjs";

const scratch = join(homedir(), "climb/mail/scratch/a1");
const report = await practice({
	snapshot: join(homedir(), "climb/mail/snapshots/v0"),
	evidence(name) {
		const dir = join(scratch, "gates", name);
		mkdirSync(dir, { recursive: true });
		return dir;
	},
}, "legacy-ai", async ({ lib, world: [brand], runDir }) => {
	const account = brand.manifest.accounts[0];
	const scope = { actorUserId: account.userId, mailboxId: account.email };
	const cases = brand.cases(scope.mailboxId);
	const first = cases.find(({ thread }) => thread.length > 1) ?? cases[0];
	const claim = new Map();
	const stub = {
		async getConversationIntelligenceEvidence() {
			return {
				state: "ready",
				messages: first.thread.map((message, i) => ({
					...message, date: new Date(Date.UTC(2026, 11, 6, i)).toISOString(), attachments: [],
				})),
			};
		},
		async claimRelationshipBriefGeneration(key, _owner, token) {
			if (claim.has(key)) return claim.get(key) === token;
			claim.set(key, token);
			return true;
		},
		async releaseRelationshipBriefGeneration(key, _owner, token) {
			if (claim.get(key) === token) claim.delete(key);
		},
		async getRelationshipBriefEvidence() {
			return {
				state: "ready",
				person: { id: "practice-contact", address: "contact@example.com", displayName: "Practice contact" },
				messages: first.thread.map(({ id, folderId, subject, body }, i) => ({
					id, conversationId: first.id, folderId, subject, text: body,
					direction: folderId === "sent" ? "sent" : "received", role: folderId === "sent" ? "to" : "from",
					sentAt: new Date(Date.UTC(2026, 11, 6, i)).toISOString(),
				})),
			};
		},
	};
	const intelligence = lib.createConversationIntelligenceRuntime(brand.env, stub);
	const opens = await Promise.all([
		lib.runConversationIntelligence(intelligence, { ...scope, emailId: first.id }),
		lib.runConversationIntelligence(intelligence, { ...scope, emailId: first.id }),
	]);
	assert.deepEqual(opens.map(({ state }) => state).sort(), ["cached", "generated"]);

	const candidates = cases.slice(0, 25).map(({ id, thread }) => ({
		candidateId: id, emailId: id, conversationId: null, subject: thread.at(-1).subject ?? "",
		counterparty: thread.at(-1).sender ?? "", latestAt: "2026-12-06T09:00:00Z",
		read: false, threadUnreadCount: 1, starred: false, hasDraft: false,
		messages: thread.slice(-4).map(({ id, sender, subject, body }) => ({
			id, sender: sender ?? "", subject: subject ?? "", date: "2026-12-06T09:00:00Z", text: body,
		})),
	}));
	const page = { page: 1, visibleEmailIds: candidates.map(({ emailId }) => emailId) };
	const triage = lib.createInboxTriageSuggestionRuntime(brand.env, {
		...scope, stub: { async getInboxTriageCandidates() { return { state: "ready", snapshot: { version: 1, labelId: null, ...page, candidates } }; } },
	});
	const generated = await lib.runInboxTriageSuggestions(triage, { ...scope, request: page });
	assert.equal(generated.state, "generated");
	assert.equal((await lib.runInboxTriageSuggestions(triage, { ...scope, request: page })).state, "cached");
	const source = { ...scope, emailId: first.id };
	const person = { ...scope, personId: "practice-contact", refresh: false };
	const runtimes = [
		{ feature: "conversation_answer", run: () => lib.runConversationAnswer(
			lib.createConversationAnswerRuntime(brand.env, { ...scope, stub }),
			{ ...source, question: "What changed about the call?" },
		) },
		{ feature: "relationship_brief", run: () => lib.runRelationshipBrief(
			lib.createRelationshipBriefRuntime(brand.env, { ...person, stub }), person,
		) },
		{ feature: "reply_refinement", run: () => lib.runReplyRefinement(
			lib.createReplyRefinementRuntime(brand.env, { ...scope, stub }),
			{ ...scope, sourceEmailId: first.id, request: {
				mode: "reply", prompt: "Make the reply more concise.", currentBody: "Thanks very much for the update.", preserveSignature: true,
			} },
		) },
	];
	const checked = await Promise.all(runtimes.map(async ({ feature, run }) => {
		try {
			const result = await run();
			return { feature, state: result.state };
		} catch (error) {
			return { feature, error: error instanceof Error ? error.message : String(error) };
		}
	}));
	const log = readFileSync(join(runDir, "ai-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.ok(log[1].usage.prompt_tokens < 4_000);
	return {
		runDir, checked, intelligence: { states: opens.map(({ state }) => state), providerCalls: 1 },
		triage: { candidates: candidates.length, suggestions: generated.result.suggestions.length, providerCalls: 1 },
		calls: log.map(({ model, usage, responseType, status, neurons }) => ({ model, usage, responseType, status, neurons })),
	};
}, { brands: ["whispyr"], port: 5363 });
writeFileSync(join(scratch, "legacy-ai-review-fixes.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exitCode = Number(report.calls.length !== 5 || report.checked.some(({ state }) => state !== "generated"));
