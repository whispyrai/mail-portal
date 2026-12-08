import { Popover } from "@cloudflare/kumo";
import { EnvelopeSimpleIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

export function initialsOf(name: string): string {
	const words = name.replace(/[<>"@].*$/, "").trim().split(/\s+/).filter(Boolean);
	return words.slice(0, 2).map((word) => [...word][0]).join("").toUpperCase() || "?";
}

export function Initials({ name, className }: { name: string; className?: string }) {
	return (
		<span aria-hidden="true" className={`grid size-7 shrink-0 place-items-center rounded-full bg-kumo-fill text-xs font-semibold text-kumo-strong ${className ?? ""}`}>
			{initialsOf(name)}
		</span>
	);
}

/** A person, named: initials and name, opening their card with the address and whatever the caller adds (law 4.4). */
export function PersonChip({ name, address, withInitials = true, className, children }: { name: string; address: string; withInitials?: boolean; className?: string; children?: ReactNode }) {
	return (
		<Popover>
			<Popover.Trigger asChild>
				<button type="button" className={`inline-flex min-w-0 items-center gap-2 rounded-sm text-start hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring ${className ?? ""}`}>
					{withInitials && <Initials name={name} />}
					<span dir="auto" className="truncate">{name}</span>
				</button>
			</Popover.Trigger>
			<Popover.Content align="start" className="grid w-72 gap-3 p-3">
				<div className="flex items-center gap-2.5">
					<Initials name={name} className="size-9 text-sm" />
					<div className="min-w-0">
						<p dir="auto" className="truncate text-sm font-semibold text-kumo-default">{name}</p>
						<a href={`mailto:${address}`} dir="ltr" className="flex items-center gap-1 truncate text-xs text-kumo-link hover:underline">
							<EnvelopeSimpleIcon size={12} aria-hidden="true" />
							{address}
						</a>
					</div>
				</div>
				{children}
			</Popover.Content>
		</Popover>
	);
}
