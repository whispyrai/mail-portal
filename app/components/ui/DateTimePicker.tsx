import { Button, DatePicker, Popover } from "@cloudflare/kumo";
import { CalendarBlankIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { formatClock, formatWallTime, fromWallTime, wallTime } from "~/lib/zoned-time";
import { Select, type SelectOption } from "./Select";
import { Sheet, useIsPhone } from "./Sheet";

const STEP_MINUTES = 15;

function clockOptions(current: { hour: number; minute: number }): SelectOption<string>[] {
	const options: SelectOption<string>[] = [];
	for (let minutes = 0; minutes < 24 * 60; minutes += STEP_MINUTES) {
		const hour = Math.floor(minutes / 60);
		options.push({ value: `${hour}:${minutes % 60}`, label: formatClock(hour, minutes % 60) });
	}
	if (current.minute % STEP_MINUTES) {
		options.push({ value: `${current.hour}:${current.minute}`, label: formatClock(current.hour, current.minute) });
		options.sort((a, b) => toMinutes(a.value) - toMinutes(b.value));
	}
	return options;
}

const toMinutes = (value: string) => {
	const [hour, minute] = value.split(":").map(Number);
	return hour * 60 + minute;
};

/**
 * The house date and time picker: a day from the calendar and a time on the 12-hour clock, both on Cairo time.
 * It stays open until Done, so both parts can be set, and is a bottom sheet on a phone (law 7.7).
 */
export function DateTimePicker({
	value,
	onChange,
	label,
	min,
}: {
	value: Date;
	onChange(next: Date): void;
	label: string;
	min?: Date;
}) {
	const [open, setOpen] = useState(false);
	const phone = useIsPhone();
	const wall = wallTime(value);
	const day = new Date(wall.year, wall.month - 1, wall.day);
	const minWall = min && wallTime(min);
	const trigger = (
		<Button variant="secondary" icon={<CalendarBlankIcon size={16} />} className="w-full justify-start" aria-label={`${label}: ${formatWallTime(value)}`} onClick={phone ? () => setOpen(true) : undefined}>
			{formatWallTime(value)}
		</Button>
	);
	const parts = (
		<div className="grid gap-3 p-3">
			<DatePicker
				mode="single"
				required
				selected={day}
				defaultMonth={day}
				disabled={minWall ? { before: new Date(minWall.year, minWall.month - 1, minWall.day) } : undefined}
				onChange={(picked: Date | undefined) => picked && onChange(fromWallTime({ ...wall, year: picked.getFullYear(), month: picked.getMonth() + 1, day: picked.getDate() }))}
			/>
			<Select
				label="Time"
				value={`${wall.hour}:${wall.minute}`}
				options={clockOptions(wall)}
				onChange={(next) => {
					const [hour, minute] = next.split(":").map(Number);
					onChange(fromWallTime({ ...wall, hour, minute }));
				}}
			/>
			<p className="text-xs text-kumo-subtle">Cairo time</p>
			<Button variant="primary" className="w-full justify-center" onClick={() => setOpen(false)}>Done</Button>
		</div>
	);
	return (
		<div className="grid gap-1.5">
			<span className="text-sm font-medium text-kumo-default">{label}</span>
			{phone ? (
				<>
					{trigger}
					<Sheet open={open} onOpenChange={setOpen} title={label}>{parts}</Sheet>
				</>
			) : (
				<Popover open={open} onOpenChange={setOpen}>
					<Popover.Trigger asChild>{trigger}</Popover.Trigger>
					<Popover.Content align="start">{parts}</Popover.Content>
				</Popover>
			)}
		</div>
	);
}
