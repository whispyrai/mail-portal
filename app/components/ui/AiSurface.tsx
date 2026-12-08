import { SparkleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

/** The frame every AI surface wears: the AI purple, a sparkle and a title (law 3.6). Its text follows its own direction. */
export function AiSurface({ title, action, children, className }: { title: string; action?: ReactNode; children: ReactNode; className?: string }) {
	return (
		<section aria-label={title} className={`rounded-lg border border-ai/25 bg-ai/5 px-3 py-2.5 ${className ?? ""}`}>
			<header className="flex items-center gap-1.5 text-xs font-semibold text-ai">
				<SparkleIcon size={14} weight="fill" aria-hidden="true" />
				<h2 className="min-w-0 flex-1 truncate">{title}</h2>
				{action}
			</header>
			<div dir="auto" className="mt-1.5 text-sm text-kumo-default">{children}</div>
		</section>
	);
}
