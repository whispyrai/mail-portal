import type { DraftLanguage } from "./draft-language.ts";

// Limiting the grammar keeps a request or courtesy from carrying a second,
// unverified proposition. Topics are common nouns, never arbitrary mail text.
const topic = "(?:the |your |some |a )?(?:details|request|questions?|feedback|update|message|email|note|interest|information|context|clarification|timeline|availability|team size|use case|requirements|brief|project|proposal|budget(?: range)?|pricing|account details|error message|screenshot|file|attachment|options|next steps|process|application|invitation|offer|idea|introduction|(?:creative |campaign )briefs?|briefs|agreement|files|submission|collaboration|work|partnership|platform|listing|unit|property|location|preferred areas?|move-in date|price range|payment plan|brochure|price list|floor plans?|materials|links?)";
const topics = `${topic}(?:(?: and |, )${topic}){0,3}`;
const acknowledgementTopic = "(?:the |your )?(?:details|request|questions?|feedback|update|message|email|note|interest|information|context|clarification|invitation|offer|idea|help|time)";
const arTopic = "(?:التفاصيل|المعلومات|السؤال|الأسئلة|الرسالة|الإيميل|التوضيح|التحديث|المساعدة|الاهتمام|العرض|الدعوة|الاقتراح|الملف|المرفقات|المشروع|الفكرة|المطلوب|الميزانية|الأسعار|المواعيد|الوقت المناسب|الوحدة|المنطقة|الخطوات|بيانات الحساب|عدد المستخدمين|عدد أفراد الفريق|نطاق الميزانية|ميعاد مناسب|تفاصيل أكتر|تفاصيل إضافية)";
const arTopics = `${arTopic}(?: و${arTopic}){0,2}`;
const pattern = (source: string) => new RegExp(`^(?:${source})$`, "iu");

const conversational = {
	English: {
		acknowledgement: pattern(`(?:thanks|thank you)(?: (?:very much|so much))?(?: for (?:getting in touch|reaching out|getting back to (?:us|me)|following up|taking the time to write|letting (?:us|me) know|inviting (?:us|me)|(?:sending|sharing) (?:this|it)|(?:sending|sharing|clarifying|explaining) ${acknowledgementTopic}|${acknowledgementTopic}))?|(?:we|i) appreciate (?:you reaching out|you getting in touch|${acknowledgementTopic})|good to hear from you|understood|that helps|i appreciate it|much appreciated|thanks for thinking of (?:me|us)`),
		question: pattern(`(?:could|can|would) you (?:please )?(?:share|send|confirm|clarify|provide|forward|specify|outline) (?:us |me )?(?:a little more about )?${topics}|(?:could|can) you tell (?:us|me) (?:a bit |a little )?more(?: about ${topic}| about your setup)?|(?:could|can) you let (?:us|me) know (?:what works for you|when you(?:'re| are) available|your availability|what you have in mind)|what (?:time|day) works(?: best)? for you|when would (?:you be available|be a good time to talk)|how many (?:people|users|seats|team members) (?:would need access|do you need|are on your team)|what(?:'s| is) your (?:budget(?: range)?|timeline|preferred move-in date)|what (?:would you suggest|are the next steps)|is there anything else (?:you need|we should provide)|are you still interested`),
		pleasantry: pattern(`(?:i |we )?hope (?:you(?:'re| are) (?:doing well|well)|all is well)|(?:looking|i look|we look) forward to (?:hearing from you|speaking with you|your reply)|have a (?:good|great|lovely) day|thanks again|(?:i|we) thought this might be useful(?: for your team)?|(?:i|we) wanted to share something that might be useful`),
	},
	Arabic: {
		acknowledgement: pattern(`(?:شكرا[ً]?|أشكرك|نشكرك)(?: (?:جدا[ً]?|جزيل الشكر))?(?: (?:على|لـ?) ?(?:إرسال |مشاركة |توضيح )?(?:التفاصيل|المعلومات|السؤال|الأسئلة|الرسالة|الإيميل|التوضيح|التحديث|المساعدة|الاهتمام|العرض|الدعوة|الاقتراح)| (?:على|لـ?) ?(?:تواصلك|رسالتك|ردك|اهتمامك|وقتك|مساعدتك|متابعتك))?|(?:تمام|وصلت الفكرة|واضح)`),
		question: pattern(`(?:ممكن|هل ممكن|هل يمكنك|هل تقدر) (?:تبعت(?:لنا|لي)?|ترسل|تشارك(?:نا|ني)?|توضح(?:لنا|لي)?|تأكد(?:لنا|لي)?|تحدد|تقول(?:لنا|لي)) ${arTopics}|(?:كام|كم) (?:شخص|مستخدم) (?:هيحتاج يستخدم النظام|في الفريق|هيستخدم النظام)|إيه (?:الميزانية|الوقت المناسب ليك|الموعد المناسب ليك)|إمتى يناسبك نتكلم`),
		pleasantry: pattern(`(?:أتمنى|نتمنى) (?:لك يوما[ً]? سعيدا[ً]?|تكون بخير)|(?:في انتظار ردك|بانتظار ردك|شكرا[ً]? مرة تانية|حبيت أشارك (?:معاك|معاكم) حاجة ممكن تفيد(?:ك|كم))`),
	},
} as const;

const offerForms = [
	{
		policy: /\b(?:discuss an introduction|discuss a time to talk|offer a quick walkthrough)\b/iu,
		English: pattern("(?:(?:i|we)(?:'d be| would be| am| are) happy to|happy to) (?:discuss (?:a possible collaboration|an introduction|the project)|talk through (?:the details|your requirements))"),
		Arabic: pattern("(?:ممكن|يسعدنا|يسعدني) (?:نتكلم عن التعاون|نتكلم عن التفاصيل)"),
	},
	{
		policy: /\b(?:offer|discuss|arrange|suggest)\b[^.!?\n]{0,80}\b(?:walkthrough|demo|time to talk|call)\b/iu,
		English: pattern("(?:(?:i|we)(?:'d be| would be| am| are) happy to|happy to|(?:i|we) can|let(?:'s| us)) (?:walk you through (?:it|the platform)|(?:set up|arrange|schedule) a (?:quick |short )?(?:call|walkthrough|demo)|talk (?:through|about) (?:the details|your requirements|the brief|your project))"),
		Arabic: pattern("(?:ممكن|يسعدنا|يسعدني|نقدر) (?:نرتب|أرتب|نعمل|أعمل) (?:مكالمة|عرض سريع|ديمو)"),
	},
	{
		policy: /\b(?:offer WhatsApp|check(?:ing)? inventory|verify against live inventory)\b/iu,
		English: pattern("(?:(?:i|we)(?:'d be| would be| am| are) happy to|happy to|(?:i|we) can) (?:help (?:you )?check (?:availability|the options)|check (?:availability|the options)|(?:chat|continue) on WhatsApp)"),
		Arabic: pattern("(?:ممكن|نقدر|يسعدنا) (?:نكمل على واتساب|نراجع الوحدات المتاحة|نتأكد من التوفر)"),
	},
];

export type ProseKind = "question" | "acknowledgement" | "next_step" | "pleasantry";

export function validDraftProse(kind: ProseKind, text: string, language: DraftLanguage, policy: string, pastOffer: boolean) {
	if (language !== "English" && language !== "Arabic") return false;
	if (kind === "question" ? !/[?؟]$/u.test(text) : /[?؟]$/u.test(text)) return false;
	const sentence = text.replace(/[.!?؟]$/u, "").replace(/’/gu, "'");
	if (kind === "next_step") {
		return offerForms.some((offer) => (pastOffer || offer.policy.test(policy)) && offer[language].test(sentence));
	}
	return conversational[language][kind].test(sentence);
}

export function isCommitment(text: string) {
	return /^(?:(?:i|we)(?:['’]ll| (?:will|commit to|promise to|plan to|are going to|am going to))\s|our team will\s|(?:سوف|سنرسل|سأرسل|سنتواصل|سأتواصل|هنبعت|هبعت)(?:\s|$))/iu.test(text);
}

export function promisesNextAction(text: string) {
	return /^(?:(?:i|we)(?:['’]ll| (?:will|plan to|promise to|are going to|am going to)) |our team will )(?:send|share|deliver|provide|attach|confirm|schedule|check|review|prepare|follow up|call|reply|update)\b|^(?:سأرسل|سنرسل|هبعت|هنبعت|هأكد|هنأكد|سأتواصل|سنتواصل)(?:\s|$)/iu.test(text);
}

export function reusableSentFact(text: string) {
	// Generic present-tense capabilities only. Prices, dates, past work and
	// promises belong to their original conversation or the active notes.
	if (/\b[A-Z][a-z]+/u.test(text.slice(1))) return false;
	if (/[\p{N}\p{Sc}@:/<>{}!?؟"“”]|\b(?:each|every|all|always|never|free|unlimited|prices?|EGP|USD|AED|fees?|commission|trial|contract|today|tomorrow|week|month|year)\b|(?:مجانا|مجاناً|سعر|اليوم|بكرة|الاسبوع|الشهر|السنة)/iu.test(text)) return false;
	return /^(?:you can (?:use|find|see|check|view|manage|track|assign|list|compare|choose|export|import|add|edit) |(?:it|the system|the integration|the inquiry|the enquiry) (?:does(?: not|n[’']t)|can(?:not|[’']t)?) (?:match|create|route|assign|update|keep|send|sync|use) |(?:تقدر|يمكنك) (?:تستخدم|تلاقي|تشوف|تضيف|تراجع|تتابع|تدير|تسجل|تقارن) )/iu.test(text);
}
