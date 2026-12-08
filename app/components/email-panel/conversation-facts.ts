import type { PresenceEntry } from "../../../shared/mailbox-change-feed.ts";

const ENGLISH_WORDS = new Set(["the", "and", "to", "of", "a", "in", "is", "you", "for", "it", "that", "on", "we", "with", "this", "be", "are", "your", "i", "have", "at", "will", "can", "please", "thanks", "hi"]);

/** Whether a message reads in a language other than English, judged from its own text (law: Translate on every non-English message). */
export function needsTranslation(text: string): boolean {
	const letters = text.match(/\p{L}/gu) ?? [];
	if (letters.length < 12) return false;
	const latin = letters.filter((letter) => /[A-Za-zÀ-ɏ]/.test(letter)).length;
	if ((letters.length - latin) / letters.length > 0.4) return true;
	const words = text.toLowerCase().match(/[a-zÀ-ɏ']+/g) ?? [];
	if (words.length < 8) return false;
	return words.filter((word) => ENGLISH_WORDS.has(word)).length / words.length < 0.05;
}

/** "Youssef" from a sender name like "Youssef Tarek | WiserChat" or "Salma Nabil via Hello". */
export function firstName(nameOrAddress: string): string {
	const name = nameOrAddress.split(/\s+\|\s+|\s+via\s+/i)[0]!.trim().replace(/^"(.*)"$/, "$1");
	const word = name.includes("@") ? name.split("@")[0]!.split(/[._-]/)[0]! : name.split(/\s+/)[0]!;
	return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Teammates in the conversation now, replying first: "Salma is replying now", "Youssef is reading this now". */
export function presenceLines(entries: PresenceEntry[], nameOf: (email: string) => string): string[] {
	const sorted = [...entries].sort((a, b) => (a.state === b.state ? 0 : a.state === "replying" ? -1 : 1));
	const seen = new Set<string>();
	return sorted.flatMap((entry) => {
		const key = entry.email.toLowerCase();
		if (seen.has(key)) return [];
		seen.add(key);
		return [`${nameOf(entry.email)} ${entry.state === "replying" ? "is replying now" : "is reading this now"}`];
	});
}
