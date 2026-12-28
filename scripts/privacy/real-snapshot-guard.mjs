import { createHash } from "node:crypto";

/** An identifier as compared: lower case, without the angle brackets a Message-ID is written in. */
export const normalizeId = (value) => String(value).trim().replace(/^<|>$/g, "").toLowerCase();
/** A salted, shortened digest: enough to tell a real identifier, not enough to recover one. */
export const digestOf = (value) => createHash("sha256").update(`mail-portal real snapshot\n${normalizeId(value)}`).digest("hex").slice(0, 12);
/** The tokens of a text shaped like an identifier: long hex, a UUID, or a Message-ID / address shape. */
export const idTokens = (text) => text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{16,}\b|[\w.+=$-]+@[\w-]+(?:\.[\w-]+)+/gi) ?? [];
/** Match bare domain literals, addresses and subdomains without storing the domains in the repo. */
export function* domainTokens(text) {
	for (const match of text.matchAll(/\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}\b/giu)) {
		const labels = match[0].toLowerCase().split(".");
		for (let start = 0; start < labels.length - 1; start++) yield labels.slice(start).join(".");
	}
}

/** Our own mail domains: their addresses are configuration (mailboxes, signatures), not a correspondent's. */
const OWN_DOMAIN = /(?:^|\.)(?:wiserchat\.ai|wiserchat\.com|whispyrcrm\.com|whispyrai\.com|marquista\.co|1997visuals\.com|byoutak\.com)$/;
/** A role or machine address (no-reply, billing, support...) names no person. */
const ROLE = /no-?reply|do-?not-?reply|notif|notice|info|hello|contact|support|help|billing|receipt|invoice|team|news|marketing|sales|security|account|admin|access|alert|update|appleid|mailer|postmaster|bounce/i;
/** A correspondent's own address: someone outside our domains, not a role mailbox. */
export const isPersonAddress = (address, own = new Set()) => {
	const normalized = normalizeId(address);
	const [local, domain] = normalized.split("@");
	return Boolean(local && domain) && !OWN_DOMAIN.test(domain) && !ROLE.test(local) && !own.has(normalized);
};
