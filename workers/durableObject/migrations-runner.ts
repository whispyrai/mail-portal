// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0


export interface Migration {
	name: string;
	sql: string;
	after?(sql: SqlStorage): void;
	classify?: (sql: SqlStorage) => "apply" | "satisfied" | "superseded" | "invalid";
}

export function tableColumns(sql: SqlStorage, table: string): Set<string> {
	return new Set(
		[...sql.exec(`PRAGMA table_info(${table})`)].map((row) => String(row.name)),
	);
}

export function hasTable(sql: SqlStorage, table: string): boolean {
	return [
		...sql.exec(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
			table,
		),
	].length > 0;
}

export function tablesPresent(sql: SqlStorage, tables: readonly string[]): boolean {
	return tables.every((table) => hasTable(sql, table));
}

/**
 * Minimal migration runner that replaces workers-qb's DOQB.migrations().apply().
 *
 * Uses the `d1_migrations` tracking table for backward compatibility with
 * existing deployments that were managed by workers-qb. New deployments
 * create the same table so the schema is consistent either way.
 */
export function applyMigrations(
	sql: SqlStorage,
	migrations: Migration[],
	storage?: DurableObjectStorage,
): void {
	sql.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		name TEXT NOT NULL UNIQUE,
		applied_at TEXT NOT NULL DEFAULT (datetime('now'))
	)`);

	for (const migration of migrations) {
		// Strip any existing BEGIN/COMMIT wrapper from the migration SQL.
		// Cloudflare's DO runtime forbids SQL-level transactions -- must use
		// the JS storage.transactionSync() API instead.
		let migrationSql = migration.sql.trim();
		migrationSql = migrationSql.replace(/^\s*BEGIN\s+TRANSACTION\s*;?\s*/i, "");
		migrationSql = migrationSql.replace(/\s*COMMIT\s*;?\s*$/i, "");

		const escapedName = migration.name.replace(/'/g, "''");
		const run = () => {
			const applied = [
				...sql.exec(
					`SELECT 1 FROM d1_migrations WHERE name = ?`,
					migration.name,
				),
			];
			if (applied.length > 0) return;
			const classification = migration.classify?.(sql) ?? "apply";
			if (classification === "invalid") {
				throw new Error(`Migration ${migration.name} found an unrecognized partial schema`);
			}
			if (classification === "apply") {
				sql.exec(migrationSql);
				migration.after?.(sql);
			}
			sql.exec(
				`INSERT INTO d1_migrations (name) VALUES ('${escapedName}')`,
			);
		};

		if (storage) {
			// Preferred: atomic transaction via the DO JS API
			storage.transactionSync(run);
		} else {
			// Fallback: run without explicit transaction (each exec is auto-committed)
			run();
		}
	}
}

interface DurableObjectStorage {
	transactionSync: <T>(closure: () => T) => T;
}

/**
 * Wrap SQL in a transaction so multi-statement migrations are atomic.
 *
 * Without this, a migration like `1_initial_setup` (CREATE + INSERT +
 * CREATE + CREATE) could fail mid-way and leave the database in an
 * inconsistent state that the runner considers "applied" but is
 * actually broken.  SQLite transactions guarantee all-or-nothing.
 *
 * Single-statement migrations don't strictly need it but wrapping
 * uniformly costs nothing and avoids accidental omissions.
 */
export function txn(sql: string): string {
	const trimmed = sql.trim();
	// Don't double-wrap if someone already added BEGIN/COMMIT
	if (/^\s*BEGIN\b/i.test(trimmed)) return trimmed;
	return `BEGIN TRANSACTION;\n${trimmed}\nCOMMIT;`;
}
