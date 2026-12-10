import { ArrowBendUpLeftIcon, HourglassMediumIcon, TrayIcon, UsersIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { EmptyState } from "~/components/ui/EmptyState";

/** Who owes whom, in every Inbox: mail from people, what waits on our answer, what waits on theirs, and the rest. */
const TABS = [
	{ value: "people", name: "People", icon: <UsersIcon size={14} /> },
	{ value: "needs-reply", name: "Needs Reply", icon: <ArrowBendUpLeftIcon size={14} /> },
	{ value: "waiting", name: "Waiting on Them", icon: <HourglassMediumIcon size={14} /> },
	{ value: "updates", name: "Updates", icon: <TrayIcon size={14} /> },
] as const;

export type InboxTab = (typeof TABS)[number]["value"];

/** The tab in the URL (`?tab=`); People when there is none. */
export const inboxTab = (value: string | null): InboxTab => TABS.find((tab) => tab.value === value)?.value ?? "people";

/**
 * The Inbox tabs, with the unread count where one is known. In a narrow list (a phone, or beside an open conversation)
 * the icons step aside and the count is said as a number after the name, so the counts arriving never wrap the tabs.
 */
export function inboxTabs(unread: Partial<Record<InboxTab, number>> = {}): { value: InboxTab; label: ReactNode }[] {
	return TABS.map(({ value, name, icon }) => {
		const count = unread[value];
		return { value, label: <span className="flex items-center gap-1.5 whitespace-nowrap"><span className="contents @max-2xl:hidden">{icon}</span>{name}
			{Boolean(count) && <><span className="-ms-1.5 @max-2xl:hidden">&nbsp;· {count} unread</span><span className="tabular-nums text-kumo-subtle @2xl:hidden" aria-label={`${count} unread`}>{count}</span></>}</span> };
	});
}

/** What an empty tab says: none of them is a milestone but People's (Inbox Zero, drawn by the list itself). */
export const EMPTY_TAB: Record<Exclude<InboxTab, "people">, ReactNode> = {
	"needs-reply": <EmptyState title="Nothing Needs a Reply" description="Mail waiting on your answer shows here, newest first." icon={<ArrowBendUpLeftIcon size={20} />} />,
	waiting: <EmptyState title="Nobody Owes You a Reply" description="Mail you sent that’s still waiting on their answer shows here, with a follow-up ready to send." icon={<HourglassMediumIcon size={20} />} />,
	updates: <EmptyState title="You Are Caught Up" description="Newsletters, receipts, and notifications land here." icon={<TrayIcon size={20} />} />,
};
