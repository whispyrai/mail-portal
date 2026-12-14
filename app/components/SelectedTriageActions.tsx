import { Button, Tooltip } from "@cloudflare/kumo";
import { DotsThreeIcon, FlowArrowIcon, XIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { Sheet } from "~/components/ui/Sheet";
import { ACTIONS, type ActionId } from "~/lib/conversation-actions";
import { ActionIcon } from "./ActionIcon";

export default function SelectedTriageActions({ allowed, onClear, onAction, onMakeRule }: {
	allowed: ReadonlySet<ActionId>;
	onClear(): void;
	onAction(action: ActionId): void;
	onMakeRule?: () => void;
}) {
	const [moreOpen, setMoreOpen] = useState(false);
	// The list's actions in the set's order; on a phone the first stands alone under the thumb and the rest open in a sheet.
	const actions = (Object.keys(ACTIONS) as ActionId[]).filter((action) => allowed.has(action)).map((action) => ({ action, label: ACTIONS[action].label, icon: <ActionIcon action={action} /> }));
	const [first, ...rest] = actions;
	return (<>
			{/* On a phone the actions take the Compose bar's place at the foot, where the thumb is. */}
			<div className="ms-auto flex items-center gap-1 lg:hidden max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-20 max-md:justify-end max-md:border-t max-md:border-kumo-line max-md:bg-kumo-base max-md:px-3 max-md:pt-2 max-md:pb-safe">
				{first && <Button variant="ghost" icon={first.icon} onClick={() => onAction(first.action)}>{first.label}</Button>}
				{(rest.length > 0 || onMakeRule) && <Button variant="ghost" icon={<DotsThreeIcon size={18} />} onClick={() => setMoreOpen(true)}>Actions</Button>}
				<Button variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Clear selection" onClick={onClear} />
				<Sheet open={moreOpen} onOpenChange={setMoreOpen} title="Actions">
					<div className="grid gap-1">
						{rest.map(({ action, icon, label }) => <Button key={action} variant="ghost" icon={icon} className="justify-start" onClick={() => { setMoreOpen(false); onAction(action); }}>{label}</Button>)}
						{onMakeRule && <Button variant="ghost" icon={<FlowArrowIcon size={16} />} className="justify-start" onClick={() => { setMoreOpen(false); onMakeRule(); }}>Make a rule from this…</Button>}
					</div>
				</Sheet>
			</div>
				<div className="hidden min-w-0 flex-1 flex-wrap items-center gap-0.5 lg:flex">
					{actions.map((entry) => (
						<Tooltip key={entry.action} content={entry.label} asChild>
							<Button variant="ghost" size="sm" icon={entry.icon} aria-label={entry.label} onClick={() => onAction(entry.action)}><span className="hidden @4xl:inline">{entry.label}</span></Button>
						</Tooltip>
					))}
					{onMakeRule && (
						<Button variant="ghost" size="sm" icon={<FlowArrowIcon size={16} />} onClick={onMakeRule} className="whitespace-nowrap">
							Make a rule from this…
						</Button>
					)}
					<Tooltip content="Clear selection" asChild>
						<Button variant="ghost" shape="square" size="sm" icon={<XIcon size={16} />} aria-label="Clear selection" onClick={onClear} className="ms-auto" />
					</Tooltip>
				</div>
	</>);
}
