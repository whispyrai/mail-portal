import type { PresenceEntry, TeammateActivity } from "../../../shared/mailbox-change-feed.ts";

const ENGLISH_WORDS = new Set(["the", "and", "to", "of", "a", "in", "is", "you", "for", "it", "that", "on", "we", "with", "this", "be", "are", "your", "i", "have", "at", "will", "can", "please", "thanks", "hi"]);

export type ReaderLanguage = "en" | "ar";

/** The language this person reads in, from their browser: Arabic or English. */
export function readerLanguage(languages: readonly string[] = typeof navigator === "undefined" ? [] : navigator.languages): ReaderLanguage {
	return languages.find((language) => /^(ar|en)\b/i.test(language))?.slice(0, 2).toLowerCase() === "ar" ? "ar" : "en";
}

/** Whether a message reads in a language other than the reader's, judged from its own text. */
export function needsTranslation(text: string, reader: ReaderLanguage): boolean {
	const letters = text.match(/\p{L}/gu) ?? [];
	if (letters.length < 12) return false;
	const latin = letters.filter((letter) => /[A-Za-zÀ-ɏ]/.test(letter)).length;
	if ((letters.length - latin) / letters.length > 0.4) {
		const arabic = letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length;
		return arabic / (letters.length - latin) < 0.5 || reader !== "ar";
	}
	const words = text.toLowerCase().match(/[a-zÀ-ɏ']+/g) ?? [];
	if (words.length < 8) return false;
	return words.filter((word) => ENGLISH_WORDS.has(word)).length / words.length < 0.05 || reader !== "en";
}

/** "Youssef" from a sender name like "Youssef Tarek | WiserChat" or "Salma Nabil via Hello". */
export function firstName(nameOrAddress: string): string {
	const name = nameOrAddress.split(/\s+\|\s+|\s+via\s+/i)[0]!.trim().replace(/^"(.*)"$/, "$1");
	const word = name.includes("@") ? name.split("@")[0]!.split(/[._-]/)[0]! : name.split(/\s+/)[0]!;
	return word.charAt(0).toUpperCase() + word.slice(1);
}

export type TeammateLine = { key: string; text: string; live: boolean; at?: Date };

/**
 * What teammates are doing or did in a conversation, one line per person, each person's most pressing fact: writing a
 * reply, reading it now, a draft they have not sent, that they replied ("Ibrahem replied", with its time), when they
 * last opened it ("Ibrahem opened this", with its time). What they did comes first, who is here now after it.
 */
export function teammateLines(presence: PresenceEntry[], activity: TeammateActivity[], nameOf: (email: string) => string): TeammateLine[] {
	const lines: TeammateLine[] = [];
	const add = (email: string, line: Omit<TeammateLine, "key">) => {
		const key = email.toLowerCase();
		if (!lines.some((each) => each.key === key)) lines.push({ key, ...line });
	};
	for (const entry of presence) if (entry.state === "replying") add(entry.email, { text: `${nameOf(entry.email)} is writing a reply`, live: true });
	for (const entry of presence) add(entry.email, { text: `${nameOf(entry.email)} is reading this`, live: true });
	for (const entry of activity) if (entry.kind === "draft") add(entry.email, { text: `${firstName(entry.name)} has a draft`, live: false });
	for (const entry of activity) if (entry.kind === "replied") add(entry.email, { text: `${firstName(entry.name)} replied`, live: false, at: new Date(entry.at) });
	for (const entry of activity) if (entry.kind === "opened") add(entry.email, { text: `${firstName(entry.name)} opened this`, live: false, at: new Date(entry.at) });
	// Who is here now arrives while the line is already read, so it lands at the line's end and moves nothing on it.
	return [...lines.filter((line) => !line.live), ...lines.filter((line) => line.live)];
}
