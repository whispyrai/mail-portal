export const PERSON_ROLES = ["ADMIN", "AGENT"] as const;
export type PersonRole = (typeof PERSON_ROLES)[number];

/** A teammate: one sign-in and the Personal Mailbox that goes with it. */
export interface Person {
	id: string;
	email: string;
	/** The mailbox's sender name; null when its settings document is missing. */
	name: string | null;
	role: PersonRole;
	isActive: boolean;
	mailboxAddress: string;
	createdAt: number;
}

export interface PeopleResponse {
	people: Person[];
}

export interface CreatePersonRequest {
	address: string;
	name: string;
	password: string;
	role: PersonRole;
}

export interface SetPersonPasswordRequest {
	password: string;
}

export type TeamErrorCode =
	| "FORBIDDEN"
	| "INVALID"
	| "NOT_FOUND"
	| "ADDRESS_NOT_ALLOWED"
	| "ADDRESS_TAKEN"
	| "SELF_DEACTIVATION";

export interface TeamError {
	error: string;
	code: TeamErrorCode;
}

export type TeamActivity = {
	id: string;
	action: string;
	actorEmail: string;
	mailbox: string;
	at: string;
	message?: { id: string; subject: string };
	/** How many conversations it covered, when more than one. */
	conversations?: number;
};
