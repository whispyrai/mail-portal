// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Badge, Button, Tooltip } from "@cloudflare/kumo";
import {
	ArrowBendDoubleUpLeftIcon,
	ArrowBendUpLeftIcon,
	ArrowBendUpRightIcon,
	CaretUpIcon,
	CheckIcon,
	CodeIcon,
	DotsThreeIcon,
	PaperPlaneTiltIcon,
	PencilSimpleIcon,
	TranslateIcon,
	WarningOctagonIcon,
	TrashIcon,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState } from "react";
import EmailAttachmentList from "~/components/EmailAttachmentList";
import { Moment } from "~/components/ui/Moment";
import { Address } from "~/components/ui/Address";
import { useNotice } from "~/components/ui/notice";
import { Initials, PersonChip } from "~/components/ui/PersonChip";
import { SnippetLine } from "~/components/SnippetLine";
import { BidiText } from "~/components/ui/BidiText";
import { toIsoDate } from "~/lib/utils";
import { isAiHeld, useTranslation } from "~/queries/ai";
import type { Email } from "~/types";
import { htmlToSnippet } from "../../../shared/html-text.ts";
import { needsTranslation, readerLanguage } from "./conversation-facts";
import DeliveryFailureNotice from "./DeliveryFailureNotice";
import EmailMessageBody, { type EmailBodyLoadState } from "./EmailMessageBody";
import MessageTrust, { useMessageTrust, useReportPhishing } from "./MessageTrust";
import PanelMenu, { type PanelMenuItem } from "./PanelMenu";

export type MessageAction = "reply" | "reply-all" | "forward";

interface ThreadMessageProps {
	email: Email;
	mailboxId?: string;
	isSelf: boolean;
	isLast: boolean;
	/** The only message in this conversation: it never collapses and its attachments carry a heading. */
	isSoleMessage?: boolean;
	isDraft?: boolean;
	isSending?: boolean;
	isExpanded: boolean;
	onToggleExpand: () => void;
	onSendDraft?: () => void;
	onEditDraft?: () => void;
	onDeleteDraft?: () => void;
	onViewSource?: () => void;
	/** Reply, Reply all or Forward answering this message. */
	onAction?: (action: MessageAction) => void;
	/** The reader clicked, focused or typed in this message: it is the one being read. */
	onActivate?: () => void;
	/** Report phishing moved this message to Junk. */
	onReported?: () => void;
	/** Set on a message we sent: Fix and resend opens the composer on its content with this address selected. */
	onFixDelivery?: (badAddress: string) => void;
	bodyState?: EmailBodyLoadState;
	/** A reply this person just sent has left: said quietly beside its time. */
	sent?: boolean;
	/** The open body has its final height. */
	onSized?: () => void;
}

function Avatar({ isDraft, sender }: { isDraft?: boolean; sender: string }) {
	return <Initials name={isDraft ? "Draft" : sender} />;
}

function MessageTime({ date, sent }: { date: string; sent?: boolean }) {
	const iso = toIsoDate(date);
	return <>
		{sent && <span className="inline-flex shrink-0 items-center gap-1 text-xs text-kumo-subtle"><CheckIcon size={12} weight="bold" aria-hidden="true" />Sent ·</span>}
		{iso ? <Moment date={new Date(iso)} className="text-xs text-kumo-subtle" /> : null}
	</>;
}

const FOCUS_RING = "outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring";

export default function ThreadMessage({
	email,
	mailboxId,
	isSelf,
	isLast,
	isSoleMessage,
	isDraft,
	isSending,
	isExpanded,
	onToggleExpand,
	onSendDraft,
	onEditDraft,
	onDeleteDraft,
	onViewSource,
	onAction,
	onActivate,
	onReported,
	onFixDelivery,
	bodyState,
	sent,
	onSized,
}: ThreadMessageProps) {
	const [translated, setTranslated] = useState(false);
	const reader = readerLanguage();
	const readerLanguageName = reader === "ar" ? "Arabic" : "English";
	const translation = useTranslation(mailboxId, email.id, translated, reader);
	const notice = useNotice();
	// Suspicious mail says so above its body; any other message can still be reported from its menu.
	const reportPhishing = useReportPhishing(mailboxId ?? "", email, onReported);
	// Phishing can't be answered or followed: no reply actions, no working links.
	const { unsafe } = useMessageTrust(mailboxId ?? "", email, !isDraft && !isSelf);
	useEffect(() => {
		if (!translation.isError) return;
		notice.failed("Couldn't translate this message", translation.error);
		setTranslated(false);
	}, [translation.isError]);
	const containerClassName = `${FOCUS_RING} ${isLast ? "" : "border-b border-kumo-line"} ${isDraft ? "border-s-2 border-s-kumo-warning" : ""}`;
	// A shared mailbox signs our sends "Youssef Tarek | WiserChat"; the person is the part before the bar.
	const senderName = email.sender_name?.trim().replace(/^"(.*)"$/, "$1").split(" | ")[0]!.trim();
	const senderLabel = isDraft ? (email.in_reply_to ? "Draft reply" : "Draft") : email.sent_by_you ? "You" : email.sent_by_name || senderName || email.sender;
	const showsSenderAddress = !isDraft && senderLabel !== email.sender;
	const text = useMemo(() => htmlToSnippet(email.body || email.snippet || "", 400), [email.body, email.snippet]);
	const anchor = {
		"data-conversation-message-id": email.id,
		tabIndex: -1,
		"aria-label": `Message from ${senderLabel}`,
		onPointerDownCapture: onActivate,
		onFocusCapture: onActivate,
	};

	const failure = mailboxId && onFixDelivery && <DeliveryFailureNotice mailboxId={mailboxId} email={email} onFix={onFixDelivery} />;

	if (!isExpanded && !isSoleMessage) {
		return (
			<div className={containerClassName} {...anchor}>
				{/* The whole row, edge to edge, opens the message and lights up; only the time keeps its own popover. */}
				<div className="relative flex items-center gap-2 pe-4 hover:bg-kumo-tint md:pe-6">
					<button
						type="button"
						onClick={onToggleExpand}
						aria-expanded={false}
						className={`flex min-w-0 flex-1 items-center gap-3 py-2.5 ps-4 text-start after:absolute after:inset-0 md:ps-6 ${FOCUS_RING}`}
					>
						<Avatar isDraft={isDraft} sender={senderLabel} />
						<BidiText text={senderLabel} className="w-40 shrink-0 truncate text-sm font-medium text-kumo-default max-sm:w-auto max-sm:max-w-[45%]" />
						<SnippetLine text={text} highlight={(part) => <BidiText text={part} />} className="flex flex-1 text-sm text-kumo-subtle" />
					</button>
					<span className="relative flex shrink-0 items-center gap-2"><MessageTime date={email.date} sent={sent} /></span>
				</div>
				{failure && <div className="px-4 md:ps-17 md:pe-6">{failure}</div>}
			</div>
		);
	}

	const held = translated && translation.data && isAiHeld(translation.data) ? translation.data.message : null;
	const shownTranslation = translated && translation.data?.state === "ready" ? translation.data.text : null;
	const canTranslate = !isDraft && Boolean(mailboxId) && (isSelf ? reader === "en" && /\p{Script=Arabic}/u.test(text) && needsTranslation(text, reader) : needsTranslation(`${email.subject} ${text}`, reader));
	const actions: PanelMenuItem[] = [
		...(onAction && !unsafe
			? [
					{ key: "reply", label: "Reply", icon: <ArrowBendUpLeftIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => onAction("reply") },
					{ key: "reply-all", label: "Reply all", icon: <ArrowBendDoubleUpLeftIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => onAction("reply-all") },
					{ key: "forward", label: "Forward", icon: <ArrowBendUpRightIcon size={16} className="rtl:-scale-x-100" />, onSelect: () => onAction("forward") },
				]
			: []),
		...(onViewSource ? [{ key: "source", label: "View source", icon: <CodeIcon size={16} />, onSelect: onViewSource }] : []),
		...(mailboxId && !isSelf && !isDraft ? [{ key: "phishing", label: "Report phishing", icon: <WarningOctagonIcon size={16} />, onSelect: reportPhishing }] : []),
	];

	return (
		<div className={containerClassName} {...anchor}>
			<div className="px-4 py-3 md:px-6">
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-2.5">
						{isSoleMessage ? (
							<Avatar isDraft={isDraft} sender={senderLabel} />
						) : (
							<button type="button" onClick={onToggleExpand} aria-expanded aria-label={`Collapse message from ${senderLabel}`} className={`rounded-full ${FOCUS_RING}`}>
								<Avatar isDraft={isDraft} sender={senderLabel} />
							</button>
						)}
						<Sender label={senderLabel} address={!isDraft ? email.sender : null} showAddress={showsSenderAddress} mailboxId={mailboxId} isSelf={isSelf} isDraft={isDraft} />
					</div>
					<div className="flex shrink-0 items-center gap-0.5">
						{canTranslate && (
							<Tooltip content={held ?? (shownTranslation ? `Hide the ${readerLanguageName} translation` : `Translate to ${readerLanguageName}`)} side="bottom" asChild>
								<Button
									variant="ghost"
									size="sm"
									icon={<TranslateIcon size={16} />}
									onClick={() => setTranslated((on) => !on)}
									loading={translation.isFetching}
									disabled={Boolean(held)}
									className="text-ai"
								>
									<span className="max-sm:text-xs">{shownTranslation ? "Hide translation" : "Translate"}</span>
								</Button>
							</Tooltip>
						)}
						<MessageTime date={email.date} sent={sent} />
						{actions.length > 0 && (
							<PanelMenu label="Message actions" hint="More for this message" icon={<DotsThreeIcon size={16} weight="bold" />} title="This Message" items={actions} />
						)}
						{!isSoleMessage && (
							<Tooltip content="Collapse" side="bottom" asChild>
								<Button variant="ghost" shape="square" size="sm" icon={<CaretUpIcon size={14} />} onClick={onToggleExpand} aria-label="Collapse message" className="max-sm:hidden" />
							</Tooltip>
						)}
					</div>
				</div>

				<dl className="mt-1 mb-3 grid grid-cols-[auto_1fr] gap-x-1.5 text-xs text-kumo-subtle md:ms-10.5">
					{showsSenderAddress && (
						<>
							<dt className="sm:hidden">From:</dt>
							<dd dir="ltr" className="min-w-0 text-start sm:hidden"><Address address={email.sender} /></dd>
						</>
					)}
					{email.recipient && (
						<>
							<dt>To:</dt>
							<Addresses list={email.recipient} />
						</>
					)}
					{email.cc && (
						<>
							<dt>Cc:</dt>
							<Addresses list={email.cc} />
						</>
					)}
					{isSelf && email.bcc && (
						<>
							<dt>Bcc:</dt>
							<Addresses list={email.bcc} />
						</>
					)}
				</dl>

				<div className="md:ms-10.5">
					{failure}
					{!isDraft && !isSelf && mailboxId && <MessageTrust mailboxId={mailboxId} email={email} sender={email.sender} onReported={onReported} />}
					<EmailMessageBody email={email} mailboxId={mailboxId} bodyState={bodyState} senderLabel={senderLabel} onActivate={onActivate} linksOff={unsafe} onSized={onSized} />
					{/* The translation sits under the message as written; the original never leaves the screen. */}
					{shownTranslation !== null && (
						<section aria-label={`${readerLanguageName} translation`} className="mt-3 rounded-lg border border-ai/25 bg-ai/5 px-3 py-2.5">
							<p className="mb-1 text-xs font-medium text-ai">Translated to {readerLanguageName}</p>
							<BidiText block as="p" text={shownTranslation} className="text-sm text-kumo-default" />
						</section>
					)}
				</div>

				{isDraft && (onSendDraft || onEditDraft || onDeleteDraft) && (
					<div className="mt-3 flex gap-2 md:ms-10.5">
						{onSendDraft && (
							<Button variant="primary" size="sm" icon={<PaperPlaneTiltIcon size={14} className="rtl:-scale-x-100" />} onClick={onSendDraft} loading={isSending} disabled={isSending}>
								{isSending ? "Sending…" : "Send"}
							</Button>
						)}
						{onEditDraft && (
							<Button variant="secondary" size="sm" icon={<PencilSimpleIcon size={14} />} onClick={onEditDraft} disabled={isSending}>Edit</Button>
						)}
						{onDeleteDraft && (
							<Button variant="ghost" size="sm" icon={<TrashIcon size={14} />} onClick={onDeleteDraft} disabled={isSending}>Discard</Button>
						)}
					</div>
				)}

				<EmailAttachmentList
					mailboxId={mailboxId}
					emailId={email.id}
					attachments={email.attachments}
					className="mt-3 md:ms-10.5"
					showHeading={isSoleMessage}
				/>
			</div>
		</div>
	);
}

function Sender({ label, address, mailboxId, showAddress, isSelf, isDraft }: { label: string; address: string | null; mailboxId: string | undefined; showAddress: boolean; isSelf: boolean; isDraft?: boolean }) {
	return (
		<span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
			{address && !isSelf ? (
				<PersonChip name={label} address={address} mailboxId={mailboxId} withInitials={false} className="text-sm font-medium text-kumo-default" />
			) : (
				<BidiText as="span" text={label} className="truncate text-sm font-medium text-kumo-default" />
			)}
			{/* Shown whole: the domain is what tells a lookalike apart, so it is never cut. A phone gives it its own "From" line below. */}
			{showAddress && address && <Address address={address} className="min-w-0 max-w-full text-xs text-kumo-subtle max-sm:hidden" />}
			{isDraft && <Badge variant="outline">Draft</Badge>}
		</span>
	);
}

/** Who a message went to: three addresses, then a "+N" that opens the rest (law 5.8). */
function Addresses({ list }: { list: string }) {
	const [open, setOpen] = useState(false);
	const all = list.split(",").map((address) => address.trim()).filter(Boolean);
	const shown = open ? all : all.slice(0, 3);
	return (
		<dd dir="ltr" className="min-w-0 text-start">
			{shown.map((address, index) => <span key={index} className="me-1 inline-block max-w-full align-bottom"><Address address={address} />{index < shown.length - 1 ? "," : ""}</span>)}
			{!open && all.length > 3 && (
				<button type="button" onClick={() => setOpen(true)} className="ms-1 rounded-sm font-medium text-kumo-default hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
					+{all.length - 3} more
				</button>
			)}
		</dd>
	);
}
