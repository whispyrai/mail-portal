import { readMessageClassification } from "../../shared/message-classification.ts";
import { Button, Checkbox, DropdownMenu, Tooltip } from "@cloudflare/kumo";
import {
	CheckIcon,
	ClockIcon,
	DotsThreeIcon,
	PaperclipIcon,
	ShieldCheckIcon,
	ShieldWarningIcon,
	WarningCircleIcon,
	WarningOctagonIcon,
} from "@phosphor-icons/react";
import { lazy, Suspense, Fragment, type PointerEvent, type TransitionEvent, type ReactNode, useRef, useState } from "react";
import { Folders, getFolderDisplayName, placeOfList } from "shared/folders";
import { senderDomain, useReportPhishing } from "~/components/email-panel/MessageTrust";
import { Moment } from "~/components/ui/Moment";
import { Initials, PersonChip } from "~/components/ui/PersonChip";
import { SnippetLine } from "~/components/SnippetLine";
import { Sheet, useIsPhone } from "~/components/ui/Sheet";
import { formatSenderLabel, recipientOf } from "~/lib/mail-participants";
import { formatListDate, getSnippetText } from "~/lib/utils";
import { formatRelative } from "~/lib/zoned-time";
import { BidiText } from "~/components/ui/BidiText";
import { useRun } from "~/queries/conversations";
import { useConversationActivity, useConversationPresence } from "~/queries/presence";
import { teammateLines } from "~/components/email-panel/conversation-facts";
import type { PresenceEntry, TeammateActivity } from "shared/mailbox-change-feed";
import type { Email } from "~/types";
import { laterDone, laterPresets } from "~/lib/later-time";
import { ACTIONS, actionsFor, commandOf, whereOf } from "~/lib/conversation-actions";
import { ActionIcon } from "~/components/ActionIcon";

const LaterDialog = lazy(() => import("~/components/LaterDialog"));

const SWIPE_COMMIT = 0.3;
/** How long a committed swipe slides the row out before it leaves the list. */
const SWIPE_OUT_MS = 150;
/** Short text in a row aligns with the column whatever its own direction; long text still truncates at its own end. */
const OWN_DIRECTION = "[text-align:match-parent]";
/** A mark on line one (Urgent, Verified, phishing): its words show from a medium row up; narrower, its icon says it. */
const MARK = "flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-px text-2xs";
const MARK_WORDS = "hidden @md:inline";
/** A click on one of these is its own; anywhere else on the row opens the conversation. */
const OWN_CLICK = "button:not([data-row-open]):not([data-row-passive]), a, input, label, [role=checkbox], [role=menuitem]";

export const isUnread = (email: Email) => (email.thread_unread_count !== undefined ? email.thread_unread_count > 0 : !email.read);

/**
 * The one conversation row, used by every list of mail (a mailbox folder, All Inboxes, Waiting on them, Later, search).
 * It tells its story on its face and carries its own actions: a menu at every width, quick actions on hover,
 * and swipes on touch (start to end is Done, end to start is Later until tomorrow morning; both offer Undo).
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
	/** One action the list adds to the row, at the end of its second line so the row keeps the list's columns. */
	action?: ReactNode;
	/** Who a row of our own mail is with, when the list knows better than the To line (and their company, said like a sender's). */
	correspondent?: { address: string; name: string; company?: string | null };
	/** A Waiting on Them row: Done takes the conversation off the list, like any other. */
	waiting?: boolean;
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
	correspondent,
	waiting = false,
	onLeave,
}: RowProps) {
	const phone = useIsPhone();
	const run = useRun();
	const [laterOpen, setLaterOpen] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const presence = useConversationPresence(shared ? mailboxId : undefined, email.conversation_id ?? email.thread_id ?? email.id);
	const activity = useConversationActivity(shared ? mailboxId : undefined, email.conversation_id ?? email.thread_id ?? email.id);
	// The row's actions follow where its conversation is, whichever list shows it (the one action set).
	const kind = folderId === Folders.DRAFT || folderId === Folders.OUTBOX || folderId === Folders.SENT ? folderId : email.folder_id;
	const rowWhere = whereOf({ place: email.place ?? placeOfList(folderId), folder_id: kind }, waiting);
	const can = new Set(actionsFor(rowWhere));
	const unread = isUnread(email);
	const sentTo = correspondent ?? (folderId === Folders.OUTBOX || folderId === Folders.SENT || email.folder_id === Folders.SENT ? recipientOf(email.recipient) : undefined);
	const sender = sentTo ? { text: sentTo.name } : formatSenderLabel(email);
	const senderAddress = sentTo?.address ?? email.sender;
	const primaryName = sentTo?.name ?? formatSenderLabel({ sender: email.sender, sender_name: email.sender_name }).text;
	const participants = sender.text.split(", ");
	const company = correspondent ? correspondent.company ?? null : sentTo ? null : readMessageClassification(email.classification)?.company ?? null;
	const companyLabel = company && !sender.text.toLowerCase().includes(company.toLowerCase()) ? company : null;
	const nameParts = participants.length > 1 ? participants.map((name, index) => <Fragment key={index}>
		{index > 0 && ", "}<BidiText text={name} />
	</Fragment>) : undefined;
	const count = email.thread_count ?? 1;
	// The Brief's line says what is open in a conversation; one message says it in its own words, and the snippet
	// stands in until a Brief is ready.
	const excerpt = (count > 1 && email.brief_line) || getSnippetText(email.snippet, 160);
	const snippet = excerpt.trim() === email.subject.trim() ? "" : excerpt;
	const rows = [{ mailboxId, row: email }];
	const reportPhishing = useReportPhishing(mailboxId, email, onLeave);
	const back = folderId === Folders.SENT ? "Back in Waiting on Them" : `Moved back to ${getFolderDisplayName(folderId)}`;

	const archive = () => {
		run({ command: commandOf("done"), rows, done: ACTIONS.done.done, undone: back });
		onLeave?.();
	};
	const laterTomorrow = () => {
		const at = (laterPresets().find((preset) => preset.label === "Tomorrow") ?? laterPresets()[0])!.at;
		run({ command: { kind: "later", until: at.toISOString() }, rows, done: laterDone(at), undone: "Later canceled" });
		onLeave?.();
	};
	const trash = () => {
		run({ command: commandOf("trash"), rows, done: ACTIONS.trash.done, undone: back });
		onLeave?.();
	};
	const toInbox = () => {
		run({ command: commandOf("inbox"), rows, done: ACTIONS.inbox.done, undone: back });
		onLeave?.();
	};
	const toggleRead = () => run({ command: commandOf(unread ? "read" : "unread"), rows });

	const swipe = useSwipe({ enabled: phone && (can.has("done") || can.has("later")), onStartToEnd: can.has("done") ? archive : undefined, onEndToStart: can.has("later") ? laterTomorrow : undefined });

	const handled = shared ? handledLine(email, presence, activity) : null;
	const read = unread ? "read" : "unread";
	const quick = [
		can.has("done") && { key: "done", label: ACTIONS.done.label, hint: "E", icon: <ActionIcon action="done" />, run: archive },
		can.has("inbox") && { key: "inbox", label: ACTIONS.inbox.label, hint: "I", icon: <ActionIcon action="inbox" />, run: toInbox },
		can.has("later") && { key: "later", label: ACTIONS.later.label, hint: "H", icon: <ActionIcon action="later" />, run: () => setLaterOpen(true) },
		can.has(read) && { key: "read", label: ACTIONS[read].label, hint: "U", icon: <ActionIcon action={read} />, run: toggleRead },
		can.has("trash") && { key: "trash", label: ACTIONS.trash.label, hint: "#", icon: <ActionIcon action="trash" />, run: trash },
	].filter(Boolean) as RowAction[];
	const menu = [
		...quick,
		...(menuExtra ?? []),
		...(can.has("read") && rowWhere !== "trash" && rowWhere !== "junk" && !sentTo ? [{ key: "phishing", label: "Report phishing", icon: <WarningOctagonIcon size={16} />, run: reportPhishing }] : []),
	];
	const hoverActions = trailing || phone ? [] : quick.filter(({ key }) => ["done", "inbox", "later", "read"].includes(key));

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
				style={swipe.offset ? { transform: `translateX(${swipe.offset}px)`, ...(swipe.leaving ? { transition: `transform ${SWIPE_OUT_MS}ms ease-in` } : {}) } : undefined}
				className={`relative flex min-w-0 touch-pan-y items-center gap-2.5 bg-inherit py-2 ps-2 ${menu.length ? "pe-1" : "pe-3"} @xl:ps-3 ${keyboardTarget ? "ring-2 ring-inset ring-kumo-ring has-[[data-row-open]:focus-visible]:ring-0" : ""} ${swipe.offset ? "" : "transition-transform"}`}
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
					{/* What gives way on a narrow row, first to last: the marks' words (each keeps its icon, its name on
					    touch and hover), then the company, then the date's mailbox; the sender's name and the subject keep
					    their room. Line one never wraps, so nothing that lands later (a teammate, a mark) adds a line. */}
					<span data-row-line className="flex w-full min-w-0 items-center gap-1.5">
						{(email.sender_trust === "suspected_phishing" || (email.sender_trust === "reported" && folderId === Folders.JUNK)) && (
							<span data-row-mark aria-label={email.sender_trust === "reported" ? "Reported phishing" : "Suspected phishing"} className={`${MARK} bg-kumo-danger-tint font-medium text-kumo-danger`}><ShieldWarningIcon size={12} aria-hidden="true" /><span className={MARK_WORDS}>{email.sender_trust === "reported" ? "Reported phishing" : "Suspected phishing"}</span></span>
						)}
						{email.urgent && (
							<Tooltip content="An account notice that needs you now, from its verified sender" asChild>
								<span data-row-mark aria-label="Urgent" className={`${MARK} bg-kumo-danger-tint font-semibold text-kumo-danger`}><WarningCircleIcon size={12} aria-hidden="true" /><span className={MARK_WORDS}>Urgent</span></span>
							</Tooltip>
						)}
						{/* Account, billing and security mail says it is genuine; beside Urgent, below the widest rows, the shield alone says it. */}
						{(email.sender_trust === "verified_meta" || email.sender_trust === "verified" || (email.sender_trust === "verified_meta_policy" && email.urgent)) && (
							<Tooltip content={email.sender_trust === "verified" ? `Sent by ${senderDomain(email.sender)}, checked against its own signature` : "Sent by Meta, checked against Meta's own signature"} asChild>
								<span data-row-mark aria-label="Verified" className={`${MARK} bg-kumo-success/10 font-medium text-kumo-success`}><ShieldCheckIcon size={12} aria-hidden="true" /><span className={email.urgent ? "hidden @xl:inline" : MARK_WORDS}>Verified</span></span>
							</Tooltip>
						)}
						{email.sender_trust === "verified_meta_policy" && !email.urgent && (
							<span data-row-mark aria-label="Verified policy notice" className={`${MARK} bg-kumo-warning-tint font-semibold text-kumo-warning`}><ShieldCheckIcon size={12} aria-hidden="true" /><span className={MARK_WORDS}>Verified policy notice</span></span>
						)}
						{sentTo && !correspondent && <span className="shrink-0 text-sm text-kumo-subtle">To</span>}
						{senderAddress && folderId !== Folders.OUTBOX
							? <span data-row-name className="flex min-w-0"><PersonChip passive name={primaryName} displayName={nameParts} address={senderAddress} mailboxId={mailboxId} withInitials={false} className={`text-sm ${unread ? "font-semibold text-kumo-default" : "text-kumo-strong"}`} /></span>
							: <span data-row-name className="truncate text-sm text-kumo-strong"><BidiText text={sender.text} highlight={highlight} /></span>}
						{count > 1 && <span aria-label={`${count} messages`} className="shrink-0 text-xs text-kumo-subtle">{count}</span>}
						{/* Company and who handled it get only the room the name leaves, and each shows whole or not at all: one
						    that doesn't fit wraps onto a hidden second line (the empty, full-height first item holds line one). */}
						<span className="flex h-5 min-w-0 flex-[1_1_0] flex-wrap items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-sm before:-me-1.5 before:h-full before:w-0 before:content-['']">
							{companyLabel && <span className="text-kumo-subtle">· <BidiText text={companyLabel} /></span>}
							{handled && <span className={`hidden text-xs @xl:inline ${handled.live ? "font-medium text-kumo-default" : "text-kumo-subtle"}`}>· {handled.live && <LiveDot />}{handled.text}</span>}
						</span>
						{/* Where the conversation lives gives its room up before the sender's name does; a narrow row says it
						    under the date instead, so neither is cut to a letter. */}
						{where && <span className="hidden min-w-0 shrink-[100] items-baseline gap-1 overflow-hidden whitespace-nowrap ps-2 text-xs text-kumo-subtle @xl:flex">{where}</span>}
					</span>
				<span className="flex min-w-0 items-center gap-2">
				<button
					type="button"
					data-row-open
					// One ring at a time: this button's own while it has focus, the row's for j and k otherwise. Its ring is an
					// outline drawn inside its edge, so the row's clipping and the preview's text never cut it.
					className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-sm text-start focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-ring"
				>
					<span className="flex w-full min-w-0 items-baseline gap-1.5 text-sm">
						<BidiText as="span" text={email.subject || "No subject"} highlight={highlight} className={`min-w-0 max-w-full shrink-0 truncate ${OWN_DIRECTION} ${unread ? "font-medium text-kumo-default" : "text-kumo-strong"} ${snippet ? "@xl:max-w-[60%]" : ""}`} />
						{snippet && <SnippetLine text={snippet} highlight={highlight} className="hidden flex-1 text-kumo-subtle @xl:flex" />}
					</span>
					{/* A narrow row's last line: who on the team is in it, then the snippet. A shared mailbox's row keeps the
					    line, so a teammate arriving takes room in it rather than adding one. */}
					{(snippet || shared) && <span className="flex h-4 min-w-0 items-baseline gap-1 text-xs @xl:hidden">
						{handled && <span className={`max-w-[70%] shrink-0 truncate ${handled.live ? "font-medium text-kumo-default" : "text-kumo-subtle"}`}>{handled.live && <LiveDot />}<BidiText text={handled.text} />{snippet && " ·"}</span>}
						{snippet && <SnippetLine text={snippet} highlight={highlight} className="flex min-w-0 flex-1 text-kumo-subtle" />}
					</span>}
					{note}
				</button>
				{action}
				</span>
				</div>
				<div className={`relative flex shrink-0 flex-col items-end justify-center ${hoverActions.length ? "@2xl:min-w-30" : ""}`}>
					<span className={`flex items-center gap-1.5 text-xs text-kumo-subtle ${hoverActions.length ? "@2xl:pointer-fine:group-hover:invisible" : ""}`}>
						{email.has_attachments && <PaperclipIcon size={14} role="img" aria-label="Has attachments" />}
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
							<DropdownMenu.Content align="end" disableAnchorTracking>
								{menu.map((action) => (
									<DropdownMenu.Item key={action.key} className="gap-2" icon={action.icon} onClick={action.run}>
										{action.label}
									</DropdownMenu.Item>
								))}
							</DropdownMenu.Content>
						</DropdownMenu>
					))}
			</div>
			{laterOpen && <Suspense><LaterDialog rows={rows} open onOpenChange={setLaterOpen} onDone={folderId === Folders.SENT ? undefined : onLeave} /></Suspense>}
		</div>
	);
}

export type RowAction = { key: string; label: string; hint?: string; icon: ReactNode; run(): void };

/**
 * What a teammate is doing in a conversation on a shared mailbox, else what was done last: "Salma is writing a reply",
 * "Ibrahem has a draft", then the newer of "Youssef replied 2h ago" and "Ibrahem opened this 10m ago".
 */
function handledLine(email: Email, presence: PresenceEntry[], activity: TeammateActivity[]): { text: string; live: boolean } | null {
	const [line] = teammateLines(presence, activity, firstName);
	if (line && !line.at) return line;
	const replied = email.last_handled_at && (email.last_handled_name || email.last_handled_by) ? new Date(email.last_handled_at) : null;
	if (line?.at && (!replied || line.at > replied)) return { text: `${line.text} ${formatRelative(line.at)}`, live: false };
	return replied ? { text: `${email.last_handled_name?.split(" ")[0] || firstName(email.last_handled_by!)} replied ${formatRelative(replied)}`, live: false } : null;
}

/** Someone is in the conversation right now. */
const LiveDot = () => <span aria-hidden="true" className="me-1 inline-block size-1.5 rounded-full bg-kumo-success align-middle" />;

const firstName = (address: string) => {
	const local = address.split("@")[0] ?? address;
	const first = local.split(/[._-]/)[0] ?? local;
	return first.charAt(0).toUpperCase() + first.slice(1);
};

function SwipeReveal({ offset }: { offset: number }) {
	const done = offset > 0 === (document.dir !== "rtl");
	return (
		<div aria-hidden="true" className={`absolute inset-0 -z-10 flex items-center px-4 text-kumo-on-brand ${done ? "justify-start bg-kumo-success" : "justify-end bg-kumo-brand"}`}>
			{done ? <CheckIcon size={20} /> : <ClockIcon size={20} />}
		</div>
	);
}

/**
 * A horizontal swipe on touch: past a third of the row it commits and the row slides out in 150 ms before its action
 * runs; short of that it springs back.
 */
function useSwipe({ enabled, onStartToEnd, onEndToStart }: { enabled: boolean; onStartToEnd?: () => void; onEndToStart?: () => void }) {
	const [offset, setOffset] = useState(0);
	const [leaving, setLeaving] = useState(false);
	const start = useRef<{ x: number; y: number; width: number; horizontal: boolean | null } | null>(null);
	const swipedRef = useRef(false);
	const leave = useRef<(() => void) | undefined>(undefined);
	const swiped = () => {
		const was = swipedRef.current;
		swipedRef.current = false;
		return was;
	};
	if (!enabled) return { offset: 0, leaving: false, handlers: {}, swiped };
	const sign = () => (document.dir === "rtl" ? -1 : 1);
	return {
		offset,
		leaving,
		swiped,
		handlers: {
			onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
				if (event.pointerType !== "touch") return;
				start.current = { x: event.clientX, y: event.clientY, width: event.currentTarget.offsetWidth, horizontal: null };
			},
			onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
				const from = start.current;
				if (!from || leaving) return;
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
					const run = offset * sign() > 0 ? onStartToEnd : onEndToStart;
					leave.current = run;
					setLeaving(true);
					setOffset(Math.sign(offset) * from.width);
					return;
				}
				setOffset(0);
			},
			onPointerCancel: () => {
				start.current = null;
				setOffset(0);
			},
			// The command runs once the row has slid out, as the slide ends.
			onTransitionEnd: (event: TransitionEvent<HTMLDivElement>) => {
				if (event.target !== event.currentTarget || event.propertyName !== "transform" || !leaving) return;
				leave.current?.();
				leave.current = undefined;
				setLeaving(false);
				setOffset(0);
			},
		},
	};
}

