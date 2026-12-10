import { Button, DropdownMenu, Tooltip } from "@cloudflare/kumo";
import {
	ArchiveIcon,
	ClockIcon,
	DotsThreeIcon,
	EnvelopeOpenIcon,
	EnvelopeSimpleIcon,
	FlowArrowIcon,
	FolderSimpleIcon,
	StarIcon,
	TrashIcon,
	XIcon,
} from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { Sheet } from "~/components/ui/Sheet";

import { Folders } from "shared/folders";
import type { BulkAction } from "./BatchTriageToolbar";

const ACTIONS: { action: BulkAction; label: string; icon: ReactNode }[] = [
	{ action: "archive", label: "Archive", icon: <ArchiveIcon size={16} /> },
	{ action: "later", label: "Later", icon: <ClockIcon size={16} /> },
	{ action: "read", label: "Mark read", icon: <EnvelopeOpenIcon size={16} /> },
	{ action: "unread", label: "Mark unread", icon: <EnvelopeSimpleIcon size={16} /> },
	{ action: "star", label: "Star", icon: <StarIcon size={16} /> },
	{ action: "trash", label: "Move to Trash", icon: <TrashIcon size={16} /> },
];

export default function SelectedTriageActions({ allowed, onClear, onAction, moveTargets, onMove, labelControl, onMakeRule }: {
	allowed: ReadonlySet<BulkAction>;
	onClear(): void;
	onAction(action: BulkAction): void;
	moveTargets: { id: string; name: string }[];
	onMove(folderId: string): void;
	labelControl?: ReactNode;
	onMakeRule?: () => void;
}) {
	const [moreOpen, setMoreOpen] = useState(false);
	const actions = ACTIONS.filter((entry) => allowed.has(entry.action));
	const destinations = moveTargets.filter(({ id }) => !(id === Folders.ARCHIVE && allowed.has("archive")) && !(id === Folders.TRASH && allowed.has("trash")));
	return (<>
			{/* On a phone the actions take the Compose bar's place at the foot, where the thumb is. */}
			<div className="ms-auto flex items-center gap-1 lg:hidden max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-20 max-md:justify-end max-md:border-t max-md:border-kumo-line max-md:bg-kumo-base max-md:px-3 max-md:pt-2 max-md:pb-safe">
				{allowed.has("archive") && <Button variant="ghost" icon={<ArchiveIcon size={16} />} onClick={() => onAction("archive")}>Archive</Button>}
				<Button variant="ghost" icon={<DotsThreeIcon size={18} />} aria-label="More bulk actions" onClick={() => setMoreOpen(true)}>More</Button>
				<Button variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Clear selection" onClick={onClear} />
				<Sheet open={moreOpen} onOpenChange={setMoreOpen} title="Bulk Actions">
					<div className="grid gap-1">
						{actions.filter(({ action }) => action !== "archive").map(({ action, icon, label }) => <Button key={action} variant="ghost" icon={icon} className="justify-start" onClick={() => { setMoreOpen(false); onAction(action); }}>{label}</Button>)}
						{destinations.map(({ id, name }) => <Button key={id} variant="ghost" icon={<FolderSimpleIcon size={16} />} className="justify-start" onClick={() => { setMoreOpen(false); onMove(id); }}>Move to {name}</Button>)}
						{labelControl}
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
					{destinations.length > 0 && (
						<DropdownMenu>
							<DropdownMenu.Trigger render={<Button variant="ghost" size="sm" icon={<FolderSimpleIcon size={16} />} aria-label="Move selected to folder"><span className="hidden @4xl:inline">Move</span></Button>} />
							<DropdownMenu.Content align="start">
								{destinations.map((folder) => (
									<DropdownMenu.Item key={folder.id} onClick={() => onMove(folder.id)}>
										{folder.name}
									</DropdownMenu.Item>
								))}
							</DropdownMenu.Content>
						</DropdownMenu>
					)}
					{labelControl}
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
