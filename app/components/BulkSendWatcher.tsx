import { useKumoToastManager } from "@cloudflare/kumo";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { ApiError } from "../../shared/api-request.ts";
import { useUIStore, type Campaign } from "~/hooks/useUIStore";
import { TemplateText } from "~/components/ui/TemplateText";
import { bulkSend, type BulkProgress } from "~/services/bulk-send";

const at = (iso: string) => {
	const date = new Date(iso);
	const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })}, ${time}`;
};

/** What a campaign's toast says: sending with its ETA, done with its time, or what failed with the way to fix it. */
export function campaignToast(campaign: Campaign, progress: BulkProgress) {
	const { sent, failed, unconfirmed, queued } = progress;
	const total = campaign.total.toLocaleString();
	if (queued > 0) {
		return {
			done: false,
			title: `${sent.toLocaleString()} of ${total} sent`,
			description: <>
				{campaign.subject && <>“<TemplateText text={campaign.subject} />”. </>}
				{[
					progress.pausedUntil ? `Amazon SES asked us to slow down; sending picks up at ${at(progress.pausedUntil)}.` : "",
					progress.etaAt ? `Done around ${at(progress.etaAt)}.` : "",
				].filter(Boolean).join(" ")}
			</>,
			variant: "default" as const,
		};
	}
	const finished = progress.finishedAt ? `, done at ${at(progress.finishedAt)}` : "";
	if (failed === 0 && unconfirmed === 0) return { done: true, title: `${sent.toLocaleString()} of ${total} sent${finished}`, description: campaign.subject && <>“<TemplateText text={campaign.subject} />”</>, variant: "default" as const };
	return {
		done: true,
		title: `${sent.toLocaleString()} of ${total} sent · ${[failed && `${failed.toLocaleString()} failed`, unconfirmed && `${unconfirmed.toLocaleString()} not confirmed`].filter(Boolean).join(" · ")}`,
		description: [
			failed > 0 && (progress.retryable.length > 0 ? "Retry sends the failed ones again." : "Open Sent to see who it did not reach."),
			unconfirmed > 0 && "It isn't certain those left; ask before sending again.",
		].filter(Boolean).join(" "),
		variant: "error" as const,
	};
}

/**
 * Every message sent to many people, watched to its outcome from anywhere in the app: the toast counts the sends and
 * says when it will be done, and stays after a reload. Mounted once at the root, beside the single-send watcher.
 */
export default function BulkSendWatcher() {
	const campaigns = useUIStore((state) => state.campaigns);
	return campaigns.map((campaign) => <CampaignWatch key={campaign.jobId} campaign={campaign} />);
}

function CampaignWatch({ campaign }: { campaign: Campaign }) {
	const toastManager = useKumoToastManager();
	const finishCampaign = useUIStore((state) => state.finishCampaign);
	const toastId = useRef<string | null>(null);
	const dismissed = useRef(false);
	const done = useRef(false);
	const progress = useQuery({
		queryKey: ["bulk-progress", campaign.mailboxId, campaign.jobId],
		queryFn: () => bulkSend.progress(campaign.mailboxId, campaign.jobId, 1),
		refetchInterval: (query) => (query.state.data && query.state.data.queued === 0 ? false : 2_000),
		retry: (count, error) => !(error instanceof ApiError && [403, 404].includes(error.status)) && count < 3,
	});

	useEffect(() => {
		if (progress.error instanceof ApiError && [403, 404].includes(progress.error.status)) finishCampaign(campaign.jobId);
	}, [progress.error]);

	useEffect(() => {
		const data = progress.data;
		if (!data) return;
		const copy = campaignToast(campaign, data);
		done.current = copy.done;
		const retry = copy.done && data.retryable.length > 0
			? [{
					children: `Retry ${data.retryable.length.toLocaleString()}`,
					variant: "secondary" as const,
					size: "sm" as const,
					onClick: () => {
						void Promise.allSettled(data.retryable.map(({ id }) => bulkSend.retry(campaign.mailboxId, id))).then(() => void progress.refetch());
					},
				}]
			: undefined;
		// A clean finish says so for a while; sending and failures stay until read.
		const content = { title: copy.title, description: copy.description || undefined, variant: copy.variant, timeout: copy.done && copy.variant === "default" ? 15_000 : 0, actions: retry };
		// Closing the toast while it sends only hides the count; the outcome still arrives as a fresh toast.
		if (!copy.done && dismissed.current) return;
		if (toastId.current) toastManager.update(toastId.current, content);
		else {
			toastId.current = toastManager.add({
				...content,
				// It stays for minutes, so it waits at the page's foot rather than over a message being written.
				data: { ambient: true },
				onClose: () => {
					toastId.current = null;
					if (done.current) finishCampaign(campaign.jobId);
					else dismissed.current = true;
				},
			});
		}
	}, [progress.data]);

	return null;
}
