import { Tabs } from "@cloudflare/kumo";
import { useEffect, useRef, type ReactNode } from "react";

export function MailPage({ title, tabs, active, onTab, children }: { title: string; tabs?: { value: string; label: string }[]; active?: string; onTab?(value: string): void; children: ReactNode }) {
	const tabStrip = useRef<HTMLDivElement>(null);
	useEffect(() => { document.title = title; }, [title]);
	useEffect(() => {
		const strip = tabStrip.current;
		if (strip && strip.scrollWidth > strip.clientWidth) strip.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [active]);
	return <div className="flex h-full min-w-0 flex-col">
		<div className="flex shrink-0 flex-col gap-1 border-b border-kumo-line px-4 pt-3 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4 md:px-6">
			<h1 className="min-w-0 py-1.5 text-xl font-semibold text-kumo-default">{title}</h1>
			{tabs && <div ref={tabStrip} className="min-w-0 overflow-x-auto"><Tabs variant="underline" value={active} onValueChange={(value) => onTab?.(String(value))} tabs={tabs} /></div>}
		</div>
		<div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
	</div>;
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
