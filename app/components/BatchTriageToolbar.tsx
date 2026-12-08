import { Button, Checkbox, DropdownMenu, Tooltip } from "@cloudflare/kumo";
import {
	ArchiveIcon,
	ClockIcon,
	EnvelopeOpenIcon,
	EnvelopeSimpleIcon,
	FlowArrowIcon,
	FolderSimpleIcon,
	StarIcon,
	TrashIcon,
	XIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";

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
	const allSelected = loadedCount > 0 && selectedCount >= loadedCount;
	const some = selectedCount > 0;
	return (
		<div className="flex min-h-10 min-w-0 items-center gap-1 border-b border-kumo-line px-2 py-1 sm:px-3" role="toolbar" aria-label="Bulk message actions">
			<Checkbox
				checked={allSelected}
				indeterminate={some && !allSelected}
				onCheckedChange={onToggleAll}
				aria-label={allSelected ? "Clear visible selection" : "Select all visible conversations"}
			/>
			<span className="me-1 whitespace-nowrap ps-1 text-sm text-kumo-strong" role="status" aria-live="polite">
				{some ? `${selectedCount} selected` : `${totalCount} conversation${totalCount === 1 ? "" : "s"}`}
			</span>
			{some && (
				<div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
					{ACTIONS.filter((entry) => allowed.has(entry.action)).map((entry) => (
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
