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
