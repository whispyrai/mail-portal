import { Button } from "@cloudflare/kumo";
import { SparkleIcon, XIcon } from "@phosphor-icons/react";
import type { RowAction } from "~/components/EmailRow";
import { useUIStore } from "~/hooks/useUIStore";
import { recipientOf } from "~/lib/mail-participants";
import { useStopWaiting } from "~/queries/waiting";
import type { CrossMailboxRow } from "../../../shared/conversation";

/**
 * What a Waiting on them row adds to the one conversation row: who we wrote to and their company, the follow-up one tap
 * away (the conversation opens and the reply starts under it, already written), and Stop waiting in its menu.
 * Beside an open conversation the follow-up button is its icon alone.
 */
export function useWaitingRow(reading: boolean) {
	const requestThreadAction = useUIStore((state) => state.requestThreadAction);
	const stop = useStopWaiting();
	return (row: CrossMailboxRow, open: () => void) => {
		const recipient = recipientOf(row.recipient ?? "");
		// A row the server named carries its company only when the name is a person's; otherwise the name is the company.
		const company = row.follow_up_name ? row.follow_up_company : recipient.company;
		return {
			correspondent: { address: recipient.address, name: row.follow_up_name || recipient.name },
			note: company ? <span dir="auto" className="truncate text-xs text-kumo-subtle">{company}</span> : undefined,
			action: <Button variant="ghost" size="sm" shape={reading ? "square" : undefined} className="shrink-0 text-ai" aria-label="Draft follow-up" icon={<SparkleIcon size={15} />} onClick={() => {
				open();
				requestThreadAction({ emailId: row.id, action: "reply", aiDraft: "follow-up" });
			}}>{!reading && <span>Draft<span className="hidden @xl:inline"> follow-up</span></span>}</Button>,
			menuExtra: [{ key: "stop-waiting", label: "Stop waiting", icon: <XIcon size={16} />, run: () => {
				if (!stop.isPending) stop.mutate({ mailboxId: row.mailboxId, conversationId: row.conversation_id });
			} }] satisfies RowAction[],
		};
	};
}
