// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useKumoToastManager } from "@cloudflare/kumo";
import { useEffect, useRef } from "react";
import { Folders } from "shared/folders";
import { useForegroundMailAlerts } from "./useForegroundMailAlerts";
import { useCurrentActor } from "~/queries/shell";
import { useEmails } from "~/queries/emails";
import { NO_SUBJECT } from "~/lib/concepts";

/**
 * Foreground new-mail notifications. Web Push owns the background/closed-app path.
 *
 * - Raises a toast the first time a newer inbound message appears (seeded
 *   silently on first load so existing mail never toasts). The mailbox change
 *   feed already polls and invalidates the emails cache, so this reads that
 *   cache rather than running a second poll of its own.
 */
export function useMailNotifications(activeMailbox: string | undefined) {
	const { data: actor } = useCurrentActor();
	const { enabled } = useForegroundMailAlerts(actor?.email);
	const mailboxId = enabled ? activeMailbox : undefined;
	const toast = useKumoToastManager();
	const { data: inbox } = useEmails(
		mailboxId,
		{ folder: Folders.INBOX, page: "1", limit: "15", category: "people" },
		{ enabled: !!mailboxId },
	);

	const myEmail = (mailboxId || "").toLowerCase();
	const lastInboundIdRef = useRef<string | null>(null);
	const primedRef = useRef(false);
	const mailboxKeyRef = useRef<string | undefined>(undefined);

	// Reset detection state when the mailbox changes.
	useEffect(() => {
		if (mailboxKeyRef.current !== mailboxId) {
			mailboxKeyRef.current = mailboxId;
			lastInboundIdRef.current = null;
			primedRef.current = false;
		}
	}, [mailboxId]);

	// Toast when a new inbound email appears.
	useEffect(() => {
		const emails = inbox?.emails;
		if (!emails || emails.length === 0) return;
		// The list is date-DESC, so the first message not sent by us is the newest inbound.
		const newestInbound = emails.find(
			(e) => (e.sender || "").toLowerCase() !== myEmail,
		);
		if (!newestInbound) return;

		if (!primedRef.current) {
			// First successful load — record the baseline without notifying.
			lastInboundIdRef.current = newestInbound.id;
			primedRef.current = true;
			return;
		}

		if (newestInbound.id !== lastInboundIdRef.current) {
			lastInboundIdRef.current = newestInbound.id;
			const fromName = (newestInbound.sender || "").split("@")[0] || "someone";
			const subject = newestInbound.subject || NO_SUBJECT;
			toast.add({ title: `New email from ${fromName}`, description: subject });
		}
	}, [inbox, myEmail, toast]);

}
