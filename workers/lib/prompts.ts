// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Brand } from "../routes/brand.ts";

export type CompanyNotes = {
	whatWeDo: string;
	whoWeWriteTo: string;
	neverSay: string;
	howWeSignOff: string;
	facts: string;
};

export const COMPANY_NOTES: Record<Brand, CompanyNotes> = {
	whispyr: {
		whatWeDo: "Whispyr is an AI-powered CRM for real estate brokerages in the MENA region.",
		whoWeWriteTo: "Brokerage owners, real estate developers and sales teams.",
		neverSay: "Never quote pricing in cold outreach. Never invent pricing, discounts, dates or promises.",
		howWeSignOff: "Warm and professional. Lead with the prospect's interest. Sign off as the rep.",
		facts: "Offer a demo when a prospect asks about pricing. Ask what times work for them.",
	},
	wiser: {
		whatWeDo: "WiserChat is a real estate advisory platform for the Egyptian market.",
		whoWeWriteTo: "Property buyers, developers, real estate partners and service providers.",
		neverSay: "Do not give property advice, promise developer terms or invent price or availability.",
		howWeSignOff: "Warm, clear and professional. Use 'we' when writing for the team.",
		facts: "Buyers use WiserChat for free. WiserChat earns commission on developer deals it sources.",
	},
	marquista: {
		whatWeDo: "Marquista is an Egyptian production house making social campaigns, TV commercials and music videos.",
		whoWeWriteTo: "Clients, brands, talent, crew, locations and suppliers.",
		neverSay: "Do not commit to a price, date or deliverable the team has not stated.",
		howWeSignOff: "Warm, polished and professional.",
		facts: "Marquista makes elegant, high-end creative work.",
	},
	"1997visuals": {
		whatWeDo: "1997 is a creative production house making campaign films and social-first content.",
		whoWeWriteTo: "Clients, brands, talent, crew, locations and suppliers.",
		neverSay: "Do not commit to a price, date or deliverable the team has not stated.",
		howWeSignOff: "Warm, polished and professional.",
		facts: "1997 handles the brief, shoot, edit and color through final delivery.",
	},
};
