import { Folders } from "../../shared/folders.ts";

/**
 * A composer draft belongs to the person who started it: on a shared mailbox a teammate's unsent draft is theirs
 * alone. `viewer` is a parameter holding the reader's user id (NULL reads every draft); a draft with no person behind
 * it stays everyone's.
 */
export const draftOfAnotherSql = (email: string, viewer: string) => `(${viewer} IS NOT NULL AND ${email}.folder_id = '${Folders.DRAFT}' AND EXISTS (
	SELECT 1 FROM conversation_events d WHERE d.email_id = ${email}.id
		AND d.kind = 'draft' AND d.actor_kind = 'user' AND d.actor_id IS NOT ${viewer}))`;
