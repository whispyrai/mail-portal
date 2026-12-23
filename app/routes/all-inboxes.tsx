import { Button } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useParams, useSearchParams } from "react-router";
import BatchTriageToolbar from "~/components/BatchTriageToolbar";
import { InboxZero } from "~/components/InboxZero";
import { CrossMailboxRow, useOpenConversation } from "~/components/global/CrossMailboxRow";
import { useCrossList } from "~/components/global/cross-list";
import { MailListPage, MoreRows } from "~/components/global/MailPage";
import { ErrorState } from "~/components/ui/ErrorState";
import { useIsPhone } from "~/components/ui/Sheet";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { actionsFor } from "~/lib/conversation-actions";
import { allUnread, conversationIdOf, handledToday, useRun, useUnread } from "~/queries/conversations";
import { prefetchConversation } from "~/queries/emails";
import { hitKey, useList } from "~/queries/lists";
import { useMailboxes } from "~/queries/mailboxes";
import { Folders } from "../../shared/folders";

const bulk = new Set(actionsFor("inbox"));

/** The Inbox: every conversation someone wrote in that is not put away, newest mail first, whoever sent it. */
export default function Inbox() {
	const [params] = useSearchParams();
	const mailbox = params.get("mailbox");
	const { mailboxId: openMailbox, conversationId } = useParams();
	const cache = useQueryClient();
	// A link straight to a conversation loads it first; the list behind it waits, so the two do not share the first second.
	const [conversationFirst, setConversationFirst] = useState(Boolean(openMailbox && conversationId));
	useEffect(() => {
		if (!openMailbox || !conversationId) return;
		void prefetchConversation(cache, openMailbox, conversationId).finally(() => setConversationFirst(false));
		void import("~/components/EmailPanel");
	}, []);
	const phone = useIsPhone();
	const listHidden = phone && Boolean(conversationId);
	const list = useList("inbox", { mailbox, enabled: !listHidden && !conversationFirst });
	const openConversation = useOpenConversation();
	const rows = useCrossList(list.hits, {
		bulk,
		open: (hit) => openConversation(hit.mailboxId, Folders.INBOX, hit.email),
		loadAll: list.hasMore ? list.loadAll : undefined,
	});
	return <MailListPage title="Inbox" action={<MarkAllRead mailbox={mailbox} />}
		selection={!listHidden && rows.picked.length > 0 && <BatchTriageToolbar loadedCount={list.hits.length} totalCount={list.total} selectedCount={rows.picked.length} selecting={rows.selecting} allowed={bulk}
			onToggleAll={rows.toggleAll} onClear={rows.clear} onAction={rows.runBulk} onMakeRule={rows.makeRule} />}>
		{listHidden ? null : list.pending ? <SkeletonRows /> : list.error ? <ErrorState title="Inbox Could Not Load" onRetry={list.retry} />
			: !list.hits.length && !list.hasMore ? <InboxZero handled={handledToday()} />
			: <div role="list" aria-label="Inbox">{list.hits.map((hit) => <CrossMailboxRow key={hitKey(hit)} email={hit.email} mailboxId={hit.mailboxId} folderId={Folders.INBOX} showMailbox={!mailbox}
				keyboardTarget={rows.cursor === hitKey(hit) && conversationId !== conversationIdOf(hit.email)}
				checked={rows.selection.has(hitKey(hit))} onCheck={(range: boolean) => rows.check(hit, range)} menuExtra={[rows.similarAction(hit)]} />)}</div>}
		{list.moreError && <ErrorState title="More Conversations Could Not Load" onRetry={list.loadMore} />}
		{list.loadingMore && <SkeletonRows count={3} label="Loading more conversations" />}
		<MoreRows enabled={!listHidden && list.canLoadMore} load={list.loadMore} />
		{rows.dialogs}
	</MailListPage>;
}

/** Marks every unread conversation of the Inbox on screen read, loaded or not; there while something is unread. */
function MarkAllRead({ mailbox }: { mailbox: string | null }) {
	const { data: boxes = [] } = useMailboxes();
	const unread = useUnread();
	const run = useRun();
	const targets = [...unread.mailboxes].flatMap(([id, conversations]) => conversations.size && (!mailbox || id === mailbox) ? [id] : []);
	if (!targets.length) return null;
	const count = mailbox ? unread.mailboxes.get(mailbox)!.size : unread.all;
	const shared = boxes.filter((box) => box.type === "SHARED" && targets.includes(box.id)).map((box) => box.email);
	return <Button variant="ghost" size="sm" className="shrink-0" onClick={() => run({
		command: { kind: "read", read: true },
		...allUnread(targets),
		done: `Marked read: ${count} conversation${count === 1 ? "" : "s"}`,
		detail: shared.length ? `${shared.length === 1 ? shared[0] : `${shared.length} shared mailboxes`}: read for the whole team.` : undefined,
		undone: "Marked unread again",
	})}>Mark All Read</Button>;
}
