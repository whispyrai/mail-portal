export function arabicText(text: string) {
	const letters = text.match(/\p{L}/gu) ?? [];
	return letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length * 2 > letters.length;
}

const languageNames = {
	English: /\p{Script=Latin}/u,
	Arabic: /\p{Script=Arabic}/u,
	Chinese: /\p{Script=Han}/u,
	Japanese: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
	Korean: /\p{Script=Hangul}/u,
	Russian: /\p{Script=Cyrillic}/u,
	Greek: /\p{Script=Greek}/u,
	Hebrew: /\p{Script=Hebrew}/u,
	Hindi: /\p{Script=Devanagari}/u,
} as const;
export type DraftLanguage = keyof typeof languageNames | "Other";
// Latin letters are English only when English words outnumber the common words of French, Spanish, German, Italian and Portuguese.
const englishWords = /\b(?:the|and|is|are|to|of|for|with|you|we|it|this|that|please|thanks|thank|hi|hello|can|will|have|our|your)\b/giu;
const otherLatinWords = /\b(?:le|les|des|une|est|et|pour|avec|vous|nous|merci|bonjour|der|das|und|ist|nicht|mit|für|ich|danke|el|los|las|que|por|para|una|gracias|hola|usted|che|sono|grazie|ciao|não|obrigad[oa]|você|uma)\b/giu;

function languageLetters(text: string) {
	return text.replace(/(?:https?:\/\/|www\.)\S+|\b[^\s<>]+@[^\s<>]+\b/gu, "").match(/\p{L}/gu) ?? [];
}

export function draftLanguage(text: string, instruction = ""): DraftLanguage {
	const explicit = /\b(?:reply|respond|answer|draft|write)(?:\s+(?:this|the|a|an|it|reply|email|draft|message))*\s+in\s+(English|Arabic|Chinese|Japanese|Korean|Russian|Greek|Hebrew|Hindi)\b/iu.exec(instruction)?.[1];
	if (explicit) return (explicit[0]!.toUpperCase() + explicit.slice(1).toLowerCase()) as DraftLanguage;
	if (/(?:الرد|رد|اكتب)\s+بال(?:لغة\s+ال)?إنجليزي[ةه]?/u.test(instruction)) return "English";
	if (/(?:الرد|رد|اكتب)\s+بال(?:لغة\s+ال)?عربي[ةه]?/u.test(instruction)) return "Arabic";
	const letters = languageLetters(text);
	if (letters.some((letter) => languageNames.Japanese.test(letter))) return "Japanese";
	const language = (Object.entries(languageNames) as [keyof typeof languageNames, RegExp][])
		.map(([language, script]) => ({ language, count: letters.filter((letter) => script.test(letter)).length }))
		.sort((a, b) => b.count - a.count)[0]!.language;
	return language === "English" && (text.match(otherLatinWords)?.length ?? 0) > (text.match(englishWords)?.length ?? 0) ? "Other" : language;
}

export function draftLanguageMatches(text: string, language: DraftLanguage) {
	const letters = languageLetters(text);
	return letters.length === 0 || draftLanguage(text) === language;
}
