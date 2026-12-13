import { z } from "zod";
import { draftLanguageMatches, type DraftLanguage } from "./draft-language.ts";
import { citedLine, validateClaim, type Evidence } from "./evidence.ts";

const actions = {
	thanks: ["Thanks for your email.", "شكراً على رسالتك."],
	support_thanks: ["Thanks for your help.", "شكراً على التوضيح."],
	follow_up: ["Just following up on my last email.", "بتابع معاك بخصوص رسالتي الأخيرة."],
	budget: ["Would it be easier to share a rough budget range?", "يناسبك تبعتلي نطاق تقريبي للميزانية؟"],
	demo: ["Would either of these times work for a quick walkthrough? {{two times that suit you}}", "يناسبك ميعاد من دول لعرض سريع؟ {{ميعادين يناسبوك}}"],
	seats: ["How many people would need access?", "كام شخص هيحتاج يستخدم النظام؟"],
	brief: ["Could you share the brief and a rough budget?", "ممكن تبعت تفاصيل المطلوب ونطاق تقريبي للميزانية؟"],
	question: ["Could you share a little more detail?", "ممكن تبعت تفاصيل أكتر؟"],
} as const;

const blankLabels = {
	answer: ["your answer", "ردك"],
	times: ["two times that suit you", "ميعادين يناسبوك"],
	availability: ["current availability", "الوحدات المتاحة حالياً"],
	price: ["the applicable price", "السعر المناسب"],
} as const;

const line = z.discriminatedUnion("kind", [
	citedLine.extend({ kind: z.literal("claim") }),
	z.object({ kind: z.literal("action"), action: z.enum(["thanks", "support_thanks", "follow_up", "budget", "demo", "seats", "brief", "question"]) }),
	z.object({ kind: z.literal("owner"), slot: z.enum(["answer", "times", "availability", "price"]).default("answer") }),
]);
type DraftLine = { text: string; source: "evidence" | "shell" | "owner"; citations: Evidence[] };
type Options = { bulk?: boolean; targetId?: string };

/**
 * What a draft may say in words copied from the evidence. A reply answers; it never hands mail back to its reader, so
 * the conversation is context only, apart from thanking them for an attachment they sent and carrying forward a
 * question of ours they have not answered. The company's facts and the owner's own words can be said. A first line of
 * a campaign opens on the recipient's own mail.
 */
export function quotableInDraft(source: Evidence, options: Options) {
	if (source.kind === "company") return !options.bulk;
	if (source.kind === "owner") return true;
	if (!source.messageId) return false;
	if (options.bulk) return true;
	if (source.kind === "attachment") return source.side === "them" && source.messageId === options.targetId;
	return source.kind === "ask" && source.side === "us" && source.status === "open";
}

export function renderDraftLines(lines: unknown[], evidence: Evidence[], options: {
	language: DraftLanguage; targetId?: string; following: boolean; bulk?: boolean;
	shared?: boolean; sentDate?: string; demo?: boolean; budget?: boolean;
}): DraftLine[] {
	const ar = Number(options.language === "Arabic") as 0 | 1;
	const blank = (label: keyof typeof blankLabels = "answer"): DraftLine => ({ text: `{{${blankLabels[label][ar]}}}`, source: "owner", citations: [] });
	const rendered = lines.map((value): DraftLine => {
		const parsed = line.safeParse(value);
		if (!parsed.success) return blank();
		const item = parsed.data;
		if (item.kind === "owner") return blank(item.slot);
		if (item.kind === "action") {
			if (options.bulk || (options.language !== "English" && options.language !== "Arabic")) return blank();
			if (item.action === "budget" && !options.budget || item.action === "demo" && !options.demo) return blank();
			if (item.action === "follow_up") {
				if (!options.following) return blank();
				const who = options.shared ? (ar ? "رسالتنا" : "our") : (ar ? "رسالتي" : "my");
				const text = options.sentDate
					? (ar ? `بتابع معاك بخصوص ${who} يوم ${options.sentDate}.` : `I’m following up on ${who} email of ${options.sentDate}.`)
					: actions.follow_up[ar];
				return { text, source: "shell", citations: [] };
			}
			return { text: actions[item.action][ar], source: item.action === "demo" ? "owner" : "shell", citations: [] };
		}
		const checked = validateClaim(item, evidence, (source) => quotableInDraft(source, options));
		if (!checked || !draftLanguageMatches(checked.text, options.language)) return blank();
		const source = checked.sources[0]!;
		if (source.kind === "subject") return {
			text: `${ar ? "بتابع معاك بخصوص" : options.shared ? "We wanted to follow up on" : "I wanted to follow up on"} “${checked.text}”.`,
			source: "evidence", citations: checked.sources,
		};
		const quote = source.messageId ? `“${checked.text}”` : checked.text;
		if (source.kind === "attachment" && source.side === "them") {
			return { text: `${ar ? "شكراً على إرسال" : "Thanks for sending"} ${quote}.`, source: "evidence", citations: checked.sources };
		}
		const text = source.side === "us" ? `${ar ? "في رسالة سابقة من عندنا" : "From our earlier email"}: ${quote}` :
			source.side === "them" ? `${ar ? "بخصوص اللي ذكرته" : "On the point you raised"}: ${quote}` : quote;
		return { text, source: "evidence", citations: checked.sources };
	});
	// Thanks opens the reply, before anything the owner still has to fill in.
	const opening = new Set<string>([...actions.thanks, ...actions.support_thanks]);
	const unique = [...new Map(rendered.map((entry) => [entry.text, entry])).values()]
		.sort((a, b) => Number(opening.has(b.text)) - Number(opening.has(a.text)));
	const suppliedTimes = unique.some(({ text }) => text === actions.demo[ar]);
	return unique.filter(({ text }) => !suppliedTimes || text !== blank("times").text).slice(0, options.bulk ? 1 : 8);
}
