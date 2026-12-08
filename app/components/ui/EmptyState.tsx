import { Button } from "@cloudflare/kumo";
import type { ReactNode } from "react";

/**
 * The house empty state: an icon in a soft circle, a title, one sentence and the next step.
 * Calm and borderless, sitting in the list's own space (Kumo's Empty is a loud bordered card).
 * A filtered list passes onClear: it names the scope in its title and offers Clear filters (law 7.5).
 */
export function EmptyState({ icon, title, description, action, onClear, role }: { icon: ReactNode; title: string; description?: string; action?: ReactNode; onClear?: () => void; role?: "status" | "alert" }) {
	return (
		<div role={role} className="grid place-items-center px-6 py-12 text-center">
			<div className="grid max-w-sm justify-items-center gap-2">
				<span aria-hidden="true" className="grid size-10 place-items-center rounded-full bg-kumo-fill text-kumo-strong">{icon}</span>
				<h2 className="mt-1 text-base font-semibold text-kumo-default">{title}</h2>
				{description && <p className="text-sm text-kumo-subtle">{description}</p>}
				{(action || onClear) && (
					<div className="mt-2 flex gap-2">
						{onClear && <Button variant="secondary" onClick={onClear}>Clear filters</Button>}
						{action}
					</div>
				)}
			</div>
		</div>
	);
}
