import { parseRecipientText, recipientSeparatorPositions } from "../../../shared/recipient-addresses.ts";
import { mailWritingText } from "./writing.ts";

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
	const letters = `${subject} ${body.slice(0, 900)}`.match(/\p{L}/gu) ?? [];
	const arabic = letters.filter((letter) => /\p{Script=Arabic}/u.test(letter)).length * 2 > letters.length;
	const contact = name || describeFollowUp(sent.recipient ?? "", body).follow_up_name?.split(/\s+/)[0];
	const greeting = observed.test(firstLine) && firstLine.length <= 60 && !/[.!?؟]/.test(firstLine);
	const salutation = greeting ? /^(?:good (?:morning|afternoon)|[\p{L}\p{M}]+)/iu.exec(firstLine)?.[0] : undefined;
	const namedGreeting = greeting && (!contact || firstLine.toLowerCase().includes(contact.toLowerCase())) ? firstLine
		: `${salutation || (arabic ? "أهلاً" : "Hi")}${contact ? ` ${contact}` : ""}${arabic ? "،" : ","}`;
	const topic = subject && !/^(?:re:|no subject|follow up|checking in|hello|hi)$/i.test(subject) ? subject : "";
	const demo = /\b(?:demo|walk[- ]?through)\b|(?:ديمو|عرض توضيحي)/iu.test(body.slice(0, 1200));
	const quote = /\b(?:quotation|quote|proposal|estimate)\b|(?:عرض سعر|عرض الأسعار)/iu.test(`${subject} ${body.slice(0, 1200)}`);
	const ask = body.slice(0, 1600).match(/(?:^|[.!؟\n]\s*)(?:could you|can you|would you|are you|do you|what|when|هل|ممكن|إمتى)[^\n?؟]{4,145}[?؟]/imu)?.[0]
		.trim().replace(/^[.!؟]\s*/, "");
	const note = demo ? "the demo" : quote ? "the proposal" : "the note";
	const englishTopic = topic ? `${note} about ${topic}` : note;
	const arabicTopic = topic && /\p{Script=Arabic}/u.test(topic) ? `رسالتي عن «${topic}»` : demo ? "الديمو اللي اقترحته" : quote ? "العرض اللي اتكلمنا عنه" : "رسالتي اللي فاتت";
	const author = shared ? "we" : "I";
	const progression = arabic
		? `${previous?.includes("بخصوص") ? "حبيت أتابع" : "بتابع معاك"} بخصوص ${arabicTopic}.${ask ? ` السؤال كان: «${ask}»` : " في أي نقطة تحب أوضحها؟"}`
		: `${previous?.includes("following up") ? "Checking in" : `${author === "I" ? "I'm" : "We're"} following up`} on ${englishTopic} ${author} sent.${ask ? ` The question was: “${ask}”` : " Is there anything you'd like to go over?"}`;
	return `${namedGreeting}\n\n${progression}`;
}

export const followUpPageSql = `
	SELECT f.conversation_id, f.latest_at, f.latest_email_id
	FROM conversation_folders f JOIN emails outbound ON outbound.id = f.latest_email_id
	JOIN conversations c ON c.id = f.conversation_id
	WHERE f.folder_id = 'sent' AND f.latest_at <= ?1
		AND outbound.category = 'people' AND instr(COALESCE(outbound.recipient, ''), '@') > 0
		AND trim(outbound.recipient) <> trim(outbound.sender) COLLATE NOCASE
		AND lower(outbound.recipient) NOT GLOB '*no-reply@*'
		AND lower(outbound.recipient) NOT GLOB '*noreply@*'
		AND lower(outbound.recipient) NOT GLOB '*mailer-daemon@*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*invoice*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*فاتورة*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*دعوة تفويض*'
		AND NOT (
			lower(COALESCE(outbound.subject, '')) GLOB 'fwd:*'
			AND lower(substr(COALESCE(outbound.body, ''), 1, 2000)) GLOB '*from:*no-reply@*'
		)
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*weekly*report*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*log report*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*log review*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*whispyr-crm-backend*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*automated reminder*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'reminder:*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*backend*alert*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'fwd:*alert*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*log digest*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*server error*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*deployment report*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*error report*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*deploy self-test*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB '*connector*live test*'
		AND lower(COALESCE(outbound.subject, '')) NOT GLOB 'inbound test *'
		AND NOT EXISTS (
			SELECT 1 FROM emails duplicate
			WHERE duplicate.folder_id = 'sent'
				AND duplicate.date >= outbound.date
				AND duplicate.date < strftime('%Y-%m-%dT%H:%M:%fZ', outbound.date, '+1 day')
				AND (duplicate.date > outbound.date OR duplicate.id > outbound.id)
				AND COALESCE(duplicate.thread_id, duplicate.id) <> f.conversation_id
				AND duplicate.recipient = outbound.recipient COLLATE NOCASE
				AND duplicate.subject = outbound.subject COLLATE NOCASE
				AND duplicate.body = outbound.body
		)
		AND NOT EXISTS (
			SELECT 1 FROM emails newer
			WHERE newer.date >= f.latest_at AND newer.id <> outbound.id
				AND (
					COALESCE(newer.thread_id, newer.id) = +f.conversation_id
					OR newer.in_reply_to = outbound.message_id
					OR (
						length(outbound.message_id) = 60 AND instr(outbound.message_id, '@') = 0
						AND substr(newer.in_reply_to, 1, length(outbound.message_id) + 1) = outbound.message_id || '@'
						AND newer.in_reply_to GLOB '*@*.amazonses.com'
					)
					OR (
						length(newer.sender) > 3 AND (
							instr(',' || replace(replace(lower(outbound.recipient), ' ', ''), ';', ',') || ',', ',' || lower(newer.sender) || ',') > 0
							OR instr(lower(outbound.recipient), '<' || lower(newer.sender) || '>') > 0
						)
					)
				)
				AND newer.folder_id NOT IN ('sent', 'draft', 'outbox', 'spam', 'suspicious', '_cancelled_outbound')
				AND lower(COALESCE(newer.sender, '')) <> lower(outbound.sender)
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'automatic reply*'
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'auto-reply*'
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'out of office*'
				AND lower(COALESCE(newer.subject, '')) NOT GLOB 'out of the office*'
				AND lower(COALESCE(newer.sender, '')) NOT GLOB 'mailer-daemon@*'
				AND NOT EXISTS (
					SELECT 1 FROM json_each(CASE WHEN json_valid(newer.raw_headers) THEN newer.raw_headers ELSE '[]' END) AS header
					WHERE CASE WHEN header.type = 'object' THEN
						lower(json_extract(header.value, '$.key')) = 'auto-submitted'
						AND lower(trim(json_extract(header.value, '$.value'))) GLOB 'auto-*' END
				)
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
