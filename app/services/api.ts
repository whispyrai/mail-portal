// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type {
	Email,
	Folder,
	Mailbox,
	OutboundDelivery,
	Label,
	LabelColor,
	LabelMutationResult,
	LabelMutationTarget,
} from "~/types";
import type {
	BatchTriageCommand,
	BatchTriageResult,
} from "../../shared/batch-triage";
import type {
	SnoozeMutationResponse,
	SnoozeScope,
} from "../../shared/snooze";
import type { MessageViewerReport } from "../../shared/message-viewer-diagnostics.ts";
import { del, get, post, put } from "./api-request.ts";
import { Folders } from "../../shared/folders.ts";
import { withoutDoubleEscapes } from "../../shared/html-entities.ts";

// Every body enters the app here, so our own older mail is repaired once, for reading, replying and forwarding alike.
const OUR_FOLDERS: ReadonlySet<string | null | undefined> = new Set([Folders.SENT, Folders.DRAFT, Folders.OUTBOX]);
const readable = <T extends Email>(email: T): T =>
	email.body && OUR_FOLDERS.has(email.folder_id) ? { ...email, body: withoutDoubleEscapes(email.body) } : email;

// ---------- Typed response shapes ----------

interface EmailListResponse {
	emails: Email[];
	totalCount: number;
}

function encodedPathPart(value: string): string {
	return encodeURIComponent(value);
}

// ---------- API client ----------

const api = {
	// Config
	getConfig: () =>
		get<{ domains: string[]; emailAddresses: string[]; vapidPublicKey: string | null }>(
			"/api/v1/config",
		),
	getCurrentActor: (opts?: { signal?: AbortSignal }) =>
		get<{ email: string; role: string; mailbox: string; name: string | null }>("/api/v1/me", opts),

	listLabels: (mailboxId: string) =>
		get<{ labels: Label[] }>(`/api/v1/mailboxes/${mailboxId}/labels`),
  createLabel: (
    mailboxId: string,
    input: { name: string; color: LabelColor; operationId: string },
  ) =>
    post<{ label: Label; replayed: boolean }>(
      `/api/v1/mailboxes/${mailboxId}/labels`,
      input,
    ),
  updateLabel: (
    mailboxId: string,
    labelId: string,
    input: { name: string; color: LabelColor },
  ) =>
    put<{ label: Label }>(
      `/api/v1/mailboxes/${mailboxId}/labels/${labelId}`, input),
	deleteLabel: (mailboxId: string, labelId: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/labels/${labelId}`),
	mutateLabels: (
		mailboxId: string,
		input: { labelId: string; action: "apply" | "remove"; targets: LabelMutationTarget[] },
	) => post<LabelMutationResult>(`/api/v1/mailboxes/${mailboxId}/label-mutations`, input),

	// Push subscriptions (WISER-240)
	registerPushSubscription: (
		mailboxId: string,
		sub: { endpoint: string; keys: { p256dh: string; auth: string } },
	) =>
		post<{ id: string; deviceLabel: string }>(
			`/api/v1/mailboxes/${mailboxId}/push-subscriptions`,
			sub,
		),
	deletePushSubscription: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/push-subscriptions/${id}`),

	// Face ID or fingerprint sign-in for this device
	startPasskeySetup: () =>
		post<{ options: PublicKeyCredentialCreationOptionsJSON; txn: string }>(
			"/api/v1/passkey/options",
		),
	savePasskey: (txn: string, credential: Credential | null) =>
		post<void>("/api/v1/passkey", { txn, credential }),

	// Mailboxes
	listMailboxes: (opts?: { signal?: AbortSignal }) =>
		get<Mailbox[]>("/api/v1/mailboxes", opts),
	/** With a password the mailbox gets its own sign-in; without one it is Shared. */
	createMailbox: (
		email: string,
		name: string,
		password?: string,
		administrator?: boolean,
	) =>
		post<Mailbox>("/api/v1/mailboxes", { email, name, password, administrator }),
	setMailboxPassword: (mailboxId: string, password: string) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/password`, { password }),
	getMailbox: (mailboxId: string) =>
		get<Mailbox>(`/api/v1/mailboxes/${mailboxId}`),
	updateMailbox: (mailboxId: string, settings: unknown) =>
		put<Mailbox>(`/api/v1/mailboxes/${mailboxId}`, { settings }),
	deleteMailbox: (mailboxId: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}`),
	listEmails: (mailboxId: string, params: Record<string, string>, opts?: { signal?: AbortSignal }) =>
		get<EmailListResponse | Email[]>(`/api/v1/mailboxes/${mailboxId}/emails`, { params, signal: opts?.signal }),
	listOutboundDeliveries: (
		mailboxId: string,
		emailIds: string[] = [],
		threadIds: string[] = [],
	) =>
		get<{ deliveries: OutboundDelivery[] }>(
			`/api/v1/mailboxes/${mailboxId}/outbound-deliveries`,
			{
				params: emailIds.length || threadIds.length
					? {
						...(emailIds.length ? { emailIds: emailIds.join(",") } : {}),
						...(threadIds.length ? { threadIds: threadIds.join(",") } : {}),
					}
					: undefined,
			},
		),
	cancelOutboundDelivery: (mailboxId: string, deliveryId: string) =>
		post<{
			delivery: OutboundDelivery;
			retryCancellationRestored?: boolean;
		}>(
			`/api/v1/mailboxes/${mailboxId}/outbound-deliveries/${deliveryId}/cancel`,
		),
	retryOutboundDelivery: (
		mailboxId: string,
		deliveryId: string,
		acknowledgeDuplicateRisk = false,
	) =>
		post<{ delivery: OutboundDelivery }>(
			`/api/v1/mailboxes/${mailboxId}/outbound-deliveries/${deliveryId}/retry`,
			{ acknowledgeDuplicateRisk },
		),
	getEmail: (mailboxId: string, id: string, opts?: { signal?: AbortSignal }) =>
		get<Email>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`, { signal: opts?.signal }).then(readable),
	getEmailBody: (mailboxId: string, id: string, opts?: { signal?: AbortSignal }) =>
		get<string>(`/api/v1/mailboxes/${mailboxId}/emails/${id}/body`, {
			signal: opts?.signal,
		}),
	// Fire-and-forget: keepalive lets a report sent while the reader leaves the
	// message still reach the server, and a failed report never affects the viewer.
	reportMessageViewer: (mailboxId: string, report: MessageViewerReport) => {
		void fetch(
			`/api/v1/mailboxes/${encodedPathPart(mailboxId)}/message-viewer-reports`,
			{
				method: "POST",
				keepalive: true,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(report),
			},
		).catch(() => {});
	},
	updateEmail: (mailboxId: string, id: string, data: unknown) =>
		put<Email>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`, data),
	deleteEmail: (mailboxId: string, id: string) =>
		del<{ status: "trashed" | "already_trashed" }>(`/api/v1/mailboxes/${mailboxId}/emails/${id}`),
	restoreEmail: (mailboxId: string, id: string) =>
		post<{ status: "restored"; folderId: string }>(
			`/api/v1/mailboxes/${mailboxId}/emails/${id}/restore`,
		),
		discardDraft: (mailboxId: string, id: string, version: number) =>
			del<{ status: "discarded" }>(
				`/api/v1/mailboxes/${mailboxId}/drafts/${id}`,
				{ draft_version: version },
			),
	moveEmail: (mailboxId: string, id: string, folderId: string) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/emails/${id}/move`, { folderId }),
	getThread: (mailboxId: string, threadId: string, opts?: { signal?: AbortSignal }) =>
		get<Email[]>(`/api/v1/mailboxes/${mailboxId}/threads/${threadId}`, { signal: opts?.signal }).then((emails) => emails.map(readable)),
	markThreadRead: (mailboxId: string, threadId: string) =>
		post<void>(`/api/v1/mailboxes/${mailboxId}/threads/${threadId}/read`),
	setConversationRead: (
		mailboxId: string,
		conversationId: string,
		folderId: string,
		read: boolean,
	) =>
		post<{ status: "updated"; affectedCount: number }>(
			`/api/v1/mailboxes/${mailboxId}/conversations/${encodeURIComponent(conversationId)}/read`,
			{ folderId, read },
		),
	archiveConversation: (
		mailboxId: string,
		conversationId: string,
		folderId: string,
		representativeEmailId: string,
	) =>
		post<{ status: "archived"; affectedCount: number }>(
			`/api/v1/mailboxes/${mailboxId}/conversations/${encodeURIComponent(conversationId)}/archive`,
			{ folderId, representativeEmailId },
		),
	trashConversation: (
		mailboxId: string,
		conversationId: string,
		folderId: string,
		representativeEmailId: string,
	) =>
		post<{ status: "trashed"; affectedCount: number }>(
			`/api/v1/mailboxes/${mailboxId}/conversations/${encodeURIComponent(conversationId)}/trash`,
			{ folderId, representativeEmailId },
		),
	batchTriage: (mailboxId: string, command: BatchTriageCommand) =>
		post<BatchTriageResult>(
			`/api/v1/mailboxes/${mailboxId}/triage-batch`,
			command,
		),
	snooze: (mailboxId: string, scope: SnoozeScope, wakeAt: string) =>
		post<SnoozeMutationResponse>(
			`/api/v1/mailboxes/${mailboxId}/snooze`,
			{ scope, wakeAt },
		),
	unsnooze: (mailboxId: string, scope: SnoozeScope) =>
		post<SnoozeMutationResponse>(
			`/api/v1/mailboxes/${mailboxId}/snooze/clear`,
			{ scope },
		),
	// Folders
	listFolders: (mailboxId: string) =>
		get<Folder[]>(`/api/v1/mailboxes/${mailboxId}/folders`),
  createFolder: (mailboxId: string, name: string, operationId: string) =>
    post<Folder & { replayed: boolean }>(
      `/api/v1/mailboxes/${mailboxId}/folders`,
      {
        name,
        operationId,
      },
    ),
  updateFolder: (mailboxId: string, id: string, name: string) =>
    put<Folder>(`/api/v1/mailboxes/${mailboxId}/folders/${id}`, { name }),
	deleteFolder: (mailboxId: string, id: string) =>
		del<void>(`/api/v1/mailboxes/${mailboxId}/folders/${id}`),

	// Search
	searchEmails: (
		mailboxId: string,
		params: Record<string, string>,
		opts?: { signal?: AbortSignal },
	) =>
		get<EmailListResponse | Email[]>(`/api/v1/mailboxes/${mailboxId}/search`, {
			params,
			signal: opts?.signal,
		}),
};

export default api;
