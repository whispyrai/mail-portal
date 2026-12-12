import { Button } from "@cloudflare/kumo";
import { SparkleIcon } from "@phosphor-icons/react";
import { useUIStore } from "~/hooks/useUIStore";
import { recipientOf } from "~/lib/mail-participants";
import type { CrossMailboxRow } from "../../../shared/conversation";

/**
 * What a Waiting on them row adds to the one conversation row: who we wrote to and their company, the follow-up one tap
 * away (the conversation opens and the reply starts under it, already written), and Done like every other row.
 * Beside an open conversation the follow-up button is its icon alone.
 */
export function useWaitingRow(reading: boolean) {
	const requestThreadAction = useUIStore((state) => state.requestThreadAction);
	return (row: CrossMailboxRow, open: () => void) => {
		const recipient = recipientOf(row.recipient ?? "");
		// A row the server named carries its company only when the name is a person's; otherwise the name is the company.
		const company = row.follow_up_name ? row.follow_up_company : recipient.company;
		return {
			correspondent: { address: recipient.address, name: row.follow_up_name || recipient.name, company },
			action: <Button variant="ghost" size="xs" className="shrink-0 text-ai" aria-label="Draft follow-up" icon={<SparkleIcon size={14} />} onClick={() => {
				open();
				requestThreadAction({ emailId: row.id, action: "reply", aiDraft: "follow-up" });
			}}>{!reading && <span>Draft<span className="hidden @xl:inline"> follow-up</span></span>}</Button>,
			waiting: true,
		};
	};
}
