import { Tooltip } from "@cloudflare/kumo";
import type { Label, LabelColor } from "~/types";

/** Each label hue is a house token (app/index.css), readable on its own wash in light and dark. */
export const LABEL_COLOR_CLASSES: Record<LabelColor, string> = {
	gray: "bg-label-gray/12 text-label-gray border-label-gray/25",
	red: "bg-label-red/12 text-label-red border-label-red/25",
	orange: "bg-label-orange/12 text-label-orange border-label-orange/25",
	yellow: "bg-label-yellow/12 text-label-yellow border-label-yellow/25",
	green: "bg-label-green/12 text-label-green border-label-green/25",
	teal: "bg-label-teal/12 text-label-teal border-label-teal/25",
	blue: "bg-label-blue/12 text-label-blue border-label-blue/25",
	purple: "bg-label-purple/12 text-label-purple border-label-purple/25",
	pink: "bg-label-pink/12 text-label-pink border-label-pink/25",
};

export default function LabelChip({ label }: { label: Label }) {
	return (
		<Tooltip content={label.name} asChild>
			<span
				dir="auto"
				className={`inline-flex max-w-36 items-center truncate rounded-full border px-2 py-0.5 text-2xs font-medium ${LABEL_COLOR_CLASSES[label.color]}`}
			>
				{label.name}
			</span>
		</Tooltip>
	);
}
