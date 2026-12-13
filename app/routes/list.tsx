import { Button } from "@cloudflare/kumo";
import { CheckIcon, FileIcon, PaperPlaneTiltIcon, TrashIcon, XIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import BatchTriageToolbar, { type BulkAction } from "~/components/BatchTriageToolbar";
import { CampaignRowStatus } from "~/components/CampaignPanel";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { useCrossList } from "~/components/global/cross-list";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { TemplateText } from "~/components/ui/TemplateText";
import { conversationIdOf } from "~/queries/conversations";
import { useSendLookup } from "~/queries/operations";
import { hitKey, useList, type Hit } from "~/queries/lists";
import SendRowNote from "~/components/SendRowNote";
import { inFlight } from "../../shared/operation.ts";
import { Folders } from "../../shared/folders";
import { LIST_LABELS } from "../../shared/lists";

const CampaignPanel = lazy(() => import("~/components/CampaignPanel"));
const OutboundDeliveryActions = lazy(() => import("~/components/OutboundDeliveryActions"));

type Name = "done" | "trash" | "sent" | "drafts";

/** Each of these lists: the folder its rows open in, what can be done to many at once, and what it says when empty. */
const LISTS: Record<Name, { folder: string; bulk: BulkAction[]; icon: ReactNode; empty: string; description?: string }> = {
	done: { folder: Folders.ARCHIVE, bulk: ["read", "unread", "later", "trash"], icon: <CheckIcon size={20} />, empty: "Conversations you mark Done are kept here. Move one to the Inbox to pick it up again." },
	trash: { folder: Folders.TRASH, bulk: ["read", "unread"], icon: <TrashIcon size={20} />, empty: "Conversations you delete wait here, ready to restore." },
	sent: { folder: Folders.SENT, bulk: ["later", "trash"], icon: <PaperPlaneTiltIcon size={20} />, empty: "Mail you send shows up here." },
	drafts: { folder: Folders.DRAFT, bulk: [], icon: <FileIcon size={20} />, empty: "Mail you start and keep for later waits here." },
};

/**
 * Done, Trash, Sent and Drafts: lists of the one list engine over the person's mailboxes, or the one `?mailbox=` names.
 * Sent shows what is still on its way out at its top, and a message sent to many people as one row that opens its campaign.
 */
export default function PlaceList() {
	const { pathname } = useLocation();
	const name = pathname.split("/")[1] as Name;
	const config = LISTS[name];
	const [params, setParams] = useSearchParams();
	const mailbox = params.get("mailbox");
	const campaign = name === "sent" ? params.get("campaign") : null;
	const campaignBox = name === "sent" ? params.get("campaignMailbox") : null;
	const navigate = useNavigate();
	const opened = useParams();
	const cache = useQueryClient();
	const list = useList(name, { mailbox });
	const sending = useList("sending", { mailbox, enabled: name === "sent" });
	// How each send went is its operation; the live feed moves it, nothing here asks again.
	const sends = useSendLookup();
	// A campaign on its way out is one row; once a copy reaches Sent, Sent's own row for it stands alone.
	const inSent = new Set(list.hits.flatMap((hit) => hit.email.bulk_job_id ? [hit.email.bulk_job_id] : []));
	const outgoing = name === "sent" ? sending.hits.filter((hit) => {
		if (hit.email.bulk_job_id && inSent.has(hit.email.bulk_job_id)) return false;
		const state = sends.send(hit.mailboxId, hit.email.id)?.state;
		return state !== "done" && state !== "cancelled";
	}) : [];
	const leaving = outgoing.filter((hit) => { const send = sends.send(hit.mailboxId, hit.email.id); return !send || inFlight(send); }).length;
	const [wasLeaving, setWasLeaving] = useState(0);
	useEffect(() => {
		// One that left (sent, or failed) moves to its place in Sent at once.
		if (leaving < wasLeaving) void cache.invalidateQueries({ queryKey: ["lists"] });
		setWasLeaving(leaving);
	}, [leaving]);
	const rows: Hit[] = [...outgoing, ...list.hits];
	const selectable = rows.filter((hit) => !hit.email.bulk_job_id);
	const bulk = new Set(config.bulk);
	const openConversation = useOpenConversation();
	const open = (hit: Hit) => openConversation(hit.mailboxId, hit.email.folder_id === Folders.OUTBOX ? Folders.OUTBOX : config.folder, hit.email);
	const cross = useCrossList(selectable, { bulk, open, loadAll: list.hasMore ? list.loadAll : undefined });
	const label = LIST_LABELS[name];
	const filter = mailbox && <span className="inline-flex items-center gap-1 rounded-full bg-kumo-tint py-0.5 ps-2.5 pe-1 text-sm text-kumo-strong">
		<bdi dir="ltr">{mailbox}</bdi>
		<Button variant="ghost" shape="square" size="xs" icon={<XIcon size={12} />} aria-label="Show every mailbox" onClick={() => setParams({})} />
	</span>;
	const campaignRow = campaign ? rows.find((hit) => hit.email.bulk_job_id === campaign) : undefined;
	const closeCampaign = () => navigate({ pathname: `/${name}`, search: mailbox ? `?${new URLSearchParams({ mailbox })}` : "" }, { replace: true, preventScrollReset: true });
	return <MailListPage title={label} titleExtra={filter || undefined}
		panel={campaign && (campaignBox ?? campaignRow?.mailboxId) && <Suspense><CampaignPanel mailboxId={(campaignBox ?? campaignRow?.mailboxId)!} jobId={campaign} subject={campaignRow?.email.subject ?? ""} onClose={closeCampaign} /></Suspense>}>
		{list.pending ? <SkeletonRows label="Loading conversations" /> : list.error ? <ErrorState title={`${label} Could Not Load`} onRetry={list.retry} />
			: !rows.length ? <EmptyState icon={config.icon} title={label} description={config.empty} />
			: <>
				{bulk.size > 0 && selectable.length > 0 && <BatchTriageToolbar loadedCount={selectable.length} totalCount={list.total + outgoing.length} selectedCount={cross.picked.length} selecting={cross.selecting} allowed={bulk}
					onToggleAll={cross.toggleAll} onClear={cross.clear} onAction={cross.runBulk} onMakeRule={cross.makeRule} />}
				<div role="list" aria-label={`${label} conversations`}>
					{rows.map((hit) => {
						const { email } = hit;
						if (email.bulk_job_id) return <div key={`campaign:${hit.mailboxId}:${email.bulk_job_id}`} data-email-id={email.id} role="listitem">
							<Link data-row-open to={{ pathname: `/${name}`, search: `?${new URLSearchParams({ ...(mailbox ? { mailbox } : {}), campaign: email.bulk_job_id, campaignMailbox: hit.mailboxId })}` }}
								className={`flex items-center gap-3 border-b border-kumo-line px-4 py-2.5 hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring ${campaign === email.bulk_job_id ? "bg-kumo-tint" : ""}`}>
								<PaperPlaneTiltIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
								<span className="min-w-0 flex-1">
									<span dir="auto" className="block truncate text-sm font-medium">{email.subject ? <TemplateText text={email.subject} /> : "Message to many people"}</span>
									<span className="text-xs text-kumo-subtle tabular-nums"><CampaignRowStatus mailboxId={hit.mailboxId} email={email} /></span>
								</span>
							</Link>
						</div>;
						const stillSending = email.folder_id === Folders.OUTBOX;
						const send = sends.send(hit.mailboxId, email.id);
						return <CrossMailboxRow key={hitKey(hit)} email={email} mailboxId={hit.mailboxId} folderId={stillSending ? Folders.OUTBOX : config.folder} showMailbox={!mailbox} listFolder={config.folder}
							keyboardTarget={cross.cursor === hitKey(hit) && opened.conversationId !== conversationIdOf(email)}
							checked={bulk.size ? cross.selection.has(hitKey(hit)) : undefined} onCheck={bulk.size ? (range: boolean) => cross.check(hit, range) : undefined}
							menuExtra={bulk.size ? [cross.similarAction(hit)] : undefined}
							trailing={stillSending && send ? <Suspense><OutboundDeliveryActions operation={send} compact /></Suspense> : undefined}
							note={stillSending ? undefined : <SendRowNote operation={send} />} />;
					})}
				</div>
			</>}
		{list.moreError && <ErrorState title="More Conversations Could Not Load" onRetry={list.loadMore} />}
		{list.loadingMore && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={list.hasMore && !list.loadingMore && !list.moreError} load={list.loadMore} />
		{cross.dialogs}
	</MailListPage>;
}
