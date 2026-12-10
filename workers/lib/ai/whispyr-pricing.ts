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

const PRICE_QUESTION = /\b(?:per[- ]seat|per (?:user|person|agent)|pric(?:e|es|ing)|cost|rate|license|licence|quote)\b|(?:السعر|الأسعار|بكام|التكلفة|سعر)/iu;
const SEATS = /\b(?:team of|team size\s*[:=])\s*(\d{1,5})\b|\b(\d{1,5})(?:\s*[-–]\s*|\s+)(?:users?|seats?|agents?|people|staff|person)\b|(?:فريق من|عندنا|معانا)\s*(\d{1,5})|\b(\d{1,5})\s*(?:مستخدم|مندوب|موظف|أفراد)/iu;

export function whispyrQuote(companyFacts: string, inbound: string) {
	if (!companyFacts.includes(WHISPYR_PRICE_BOOK) || !PRICE_QUESTION.test(inbound)) return null;
	const western = inbound.replace(/[٠-٩۰-۹]/g, (digit) => String(digit.charCodeAt(0) % 16));
	const match = SEATS.exec(western);
	const seats = Number(match?.slice(1).find(Boolean));
	if (!Number.isSafeInteger(seats) || seats < 1) return null;
	const inUae = /\b(?:AED|UAE|Dubai|Abu Dhabi|Sharjah|Emirates)\b|(?:درهم|الإمارات|دبي|أبو ظبي)/iu.test(inbound);
	const currency = inUae ? "AED" : "EGP";
	const growth = inUae ? uae.growth : growthEgp;
	const intelligence = inUae ? seats < 10 ? uae.intelligence : seats >= 60 ? uae.intelligence60 : null :
		tiers.find(({ min, max }) => seats >= min && seats <= max)!.rate;
	const annual = intelligence !== null && !inUae ? intelligence - savings.annual : null;
	const semiAnnual = intelligence !== null && !inUae ? intelligence - savings.semiAnnual : null;
	const quarter = (rate: number) => rate * seats * 3;
	const amounts = [growth, quarter(growth), ...(intelligence === null ? [] : [intelligence, quarter(intelligence)]),
		...(annual === null || semiAnnual === null ? [] : [annual, semiAnnual])];
	const evidence = [
		`For ${seats} seats, Growth is ${growth} ${currency} per user per month (${quarter(growth)} ${currency} per quarter).`,
		intelligence === null ? "For this team size, offer to confirm the applicable published Intelligence price."
			: `For ${seats} seats, Intelligence is ${intelligence} ${currency} per user per month on quarterly billing (${quarter(intelligence)} ${currency} per quarter).`,
		...(annual === null || semiAnnual === null ? [] : [`Intelligence is ${semiAnnual} EGP per user per month on a semi-annual term and ${annual} EGP per user per month on an annual term.`]),
	].join(" ");
	return { seats, currency, growth, intelligence, annual, semiAnnual, amounts, evidence, quarter };
}
