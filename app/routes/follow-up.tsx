import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { PaperPlaneTiltIcon, SparkleIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { asEmail, CrossMailboxRow } from "~/components/global/CrossMailboxRow";
import { MailPage } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { useUIStore } from "~/hooks/useUIStore";
import { useRowOverrides } from "~/queries/emails";
import { mailboxPath } from "~/lib/mail-path";
import { mailApi } from "../../shared/mail-api";
import type { CrossMailboxRow as Row } from "../../shared/conversation";

const key = ["follow-up"] as const;

export default function FollowUp() {
	const query = useQuery({ queryKey: key, queryFn: mailApi.followUp });
	const cache = useQueryClient();
	const toast = useKumoToastManager();
	const navigate = useNavigate();
	const startCompose = useUIStore((state) => state.startCompose);
	const dismiss = useMutation({
		mutationFn: ({ mailboxId, conversation_id }: Row) => mailApi.dismissFollowUp(mailboxId, conversation_id),
		onSuccess: (_, row) => cache.setQueryData<{ items: Row[] }>(key, (previous) => previous && ({ items: previous.items.filter((item) => item.mailboxId !== row.mailboxId || item.conversation_id !== row.conversation_id) })),
		onError: (error) => toast.add({ title: "Follow-up could not be dismissed", description: error.message, variant: "error" }),
	});
	const override = useRowOverrides();
	const rows = (query.data?.items ?? []).flatMap((row) => {
		const email = override(asEmail(row));
		return email ? [{ row, email }] : [];
	});
	return <MailPage title="Follow Up">
		{query.isPending ? <SkeletonRows /> : query.isError ? <ErrorState title="Follow Up Could Not Load" onRetry={() => void query.refetch()} retrying={query.isFetching} />
			: !rows.length ? <EmptyState title="You Are Caught Up" description="Mail waiting three days for a reply lands here." icon={<PaperPlaneTiltIcon size={20} />} />
			: <div role="list" aria-label="Conversations waiting for a reply">{rows.map(({ row, email }) => <CrossMailboxRow key={`${row.mailboxId}:${row.conversation_id}`} email={email} mailboxId={row.mailboxId} folderId={row.folder_id}
				action={<Button variant="ghost" size="sm" className="shrink-0 text-ai" aria-label="Draft follow-up" icon={<SparkleIcon size={15} />} onClick={async (event) => {
					event.stopPropagation();
					await navigate(mailboxPath(row.mailboxId, row.folder_id, row.conversation_id));
					startCompose({ mode: "reply", originalEmail: asEmail(row), aiDraft: "follow-up" });
				}}><span className="hidden sm:inline">Draft follow-up</span></Button>}
				menuExtra={[{ key: "dismiss", label: "Dismiss", icon: <XIcon size={16} />, run: () => { if (!dismiss.isPending) dismiss.mutate(row); } }]} />)}</div>}
	</MailPage>;
}
