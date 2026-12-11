import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { getMailboxStub } from "../email-helpers.ts";
import { writingBody } from "./thread.ts";
import { isPracticeWriting, type SentWritingHistory } from "./writing.ts";

type MailStub = ReturnType<typeof getMailboxStub>;

export async function personalHistory(env: Env, stub: MailStub, mailboxId: string, owner: string) {
	const own = await stub.getOwnSentWriting(owner);
	if (own.samples.length >= 40) return own;
	const recent = (await stub.getEmails({ folder: Folders.SENT, limit: 40 }))
		.filter((mail) => mail.sender?.toLowerCase() === mailboxId.toLowerCase() && !own.samples.some(({ id }) => id === mail.id));
	const key = `ai/imported-writing/v2/${mailboxId}.json`;
	const prior = await (await env.BUCKET.get(key))?.json<{ ids: string[]; samples: SentWritingHistory["samples"] }>();
	const ids = recent.map(({ id }) => id);
	if (prior && JSON.stringify(prior.ids) === JSON.stringify(ids)) {
		return { total: own.total, samples: [...own.samples, ...prior.samples].slice(0, 40) };
	}
	const samples: SentWritingHistory["samples"] = [];
	for (let i = 0; i < recent.length; i += 8) {
		const batch = await Promise.all(recent.slice(i, i + 8).map(async (mail) => {
			const stored = await stub.getEmail(mail.id);
			if (stored?.recipient_memory_origin !== "admin_import" || isPracticeWriting(stored.recipient, stored.message_id)) return null;
			const body = await writingBody(env, stub, stored, 2400);
			return body ? { id: mail.id, threadId: mail.thread_id ?? mail.id, subject: mail.subject ?? "",
				recipients: mail.recipient ?? "", body } : null;
		}));
		samples.push(...batch.filter((sample) => sample !== null));
	}
	await env.BUCKET.put(key, JSON.stringify({ ids, samples }));
	return { total: own.total, samples: [...own.samples, ...samples].slice(0, 40) };
}
