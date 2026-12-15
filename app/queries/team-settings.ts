import { apiRequest } from "../../shared/api-request";
import type { Person } from "../../shared/team";
import type { CompanyNotes } from "../../workers/lib/prompts";

const root = "/api/v1/admin";
const members = (mailboxId: string) => `${root}/shared-mailboxes/${encodeURIComponent(mailboxId)}/members`;
export type MailboxMember = Pick<Person, "id" | "email" | "role" | "isActive">;

/** This month's AI spend in dollars; `month` is YYYY-MM. */
export type AiUsage = { month: string; budgetUsd: number; spentUsd: number; projectedUsd: number; paused: boolean };

export const teamSettings = {
	members: (id: string) => apiRequest<{ members: MailboxMember[] }>("GET", members(id)),
	addMember: (id: string, userId: string) => apiRequest<MailboxMember>("POST", members(id), { userId }),
	removeMember: (id: string, userId: string) => apiRequest<void>("DELETE", `/api/v1/admin/shared-mailboxes/${encodeURIComponent(id)}/members/${encodeURIComponent(userId)}`),
	company: () => apiRequest<{ notes: CompanyNotes }>("GET", `${root}/ai/company`),
	saveCompany: (notes: CompanyNotes) => apiRequest<{ notes: CompanyNotes }>("PUT", `${root}/ai/company`, notes),
	usage: () => apiRequest<AiUsage>("GET", `${root}/ai/usage`),
};
