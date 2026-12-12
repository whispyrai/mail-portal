import type { Context } from "hono";
import { z } from "zod";
import { Folders } from "../../shared/folders.ts";
import { normalizedAddress } from "../../shared/recipient-addresses.ts";
import { actorFromSession } from "../lib/activity.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import { withHandlerNames } from "./mail-lists.ts";

type AppContext = Context<MailboxContext>;

const FolderBody = z.object({ folderId: z.string().trim().min(1).max(200) });
const ReadBody = FolderBody.extend({ read: z.boolean() });
const MoveBody = FolderBody.extend({
	representativeEmailId: z.string().trim().min(1).max(300),
});

function isReadFolder(folderId: string) {
	return folderId !== Folders.OUTBOX &&
		folderId !== Folders.DRAFT &&
		folderId !== Folders.SENT;
}

function isArchiveSource(folderId: string) {
	return !new Set<string>([
		Folders.OUTBOX,
		Folders.DRAFT,
		Folders.SENT,
		Folders.TRASH,
		Folders.ARCHIVE,
		Folders.SNOOZED,
	]).has(folderId);
}

function isTrashSource(folderId: string) {
	return folderId !== Folders.OUTBOX &&
		folderId !== Folders.DRAFT &&
		folderId !== Folders.TRASH &&
		folderId !== Folders.SNOOZED;
}

function mutationResponse(c: AppContext, result: { status: string; affectedCount?: number }) {
	if (result.status === "not_found") {
		return c.json({ error: "Conversation not found in this folder" }, 404);
	}
	if (result.status === "outbound_delivery_active") {
		return c.json(
			{ error: "Cancel queued sends before moving this conversation." },
			409,
		);
	}
	if (result.status === "snoozed_state_requires_unsnooze") {
		return c.json(
			{ error: "Unsnooze this conversation before moving it.", code: result.status },
			409,
		);
	}
	if (result.status === "invalid_action") {
		return c.json({ error: "This conversation move is unavailable in this folder" }, 409);
	}
	return c.json(result);
}

export async function handleSetConversationRead(c: AppContext) {
	const parsed = ReadBody.safeParse(await c.req.json());
	if (!parsed.success) return c.json({ error: "Folder ID and read state required" }, 400);
	if (!isReadFolder(parsed.data.folderId)) {
		return c.json({ error: "Read state is unavailable in this folder" }, 409);
	}
	const result = await c.var.mailboxStub.setConversationRead(
		c.req.param("conversationId")!,
		parsed.data.folderId,
		parsed.data.read,
		actorFromSession(c.get("session")),
	);
	return mutationResponse(c, result);
}

export async function handleArchiveConversation(c: AppContext) {
	const parsed = MoveBody.safeParse(await c.req.json());
	if (!parsed.success) {
		return c.json({ error: "Folder ID and representative Message ID required" }, 400);
	}
	if (!isArchiveSource(parsed.data.folderId)) {
		return c.json({ error: "Archive is unavailable in this folder" }, 409);
	}
	const result = await c.var.mailboxStub.archiveConversation(
		c.req.param("conversationId")!,
		parsed.data.folderId,
		parsed.data.representativeEmailId,
		actorFromSession(c.get("session")),
	);
	return mutationResponse(c, result);
}

export async function handleTrashConversation(c: AppContext) {
	const parsed = MoveBody.safeParse(await c.req.json());
	if (!parsed.success) {
		return c.json({ error: "Folder ID and representative Message ID required" }, 400);
	}
	if (!isTrashSource(parsed.data.folderId)) {
		return c.json({ error: "Trash is unavailable in this folder" }, 409);
	}
	const result = await c.var.mailboxStub.trashConversation(
		c.req.param("conversationId")!,
		parsed.data.folderId,
		parsed.data.representativeEmailId,
		actorFromSession(c.get("session")),
	);
	return mutationResponse(c, result);
}

/**
 * Every message in a conversation the reader may see (a teammate's unsent draft stays theirs), each of ours with who
 * wrote it: the teammate who sent it, else on a shared mailbox the one its sign-off names.
 */
export async function handleGetThread(c: AppContext) {
	const session = c.get("session")!;
	const mailboxId = c.var.authorizedMailboxId;
	const emails: Array<Record<string, any>> = await (c.var.mailboxStub as any).getThreadEmails(c.req.param("threadId")!, session.sub);
	const ours = (email: Record<string, any>) => email.folder_id !== Folders.DRAFT && normalizedAddress(email.sender) === normalizedAddress(mailboxId);
	const named = await withHandlerNames(
		c.env,
		emails.map((email) => ({
			...email,
			last_handled_by: email.sent_by ?? null,
			last_handled_at: null,
			imported_signature_candidate: !email.sent_by && ours(email) ? String(email.body ?? "").slice(-1800) : null,
		})),
		mailboxId,
	);
	return c.json(named.map(({ last_handled_by: sentBy, last_handled_at: _at, last_handled_name, ...email }) => ({
		...email,
		sent_by_name: last_handled_name,
		sent_by_you: sentBy ? sentBy === session.sub : !last_handled_name && ours(email) && normalizedAddress(session.mailbox) === normalizedAddress(mailboxId),
	})));
}
