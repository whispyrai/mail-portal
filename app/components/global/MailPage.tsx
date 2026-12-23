import { Tabs } from "@cloudflare/kumo";
import { useLocation, useParams } from "react-router";
import MailboxSplitView from "~/components/MailboxSplitView";
import { useUIStore } from "~/hooks/useUIStore";
import { listKey, useListConversation } from "./list-conversation";
import { useListPlace } from "./list-memory";
import { MailboxName } from "./MailboxScope";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * A page of mail: its header (title, tabs), then its list in its own scroller, which comes back where it was left.
 * `selection` (the bar for ticked rows) lies over the header while it shows, so ticking a row never moves the rows.
 */
export function MailPage({ title, titleContent, compactTabs, headerDir, titleExtra, action, description, tabs, active, onTab, selection, children }: { title: string; titleContent?: ReactNode; compactTabs?: boolean; headerDir?: "ltr" | "rtl"; /** The mailbox the page shows. */ titleExtra?: ReactNode; /** What can be done to the whole page, at the end of its header. */ action?: ReactNode; description?: string; tabs?: Tab[]; active?: string; onTab?(value: string): void; selection?: ReactNode; children: ReactNode }) {
	const { pathname, search } = useLocation();
	const { conversationId } = useParams();
	const list = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const header = useRef<HTMLDivElement>(null);
	// The chosen tab is scrolled into its strip once the strip is laid out, before it paints.
	useLayoutEffect(() => {
		const tab = header.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
		const strip = tab?.closest<HTMLElement>('[role="tablist"]');
		if (!tab || !strip) return;
		const selected = tab.getBoundingClientRect();
		const visible = strip.getBoundingClientRect();
		const offset = selected.right > visible.right ? Math.ceil(selected.right - visible.right)
			: selected.left < visible.left ? Math.floor(selected.left - visible.left)
			: 0;
		if (offset) strip.scrollBy({ left: offset, behavior: "instant" });
	}, [active, tabs?.length]);
	const key = listKey(pathname, search);
	// The tab names the view in front of the person: this page, unless a conversation is open over it (it names itself).
	useEffect(() => { if (!conversationId && title) document.title = title; }, [title, conversationId, key]);
	useListPlace(list, content);
	// In a split view it shares the list pane with the toast slot under it, so it flexes rather than taking the full height.
	return <div className="@container flex h-full min-h-0 min-w-0 flex-1 flex-col">
		{/* The header is the tabs' container too, so they measure the room inside its padding, as in a mailbox's Inbox. */}
		<div ref={header} dir={headerDir} className={`@container relative flex shrink-0 gap-1 border-b border-kumo-line px-4 pt-2 md:px-6 ${compactTabs ? "items-center justify-between gap-2" : "flex-col @2xl:flex-row @2xl:flex-wrap @2xl:items-baseline @2xl:justify-between @2xl:gap-x-4"}`}>
			{selection && <div className="absolute inset-0 z-10 flex flex-col justify-center bg-kumo-base">{selection}</div>}
			<div className={`flex min-w-0 items-center justify-between gap-2 py-1.5 ${tabs ? "" : "@2xl:flex-1"}`}>
				<div className="min-w-0">
					<h1 className="flex min-h-7 items-baseline gap-2 text-xl font-semibold text-kumo-default">{titleContent ?? (title || "\u00a0")}{titleExtra}</h1>
					{description && <p className="mt-1 text-sm text-kumo-subtle">{description}</p>}
				</div>
				{action}
			</div>
			{tabs && <PageTabs tabs={tabs} active={active} onTab={onTab} className={compactTabs ? "shrink-0" : "@max-2xl:-ms-2"} />}
		</div>
		<div ref={list} data-mail-list-scroll className="min-h-0 flex-1 overflow-y-auto"><div ref={content}>{children}</div></div>
	</div>;
}

type Tab = { value: string; label: ReactNode };

/**
 * A page's tabs. Every section stays in sight: in a narrow list (a phone, or beside an open conversation) they take their
 * own row; they wrap rather than scroll sideways, in even rows when
 * narrow so no tab is left alone (two to a row for four tabs on a phone, else three), each column as wide as its longest name.
 */
export function PageTabs({ tabs, active, onTab, className = "" }: { tabs: Tab[]; active?: string; onTab?(value: string): void; className?: string }) {
	// Four tabs take two rows of two only where one row would not fit.
	const grid = tabs.length === 4 ? "grid-cols-[repeat(2,auto)] justify-start @max-[24rem]:grid" : tabs.length > 3 ? "@max-md:grid @max-md:grid-cols-[repeat(3,auto)]" : "";
	return <Tabs variant="underline" className={`min-w-0 max-w-full ${className}`} listClassName={`h-auto flex-wrap gap-x-1 gap-y-0 border-0 pb-0 ${grid}`} indicatorClassName="hidden" value={active} onValueChange={(value) => onTab?.(String(value))} tabs={tabs.map((tab) => ({
		...tab,
		className: "shrink-0 rounded-none border-b-2 border-transparent py-2 aria-selected:border-kumo-brand",
	}))} />;
}

/** A list's page: its title with the mailbox it shows beside it, the list, and the conversation open over it. */
export function MailListPage({ panel, ...props }: Parameters<typeof MailPage>[0] & { panel?: ReactNode }) {
	const { conversationId } = useParams();
	const { close } = useListConversation();
	useEffect(() => {
		useUIStore.getState().selectEmail(conversationId ?? null);
	}, [conversationId]);
	useEffect(() => useUIStore.subscribe((next, previous) => {
		if (conversationId && next.panelCloses !== previous.panelCloses) close();
	}), [close, conversationId]);
	return <MailboxSplitView selectedEmailId={conversationId ?? null} panel={panel}><MailPage {...props} titleExtra={<MailboxName />} /></MailboxSplitView>;
}

/** Loads the next page while the end of the rows is near: its marker lies over their last stretch, so any scroller shows it in time. */
export function MoreRows({ enabled, load }: { enabled: boolean; load(): void }) {
	const node = useRef<HTMLDivElement>(null);
	const current = useRef(load);
	current.current = load;
	useEffect(() => {
		if (!enabled || !node.current) return;
		const observer = new IntersectionObserver((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) current.current();
		});
		observer.observe(node.current);
		return () => observer.disconnect();
	}, [enabled]);
	return <div aria-hidden="true" className="relative"><div ref={node} className="pointer-events-none absolute bottom-0 h-64 w-px" /></div>;
}
