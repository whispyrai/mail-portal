import type { ConversationListRow } from "../../shared/conversation.ts";
import { signedByTeammate } from "../lib/imported-mail-handler.ts";
import type { Env } from "../types.ts";

type HandlerEvidence = Pick<ConversationListRow, "last_handled_by" | "last_handled_at"> & {
	mailboxId?: string;
	imported_sent_at?: string | null;
	imported_signature_candidate?: string | null;
};

async function mailboxDisplayName(env: Env, address: string) {
	const document = await env.BUCKET.get(`mailboxes/${address}.json`);
	const settings = await document?.json<{ fromName?: string }>();
	return settings?.fromName?.trim();
}

export async function teammateName(env: Env, user: { email: string; mailbox_address: string }) {
	return await mailboxDisplayName(env, user.mailbox_address) || user.email.split("@")[0];
}

export async function withHandlerNames<T extends HandlerEvidence>(env: Env, rows: T[], mailboxId?: string) {
	const users = new Map<string, { id: string; email: string; mailbox_address: string }>();
	const ids = [...new Set(rows.flatMap((row) => row.last_handled_by ? [row.last_handled_by] : []))];
	if (ids.length) {
		const { results } = await env.DB.prepare(
			`SELECT id, email, mailbox_address FROM users WHERE id IN (${ids.map(() => "?").join(", ")})`,
		).bind(...ids).all<{ id: string; email: string; mailbox_address: string }>();
		for (const user of results) users.set(user.id, user);
	}
	const candidateBoxes = [...new Set(rows.flatMap((row) => {
		const box = row.mailboxId ?? mailboxId;
		return row.imported_signature_candidate && box ? [box] : [];
	}))];
	const roster = new Map<string, string[]>();
	if (candidateBoxes.length) {
		const { results } = await env.DB.prepare(
			`SELECT m.id AS mailbox, u.id, u.email, u.mailbox_address FROM mailboxes m
			JOIN users u ON u.role = 'ADMIN' OR EXISTS (
				SELECT 1 FROM mailbox_memberships mm WHERE mm.mailbox_id = m.id AND mm.user_id = u.id
			)
			WHERE m.type = 'SHARED' AND m.id IN (${candidateBoxes.map(() => "?").join(", ")})`,
		).bind(...candidateBoxes).all<{ mailbox: string; id: string; email: string; mailbox_address: string }>();
		for (const user of results) {
			users.set(user.id, user);
			const members = roster.get(user.mailbox) ?? [];
			members.push(user.id);
			roster.set(user.mailbox, members);
		}
	}
	const [names, teamNames] = await Promise.all([
		Promise.all([...users.values()].map(async (user) => [user.id, await teammateName(env, user)] as const)).then((names) => new Map(names)),
		Promise.all([...roster.keys()].map(async (box) => [box, await mailboxDisplayName(env, box)] as const)).then((names) => new Map(names)),
	]);
	return rows.map(({ imported_signature_candidate, imported_sent_at, ...row }) => {
		const box = row.mailboxId ?? mailboxId ?? "";
		const memberNames = (roster.get(box) ?? []).flatMap((id) => names.get(id) ?? []);
		const aliases = [teamNames.get(box), box.split("@")[1]?.split(".")[0]].filter((name): name is string => Boolean(name));
		const credited = !row.last_handled_by && imported_signature_candidate ? signedByTeammate(imported_signature_candidate, memberNames, aliases) : null;
		return {
			...row,
			last_handled_at: row.last_handled_at ?? (credited ? imported_sent_at : null),
			last_handled_name: row.last_handled_by ? names.get(row.last_handled_by) ?? null : credited,
		};
	});
}
