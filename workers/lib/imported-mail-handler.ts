import { htmlToText } from "../../shared/html-text.ts";

const normalize = (text: string) => text.normalize("NFC").trim().toLowerCase().replace(/[,،.!]+$/, "");

export function signedByTeammate(body: string, names: readonly string[], teams: readonly string[] = []): string | null {
	const lines = htmlToText(body).split("\n").filter(Boolean);
	const firstQuote = lines.findIndex((line) => /^(?:>|On .+ wrote:|From:|[- ]*Original Message)/i.test(line));
	const closingLines = (firstQuote < 0 ? lines : lines.slice(0, firstQuote)).slice(-4);
	const matches = names.filter((name) => {
		const full = normalize(name);
		const first = full.split(/\s+/)[0];
		return closingLines.some((line, index) => {
			const clean = normalize(line);
			if (clean === full && first !== full) return true;
			return clean === first && (index === closingLines.length - 1 ||
				(index === closingLines.length - 2 && teams.some((team) => normalize(closingLines[index + 1]) === normalize(team))) ||
				/^(?:thanks|thank you|best|kind regards|regards|cheers|شكرًا|شكراً|تحياتي)[,،!]?$/.test(normalize(closingLines[index - 1] ?? "")));
		});
	});
	if (matches.length !== 1) return null;
	const name = matches[0];
	return name[0].toLocaleUpperCase() + name.slice(1);
}
