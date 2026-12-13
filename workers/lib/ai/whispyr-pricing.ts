const tiers = [
	{ min: 1, max: 9, rate: 250 },
	{ min: 10, max: 19, rate: 235 },
	{ min: 20, max: 59, rate: 220 },
	{ min: 60, max: Infinity, rate: 200 },
];
const growthEgp = 80;
const savings = { semiAnnual: 5, annual: 10 };
const uae = { growth: 12, intelligence: 35, intelligence60: 28 };

export const WHISPYR_PRICE_BOOK = `Price book, per user per month. Egypt: Growth is ${growthEgp} EGP at every team size and term. Quarterly Intelligence is ${tiers.map(({ min, max, rate }) => `${rate} EGP for ${Number.isFinite(max) ? `${min}–${max}` : `${min}+`} seats`).join(", ")}. For Intelligence, subtract ${savings.semiAnnual} EGP per seat per month on the semi-annual term or ${savings.annual} EGP on the annual term. UAE published rates: Growth ${uae.growth} AED, Intelligence ${uae.intelligence} AED for 1–9 seats and ${uae.intelligence60} AED for 60+ seats.`;

export function whispyrQuarterlyQuote(facts: string, mail: string, arabic = false) {
	if (!facts.includes(WHISPYR_PRICE_BOOK) || !/\b(?:pric\w*|cost|quot\w*|rates?|bill\w*|plans?)\b|(?:السعر|الاسعار|الأسعار|التكلفة)/iu.test(mail)) return undefined;
	if (/\b(?:UAE|Dubai|Emirates|AED)\b|(?:الإمارات|دبي)/iu.test(mail)) return undefined;
	const normalized = mail.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) - (/[٠-٩]/.test(digit) ? 0x660 : 0x6f0)));
	const counts = [...new Set([...normalized.matchAll(/\b([1-9]\d{0,3})[ -]*(?:seats?|users?|agents?|people)\b|([1-9]\d{0,3})\s*(?:مستخدم(?:ين)?|موظف(?:ين)?|عضو|مقعد)/giu)]
		.map((match) => Number(match[1] ?? match[2])))];
	if (counts.length !== 1) return undefined;
	const [count] = counts as [number];
	const rate = tiers.find(({ min, max }) => count >= min && count <= max)!.rate;
	if (arabic) return `أسعار مصر لـ ${count} مستخدمين لمدة 3 شهور. Growth بسعر ${growthEgp} جنيه للمستخدم في الشهر وإجمالي ${growthEgp * count * 3} جنيه للربع. Intelligence بسعر ${rate} جنيه للمستخدم في الشهر وإجمالي ${rate * count * 3} جنيه للربع.`;
	return `Egypt, ${count} seats for three months: Growth ${growthEgp} EGP per user per month, ${growthEgp * count * 3} EGP total per quarter. Intelligence ${rate} EGP per user per month, ${rate * count * 3} EGP total per quarter.`;
}
