const WIDTHS = ["62%", "48%", "71%", "55%", "66%", "44%", "58%", "69%"];
const BAR = "animate-pulse rounded bg-kumo-fill";

/** Loading in the shape of what lands (law 8.1): mail rows with initials, sender, subject line and time. */
export function SkeletonRows({ count = 8, label = "Loading" }: { count?: number; label?: string }) {
	return (
		<div role="status" aria-label={label} className="divide-y divide-kumo-line">
			{Array.from({ length: count }, (_, index) => (
				<div key={index} className="flex items-center gap-3 px-4 py-2.5" aria-hidden="true">
					<span className={`${BAR} size-7 shrink-0 rounded-full`} />
					<div className="grid min-w-0 flex-1 gap-2">
						<span className={`${BAR} h-2.5 w-32`} />
						<span className={`${BAR} h-2`} style={{ width: WIDTHS[index % WIDTHS.length] }} />
					</div>
					<span className={`${BAR} h-2 w-10 shrink-0`} />
				</div>
			))}
		</div>
	);
}
