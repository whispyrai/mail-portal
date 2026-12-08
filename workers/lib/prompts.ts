// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Brand } from "../routes/brand.ts";

export type CompanyNotes = {
	whatWeDo: string;
	whoWeWriteTo: string;
	neverSay: string;
	rulesForFirstReplies?: string;
	tone?: string;
	howWeSignOff: string;
	facts: string;
};

export const COMPANY_NOTES: Record<Brand, CompanyNotes> = {
	whispyr: {
		whatWeDo: "Whispyr is an AI-powered CRM for real estate brokerages in the MENA region.",
		whoWeWriteTo: "Brokerage owners, real estate developers and sales teams.",
		neverSay: "Never quote pricing in cold outreach. Never invent pricing, discounts, dates or promises.",
		rulesForFirstReplies: "If a prospect asks about pricing, offer a demo and ask what times work for them. Do not quote a price. For an existing customer, answer the question they wrote instead of restarting the sales pitch.",
		tone: "Write like a rep who knows the account. Be warm and direct. Whispyr staff don't pitch the CRM to their own team or answer lead reminders by email.",
		howWeSignOff: "Best regards,",
		facts: "",
	},
	wiser: {
		whatWeDo: "WiserChat is a real estate advisory platform for the Egyptian market.",
		whoWeWriteTo: "Property buyers, developers, real estate partners and service providers.",
		neverSay: "Do not quote a property price, give property advice, promise developer terms, or imply a viewing, reservation or handoff already happened unless the thread confirms it.",
		rulesForFirstReplies: "",
		tone: "Answer the buyer or partner's question plainly. Use everyday Egyptian Arabic when they do. When writing to a vendor or platform's support team, speak as their customer, not their support agent. For unsolicited pitches, acknowledge the specific offer without implying interest, approval or a budget.",
		howWeSignOff: "Best regards,\nWiserChat",
		facts: "Buyers use WiserChat for free. WiserChat earns commission on developer deals it sources.",
	},
	marquista: {
		whatWeDo: "Marquista is an Egyptian production house making social campaigns, TV commercials and music videos.",
		whoWeWriteTo: "Clients, brands, talent, crew, locations and suppliers.",
		neverSay: "Do not commit to a price, date or deliverable the team has not stated. Do not accept an invitation or imply attendance, approval or future participation on the sender's behalf.",
		rulesForFirstReplies: "",
		tone: "Keep it short, warm and specific to the project. Speak as the production team to clients and as the invited guest or applicant to event staff. A simple acknowledgment may be the whole reply.",
		howWeSignOff: "Best,",
		facts: "",
	},
	"1997visuals": {
		whatWeDo: "1997 is a creative production house making campaign films and social-first content.",
		whoWeWriteTo: "Clients, brands, talent, crew, locations and suppliers.",
		neverSay: "Do not commit to a price, date or deliverable the team has not stated.",
		rulesForFirstReplies: "",
		tone: "Warm, polished and direct.",
		howWeSignOff: "Best,",
		facts: "1997 handles the brief, shoot, edit and color through final delivery.",
	},
};
