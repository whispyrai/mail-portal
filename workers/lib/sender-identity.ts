export const FREE_MAIL = /^(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|proton(?:mail)?)\.(?:com|me)$/;

const KNOWN_COMPANIES: Record<string, string> = {
	"ottomans.ae": "Ottomans", "ottomansuae.com": "Ottomans", "ottomans-uae.com": "Ottomans",
	"rockyrealestate.com": "Rocky Real Estate", "openrouter.ai": "OpenRouter",
	"facebookmail.com": "Meta", "facebook.com": "Meta", "meta.com": "Meta", "metamail.com": "Meta",
	"whatsapp.com": "WhatsApp", "whatsapp.net": "WhatsApp",
	"google.com": "Google", "apple.com": "Apple", "tiktok.com": "TikTok",
	"stripe.com": "Stripe", "amazon.com": "Amazon", "github.com": "GitHub",
	"cloudflare.com": "Cloudflare", "anthropic.com": "Anthropic", "openai.com": "OpenAI",
	"whispyrcrm.com": "Whispyr CRM", "whispyrai.com": "Whispyr AI",
	"wiserchat.com": "WiserChat", "wiserchat.ai": "WiserChat", "cityscapeglobal.com": "Cityscape Global",
	"upstash.com": "Upstash", "grafana.com": "Grafana Labs", "grafana.net": "Grafana Labs", "axiom.co": "Axiom",
	"wispr.ai": "Wispr Flow", "linkedin.com": "LinkedIn", "cairoict.com": "Cairo ICT",
	"informamiddleeast.com": "Informa Middle East", "upvote.network": "Upvote Network",
	"breadfast.com": "Breadfast", "mit.edu": "MIT", "homebakery.ae": "Home Bakery",
	"1moreadv.com": "One More", "elgounafilmfestival.com": "El Gouna Film Festival",
	"venflare.com": "TicketEgypt", "eventival.com": "Eventival", "tatweermisr.com": "Tatweer Misr",
	"marquista.co": "Marquista", "1997visuals.com": "1997Visuals", "forbesmiddleeast.com": "Forbes Middle East",
	"posthog.com": "PostHog", "vercel.com": "Vercel", "supabase.com": "Supabase",
};

const ORGANIZATION = /\b(?:company|group|properties|real estate|holdings|studio|studios|ltd|llc|inc|llp|communications|capital|bank|university|agency|foundation)\b|(?:شركة|مؤسسة|مجموعة)/iu;
const ROLE = /\b(?:director|manager|officer|broker|founder|CEO|CTO|CFO|COO|president|consultant|executive|producer|coordinator|engineer|specialist|partner|assistant|head of)\b|(?:مدير|رئيس|مؤسس|مستشار)/iu;
const FOOTER = /^(?:best(?: regards)?|kind regards|warm regards|regards|cheers|thanks(?: again)?|thank you|sincerely|مع التحية|تحياتي|شكرا|شكراً|--)[,،.! ]*$/imu;

export function knownCompany(domain: string) {
	const entry = Object.keys(KNOWN_COMPANIES).find((key) => domain === key || domain.endsWith("." + key));
	return entry ? KNOWN_COMPANIES[entry]! : null;
}

export function senderIdentity(domain: string, displayName: string | undefined, body: string) {
	const display = displayName?.trim().replace(/^"|"$/g, "") ?? "";
	const closing = FOOTER.exec(body);
	const lines = closing ? body.slice(closing.index + closing[0].length).trim().split(/\n+/).slice(0, 6) : [];
	const roleLine = lines.find((line) => line.length <= 95 && ROLE.test(line) && !/@|https?:/i.test(line));
	const affiliation = roleLine?.match(/\s+(?:at|@)\s+([^@]{2,75})\s*$/i);
	const role = (affiliation ? roleLine?.slice(0, affiliation.index) : roleLine)?.trim() ?? null;
	const separator = /^(.+?)\s+[|–—]\s+([^@]{2,75})$/u.exec(display);
	const department = /^(?:partnerships|sales|support|marketing|finance|customer care|operations|admin|team)\b/i;
	const explicit = display.match(/\s+(?:at|from|via)\s+([^@]{2,75})\s*$/iu)?.[1]?.trim()
		?? (separator ? department.test(separator[2]!) ? separator[1]!.trim() : separator[2]!.trim() : null);
	const signature = lines.find((line) => !/©|copyright/i.test(line) && line.length >= 2 && line.length <= 80 && ORGANIZATION.test(line) && !ROLE.test(line) && !/@|https?:/i.test(line));
	const introduced = /\b(?:I(?:['’]m| am) reaching out from|I(?:['’]m| am) writing from) ([^\n.!?,]{2,75})(?=[.!?,\n]|$)/iu
		.exec(body.slice(0, 900))?.[1]?.trim();
	const company = [knownCompany(domain), explicit, ORGANIZATION.test(display) && !ROLE.test(display) ? display : null,
		affiliation?.[1]?.trim(), signature?.trim(), introduced].find((candidate) =>
		!!candidate && /\p{L}/u.test(candidate) && !/https?:|@|(?:^|\s)www\.|[/\\]|^©/i.test(candidate)) ?? null;
	return { company, role };
}
