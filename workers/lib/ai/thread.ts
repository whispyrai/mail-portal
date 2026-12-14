import { readMessageClassification } from "../../../shared/message-classification.ts";
import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import type { MailboxDO } from "../../durableObject/index.ts";
import type { MailEvidence } from "./drafts.ts";
import { mailWritingText } from "./writing.ts";

type BodyReader = Pick<MailboxDO, "getEmailBodySource">;
export type AttachmentName = { filename?: string | null; disposition?: string | null };
export function attachmentNames(attachments: AttachmentName[] = []) {
	return attachments.flatMap(({ filename, disposition }) =>
		filename?.trim() && disposition?.toLowerCase() !== "inline" ? [filename.trim()] : []);
}

export type MailEvidenceRow = {
	id: string; sender?: string | null; sender_name?: string | null; subject?: string | null;
	recipient?: string | null; folder_id?: string | null; place?: string | null; sent_by?: string | null; raw_headers?: string | null; classification?: string | null;
	body?: string | null; body_external?: boolean; date?: string | null;
	attachments?: AttachmentName[];
};

export async function writingBody(env: Env, stub: BodyReader, mail: { id: string; body?: string | null; body_external?: boolean }, limit = 14_000) {
	if (mail.body_external) {
		const source = await stub.getEmailBodySource(mail.id);
		const part = source?.storage === "external"
			? [...source.parts].sort((a, b) => Number(a.contentType !== "text/plain") - Number(b.contentType !== "text/plain"))[0] : undefined;
		if (part) {
			const object = await env.BUCKET.get(part.r2Key, { range: { offset: 0, length: Math.min(part.byteLength, limit * 4) } });
			if (object) return mailWritingText(await object.text()).slice(0, limit);
		}
	}
	return mailWritingText(mail.body ?? "").slice(0, limit);
}


export async function threadEvidence(stub: BodyReader, rows: MailEvidenceRow[], env?: Env): Promise<MailEvidence[]> {
	const ordered = [...rows].filter((m) => m.folder_id !== Folders.DRAFT && m.folder_id !== Folders.OUTBOX)
		.sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id.localeCompare(b.id));
	const result: MailEvidence[] = [];
	for (let i = 0; i < ordered.length; i += 12) {
		result.push(...await Promise.all(ordered.slice(i, i + 12).map(async (m, j) => ({
			id: m.id, sender: m.sender ?? "", senderName: m.sender_name ?? undefined, subject: m.subject ?? "",
			recipient: m.recipient ?? "", folderId: m.folder_id ?? undefined, place: m.place ?? undefined, authored: Boolean(m.sent_by),
			attachmentNames: attachmentNames(m.attachments),
			date: m.date ?? undefined, rawHeaders: m.raw_headers, classification: readMessageClassification(m.classification), body: env
				? await writingBody(env, stub, m, ordered.length > 12 && i + j < ordered.length - 8 ? 1800 : 14_000)
				: mailWritingText(m.body ?? ""),
		}))));
	}
	return result;
}
