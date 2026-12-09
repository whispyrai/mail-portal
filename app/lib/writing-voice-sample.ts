import type { VoiceCard } from "../queries/writing-settings.ts";

export function writingVoiceSample({ greeting, language }: Pick<VoiceCard, "greeting" | "language">) {
	const arabic = /\p{Script=Arabic}/u.test(greeting) || /^\s*(?:egyptian )?arabic\b/i.test(language);
	const matches = greeting.matchAll(arabic
		? /أهل[ً]?ا[ً]?|مرحب[ً]?ا[ً]?|السلام عليكم|(?:صباح|مساء) الخير/gu
		: /\b(?:hi there|good (?:morning|afternoon)|hello|dear|hey|hi)\b/gi);
	const salutation = matches.next().value?.[0];
	const opening = salutation && (arabic ? `${salutation}،`
		: /^(?:hi|hello|dear|hey)$/i.test(salutation) ? `${salutation} Alex,` : `${salutation},`);
	return [opening, arabic
		? "شكرًا على التفاصيل. يناسبك نتكلم بكرة الصبح؟"
		: "Thanks for sending the details. Would tomorrow morning work for a quick call?"].filter(Boolean);
}
