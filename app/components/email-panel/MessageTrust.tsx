import { Button } from "@cloudflare/kumo";
import { ShieldCheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "~/components/ui/Confirm";
import { useNotice } from "~/components/ui/notice";
import { aiApi } from "~/queries/ai";

export default function MessageTrust({ mailboxId, messageId, onReported }: {
	mailboxId: string;
	messageId: string;
	onReported?(): void;
}) {
	const queryKey = ["ai", mailboxId, "trust", messageId] as const;
	const { data } = useQuery({ queryKey, queryFn: () => aiApi.trust(mailboxId, messageId), staleTime: Infinity, retry: false });
	const cache = useQueryClient();
	const confirm = useConfirm();
	const notice = useNotice();
	const report = useMutation({
		mutationFn: () => aiApi.reportPhishing(mailboxId, messageId),
		onSuccess: () => {
			cache.setQueryData(queryKey, { trust: "reported" });
			notice.done("Reported and moved to Spam.");
			onReported?.();
		},
	});
	if (!data || data.trust === "reported") return null;
	if (data.trust === "verified_meta") return <p className="flex items-center gap-1.5 text-xs text-kumo-success">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified Meta sender
	</p>;
	const suspected = data.trust === "suspected_phishing";
	return <div className="flex flex-wrap items-center justify-between gap-1.5">
		{suspected && <p className="flex items-center gap-1.5 text-sm font-medium text-kumo-danger">
			<WarningCircleIcon size={16} aria-hidden="true" /> Suspected phishing
		</p>}
		<Button type="button" size="sm" variant="ghost" onClick={() => confirm({
			title: "Report Phishing?",
			description: "Move this message to Spam.",
			confirmLabel: "Report phishing",
			action: async () => { await report.mutateAsync(); },
		})}>Report phishing</Button>
	</div>;
}
