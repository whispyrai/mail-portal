// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { AI_LABEL } from "~/components/EmailRow";
import LabelChip from "~/components/labels/LabelChip";
import { Moment } from "~/components/ui/Moment";
import { splitSubjectPrefix } from "~/lib/bidi";
import type { Label } from "~/types";
import type { AiLabel } from "../../../shared/conversation";

/** The subject, its labels, and on a shared mailbox who is on it now and who answered last. */
export default function EmailPanelHeader({ subject, labels, aiLabel, presence, lastReply, pinned, settling }: {
	subject: string;
	/** The replies are still loading: the line saying who answered keeps its room until they land. */
	settling?: boolean;
	/** A reply is open: on a phone the subject holds the top of the pane in one line, never half scrolled under it. */
	pinned?: boolean;
	labels: Label[];
	aiLabel?: AiLabel | null;
	presence: string[];
	lastReply: { name: string; at: Date; verb: string } | null;
}) {
	const handled = presence.length > 0 || lastReply;
	const tag = aiLabel && AI_LABEL[aiLabel];
	const [prefix, rest] = splitSubjectPrefix(subject);
	return (
		<div className={`shrink-0 px-4 pt-3 pb-1 md:px-6 ${pinned ? "max-md:sticky max-md:top-0 max-md:z-10 max-md:border-b max-md:border-kumo-line max-md:bg-kumo-base max-md:py-2 max-md:[&>:not(h2)]:hidden" : ""}`}>
			<h2 dir="auto" className={`text-start text-lg font-semibold text-kumo-default ${pinned ? "max-md:truncate max-md:text-base" : ""}`}>{prefix && <><bdi dir="ltr">{prefix}</bdi> </>}{rest || "(no subject)"}</h2>
			{(labels.length > 0 || tag) && (
				<div className="mt-1 flex flex-wrap gap-1">
					{tag && <span className={`rounded-sm px-1.5 py-0.5 text-xs font-medium ${tag[1]}`}>{tag[0]}</span>}
					{labels.map((label) => <LabelChip key={label.id} label={label} />)}
				</div>
			)}
			{!handled && settling && <p aria-hidden="true" className="mt-1 h-4" />}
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
