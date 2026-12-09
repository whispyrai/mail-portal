import type { MailboxRow } from "../db/users-schema.ts";
import type { Env } from "../types.ts";
import {
	runLiveAuthorizedRead,
	runLiveAuthorizedSnapshotRead,
} from "./live-authorized-read.ts";

export type LiveMailboxAuthorizationIdentity = {
	mailboxId: string;
	userId: string;
	sessionVersion: number | undefined;
};

export type LiveMailboxAccessAuthorizer = (
	env: Env,
	mailboxId: string,
	userId: string,
	sessionVersion: number | undefined,
) => Promise<boolean>;

/** A mailbox the person may open; `mine` is 1 for their own and the shared ones they belong to, 0 for one only an admin sees. */
export type LiveMailbox = MailboxRow & { mine: 0 | 1 };

export type ExactLiveMailboxRoster = {
	mailboxIds: readonly string[];
};

export type ExactLiveMailboxRosterLoader = (
	env: Env,
	userId: string,
	sessionVersion: number | undefined,
) => Promise<ExactLiveMailboxRoster | null>;

// Deactivation stops delivery and sign-in; an active admin keeps access to the person's canonical mail history.
const browserMailboxAvailable = `(m.is_active = 1 OR (
	u.role = 'ADMIN' AND m.type = 'PERSONAL' AND m.id = m.address AND EXISTS (
		SELECT 1 FROM users former WHERE former.id = m.owner_user_id
		AND former.mailbox_address = m.id AND former.is_active = 0
	)
))`;

export async function hasExactLiveMailboxAccess(
	env: Env,
	mailboxId: string,
	userId: string,
	sessionVersion: number | undefined,
): Promise<boolean> {
	if (sessionVersion === undefined) return false;
	return Boolean(
		await env.DB.prepare(
			`SELECT 1 AS authorized
			 FROM users u
			 JOIN mailboxes m ON m.id = ?
			 WHERE u.id = ?
			   AND u.is_active = 1
			   AND u.session_version = ?
			   AND ${browserMailboxAvailable}
			   AND (
			     u.role = 'ADMIN'
			     OR (m.type = 'PERSONAL' AND m.owner_user_id = u.id)
			     OR (m.type = 'SHARED' AND EXISTS (
			       SELECT 1 FROM mailbox_memberships mm
			       WHERE mm.mailbox_id = m.id AND mm.user_id = u.id
			     ))
			   )
			 LIMIT 1`,
		)
			.bind(mailboxId.toLowerCase(), userId, sessionVersion)
			.first(),
	);
}

export async function runLiveMailboxAuthorizedRead<T>(
	env: Env,
	identity: LiveMailboxAuthorizationIdentity,
	read: () => Promise<T>,
	authorize: LiveMailboxAccessAuthorizer = hasExactLiveMailboxAccess,
): Promise<T> {
	return runLiveAuthorizedRead(
		() => authorize(
			env,
			identity.mailboxId,
			identity.userId,
			identity.sessionVersion,
		),
		read,
	);
}

/**
 * Capture the exact active credential generation and its complete canonical
 * Mailbox roster in one query. LEFT JOIN preserves an active zero-Mailbox user
 * while an inactive or stale credential returns no row at all.
 */
export async function loadExactLiveMailboxRoster(
	env: Env,
	userId: string,
	sessionVersion: number | undefined,
): Promise<ExactLiveMailboxRoster | null> {
	if (sessionVersion === undefined) return null;
	// Per Cloudflare D1 read-replication docs, direct binding queries continue to
	// execute on the primary unless Sessions API is used. Authorization stays on
	// the direct binding so both snapshots require the latest committed grants.
	const result = await env.DB.prepare(
		`SELECT u.id AS user_id, m.id AS mailbox_id
		 FROM users u
		 LEFT JOIN mailboxes m
		   ON ${browserMailboxAvailable}
		  AND (
		    u.role = 'ADMIN'
		    OR (m.type = 'PERSONAL' AND m.owner_user_id = u.id)
		    OR (m.type = 'SHARED' AND EXISTS (
		      SELECT 1 FROM mailbox_memberships mm
		      WHERE mm.mailbox_id = m.id AND mm.user_id = u.id
		    ))
		  )
		 WHERE u.id = ?
		   AND u.is_active = 1
		   AND u.session_version = ?
		 ORDER BY m.id ASC`,
	)
		.bind(userId, sessionVersion)
		.all<{ user_id: string; mailbox_id: string | null }>();
	if (result.results.length === 0) return null;
	return {
		mailboxIds: [...new Set(
			result.results.flatMap((row) =>
				row.mailbox_id === null ? [] : [row.mailbox_id],
			),
		)].sort(),
	};
}

function sameExactRoster(
	before: ExactLiveMailboxRoster,
	after: ExactLiveMailboxRoster,
): boolean {
	return before.mailboxIds.length === after.mailboxIds.length &&
		before.mailboxIds.every((mailboxId, index) =>
			mailboxId === after.mailboxIds[index]
		);
}

export async function runExactLiveMailboxRosterRead<T>(
	env: Env,
	identity: Pick<LiveMailboxAuthorizationIdentity, "userId" | "sessionVersion">,
	read: () => Promise<T>,
	load: ExactLiveMailboxRosterLoader = loadExactLiveMailboxRoster,
): Promise<T> {
	return runLiveAuthorizedSnapshotRead(
		() => load(env, identity.userId, identity.sessionVersion),
		sameExactRoster,
		read,
	);
}

export async function listExactLiveMailboxes(
	env: Env,
	userId: string,
	sessionVersion: number | undefined,
): Promise<LiveMailbox[]> {
	if (sessionVersion === undefined) return [];
	const result = await env.DB.prepare(
		`SELECT m.id, m.address, m.type, m.owner_user_id, m.is_active,
		        m.created_at, m.updated_at,
		        CASE WHEN (m.type = 'PERSONAL' AND m.owner_user_id = u.id)
		          OR (m.type = 'SHARED' AND EXISTS (
		            SELECT 1 FROM mailbox_memberships mm
		            WHERE mm.mailbox_id = m.id AND mm.user_id = u.id
		          )) THEN 1 ELSE 0 END AS mine
		 FROM users u
		 JOIN mailboxes m ON ${browserMailboxAvailable}
		 WHERE u.id = ?
		   AND u.is_active = 1
		   AND u.session_version = ?
		   AND (
		     u.role = 'ADMIN'
		     OR (m.type = 'PERSONAL' AND m.owner_user_id = u.id)
		     OR (m.type = 'SHARED' AND EXISTS (
		       SELECT 1 FROM mailbox_memberships mm
		       WHERE mm.mailbox_id = m.id AND mm.user_id = u.id
		     ))
		   )
		 ORDER BY m.address ASC`,
	)
		.bind(userId, sessionVersion)
		.all<LiveMailbox>();
	return result.results;
}

export async function listStableLiveMailboxes(
	env: Env,
	userId: string,
	sessionVersion: number | undefined,
	load: typeof listExactLiveMailboxes = listExactLiveMailboxes,
): Promise<LiveMailbox[]> {
	const listed = await load(env, userId, sessionVersion);
	const currentIds = new Set(
		(await load(env, userId, sessionVersion)).map((mailbox) => mailbox.id),
	);
	return listed.filter((mailbox) => currentIds.has(mailbox.id));
}
