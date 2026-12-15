import type { DatabaseSync } from "node:sqlite";
import {
	applyMigrations,
	type Migration,
} from "../durableObject/migrations.ts";

import type { Place } from "../../shared/conversation-state.ts";
import { apply } from "../durableObject/commands.ts";
type SqlBinding = ArrayBuffer | string | number | null;

/**
 * A Node SQLite database behind the Durable Object's SqlStorage: one statement with bindings or a result comes back
 * as a cursor (iterable, toArray, one); a script of several statements runs as a script.
 */
export function sqlStorage(database: DatabaseSync): SqlStorage {
	return {
		exec<T extends Record<string, SqlBinding>>(query: string, ...bindings: SqlBinding[]) {
			const script = query.trim().replace(/;$/, "").includes(";");
			const rows = (bindings.length > 0 || !script ? database.prepare(query).all(...bindings) : (database.exec(query), [])) as T[];
			return {
				[Symbol.iterator]: () => rows[Symbol.iterator](),
				toArray: () => rows,
				one: () => {
					if (rows.length !== 1) throw new Error(`Expected exactly one row, got ${rows.length}`);
					return rows[0]!;
				},
			};
		},
	} as unknown as SqlStorage;
}

export function transactions(database: DatabaseSync) {
	return {
		transactionSync<T>(operation: () => T): T {
			database.exec("BEGIN IMMEDIATE");
			try {
				const result = operation();
				database.exec("COMMIT");
				return result;
			} catch (error) {
				database.exec("ROLLBACK");
				throw error;
			}
		},
	};
}

/** Apply the production migration runner to a Node SQLite test database. */
export function applySqliteMigrations(
	database: DatabaseSync,
	migrations: Migration[],
): void {
	applyMigrations(sqlStorage(database), migrations, transactions(database));
}

/**
 * Bring every message without an arrival event into its conversation the way the mailbox does, oldest first, filing a
 * new conversation into `places` where named (else the Inbox), so a test seeds rows and gets real conversation state.
 */
export function fileConversations(database: DatabaseSync, places: Record<string, Place> = {}) {
	const sql = sqlStorage(database);
	const arrivals = database.prepare(`SELECT e.id, COALESCE(e.thread_id, e.id) AS conversation, e.folder_id FROM emails e
		WHERE e.folder_id NOT IN ('draft', '_cancelled_outbound')
			AND NOT EXISTS (SELECT 1 FROM conversation_events ev WHERE ev.kind = 'arrive' AND ev.email_id = e.id)
		ORDER BY e.date, e.id`).all() as Array<{ id: string; conversation: string; folder_id: string }>;
	for (const { id, conversation, folder_id } of arrivals) {
		apply(sql, {
			actor: { kind: "system" },
			command: { kind: "arrive", emailId: id, arrival: folder_id === "inbox" ? "received" : "sent", place: places[conversation] ?? "inbox" },
			conversationIds: [conversation],
		});
	}
}
