import { CheckIcon, ClockIcon, EnvelopeOpenIcon, EnvelopeSimpleIcon, TrashIcon, TrayIcon } from "@phosphor-icons/react";
import type { ActionId } from "~/lib/conversation-actions";

const ICONS = { done: CheckIcon, inbox: TrayIcon, later: ClockIcon, read: EnvelopeOpenIcon, unread: EnvelopeSimpleIcon, trash: TrashIcon } as const;

/** Each action's one icon, wherever it is offered. */
export function ActionIcon({ action, size = 16 }: { action: ActionId; size?: number }) {
	const Icon = ICONS[action];
	return <Icon size={size} />;
}
