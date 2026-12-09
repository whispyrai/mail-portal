// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import LabelChip from "~/components/labels/LabelChip";
import { Moment } from "~/components/ui/Moment";
import type { Label } from "~/types";
import type { AiLabel } from "../../../shared/conversation";

const aiLabels: Record<AiLabel, [string, string]> = {
	needs_reply: ["Needs Reply", "bg-kumo-warning-tint text-kumo-warning"],
	waiting: ["Waiting", "bg-kumo-brand/10 text-kumo-brand"],
	fyi: ["FYI", "bg-kumo-fill text-kumo-strong"],
};

/** The subject, its labels, and on a shared mailbox who is on it now and who answered last. */
export default function EmailPanelHeader({ subject, labels, aiLabel, presence, lastReply }: {
	subject: string;
	labels: Label[];
	aiLabel?: AiLabel | null;
	presence: string[];
	lastReply: { name: string; at: Date; verb: string } | null;
}) {
	const handled = presence.length > 0 || lastReply;
	const tag = aiLabel && aiLabels[aiLabel];
	return (
		<div className="shrink-0 px-4 pt-3 pb-1 md:px-6">
			<h2 dir="auto" className="text-start text-lg font-semibold text-kumo-default">{subject || "(no subject)"}</h2>
			{(labels.length > 0 || tag) && (
				<div className="mt-1 flex flex-wrap gap-1">
					{tag && <span className={`rounded-sm px-1.5 py-0.5 text-xs font-medium ${tag[1]}`}>{tag[0]}</span>}
					{labels.map((label) => <LabelChip key={label.id} label={label} />)}
				</div>
			)}
			{handled && (
				<p aria-live="polite" className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-kumo-subtle">
					{presence.map((line) => (
						<span key={line} className="inline-flex items-center gap-1 font-medium text-kumo-default">
							<span aria-hidden="true" className="size-1.5 rounded-full bg-kumo-success" />
							{line}
						</span>
					))}
					{presence.length > 0 && lastReply && <span aria-hidden="true">·</span>}
					{lastReply && (
						<span>
							{lastReply.name} {lastReply.verb} <Moment date={lastReply.at} />
						</span>
					)}
				</p>
			)}
		</div>
	);
}
