import {
	MIN_SCHEDULE_LEAD_MS,
	outboundScheduleHorizon,
} from "../../shared/outbound-schedule.ts";

export const SEND_LATER_HOUR = 17;
export const MORNING_HOUR = 9;

export type SendLaterPreset = {
  id: "later-today" | "tomorrow-morning" | "next-monday-morning";
  title: string;
  date: Date;
};

function atLocalTime(source: Date, hour: number, daysToAdd = 0): Date {
  const result = new Date(source);
  result.setDate(result.getDate() + daysToAdd);
  result.setHours(hour, 0, 0, 0);
  return result;
}

export function getSendLaterPresets(now = new Date()): SendLaterPreset[] {
  const presets: SendLaterPreset[] = [];
  const laterToday = atLocalTime(now, SEND_LATER_HOUR);
  if (laterToday.getTime() > now.getTime()) {
    presets.push({
      id: "later-today",
      title: "Later today",
      date: laterToday,
    });
  }

  presets.push({
    id: "tomorrow-morning",
    title: "Tomorrow morning",
    date: atLocalTime(now, MORNING_HOUR, 1),
  });

  const daysUntilNextMonday = (8 - now.getDay()) % 7 || 7;
  presets.push({
    id: "next-monday-morning",
    title: "Next Monday morning",
    date: atLocalTime(now, MORNING_HOUR, daysUntilNextMonday),
  });
  return presets;
}

export function scheduleHorizonEnd(now = new Date()): Date {
	return outboundScheduleHorizon(now);
}

export function earliestScheduleTime(now = new Date()): Date {
	const minimum = now.getTime() + MIN_SCHEDULE_LEAD_MS;
	const nextMinute = new Date(minimum);
	nextMinute.setSeconds(0, 0);
	if (nextMinute.getTime() < minimum) {
		nextMinute.setMinutes(nextMinute.getMinutes() + 1);
	}
  return nextMinute;
}

export function formatScheduledTime(date: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

export type ScheduledDateValidation =
  | { ok: true; date: Date }
  | { ok: false; error: string };

export function validateScheduledDate(
  date: Date,
  now = new Date(),
): ScheduledDateValidation {
  if (Number.isNaN(date.getTime())) {
    return { ok: false, error: "Choose a valid local date and time." };
  }
	if (date.getTime() - now.getTime() < MIN_SCHEDULE_LEAD_MS) {
		return { ok: false, error: "Choose a time at least one minute in the future." };
  }
  if (date.getTime() > scheduleHorizonEnd(now).getTime()) {
    return { ok: false, error: "Choose a time within the next year." };
  }
  return { ok: true, date };
}
