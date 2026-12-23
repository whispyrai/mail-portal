import type { Context } from "hono";
import { z } from "zod";
import { MAX_COMMAND_CONVERSATIONS } from "../../shared/conversation-state.ts";
import { Folders } from "../../shared/folders.ts";
import { normalizedAddress } from "../../shared/recipient-addresses.ts";
import { actorFromSession } from "../lib/activity.ts";
import type { MailboxContext } from "../lib/mailbox.ts";
import { withHandlerNames } from "../lib/handler-names.ts";

type AppContext = Context<MailboxContext>;

const CommandBody = z.object({
	command: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("place"), place: z.enum(["inbox", "done", "junk", "trash"]) }),
		// Read or unread names the messages when it is about some of them (what Undo of a read sends back); else all of them,
		// or for Mark All Read those that had arrived by `through`.
		z.object({ kind: z.literal("read"), read: z.boolean(), emailIds: z.array(z.string().min(1).max(300)).max(MAX_COMMAND_CONVERSATIONS).optional(), through: z.number().int().nonnegative().optional() }),
		z.object({ kind: z.literal("undo"), batch: z.string().uuid() }),
	]),
	conversationIds: z.array(z.string().trim().min(1).max(300)).max(MAX_COMMAND_CONVERSATIONS),
	batch: z.string().uuid().optional(),
});

/** Every change a person makes to conversations: one command over the conversations it names, or the Undo of a batch. */
export async function handleCommand(c: AppContext) {
	const parsed = CommandBody.safeParse(await c.req.json().catch(() => null));
	if (!parsed.success) return c.json({ error: "A command and the conversations it applies to are required" }, 400);
	return c.json(await c.var.mailboxStub.command(parsed.data, actorFromSession(c.get("session"))));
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
