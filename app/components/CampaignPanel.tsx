import { Button } from "@cloudflare/kumo";
import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { canStop, inFlight } from "../../shared/operation.ts";
import { campaignLine } from "~/lib/operation-copy";
import { useCancelOperation, useOperation, useRetryOperation } from "~/queries/operations";
import { Link } from "react-router";
import EmailPanelToolbar, { BackButton } from "~/components/email-panel/EmailPanelToolbar";
import { MoreRows } from "~/components/global/MailPage";
import { ErrorState } from "~/components/ui/ErrorState";
import { Initials } from "~/components/ui/PersonChip";
import { useIsPhone } from "~/components/ui/Sheet";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { TemplateText } from "~/components/ui/TemplateText";
import { messagePath } from "~/lib/mail-path";
import { bulkSend } from "~/services/bulk-send";
import type { Email } from "~/types";
import { NO_SUBJECT } from "~/lib/concepts";

const PAGE = 25;

const STATUS: Record<string, { label: string; tone: string }> = {
	replied: { label: "Replied", tone: "text-kumo-brand font-medium" },
	sent: { label: "Sent", tone: "text-kumo-subtle" },
	failed: { label: "Couldn't deliver", tone: "text-kumo-danger" },
	bounced: { label: "Couldn't deliver", tone: "text-kumo-danger" },
	cancelled: { label: "Canceled", tone: "text-kumo-subtle" },
	unknown: { label: "Not confirmed", tone: "text-kumo-warning" },
};
const SENDING = { label: "Sending", tone: "text-kumo-subtle" };

/**
 * A send to many people's line in Sent, read from its operation: "Sending 40 of 75" while copies are still going out,
 * counting up as they do, and "Sent to 75 people" once the last one has.
 */
export function CampaignRowStatus({ mailboxId, email }: { mailboxId: string; email: Email }) {
	const operation = useOperation(mailboxId, email.bulk_job_id);
	return operation ? campaignLine(operation) : "Sent to many people";
}

/**
 * A message sent to many people, opened from Sent: the message as written, and everyone it went to with what happened
 * (sent, replied, couldn't deliver), each person's own copy one click away.
 */
export default function CampaignPanel({ mailboxId, jobId, subject, onClose }: { mailboxId: string; jobId: string; subject: string; onClose(): void }) {
	const phone = useIsPhone();
	const operation = useOperation(mailboxId, jobId);
	const retry = useRetryOperation();
	const stop = useCancelOperation();
	const query = useInfiniteQuery({
		// Who got what is read again whenever the campaign's operation moves; nothing here polls.
		queryKey: ["bulk-recipients", mailboxId, jobId, operation?.updatedAt],
		queryFn: ({ pageParam }) => bulkSend.recipients(mailboxId, jobId, pageParam),
		initialPageParam: 1,
		getNextPageParam: (last, pages) => (last.recipients.length < PAGE ? undefined : pages.length + 1),
		placeholderData: keepPreviousData,
	});
	const first = query.data?.pages[0];
	const recipients = query.data?.pages.flatMap((page) => page.recipients) ?? [];
	const failed = operation?.progress?.failed ?? 0;
	const summary = operation ? [campaignLine(operation), first && first.replied > 0 && `${first.replied.toLocaleString()} replied`].filter((part): part is string => Boolean(part)) : [];
	return (
		<div className="flex h-full min-w-0 flex-col">
			<EmailPanelToolbar onClose={onClose} label="Sent to Many People" />
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className={`flex items-start gap-1 ${phone ? "py-1 ps-1 pe-4" : "px-4 pt-3 pb-2 md:px-6"}`}>
					{phone && <BackButton onClick={onClose} />}
					<div className={`min-w-0 flex-1 ${phone ? "py-1" : ""}`}>
						<h2 className="text-lg font-semibold text-kumo-default">{subject ? <TemplateText text={subject} /> : NO_SUBJECT}</h2>
						{/* The line keeps its room while the counts load, so the list under it never moves. */}
						<p className="mt-1 flex min-h-5 flex-wrap items-center gap-x-1.5 text-sm text-kumo-subtle">
							{summary.map((part, index) => <span key={part} className="whitespace-nowrap">{index > 0 && <span aria-hidden="true">· </span>}{part}</span>)}
							{operation && canStop(operation) && (
								<Button variant="secondary" size="xs" className="ms-1" loading={stop.isPending} onClick={() => stop.mutate(operation)}>Stop sending</Button>
							)}
							{operation && failed > 0 && !inFlight(operation) && operation.state !== "cancelled" && (
								<Button variant="secondary" size="xs" className="ms-1" loading={retry.isPending} onClick={() => retry.mutate({ operation })}>Retry {failed.toLocaleString()}</Button>
							)}
						</p>
					</div>
				</div>
				{query.isError && !first ? <ErrorState title="Recipients Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
					: !first ? <SkeletonRows count={6} label="Loading recipients" />
					: <div role="list" aria-label="Recipients" className="border-t border-kumo-line">
						{recipients.map((recipient) => {
							const status = STATUS[recipient.status] ?? SENDING;
							return <div key={recipient.emailId} role="listitem">
								<Link to={messagePath(mailboxId, recipient.emailId)} aria-label={`Open the copy sent to ${recipient.email}`}
									className="flex min-w-0 items-center gap-3 border-b border-kumo-line px-4 py-2.5 hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:px-6">
									<Initials name={recipient.email} />
									<bdi dir="ltr" className="min-w-0 flex-1 truncate text-sm font-medium text-kumo-default">{recipient.email}</bdi>
									<span className={`shrink-0 text-xs ${status.tone}`}>{status.label}</span>
								</Link>
							</div>;
						})}
						<MoreRows enabled={query.hasNextPage && !query.isFetchingNextPage} load={() => void query.fetchNextPage()} />
						{query.isFetchingNextPage && <SkeletonRows count={3} label="Loading more recipients" />}
					</div>}
			</div>
		</div>
	);
}
