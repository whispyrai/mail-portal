import type { Email } from "~/types";

export type SimilarScope = "address" | "domain" | "name";

/** What two rows share when they are "similar" by this scope: the sender's address, their domain, or their name. */
export const similarKey = (scope: SimilarScope) => (row: Email) =>
	scope === "name" ? row.sender_name?.trim().toLowerCase() : scope === "domain" ? row.sender.toLowerCase().split("@").at(-1) : row.sender.toLowerCase();

