import { applyMigrations, mailboxMigrations } from "./migrations.ts";
import { hasTable } from "./migrations-runner.ts";
import type { Env } from "../types.ts";

/**
 * Deploying runs a mailbox's pending migrations the first time it wakes, and redeploying the previous Worker cannot
 * undo them. So before they run, the mailbox keeps a point-in-time-recovery bookmark, and an administrator can put
 * the mailbox back to it (POST /api/v1/admin/mailboxes/:address/restore, scripts/restore-mailboxes.mjs). Everything
 * the mailbox stored after the bookmark goes with the restore.
 */
const BOOKMARK_KEY = "migrations:bookmark";

/** The point just before a release's migrations ran, and the last migration of that release. */
type Bookmark = { bookmark: string; at: string; through: string };

/**
 * Kept outside the mailbox, so it survives the restore. While it exists the mailbox is held where it is: this
 * release never migrates it again. `restoredAt` is unset while the restore is only asked for.
 */
export type RestoreRecord = { by: string; restoredAt?: string; bookmark?: Bookmark; undo?: string };

/** By the object's id, which a mailbox always knows (its address it may not, woken by an alarm). */
export const restoreRecordKey = (id: string) => `rollbacks/${id}.json`;

type Storage = Pick<DurableObjectStorage, "sql" | "kv" | "transactionSync" | "getCurrentBookmark" | "onNextSessionRestoreBookmark">;
type Context = { id: { toString(): string }; storage: Storage; abort(reason?: string): void };

const LATER_DROPPED = "57_conversation_state";

/**
 * Follow-up reminders were kept in D1 (0008) until this release; each active one comes into its mailbox as Later until
 * its time, before 57 makes Later the conversation's place. The D1 rows stay: a restored mailbox still has them.
 */
async function readFollowUpReminders(ctx: Context, env: Pick<Env, "DB" | "MAILBOX">) {
	const { results } = await env.DB.prepare(`SELECT mailbox_address, conversation_key, MIN(remind_at) AS remind_at, MIN(owner_user_id) AS owner_user_id, MIN(id) AS id
		FROM follow_up_reminders WHERE state = 'active' GROUP BY mailbox_address, conversation_key`).all<{ mailbox_address: string; conversation_key: string; remind_at: number; owner_user_id: string; id: string }>();
	const self = ctx.id.toString();
	return results.filter((row) => env.MAILBOX.idFromName(row.mailbox_address).toString() === self);
}

export async function migrateMailbox(ctx: Context, env: Pick<Env, "BUCKET" | "DB" | "MAILBOX">): Promise<void> {
	const sql = ctx.storage.sql;
	const applied = new Set(hasTable(sql, "d1_migrations") ? sql.exec<{ name: string }>("SELECT name FROM d1_migrations").toArray().map((row) => row.name) : []);
	const pending = mailboxMigrations.filter((migration) => !applied.has(migration.name));
	// A new mailbox has nothing to go back to.
	if (pending.length && applied.size) {
		const saved = ctx.storage.kv.get<Bookmark>(BOOKMARK_KEY);
		const started = saved !== undefined && !applied.has(saved.through);
		const held = await env.BUCKET.get(restoreRecordKey(ctx.id.toString()));
		if (held) {
			const record = await held.json<RestoreRecord>();
			// A release whose migrations stopped part way cannot open the mailbox, so the restore is done here.
			if (started && !record.restoredAt) await restoreMailbox(ctx, env, record.by);
			throw new Error("This mailbox is held before this release's migrations; deploy the Worker it ran before");
		}
		// A release whose migrations stopped part way keeps the bookmark from before its first one.
		if (!started) {
			ctx.storage.kv.put(BOOKMARK_KEY, { bookmark: await ctx.storage.getCurrentBookmark(), at: new Date().toISOString(), through: mailboxMigrations.at(-1)!.name } satisfies Bookmark);
		}
	}
	if (applied.size && !applied.has(LATER_DROPPED)) {
		const reminders = await readFollowUpReminders(ctx, env);
		applyMigrations(sql, mailboxMigrations.slice(0, mailboxMigrations.findIndex((migration) => migration.name === LATER_DROPPED)), ctx.storage);
		ctx.storage.transactionSync(() => {
			for (const reminder of reminders) {
				sql.exec(`INSERT INTO later (conversation_id, until, only_if_no_reply, set_by, set_at, legacy_reminder_id) VALUES (?, ?, 1, ?, ?, ?)
					ON CONFLICT (conversation_id) DO UPDATE SET until = MIN(until, excluded.until)`,
				reminder.conversation_key, new Date(reminder.remind_at).toISOString(), reminder.owner_user_id, new Date().toISOString(), reminder.id);
			}
		});
	}
	applyMigrations(sql, mailboxMigrations, ctx.storage);
}

/**
 * Puts the mailbox back to its bookmark on its next start and ends this one. The record is written before the
 * restore is asked for, so a mailbox that wakes restored under this release does not migrate again. Answers false
 * when the mailbox has no bookmark (it was created by this release).
 */
export async function restoreMailbox(ctx: Context, env: Pick<Env, "BUCKET">, by: string): Promise<boolean> {
	const key = restoreRecordKey(ctx.id.toString());
	const bookmark = ctx.storage.kv.get<Bookmark>(BOOKMARK_KEY);
	if (!bookmark) return false;
	const record: RestoreRecord = { by, bookmark, restoredAt: new Date().toISOString() };
	await env.BUCKET.put(key, JSON.stringify(record));
	record.undo = await ctx.storage.onNextSessionRestoreBookmark(bookmark.bookmark).catch(async (error: unknown) => {
		await env.BUCKET.delete(key);
		throw error;
	});
	await env.BUCKET.put(key, JSON.stringify(record));
	ctx.abort("restored to before its migrations");
	return true;
}

export type RestoreAnswer =
	| { status: "restored"; at: string; undo: string }
	| { status: "new" }
	| { status: "failed"; error: string };

/**
 * The administrator's restore of one mailbox. The ask is recorded before the mailbox is woken: one whose migrations
 * stopped part way cannot run a call, so it restores itself on waking when it finds the ask.
 */
export async function requestRestore(env: Pick<Env, "BUCKET" | "MAILBOX">, address: string, by: string): Promise<RestoreAnswer> {
	const id = env.MAILBOX.idFromName(address);
	const key = restoreRecordKey(id.toString());
	if (!(await env.BUCKET.head(key))) await env.BUCKET.put(key, JSON.stringify({ by } satisfies RestoreRecord));
	const answer = await env.MAILBOX.get(id).restoreBeforeMigrations(by).then(
		(restored) => restored ? null : { status: "new" as const },
		(error: unknown) => ({ status: "failed" as const, error: error instanceof Error ? error.message : String(error) }),
	);
	const record = await (await env.BUCKET.get(key))?.json<RestoreRecord>();
	if (record?.undo) return { status: "restored", at: record.bookmark!.at, undo: record.undo };
	await env.BUCKET.delete(key);
	return answer ?? { status: "failed", error: "The mailbox did not restore" };
}
