import { SparkleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

/**
 * The frame every AI surface wears: the AI purple, a sparkle and a title (law 3.6). Its text follows its own direction.
 * Folded, it is one line: the title, a summary beside it, and its actions.
 */
export function AiSurface({ title, summary, action, children, className }: { title: string; summary?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
	return (
		<section aria-label={title} className={`rounded-lg border border-ai/25 bg-ai/5 px-3 py-2.5 ${className ?? ""}`}>
			<header className="flex min-h-7 items-center gap-1.5 text-xs font-semibold text-ai">
				<SparkleIcon size={14} weight="fill" aria-hidden="true" />
				<h2 className={summary ? "shrink-0" : "min-w-0 flex-1 truncate"}>{title}</h2>
				{summary && <div dir="auto" className="min-w-0 flex-1 truncate text-sm font-normal text-kumo-default">{summary}</div>}
				{action}
			</header>
			{children && <div dir="auto" className="mt-1.5 text-sm text-kumo-default">{children}</div>}
		</section>
	);
}
