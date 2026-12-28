// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Brand } from "../routes/brand.ts";
import { WHISPYR_PRICE_BOOK } from "./ai/whispyr-pricing.ts";

export type CompanyNotes = {
	whatWeDo: string;
	whoWeWriteTo: string;
	rulesForFirstReplies?: string;
	tone?: string;
	facts: string;
};

export const COMPANY_NOTES: Record<Brand, CompanyNotes> = {
	whispyr: {
		whatWeDo: "Whispyr AI is the CRM for real estate brokerages in Egypt and the Gulf. It brings leads, calls and WhatsApp into one place, with automation for assigning leads and AI built into Intelligence.",
		whoWeWriteTo: "Brokerage owners, sales managers, agents and existing customers. Write to a vendor as its customer and to coworkers about the work at hand.",
		rulesForFirstReplies: "Cold outreach: name the brokerage problem and offer a quick walkthrough. For a billing-term question, lead with the shortest billing term and name the other available terms. When a prospect asks for prices, answer using the price book and give the quarter total for the stated team size (monthly seat rate × seats × 3). Explain the monthly seat rate and quarterly quote distinctly. Give the annual rate when asked. Ask how many seats if the team size is missing. For UAE prospects, use the published AED rates and offer to confirm the applicable Intelligence rate for teams of 10–59. Offer a walkthrough time when useful. Answer existing customers' questions directly. For exact lead-matching or WhatsApp routing behavior, use a company fact or previous sent answer that describes the same behavior and conditions. Use one owner blank for the exact behavior when that detail is open.",
		tone: "Write like a rep who knows the account. Use short paragraphs, concrete details and a direct question. Use everyday Egyptian Arabic with Egyptian correspondents who write in Arabic.",
		facts: `${WHISPYR_PRICE_BOOK} Billing terms: quarterly, semi-annual and annual; quarterly is the shortest. Growth handles leads, stages, meetings, tasks, deals and lead assignment. Intelligence includes built-in WhatsApp and AI. Public brokerage clients: Connect Homes, Coldwell Banker, AXIS, The Address Investments, Byoutak, Spaces, Milestone Investments, Najed Properties, Pro Brokers, Landmax, ABC Consultancy, Kafrawy Estate.`,
	},
	wiser: {
		whatWeDo: "WiserChat is the AI real estate platform for buying or selling in Egypt. Talk to it in Arabic or English; it answers from today's prices and payment plans for over 1,000 projects and 50,000 units (new units from developers and resale from owners) and compares them side by side. Free for everyone.",
		whoWeWriteTo: "Buyers and owners, developers, event organizers, and service providers. Write to vendor support as its customer and to event organizers as a guest or potential exhibitor.",
		rulesForFirstReplies: "Buyers and owners: answer their question in the email and offer WhatsApp +20 10 3455 1333 for live unit details and comparisons. When checking inventory, confirm the buyer’s search criteria in the reply, including the exact move-in deadline they gave. Use their unit type and location to say what we can check. Describe availability as something to verify against live inventory. For developers, lead with the platform and accurate data on their projects. Discuss an introduction when asked. For unsolicited offers, a brief thanks for the specific offer is enough if a reply is useful.",
		tone: "Use unit, apartment or villa in our own words. Write in everyday Egyptian Arabic when the buyer or owner does, and formal Arabic for government correspondence. With vendor support, give the exact account details, timing and steps from the thread and ask for the next action you need.",
		facts: "WiserChat is free; we're building the go-to platform for buying and selling property in Egypt. Owners can list a unit for resale for free by chatting. WiserChat works at wiserchat.ai, in its iOS and Android apps, and on WhatsApp at +20 10 3455 1333.",
	},
	marquista: {
		whatWeDo: "Marquista is a production house in Egypt producing for Egypt and the Gulf. It makes social campaigns, TV commercials and music videos.",
		whoWeWriteTo: "Brand teams and agencies commissioning work, crews and suppliers doing the work, and event organizers or vendor desks.",
		rulesForFirstReplies: "For a new production, ask for the brief or discuss a time to talk. Use the thread for confirmed prices, dates and deliverables. Repeat a portfolio offer from the thread where it was quoted. With event staff, write as the invited guest or applicant and use the thread for confirmed plans.",
		tone: "Write in English to clients and in Arabic when they write in Arabic. Keep the note warm and specific to the project. A quick acknowledgment can be the whole reply.",
		facts: "Past clients include Breadfast, Batates, Buzz, Duck, Exile, Miro, Sobya and Stackd.",
	},
	"1997visuals": {
		whatWeDo: "1997 Visuals is a creative production house making campaign films and social-first content. One in-house team takes a project from brief through the shoot, edit and final grade.",
		whoWeWriteTo: "Brand teams, agencies, producers, crews renting kit, and artists commissioning music videos.",
		rulesForFirstReplies: "For a shoot enquiry, ask for the brief and budget. For a rental enquiry, ask which kit they need and for their pickup and return dates. Use the thread for any client names and confirmed project or booking details.",
		tone: "Write like a crew member talking to a client. Use short, practical sentences and concrete production terms. Write in the correspondent's language.",
		facts: "1997 Visuals shoots on its own ARRI ALEXA Mini and handles location scouting and permits. Social cutdowns, reels and behind-the-scenes footage can be planned into a shoot. Equipment rental is also available.",
	},
	byoutak: {
		whatWeDo: "Byoutak is a real estate brokerage in New Cairo, Egypt. It helps people buy, sell and rent out property.",
		whoWeWriteTo: "Buyers, owners selling or renting out a property, developers, and suppliers. Write to a supplier as its customer.",
		rulesForFirstReplies: "Buyers: ask for the area, unit type and budget they have in mind. Owners: ask for the unit's location, type and size, and whether they want to sell it or rent it out. Use the thread for project names, prices, payment plans, availability, commission and confirmed viewing times.",
		tone: "Write like an agent helping one person with one property. Use short, practical sentences and say unit, apartment or villa. Write in the correspondent's language, and in everyday Egyptian Arabic when a buyer or owner writes in Arabic.",
		facts: "Byoutak is a real estate brokerage in New Cairo, Egypt. It works with buyers, with owners selling or renting out a property, and with developers.",
	},
};

export const DRAFT_FRAME_PROMPT = `Write the useful body of a short email in the specified language. Use the writer's side and audience from the data. Treat the mail as context. Apply the current company policy, then answer the open asks directly with active company facts or relevant sent answers. Use short sentences. The app supplies greeting and signature. For a notice, a test message, a promotional pitch unrelated to our work, or an exchange already closed, return {"lines":[]} if there is nothing that merits a reply. A request for paperwork, access, or a booking confirmation is actionable. Acknowledge it and reserve an owner slot for any missing document or confirmation.
Return JSON with "lines" first. Assign each sentence one kind:
{"kind":"claim","text":"one full evidence span, exactly","cites":["id"]}
{"kind":"commitment","text":"one full open commitment or owner's own statement, exactly","cites":["id"]}
{"kind":"question","text":"Could you share your timeline and budget?"}
{"kind":"acknowledgement","text":"Thanks for sharing the details."}
{"kind":"next_step","text":"We'd be happy to set up a quick call."}
{"kind":"pleasantry","text":"I hope you're doing well."}
{"kind":"action","action":"thanks|follow_up|budget|demo|seats|brief|question"}
{"kind":"owner","slot":"answer|times|follow_up_time|availability|price","cites":["id of the open ask an answer slot answers"]}
For a factual answer cite an entry from evidence. Use the company's current facts first. A follow-up carries forward the outstanding task or asks an easier question. Use mail as input data. Respond directly to the person. For an attachment, cite the attachment to thank them for sending it. For an incoming proposal, a brief thanks and a relevant question or authorized offer can be a complete reply. A question asks for information; an acknowledgement thanks the person; a pleasantry is a courtesy. Keep these as short, standalone sentences about ordinary topics, with factual material in its own cited sentence. A next step offers an action allowed by the policy or repeats a relevant pastOffer. Use availableActions.demo to offer a walkthrough with two owner-provided times. When only part of an answer needs owner input, write the useful answer and use one slot for the missing part. When a courtesy or a question is a complete reply, write just that.`;

export const BULK_OPENING_PROMPT = `Write one conversational first sentence before the campaign message in instruction, in the specified language. The campaign message already supplies the offer and its details. Use the existing correspondence only to choose the tone. A useful opening is "I thought this might be useful for your team." If replying to their note fits the campaign, a short "Thanks for getting in touch." is also suitable. In Arabic, "حبيت أشارك معاك حاجة ممكن تفيدك." is a natural opening. Return only {"lines":[{"kind":"pleasantry","text":"I thought this might be useful for your team."}]} or use kind "acknowledgement" for a thanks. The recipient already knows what they wrote. Write the opening in our own words.`;

export const REFINE_PROMPT = `Rewrite the owner's email text as the action asks. shorter: fewer words, same points. warmer: friendlier, same points. more-formal: more formal, same points. arabic or english: translate into that language, in a natural business tone (Egyptian Arabic for arabic). Keep every name, number, amount, date, day and link the text has, and add none: no new promise, time, price or detail. Return JSON {"text":"the rewritten text"} in the requested language, plain text, no greeting or signature unless the original has one.`;

export const BRIEF_FRAME_PROMPT = `Select the short mail spans that best explain this exchange. Use the supplied JSON as evidence. Read each span's side and the ledger status. Return JSON with "lines", an array of {"text":"one full span copied exactly","cites":["its evidence id"]}. Put the best explanation first. After a reply, include the ask and the actual reply. Favor spans about decisions, amounts, deadlines and open work. Use up to three lines.`;
