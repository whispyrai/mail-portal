// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { SubjectText } from "~/components/EmailRow";
import { Moment } from "~/components/ui/Moment";
import { subjectDir } from "~/lib/bidi";
import { BackButton } from "./EmailPanelToolbar";
import type { TeammateLine } from "./conversation-facts";

/**
 * The subject, and on a shared mailbox what teammates are doing in it (writing, reading, a draft, when they opened it)
 * and who answered last. On a phone it heads the pane, held above
 * the conversation with the way back at its start.
 */
export default function EmailPanelHeader({ subject, onBack, presence, lastReply, pinned, settling }: {
	subject: string;
	/** Set on a phone: the header is the pane's title bar. */
	onBack?: () => void;
	/** The replies are still loading: the line saying who answered keeps its room until they land. */
	settling?: boolean;
	/** A reply is open on a phone: the subject takes one line, so the keyboard leaves the reply its room. */
	pinned?: boolean;
	presence: TeammateLine[];
	lastReply: { name: string; at: Date; verb: string } | null;
}) {
	const handled = presence.length > 0 || lastReply;
	return (
		<div className={`flex shrink-0 items-start gap-1 ${onBack ? "py-1 ps-1 pe-4" : "px-4 pt-3 pb-1 md:px-6"}`}>
			{onBack && <BackButton onClick={onBack} />}
			<div className={`min-w-0 flex-1 ${onBack ? "py-1" : ""} ${pinned ? "[&>:not(h2)]:hidden" : ""}`}>
				<h2 dir={subjectDir(subject)} className={`text-start text-lg font-semibold text-kumo-default ${pinned ? "truncate text-base" : ""}`}>{subject ? <SubjectText subject={subject} /> : "(no subject)"}</h2>
				{!handled && settling && <p aria-hidden="true" className="mt-1 h-4" />}
				{handled && (
					<p aria-live="polite" className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-kumo-subtle">
						{presence.map((line, index) => (
							<span key={line.key} className={`inline-flex items-center gap-1 ${line.live ? "font-medium text-kumo-default" : ""}`}>
								{index > 0 && <span aria-hidden="true" className="me-0.5 font-normal text-kumo-subtle">·</span>}
								{line.live && <span aria-hidden="true" className="size-1.5 rounded-full bg-kumo-success" />}
								{line.text}{line.at && <> <Moment date={line.at} /></>}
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
		</div>
	);
}
