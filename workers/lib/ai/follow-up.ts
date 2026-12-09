import { parseRecipientText, recipientSeparatorPositions } from "../../../shared/recipient-addresses.ts";
import { mailWritingText } from "./writing.ts";

export const FOLLOW_UP_PREWARM_PER_WEEK = 2;

const companyFromDomain = (domain: string) => {
	const host = domain.split(".")[0] ?? "";
	if (/^(?:gmail|hotmail|outlook|yahoo|icloud|protonmail|live)$/i.test(host)) return null;
	return host.replace(/(realestate|properties|brokerage|holdings|group)$/i, (_, word: string) =>
		`-${word.replace(/^realestate$/i, "real-estate")}`)
		.split(/[-_]+/).filter(Boolean).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ") || null;
};

export function describeFollowUp(recipient: string, preview: string, observedName?: string | null) {
	const entries = parseRecipientText(recipient);
	const first = entries[0] ?? "";
	const firstEntry = recipient.slice(0, recipientSeparatorPositions(recipient)[0] ?? recipient.length);
	const formatted = /^\s*"?(.+?)"?\s*<([^<>]+)>\s*$/.exec(firstEntry);
	const address = formatted?.[2] ?? first;
	const domain = address.split("@")[1] ?? "";
	const body = mailWritingText(preview);
	const greeted = /^(?:hi|dear|hello|hey)\s+([^\n,!.]{1,60})[,!]?\s*(?:\n|$)/i.exec(body)?.[1]?.trim();
	const team = /^(.*?)(?:\s+team)$/i.exec(greeted ?? "");
	const toName = formatted?.[1] || observedName?.trim() || (!team && greeted && !/^(?:team|there|all)$/i.test(greeted) ? greeted : null);
	return { follow_up_name: toName, follow_up_company: team?.[1] || companyFromDomain(domain) };
}

// Page from Sent so a draft cannot hide the candidate. A different thread with the
// same correspondent is not a reply to this outreach.
export const followUpPageSql = `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id
	FROM conversation_folders f JOIN emails outbound ON outbound.id = f.latest_email_id
	JOIN conversations c ON c.id = f.conversation_id
	WHERE f.folder_id = 'sent' AND f.latest_at <= ?1
		AND outbound.category = 'people' AND instr(COALESCE(outbound.recipient, ''), '@') > 0
		AND lower(outbound.recipient) NOT GLOB '*no-reply@*'
		AND lower(outbound.recipient) NOT GLOB '*noreply@*'
		AND lower(outbound.recipient) NOT GLOB '*mailer-daemon@*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*invoice*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*فاتورة*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*weekly*report*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*log report*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*alert*'
		AND NOT EXISTS (
			SELECT 1 FROM emails newer
			WHERE COALESCE(newer.thread_id, newer.id) = +f.conversation_id
				AND newer.date >= f.latest_at AND newer.id <> outbound.id
				AND newer.folder_id NOT IN ('sent', 'draft', 'outbox', 'spam', 'suspicious', '_cancelled_outbound')
				AND newer.category = 'people' AND lower(COALESCE(newer.sender, '')) <> lower(outbound.sender)
		)
		AND NOT EXISTS (
			SELECT 1 FROM outbound_deliveries d
			JOIN outbound_delivery_attempts a ON a.delivery_id = d.id
			WHERE d.email_id = outbound.id AND a.provider_state IN ('bounced', 'complained')
		)
		AND NOT EXISTS (
			SELECT 1 FROM emails notice
			WHERE (
				lower(COALESCE(notice.sender, '')) GLOB 'mailer-daemon@*' OR lower(COALESCE(notice.sender, '')) GLOB 'postmaster@*'
			) AND (
				lower(COALESCE(notice.subject, '')) GLOB 'delivery status notification*failure*'
				OR lower(COALESCE(notice.subject, '')) GLOB 'undeliver*'
				OR lower(COALESCE(notice.subject, '')) GLOB 'mail delivery fail*'
			) AND instr(char(10) || lower(COALESCE(notice.body, '')) || char(10), char(10) || lower(outbound.recipient) || char(10)) > 0
		)
		AND (c.follow_up_dismissed_at IS NULL OR c.follow_up_dismissed_at < f.latest_at)
		AND NOT EXISTS (SELECT 1 FROM conversation_folders hidden WHERE hidden.conversation_id = c.id AND hidden.folder_id IN ('trash', 'spam', 'suspicious'))
		AND NOT EXISTS (SELECT 1 FROM later l WHERE l.conversation_id = c.id)
		AND (?2 IS NULL OR f.latest_at < ?2 OR (?3 = 1 AND f.latest_at = ?2 AND f.conversation_id > ?4))
	ORDER BY f.latest_at DESC, f.conversation_id ASC LIMIT ?5
`;
