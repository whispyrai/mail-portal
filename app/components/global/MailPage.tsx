import { Tabs } from "@cloudflare/kumo";
import { useLocation, useParams } from "react-router";
import MailboxSplitView from "~/components/MailboxSplitView";
import { useUIStore } from "~/hooks/useUIStore";
import { listKey, listScroll, useListConversation } from "./list-conversation";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export function MailPage({ title, description, tabs, active, onTab, children }: { title: string; description?: string; tabs?: { value: string; label: string }[]; active?: string; onTab?(value: string): void; children: ReactNode }) {
	const { pathname, search } = useLocation();
	const { conversationId } = useParams();
	const content = useRef<HTMLDivElement>(null);
	const key = listKey(pathname, search);
	useEffect(() => { document.title = title; }, [title]);
	useLayoutEffect(() => {
		const list = content.current;
		if (conversationId || !list) return;
		// A list comes back where it was left; a new tab or a new search starts at its top.
		list.scrollTop = listScroll.get(key) ?? 0;
	}, [conversationId, key]);
	return <div className="flex h-full min-w-0 flex-col">
		<div className="flex shrink-0 flex-col gap-1 border-b border-kumo-line px-4 pt-2 sm:flex-row sm:flex-wrap sm:items-baseline sm:justify-between sm:gap-x-4 md:px-6">
			<div className="min-w-0 py-1.5">
				<h1 className="text-xl font-semibold text-kumo-default">{title}</h1>
				{description && <p className="mt-1 text-sm text-kumo-subtle">{description}</p>}
			</div>
			{tabs && <Tabs variant="underline" className="min-w-0 max-w-full" listClassName="h-auto flex-wrap gap-x-1 gap-y-0 border-0 pb-0" indicatorClassName="hidden" value={active} onValueChange={(value) => onTab?.(String(value))} tabs={tabs.map((tab) => ({
				...tab,
				className: "shrink-0 rounded-none border-b-2 border-transparent py-2 aria-selected:border-kumo-brand",
			}))} />}
		</div>
		<div ref={content} data-mail-list-scroll className="min-h-0 flex-1 overflow-y-auto">{children}</div>
	</div>;
}

export function MailListPage(props: Parameters<typeof MailPage>[0]) {
	const { conversationId } = useParams();
	const { close } = useListConversation();
	useEffect(() => {
		useUIStore.getState().selectEmail(conversationId ?? null);
	}, [conversationId]);
	useEffect(() => useUIStore.subscribe((next, previous) => {
		if (conversationId && previous.selectedEmailId === conversationId && !next.selectedEmailId && next.isComposing === previous.isComposing && next.composeOptions === previous.composeOptions) close();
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
