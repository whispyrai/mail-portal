import { get } from "./api-request.ts";
import {
	normalizeMailPeopleListQuery,
	normalizeMailPersonTimelineQuery,
	validateMailPeopleListResponse,
	validateMailPersonDetailResponse,
	validateMailPersonTimelineResponse,
	type MailPeopleListResponse,
	type MailPeopleSort,
	type MailPersonDetailResponse,
	type MailPersonTimelineResponse,
} from "../../shared/mail-people.ts";

export type MailPeopleListRequest = {
	limit?: number;
	q?: string;
	sort?: MailPeopleSort;
	cursor?: string | null;
};

export type MailPersonTimelineRequest = {
	limit?: number;
	cursor?: string | null;
};

export const peopleApi = {
	listMailPeople: (
		mailboxId: string,
		input: MailPeopleListRequest,
		opts?: { signal?: AbortSignal },
	): Promise<MailPeopleListResponse> => {
		const params = new URLSearchParams();
		if (input.limit !== undefined) params.set("limit", String(input.limit));
		if (input.q) params.set("q", input.q);
		if (input.sort) params.set("sort", input.sort);
		if (input.cursor) params.set("cursor", input.cursor);
		const normalized = normalizeMailPeopleListQuery(params);
		return get<unknown>(
			`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/people`,
			{ params: Object.fromEntries(params), signal: opts?.signal },
		).then((value) => validateMailPeopleListResponse(value, normalized));
	},
	getMailPerson: (
		mailboxId: string,
		personId: string,
		opts?: { signal?: AbortSignal },
	): Promise<MailPersonDetailResponse> => get<unknown>(
		`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/people/${encodeURIComponent(personId)}`,
		{ signal: opts?.signal },
	).then((value) => validateMailPersonDetailResponse(value, personId)),
	listMailPersonTimeline: (
		mailboxId: string,
		personId: string,
		input: MailPersonTimelineRequest,
		opts?: { signal?: AbortSignal },
	): Promise<MailPersonTimelineResponse> => {
		const params = new URLSearchParams();
		if (input.limit !== undefined) params.set("limit", String(input.limit));
		if (input.cursor) params.set("cursor", input.cursor);
		const normalized = normalizeMailPersonTimelineQuery(params, personId);
		return get<unknown>(
			`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/people/${encodeURIComponent(personId)}/timeline`,
			{ params: Object.fromEntries(params), signal: opts?.signal },
		).then((value) =>
			validateMailPersonTimelineResponse(value, personId, normalized));
	},

	// Emails
};
