import { fromWallTime, VIEWER_TIME_ZONE, wallTime } from "./zoned-time.ts";

type LaterPreset = { label: string; at: Date };

const AHEAD_MS = 30 * 60_000;
const SUNDAY = 0;

/** The Send later presets on the viewer's clock: Later today, Tomorrow 9 AM, Sunday 9 AM (the work week starts Sunday), Next week. */
export function laterPresets(now = new Date(), timeZone = VIEWER_TIME_ZONE): LaterPreset[] {
	const today = wallTime(now, timeZone);
	const dayOf = (offset: number, hour: number) => fromWallTime({ ...wallTime(new Date(Date.UTC(today.year, today.month - 1, today.day + offset, 12)), "UTC"), hour, minute: 0 }, timeZone);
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
