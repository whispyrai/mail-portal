import { parseRecipientText, recipientSeparatorPositions } from "../../../shared/recipient-addresses.ts";
import { mailWritingText } from "./writing.ts";
import { arabicGreeting, arabicText, firstArabicName } from "./draft-language.ts";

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

export function prepareFollowUpText(sent: { subject: string; body: string; recipient?: string }, name?: string, shared = false, previous?: string) {
	const body = mailWritingText(sent.body);
	const firstLine = body.split("\n")[0]?.trim() ?? "";
	const observed = /^(?:(?:hi|dear|hello|hey|good (?:morning|afternoon))\b|أهلا|أهلاً|مرحبا|مرحباً|صباح|مساء|السلام عليكم)/iu;
	const subject = sent.subject.replace(/^(?:(?:re|fwd?|aw):\s*)+/i, "").trim().replace(/[.!?؟]+$/, "");
	const arabic = arabicText(body ? body.slice(0, 900) : subject);
	const contact = name || describeFollowUp(sent.recipient ?? "", body).follow_up_name?.split(/\s+/)[0];
	const greeting = observed.test(firstLine) && firstLine.length <= 60 && !/[.!?؟]/.test(firstLine);
	const salutation = greeting ? /^(?:good (?:morning|afternoon)|[\p{L}\p{M}]+)/iu.exec(firstLine)?.[0] : undefined;
	const namedGreeting = arabic ? arabicGreeting(firstArabicName(contact))
		: greeting && (!contact || firstLine.toLowerCase().includes(contact.toLowerCase())) ? firstLine
			: `${salutation || "Hi"}${contact ? ` ${contact}` : ""},`;
	const opening = `${subject}\n${body.slice(0, 1600)}`;
	const demo = /\b(?:demo|walk[- ]?through)\b|(?:ديمو|عرض توضيحي)/iu.test(opening);
	const crm = /\bCRM\b/i.test(opening);
	const proposal = /\b(?:quotation|proposal|estimate)\b|(?:عرض سعر|عرض الأسعار)/iu.test(opening);
	if (arabic) {
		const lead = previous?.includes("بتابع") ? "حبيت أتابع" : "بتابع معاك";
		const note = shared ? "رسالتنا اللي فاتت" : "رسالتي اللي فاتت";
		return `${namedGreeting}\n\n${lead} بخصوص ${note}${demo ? " عن الديمو" : ""}.`;
	}
	const lead = previous?.includes("following up") ? "Just checking in" : shared ? "We're following up" : "I'm following up";
	const note = shared ? "our last email" : "my last email";
	const topic = demo ? crm ? "a CRM demo" : "the demo" : proposal ? "the proposal" : /\bbrochure\b/i.test(opening) ? "the brochure" : crm ? "your CRM" : null;
	return `${namedGreeting}\n\n${lead} on ${note}${topic ? ` about ${topic}` : ""}.`;
}

const addressTokens = (value: string) => {
	const delimiters = ["char(10)", "char(13)", "char(9)", "' '", "'<'", "'>'", "';'", "':'", "char(34)", "'('", "')'", "'['", "']'"];
	return `(',' || ${delimiters.reduce((sql, delimiter) => `replace(${sql}, ${delimiter}, ',')`, `lower(COALESCE(${value}, ''))`)} || ',')`;
};
const recipientMatches = (sender: string, recipients: string) =>
	`instr(${addressTokens(recipients)}, ',' || lower(trim(${sender})) || ',') > 0`;

export const followUpHasReplySql = (sent: string, conversation: string) => `EXISTS (
			SELECT 1 FROM emails newer
			WHERE newer.date >= ${sent}.date AND newer.id <> ${sent}.id
				AND (
					COALESCE(newer.thread_id, newer.id) = +${conversation}
					OR newer.in_reply_to = ${sent}.message_id
					OR (
						newer.category = 'people' AND instr(COALESCE(newer.sender, ''), '@') > 0
						AND ${recipientMatches("newer.sender", `${sent}.recipient`)}
					)
					OR (
						length(${sent}.message_id) = 60 AND instr(${sent}.message_id, '@') = 0
						AND substr(newer.in_reply_to, 1, length(${sent}.message_id) + 1) = ${sent}.message_id || '@'
						AND newer.in_reply_to GLOB '*@*.amazonses.com'
					)
				)
				AND newer.folder_id NOT IN ('sent', 'draft', 'outbox', 'spam', 'suspicious', '_cancelled_outbound')
				AND lower(COALESCE(newer.sender, '')) <> lower(${sent}.sender)
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'automatic reply*'
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'auto-reply*'
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'out of office*'
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'out of the office*'
				AND lower(COALESCE(newer.sender, '')) NOT GLOB 'mailer-daemon@*'
				AND lower(COALESCE(newer.sender, '')) NOT GLOB 'postmaster@*'
				AND NOT EXISTS (
					SELECT 1 FROM json_each(CASE WHEN json_valid(newer.raw_headers) THEN newer.raw_headers ELSE '[]' END) AS header
					WHERE CASE WHEN header.type = 'object' THEN
						lower(json_extract(header.value, '$.key')) = 'auto-submitted'
						AND lower(trim(json_extract(header.value, '$.value'))) GLOB 'auto-*' END
				)
		)`;

export const followUpHasBounceSql = (sent: string, conversation: string) => `(
	EXISTS (
		SELECT 1 FROM outbound_deliveries d
		JOIN outbound_delivery_attempts a ON a.delivery_id = d.id
		WHERE d.email_id = ${sent}.id AND a.provider_state IN ('bounced', 'complained')
	)
	OR EXISTS (
		SELECT 1 FROM emails notice
		WHERE notice.date >= ${sent}.date
		AND (lower(notice.sender) GLOB 'mailer-daemon@*' OR lower(notice.sender) GLOB 'postmaster@*')
		AND (lower(notice.subject) GLOB 'delivery status notification*failure*'
			OR lower(notice.subject) GLOB 'undeliver*'
			OR lower(notice.subject) GLOB 'mail delivery fail*'
			OR lower(notice.subject) GLOB 'delivery incomplete*' AND lower(notice.body) LIKE '%permanent%')
		AND (
			COALESCE(notice.thread_id, notice.id) = +${conversation}
			OR notice.in_reply_to = ${sent}.message_id
			OR EXISTS (
				SELECT 1 FROM json_each(
					'[' || replace(json_quote(${addressTokens(`${sent}.recipient`)}), ',', '","') || ']'
				) AS recipient
				WHERE instr(recipient.value, '@') > 1
				AND instr(${addressTokens("notice.body")}, ',' || recipient.value || ',') > 0
			)
		)
	)
)`;

export const followUpResolvedSql = (sent: string, conversation: string) =>
	`(${followUpHasReplySql(sent, conversation)} OR ${followUpHasBounceSql(sent, conversation)})`;

export const followUpWaitingSql = (sent: string, conversation: string, dismissed: string) => `(
		1
		AND ${sent}.category = 'people' AND instr(COALESCE(${sent}.recipient, ''), '@') > 0
		AND trim(${sent}.recipient) <> trim(${sent}.sender) COLLATE NOCASE
		AND lower(${sent}.recipient) NOT GLOB '*no-reply@*'
		AND lower(${sent}.recipient) NOT GLOB '*noreply@*'
		AND lower(${sent}.recipient) NOT GLOB '*mailer-daemon@*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB 'fwd:*invoice*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB 'fwd:*فاتورة*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB 'fwd:*دعوة تفويض*'
		AND NOT (
			lower(COALESCE(${sent}.subject, '')) GLOB 'fwd:*'
			AND lower(substr(COALESCE(${sent}.body, ''), 1, 2000)) GLOB '*from:*no-reply@*'
		)
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*weekly*report*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*log report*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*log review*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*whispyr-crm-backend*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*automated reminder*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB 'reminder:*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*backend*alert*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB 'fwd:*alert*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*log digest*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*server error*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*deployment report*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*error report*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*deploy self-test*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB '*connector*live test*'
		AND lower(COALESCE(${sent}.subject, '')) NOT GLOB 'inbound test *'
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
		AND NOT ${followUpResolvedSql(sent, conversation)}
		AND (${dismissed} IS NULL OR ${dismissed} < ${sent}.date)
		AND NOT EXISTS (SELECT 1 FROM conversation_folders hidden WHERE hidden.conversation_id = ${conversation} AND hidden.folder_id IN ('trash', 'spam', 'suspicious'))
		AND NOT EXISTS (SELECT 1 FROM later l WHERE l.conversation_id = ${conversation})
	)`;

export const followUpPageSql = `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id
	FROM conversation_folders f JOIN emails outbound ON outbound.id = f.latest_email_id
	JOIN conversations c ON c.id = f.conversation_id
	WHERE f.folder_id = 'sent' AND f.latest_at <= ?1
		AND ${followUpWaitingSql("outbound", "f.conversation_id", "c.follow_up_dismissed_at")}
		AND (?2 IS NULL OR f.latest_at < ?2 OR (?3 = 1 AND f.latest_at = ?2 AND f.conversation_id > ?4))
	ORDER BY f.latest_at DESC, f.conversation_id ASC LIMIT ?5
`;
