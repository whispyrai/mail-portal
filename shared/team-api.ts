import type { AdminAlert } from "./admin-alerts.ts";
import { ApiError, apiRequest } from "./api-request.ts";
import type { CreatePersonRequest, PeopleResponse, Person, TeamActivity } from "./team.ts";

/** The Team page's calls (admins only). Shared mailbox members stay on /api/v1/admin/shared-mailboxes. */
export const teamApi = {
	people: () => apiRequest<PeopleResponse>("GET", "/api/v1/admin/people"),
	createPerson: (input: CreatePersonRequest) => apiRequest<Person>("POST", "/api/v1/admin/people", input),
	setPassword: (id: string, password: string) => apiRequest<void>("PUT", `/api/v1/admin/people/${encodeURIComponent(id)}/password`, { password }),
	deactivate: (id: string) => apiRequest<void>("POST", `/api/v1/admin/people/${encodeURIComponent(id)}/deactivate`),
	reactivate: (id: string) => apiRequest<void>("POST", `/api/v1/admin/people/${encodeURIComponent(id)}/reactivate`),

	openedMailbox: (address: string) => apiRequest<void>("POST", `/api/v1/admin/mailboxes/${encodeURIComponent(address)}/opened`),

	activity: () => apiRequest<{ entries: TeamActivity[] }>("GET", "/api/v1/admin/activity"),

	mailboxes: () => apiRequest<{ mailboxes: { id: string; address: string; type: "PERSONAL" | "SHARED"; isActive: boolean; ownerUserId: string | null; memberCount: number }[] }>("GET", "/api/v1/admin/mailboxes"),
	createSharedMailbox: (address: string) => apiRequest<{ id: string; address: string; type: "SHARED"; isActive: boolean; ownerUserId: null }>("POST", "/api/v1/admin/shared-mailboxes", { address }),

	alerts: (status: "open" | "resolved" = "open") => apiRequest<{ alerts: AdminAlert[] }>("GET", `/api/v1/admin/alerts?status=${status}`),
	resolveAlert: (id: string) => apiRequest<{ resolved: true }>("POST", `/api/v1/admin/alerts/${encodeURIComponent(id)}/resolve`),
};

type RecoveryList = { after?: string; limit?: number };
const listQuery = ({ after, limit }: RecoveryList = {}) => `?${new URLSearchParams({ ...(after ? { after } : {}), ...(limit ? { limit: String(limit) } : {}) })}`;
const box = (mailboxId: string) => encodeURIComponent(mailboxId);

/** Operator recovery under Team → Alerts: list what is parked in a mailbox and act on one item. */
export const operatorApi = {
	retryInbound: (mailboxId: string, ingressId: string) => apiRequest<unknown>("POST", `/admin/recover-inbound/${box(mailboxId)}?ingressId=${encodeURIComponent(ingressId)}`),
	parkedOutbound: (mailboxId: string, list?: RecoveryList) => apiRequest<unknown>("GET", `/admin/recover-outbound/${box(mailboxId)}${listQuery(list)}`),
	recoverOutbound: (mailboxId: string, deliveryId: string, body: { operationKey: string; expectedGeneration: number; action: "reconcile_from_ledger" | "retry_projection" }) =>
		apiRequest<unknown>("POST", `/admin/recover-outbound/${box(mailboxId)}/${encodeURIComponent(deliveryId)}`, body),
	parkedAttachmentCleanup: (mailboxId: string, list?: RecoveryList) => apiRequest<unknown>("GET", `/admin/recover-attachment-cleanup/${box(mailboxId)}${listQuery(list)}`),
	recoverAttachmentCleanup: (mailboxId: string, recoveryRef: string, body: { operationKey: string; expectedGeneration: number }) =>
		apiRequest<unknown>("POST", `/admin/recover-attachment-cleanup/${box(mailboxId)}/${encodeURIComponent(recoveryRef)}`, body),
	parkedR2Deletion: (mailboxId: string, list?: RecoveryList) => apiRequest<unknown>("GET", `/admin/recover-r2-deletion/${box(mailboxId)}${listQuery(list)}`),
	recoverR2Deletion: (mailboxId: string, recoveryRef: string, body: { operationKey: string; expectedGeneration: number }) =>
		apiRequest<unknown>("POST", `/admin/recover-r2-deletion/${box(mailboxId)}/${encodeURIComponent(recoveryRef)}`, body),
	parkedDraftCleanup: (mailboxId: string, list?: RecoveryList) => apiRequest<unknown>("GET", `/admin/recover-draft-cleanup/${box(mailboxId)}${listQuery(list)}`),
	recoverDraftCleanup: (mailboxId: string, claimToken: string, body: { expectedGeneration: number; destinationKeys: string[] }) =>
		apiRequest<unknown>("POST", `/admin/recover-draft-cleanup/${box(mailboxId)}/${encodeURIComponent(claimToken)}`, body),
	rebuildSemanticIndex: (mailboxId: string) => apiRequest<{ scheduled: true }>("POST", `/admin/mailboxes/${box(mailboxId)}/semantic-rebuild`),
	/** Import one raw RFC 822 message from an old provider's folder (e.g. "Inbox", "Sent"). */
	importMessage: async (mailboxId: string, sourceFolder: string, raw: Blob | string) => {
		const response = await fetch(`/admin/import/${box(mailboxId)}?folder=${encodeURIComponent(sourceFolder)}`, { method: "POST", credentials: "same-origin", body: raw });
		if (!response.ok) throw new ApiError(response.status, ((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? response.statusText);
		return (await response.json()) as { status: "imported" | "duplicate"; folder: string };
	},
};
