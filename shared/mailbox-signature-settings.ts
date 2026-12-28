export const MAILBOX_SIGNATURE_LIMITS = {
	requestBytes: 8 * 1024,
	textCharacters: 2_000,
} as const;

export type SignatureLogo = { url: string; alt: string };

export type MailboxSignature = {
	enabled: boolean;
	text: string;
	logo?: SignatureLogo;
};

export type MailboxSignatureSettingsResponse = {
	signature: MailboxSignature;
	canManage: boolean;
	defaultSignature?: MailboxSignature;
};

export function displaySignatureName(value: string) {
	const clean = value.trim();
	return clean === clean.toLocaleLowerCase()
		? clean.replace(/(^|[\s'-])(\p{Ll})/gu, (_match, prefix, letter) => prefix + letter.toLocaleUpperCase())
		: clean;
}


const logoPaths = new Map([
	["mail.whispyrcrm.com", "/apple-touch-icon.png"],
	["mail.wiserchat.ai", "/wiser-apple-touch-icon.png"],
	["mail.marquista.co", "/marquista-apple-touch-icon.png"],
	["mail.1997visuals.com", "/1997visuals-apple-touch-icon.png"],
	["mail.byoutak.com", "/byoutak-apple-touch-icon.png"],
]);

export function isSignatureLogoUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		if (url.username || url.password || url.search || url.hash) return false;
		if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
			return (url.protocol === "http:" || url.protocol === "https:") && [...logoPaths.values()].includes(url.pathname);
		}
		return url.protocol === "https:" && !url.port && logoPaths.get(url.hostname) === url.pathname;
	} catch {
		return false;
	}
}
