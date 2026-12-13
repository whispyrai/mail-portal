/** The team works on Cairo time; pickers show and choose wall-clock times there, whatever the device says. */
export const HOUSE_TIME_ZONE = "Africa/Cairo";

export type WallTime = { year: number; month: number; day: number; hour: number; minute: number };

/** A formatter is costly to build and rows format on every render: one per shape and zone, kept. */
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string, options: Intl.DateTimeFormatOptions) {
	const key = `${timeZone} ${JSON.stringify(options)}`;
	let made = formatters.get(key);
	if (!made) formatters.set(key, made = new Intl.DateTimeFormat("en-US", { timeZone, ...options }));
	return made;
}

export function wallTime(date: Date, timeZone = HOUSE_TIME_ZONE): WallTime {
	const parts = Object.fromEntries(
		formatter(timeZone, { hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
			.formatToParts(date)
			.map((part) => [part.type, Number(part.value)]),
	);
	return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute };
}

/** The instant at which the clock on the wall in `timeZone` reads `time` (the later one when DST repeats an hour). */
export function fromWallTime(time: WallTime, timeZone = HOUSE_TIME_ZONE): Date {
	const asUtc = Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute);
	const offsetAt = (instant: number) => {
		const seen = wallTime(new Date(instant), timeZone);
		return Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute) - instant;
	};
	const guess = asUtc - offsetAt(asUtc);
	return new Date(asUtc - offsetAt(guess));
}

/** "9:30 AM" ("9:30 ص" in Arabic): the house writes time in 12 hours (law 4.6). */
export function formatClock(hour: number, minute: number, arabic = false): string {
	const half = arabic ? (hour < 12 ? "ص" : "م") : hour < 12 ? "AM" : "PM";
	return `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${half}`;
}

const words = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });

/** "3 hours ago", "in 2 days", "just now": how long ago or how soon, for the house time (law 4.6). */
export function formatRelative(date: Date, now = new Date()): string {
	const seconds = Math.round((date.getTime() - now.getTime()) / 1000);
	if (Math.abs(seconds) < 45) return "just now";
	if (Math.abs(seconds) < 3600 * 22) {
		const unit = Math.abs(seconds) < 3600 ? 60 : 3600;
		return words.format(Math.round(seconds / unit), unit === 60 ? "minute" : "hour");
	}
	// Past a day the words follow the calendar on the house clock, so "yesterday" stays yesterday until midnight.
	const days = calendarDay(date) - calendarDay(now);
	if (days === 0) return words.format(Math.round(seconds / 3600), "hour");
	if (Math.abs(days) < 7) return words.format(days, "day");
	const units: [Intl.RelativeTimeFormatUnit, number][] = [["week", 7], ["month", 30.4375], ["year", 365.25]];
	const [unit, size] = [...units].reverse().find(([, length]) => Math.abs(days) >= length * 0.9) ?? units[0];
	return words.format(Math.round(days / size), unit);
}

/** Days since the epoch of the date on the house wall calendar. */
function calendarDay(date: Date): number {
	const { year, month, day } = wallTime(date);
	return Math.round(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** "Mon, Oct 19, 2026, 12:57 PM", the exact time behind a relative one. */
export function formatExact(date: Date, timeZone = HOUSE_TIME_ZONE): string {
	return formatter(timeZone, { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(date);
}

/** "Sun, Dec 14, 9:00 AM", read on the house clock. */
export function formatWallTime(date: Date, timeZone = HOUSE_TIME_ZONE): string {
	return formatter(timeZone, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(date);
}
