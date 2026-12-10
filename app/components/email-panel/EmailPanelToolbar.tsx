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
	StarIcon,
	TagIcon,
	TrashIcon,
	XIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useIsPhone } from "~/components/ui/Sheet";
import PanelMenu, { PHONE_TOOL, type PanelMenuItem } from "./PanelMenu";

/** A toolbar button whose tooltip names it and its keyboard key. */
function Tool({ label, short, keyName, icon, onClick, disabled, className }: { label: string; short?: string; keyName?: string; icon: ReactNode; onClick(): void; disabled?: boolean; className?: string }) {
	const phone = useIsPhone();
	if (phone && short) return <Button variant="ghost" onClick={onClick} disabled={disabled} aria-label={label} className={`${PHONE_TOOL} ${className ?? ""}`}>{icon}<span>{short}</span></Button>;
	return (
		<Tooltip content={keyName ? <span>{label} <kbd className="ms-1 rounded-sm bg-kumo-fill px-1 text-xs">{keyName}</kbd></span> : label} side="bottom" asChild>
			<Button variant="ghost" shape="square" size={phone ? "base" : "sm"} icon={icon} onClick={onClick} disabled={disabled} aria-label={label} aria-keyshortcuts={keyName} className={className} />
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
export default function EmailPanelToolbar({ onClose, outbox, triage, composing }: {
	onClose(): void;
	outbox?: boolean;
	triage?: Triage;
	/** A reply is open under the conversation: on a phone its own bar takes the bottom. */
	composing?: boolean;
}) {
	return (
		// On a phone the actions sit at the bottom, under the thumb.
		<div data-thread-toolbar={composing ? undefined : ""} className={`flex shrink-0 items-center gap-0.5 border-kumo-line px-2 py-1.5 max-md:order-last max-md:border-t max-md:pb-safe md:border-b md:px-4 ${composing ? "max-md:hidden" : ""}`}>
			<Button variant="ghost" shape="square" size="base" icon={<ArrowLeftIcon size={18} className="rtl:-scale-x-100" />} onClick={onClose} aria-label="Back to list" className="shrink-0 md:hidden" />
			{outbox && <span className="px-2 text-sm font-medium text-kumo-subtle">Delivery Details</span>}
			{triage && (
				<>
					{triage.onArchive && <Tool label="Archive" short="Archive" keyName="E" icon={<ArchiveIcon size={18} />} onClick={triage.onArchive} />}
					{triage.onLater && <Tool label="Later" short="Later" keyName="H" icon={<ClockIcon size={18} />} onClick={triage.onLater} />}
					<PanelMenu label="Move to folder" short="Move" hint="Move to folder" title="Move To" icon={<FolderSimpleIcon size={18} />} items={triage.moveTargets} />
					<PanelMenu label="Label" short="Label" hint="Label" title="Labels" icon={<TagIcon size={18} />} items={triage.labels} empty="Make a label from the sidebar to use it here." checkable />
					<Tool
						label={triage.read ? "Mark unread" : "Mark read"}
						short={triage.read ? "Unread" : "Read"}
						keyName="U"
						icon={triage.read ? <EnvelopeSimpleIcon size={18} /> : <EnvelopeOpenIcon size={18} />}
						onClick={triage.onToggleRead}
					/>
					<Tool
						label={triage.starred ? "Unstar" : "Star"}
						short={triage.starred ? "Unstar" : "Star"}
						keyName="S"
						icon={<StarIcon size={18} weight={triage.starred ? "fill" : "regular"} className={triage.starred ? "text-kumo-warning" : undefined} />}
						onClick={triage.onToggleStar}
					/>
					{triage.onRestore ? (
						<Tool label="Restore" short="Restore" icon={<ArrowCounterClockwiseIcon size={18} />} onClick={triage.onRestore} />
					) : triage.onDelete ? (
						<Tool label="Move to Trash" short="Trash" keyName="#" icon={<TrashIcon size={18} />} onClick={triage.onDelete} />
					) : null}
				</>
			)}
			<div className="ms-auto hidden md:block">
				<Tool label="Close" keyName="Esc" icon={<XIcon size={18} />} onClick={onClose} />
			</div>
		</div>
	);
}
