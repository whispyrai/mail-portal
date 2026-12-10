import { Button, Dialog, Switch } from "@cloudflare/kumo";
import { ClockIcon } from "@phosphor-icons/react";
import { lazy, Suspense, useMemo, useState } from "react";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { laterDone, laterPresets } from "~/lib/later-time";
import { formatWallTime } from "~/lib/zoned-time";
import { type TriageTarget, useTriage } from "~/queries/emails";

// The calendar is the heavy part and only a custom time needs it, so it loads when the person asks for it.
const DateTimePicker = lazy(() => import("~/components/ui/DateTimePicker").then((module) => ({ default: module.DateTimePicker })));

/**
 * Later: one place for snoozing and reminders. A preset saves on tap; "Only if nobody replies"
 * turns it into a follow-up that comes back only when the conversation is still waiting.
 */
export default function LaterDialog({
	mailboxId,
	target,
	open,
	onOpenChange,
	onDone,
}: {
	mailboxId: string;
	target: TriageTarget | TriageTarget[];
	open: boolean;
	onOpenChange(open: boolean): void;
	onDone?(): void;
}) {
	const phone = useIsPhone();
	const triage = useTriage();
	const presets = useMemo(() => (open ? laterPresets() : []), [open]);
	const [onlyIfNoReply, setOnlyIfNoReply] = useState(false);
	const [picking, setPicking] = useState(false);
	const [custom, setCustom] = useState(() => presets[1]?.at ?? new Date(Date.now() + 86_400_000));

	const save = (at: Date) => {
		void triage({ mailboxId, targets: Array.isArray(target) ? target : [target], kind: "later", until: at.toISOString(), onlyIfNoReply, done: laterDone(at) });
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
						<span className="text-kumo-subtle">{formatWallTime(preset.at)} Cairo</span>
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
			<div className="grid gap-0.5 border-t border-kumo-line px-2 pt-3">
				<Switch label="Only if nobody replies" checked={onlyIfNoReply} onCheckedChange={setOnlyIfNoReply} />
				<p className="text-xs text-kumo-subtle">
					{onlyIfNoReply ? "It comes back only if nobody has replied by then." : "It comes back at that time either way."}
				</p>
			</div>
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
			{/* A fixed width: the line under the switch changes with it, and the choices never move under the pointer. */}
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
