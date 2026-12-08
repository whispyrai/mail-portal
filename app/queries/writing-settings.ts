import { apiRequest, mailboxPath } from "../../shared/api-request";
import type { AiHeld } from "./ai";

export const voiceFields = [
	["greeting", "Greeting", 220], ["signOff", "Sign-off", 220], ["length", "Typical length", 220],
	["formality", "Tone", 220], ["language", "Languages", 220], ["phrases", "Phrases you use", 350],
] as const;
export type VoiceCard = Record<(typeof voiceFields)[number][0], string>;
export type VoiceResponse = { state: "ready"; card: VoiceCard; source: "settings" | "sent"; edited: boolean } | { state: "company"; card: null } | AiHeld;

const voicePath = (id: string) => `${mailboxPath(id)}/ai/voice`;
export const writingApi = {
	signatureSuggestion: (id: string) => apiRequest<{ signature: string }>("GET", `${mailboxPath(id)}/ai/signature-suggestion`),
	voice: (id: string) => apiRequest<VoiceResponse>("GET", voicePath(id)),
	updateVoice: (id: string, card: VoiceCard) => apiRequest<VoiceResponse>("PUT", voicePath(id), card),
};
