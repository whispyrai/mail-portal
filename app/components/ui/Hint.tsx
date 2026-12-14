import { Popover } from "@cloudflare/kumo";
import type { ReactElement, ReactNode } from "react";

/**
 * A hint that carries meaning (law 2.3): it opens on hover and, on a touch screen, on a tap of the thing it explains.
 * On touch the tap is the hint's alone; with a pointer a click still goes to whatever holds it (a row opens). The
 * thing it explains is words or a mark, never a button: a button's tap is its action.
 */
export function Hint({ content, children, side = "top" }: { content: ReactNode; children: ReactElement; side?: "top" | "bottom" }) {
	return (
		<Popover>
			<Popover.Trigger
				asChild
				nativeButton={false}
				openOnHover
				delay={300}
				onClick={(event) => {
					if (matchMedia("(hover: none)").matches) event.stopPropagation();
					else event.preventBaseUIHandler();
				}}
			>
				{children}
			</Popover.Trigger>
			<Popover.Content side={side} className="max-w-xs px-2.5 py-1.5 text-xs text-kumo-default">{content}</Popover.Content>
		</Popover>
	);
}
