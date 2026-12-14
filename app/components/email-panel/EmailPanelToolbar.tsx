// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Tooltip } from "@cloudflare/kumo";
import { ArrowLeftIcon, DotsThreeIcon, XIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useIsPhone } from "~/components/ui/Sheet";
import PanelMenu, { PHONE_TOOL, type PanelMenuItem } from "./PanelMenu";

/** `waiting`: in its place from the first paint, pressable once what it acts on has loaded, so the bar never re-lays out. */
export type ToolbarAction = { key: string; label: string; keyName?: string; icon: ReactNode; onClick(): void; waiting?: boolean };

const withKey = (label: string, keyName?: string) =>
	keyName ? <span>{label} <kbd className="ms-1 rounded-sm bg-kumo-fill px-1 text-xs">{keyName}</kbd></span> : label;

/** The way back to the list on a phone, at the start of the conversation's title. */
export function BackButton({ onClick }: { onClick(): void }) {
	return <Button variant="ghost" shape="square" size="base" icon={<ArrowLeftIcon size={18} className="rtl:-scale-x-100" />} onClick={onClick} aria-label="Back to list" className="shrink-0" />;
}

/**
 * The conversation's one action bar: its few actions as buttons, the rest under ⋯. On a phone it sits at the bottom,
 * under the thumb, and gives way to a reply's own bar; elsewhere it heads the pane with Close at its end.
 */
export default function EmailPanelToolbar({ onClose, label, actions = [], more = [], composing }: {
	onClose(): void;
	/** Names the pane when it has no actions of its own (a message on its way out). */
	label?: string;
	actions?: ToolbarAction[];
	more?: PanelMenuItem[];
	composing?: boolean;
}) {
	const phone = useIsPhone();
	const menu = more.length > 0 && <PanelMenu label="More actions" short="More" hint="More" title="This Conversation" icon={<DotsThreeIcon size={phone ? 20 : 18} weight="bold" />} items={more} />;
	if (phone) {
		if (composing || (actions.length === 0 && !menu)) return null;
		return (
			<div className="order-last flex shrink-0 items-center border-t border-kumo-line px-2 py-1 pb-safe">
				{actions.map((action) => (
					<Button key={action.key} variant="ghost" onClick={action.onClick} disabled={action.waiting} className={PHONE_TOOL}>{action.icon}<span>{action.label}</span></Button>
				))}
				{menu}
			</div>
		);
	}
	return (
		<div className="flex shrink-0 items-center gap-1 border-b border-kumo-line px-4 py-1.5">
			{label && <span className="px-2 text-sm font-medium text-kumo-subtle">{label}</span>}
			{actions.map((action) => (
				<Tooltip key={action.key} content={withKey(action.label, action.keyName)} side="bottom" asChild>
					<Button variant="ghost" size="sm" icon={action.icon} onClick={action.onClick} disabled={action.waiting} aria-keyshortcuts={action.keyName}>{action.label}</Button>
				</Tooltip>
			))}
			{menu}
			<Tooltip content={withKey("Close", "Esc")} side="bottom" asChild>
				<Button variant="ghost" shape="square" size="sm" icon={<XIcon size={18} />} onClick={onClose} aria-label="Close" aria-keyshortcuts="Esc" className="ms-auto" />
			</Tooltip>
		</div>
	);
}
