import { escapeHtml, MESSAGE_PART_ATTRIBUTE, partsToHtml, splitSignatureSetting, textOf, type MessageParts } from "../../shared/message-parts.ts";
import { OWNER_BLANK_ATTRIBUTE } from "../../shared/owner-blanks.ts";
import type { Migration } from "./migrations-runner.ts";

const LEGACY_SIGNATURE = /<div\b[^>]*\sdata-mail-signature=(["'])v1\1[^>]*>([\s\S]*?)<\/div>/iu;
const LEGACY_TAIL = /<(div|blockquote)\b[^>]*\sdata-mail-(forwarded-message|quoted-reply)=(["'])v1\3[^>]*>/iu;
const LEGACY_BLANK = /<mark\b[^>]*\sdata-color=(["'])#f8d477\1[^>]*>\s*\[([^<\]]+)\]\s*<\/mark>/giu;
const EMPTY_PARAGRAPHS = /(?:\s*<p\b[^>]*>(?:\s|&nbsp;|&#160;|<br\b[^>]*>)*<\/p>)+\s*$/iu;

/**
 * A draft saved before the message had parts, as parts: its signature block (the closing line split off as the
 * sign-off), its forwarded message as the quoted history, and its old highlighted blanks as owner blanks. A reply
 * quote from before replies stopped quoting stays in the body as an ordinary quote. Every word is kept.
 */
export function partsFromLegacyDraft(html: string): string {
	// Already parts: an old footer inside its quoted history is the original sender's, never this draft's signature.
	if (html.includes(`${MESSAGE_PART_ATTRIBUTE}=`)) return html;
	let rest = html.replace(LEGACY_BLANK, (_whole, _quote, label: string) =>
		`<span ${OWNER_BLANK_ATTRIBUTE}="${escapeHtml(label.trim())}">${escapeHtml(label.trim())}</span>`);
	const parts: MessageParts = { greeting: "", body: "", signOff: null, signature: null, quoted: null };
	let replyQuote = "";
	const tail = LEGACY_TAIL.exec(rest);
	if (tail) {
		const after = rest.slice(tail.index);
		if (tail[2] === "forwarded-message") {
			parts.quoted = { kind: "forward", html: after.slice(tail[0].length).replace(/<\/div>\s*$/iu, "") };
		} else {
			replyQuote = after.replace(/\sdata-mail-quoted-reply=(["'])v1\1/iu, "");
		}
		rest = rest.slice(0, tail.index);
	}
	const signature = LEGACY_SIGNATURE.exec(rest);
	if (signature) {
		const inner = signature[2]!;
		const lines = textOf(inner.replace(/<img\b[^>]*>/giu, "").replace(/<\/p>/giu, "\n")).split("\n").map((line) => line.trim());
		const { closing, block } = splitSignatureSetting(lines.join("\n"));
		const logo = /<img\b[^>]*\ssrc=(["'])([^"']+)\1[^>]*>/iu.exec(inner);
		const alt = logo && /\salt=(["'])([^"']*)\1/iu.exec(logo[0])?.[2];
		parts.signOff = closing ? { text: closing, edited: false } : null;
		parts.signature = { text: block, ...(logo ? { logo: { url: textOf(logo[2]!), alt: textOf(alt ?? "") } } : {}) };
		rest = rest.slice(0, signature.index) + rest.slice(signature.index + signature[0].length);
	}
	parts.body = rest.replace(EMPTY_PARAGRAPHS, "") + replyQuote;
	return partsToHtml(parts);
}

/** v16, the structured message (applied by Hesham, never by an agent): saved drafts move to part markup. */
export const messagePartMigrations: Migration[] = [{
	name: "63_message_parts",
	sql: "SELECT 1;",
	after(sql) {
		const legacy = [...sql.exec<{ id: string; body: string }>(`
			SELECT id, body FROM emails
			WHERE folder_id = 'draft' AND body IS NOT NULL AND (
				instr(body, 'data-mail-signature=') > 0 OR instr(body, 'data-mail-forwarded-message=') > 0 OR
				instr(body, 'data-mail-quoted-reply=') > 0 OR instr(lower(body), '#f8d477') > 0
			)`)];
		for (const { id, body } of legacy) {
			const next = partsFromLegacyDraft(body);
			if (next !== body) sql.exec("UPDATE emails SET body = ? WHERE id = ?", next, id);
		}
	},
}];
