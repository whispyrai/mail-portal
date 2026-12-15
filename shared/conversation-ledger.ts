import type { Owed } from "./conversation-state.ts";

export type LedgerSide = "us" | "them";

export type LedgerParty = {
	address: string;
	actorId?: string;
	name: string | null;
	company: string | null;
	role: string | null;
};

export type LedgerCitation = {
	messageId: string;
	// UTF-16 offsets into the normalized, quote-stripped message body.
	start: number;
	end: number;
	text: string;
};

export type LedgerItem = {
	by: LedgerSide;
	author: LedgerParty;
	source: LedgerCitation;
	status: "open" | "fulfilled" | "withdrawn";
	strength?: "firm" | "tentative";
	resolvedBy?: LedgerCitation;
};

export type ConversationLedger = {
	mailbox: string | null;
	persona: string | null;
	rosterName: string | null;
	ours: LedgerParty[];
	theirs: LedgerParty[];
	asks: LedgerItem[];
	commitments: LedgerItem[];
	facts: LedgerCitation[];
	dates: { at: string; source: LedgerCitation }[];
	latest: { id: string; at: string } | null;
};

export type LedgerView = ConversationLedger & { owed: Owed; eventSeq: number };
