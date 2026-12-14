import { Popover } from "@cloudflare/kumo";
import { EnvelopeSimpleIcon } from "@phosphor-icons/react";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { SkeletonRows } from "./SkeletonRows";
import { BidiText } from "~/components/ui/BidiText";

const PersonCardDetails = lazy(() => import("~/components/people/PersonCardDetails"));

export function initialsOf(name: string): string {
	const words = name.replace(/[<>"@].*$/, "").trim().split(/\s+/).filter(Boolean);
	const first = words[0];
	if (!first) return "?";
	const arabic = /\p{Script=Arabic}/u.test(first);
	return words.filter((word) => /\p{Script=Arabic}/u.test(word) === arabic)
		.slice(0, 2).map((word) => [...word][0]).join("").toUpperCase();
}

export function Initials({ name, className }: { name: string; className?: string }) {
	return (
		<span aria-hidden="true" dir="auto" className={`grid size-7 shrink-0 place-items-center rounded-full bg-kumo-fill text-xs font-semibold text-kumo-strong ${className ?? ""}`}>
			{initialsOf(name)}
		</span>
	);
}

/**
 * A person, named: initials and name, opening their card with the address and whatever the caller adds (law 4.4).
 * `passive` is a name inside something that opens on click (a list row): the card shows on hover and a click is the row's.
 */
export function PersonChip({ name, address, withInitials = true, className, mailboxId, children, displayName, passive = false }: { name: string; address: string; withInitials?: boolean; className?: string; mailboxId?: string; children?: ReactNode; displayName?: ReactNode; passive?: boolean }) {
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Popover.Trigger
				asChild
				openOnHover={passive}
				delay={500}
				onClick={passive ? (event) => {
					event.preventBaseUIHandler();
					setOpen(false);
				} : undefined}
			>
				<button type="button" tabIndex={passive ? -1 : undefined} data-row-passive={passive ? "" : undefined} className={`inline-flex min-w-0 items-center gap-2 rounded-sm text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring ${passive ? "" : "hover:underline"} ${className ?? ""}`}>
					{withInitials && <Initials name={name} />}
					{displayName ? <span dir="ltr" className="truncate">{displayName}</span> : <BidiText as="span" text={name} className="truncate" />}
				</button>
			</Popover.Trigger>
			<Popover.Content align="start" className="grid w-72 gap-3 p-3">
				<div className="flex items-center gap-2.5">
					<Initials name={name} className="size-9 text-sm" />
					<div className="grid min-w-0 gap-0.5">
						<BidiText as="p" text={name} className="truncate text-start text-sm leading-normal font-semibold text-kumo-default" />
						<a href={`mailto:${address}`} dir="ltr" className="flex min-w-0 items-center justify-self-start gap-1 truncate text-xs leading-normal text-kumo-link hover:underline">
							<EnvelopeSimpleIcon size={12} aria-hidden="true" />
							{address}
						</a>
					</div>
				</div>
				{mailboxId && <Suspense fallback={<SkeletonRows lines count={2} />}><PersonCardDetails mailboxId={mailboxId} address={address} /></Suspense>}
				{children}
			</Popover.Content>
		</Popover>
	);
}
