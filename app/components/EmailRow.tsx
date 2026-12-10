import { Button, Checkbox, DropdownMenu, Tooltip, useKumoToastManager } from "@cloudflare/kumo";
import {
	ArchiveIcon,
	ArrowCounterClockwiseIcon,
	ClockIcon,
	DotsThreeIcon,
	EnvelopeOpenIcon,
	EnvelopeSimpleIcon,
	PaperclipIcon,
	ShieldCheckIcon,
	ShieldWarningIcon,
	StarIcon,
	TrashIcon,
	WarningOctagonIcon,
} from "@phosphor-icons/react";
import { lazy, memo, Suspense, Fragment, type PointerEvent, type ReactNode, useRef, useState } from "react";
import { Folders } from "shared/folders";
import { useReportPhishing } from "~/components/email-panel/MessageTrust";
import { Moment } from "~/components/ui/Moment";
import { Initials, PersonChip } from "~/components/ui/PersonChip";
import { SnippetLine } from "~/components/SnippetLine";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { companyOf, formatSenderLabel, recipientOf } from "~/lib/mail-participants";
import { formatListDate, getSnippetText } from "~/lib/utils";
import { formatRelative } from "~/lib/zoned-time";
import { splitArabicRuns, splitSubjectPrefix, subjectDir } from "~/lib/bidi";
import { triageTarget, useRestoreEmail, useSetConversationRead, useTriage, useUpdateEmail } from "~/queries/emails";
import { useConversationPresence } from "~/queries/presence";
import type { Email } from "~/types";
import type { AiLabel } from "../../shared/conversation";

const LaterDialog = lazy(() => import("~/components/LaterDialog"));

/** Each triage label in its own colour, so a list can be scanned by colour: the reading header uses the same. */
export const AI_LABEL: Record<AiLabel, [name: string, colour: string]> = {
	needs_reply: ["Needs Reply", "bg-kumo-warning-tint text-kumo-warning"],
	waiting: ["Waiting", "bg-kumo-brand/10 text-kumo-brand"],
	fyi: ["FYI", "bg-kumo-fill text-kumo-strong"],
};
const SWIPE_COMMIT = 0.3;
/** Short text in a row aligns with the column whatever its own direction; long text still truncates at its own end. */
const OWN_DIRECTION = "[text-align:match-parent]";
/** A click on one of these is its own; anywhere else on the row opens the conversation. */
const OWN_CLICK = "button:not([data-row-open]):not([data-row-passive]), a, input, label, [role=checkbox], [role=menuitem]";

export const isUnread = (email: Email) => (email.thread_unread_count !== undefined ? email.thread_unread_count > 0 : !email.read);

/** Which triage actions a row in this folder offers; a folder that cannot take one leaves it out (law 2.9). */
function rowActions(folderId: string) {
	const plain = folderId !== Folders.OUTBOX && folderId !== Folders.DRAFT;
	return {
		archive: plain && ![Folders.SENT, Folders.TRASH, Folders.ARCHIVE, Folders.SNOOZED].includes(folderId as never),
		later: plain && ![Folders.TRASH, Folders.SNOOZED].includes(folderId as never),
		read: plain && folderId !== Folders.SENT,
		star: folderId !== Folders.OUTBOX,
		trash: plain && folderId !== Folders.TRASH,
		restore: folderId === Folders.TRASH,
		phishing: plain && ![Folders.SENT, Folders.TRASH, Folders.SPAM, Folders.SUSPICIOUS].includes(folderId as never),
	};
}

/**
 * The one conversation row, used by every list of mail (a mailbox folder, All Inboxes, Waiting on them, Later, search).
 * It tells its story on its face and carries its own actions: a menu at every width, quick actions on hover,
 * and swipes on touch (start to end archives, end to start opens Later).
 */
type RowProps = {
	email: Email;
	mailboxId: string;
	folderId: string;
	onOpen(): void;
	/** Open in the reading pane. */
	current?: boolean;
	/** Present when the list can select; `range` is a shift-click. */
	checked?: boolean;
	onCheck?(range: boolean): void;
	keyboardTarget?: boolean;
	/** A shared mailbox: say who handled it last and who is in it now. */
	shared?: boolean;
	highlight?: (text: string) => ReactNode;
	/** More row-menu actions the list offers (e.g. Select all from this sender). */
	menuExtra?: RowAction[];
	/** Something the row must show at its end instead of the time (an Outbox delivery's state). */
	trailing?: ReactNode;
	/** One quiet line under the snippet (why a search hit matched, when Later brings it back). */
	note?: ReactNode;
	/** Which mailbox (and folder) a row in a list across mailboxes lives in, quiet at the end of the sender line. */
	where?: ReactNode;
	action?: ReactNode;
	/** The label every row of this list has (the Needs Reply tab): the tab says it once, so no row repeats it. */
	listLabel?: AiLabel;
	correspondent?: { address: string; name: string };
	/** Called once the row leaves this list through its own action (archive, later, delete). */
	onLeave?(): void;
};

export default function EmailRow({
	email,
	mailboxId,
	folderId,
	onOpen,
	current = false,
	checked,
	onCheck,
	keyboardTarget = false,
	shared = false,
	highlight = (text: string) => text,
	menuExtra,
	trailing,
	note,
	where,
	action,
	listLabel,
	correspondent,
	onLeave,
}: RowProps) {
	const phone = useIsPhone();
	const triage = useTriage();
	const updateEmail = useUpdateEmail();
	const setConversationRead = useSetConversationRead();
	const restore = useRestoreEmail();
	const toast = useKumoToastManager();
	const [laterOpen, setLaterOpen] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const presence = useConversationPresence(shared ? mailboxId : undefined, email.conversation_id ?? email.thread_id ?? email.id);
	const actions = rowActions(folderId);
	const unread = isUnread(email);
	const sentTo = correspondent ?? (folderId === Folders.OUTBOX || folderId === Folders.SENT ? recipientOf(email.recipient) : undefined);
	const sender = sentTo ? { text: sentTo.name } : formatSenderLabel(email);
	const senderAddress = sentTo?.address ?? email.sender;
	const primaryName = sentTo?.name ?? formatSenderLabel({ sender: email.sender, sender_name: email.sender_name }).text;
	const participants = sender.text.split(", ");
	const company = sentTo ? null : companyOf(email.sender, sender.text, mailboxId);
	const nameParts = participants.length > 1 ? participants.map((name, index) => <Fragment key={index}>
		{index > 0 && ", "}<bdi dir="auto">{name}</bdi>
	</Fragment>) : undefined;
	const excerpt = getSnippetText(email.snippet, 160);
	const snippet = excerpt.trim() === email.subject.trim() ? "" : excerpt;
	const count = email.thread_count ?? 1;
	const target = triageTarget(email, folderId);
	const reportPhishing = useReportPhishing(mailboxId, email.id, onLeave);

	const archive = () => {
		void triage({ mailboxId, targets: [target], kind: "archive", done: "Archived" });
		onLeave?.();
	};
	const trash = () => {
		void triage({ mailboxId, targets: [target], kind: "trash", done: "Moved to Trash" });
		onLeave?.();
	};
	const toggleRead = () => {
		if (target.conversationId) setConversationRead.mutate({ mailboxId, emailId: email.id, conversationId: target.conversationId, folderId, read: unread });
		else updateEmail.mutate({ mailboxId, id: email.id, data: { read: unread } });
	};
	const toggleStar = () => updateEmail.mutate({ mailboxId, id: email.id, data: { starred: !email.starred } }, {
		onSuccess: () => toast.add({ title: email.starred ? "Star removed" : "Conversation starred" }),
	});

	const swipe = useSwipe({ enabled: phone && (actions.archive || actions.later), onStartToEnd: actions.archive ? archive : undefined, onEndToStart: actions.later ? () => setLaterOpen(true) : undefined });

	const handled = shared ? handledLine(email, presence) : null;
	const quick = [
		actions.archive && { key: "archive", label: "Archive", hint: "E", icon: <ArchiveIcon size={16} />, run: archive },
		actions.later && { key: "later", label: "Later", hint: "H", icon: <ClockIcon size={16} />, run: () => setLaterOpen(true) },
		actions.read && { key: "read", label: unread ? "Mark read" : "Mark unread", hint: "U", icon: unread ? <EnvelopeOpenIcon size={16} /> : <EnvelopeSimpleIcon size={16} />, run: toggleRead },
		actions.star && { key: "star", label: email.starred ? "Unstar" : "Star", hint: "S", icon: <StarIcon size={16} weight={email.starred ? "fill" : "regular"} />, run: toggleStar },
		actions.trash && { key: "trash", label: "Move to Trash", hint: "#", icon: <TrashIcon size={16} />, run: trash },
		folderId === Folders.ARCHIVE && { key: "inbox", label: "Move to Inbox", icon: <ArrowCounterClockwiseIcon size={16} />, run: () => { void triage({ mailboxId, targets: [target], kind: "move", toFolderId: Folders.INBOX, done: "Moved to Inbox" }); onLeave?.(); } },
		actions.restore && { key: "restore", label: "Restore", icon: <ArrowCounterClockwiseIcon size={16} />, run: () => restore.mutate({ mailboxId, id: email.id }) },
	].filter(Boolean) as RowAction[];
	const menu = [
		...quick,
		...(menuExtra ?? []),
		...(actions.phishing && !sentTo ? [{ key: "phishing", label: "Report phishing", icon: <WarningOctagonIcon size={16} />, run: reportPhishing }] : []),
	];
	const hoverActions = trailing || phone ? [] : quick.filter(({ key }) => ["archive", "later", "read", "star"].includes(key));

	return (
		<div
			data-email-id={email.id}
			role="listitem"
			onClick={(event) => {
				// Menus, sheets and cards render in portals: their clicks bubble here but are never the row's.
				const target = event.target as Element;
				if (swipe.swiped() || !event.currentTarget.contains(target) || target.closest(OWN_CLICK) || !window.getSelection()?.isCollapsed) return;
				onOpen();
			}}
			// Each tint is opaque: the row's inner layer and its menu button inherit it, and a see-through one would stack
			// darker on each and show the swipe's colour through.
			className={`group @container relative isolate cursor-pointer overflow-hidden border-b border-kumo-line ${current ? "bg-kumo-tint" : checked ? "bg-[color-mix(in_oklab,var(--color-kumo-brand)_10%,var(--color-kumo-base))]" : "bg-kumo-base hover:bg-[color-mix(in_oklab,var(--color-kumo-tint)_60%,var(--color-kumo-base))]"}`}
		>
			{swipe.offset !== 0 && <SwipeReveal offset={swipe.offset} />}
			<div
				{...swipe.handlers}
				onMouseDown={(event) => event.shiftKey && event.preventDefault()}
				style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
				className={`relative flex min-w-0 items-center gap-2.5 bg-inherit py-2 ps-2 ${menu.length ? "pe-1" : "pe-3"} @xl:ps-3 ${keyboardTarget ? "ring-2 ring-inset ring-kumo-ring has-[[data-row-open]:focus-visible]:ring-0" : ""} ${swipe.offset ? "" : "transition-transform"}`}
			>
				{onCheck && (
					<Checkbox
						checked={checked}
						onClick={(event) => {
							event.preventDefault();
							onCheck(event.shiftKey);
						}}
						aria-label={`Select ${sender.text}: ${email.subject || "No subject"}`}
						className="shrink-0"
					/>
				)}
				<Initials name={primaryName} className={unread ? "bg-kumo-brand/15 text-kumo-brand" : undefined} />
				<div className="grid min-w-0 flex-1 gap-0.5">
					<span className="flex w-full min-w-0 items-center gap-1.5">
						{(email.sender_trust === "suspected_phishing" || (email.sender_trust === "reported" && folderId === Folders.SUSPICIOUS)) && (
							<span className="flex shrink-0 items-center gap-1 rounded-sm bg-kumo-danger-tint px-1.5 py-px text-2xs font-medium text-kumo-danger"><ShieldWarningIcon size={12} aria-hidden="true" />{email.sender_trust === "reported" ? "Reported phishing" : "Suspected phishing"}</span>
						)}
						{email.sender_trust === "verified_meta" && (
							<span className="flex shrink-0 items-center gap-1 rounded-sm bg-kumo-success/10 px-1.5 py-px text-2xs font-medium text-kumo-success"><ShieldCheckIcon size={12} />Verified</span>
						)}
						{email.sender_trust === "verified_meta_policy" && (
							<span className="flex shrink-0 items-center gap-1 rounded-sm bg-kumo-warning-tint px-1.5 py-px text-2xs font-semibold text-kumo-warning"><ShieldCheckIcon size={12} aria-hidden="true" />Verified policy notice</span>
						)}
						{email.sender_trust !== "suspected_phishing" && email.sender_trust !== "reported" && email.ai_label && email.ai_label !== listLabel && (
							<span className={`shrink-0 rounded-sm px-1.5 py-px text-2xs font-semibold ${AI_LABEL[email.ai_label][1]}`}>{AI_LABEL[email.ai_label][0]}</span>
						)}
						{sentTo && !correspondent && <span className="shrink-0 text-sm text-kumo-subtle">To</span>}
						{senderAddress && folderId !== Folders.OUTBOX
							? <PersonChip passive name={primaryName} displayName={nameParts} address={senderAddress} mailboxId={mailboxId} withInitials={false} className={`text-sm ${unread ? "font-semibold text-kumo-default" : "text-kumo-strong"}`} />
							: <span dir="auto" className="truncate text-sm text-kumo-strong">{highlight(sender.text)}</span>}
						{count > 1 && <span aria-label={`${count} messages`} className="shrink-0 text-xs text-kumo-subtle">{count}</span>}
						{/* Company and who handled it get only the room the name leaves, and each shows whole or not at all: one
						    that doesn't fit wraps onto a hidden second line (the empty, full-height first item holds line one). */}
						<span className="flex h-5 min-w-0 flex-[1_1_0] flex-wrap items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-sm before:-me-1.5 before:h-full before:w-0 before:content-['']">
							{company && <span dir="auto" className="text-kumo-subtle">· {company}</span>}
							{handled && <span className="hidden text-xs text-kumo-subtle @xl:inline">· {handled}</span>}
						</span>
						{/* Where the conversation lives gives its room up before the sender's name does; a narrow row says it
						    under the date instead, so neither is cut to a letter. */}
						{where && <span className="hidden min-w-0 shrink-[100] items-baseline gap-1 overflow-hidden whitespace-nowrap ps-2 text-xs text-kumo-subtle @xl:flex">{where}</span>}
					</span>
				<button
					type="button"
					data-row-open
					// One ring at a time: this button's own while it has focus, the row's for j and k otherwise. Its ring is an
					// outline drawn inside its edge, so the row's clipping and the preview's text never cut it.
					className="flex min-w-0 w-full flex-col gap-0.5 rounded-sm text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-ring"
				>
					<span className="flex w-full min-w-0 items-baseline gap-1.5 text-sm">
						<span dir={subjectDir(email.subject ?? "")} className={`min-w-0 max-w-full shrink-0 truncate ${OWN_DIRECTION} ${unread ? "font-medium text-kumo-default" : "text-kumo-strong"} ${snippet ? "@xl:max-w-[60%]" : ""}`}>
							{email.subject ? <SubjectText subject={email.subject} highlight={highlight} /> : "No subject"}
						</span>
						{snippet && <SnippetLine text={snippet} highlight={highlight} className="hidden flex-1 text-kumo-subtle @xl:flex" />}
					</span>
					{snippet && <SnippetLine text={snippet} highlight={highlight} className="flex text-xs text-kumo-subtle @xl:hidden" />}
					{handled && <span dir="auto" className="truncate text-xs text-kumo-subtle @xl:hidden">{handled}</span>}
					{note}
				</button>
				</div>
				{action}
				<div className={`relative flex shrink-0 flex-col items-end justify-center ${hoverActions.length ? "@2xl:min-w-30" : ""}`}>
					<span className={`flex items-center gap-1.5 text-xs text-kumo-subtle ${hoverActions.length ? "@2xl:pointer-fine:group-hover:invisible" : ""}`}>
						{email.has_attachments && <PaperclipIcon size={14} role="img" aria-label="Has attachments" />}
						{email.starred && <StarIcon size={14} weight="fill" className="text-kumo-warning" aria-label="Starred" />}
						{trailing ?? <Moment passive date={new Date(email.date)} short={formatListDate(email.date)} className={unread ? "font-semibold text-kumo-default" : ""} />}
					</span>
					{where && <span className="flex max-w-24 min-w-0 items-baseline gap-1 overflow-hidden whitespace-nowrap text-xs text-kumo-subtle @xl:hidden">{where}</span>}
					{hoverActions.length > 0 && (
						<div className="absolute end-0 hidden items-center gap-0.5 @2xl:pointer-fine:group-hover:flex">
							{hoverActions.map((action) => (
								<Tooltip key={action.key} content={action.hint ? `${action.label} (${action.hint})` : action.label} asChild>
									<Button variant="ghost" shape="square" size="sm" tabIndex={-1} icon={action.icon} aria-label={action.label} onClick={action.run} />
								</Tooltip>
							))}
						</div>
					)}
				</div>
				{menu.length > 0 &&
					(phone ? (
						<>
							<Button variant="ghost" shape="square" size="sm" icon={<DotsThreeIcon size={18} weight="bold" />} aria-label="Conversation actions" onClick={() => setMenuOpen(true)} />
							<Sheet open={menuOpen} onOpenChange={setMenuOpen} title={email.subject || "No subject"}>
								<div className="grid">
									{menu.map((action) => (
										<button
											key={action.key}
											type="button"
											onClick={() => {
												setMenuOpen(false);
												action.run();
											}}
											className="flex items-center gap-3 rounded-md px-2 py-2.5 text-start text-base text-kumo-default hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
										>
											<span className="text-kumo-subtle">{action.icon}</span>
											{action.label}
										</button>
									))}
								</div>
							</Sheet>
						</>
					) : (
						<DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
							<DropdownMenu.Trigger render={<Button variant="ghost" shape="square" size="sm" icon={<DotsThreeIcon size={18} weight="bold" />} aria-label="Conversation actions" />} />
							<DropdownMenu.Content align="end">
								{menu.map((action) => (
									<DropdownMenu.Item key={action.key} className="gap-2" icon={action.icon} onClick={action.run}>
										{action.label}
									</DropdownMenu.Item>
								))}
							</DropdownMenu.Content>
						</DropdownMenu>
					))}
			</div>
			{laterOpen && <Suspense><LaterDialog mailboxId={mailboxId} target={target} open onOpenChange={setLaterOpen} onDone={folderId === Folders.SENT ? undefined : onLeave} /></Suspense>}
		</div>
	);
}

/** Folder rows call through the current route's handlers without rebuilding every row. */
export const StableFolderRow = memo(EmailRow, (before, after) =>
	(Object.keys({ ...before, ...after }) as (keyof RowProps)[]).every((key) =>
		key === "menuExtra" || typeof before[key] === "function" || before[key] === after[key]),
);

export type RowAction = { key: string; label: string; hint?: string; icon: ReactNode; run(): void };

/** "Salma is replying", else "Youssef replied 2h ago": who has this conversation on a shared mailbox. */
function handledLine(email: Email, presence: { email: string; state: string }[]): string | null {
	const replying = presence.find((entry) => entry.state === "replying");
	if (replying) return `${firstName(replying.email)} is replying`;
	if (presence[0]) return `${firstName(presence[0].email)} is reading`;
	if (email.last_handled_at && (email.last_handled_name || email.last_handled_by)) {
		return `${email.last_handled_name?.split(" ")[0] || firstName(email.last_handled_by!)} replied ${formatRelative(new Date(email.last_handled_at))}`;
	}
	return null;
}

const firstName = (address: string) => {
	const local = address.split("@")[0] ?? address;
	const first = local.split(/[._-]/)[0] ?? local;
	return first.charAt(0).toUpperCase() + first.slice(1);
};

function SwipeReveal({ offset }: { offset: number }) {
	const archiving = offset > 0 === (document.dir !== "rtl");
	return (
		<div aria-hidden="true" className={`absolute inset-0 -z-10 flex items-center px-4 text-kumo-on-brand ${archiving ? "justify-start bg-kumo-success" : "justify-end bg-kumo-brand"}`}>
			{archiving ? <ArchiveIcon size={20} /> : <ClockIcon size={20} />}
		</div>
	);
}

/** A horizontal swipe on touch: past a third of the row it commits, otherwise it springs back. */
function useSwipe({ enabled, onStartToEnd, onEndToStart }: { enabled: boolean; onStartToEnd?: () => void; onEndToStart?: () => void }) {
	const [offset, setOffset] = useState(0);
	const start = useRef<{ x: number; y: number; width: number; horizontal: boolean | null } | null>(null);
	const swipedRef = useRef(false);
	const swiped = () => {
		const was = swipedRef.current;
		swipedRef.current = false;
		return was;
	};
	if (!enabled) return { offset: 0, handlers: {}, swiped };
	const sign = () => (document.dir === "rtl" ? -1 : 1);
	return {
		offset,
		swiped,
		handlers: {
			onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
				if (event.pointerType !== "touch") return;
				start.current = { x: event.clientX, y: event.clientY, width: event.currentTarget.offsetWidth, horizontal: null };
			},
			onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
				const from = start.current;
				if (!from) return;
				const dx = event.clientX - from.x;
				if (from.horizontal === null && Math.hypot(dx, event.clientY - from.y) > 8) from.horizontal = Math.abs(dx) > Math.abs(event.clientY - from.y);
				if (!from.horizontal) return;
				const forward = dx * sign() > 0;
				if ((forward && !onStartToEnd) || (!forward && !onEndToStart)) return;
				setOffset(dx);
			},
			onPointerUp: () => {
				const from = start.current;
				start.current = null;
				swipedRef.current = Boolean(from?.horizontal);
				if (from && Math.abs(offset) > from.width * SWIPE_COMMIT) {
					if (offset * sign() > 0) onStartToEnd?.();
					else onEndToStart?.();
				}
				setOffset(0);
			},
			onPointerCancel: () => {
				start.current = null;
				setOffset(0);
			},
		},
	};
}

/**
 * A subject with its "Re:" isolated. Its line reads in the prefix's direction (`subjectDir`), and each Arabic run
 * after it is isolated right to left, so "Re: متابعة عرض Whispyr" keeps the order it was written in.
 */
export function SubjectText({ subject, highlight = (text) => text }: { subject: string; highlight?: (text: string) => ReactNode }) {
	const [prefix, rest] = splitSubjectPrefix(subject);
	if (!prefix) return highlight(rest);
	return <><bdi>{prefix}</bdi> {splitArabicRuns(rest).map((run, index) =>
		index % 2 ? <bdi key={index} dir="rtl">{highlight(run)}</bdi> : <Fragment key={index}>{highlight(run)}</Fragment>)}</>;
}
