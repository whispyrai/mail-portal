import { CheckCircleIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";

const PIECES = 28;
const HUES = ["bg-kumo-brand", "bg-ai", "bg-kumo-success", "bg-kumo-warning"];

/** Inbox Zero is a milestone (law 9.4): a short confetti burst, unless the person asked for less motion, and what was handled. */
export function InboxZero({ handled }: { handled: number }) {
	const burst = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!burst.current || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		for (const [index, piece] of [...burst.current.children].entries()) {
			const angle = (index / PIECES) * Math.PI * 2;
			const distance = 70 + (index % 5) * 18;
			piece.animate(
				[
					{ transform: "translate(0, 0) rotate(0deg)", opacity: 1 },
					{ transform: `translate(${Math.cos(angle) * distance}px, ${Math.sin(angle) * distance + 60}px) rotate(${index * 47}deg)`, opacity: 0 },
				],
				{ duration: 1100 + (index % 4) * 120, easing: "cubic-bezier(.2,.7,.3,1)", fill: "forwards" },
			);
		}
	}, []);
	return (
		<div role="status" className="grid place-items-center px-6 py-14 text-center">
			<div className="relative grid max-w-sm justify-items-center gap-2">
				<div ref={burst} aria-hidden="true" className="pointer-events-none absolute top-5 start-1/2 motion-reduce:hidden">
					{Array.from({ length: PIECES }, (_, index) => (
						<span key={index} className={`absolute size-1.5 rounded-xs opacity-0 ${HUES[index % HUES.length]}`} />
					))}
				</div>
				<span className="grid size-10 place-items-center rounded-full bg-kumo-success/15 text-kumo-success">
					<CheckCircleIcon size={22} weight="fill" aria-hidden="true" />
				</span>
				<h2 className="mt-1 text-base font-semibold text-kumo-default">Inbox Zero</h2>
				<p className="text-sm text-kumo-subtle">
					{handled > 0 ? `You handled ${handled} conversation${handled === 1 ? "" : "s"} today. Everything from people is done.` : "Everything from people is done."}
				</p>
			</div>
		</div>
	);
}
