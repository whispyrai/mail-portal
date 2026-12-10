import { Button, Popover, Tooltip } from "@cloudflare/kumo";
import { CheckIcon } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";

/** A phone toolbar button: its icon over a short name, so no action in the bar is a bare icon. */
export const PHONE_TOOL = "h-auto min-w-0 flex-1 flex-col gap-0.5 px-0.5 py-1 text-2xs font-normal leading-tight";

export type PanelMenuItem = { key: string; label: string; icon?: ReactNode; checked?: boolean; onSelect(): void };

/**
 * A toolbar control that opens a list of choices: a popover on desktop, a bottom sheet on the phone (law 7.7).
 * Every choice is a button named by its label. A checkable list stays open so several can be picked.
 */
export default function PanelMenu({ label, short, hint, icon, title, items, empty, checkable }: {
	label: string;
	/** Named under the icon in a phone toolbar. */
	short?: string;
	hint: string;
	icon: ReactNode;
	title: string;
	items: PanelMenuItem[];
	empty?: string;
	checkable?: boolean;
}) {
	const phone = useIsPhone();
	const [open, setOpen] = useState(false);
	const list = (
		<div role="group" aria-label={title} className="flex max-h-[min(22rem,calc(100dvh-8rem))] min-w-44 flex-col overflow-y-auto">
			{items.length === 0 && empty && <p className="px-3 py-2 text-sm text-kumo-subtle">{empty}</p>}
			{items.map((item) => (
				<Button
					key={item.key}
					variant="ghost"
					size={phone ? "base" : "sm"}
					icon={item.icon}
					aria-pressed={checkable ? Boolean(item.checked) : undefined}
					onClick={() => {
						item.onSelect();
						if (!checkable) setOpen(false);
					}}
					className="w-full justify-start"
				>
					<span dir="auto" className="min-w-0 flex-1 truncate text-start">{item.label}</span>
					{item.checked && <CheckIcon size={16} aria-hidden="true" className="shrink-0 text-kumo-brand" />}
				</Button>
			))}
		</div>
	);
	const trigger = phone && short
		? <Button variant="ghost" aria-label={label} onClick={() => setOpen(true)} className={PHONE_TOOL}>{icon}<span>{short}</span></Button>
		: <Button variant="ghost" shape="square" size={phone ? "base" : "sm"} icon={icon} aria-label={label} onClick={phone ? () => setOpen(true) : undefined} />;
	if (phone) {
		return (
			<>
				{trigger}
				<Sheet open={open} onOpenChange={setOpen} title={title}>{list}</Sheet>
			</>
		);
	}
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Tooltip content={hint} side="bottom" asChild>
				<Popover.Trigger asChild>{trigger}</Popover.Trigger>
			</Tooltip>
			<Popover.Content side="bottom" align="start" className="p-1">
				{list}
			</Popover.Content>
		</Popover>
	);
}
