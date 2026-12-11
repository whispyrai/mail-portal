import { parseRecipientText, recipientSeparatorPositions } from "../../../shared/recipient-addresses.ts";
import { mailWritingText } from "./writing.ts";
import { arabicGreeting, arabicText, firstArabicName } from "./draft-language.ts";

export const FOLLOW_UP_MIN_AGE_MS = 2 * 24 * 60 * 60 * 1000;

export const companyFromDomain = (domain: string) => {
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
	const company = team?.[1] || companyFromDomain(domain);
	const local = address.split("@")[0] ?? "";
	const spacedName = /^\p{L}{2,}(?:[._-]\p{L}{2,})+$/u.test(local) && !/^(?:info|contact|sales|support|hello|admin|team|office)(?:[._-]|$)/i.test(local)
		? local.split(/[._-]/).map((part) => part[0]!.toUpperCase() + part.slice(1)).join(" ") : null;
	const name = formatted?.[1] || observedName?.trim() || (!team && greeted && !/^(?:team|there|all)$/i.test(greeted) ? greeted : null) || spacedName;
	return { follow_up_name: name || company, follow_up_company: name ? company : null };
}

export function prepareFollowUpText(sent: { subject: string; body: string; recipient?: string }, name?: string, shared = false, previous?: string, recent = false, inArabic?: boolean) {
	const body = mailWritingText(sent.body);
	const firstLine = body.split("\n")[0]?.trim() ?? "";
	const observed = /^(?:(?:hi|dear|hello|hey|good (?:morning|afternoon))\b|أهلا|أهلاً|مرحبا|مرحباً|صباح|مساء|السلام عليكم)/iu;
	const subject = sent.subject.replace(/^(?:(?:re|fwd?|aw):\s*)+/i, "").trim().replace(/[.!?؟]+$/, "");
	const arabic = inArabic ?? arabicText(body ? body.slice(0, 900) : subject);
	const fallback = describeFollowUp(sent.recipient ?? "", body);
	const fallbackName = fallback.follow_up_name;
	const contact = name || (fallback.follow_up_company ? fallbackName?.split(/\s+/)[0] : fallbackName);
	const greeting = observed.test(firstLine) && firstLine.length <= 60 && !/[.!?؟]/.test(firstLine);
	const salutation = greeting ? /^(?:good (?:morning|afternoon)|[\p{L}\p{M}]+)/iu.exec(firstLine)?.[0] : undefined;
	const namedGreeting = arabic ? arabicGreeting(firstArabicName(contact))
		: greeting && (!contact || firstLine.toLowerCase().includes(contact.toLowerCase())) ? firstLine
			: `${salutation || "Hi"}${contact ? ` ${contact}${!name && !fallback.follow_up_company && !firstLine.toLowerCase().includes(contact.toLowerCase()) ? " team" : ""}` : ""},`;
	const opening = subject + "\n" + body.slice(0, 1600);
	const demo = /\b(?:demo|walk[- ]?through)\b|(?:ديمو|عرض توضيحي)/iu.test(opening);
	const crm = /\bCRM\b/i.test(opening);
	const proposal = /\b(?:quotation|proposal|estimate)\b|(?:عرض سعر|عرض الأسعار)/iu.test(opening);
	const file = /\b(?:attach(?:ed|ment)|files?|download|link)\b|(?:ملف|مرفق|لينك)/iu.test(opening);
	const brochure = /\bbrochure\b/i.test(opening);
	if (recent) {
		const topic = arabic ? demo ? "الديمو" : proposal ? "عرض السعر" : file ? "الملفات" : "التفاصيل"
			: demo ? "the demo" : proposal ? "the proposal" : brochure ? "the brochure" : file ? "the files" : "the details";
		const extra = arabic
			? previous?.includes("لو في") ? `أي نقطة مش واضحة في ${topic}، يسعدنا نوضحها.` : `لو في أي نقطة محتاجة توضيح في ${topic}، ابعتلنا.`
			: previous?.includes("One more thing") ? `Happy to clarify anything in ${topic} if useful.` : `One more thing: if anything in ${topic} is unclear, happy to clarify.`;
		return `${namedGreeting}\n\n${extra}`;
	}
	if (arabic) {
		const lead = previous?.includes("بتابع") ? "حبيت أتابع" : "بتابع معاك";
		const note = shared ? "رسالتنا اللي فاتت" : "رسالتي اللي فاتت";
		const topic = demo ? "الديمو" : proposal ? "عرض السعر" : file ? "الملفات" : "";
		return `${namedGreeting}\n\n${lead} بخصوص ${note}${topic ? ` عن ${topic}` : ""}. لو الموضوع لسه مطروح، يسعدنا نكمل الكلام.`;
	}
	if (/\b(?:whenever|when|if) (?:the right|an?|your next) campaign\b/i.test(body)) {
		return `${namedGreeting}\n\n${previous?.includes("compare ideas") ? "Happy to talk through a concept whenever you have a campaign in mind." : "If there’s a campaign coming up that could be a fit, happy to compare ideas."}`;
	}
	const lead = previous?.includes("following up") ? "Just checking in" : shared ? "We're following up" : "I'm following up";
	const note = shared ? "our last email" : "my last email";
	const topic = demo ? crm ? "a CRM demo" : "the demo" : proposal ? "the proposal" : brochure ? "the brochure" : crm ? "your CRM" : file ? "the files" : null;
	return `${namedGreeting}\n\n${lead} on ${note}${topic ? ` about ${topic}` : ""}. If this is still on your list, happy to pick it back up.`;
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
const humanReply = (mail: string) => `
	AND ${mail}.folder_id NOT IN ('sent', 'draft', 'outbox', 'spam', 'suspicious', '_cancelled_outbound')
	AND instr(COALESCE(${mail}.sender, ''), '@') > 0
	AND NOT ${globsAny(`lower(${mail}.sender)`, ["mailer-daemon@*", "postmaster@*", "no-reply@*", "noreply@*"])}
	AND NOT ${globsAny(`lower(ltrim(COALESCE(${mail}.subject, '')))`, [
		"automatic repl*", "automated repl*", "auto[- ]repl*", "auto[- ]response*",
		"out of office*", "out of the office*", "re: out of office*", "re: automatic repl*",
	])}
	AND NOT EXISTS (
		SELECT 1 FROM json_each(${jsonList(`${mail}.raw_headers`)}) AS header
		WHERE CASE WHEN header.type = 'object' THEN
			(lower(json_extract(header.value, '$.key')) = 'auto-submitted'
				AND lower(trim(json_extract(header.value, '$.value'))) NOT IN ('', 'no'))
			OR lower(json_extract(header.value, '$.key')) IN ('x-autoreply', 'x-autorespond', 'x-autoresponse', 'x-auto-response', 'list-id', 'list-unsubscribe')
			OR (lower(json_extract(header.value, '$.key')) = 'precedence'
				AND lower(trim(json_extract(header.value, '$.value'))) IN ('auto_reply', 'auto-reply', 'bulk', 'list', 'junk'))
		END
	)`;

export const followUpHasReplySql = (sent: string, conversation: string) => `EXISTS (
	SELECT 1 FROM emails newer
	WHERE newer.date >= ${sent}.date AND newer.id <> ${sent}.id
		AND lower(newer.sender) <> lower(${sent}.sender)
		AND (
			COALESCE(newer.thread_id, newer.id) = +${conversation}
			OR ${referencesMessage("newer", `${sent}.message_id`)}
			OR ${followUpContactMatchesSql("newer.sender", `${sent}.recipient`)}
		)
		${humanReply("newer")}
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
export const followUpHasBounceSql = (sent: string) => `(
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
			AND (lower(notice.sender) GLOB 'mailer-daemon@*' OR lower(notice.sender) GLOB 'postmaster@*')
			AND (lower(notice.subject) GLOB 'delivery status notification*failure*'
				OR lower(notice.subject) GLOB 'undeliver*'
				OR lower(notice.subject) GLOB 'mail delivery fail*'
				OR lower(notice.subject) GLOB 'delivery incomplete*' AND lower(notice.body) LIKE '%permanent%')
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

export const followUpResolvedSql = (sent: string, conversation: string) =>
	`(${followUpHasReplySql(sent, conversation)} OR ${followUpHasBounceSql(sent)})`;

export const followUpWaitingSql = (sent: string, conversation: string, dismissed: string) => `(
		1
		AND ${sent}.category = 'people' AND instr(COALESCE(${sent}.recipient, ''), '@') > 0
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
		AND (${dismissed} IS NULL OR ${dismissed} < ${sent}.date)
		AND NOT EXISTS (SELECT 1 FROM conversation_folders hidden WHERE hidden.conversation_id = ${conversation} AND hidden.folder_id IN ('trash', 'spam', 'suspicious'))
		AND NOT EXISTS (SELECT 1 FROM later l WHERE l.conversation_id = ${conversation})
		AND NOT ${followUpResolvedSql(sent, conversation)}
	)`;

export const followUpCandidatesSql = `
	FROM conversation_folders f JOIN emails outbound ON outbound.id = f.latest_email_id
	JOIN conversations c ON c.id = f.conversation_id
	WHERE f.folder_id = 'sent' AND f.latest_at <= ?1
		AND ${followUpWaitingSql("outbound", "f.conversation_id", "c.follow_up_dismissed_at")}
`;

export const followUpPageSql = `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id
	${followUpCandidatesSql}
		AND (?2 IS NULL OR f.latest_at < ?2 OR (?3 = 1 AND f.latest_at = ?2 AND f.conversation_id > ?4))
	ORDER BY f.latest_at DESC, f.conversation_id ASC LIMIT ?5
`;
