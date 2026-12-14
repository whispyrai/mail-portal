// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Dialog } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { decodeWords } from "postal-mime";
import type { Email } from "~/types";
import { BidiText } from "~/components/ui/BidiText";

interface EmailPanelDialogsProps {
	sourceViewEmail: Email | null;
	onCloseSource: () => void;
}

function getSourceHeaders(msg: Email): { key: string; value: string }[] {
	if (msg.raw_headers) {
		try {
			const parsed = JSON.parse(msg.raw_headers);
			if (Array.isArray(parsed)) {
				return parsed.map((header) => ({
					key: header.key || header.name || "",
					value: String(header.value || ""),
				}));
			}
			if (typeof parsed === "object" && parsed !== null) {
				return Object.entries(parsed).map(([key, value]) => ({
					key,
					value: String(value),
				}));
			}
		} catch {
			// Fall through to field-based headers.
		}
	}

	const headers: { key: string; value: string }[] = [];
	if (msg.sender) headers.push({ key: "From", value: msg.sender });
	if (msg.recipient) headers.push({ key: "To", value: msg.recipient });
	if (msg.cc) headers.push({ key: "Cc", value: msg.cc });
	if (msg.bcc) headers.push({ key: "Bcc", value: msg.bcc });
	if (msg.subject) headers.push({ key: "Subject", value: msg.subject });
	if (msg.date) headers.push({ key: "Date", value: msg.date });
	if (msg.message_id) headers.push({ key: "Message-ID", value: msg.message_id });
	if (msg.in_reply_to) headers.push({ key: "In-Reply-To", value: msg.in_reply_to });
	if (msg.email_references) {
		headers.push({ key: "References", value: msg.email_references });
	}
	if (msg.thread_id) headers.push({ key: "X-Thread-ID", value: msg.thread_id });
	return headers;
}

/** The message's headers, as sent, with encoded words (=?UTF-8?B?…?=) shown as text. */
export default function EmailPanelDialogs({
	sourceViewEmail,
	onCloseSource,
}: EmailPanelDialogsProps) {
	const sourceHeaders = sourceViewEmail ? getSourceHeaders(sourceViewEmail) : [];

	return (
		<Dialog.Root
			open={sourceViewEmail !== null}
			onOpenChange={(open) => {
				if (!open) onCloseSource();
			}}
		>
			<Dialog
				size="lg"
				className="flex min-w-0 max-h-[calc(100%-1rem)] w-[calc(100vw-1rem)] flex-col p-0 sm:min-w-[32rem] sm:w-[min(48rem,calc(100vw-3rem))]"
			>
				<div className="flex shrink-0 items-start justify-between gap-3 border-b border-kumo-line px-4 py-4 sm:px-6">
					<div className="min-w-0">
						<Dialog.Title className="text-base font-semibold text-kumo-default">
							Message Source
						</Dialog.Title>
						{sourceViewEmail?.subject && (
							<Dialog.Description className="mt-0.5 text-sm text-kumo-subtle [overflow-wrap:anywhere]">
								<BidiText text={sourceViewEmail.subject ?? ""} />
							</Dialog.Description>
						)}
					</div>
					<Dialog.Close
						render={(props) => (
							<Button {...props} variant="ghost" size="sm" shape="square" icon={<XIcon size={18} />} aria-label="Close message source" />
						)}
					/>
				</div>
				<dl className="min-h-0 flex-1 divide-y divide-kumo-line overflow-y-auto px-4 sm:px-6">
					{sourceHeaders.map((header, idx) => (
						<div key={`${header.key}-${idx}`} className="grid gap-x-4 gap-y-0.5 py-2.5 sm:grid-cols-[10rem_1fr]">
							<dt className="text-xs font-semibold text-kumo-default [overflow-wrap:anywhere] sm:text-sm">{header.key.replace(/(^|-)[a-z]/g, (start) => start.toUpperCase())}</dt>
							<BidiText as="dd" block text={decodeWords(header.value)} className="text-sm text-kumo-strong [overflow-wrap:anywhere]" />
						</div>
					))}
				</dl>
				<div className="flex shrink-0 justify-end border-t border-kumo-line px-4 py-3 sm:px-6">
					<Dialog.Close
						render={(props) => (
							<Button {...props} variant="secondary" size="sm">
								Close
							</Button>
						)}
					/>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
