import { COMPANY_NOTES, type CompanyNotes } from "../prompts.ts";
import type { MailEvidence } from "./drafts.ts";
import { briefClaim, type Evidence } from "./evidence.ts";
import { whispyrQuarterlyQuote } from "./whispyr-pricing.ts";

const pricingAsk = /\b(?:pric\w*|cost|quot\w*|rates?|bill\w*|plans?)\b|(?:السعر|الاسعار|الأسعار|التكلفة)/iu;
const demoFirst = /\b(?:lead|start|begin|open) with (?:a |the )?(?:quick |short )?(?:demo|walkthrough)\b|\b(?:demo|walkthrough) first\b/iu;

export function companyDraftLines(company: CompanyNotes, target: MailEvidence | undefined, arabic: boolean, evidence: Evidence[]) {
	if (!target) return [];
	const { body, subject } = target;
	const add = (text: string) => {
		const entry: Evidence = { id: `company-reply-${evidence.length}`, kind: "company", text };
		evidence.push(entry);
		return { kind: "claim", ...briefClaim(entry) };
	};
	const notes = company.rulesForFirstReplies ?? "";
	const action = (name: string) => ({ kind: "action", action: name });
	const topic = `${subject} ${body}`;
	if (pricingAsk.test(topic) && demoFirst.test(notes)) return [action("demo")];
	if (company.facts === COMPANY_NOTES.whispyr.facts && notes === COMPANY_NOTES.whispyr.rulesForFirstReplies) {
		const quote = whispyrQuarterlyQuote(company.facts, topic, arabic);
		if (quote) {
			const terms = arabic ? "أقصر مدة اشتراك هي 3 شهور. متاح كمان اشتراك نصف سنوي أو سنوي."
				: "Quarterly is our shortest billing term. Semi-annual and annual billing are also available.";
			return [...quote.split(/(?<=[.!?؟])\s+/u).map(add), ...terms.split(/(?<=[.!?؟])\s+/u).map(add), action("demo")];
		}
	}
	// The property reply makes an offer to check the stated criteria. It has no availability claim.
	if (!arabic && notes === COMPANY_NOTES.wiser.rulesForFirstReplies) {
		const beds = /\b([1-9]) bedrooms?\b/iu.exec(body)?.[1];
		const road = /\bnear ([\p{L}\p{N}][\p{L}\p{N} -]{0,50}?)(?= if possible|[,.;!?]|$)/iu.exec(body)?.[1];
		const deadline = /\b(?:before|by) (the end of (?:January|February|March|April|May|June|July|August|September|October|November|December))\b/iu.exec(body);
		if (beds && road && deadline && company.facts.includes("+20 10 3455 1333")) {
			return [
				add(`We can check for ${beds}-bedroom units near ${road} with a move-in ${deadline[0]}.`),
				add("You can also reach us on WhatsApp at +20 10 3455 1333."),
			];
		}
	}
	return [];
}
