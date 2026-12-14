import { Popover } from "@cloudflare/kumo";
import { useState } from "react";
import { formatExact, formatRelative } from "~/lib/zoned-time";

/**
 * The one house time (law 4.6): how long ago or how soon, with the exact time, on the viewer's clock, on hover, tap and focus.
 * `short` replaces the relative words with the caller's compact form (a list's "2:14 PM" or "Dec 3").
 * `passive` sits inside something that opens on click (a list row): the exact time shows on hover and a click is the row's.
 */
export function Moment({ date, short, className, passive = false }: { date: Date; short?: string; className?: string; passive?: boolean }) {
	const [open, setOpen] = useState(false);
	const exact = formatExact(date);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<Popover.Trigger
				openOnHover
				delay={300}
				tabIndex={passive ? -1 : undefined}
				data-row-passive={passive ? "" : undefined}
				onClick={passive ? (event) => {
					event.preventBaseUIHandler();
					setOpen(false);
				} : undefined}
				onFocus={() => setOpen(true)}
				onBlur={() => setOpen(false)}
				className={`rounded-sm whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring ${className ?? ""}`}
			>
				<time dateTime={date.toISOString()}>{short ?? formatRelative(date)}</time>
			</Popover.Trigger>
			<Popover.Content side="top" className="px-2.5 py-1.5 text-xs text-kumo-default">
				{exact}
			</Popover.Content>
		</Popover>
	);
}
