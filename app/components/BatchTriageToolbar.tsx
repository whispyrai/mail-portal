import { Button, Checkbox, DropdownMenu, Tooltip } from "@cloudflare/kumo";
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

export type BulkAction = "archive" | "later" | "read" | "unread" | "star" | "trash";

const ACTIONS: { action: BulkAction; label: string; icon: ReactNode }[] = [
	{ action: "archive", label: "Archive", icon: <ArchiveIcon size={16} /> },
	{ action: "later", label: "Later", icon: <ClockIcon size={16} /> },
	{ action: "read", label: "Mark read", icon: <EnvelopeOpenIcon size={16} /> },
	{ action: "unread", label: "Mark unread", icon: <EnvelopeSimpleIcon size={16} /> },
	{ action: "star", label: "Star", icon: <StarIcon size={16} /> },
	{ action: "trash", label: "Move to Trash", icon: <TrashIcon size={16} /> },
];

/**
 * The bar over a list: select what is loaded, then act on the whole selection at once.
 * The selection survives scrolling, so it can span every page the reader has loaded.
 */
export default function BatchTriageToolbar({
	loadedCount,
	totalCount,
	selectedCount,
	selecting = false,
	allowed,
	onToggleAll,
	onClear,
	onAction,
	moveTargets,
	onMove,
	labelControl,
	onMakeRule,
}: {
	loadedCount: number;
	/** Every conversation in the list, loaded or not. */
	totalCount: number;
	selectedCount: number;
	/** The selection is still growing (mail from a sender that is not loaded yet); actions wait for it. */
	selecting?: boolean;
	allowed: ReadonlySet<BulkAction>;
	onToggleAll(): void;
	onClear(): void;
	onAction(action: BulkAction): void;
	moveTargets: { id: string; name: string }[];
	onMove(folderId: string): void;
	labelControl?: ReactNode;
	/** Present when the selection is all from one sender. */
	onMakeRule?: () => void;
}) {
	const [moreOpen, setMoreOpen] = useState(false);
	const actions = ACTIONS.filter((entry) => allowed.has(entry.action));
	const allSelected = loadedCount > 0 && selectedCount >= loadedCount;
	const some = selectedCount > 0 && !selecting;
	return (
		<div className="flex min-h-10 min-w-0 items-center gap-1 border-b border-kumo-line px-2 py-1 sm:px-3" role="toolbar" aria-label="Bulk message actions">
			<Checkbox
				checked={allSelected}
				indeterminate={some && !allSelected}
				onCheckedChange={some ? onClear : onToggleAll}
				aria-label={some ? "Clear visible selection" : "Select all visible conversations"}
			/>
			<span className="me-1 whitespace-nowrap ps-1 text-sm text-kumo-strong" role="status" aria-live="polite">
				{selecting ? "Selecting…" : some ? `${selectedCount} selected` : `${totalCount} conversation${totalCount === 1 ? "" : "s"}`}
			</span>
			{some && <div className="ms-auto flex items-center gap-1 lg:hidden">
				{allowed.has("archive") && <Button variant="ghost" shape="square" icon={<ArchiveIcon size={16} />} aria-label="Archive" onClick={() => onAction("archive")} />}
				<Button variant="ghost" shape="square" icon={<DotsThreeIcon size={18} />} aria-label="More bulk actions" onClick={() => setMoreOpen(true)} />
				<Button variant="ghost" shape="square" icon={<XIcon size={16} />} aria-label="Clear selection" onClick={onClear} />
				<Sheet open={moreOpen} onOpenChange={setMoreOpen} title="Bulk Actions">
					<div className="grid gap-1">
						{actions.filter(({ action }) => action !== "archive").map(({ action, icon, label }) => <Button key={action} variant="ghost" icon={icon} className="justify-start" onClick={() => { setMoreOpen(false); onAction(action); }}>{label}</Button>)}
						{moveTargets.map(({ id, name }) => <Button key={id} variant="ghost" icon={<FolderSimpleIcon size={16} />} className="justify-start" onClick={() => { setMoreOpen(false); onMove(id); }}>Move to {name}</Button>)}
						{labelControl}
						{onMakeRule && <Button variant="ghost" icon={<FlowArrowIcon size={16} />} className="justify-start" onClick={() => { setMoreOpen(false); onMakeRule(); }}>Make a rule from this…</Button>}
					</div>
				</Sheet>
			</div>}
			{some && (
				<div className="hidden min-w-0 flex-1 flex-wrap items-center gap-0.5 lg:flex">
					{actions.map((entry) => (
						<Tooltip key={entry.action} content={entry.label} asChild>
							<Button variant="ghost" shape="square" size="sm" icon={entry.icon} aria-label={entry.label} onClick={() => onAction(entry.action)} />
						</Tooltip>
					))}
					{moveTargets.length > 0 && (
						<DropdownMenu>
							<DropdownMenu.Trigger render={<Button variant="ghost" shape="square" size="sm" icon={<FolderSimpleIcon size={16} />} aria-label="Move selected to folder" />} />
							<DropdownMenu.Content align="start">
								{moveTargets.map((folder) => (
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
			)}
		</div>
	);
}
