import { Button } from "@cloudflare/kumo";
import { ArrowClockwiseIcon, PencilSimpleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { ApiError } from "shared/api-request";
import { mailApi } from "shared/mail-api";
import { useNotice } from "~/components/ui/notice";
import { isolateLtrRuns } from "~/lib/bidi";
import { useRetryOutboundDelivery } from "~/queries/emails";

/** Why one sent message did not arrive; null when it did (the API answers 404). */
function useDeliveryFailure(mailboxId: string, emailId: string, enabled: boolean) {
	return useQuery({
		queryKey: ["delivery-failure", mailboxId, emailId],
		queryFn: () =>
			mailApi.deliveryFailure(mailboxId, emailId).then(
				({ failure }) => failure,
				(error: unknown) => {
					if (error instanceof ApiError && error.status === 404) return null;
					throw error;
				},
			),
		enabled,
		retry: false,
	});
}

/** A failed delivery said on the message itself, with its fix (J21). Renders nothing unless the message failed (law 8.7). */
export default function DeliveryFailureNotice({ mailboxId, emailId, enabled, onFix }: {
	mailboxId: string;
	emailId: string;
	enabled: boolean;
	/** Opens the composer with this message's content and the bad address selected. */
	onFix(badAddress: string): void;
}) {
	const { data: failure } = useDeliveryFailure(mailboxId, emailId, enabled);
	const retry = useRetryOutboundDelivery();
	const notice = useNotice();
	if (!failure) return null;
	const reason = failure.reason.charAt(0).toLowerCase() + failure.reason.slice(1);
	const who = failure.recipients.join(", ");
	const resend = () =>
		retry.mutate(
			{ mailboxId, deliveryId: failure.deliveryId, acknowledgeDuplicateRisk: false },
			{ onSuccess: () => notice.done("Sending again"), onError: (error) => notice.failed("Couldn't send it again", error, resend) },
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
				<Button size="sm" variant="secondary" icon={<ArrowClockwiseIcon size={16} />} loading={retry.isPending} disabled={retry.isPending} onClick={resend} className="shrink-0 max-sm:w-full">
					Send again
				</Button>
			) : failure.fix === "edit" ? (
				<Button size="sm" variant="secondary" icon={<PencilSimpleIcon size={16} />} onClick={() => onFix(failure.recipients[0] ?? "")} className="shrink-0 max-sm:w-full">
					Fix and resend
				</Button>
			) : null}
		</div>
	);
}
