// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Tooltip } from "@cloudflare/kumo";
import {
	ArchiveIcon,
	ArrowCounterClockwiseIcon,
	ArrowLeftIcon,
	ClockIcon,
	EnvelopeOpenIcon,
	EnvelopeSimpleIcon,
	FolderSimpleIcon,
	PaperPlaneTiltIcon,
	PencilSimpleIcon,
	StarIcon,
	TagIcon,
	TrashIcon,
	XIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import PanelMenu, { type PanelMenuItem } from "./PanelMenu";

/** A toolbar button whose tooltip names it and its keyboard key. */
function Tool({ label, keyName, icon, onClick, disabled, className }: { label: string; keyName?: string; icon: ReactNode; onClick(): void; disabled?: boolean; className?: string }) {
	return (
		<Tooltip content={keyName ? <span>{label} <kbd className="ms-1 rounded-sm bg-kumo-fill px-1 text-xs">{keyName}</kbd></span> : label} side="bottom" asChild>
			<Button variant="ghost" shape="square" size="sm" icon={icon} onClick={onClick} disabled={disabled} aria-label={label} aria-keyshortcuts={keyName} className={className} />
		</Tooltip>
	);
}

type Triage = {
	starred: boolean;
	read: boolean;
	onArchive?: () => void;
	onLater?: () => void;
	moveTargets: PanelMenuItem[];
	labels: PanelMenuItem[];
	onToggleRead(): void;
	onToggleStar(): void;
	onDelete?: () => void;
	onRestore?: () => void;
};

/** One toolbar for the open conversation: the leave-actions, then Move, Label, read and Star; replies live at its end. */
export default function EmailPanelToolbar({ onClose, draft, outbox, triage }: {
	onClose(): void;
	draft?: { onSend(): void; onEdit(): void; onDiscard(): void; isSending: boolean };
	outbox?: boolean;
	triage?: Triage;
}) {
	return (
		<div className="flex shrink-0 items-center gap-0.5 border-b border-kumo-line px-2 py-1.5 md:px-4">
			<Button variant="ghost" shape="square" size="sm" icon={<ArrowLeftIcon size={18} className="rtl:-scale-x-100" />} onClick={onClose} aria-label="Back to list" className="shrink-0 md:hidden" />
			{draft && (
				<div className="flex items-center gap-1.5">
					<Button variant="primary" size="sm" icon={<PaperPlaneTiltIcon size={16} className="rtl:-scale-x-100" />} onClick={draft.onSend} loading={draft.isSending}>
						{draft.isSending ? "Sending…" : "Send"}
					</Button>
					<Button variant="secondary" size="sm" icon={<PencilSimpleIcon size={16} />} onClick={draft.onEdit}>Edit</Button>
					<Tool label="Discard draft" icon={<TrashIcon size={18} />} onClick={draft.onDiscard} />
				</div>
			)}
			{outbox && <span className="px-2 text-sm font-medium text-kumo-subtle">Delivery Details</span>}
			{triage && (
				<>
					{triage.onArchive && <Tool label="Archive" keyName="E" icon={<ArchiveIcon size={18} />} onClick={triage.onArchive} />}
					{triage.onLater && <Tool label="Later" keyName="H" icon={<ClockIcon size={18} />} onClick={triage.onLater} />}
					<PanelMenu label="Move to folder" hint="Move to folder" title="Move To" icon={<FolderSimpleIcon size={18} />} items={triage.moveTargets} />
					<PanelMenu label="Label" hint="Label" title="Labels" icon={<TagIcon size={18} />} items={triage.labels} empty="Make a label from the sidebar to use it here." checkable />
					<Tool
						label={triage.read ? "Mark unread" : "Mark read"}
						keyName="U"
						icon={triage.read ? <EnvelopeSimpleIcon size={18} /> : <EnvelopeOpenIcon size={18} />}
						onClick={triage.onToggleRead}
					/>
					<Tool
						label={triage.starred ? "Unstar" : "Star"}
						keyName="S"
						icon={<StarIcon size={18} weight={triage.starred ? "fill" : "regular"} className={triage.starred ? "text-kumo-warning" : undefined} />}
						onClick={triage.onToggleStar}
					/>
					{triage.onRestore ? (
						<Tool label="Restore" icon={<ArrowCounterClockwiseIcon size={18} />} onClick={triage.onRestore} />
					) : triage.onDelete ? (
						<Tool label="Move to Trash" keyName="#" icon={<TrashIcon size={18} />} onClick={triage.onDelete} />
					) : null}
				</>
			)}
			<div className="ms-auto hidden md:block">
				<Tool label="Close" keyName="Esc" icon={<XIcon size={18} />} onClick={onClose} />
			</div>
		</div>
	);
}
