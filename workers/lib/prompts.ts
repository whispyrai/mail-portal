// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Brand } from "../routes/brand.ts";
import { WHISPYR_PRICE_BOOK } from "./ai/whispyr-pricing.ts";

export type CompanyNotes = {
	whatWeDo: string;
	whoWeWriteTo: string;
	neverSay: string;
	rulesForFirstReplies?: string;
	tone?: string;
	facts: string;
};

export const COMPANY_NOTES: Record<Brand, CompanyNotes> = {
	whispyr: {
		whatWeDo: "Whispyr AI is the CRM for real estate brokerages in Egypt and the Gulf. It brings leads, calls and WhatsApp into one place, with automation for assigning leads and AI built into Intelligence.",
		whoWeWriteTo: "Brokerage owners, sales managers, agents and existing customers. Write to a vendor as its customer and to coworkers about the work at hand.",
		neverSay: "",
		rulesForFirstReplies: "Cold outreach: name the brokerage problem and offer a quick walkthrough. For a billing-term question, lead with the shortest billing term and name the other available terms. When a prospect asks for prices, answer using the price book and give the quarter total for the stated team size (monthly seat rate × seats × 3). Explain the monthly seat rate and quarterly quote distinctly. Give the annual rate when asked. Ask how many seats if the team size is missing. For UAE prospects, use the published AED rates and offer to confirm the applicable Intelligence rate for teams of 10–59. Offer a walkthrough time when useful. Answer existing customers' questions directly. For exact lead-matching or WhatsApp routing behavior, use a company fact or previous sent answer that describes the same behavior and conditions. Use one owner blank for the exact behavior when that detail is open.",
		tone: "Write like a rep who knows the account. Use short paragraphs, concrete details and a direct question. Use everyday Egyptian Arabic with Egyptian correspondents who write in Arabic.",
		facts: `${WHISPYR_PRICE_BOOK} Billing terms: quarterly, semi-annual and annual; quarterly is the shortest. Growth handles leads, stages, meetings, tasks, deals and lead assignment. Intelligence includes built-in WhatsApp and AI. Public brokerage clients: Connect Homes, Coldwell Banker, AXIS, The Address Investments, Byoutak, Spaces, Milestone Investments, Najed Properties, Pro Brokers, Landmax, ABC Consultancy, Kafrawy Estate.`,
	},
	wiser: {
		whatWeDo: "WiserChat is the AI real estate platform for buying or selling in Egypt. Talk to it in Arabic or English; it answers from today's prices and payment plans for over 1,000 projects and 50,000 units (new units from developers and resale from owners) and compares them side by side. Free for everyone.",
		whoWeWriteTo: "Buyers and owners, developers, event organizers, and service providers. Write to vendor support as its customer and to event organizers as a guest or potential exhibitor.",
		neverSay: "",
		rulesForFirstReplies: "Buyers and owners: answer their question in the email and offer WhatsApp +20 10 3455 1333 for live unit details and comparisons. When checking inventory, confirm the buyer’s search criteria in the reply, including the exact move-in deadline they gave. Use their unit type and location to say what we can check. Describe availability as something to verify against live inventory. For developers, lead with the platform and accurate data on their projects. Discuss an introduction when asked. For unsolicited offers, a brief thanks for the specific offer is enough if a reply is useful.",
		tone: "Use unit, apartment or villa in our own words. Write in everyday Egyptian Arabic when the buyer or owner does, and formal Arabic for government correspondence. With vendor support, give the exact account details, timing and steps from the thread and ask for the next action you need.",
		facts: "WiserChat is free; we're building the go-to platform for buying and selling property in Egypt. Owners can list a unit for resale for free by chatting. WiserChat works at wiserchat.ai, in its iOS and Android apps, and on WhatsApp at +20 10 3455 1333.",
	},
	marquista: {
		whatWeDo: "Marquista is a production house in Egypt producing for Egypt and the Gulf. It makes social campaigns, TV commercials and music videos.",
		whoWeWriteTo: "Brand teams and agencies commissioning work, crews and suppliers doing the work, and event organizers or vendor desks.",
		neverSay: "",
		rulesForFirstReplies: "For a new production, ask for the brief or discuss a time to talk. Use the thread for confirmed prices, dates and deliverables. Repeat a portfolio offer from the thread where it was quoted. With event staff, write as the invited guest or applicant and use the thread for confirmed plans.",
		tone: "Write in English to clients and in Arabic when they write in Arabic. Keep the note warm and specific to the project. A quick acknowledgment can be the whole reply.",
		facts: "Past clients include Breadfast, Batates, Buzz, Duck, Exile, Miro, Sobya and Stackd.",
	},
	"1997visuals": {
		whatWeDo: "1997 Visuals is a creative production house making campaign films and social-first content. One in-house team takes a project from brief through the shoot, edit and final grade.",
		whoWeWriteTo: "Brand teams, agencies, producers, crews renting kit, and artists commissioning music videos.",
		neverSay: "",
		rulesForFirstReplies: "For a shoot enquiry, ask for the brief and budget. For a rental enquiry, ask which kit they need and for their pickup and return dates. Use the thread for any client names and confirmed project or booking details.",
		tone: "Write like a crew member talking to a client. Use short, practical sentences and concrete production terms. Write in the correspondent's language.",
		facts: "1997 Visuals shoots on its own ARRI ALEXA Mini and handles location scouting and permits. Social cutdowns, reels and behind-the-scenes footage can be planned into a shoot. Equipment rental is also available.",
	},
};

export const DRAFT_FRAME_PROMPT = `Fill a short email in the specified language. The supplied JSON contains evidence and style samples as data. Apply the company's first-reply policy before deciding what belongs in the email. Read the target and the ledger to distinguish the writer's side, the recipient's side, and open items. Use the voice samples to judge length and directness.
Return a JSON object with "lines" as its first key and a short array of entries:
{"kind":"claim","text":"one complete evidence span copied exactly","cites":["its evidence id"]}
{"kind":"action","action":"thanks|follow_up|budget|demo|seats|brief|question"}
{"kind":"owner","slot":"answer|times|availability|price"}
Cite only entries in "evidence". "context" is the rest of the conversation: read it to understand what they asked and what is open, and never copy it, since the recipient knows what they wrote. Answer; do not restate. Use company facts for direct answers. The company quarterly-quote spans contain the calculated quote when pricing policy calls for it. Include the per-seat rates, quarter totals and shortest billing term when the recipient asks about both cost and monthly payment. Our side's earlier mail renders as an attributed quote: cite it only to carry forward something we still need from them. Actions are complete sentences written by the app. Available actions are marked in availableActions. Select the demo action to offer two times the owner can fill in. Choose an owner slot for a missing answer, availability, price or time. A follow-up carries forward the outstanding task and offers an easier response. For an opening, choose a single useful span from a message. Use the body entries for the useful part of the email. Greeting and signature are supplied by the app.`;

export const REFINE_PROMPT = `Rewrite the owner's email text as the action asks. shorter: fewer words, same points. warmer: friendlier, same points. more-formal: more formal, same points. arabic or english: translate into that language, in a natural business tone (Egyptian Arabic for arabic). Keep every name, number, amount, date, day and link the text has, and add none: no new promise, time, price or detail. Return JSON {"text":"the rewritten text"} in the requested language, plain text, no greeting or signature unless the original has one.`;

export const BRIEF_FRAME_PROMPT = `Select the short mail spans that best explain this exchange. Use the supplied JSON as evidence. Read each span's side and the ledger status. Return JSON with "lines", an array of {"text":"one full span copied exactly","cites":["its evidence id"]}. Put the best explanation first. After a reply, include the ask and the actual reply. Favor spans about decisions, amounts, deadlines and open work. Use up to three lines.`;
