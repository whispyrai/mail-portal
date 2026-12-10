import { extractSentSignature, mailWritingText, type SentWriting } from "./ai/writing.ts";
import {
	MAILBOX_SIGNATURE_LIMITS,
	displaySignatureName,
	type MailboxSignature,
} from "../../shared/mailbox-signature-settings.ts";

export class InvalidMailboxSignatureError extends Error {
	constructor() {
		super("Signature settings are invalid");
		this.name = "InvalidMailboxSignatureError";
	}
}

function normalizeLineEndings(value: string): string {
	return value.replace(/\r\n?/g, "\n");
}

function decodeHtmlEntities(value: string): string {
	const codePoint = (raw: string, radix: number) => {
		const parsed = Number.parseInt(raw, radix);
		return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0x10ffff
			? String.fromCodePoint(parsed)
			: "";
	};
	return value
		.replace(/&#(\d+);/g, (_match, code: string) => codePoint(code, 10))
		.replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => codePoint(code, 16))
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'");
}

function legacyHtmlToText(value: string): string {
	return decodeHtmlEntities(
		value
			.replace(/<!--[\s\S]*?-->/g, "")
			.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
			.replace(/<br\s*\/?\s*>/gi, "\n")
			.replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, "\n")
			.replace(/<[^>]*>/g, ""),
	)
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export function normalizeEffectiveSignature(value: unknown): MailboxSignature {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { enabled: false, text: "" };
	}
	const stored = value as Record<string, unknown>;
	const source = typeof stored.text === "string"
		? stored.text
		: typeof stored.html === "string"
			? legacyHtmlToText(stored.html)
			: "";
	return {
		enabled: stored.enabled === true,
		text: normalizeLineEndings(source).slice(
			0,
			MAILBOX_SIGNATURE_LIMITS.textCharacters,
		),
	};
}

export function parseSignatureUpdate(value: unknown): MailboxSignature {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new InvalidMailboxSignatureError();
	}
	const input = value as Record<string, unknown>;
	if (
		Object.keys(input).length !== 2 ||
		!("enabled" in input) ||
		!("text" in input) ||
		typeof input.enabled !== "boolean" ||
		typeof input.text !== "string"
	) {
		throw new InvalidMailboxSignatureError();
	}
	const text = normalizeLineEndings(input.text);
	if (text.length > MAILBOX_SIGNATURE_LIMITS.textCharacters) {
		throw new InvalidMailboxSignatureError();
	}
	return { enabled: input.enabled, text };
}

export function mergeStoredSignature(
	settings: unknown,
	signature: MailboxSignature,
): Record<string, unknown> {
	const current = settings && typeof settings === "object" && !Array.isArray(settings)
		? settings as Record<string, unknown>
		: {};
	return { ...current, signature: { ...signature } };
}

export function defaultMailboxSignature(input: {
	address: string;
	fromName?: unknown;
	shared: boolean;
	company: string;
	logoUrl: string;
}): MailboxSignature {
	const name = typeof input.fromName === "string" ? input.fromName.trim() : "";
	const local = input.address.split("@")[0]!.replace(/[._-]+/g, " ");
	const displayName = displaySignatureName(name && name !== input.address ? name : local);
	const lines = input.shared ? [input.company] : [displayName, input.company];
	return {
		enabled: true,
		text: ["Best regards,", ...lines].join("\n"),
		logo: { url: input.logoUrl, alt: `${input.company} logo` },
	};
}

export function resolveMailboxSignature(stored: unknown, fallback: MailboxSignature): MailboxSignature {
	const signature = normalizeEffectiveSignature(stored);
	return signature.text.trim() ? { enabled: true, text: signature.text } : fallback;
}

export function learnMailboxSignature(newestFirst: SentWriting[], address: string): string {
	const seen = new Set<string>();
	const recent = newestFirst.filter((sample) => {
		const thread = sample.threadId || sample.id;
		if (seen.has(thread)) return false;
		seen.add(thread);
		return true;
	}).slice(0, 8);
	const newest = extractSentSignature(recent.slice(0, 4), address);
	const previous = extractSentSignature(recent.slice(4), address);
	const learned = newest && newest === previous ? newest : extractSentSignature(newestFirst, address);
	const bareName = /^[\p{Ll}]+$/u.test(learned);
	if (!bareName) return learned;
	// A repeated first-name fragment shouldn't displace a complete signature from the same history.
	const fuller = extractSentSignature(newestFirst.filter(({ body }) =>
		mailWritingText(body).split("\n").at(-1)?.trim().toLowerCase() !== learned.toLowerCase()), address);
	return /^[\p{Ll}]+$/u.test(fuller) ? "" : fuller;
}
