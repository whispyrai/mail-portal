import { formatWallTime, fromWallTime, wallTime } from "./zoned-time.ts";

export type LaterPreset = { label: string; at: Date };

const AHEAD_MS = 30 * 60_000;
const SUNDAY = 0;

/** The Later presets on the house clock: Later today, Tomorrow 9 AM, Sunday 9 AM (the work week starts Sunday), Next week. */
export function laterPresets(now = new Date()): LaterPreset[] {
	const today = wallTime(now);
	const dayOf = (offset: number, hour: number) => fromWallTime({ ...wallTime(new Date(Date.UTC(today.year, today.month - 1, today.day + offset, 12)), "UTC"), hour, minute: 0 });
	const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
	const toSunday = (SUNDAY - weekday + 7) % 7 || 7;
	const presets = [
		{ label: "Later today", at: dayOf(0, 18) },
		{ label: "Tomorrow", at: dayOf(1, 9) },
		{ label: "Sunday", at: dayOf(toSunday, 9) },
		{ label: "Next week", at: dayOf(7, 9) },
	];
	const seen = new Set<number>();
	return presets.filter((preset) => {
		if (preset.at.getTime() < now.getTime() + AHEAD_MS || seen.has(preset.at.getTime())) return false;
		seen.add(preset.at.getTime());
		return true;
	});
}

/** "Sun, Dec 13, 9:00 AM Cairo": a Later time, said the same way where it is picked and where it is confirmed. */
export const laterWhen = (at: Date) => `${formatWallTime(at)} Cairo`;

/** "Later: Sun, Dec 13, 9:00 AM Cairo", the toast after setting it. */
export const laterDone = (at: Date) => `Later: ${laterWhen(at)}`;

/** A Later time chosen outside the list (the ⌘K palette): the list's next Later command uses it instead of asking. */
let picked: Date | null = null;
export const pickLater = (at: Date) => { picked = at; };
export function takePickedLater() {
	const at = picked;
	picked = null;
	return at;
}
