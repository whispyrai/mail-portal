import { Button, DropdownMenu, Tooltip } from "@cloudflare/kumo";
import { useState, type ReactNode } from "react";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";

/** A phone toolbar button: its icon over a short name, so no action in the bar is a bare icon. */
export const PHONE_TOOL = "h-auto min-w-0 flex-1 flex-col gap-0.5 px-0.5 py-1 text-2xs font-normal leading-tight";

export type PanelMenuItem = { key: string; label: string; icon?: ReactNode; onSelect(): void };

/**
 * A toolbar control that opens a list of choices: the house actions menu on desktop, a bottom sheet on the phone
 * (law 7.7). Every choice is named by its label.
 */
export default function PanelMenu({ label, short, hint, icon, title, items }: {
	label: string;
	/** Named under the icon in a phone toolbar. */
	short?: string;
	hint: string;
	icon: ReactNode;
	title: string;
	items: PanelMenuItem[];
}) {
	const phone = useIsPhone();
	const [open, setOpen] = useState(false);
	const list = (
		<div role="group" aria-label={title} className="flex max-h-[min(22rem,calc(100dvh-8rem))] min-w-44 flex-col overflow-y-auto">
			{items.map((item) => (
				<Button
					key={item.key}
					variant="ghost"
					size="base"
					icon={item.icon}
					onClick={() => {
						item.onSelect();
						setOpen(false);
					}}
					className="w-full justify-start"
				>
					<span dir="auto" className="min-w-0 flex-1 truncate text-start">{item.label}</span>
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
	// The menu stays where it opened: a Brief or a picture landing above its button never moves the choice under the pointer.
	return (
		<DropdownMenu open={open} onOpenChange={setOpen}>
			<Tooltip content={hint} side="bottom" asChild>
				<DropdownMenu.Trigger render={trigger} />
			</Tooltip>
			<DropdownMenu.Content side="bottom" align="start" disableAnchorTracking aria-label={title}>
				{items.map((item) => (
					<DropdownMenu.Item key={item.key} icon={item.icon} className="gap-2" onClick={item.onSelect}>
						<span dir="auto">{item.label}</span>
					</DropdownMenu.Item>
				))}
			</DropdownMenu.Content>
		</DropdownMenu>
	);
}
