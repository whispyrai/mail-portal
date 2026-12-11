import { Tabs } from "@cloudflare/kumo";
import { useLocation, useParams } from "react-router";
import MailboxSplitView from "~/components/MailboxSplitView";
import { useUIStore } from "~/hooks/useUIStore";
import { listKey, listScroll, useListConversation } from "./list-conversation";
import { useCallback, useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { holdRowsStill } from "~/lib/still-rows";

export function MailPage({ title, titleExtra, description, tabs, active, onTab, children }: { title: string; titleExtra?: ReactNode; description?: string; tabs?: Tab[]; active?: string; onTab?(value: string): void; children: ReactNode }) {
	const { pathname, search } = useLocation();
	const { conversationId } = useParams();
	const content = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const frame = requestAnimationFrame(() => {
			const tab = header.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
			const strip = tab?.closest<HTMLElement>('[role="tablist"]');
			if (!tab || !strip) return;
			const selected = tab.getBoundingClientRect();
			const visible = strip.getBoundingClientRect();
			const offset = selected.right > visible.right ? Math.ceil(selected.right - visible.right)
				: selected.left < visible.left ? Math.floor(selected.left - visible.left)
				: 0;
			if (offset) strip.scrollBy({ left: offset, behavior: "instant" });
		});
		return () => cancelAnimationFrame(frame);
	}, [active, tabs?.length]);
	const key = listKey(pathname, search);
	// The tab names the view in front of the person: this page, unless a conversation is open over it (it names itself).
	useEffect(() => { if (!conversationId && title) document.title = title; }, [title, conversationId, key]);
	useLayoutEffect(() => {
		const list = content.current;
		if (conversationId || !list) return;
		// A list comes back where it was left; a new tab or a new search starts at its top.
		list.scrollTop = listScroll.get(key) ?? 0;
	}, [conversationId, key]);
	const listRef = useCallback((node: HTMLDivElement) => {
		content.current = node;
		const release = holdRowsStill(node);
		return () => {
			release();
			content.current = null;
		};
	}, []);
	// In a split view it shares the list pane with the toast slot under it, so it flexes rather than taking the full height.
	return <div className="@container flex h-full min-h-0 min-w-0 flex-1 flex-col">
		{/* The header is the tabs' container too, so they measure the room inside its padding, as in a mailbox's Inbox. */}
		<div ref={header} className="@container flex shrink-0 flex-col gap-1 border-b border-kumo-line px-4 pt-2 @2xl:flex-row @2xl:flex-wrap @2xl:items-baseline @2xl:justify-between @2xl:gap-x-4 md:px-6">
			<div className="min-w-0 py-1.5">
				<h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold text-kumo-default">{title || "\u00a0"}{titleExtra}</h1>
				{description && <p className="mt-1 text-sm text-kumo-subtle">{description}</p>}
			</div>
			{tabs && <PageTabs tabs={tabs} active={active} onTab={onTab} className="@max-2xl:-ms-2" />}
		</div>
		<div ref={listRef} data-mail-list-scroll className="min-h-0 flex-1 overflow-y-auto">{children}</div>
	</div>;
}

type Tab = { value: string; label: ReactNode };

/**
 * A page's tabs. Every section stays in sight: in a narrow list (a phone, or beside an open conversation) they take their
 * own row from the start, so counts arriving never move them; they wrap rather than scroll sideways, in even rows when
 * narrow so no tab is left alone (two to a row for four tabs on a phone, else three), each column as wide as its longest name.
 */
export function PageTabs({ tabs, active, onTab, className = "" }: { tabs: Tab[]; active?: string; onTab?(value: string): void; className?: string }) {
	// Four tabs take two rows of two only where one row would not fit: under 24rem, or 28rem once they carry counts.
	const grid = tabs.length === 4 ? "grid-cols-[repeat(2,auto)] justify-start @max-[24rem]:grid @max-[28rem]:has-[[aria-label$=unread]]:grid" : tabs.length > 3 ? "@max-md:grid @max-md:grid-cols-[repeat(3,auto)]" : "";
	return <Tabs variant="underline" className={`min-w-0 max-w-full ${className}`} listClassName={`h-auto flex-wrap gap-x-1 gap-y-0 border-0 pb-0 ${grid}`} indicatorClassName="hidden" value={active} onValueChange={(value) => onTab?.(String(value))} tabs={tabs.map((tab) => ({
		...tab,
		className: "shrink-0 rounded-none border-b-2 border-transparent py-2 aria-selected:border-kumo-brand",
	}))} />;
}

export function MailListPage(props: Parameters<typeof MailPage>[0]) {
	const { conversationId } = useParams();
	const { close } = useListConversation();
	useEffect(() => {
		useUIStore.getState().selectEmail(conversationId ?? null);
	}, [conversationId]);
	useEffect(() => useUIStore.subscribe((next, previous) => {
		if (conversationId && next.panelCloses !== previous.panelCloses) close();
	}), [close, conversationId]);
	return <MailboxSplitView selectedEmailId={conversationId ?? null}><MailPage {...props} /></MailboxSplitView>;
}

export function MoreRows({ enabled, load }: { enabled: boolean; load(): void }) {
	const node = useRef<HTMLDivElement>(null);
	const current = useRef(load);
	current.current = load;
	useEffect(() => {
		if (!enabled || !node.current) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) current.current();
		}, { rootMargin: "250px" });
		observer.observe(node.current);
		return () => observer.disconnect();
	}, [enabled]);
	return <div ref={node} aria-hidden="true" />;
}
