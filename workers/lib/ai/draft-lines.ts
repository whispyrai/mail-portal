import { z } from "zod";
import { draftLanguageMatches, type DraftLanguage } from "./draft-language.ts";
import { isCommitment, validDraftProse } from "./draft-prose.ts";
import { citedLine, validateClaim, type Evidence } from "./evidence.ts";

const actions = {
	thanks: ["Thanks for your email.", "شكراً على رسالتك."],
	support_thanks: ["Thanks for your help.", "شكراً على التوضيح."],
	update_thanks: ["Thanks for the update.", "شكراً على التحديث."],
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
	follow_up_time: ["confirm when you can follow up", "أكد ميعاد المتابعة المناسب"],
	next_action: ["add your next action", "أضف خطوتك التالية"],
	availability: ["current availability", "الوحدات المتاحة حالياً"],
	price: ["the applicable price", "السعر المناسب"],
} as const;

const prose = z.object({
	kind: z.enum(["question", "acknowledgement", "next_step", "pleasantry"]),
	text: z.string().trim().min(1).max(240),
}).strict();

const line = z.discriminatedUnion("kind", [
	citedLine.extend({ kind: z.literal("claim") }),
	citedLine.extend({ kind: z.literal("commitment") }),
	z.object({ kind: z.literal("action"), action: z.enum(["thanks", "support_thanks", "update_thanks", "follow_up", "budget", "demo", "seats", "brief", "question"]) }),
	z.object({ kind: z.literal("owner"), slot: z.enum(["answer", "times", "follow_up_time", "next_action", "availability", "price"]).default("answer") }),
]);
export type DraftLine = {
	kind: "claim" | "commitment" | "question" | "acknowledgement" | "next_step" | "pleasantry" | "owner";
	text: string;
	source: "evidence" | "shell" | "owner";
	citations: Evidence[];
};

export function quotableInDraft(source: Evidence, options: { bulk?: boolean; targetId?: string; sameMailbox?: boolean }) {
	if (options.bulk) return false;
	if (source.kind === "company" || source.kind === "owner" || source.kind === "sent_answer") return true;
	if (source.kind === "attachment") return source.side === "them" && source.messageId === options.targetId;
	return options.sameMailbox !== false && source.side === "us" && Boolean(source.messageId) &&
		source.status === "open" && (source.kind === "ask" || source.kind === "commitment");
}

const canonical = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const sameSentence = (left: string, right: string) => canonical(left) === canonical(right);

const actionKinds = {
	thanks: "acknowledgement", support_thanks: "acknowledgement", update_thanks: "acknowledgement", follow_up: "next_step",
	budget: "question", demo: "next_step", seats: "question", brief: "question", question: "question",
} as const;

export function renderDraftLines(lines: unknown[], evidence: Evidence[], options: {
	language: DraftLanguage; targetId?: string; following: boolean; bulk?: boolean;
	shared?: boolean; sentDate?: string; demo?: boolean; budget?: boolean; sameMailbox?: boolean;
	policy?: string; pastOffers?: string[];
}): DraftLine[] {
	const ar = Number(options.language === "Arabic") as 0 | 1;
	const blank = (label: keyof typeof blankLabels = "answer"): DraftLine => ({ kind: "owner", text: `{{${blankLabels[label][ar]}}}`, source: "owner", citations: [] });
	const rendered = lines.map((value): DraftLine | null => {
		const conversational = prose.safeParse(value);
		if (conversational.success) {
			const { kind, text } = conversational.data;
			if (evidence.some((source) => source.side === "them" && sameSentence(source.text, text)) ||
				!validDraftProse(kind, text, options.language, options.policy ?? "",
				options.pastOffers?.includes(text) === true)) return null;
			return { kind, text, source: "shell", citations: [] };
		}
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
				return { kind: "next_step", text, source: "shell", citations: [] };
			}
			return { kind: actionKinds[item.action], text: actions[item.action][ar], source: item.action === "demo" ? "owner" : "shell", citations: [] };
		}
		const checked = validateClaim(item, evidence, (source) => {
			if (!quotableInDraft(source, options)) return false;
			const commitment = source.kind === "commitment" || isCommitment(source.text);
			return item.kind === "commitment"
				? isCommitment(source.text) && (source.kind === "owner" || source.kind === "commitment" &&
					!/[\p{N}]|\b(?:today|tomorrow|tonight|this|next|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b|(?:اليوم|بكرة|غداً|الأسبوع|الشهر|النهارده)/iu.test(source.text))
				: !commitment;
		});
		if (!checked || !draftLanguageMatches(checked.text, options.language)) return blank();
		const source = checked.sources[0]!;
		if (source.kind === "attachment") {
			return { kind: "acknowledgement", text: ar ? "شكراً على إرسال المرفقات." : "Thanks for sending the attachment.",
				source: "evidence", citations: checked.sources };
		}
		if (source.kind === "ask") {
			return { kind: "question", text: checked.text, source: "evidence", citations: checked.sources };
		}
		return { kind: item.kind, text: checked.text, source: "evidence", citations: checked.sources };
	});
	const unique = [...new Map(rendered.filter((entry) => entry !== null).map((entry) => [entry.text, entry])).values()]
		.sort((a, b) => Number(b.kind === "acknowledgement") - Number(a.kind === "acknowledgement"));
	const suppliedTimes = unique.some(({ text }) => text === actions.demo[ar]);
	return unique.filter(({ text }) => !suppliedTimes || text !== blank("times").text).slice(0, options.bulk ? 1 : 8);
}
