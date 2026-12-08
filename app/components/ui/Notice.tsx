import type { ReactNode } from "react";

const TONE = {
	info: "bg-kumo-tint text-kumo-default",
	warning: "bg-kumo-warning-tint text-kumo-default",
	danger: "bg-kumo-danger-tint text-kumo-default",
	ai: "bg-ai/5 text-kumo-default ring-1 ring-ai/25",
};

/**
 * A notice that is usually absent (law 8.7): the caller renders it only once its answer is in and it has something to say,
 * so it never skeletons or holds space. It carries its fix on its face (law 6.5).
 */
export function Notice({ tone = "info", icon, children, action }: { tone?: keyof typeof TONE; icon?: ReactNode; children: ReactNode; action?: ReactNode }) {
	return (
		<div role={tone === "danger" ? "alert" : "status"} className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm ${TONE[tone]}`}>
			{icon && <span aria-hidden="true" className="shrink-0">{icon}</span>}
			<div dir="auto" className="min-w-0 flex-1">{children}</div>
			{action && <div className="shrink-0">{action}</div>}
		</div>
	);
}
