import { Button } from "@cloudflare/kumo";
import { ShieldCheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "~/components/ui/Confirm";
import { useNotice } from "~/components/ui/notice";
import api from "~/services/api";
import { apiRequest, mailboxPath } from "../../../shared/api-request";
import type { SenderTrust } from "../../../shared/conversation";

const trustKey = (mailboxId: string, messageId: string) => ["ai", mailboxId, "trust", messageId] as const;
const mailboxAiPath = (mailboxId: string) => `${mailboxPath(mailboxId)}/ai`;

/** The sender trust of one received message; `unsafe` when it is suspected or reported phishing, `checked` once known. */
export function useMessageTrust(mailboxId: string, messageId: string, enabled = true) {
	const asks = enabled && mailboxId !== "" && messageId !== "";
	const { data, isFetched } = useQuery({
		queryKey: trustKey(mailboxId, messageId),
		queryFn: () => apiRequest<{ trust: SenderTrust }>("GET", `${mailboxAiPath(mailboxId)}/messages/${encodeURIComponent(messageId)}/trust`),
		staleTime: Infinity,
		retry: false,
		enabled: asks,
	});
	return {
		trust: data?.trust,
		unsafe: data?.trust === "suspected_phishing" || data?.trust === "reported",
		checked: !asks || isFetched,
	};
}

export function useReportPhishing(mailboxId: string, messageId: string, onReported?: () => void) {
	const queryKey = trustKey(mailboxId, messageId);
	const cache = useQueryClient();
	const ask = useConfirm();
	const notice = useNotice();
	const refresh = () => Promise.all([
		cache.invalidateQueries({ queryKey: ["unified-search"] }),
		cache.invalidateQueries({ queryKey: ["search-files"] }),
		cache.invalidateQueries({ queryKey: ["emails", mailboxId] }),
		cache.invalidateQueries({ queryKey: ["all-inboxes"] }),
	]);
	const report = useMutation({
		mutationFn: () => apiRequest<{ previousFolderId: string | null }>("POST", `${mailboxAiPath(mailboxId)}/messages/${encodeURIComponent(messageId)}/report-phishing`),
		onSuccess: ({ previousFolderId }) => {
			const prior = cache.getQueryData(queryKey);
			cache.setQueryData(queryKey, { trust: "reported" });
			void refresh();
			const undo = previousFolderId ? async () => {
				try {
					await api.moveEmail(mailboxId, messageId, previousFolderId);
					cache.setQueryData(queryKey, prior);
					void cache.invalidateQueries({ queryKey });
					await refresh();
				} catch (error) {
					notice.failed("Couldn't undo the phishing report", error);
				}
			} : undefined;
			notice.done("Reported and moved to Junk.", undo ? () => { void undo(); } : undefined);
			onReported?.();
		},
	});
	return () => ask({
		title: "Report Phishing?",
		description: "Move this message to Junk, with its links and replies turned off.",
		confirmLabel: "Report phishing",
		action: async () => { await report.mutateAsync(); },
	});
}

export default function MessageTrust({ mailboxId, messageId, sender, onReported }: {
	mailboxId: string;
	messageId: string;
	/** Whose domain signed it, named on the Verified line. */
	sender: string;
	onReported?(): void;
}) {
	const { trust } = useMessageTrust(mailboxId, messageId);
	const report = useReportPhishing(mailboxId, messageId, onReported);
	if (trust === "reported") return <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
		<WarningCircleIcon size={16} aria-hidden="true" /> Reported as phishing
	</p>;
	if (trust === "verified_meta_policy") return <p className="flex items-center gap-1.5 text-xs font-medium text-kumo-warning">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified Meta policy notice
	</p>;
	if (trust === "verified_meta") return <p className="flex items-center gap-1.5 text-xs text-kumo-success">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified Meta sender
	</p>;
	if (trust === "verified") return <p className="flex items-center gap-1.5 text-xs text-kumo-success">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified sender<span className="text-kumo-subtle">· signed by {senderDomain(sender)}</span>
	</p>;
	if (trust !== "suspected_phishing") return null;
	return <div className="flex flex-wrap items-center justify-between gap-1.5">
		<p className="flex items-center gap-1.5 text-sm font-medium text-kumo-danger">
			<WarningCircleIcon size={16} aria-hidden="true" /> Suspected phishing
			<span className="font-normal text-kumo-subtle">· Links and replies are off</span>
		</p>
		<Button type="button" size="sm" variant="ghost" onClick={report}>Report phishing</Button>
	</div>;
}

/** The domain an address belongs to, as its signature names it. */
export function senderDomain(sender: string) {
	return (/<([^<>]+)>\s*$/.exec(sender)?.[1] ?? sender).split("@").at(-1)!.trim().toLowerCase();
}
