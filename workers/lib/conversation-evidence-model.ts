import { z } from "zod";
import type { LedgerCitation, LedgerSide, LedgerView } from "../../shared/conversation-ledger.ts";
import { aiContextAsUntrustedData } from "./ai-input-bounds.ts";
import { modelJson, runTextModel } from "./ai/usage.ts";
import type { Env } from "../types.ts";

const response = z.object({
	ask: z.string().max(300).nullable(),
	commitment: z.string().max(300).nullable(),
	resolved: z.array(z.object({ item: z.number().int().min(0), status: z.enum(["fulfilled", "withdrawn"]), evidence: z.string().max(300) })).max(8),
});

export function reviewLedgerArrival(env: Env, mailboxId: string, ledger: LedgerView, id: string, body: string, by: LedgerSide, implicitAsk: boolean) {
	const related = [
		...ledger.asks.filter((item) => item.by !== by).map((item) => ({ ...item, kind: "ask" as const })),
		...ledger.commitments.filter((item) => item.by === by).map((item) => ({ ...item, kind: "commitment" as const })),
	].filter((item) => item.status === "open" && item.source.messageId !== id).slice(-8);
	const hasOwnEvidence = [...ledger.asks, ...ledger.commitments].some(({ source }) => source.messageId === id);
	if (!body || ledger.latest?.id !== id || (!related.length && (!implicitAsk || hasOwnEvidence))) return Promise.resolve(null);
	const mail = body.slice(0, 3_000);
	const input = { by, mail, implicitAsk: implicitAsk && !hasOwnEvidence, related: related.map(({ source }, item) => ({ item, text: source.text.slice(0, 260) })) };
	return runTextModel(env, { feature: "conversation_ledger", mailboxId, background: true }, {

		maxTokens: 330,
		messages: [
			{ role: "system", content: "Return JSON with ask, commitment, and resolved. For ask and commitment, use null or copy one exact span from mail when implicitAsk is true and the mail contains a concrete request or promise. For each related item that the mail specifically answers, delivers or withdraws, return {item, status, evidence}, with status fulfilled or withdrawn and evidence an exact span from mail. An acknowledgement, an offer to do something later, and a request for clarification leave the underlying item open. Return an empty resolved array when each item stays open." },
			aiContextAsUntrustedData(JSON.stringify(input), { label: "LEDGER_ARRIVAL", maxChars: 6300 }),
		],
		decode(raw) {
			const suggested = response.parse(modelJson(raw));
			const cite = (text: string | null): LedgerCitation | null => {
				const start = text ? mail.indexOf(text) : -1;
				return text && text.length >= 8 && start >= 0 ? { messageId: id, text, start, end: start + text.length } : null;
			};
			const ask = input.implicitAsk ? cite(suggested.ask) : null;
			const commitment = input.implicitAsk ? cite(suggested.commitment) : null;
			const resolved = suggested.resolved.flatMap(({ item, evidence, status }) => {
				const original = related[item];
				const citation = cite(evidence);
				// Mail answers what was asked of its writer or keeps its writer's own word; only the side that asked or promised withdraws it.
				return original && citation && (status === "fulfilled" || original.by === by)
					? [{ kind: original.kind, source: original.source, status, evidence: citation }] : [];
			});
			return { ask, commitment, resolved };
		},
	});
}
