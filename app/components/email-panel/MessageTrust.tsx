import { Button } from "@cloudflare/kumo";
import { ShieldCheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "~/components/ui/Confirm";
import { useNotice } from "~/components/ui/notice";
import { aiApi } from "~/queries/ai";
import api from "~/services/api";

const trustKey = (mailboxId: string, messageId: string) => ["ai", mailboxId, "trust", messageId] as const;

export function useReportPhishing(mailboxId: string, messageId: string, onReported?: () => void) {
	const queryKey = trustKey(mailboxId, messageId);
	const cache = useQueryClient();
	const confirm = useConfirm();
	const notice = useNotice();
	const refresh = () => Promise.all([
		cache.invalidateQueries({ queryKey: ["unified-search"] }),
		cache.invalidateQueries({ queryKey: ["search-files"] }),
		cache.invalidateQueries({ queryKey: ["emails", mailboxId] }),
	]);
	const report = useMutation({
		mutationFn: () => aiApi.reportPhishing(mailboxId, messageId),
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
			notice.done("Reported and moved to Spam.", undo ? () => { void undo(); } : undefined);
			onReported?.();
		},
	});
	return () => confirm({
		title: "Report Phishing?",
		description: "Move this message to Spam.",
		confirmLabel: "Report phishing",
		action: async () => { await report.mutateAsync(); },
	});
}

export default function MessageTrust({ mailboxId, messageId, onReported }: {
	mailboxId: string;
	messageId: string;
	onReported?(): void;
}) {
	const { data } = useQuery({
		queryKey: trustKey(mailboxId, messageId),
		queryFn: () => aiApi.trust(mailboxId, messageId),
		staleTime: Infinity,
		retry: false,
	});
	const report = useReportPhishing(mailboxId, messageId, onReported);
	if (data?.trust === "reported") return <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
		<WarningCircleIcon size={16} aria-hidden="true" /> In Spam
	</p>;
	if (data?.trust === "verified_meta") return <p className="flex items-center gap-1.5 text-xs text-kumo-success">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified Meta sender
	</p>;
	if (data?.trust !== "suspected_phishing") return null;
	return <div className="flex flex-wrap items-center justify-between gap-1.5">
		<p className="flex items-center gap-1.5 text-sm font-medium text-kumo-danger">
			<WarningCircleIcon size={16} aria-hidden="true" /> Suspected phishing
		</p>
		<Button type="button" size="sm" variant="ghost" onClick={report}>Report phishing</Button>
	</div>;
}
