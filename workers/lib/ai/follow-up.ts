import { parseRecipientText, recipientSeparatorPositions } from "../../../shared/recipient-addresses.ts";
import { knownCompany } from "../sender-identity.ts";
import { mailWritingText } from "./writing.ts";

export const FOLLOW_UP_MIN_AGE_MS = 2 * 24 * 60 * 60 * 1000;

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
	const company = team?.[1] || knownCompany(domain);
	const local = address.split("@")[0] ?? "";
	const spacedName = /^\p{L}{2,}(?:[._-]\p{L}{2,})+$/u.test(local) && !/^(?:info|contact|sales|support|hello|admin|team|office)(?:[._-]|$)/i.test(local)
		? local.split(/[._-]/).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ") : null;
	const name = formatted?.[1] || observedName?.trim() || (!team && greeted && !/^(?:team|there|all)$/i.test(greeted) ? greeted : null) || spacedName;
	return { follow_up_name: name || company, follow_up_company: name ? company : null };
}

const addressTokens = (value: string) => {
	const delimiters = ["char(10)", "char(13)", "char(9)", "' '", "'<'", "'>'", "';'", "':'", "char(34)", "'('", "')'", "'['", "']'"];
	return `(',' || ${delimiters.reduce((sql, delimiter) => `replace(${sql}, ${delimiter}, ',')`, `lower(COALESCE(${value}, ''))`)} || ',')`;
};
// Durable Object SQLite caps expression depth at 100 (every nested subquery, CTE and
// function argument counts) and LIKE/GLOB patterns at 50 bytes. So an address is
// found with instr and a delimiter on each side, and a pattern list is one json_each.
const addressDelimiter = `'[],;:<>()"[ ' || char(9, 10, 13) || ']'`;
const mentionsAddress = (text: string, address: string) => {
	const lowered = `lower(COALESCE(${text}, ''))`;
	const at = `instr(${lowered}, ${address})`;
	// A miss gives instr 0, and substr(…, 0, 1) is '', which no delimiter matches.
	return `(substr(',' || ${lowered}, ${at}, 1) GLOB ${addressDelimiter}
		AND substr(${lowered} || ',', ${at} + length(${address}), 1) GLOB ${addressDelimiter})`;
};
const globsAny = (value: string, patterns: string[]) =>
	`EXISTS (SELECT 1 FROM json_each('${JSON.stringify(patterns).replaceAll("'", "''")}') AS pattern WHERE ${value} GLOB pattern.value)`;
export const followUpContactMatchesSql = (sender: string, recipients: string) =>
	`instr(${sender}, '@') > 1 AND ${mentionsAddress(recipients, `lower(trim(${sender}))`)}`;

const matchesMessageId = (reference: string, messageId: string) => `(
	trim(${reference}, '<>') = trim(${messageId}, '<>')
	OR (
		length(${messageId}) = 60 AND instr(${messageId}, '@') = 0
		AND substr(trim(${reference}, '<>'), 1, 61) = ${messageId} || '@'
		AND trim(${reference}, '<>') GLOB '*@*.amazonses.com'
	)
)`;
const jsonList = (value: string) => `CASE WHEN json_valid(${value}) THEN CASE WHEN json_type(${value}) = 'array' THEN ${value} ELSE '[]' END ELSE '[]' END`;
const referencesMessage = (mail: string, messageId: string) => `(
	${matchesMessageId(`${mail}.in_reply_to`, messageId)}
	OR EXISTS (
		SELECT 1 FROM json_each(${jsonList(`${mail}.email_references`)}) AS ref
		WHERE ref.type = 'text' AND ${matchesMessageId("ref.value", messageId)}
	)
)`;
/** Mail no person wrote: a bounce or no-reply sender, an out-of-office subject, or the headers of an autoresponder or a list. */
export const historicalAutomaticMailSql = (mail: string) => `(
	instr(COALESCE(${mail}.sender, ''), '@') = 0
	OR ${globsAny(`lower(${mail}.sender)`, ["mailer-daemon@*", "postmaster@*", "no-reply@*", "noreply@*"])}
	OR ${globsAny(`lower(ltrim(COALESCE(${mail}.subject, '')))`, [
		"automatic repl*", "automated repl*", "auto[- ]repl*", "auto[- ]response*",
		"out of office*", "out of the office*", "re: out of office*", "re: automatic repl*",
	])}
	OR EXISTS (
		SELECT 1 FROM json_each(${jsonList(`${mail}.raw_headers`)}) AS header
		WHERE CASE WHEN header.type = 'object' THEN
			(lower(json_extract(header.value, '$.key')) = 'auto-submitted'
				AND lower(trim(json_extract(header.value, '$.value'))) NOT IN ('', 'no'))
			OR lower(json_extract(header.value, '$.key')) IN ('x-autoreply', 'x-autorespond', 'x-autoresponse', 'x-auto-response', 'list-id', 'list-unsubscribe')
			OR (lower(json_extract(header.value, '$.key')) = 'precedence'
				AND lower(trim(json_extract(header.value, '$.value'))) IN ('auto_reply', 'auto-reply', 'bulk', 'list', 'junk'))
		END
	)
)`;
export const storedAutomaticMailSql = (mail: string) =>
	`COALESCE(json_extract(${mail}.classification, '$.kind'), 'person') <> 'person'`;

const humanReply = (mail: string, automatic: (mail: string) => string) => `
	AND ${mail}.folder_id = 'inbox'
	AND NOT EXISTS (SELECT 1 FROM conversation_state junk WHERE junk.conversation_id = COALESCE(${mail}.thread_id, ${mail}.id) AND junk.place = 'junk')
	AND NOT ${automatic(mail)}`;

export const followUpHasReplySql = (sent: string, conversation: string, automatic = storedAutomaticMailSql) => `EXISTS (
	SELECT 1 FROM emails newer
	WHERE newer.date >= ${sent}.date AND newer.id <> ${sent}.id
		AND lower(newer.sender) <> lower(${sent}.sender)
		AND (
			COALESCE(newer.thread_id, newer.id) = +${conversation}
			OR ${referencesMessage("newer", `${sent}.message_id`)}
			OR ${followUpContactMatchesSql("newer.sender", `${sent}.recipient`)}
		)
		${humanReply("newer", automatic)}
)`;

const finalRecipientLines = (body: string) => `
	WITH RECURSIVE lines(value, rest) AS (
		SELECT '', replace(replace(COALESCE(${body}, ''), char(13), ''), '<br>', char(10)) || char(10)
		UNION ALL
		SELECT substr(rest, 1, instr(rest, char(10)) - 1), substr(rest, instr(rest, char(10)) + 1)
		FROM lines WHERE rest <> ''
	)
	SELECT value FROM lines WHERE lower(trim(value)) GLOB 'final-recipient:*'
`;

const sentRecipients = (sent: string) => `json_each('[' || replace(json_quote(${addressTokens(`${sent}.recipient`)}), ',', '","') || ']')`;

/** The provider bounced it, or every recipient has a failure notice of its own (counted, not nested, to stay shallow). */
const historicalBounceNotice = `(lower(notice.sender) GLOB 'mailer-daemon@*' OR lower(notice.sender) GLOB 'postmaster@*')
	AND (lower(notice.subject) GLOB 'delivery status notification*failure*'
		OR lower(notice.subject) GLOB 'undeliver*' OR lower(notice.subject) GLOB 'mail delivery fail*'
		OR lower(notice.subject) GLOB 'delivery incomplete*' AND lower(notice.body) LIKE '%permanent%')`;

export const followUpHasBounceSql = (sent: string, historical = false) => `(
	EXISTS (
		SELECT 1 FROM outbound_deliveries d
		JOIN outbound_delivery_attempts a ON a.delivery_id = d.id
		WHERE d.email_id = ${sent}.id AND a.provider_state = 'bounced'
		AND NOT EXISTS (
			SELECT 1 FROM outbound_delivery_attempts other
			WHERE other.delivery_id = d.id AND other.status = 'accepted' AND other.provider_state <> 'bounced'
		)
	)
	OR (
		SELECT count(DISTINCT recipient.value) > 0
			AND count(DISTINCT recipient.value) = (SELECT count(DISTINCT value) FROM ${sentRecipients(sent)} WHERE instr(value, '@') > 1)
		FROM ${sentRecipients(sent)} AS recipient
		JOIN emails notice ON notice.date >= ${sent}.date
			AND ${historical ? historicalBounceNotice : "json_extract(notice.classification, '$.permanentBounce') = 1"}
		WHERE instr(recipient.value, '@') > 1 AND (
			EXISTS (SELECT 1 FROM (${finalRecipientLines("notice.body")}) failed
				WHERE ${mentionsAddress("failed.value", "recipient.value")})
			OR (
				NOT EXISTS (${finalRecipientLines("notice.body")})
				AND ${mentionsAddress("substr(notice.body, 1, 2000)", "recipient.value")}
			)
		)
	)
)`;

export const followUpResolvedSql = (sent: string, conversation: string, automatic = storedAutomaticMailSql) =>
	`(${followUpHasReplySql(sent, conversation, automatic)} OR ${followUpHasBounceSql(sent, automatic !== storedAutomaticMailSql)})`;

/**
 * Our message `sent` waits on an answer: it went to a person (not ourselves, a no-reply address or a report), it does
 * more than close the exchange (a thank-you or a confirmation waits on nobody; one that sends a file still waits), it is
 * not a campaign copy or a duplicate we sent again in another conversation, and nobody answered or bounced it.
 * Where the conversation is (Done, Later, Junk) is its state, not this rule's.
 */
export const followUpWaitingSql = (sent: string, conversation: string, automatic = storedAutomaticMailSql) => `(
		1
		AND ${sent}.category = 'people' AND instr(COALESCE(${sent}.recipient, ''), '@') > 0
		${automatic === storedAutomaticMailSql ? `AND (json_extract(${sent}.classification, '$.label') IS NOT 'fyi'
			OR EXISTS (SELECT 1 FROM attachments sent_file WHERE sent_file.email_id = ${sent}.id AND COALESCE(sent_file.disposition, '') <> 'inline'))` : ""}
		AND trim(${sent}.recipient) <> trim(${sent}.sender) COLLATE NOCASE
		AND NOT ${globsAny(`lower(${sent}.recipient)`, ["*no-reply@*", "*noreply@*", "*mailer-daemon@*"])}
		AND NOT ${globsAny(`lower(COALESCE(${sent}.subject, ''))`, [
			"fwd:*invoice*", "fwd:*فاتورة*", "fwd:*دعوة تفويض*",
			"*weekly*report*", "*log report*", "*log review*", "*whispyr-crm-backend*", "*automated reminder*",
			"reminder:*", "*backend*alert*", "fwd:*alert*", "*log digest*", "*server error*", "*deployment report*",
			"*error report*", "*deploy self-test*", "*connector*live test*", "inbound test *",
		])}
		AND NOT (
			lower(COALESCE(${sent}.subject, '')) GLOB 'fwd:*'
			AND lower(substr(COALESCE(${sent}.body, ''), 1, 2000)) GLOB '*from:*no-reply@*'
		)
		AND NOT EXISTS (
			SELECT 1 FROM emails duplicate
			WHERE duplicate.folder_id = 'sent'
				AND duplicate.date >= ${sent}.date
				AND duplicate.date < strftime('%Y-%m-%dT%H:%M:%fZ', ${sent}.date, '+1 day')
				AND (duplicate.date > ${sent}.date OR duplicate.id > ${sent}.id)
				AND COALESCE(duplicate.thread_id, duplicate.id) <> ${conversation}
				AND duplicate.recipient = ${sent}.recipient COLLATE NOCASE
				AND duplicate.subject = ${sent}.subject COLLATE NOCASE
				AND duplicate.body = ${sent}.body
		)
		AND NOT EXISTS (SELECT 1 FROM outbound_deliveries campaign WHERE campaign.email_id = ${sent}.id AND campaign.kind = 'bulk')
		AND NOT ${followUpResolvedSql(sent, conversation, automatic)}
	)`;
