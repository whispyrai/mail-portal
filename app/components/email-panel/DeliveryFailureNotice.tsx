import { Button } from "@cloudflare/kumo";
import { ArrowClockwiseIcon, ArrowBendDownRightIcon, PencilSimpleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { parseRecipientText } from "../../../shared/recipient-addresses.ts";
import { useNotice } from "~/components/ui/notice";
import { isolateLtrRuns } from "~/lib/bidi";
import { sendFailure, sendRecipients, sendStateLabel } from "~/lib/operation-copy";
import { useOperation, useRetryOperation, useSendsByEmail } from "~/queries/operations";
import type { Email } from "~/types";

/**
 * A sent message that did not arrive, said on the message from its send's operation, with its fix (J21). Once it was
 * fixed and sent again, it says how that resend went instead, and the fix lives on the resend. Renders nothing for a
 * message that arrived (law 8.7).
 */
export default function DeliveryFailureNotice({ mailboxId, email, onFix }: {
	mailboxId: string;
	email: Pick<Email, "id" | "recipient" | "cc" | "bcc">;
	/** Opens the composer with this message's content and the bad address selected. */
	onFix(badAddress: string): void;
}) {
	const operation = useSendsByEmail(mailboxId).get(email.id);
	const resend = useOperation(mailboxId, operation?.resentAs);
	const retry = useRetryOperation();
	const notice = useNotice();
	if (!operation || operation.state !== "failed") return null;
	if (operation.resentAs) {
		// Its own failure stands as history; what the person needs is whether the corrected copy arrived.
		const state = resend ? sendStateLabel(resend) : "Sending";
		return (
			<p role="status" className="mb-3 flex items-center gap-1.5 text-sm text-kumo-subtle">
				<ArrowBendDownRightIcon size={15} aria-hidden="true" className="shrink-0" />
				<span dir="auto" className="min-w-0 truncate">
					{isolateLtrRuns(`Sent again${resend ? ` to ${sendRecipients(resend.title)}` : ""} · ${state}`)}
				</span>
			</p>
		);
	}
	const failure = sendFailure(operation);
	const recipients = [email.recipient, email.cc, email.bcc].flatMap((field) => (field ? parseRecipientText(field) : []));
	const who = recipients.join(", ");
	const reason = failure.reason.charAt(0).toLowerCase() + failure.reason.slice(1);
	const sendAgain = () =>
		retry.mutate(
			{ operation },
			{ onError: (error) => notice.failed("Couldn't send it again", error, sendAgain) },
		);
	return (
		<div role="alert" className="mb-3 flex flex-col gap-2 rounded-lg bg-kumo-danger-tint px-3 py-2.5 sm:flex-row sm:items-center">
			<WarningCircleIcon size={18} weight="fill" aria-hidden="true" className="shrink-0 text-kumo-danger max-sm:hidden" />
			<div className="min-w-0 flex-1 text-sm">
				<p dir="auto" className="font-medium text-kumo-default">
					{isolateLtrRuns(who ? `Couldn't deliver to ${who}: ${reason}` : failure.reason)}
				</p>
				<p className="text-kumo-subtle">{failure.action}</p>
			</div>
			{failure.fix === "resend" ? (
				<Button size="sm" variant="secondary" icon={<ArrowClockwiseIcon size={16} />} loading={retry.isPending} disabled={retry.isPending} onClick={sendAgain} className="shrink-0 max-sm:w-full">
					Send again
				</Button>
			) : failure.fix === "edit" ? (
				<Button size="sm" variant="secondary" icon={<PencilSimpleIcon size={16} />} onClick={() => onFix(recipients[0] ?? "")} className="shrink-0 max-sm:w-full">
					Fix and resend
				</Button>
			) : null}
		</div>
	);
}
