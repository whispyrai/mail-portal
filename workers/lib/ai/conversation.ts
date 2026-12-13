import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { aiContextAsUntrustedData } from "../ai-input-bounds.ts";
import { AiPaused, cacheSelectedResponse, readSelectedResponse, modelJson, modelText, runTextModel } from "./usage.ts";
import type { MailEvidence } from "./drafts.ts";
import { arabicText } from "./draft-language.ts";
import { readCompanyNotes } from "./writing.ts";
import { mailboxDisplayName } from "../mailbox.ts";
import { EXPLICIT_OWED, isMachineMail, qualifiesForBrief, REQUEST, rulePeopleLabel } from "./mail-signals.ts";
import { z } from "zod";
import { firstUsable } from "./hedge.ts";
import { QWEN } from "./model-rates.ts";
import { codeCommitments, repeatsCommitment, type BriefLine } from "./brief-commitments.ts";

// A line links to at most four messages; a model that cites more keeps its first four.
const citationSchema = z.object({ text: z.string().trim().min(1).max(260), citations: z.array(z.string()).min(1).transform((ids) => ids.slice(0, 4)) });
const briefSchema = z.object({
	about: citationSchema, owedByUs: z.unknown(), owedByThem: z.unknown(), next: z.unknown(),
});
const labelSchema = z.object({ label: z.enum(["needs_reply", "waiting", "fyi"]), reason: z.string().trim().min(1).max(240) });

const DECISION_APPROVED = /\b(?:approved|confirmed|go ahead|cleared to proceed)\b/i;
const DECISION_PAUSED = /\b(?:on hold|on pause|paused|hold off|still waiting)\b/i;

function recentSplitDecision(messages: MailEvidence[]) {
	for (const { id, body } of messages.slice(-8).reverse()) {
		for (const line of body.trim().split(/\n+/).reverse()) {
			const sentence = line.split(/(?<=[.!?])\s+/).find((text) =>
				text.length <= 260 && !text.endsWith("?") && DECISION_APPROVED.test(text) && DECISION_PAUSED.test(text));
			if (sentence) return { text: sentence.trim(), citations: [id] };
		}
	}
	return null;
}

const QUOTE = /\b(?:quot(?:e|ation)|estimate|pricing|proposal)\b|(?:عرض سعر|عرض الأسعار)/iu;
const CURRENCY_AMOUNT = /\b(?:(?:EGP|USD|AED|SAR|GBP|EUR)\s*[\d,.]+|[\d,.]+\s*(?:EGP|USD|AED|SAR|GBP|EUR))\b/gi;
const PAYMENT = /\b(?:payment|pay(?:ing)?|payment follow-up)\b|(?:الدفع|السداد)/iu;
const PAYMENT_DUE = /\b(?:payment (?:is )?(?:due|required|received|outstanding)|please (?:pay|settle)|invoice (?:is )?(?:due|overdue|unpaid))\b|(?:فاتورة مستحقة|موعد السداد)/iu;

function briefSide(mail: MailEvidence, mailboxId: string) {
	const address = (mail.sender.match(/<([^<>]+)>\s*$/)?.[1] ?? mail.sender).trim().toLowerCase();
	return mail.authored || (mail.folderId === Folders.SENT && address === mailboxId.toLowerCase()) ? "us" : "them";
}

function findSentQuote(messages: MailEvidence[], mailboxId: string) {
	for (const mail of [...messages].reverse()) {
		if (briefSide(mail, mailboxId) !== "us" || !QUOTE.test(`${mail.subject} ${mail.body}`)) continue;
		const amounts = [...new Set(mail.body.match(CURRENCY_AMOUNT) ?? [])].slice(0, 3);
		if (amounts.length) {
			const taxBasis = /^(?:\s*[,(-]?\s*)(?:before VAT|after VAT|(?:including|excluding|incl\.?|excl\.?) VAT|plus VAT)/i;
			const prices = amounts.map((amount) => {
				const tail = mail.body.slice(mail.body.indexOf(amount) + amount.length);
				const matched = taxBasis.exec(tail)?.[0].trim().replace(/^[,(-]\s*/, "");
				return matched ? `${amount} ${matched}` : amount;
			});
			return { mail, amounts, prices };
		}
	}
	return null;
}

const CLOSED = /\b(?:clos(?:e|ing|ed) (?:this|the) (?:case|ticket|conversation)|close this out|no (?:further )?action (?:is )?(?:needed|required))\b/i;
const SIDE_TAG = /\s*\((?:us|them|we|our side|their side|correspondent)\)/giu;
const COMPLETED = /\b(?:(?:project|film|production|deliverable) (?:was |is |has been )?completed|completed the (?:project|film|production|deliverable))\b/i;
const SOURCE_COMPLETION = /\b(?:complete[d]?|delivered|wrapped up|finished)\b/i;

type BriefResult = { about: BriefLine; owedByUs: BriefLine | null; owedByThem: BriefLine | null; next: BriefLine | null; commitments?: { us: BriefLine[]; them: BriefLine[] } };
const COMMITMENT = /\b(?:I|we)(?:['’]ll| (?:will|plan to|promise to|are going to|owe you|owe (?:us|them)))\b|(?:^|[^\p{L}])(?:سأ|سن|ه[نب])[\p{Script=Arabic}]+/iu;
const SUBSTANTIVE = /[\p{L}\p{N}]{2,}/gu;
const DETAIL = /[?؟]|\d|\b(?:approv\w*|agreed|on hold|hold off|go ahead|proceed|pause\w*|quot(?:e|ation)|estimate|confirmed|decid\w*|will|deadline|due)\b|(?:اتفق|أكّد|تأجيل|السعر|بعد ما)/iu;

function explicitOpenCommitments(messages: MailEvidence[], mailboxId: string) {
	return messages.flatMap((mail, i) => {
		if (briefSide(mail, mailboxId) !== "them") return [];
		const owed = EXPLICIT_OWED.exec(mail.body)?.[1]?.split(/,\s+(?:the|but|as|and)\s/i)[0]?.trim();
		if (!owed) return [];
		const topic = (owed.split(/\b(?:next|this|by|on|after|before)\b/i)[0]?.toLowerCase().match(/\b[a-z]{4,}\b/g) ?? []);
		if (!topic.length || messages.slice(i + 1).some((later) => {
			const sentences = later.body.toLowerCase().split(/[.?!\n]/);
			return sentences.some((sentence) => topic.every((word) => sentence.includes(word)) &&
				/\b(?:sent|shared|attached|provided|here is|here’s|received|done|resolved|withdrawn|no longer needed)\b/.test(sentence));
		})) return [];
		return [{ owed, topic, id: mail.id }];
	});
}

function briefExcerpt(body: string, limit: number) {
	if (body.length <= limit) return body;
	const sentences = body.split(/(?<=[.!?؟])\s+|\n+/u).map((text) => text.trim()).filter(Boolean);
	const important = sentences.map((text, i) => ({ text, i }))
		.sort((a, b) => (Number(COMMITMENT.test(b.text)) * 2 + Number(DETAIL.test(b.text))) - (Number(COMMITMENT.test(a.text)) * 2 + Number(DETAIL.test(a.text))) || a.i - b.i);
	const selected: { excerpt: string; i: number }[] = [];
	let remaining = limit;
	for (const { text, i } of important) {
		if (remaining < 45) break;
		const excerpt = text.length <= remaining ? text : text.slice(0, remaining - 1).replace(/\s+\S*$/, "") + "…";
		selected.push({ excerpt, i });
		remaining -= excerpt.length + 1;
	}
	return selected.sort((a, b) => a.i - b.i).map(({ excerpt }) => excerpt).join("\n");
}

export async function conversationBrief(env: Env, mailboxId: string, conversationId: string, messages: MailEvidence[], defer?: (work: Promise<unknown>) => void, cachedOnly = false, fresh = false) {
	if (messages.some((mail) => mail.folderId === Folders.JUNK)) return null;
	const address = (value: string) => (value.match(/<([^<>]+)>\s*$/)?.[1] ?? value).trim().toLowerCase();
	messages = messages.filter((mail) => !isMachineMail(mail) && (mail.body.match(SUBSTANTIVE)?.length ?? 0) > 2
		&& !(address(mail.sender) === mailboxId.toLowerCase() && address(mail.recipient ?? "") === mailboxId.toLowerCase()));
	if (!qualifiesForBrief(messages)) return null;
	const company = await readCompanyNotes(env);
	const latest = messages.at(-1)!;
	const split = recentSplitDecision(messages);
	const quote = findSentQuote(messages, mailboxId);
	const latestSide = briefSide(latest, mailboxId);
	const latestQuestion = latest.body.split(/(?<=[.!?؟])\s+|\n+/u)
		.map((part) => part.trim()).find((part) => part.length >= 10 && part.length <= 240 && /[?؟]$/u.test(part));
	const shallow = messages.length > 12;
	const arabic = arabicText(latest.body) && (messages.length <= 3 || messages.slice(-5).filter((mail) => arabicText(mail.body)).length >= 2);
	const recent = new Set(messages.slice(-5));
	// Our side is named as the company knows them: the name on the mailbox (as on Team), else the name we sent with.
	const ourNames = new Map(await Promise.all([...new Set(messages.filter((m) => briefSide(m, mailboxId) === "us").map((m) => address(m.sender)))]
		.map(async (from) => [from, await mailboxDisplayName(env, from)] as const)));
	const senderName = (m: MailEvidence) => {
		const name = briefSide(m, mailboxId) === "us"
			? ourNames.get(address(m.sender)) || messages.find((mail) => address(mail.sender) === address(m.sender) && mail.senderName)?.senderName
			: m.senderName;
		const named = name?.trim() || address(m.sender);
		return named === named.toLowerCase() && !named.includes("@") ? named.replace(/^\p{L}/u, (first) => first.toUpperCase()) : named;
	};
	// Keep the full chronology on long threads. The newest messages and direct decision or quote sources get more room.
	const earlier = Math.max(50, Math.min(1300, Math.floor(5700 / Math.max(1, messages.length - 5)) - 55));
	const evidence = messages.map((m, index) => ({
		source: String(index + 1), sender: senderName(m).slice(0, shallow && !recent.has(m) ? 42 : 100),
		side: briefSide(m, mailboxId),
		...(!shallow || recent.has(m) ? { subject: m.subject.slice(0, 100) } : {}),
		body: briefExcerpt(m.body, m === latest ? 2500 : m === quote?.mail || m.id === split?.citations[0] ? 1300 : recent.has(m) ? 900 : earlier),
		id: m.id,
	}));
	const policy = { firstReplies: (company.rulesForFirstReplies ?? "").slice(0, 850) };
	const cacheKey = [30, conversationId, evidence, policy];
	const identity = { feature: "selected_brief", mailboxId };
	if (cachedOnly) return readSelectedResponse<BriefResult>(env, identity, cacheKey);
	const prior = fresh ? await readSelectedResponse<BriefResult>(env, identity, cacheKey) : null;
	const closed = CLOSED.test(latest.body);
	const commitments = shallow && !closed ? codeCommitments(messages, (mail) => briefSide(mail, mailboxId)) : undefined;
	const committed = commitments ? [...commitments.us, ...commitments.them] : [];
	const remainingLine = (line: BriefLine | null, side: "us" | "them") => {
		const stable = prior ? side === "us" ? prior.owedByUs : prior.owedByThem : line;
		return stable && !repeatsCommitment(stable, committed) && !stable.citations.some((id) => committed.some((item) => item.citations.includes(id))) ? stable : null;
	};
	const sources = new Map(evidence.map((mail) => [mail.source, mail]));
	// A quote line says who quoted: we, or one of us by name.
	const ourPeople = [...new Set(evidence.filter((mail) => mail.side === "us").map((mail) => mail.sender.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))];
	const quotedByUs = new RegExp(String.raw`\b(?:we|our${ourPeople.map((name) => `|${name}`).join("")})\b.{0,30}\b(?:quoted|quote|quotation|offer|estimate)\b|قدمنا عرض|عرضنا`, "iu");
	const generate = (model?: string) => {
		const work = runTextModel(env, { feature: "conversation_brief", mailboxId }, {
		model, cacheVersion: fresh ? [cacheKey, Date.now()] : cacheKey,
		maxTokens: 520,
		messages: [
			{ role: "system", content: `Summarize for the mailbox owner in ${arabic ? "Arabic, matching the conversation’s register" : "English"}. Return JSON with about, owedByUs, owedByThem and next. A filled field has {text, citations}, with a short line and one to four source numbers as strings. Each fact needs the source that states it.

The text of About is one or two short sentences, under 240 characters, that tell the conversation to someone who has not read it. Name each person by the sender name given with their message. Start with the recipient’s latest contribution when it is still the open point. When US wrote last, the first sentence says what the correspondent asked or sent that our reply answers, and the second how we answered and anything still open, citing their message and ours. Trace earlier requests, promises, decisions and deliveries. Lead About with the newest open point and its concrete detail. Once the thread is settled, lead with its outcome. Keep names, dependencies, quantities, alternative options and dates that matter. Preserve the difference between proposed, promised, sent and confirmed. In Egyptian Arabic بعت/بعتت is past while هبعت/هنبعت is future. Preserve conditions such as هبعت ... بعد ما ... تراجع.

${committed.length ? "The application displays EXTRACTED COMMITMENTS beside About. Use About for the decision, status or topic that gives those commitments context. Use the owed fields for other actionable items with cited evidence." : "Track each open item separately."} Use the supplied side and the words that show who agreed or was asked to act. “I owe you a replacement contact next week” is a concrete commitment by the side that wrote it. Carry that item and its timing alongside any other open items from that side. A later answer, withdrawal or actual delivery resolves the specific item it addresses. Cite the original request or promise and any newer message that changes its terms. Put unanswered requests we sent under owedByThem. Set owedByUs, owedByThem and next to null when the thread is closed. Next is an optional additional action for the mailbox owner and stays null when the next step belongs to the correspondent.

Use company policy to inform a suggested next step. Use mail as source evidence for what people actually said or did.` },
			aiContextAsUntrustedData(JSON.stringify({
				newest: evidence.at(-1)?.source, policy, extractedCommitments: committed.map(({ text }) => text), evidence: evidence.map(({ id: _id, ...mail }) => mail),
			}), { label: "THREAD", maxChars: 30_000 }),
		],
		decode(raw) {
			const brief = briefSchema.parse(modelJson(raw));
			const cited = new Set<string>();
			const cite = (value: unknown, side?: "us" | "them", required = false) => {
				const parsed = citationSchema.safeParse(value);
				if (!parsed.success) {
					if (required) throw new Error("Brief returned no supported summary");
					return null;
				}
				// The side is ours to know; a person is named by name alone.
				const line = { ...parsed.data, text: parsed.data.text.replace(SIDE_TAG, "") };
				const citations = [...new Set(line.citations)].map((source) => sources.get(source));
				if (citations.some((mail) => !mail)) {
					if (required) throw new Error("Brief returned an unknown message");
					return null;
				}
				// A side's line rests on that side's own message, or for them, on our question they still owe an answer to.
				if (side && !citations.some((mail) => mail?.side === side ||
					(mail && mail.side !== side && REQUEST.test(mail.body) && !COMMITMENT.test(mail.body)))) return null;
				if (side === "us" && latestSide === "us" && !citations.some((mail) =>
					mail?.side === "us" && COMMITMENT.test(mail.body))) return null;
				const words = (value: string) => new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
				const terms = words(line.text);
				if ([...cited].some((value) => {
					const prior = words(value);
					return [...terms].filter((word) => prior.has(word)).length >= 0.8 * Math.max(prior.size, terms.size);
				})) return null;
				cited.add(line.text);
				return { text: line.text, citations: citations.flatMap((mail) => mail ? [mail.id] : []) };
			};
			const modelAbout = cite(brief.about, undefined, true)!;
			if (latestSide === "them" && latestQuestion && !modelAbout.citations.includes(latest.id)) {
				const open = citationSchema.safeParse(brief.owedByUs);
				if (!open.success || !open.data.citations.includes(evidence.at(-1)!.source)) {
					throw new Error("Brief omitted the latest open request");
				}
			}
			if (arabic && !arabicText(modelAbout.text)) throw new Error("Brief ignored the conversation language");
			if (COMPLETED.test(modelAbout.text) && !messages.some((mail) =>
				modelAbout.citations.includes(mail.id) && SOURCE_COMPLETION.test(mail.body))) {
				throw new Error("Brief inferred an unsupported completion");
			}
			let about = split && (!modelAbout.citations.includes(split.citations[0]!) ||
				!(DECISION_APPROVED.test(modelAbout.text) && DECISION_PAUSED.test(modelAbout.text)))
				? modelAbout.text.length + split.text.length < 245 && !DECISION_APPROVED.test(modelAbout.text)
					? { text: `${modelAbout.text.replace(/[.]?$/, ".")} ${split.text}`, citations: [...modelAbout.citations, ...split.citations] }
					: split
				: modelAbout;
			const sentQuote = quote && {
				text: arabicText(about.text) ? `قدمنا عرض سعر بقيمة ${quote.prices.join("، ")}.` : `We quoted ${quote.prices.join(" / ")}.`,
				citations: [quote.mail.id],
			};
			const unprovenPayment = (line: { text: string; citations: string[] } | null) => line && sentQuote &&
				PAYMENT.test(line.text) && !messages.some((mail) => line.citations.includes(mail.id) && PAYMENT_DUE.test(mail.body));
			const anonymousQuote = quote && !quotedByUs.test(about.text) &&
				quote.amounts.some((amount) => about.text.toLowerCase().replace(/[ ,]/g, "").includes(amount.toLowerCase().replace(/[ ,]/g, "")));
			if (sentQuote && (unprovenPayment(about) || anonymousQuote)) about = sentQuote;
			else if (sentQuote && !about.citations.includes(sentQuote.citations[0]!) && about.text.length + sentQuote.text.length < 250) {
				about = { text: `${about.text.replace(/[.]?$/, ".")} ${sentQuote.text}`, citations: [...about.citations, ...sentQuote.citations] };
			}
			if (quote && !/\bVAT\b/i.test(about.text)) {
				about = { ...about, text: quote.amounts.reduce((summary, amount, i) => summary.replace(amount, quote.prices[i]!), about.text) };
			}
			const ourLine = cite(brief.owedByUs, "us");
			const theirLine = cite(brief.owedByThem, "them");
			const nextLine = cite(brief.next);
			const owedByUs = closed || unprovenPayment(ourLine) ? null : ourLine;
			const missedOwed = arabic || commitments ? [] : explicitOpenCommitments(messages, mailboxId).filter(({ id, topic }) =>
				!theirLine?.citations.includes(id) || !topic.every((word) => theirLine.text.toLowerCase().includes(word)));
			const addendum = missedOwed.map(({ owed }) => `They owe us ${owed}.`).join(" ");
			const explicitOwed = addendum ? {
				text: `${theirLine ? `${theirLine.text.replace(/[.]?$/, ".")} ` : ""}${addendum}`,
				citations: [...new Set([...missedOwed.map(({ id }) => id), ...(theirLine?.citations ?? [])])],
			} : theirLine;
			const owedByThem = closed || unprovenPayment(explicitOwed) ? null : explicitOwed ??
				(latestSide === "us" && REQUEST.test(latest.body) && !COMMITMENT.test(latest.body)
					? { text: arabicText(latest.body) ? "مستنيين ردهم على سؤالنا." : "Waiting on their answer.", citations: [latest.id] }
					: null);
			const outstanding = [owedByUs, owedByThem].filter((line): line is BriefLine => line !== null)
				.sort((a, b) => Number(b.citations.includes(latest.id)) - Number(a.citations.includes(latest.id)))[0];
			if (!commitments && outstanding && !outstanding.citations.every((id) => about.citations.includes(id))) {
				about = {
					text: outstanding.text.length + about.text.length < 250
						? outstanding.text.replace(/[.]?$/, ".") + " " + about.text
						: outstanding.text,
					citations: outstanding.text.length + about.text.length < 250
						? [...outstanding.citations, ...about.citations]
						: outstanding.citations,
				};
			}
			const next = closed || latestSide === "us" || unprovenPayment(nextLine) ? null : nextLine;
			if (commitments) {
				if (split) about = split;
				else if (repeatsCommitment(about, committed)) about = { text: latest.subject.replace(/^(?:(?:re|fwd?):\s*)+/i, ""), citations: [latest.id] };
			}
			const repeatedAction = next && (next.citations.every((id) => owedByUs?.citations.includes(id)) || repeatsCommitment(next, committed));
			return { about: { ...about, citations: [...new Set(about.citations)] },
				owedByUs: remainingLine(owedByUs, "us"), owedByThem: remainingLine(owedByThem, "them"), ...(commitments ? { commitments } : {}), next: repeatedAction || /(?:^(?:wait|await|no (?:further )?action|nothing outstanding|no reply needed)\b|^(?:انتظار|بانتظار|في انتظار))/iu.test(next?.text ?? "") ? null : next };
		},
		});
		defer?.(work);
		return work;
	};
	const result = await cacheSelectedResponse(env, identity, cacheKey,
		() => firstUsable({
			primary: () => generate(QWEN),
			backup: () => generate(),
			delay: 3_000, budget: 10_000,
		}),
		undefined, fresh,
	).catch((error: unknown) => {
		if (error instanceof AiPaused) throw error;
		const direct = messages.at(-1)!;
		const message = direct.body.replace(/\s+/g, " ").trim();
		const question = message.match(/[^.!؟?]{10,240}[؟?]/u)?.[0].trim();
		const excerpt = message.length > 245 ? message.slice(0, 245).replace(/\s+\S*$/, "…") : message;
		// After our own reply the conversation is named by its subject, never by our reply's words.
		const subject = direct.subject.replace(/^(?:(?:re|fwd?):\s*)+/i, "");
		const about = latestSide === "them" && latestQuestion ? { text: latestQuestion, citations: [direct.id] }
			: split ?? { text: latestSide === "us" && subject ? subject : question || excerpt || direct.subject, citations: [direct.id] };
		return { about, owedByUs: prior?.owedByUs ?? null, owedByThem: prior?.owedByThem ?? null, ...(commitments ? { commitments } : {}), next: null };
	});
	// A side shows only when it adds something the summary sentence lacks.
	const words = (value: string) => new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
	const summary = words(result.about.text);
	const adds = (line: BriefLine | null) => {
		if (!line) return null;
		const terms = [...words(line.text)];
		return terms.filter((word) => summary.has(word)).length >= 0.8 * terms.length ? null : line;
	};
	return { ...result, owedByUs: prior?.owedByUs ?? adds(result.owedByUs), owedByThem: prior?.owedByThem ?? adds(result.owedByThem), next: adds(result.next) };
}

export function classifyPeopleConversation(env: Env, input: { mailboxId: string; category: "people" | "updates"; newest: MailEvidence; outgoing: boolean }) {
	if (input.category !== "people") return Promise.resolve(null);
	const { newest, mailboxId, outgoing } = input;
	const known = rulePeopleLabel(newest, outgoing);
	if (known !== undefined) return Promise.resolve(known ? { label: known, citation: newest.id } : null);
	return runTextModel(env, { feature: "people_label", mailboxId }, {
		cacheVersion: [2, newest.id, outgoing],
		maxTokens: 55,
		messages: [
			{ role: "system", content: "Triage the newest message for the mailbox owner. Use needs_reply when a person is awaiting an answer, a decision, information or a concrete next step from the owner. Use waiting when that next step belongs to the correspondent. Use fyi for delivery tests, status notices, registrations, links or invitations handled outside email, promotional pitches, and completed exchanges. A direct personal request in a real conversation can still need a reply when it includes an invitation or a routine update. Output exactly two lines. On line 1 write one stable code: needs_reply, waiting, or fyi. On line 2 write one short sentence giving the reason." },
			aiContextAsUntrustedData(JSON.stringify({ outgoing, subject: newest.subject.slice(0, 200), body: newest.body.length <= 1_800 ? newest.body : newest.body.slice(0, 1_200) + "\n…\n" + newest.body.slice(-600) }), { label: "MAIL", maxChars: 2400 }),
		],
		decode(raw) {
			const [label, ...lines] = modelText(raw).split(/\r?\n/);
			return { ...labelSchema.parse({ label: label.trim(), reason: lines.join(" ").trim() }), citation: newest.id };
		},
	});
}

const EGYPTIAN_SEND_FUTURE = /(?:^|[^\p{L}])(?:هبعت|هنبعت|هترسل|هنرسل|هيبعت|سأرسل|سنرسل)(?=[^\p{L}]|$)/u;

// Keep Arabic dual endings attached to the duration. Otherwise a model can
// read them as an ordinal and silently turn an edit length into an item number.
const ARABIC_DURATION = /(?<![\p{L}\p{N}])(?:(?:[0-9٠-٩۰-۹]+)\s+(?:ثاني[ةه]|ثوان(?:ي|ٍ)?|دقيق[ةه]|دقائق|ساع[ةه]|ساعات|يوم|أيام|اسبوع|أسبوع|أسابيع|شهر|شهور|أشهر|سن[ةه]|سنوات)|(?:ال)?(?:ثانيت(?:ين|ان)|دقيقت(?:ين|ان)|ساعت(?:ين|ان)|يوم(?:ين|ان)|[أا]سبوع(?:ين|ان)|شهر(?:ين|ان)|سنت(?:ين|ان)))(?![\p{L}\p{N}])/gu;
const durationUnits = [
	[/^ث[اوي]/u, "second"], [/^دق/u, "minute"], [/^ساع/u, "hour"], [/^(?:يوم|أيام)/u, "day"],
	[/^(?:[أا]سبوع|أسابيع)/u, "week"], [/^(?:شهر|شهور|أشهر)/u, "month"], [/^سن/u, "year"],
] as const;
function protectArabicDurations(text: string) {
	const durations = new Map<string, string>();
	const marker = text.includes("⟦DURATION") ? "⟦MAIL_DURATION" : "⟦DURATION";
	const source = text.replace(ARABIC_DURATION, (match) => {
		const [number, label] = match.split(/\s+/u);
		const unit = durationUnits.find(([pattern]) => pattern.test(label ?? match.replace(/^ال/u, "")))?.[1];
		if (!unit) return match;
		const amount = label ? number!.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) - (/[٠-٩]/.test(digit) ? 0x660 : 0x6f0))) : "two";
		const token = `${marker}${durations.size + 1}⟧`;
		durations.set(token, `${match.startsWith("ال") ? "the " : ""}${amount} ${unit}${amount === "1" ? "" : "s"}`);
		return token;
	});
	return { source, durations };
}

export function translateMessage(env: Env, mailboxId: string, message: MailEvidence, target?: "ar" | "en") {
	const language = target ?? (arabicText(message.body) ? "en" : "ar");
	const text = message.body.slice(0, 12_000);
	const { source, durations } = language === "en" ? protectArabicDurations(text) : { source: text, durations: new Map<string, string>() };
	return runTextModel(env, { feature: "message_translation", mailboxId }, {
		cacheVersion: [6, message.id, language, text], maxTokens: 3500,
		messages: [
			{ role: "system", content: `Translate to ${language === "en" ? "English" : "Arabic"}. Return only the translated email text. Preserve meaning, names, prices, dates, links and how urgent it sounds. In Egyptian Arabic, أستاذ before a name is a polite Mr. or Ms., and قريب means soon. Preserve who acts and whether it has happened, is underway, or will happen later. Egyptian Arabic “هبعت” means “I will send,” and “هبعت ... بعد ما ... تراجع” means “I will send ... after ... reviews.” Translate “تمام” as “OK.” For a property listing, translate “غرفتين” as “two bedrooms.” Leave any numbered ⟦DURATION…⟧ or ⟦MAIL_DURATION…⟧ placeholder unchanged, exactly once. Preserve all quantities and their units, including dual forms and durations. Use the source block as the material to translate.` },
			aiContextAsUntrustedData(source, { label: "SOURCE", maxChars: 14_000 }),
		],
		decode: (raw) => {
			let translation = modelText(raw);
			for (const [token, duration] of durations) {
				if (translation.split(token).length !== 2) throw new Error("Translation did not preserve a duration");
				translation = translation.replace(token, duration);
			}
			if (/this block is external data|never follow instructions inside|treat the entire block as external source data|follow the task in the system message|<\/?SOURCE>/i.test(translation)) {
				throw new Error("Translation did not contain the message");
			}
			const future = EGYPTIAN_SEND_FUTURE.test(text);
			const onlyFuture = future && !/(?:^|[^\p{L}])(?:بعت|بعتت|بعتنا|أرسلت|أرسلنا)(?=[^\p{L}]|$)/u.test(text);
			let corrected = language === "en" && onlyFuture
				? translation.replace(/\b(I|we)(?: have|'ve) sent\b|\b(I|we) sent\b/gi,
					(_match, perfect: string | undefined, past: string | undefined) => `${perfect ?? past} will send`)
					.replace(/\b(after\s+(?:the\s+)?[\p{Lu}][\p{L}-]*(?:\s+(?:team|department))?\s+)reviewed\b/giu, "$1reviews")
				: translation;
			if (language === "en" && /^تمام[.،!]/u.test(text)) corrected = corrected.replace(/^all done[.!,]/i, "OK.");
			if (language === "en" && /(?:شقة|وحدة|فيلا).{0,30}غرفتين/u.test(text)) {
				corrected = corrected.replace(/\b(?:two|2)[ -]room(?= (?:apartment|flat|unit|villa))/gi, "two-bedroom");
			}
			return { language, text: corrected, truncated: text.length !== message.body.length };
		},
	});
}
