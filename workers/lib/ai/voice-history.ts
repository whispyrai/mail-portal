import { Folders } from "../../../shared/folders.ts";
import type { Env } from "../../types.ts";
import { getMailboxStub } from "../email-helpers.ts";
import { writingBody } from "./thread.ts";
import { isPracticeWriting, learnVoice, type SentWritingHistory } from "./writing.ts";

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


export async function refreshMailboxWritingVoices(env: Env) {
	if (!env.AI) return;
	const cursorKey = "ai/voices/refresh-cursor";
	const after = await (await env.BUCKET.get(cursorKey))?.text() ?? "";
	const { results } = await env.DB.prepare(`
		SELECT m.id, m.owner_user_id AS owner
		FROM mailboxes m JOIN users u ON u.id = m.owner_user_id
		WHERE m.type = 'PERSONAL' AND m.is_active = 1 AND u.is_active = 1 AND m.id > ?
		ORDER BY m.id LIMIT 4
	`).bind(after).all<{ id: string; owner: string }>();
	const settled = await Promise.allSettled(results.map(async ({ id, owner }) => {
		const history = await personalHistory(env, getMailboxStub(env, id), id, owner);
		await learnVoice(env, id, owner, history);
	}));
	await env.BUCKET.put(cursorKey, results.length === 4 ? results.at(-1)!.id : "");
	if (settled.some(({ status }) => status === "rejected")) {
		console.warn("[writing-voice] Some mailboxes could not refresh this hour");
	}
}
