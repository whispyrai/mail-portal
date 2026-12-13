import { Button, Dialog } from "@cloudflare/kumo";
import { ClockIcon } from "@phosphor-icons/react";
import { lazy, Suspense, useMemo, useState } from "react";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { laterDone, laterPresets, laterWhen } from "~/lib/later-time";
import { type Run, useRun } from "~/queries/conversations";

// The calendar is the heavy part and only a custom time needs it, so it loads when the person asks for it.
const DateTimePicker = lazy(() => import("~/components/ui/DateTimePicker").then((module) => ({ default: module.DateTimePicker })));

/**
 * Later: one place for snoozing and reminders. A preset saves on tap. The conversation comes back at that time, or as
 * soon as they reply.
 */
export default function LaterDialog({
	rows,
	open,
	onOpenChange,
	onDone,
}: {
	rows: Run["rows"];
	open: boolean;
	onOpenChange(open: boolean): void;
	onDone?(): void;
}) {
	const phone = useIsPhone();
	const run = useRun();
	const presets = useMemo(() => (open ? laterPresets() : []), [open]);
	const [picking, setPicking] = useState(false);
	const [custom, setCustom] = useState(() => presets[1]?.at ?? new Date(Date.now() + 86_400_000));

	const save = (at: Date) => {
		run({ command: { kind: "later", until: at.toISOString() }, rows, done: laterDone(at), undone: "Later canceled" });
		onOpenChange(false);
		onDone?.();
	};

	const body = (
		<div className="grid gap-3">
			<div className="grid">
				{presets.map((preset) => (
					<button
						key={preset.label}
						type="button"
						onClick={() => save(preset.at)}
						className="flex items-center justify-between gap-3 rounded-md px-2 py-2 text-start text-sm hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
					>
						<span className="font-medium text-kumo-default">{preset.label}</span>
						<span className="text-kumo-subtle">{laterWhen(preset.at)}</span>
					</button>
				))}
				{!picking && (
					<button
						type="button"
						onClick={() => setPicking(true)}
						className="flex items-center gap-2 rounded-md px-2 py-2 text-start text-sm font-medium text-kumo-default hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
					>
						Pick a date and time
					</button>
				)}
			</div>
			{picking && (
				<div className="grid gap-2 px-2">
					<Suspense fallback={<div className="grid gap-1.5" aria-hidden="true"><span className="text-sm font-medium text-kumo-default">Bring it back on</span><span className="h-9 animate-pulse rounded-lg bg-kumo-fill" /></div>}>
						<DateTimePicker label="Bring it back on" value={custom} min={new Date()} onChange={setCustom} />
					</Suspense>
					<Button variant="primary" className="w-full justify-center sm:w-auto sm:justify-self-end" onClick={() => save(custom)} disabled={custom.getTime() <= Date.now()}>
						Set Later
					</Button>
				</div>
			)}
			<p className="border-t border-kumo-line px-2 pt-3 text-xs text-kumo-subtle">It comes back at that time, or as soon as they reply.</p>
		</div>
	);

	if (phone) {
		return (
			<Sheet open={open} onOpenChange={onOpenChange} title="Later">
				{body}
			</Sheet>
		);
	}
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			{/* A fixed width: the choices never move under the pointer when a custom time opens. */}
			<Dialog size="sm" className="grid w-[min(24rem,calc(100vw-2rem))] gap-3 p-4 sm:w-96">
				<Dialog.Title className="flex items-center gap-2 text-base font-semibold text-kumo-default">
					<ClockIcon size={18} aria-hidden="true" />
					Later
				</Dialog.Title>
				{body}
			</Dialog>
		</Dialog.Root>
	);
}
