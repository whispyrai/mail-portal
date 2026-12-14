import { plainDraftText, stripDraftGreeting } from "./draft-format.ts";
import { reusableSentFact, validDraftProse } from "./draft-prose.ts";
import { sourceUnits, type Evidence } from "./evidence.ts";
import type { DraftLanguage } from "./draft-language.ts";
import type { SentWriting } from "./writing.ts";

const common = /^(?:about|after|also|been|could|does|from|have|here|into|just|like|more|much|need|only|please|send|some|than|that|them|then|they|this|very|want|were|what|when|where|which|will|with|would|your|السلام|عليكم|ممكن|عايز|ازيك|شكرا|برجاء|الاستفسار|حضرتك|بالنسبة)$/iu;
function terms(value: string) {
	return new Set((value.toLowerCase().match(/\p{L}{4,}/gu) ?? [])
		.filter((word) => !common.test(word)).map((word) => word.replace(/(?<=[a-z]{4})s$/u, "")));
}

export function sentAnswers(examples: SentWriting[], input: {
	threadIds: Set<string>; subject?: string; asks: string[]; language: DraftLanguage;
}) {
	const query = terms(input.asks.join(" "));
	const subject = terms(input.subject ?? "");
	const matches = (words: Set<string>, against: Set<string>) => [...words].filter((word) => against.has(word)).length;
	const evidence: Evidence[] = [];
	const offers: string[] = [];
	const seen = new Set<string>();

	const ranked = examples.filter((mail) => !input.threadIds.has(mail.threadId ?? mail.id) && !input.threadIds.has(mail.id))
		.flatMap((mail) => sourceUnits(stripDraftGreeting(mail.body)).map(({ text, start }) => {
			const words = terms(text);
			const score = matches(query, words) * 2 + matches(subject, words) + Math.min(1, matches(subject, terms(mail.subject)));
			return { mail, text, start: mail.body.length - stripDraftGreeting(mail.body).length + start, score };
		})).filter(({ score }) => score >= 3).sort((a, b) => b.score - a.score);

	for (const { mail, text, start } of ranked) {
		if (seen.has(text) || plainDraftText(text) !== text) continue;
		seen.add(text);
		if (evidence.length < 6 && reusableSentFact(text)) {
			evidence.push({
				id: `sent-${evidence.length}`, kind: "sent_answer", side: "us", text,
				messageId: mail.id, start, end: start + text.length,
			});
		}
		if (offers.length < 4 && validDraftProse("next_step", text, input.language, "", true)) offers.push(text);
	}
	return { evidence, offers };
}
