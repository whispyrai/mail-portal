import { Folders } from "../../shared/folders.ts";

/**
 * A composer draft belongs to the person who started it: on a shared mailbox a teammate's unsent draft is theirs
 * alone. `viewer` is a parameter holding the reader's user id (NULL reads every draft); a draft with no person behind
 * it stays everyone's.
 */
export const draftOfAnotherSql = (email: string, viewer: string) => `(${viewer} IS NOT NULL AND ${email}.folder_id = '${Folders.DRAFT}' AND EXISTS (
	SELECT 1 FROM activity_events a WHERE a.entity_type = 'email' AND a.entity_id = ${email}.id
		AND a.action = 'draft_created' AND a.actor_kind = 'user' AND a.actor_id IS NOT ${viewer}))`;
