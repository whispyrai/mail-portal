import { extractSentSignature, type SentWriting } from "./ai/writing.ts";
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

const IDENTITY_SIGN_OFFS = new Map<string, string[]>([
	["hesham@whispyrcrm.com", ["Hesham El-Mahdi", "Co-Founder & CEO, Whispyr AI"]],
	["zeyad@whispyrcrm.com", ["Zeyad El-Shehally", "Sales Team Leader, Whispyr AI"]],
	["rawan@marquista.co", ["Rawan Elbadry", "Founder & CEO, Marquista", "WhatsApp: +971 50 916 9438"]],
	["ahmed@wiserchat.ai", ["Ahmed El-Mahdi", "Co-founder & CEO, WiserChat"]],
	["ibrahem@wiserchat.ai", ["Ibrahem AbdelRazek", "Head of Business Development, WiserChat"]],
	["zeinab@1997visuals.com", ["Zeinab Mourad", "1997 Visuals"]],
	["hello@wiserchat.ai", ["The WiserChat team"]],
	["contact@wiserchat.ai", ["The WiserChat team"]],
	["hello@marquista.co", ["The Marquista team"]],
	["contact@marquista.co", ["The Marquista team"]],
]);

export function identitySignOff(address: string) {
	const lines = IDENTITY_SIGN_OFFS.get(address.toLowerCase());
	return lines ? ["Best regards,", ...lines].join("\n") : undefined;
}

const ARABIC_SIGN_OFF_NAMES = new Map([
	["hesham@whispyrcrm.com", "هشام"],
	["zeyad@whispyrcrm.com", "زياد"],
	["rawan@marquista.co", "روان"],
	["ahmed@wiserchat.ai", "أحمد"],
	["ibrahem@wiserchat.ai", "إبراهيم"],
	["zeinab@1997visuals.com", "زينب"],
]);

export function arabicSignOffName(address: string) {
	return ARABIC_SIGN_OFF_NAMES.get(address.toLowerCase());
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
		text: identitySignOff(input.address) ?? ["Best regards,", ...lines].join("\n"),
		logo: { url: input.logoUrl, alt: `${input.company} logo` },
	};
}

export function resolveMailboxSignature(stored: unknown, fallback: MailboxSignature): MailboxSignature {
	const signature = normalizeEffectiveSignature(stored);
	return signature.text.trim() ? { enabled: true, text: signature.text } : fallback;
}

export function learnMailboxSignature(newestFirst: SentWriting[], address: string): string {
	return extractSentSignature(newestFirst, address);
}

export const signatureSamplesSql = `
	SELECT id, COALESCE(thread_id, id) AS threadId, COALESCE(subject, '') AS subject,
	       COALESCE(recipient, '') AS recipients, substr(body, 1, 12000) AS body
	FROM emails e
	WHERE e.folder_id = 'sent' AND lower(trim(e.sender)) = ?1 AND e.body IS NOT NULL
	  AND instr(lower(e.body), 'data-mail-signature=') = 0
	  AND instr(lower(e.body), 'data-mail-part="signature"') = 0
	  AND (
	    e.recipient_memory_origin = 'admin_import'
	    OR EXISTS (
	      SELECT 1 FROM outbound_deliveries d
	      WHERE d.email_id = e.id AND d.actor_id = ?2 AND d.actor_kind = 'user'
	        AND d.sent_at IS NOT NULL AND d.kind <> 'bulk'
	    )
	  )
	ORDER BY date DESC, id DESC LIMIT 40
`;
