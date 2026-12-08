import { Button, Dialog, DropdownMenu } from "@cloudflare/kumo";
import { CalendarBlankIcon, CaretDownIcon, ClockIcon, PaperPlaneTiltIcon } from "@phosphor-icons/react";
import { useMemo, useState, type ReactNode } from "react";
import { DateTimePicker } from "~/components/ui/DateTimePicker";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { laterPresets } from "~/lib/later-time";
import { earliestScheduleTime, validateScheduledDate } from "~/lib/send-later";
import { formatWallTime } from "~/lib/zoned-time";

/**
 * Send, split with Send later. A preset sends at once for that time (law 1.5); "Pick a date and time" opens the house
 * picker on Cairo time. On a phone the choices are a bottom sheet that leaves the keyboard down.
 */
export default function SendButton({
	label,
	disabled,
	loading,
	onSendLater,
	className,
}: {
	label: string;
	disabled: boolean;
	loading: boolean;
	onSendLater(at: Date): void;
	className?: string;
}) {
	const phone = useIsPhone();
	const [menuOpen, setMenuOpen] = useState(false);
	const [picking, setPicking] = useState(false);
	const presets = useMemo(() => (menuOpen ? laterPresets() : []), [menuOpen]);
	const [custom, setCustom] = useState(() => earliestScheduleTime());
	const customCheck = validateScheduledDate(custom);

	const choose = (at: Date) => {
		setMenuOpen(false);
		onSendLater(at);
	};
	const openPicker = () => {
		setMenuOpen(false);
		setCustom(presets[1]?.at ?? earliestScheduleTime());
		setPicking(true);
	};

	const caret = (
		<Button
			type="button"
			variant="primary"
			shape="square"
			className="rounded-s-none border-s border-kumo-line/30"
			icon={<CaretDownIcon size={16} />}
			aria-label="Send later"
			disabled={disabled}
			onClick={phone ? () => setMenuOpen(true) : undefined}
		/>
	);

	const picker: ReactNode = (
		<div className="grid gap-3">
			<DateTimePicker label="Send at" value={custom} min={earliestScheduleTime()} onChange={setCustom} />
			{!customCheck.ok && <p className="text-sm text-kumo-danger">{customCheck.error}</p>}
			<Button
				type="button"
				variant="primary"
				className="w-full justify-center sm:w-auto sm:justify-self-end"
				disabled={!customCheck.ok}
				onClick={() => {
					setPicking(false);
					onSendLater(custom);
				}}
			>
				{`Send ${formatWallTime(custom)}`}
			</Button>
		</div>
	);

	return (
		<div className={`flex min-w-0 ${className ?? ""}`}>
			<Button
				type="submit"
				variant="primary"
				className="min-w-0 flex-1 justify-center rounded-e-none sm:min-w-24"
				loading={loading}
				disabled={disabled}
				icon={<PaperPlaneTiltIcon size={16} />}
				aria-keyshortcuts="Meta+Enter Control+Enter"
			>
				{label}
			</Button>
			{phone ? (
				<>
					{caret}
					<Sheet open={menuOpen} onOpenChange={setMenuOpen} title="Send Later">
						<div className="grid">
							{presets.map((preset) => (
								<button
									key={preset.label}
									type="button"
									onClick={() => choose(preset.at)}
									className="flex items-center justify-between gap-3 rounded-md px-3 py-2.5 text-start text-base hover:bg-kumo-tint"
								>
									<span className="font-medium text-kumo-default">{preset.label}</span>
									<span className="text-kumo-subtle">{formatWallTime(preset.at)}</span>
								</button>
							))}
							<button type="button" onClick={openPicker} className="flex items-center gap-2 rounded-md px-3 py-2.5 text-start text-base font-medium text-kumo-default hover:bg-kumo-tint">
								<CalendarBlankIcon size={18} aria-hidden="true" />
								Pick a date and time
							</button>
						</div>
					</Sheet>
					<Sheet open={picking} onOpenChange={setPicking} title="Send Later">
						<div className="px-2 pb-2">{picker}</div>
					</Sheet>
				</>
			) : (
				<>
					<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
						<DropdownMenu.Trigger render={caret} />
						{/* Send sits at the foot of the composer, so the choices open upward, inside the screen and above the composer's sticky foot. */}
						<DropdownMenu.Content side="top" align="end" collisionPadding={8} style={{ zIndex: 50 }}>
							<DropdownMenu.Group>
								<DropdownMenu.Label>Send later</DropdownMenu.Label>
								{presets.map((preset) => (
									<DropdownMenu.Item key={preset.label} icon={ClockIcon} onClick={() => choose(preset.at)}>
										<span className="flex min-w-0 flex-1 items-center justify-between gap-6">
											<span className="font-medium">{preset.label}</span>
											<span className="text-kumo-subtle">{formatWallTime(preset.at)}</span>
										</span>
									</DropdownMenu.Item>
								))}
							</DropdownMenu.Group>
							<DropdownMenu.Separator />
							<DropdownMenu.Item icon={CalendarBlankIcon} onClick={openPicker}>
								Pick a date and time
							</DropdownMenu.Item>
						</DropdownMenu.Content>
					</DropdownMenu>
					<Dialog.Root open={picking} onOpenChange={setPicking}>
						<Dialog size="sm" className="grid gap-3 p-4">
							<Dialog.Title className="flex items-center gap-2 text-base font-semibold text-kumo-default">
								<ClockIcon size={18} aria-hidden="true" />
								Send Later
							</Dialog.Title>
							{picker}
						</Dialog>
					</Dialog.Root>
				</>
			)}
		</div>
	);
}
