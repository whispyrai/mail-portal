import { Button } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { useEffect } from "react";
import { Folders } from "shared/folders";
import EmailIframe from "~/components/EmailIframe";
import { messageMime } from "../../../shared/message-parts.ts";
import type { Email } from "~/types";

export type EmailBodyLoadState = {
	data: string | undefined;
	isError: boolean;
	refetch: () => unknown;
};

type EmailMessageBodyProps = {
	email: Email;
	mailboxId?: string;
	bodyState?: EmailBodyLoadState;
	senderLabel: string;
	onActivate?: () => void;
	linksOff?: boolean;
	/** The body has its room: its words are fitted, or it is still on its way and its notice holds a fixed room. */
	onSized?: () => void;
};

export default function EmailMessageBody({
	email,
	mailboxId,
	bodyState,
	senderLabel,
	onActivate,
	linksOff,
	onSized,
}: EmailMessageBodyProps) {
	const authoritativeBody = email.body_external ? bodyState?.data : email.body ?? "";
	// A body still being fetched (or that failed) shows a notice in a fixed room: the thread is not held for the network.
	const notYet = Boolean(email.body_external) && authoritativeBody === undefined;
	useEffect(() => {
		if (notYet) onSized?.();
	}, [notYet]);

	if (email.body_external && authoritativeBody === undefined) {
		if (bodyState?.isError) {
			return (
				<div
					className="my-1 flex min-h-28 flex-col justify-center gap-3 rounded-lg border border-kumo-line bg-kumo-danger-tint px-4 py-4 sm:flex-row sm:items-center sm:justify-between"
					role="alert"
				>
					<div className="flex min-w-0 items-start gap-3">
						<WarningCircleIcon
							size={20}
							weight="fill"
							className="mt-0.5 shrink-0 text-kumo-danger"
							aria-hidden="true"
						/>
						<div className="min-w-0">
							<p className="text-sm font-medium text-kumo-default">
								Complete message unavailable
							</p>
							<p className="mt-1 break-words text-sm leading-5 text-kumo-danger">
								The complete message from {senderLabel} could not be loaded.
							</p>
						</div>
					</div>
					<Button
						size="sm"
						variant="secondary"
						onClick={() => void bodyState.refetch()}
						aria-label={`Retry loading complete message from ${senderLabel}`}
						className="shrink-0 self-start sm:self-center"
					>
						Try again
					</Button>
				</div>
			);
		}

		return (
			<div className="grid min-h-28 content-center gap-3 py-5" role="status" aria-live="polite">
				<span className="sr-only">Loading complete message from {senderLabel}…</span>
				{["92%", "84%", "61%"].map((width) => <span key={width} aria-hidden="true" className="h-3 animate-pulse rounded bg-kumo-fill" style={{ width }} />)}
			</div>
		);
	}

	return (
		<EmailIframe
			messageId={email.id}
			// A draft reads as it will be sent.
			body={email.folder_id === Folders.DRAFT ? messageMime(authoritativeBody ?? "").html : authoritativeBody ?? ""}
			mailboxId={mailboxId}
			folderId={email.folder_id}
			bodyExternal={email.body_external ?? false}
			inlineAttachments={email.attachments}
			received={email.folder_id !== Folders.SENT && email.folder_id !== Folders.DRAFT && email.folder_id !== Folders.OUTBOX &&
				!(mailboxId && email.sender?.toLowerCase() === mailboxId.toLowerCase())}
			onActivate={onActivate}
			linksOff={linksOff}
			onSized={onSized}
		/>
	);
}
