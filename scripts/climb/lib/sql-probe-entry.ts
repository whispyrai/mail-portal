// Gate G12's harness: the production MailboxDO with every SQL statement it runs recorded.
import { apply } from "../../../workers/durableObject/commands.ts";
import { MailboxDO } from "../../../workers/durableObject/index.ts";
import type { Env } from "../../../workers/types.ts";

type Statement = { sql: string; bindings: unknown[] };

export class ProbeMailboxDO extends MailboxDO {
	statements: Statement[] = [];

	constructor(state: DurableObjectState, env: Env) {
		super(state, env);
		const sql = this.ctx.storage.sql;
		const exec = sql.exec.bind(sql);
		(sql as { exec: typeof exec }).exec = ((query: string, ...bindings: unknown[]) => {
			this.statements.push({ sql: query, bindings });
			return exec(query, ...(bindings as []));
		}) as typeof exec;
	}

	/**
	 * Bulk rows straight into storage: `count` messages in threads of 1-6, received and sent (a send answers whoever
	 * wrote before it). Each conversation then arrives through apply() the way mail does, three in ten filed in Done.
	 */
	seed(count: number) {
		const sql = this.ctx.storage.sql;
		this.ctx.storage.transactionSync(() => {
			sql.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?1)
				INSERT INTO emails (id, folder_id, subject, sender, sender_name, recipient, date, read, body, thread_id, message_id, in_reply_to)
				SELECT 'm' || i,
					CASE WHEN i % 10 < 9 THEN 'inbox' ELSE 'sent' END,
					CASE WHEN i % 6 = 0 THEN 'Quarterly plan ' || (i / 6) ELSE 'Re: Quarterly plan ' || (i / 6) END,
					CASE WHEN i % 10 < 9 THEN 'sender' || (i % 900) || '@partner.example' ELSE 'probe@example.com' END,
					CASE WHEN i % 10 < 9 THEN 'Sender ' || (i % 900) ELSE 'Probe' END,
					CASE WHEN i % 10 < 9 THEN 'probe@example.com' ELSE 'sender' || ((i - 1) % 900) || '@partner.example' END,
					strftime('%Y-%m-%dT%H:%M:%fZ', '2026-06-01', '+' || (i * 4) || ' minutes'),
					CASE WHEN i % 7 = 0 THEN 0 ELSE 1 END,
					'<p>Message ' || i || ' about the launch plan, budget and the next shoot.</p>',
					't' || (i / 6), '<m' || i || '@probe.example>', CASE WHEN i % 6 = 0 THEN NULL ELSE '<m' || (i - 1) || '@probe.example>' END
				FROM n`, count);
			sql.exec(`INSERT INTO attachments (id, email_id, filename, mimetype, size)
				SELECT 'a' || id, id, 'brief-' || id || '.pdf', 'application/pdf', 1024 FROM emails WHERE CAST(substr(id, 2) AS INTEGER) % 10 = 0`);
			const latest = sql.exec<{ conversation: string; id: string; folder_id: string }>(`SELECT thread_id AS conversation, id, folder_id FROM emails e
				WHERE id = (SELECT l.id FROM emails l WHERE l.thread_id = e.thread_id ORDER BY l.date DESC, l.id DESC LIMIT 1)`).toArray();
			for (const { conversation, id, folder_id } of latest) {
				apply(sql, {
					actor: { kind: "system" },
					command: { kind: "arrive", emailId: id, arrival: folder_id === "sent" ? "sent" : "received", place: Number(conversation.slice(1)) % 10 < 3 ? "done" : "inbox" },
					conversationIds: [conversation],
				});
			}
		});
		return [...sql.exec("SELECT COUNT(*) AS total FROM emails")][0];
	}

	/** Run one public method and hand back every statement it executed, with each statement's plan. */
	async probe(method: string, args: unknown[]) {
		this.statements = [];
		await (this as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[method](...args);
		const ran = this.statements;
		this.statements = [];
		return ran.map((statement) => ({
			...statement,
			plan: /^\s*(SELECT|WITH)\b/i.test(statement.sql)
				? [...this.ctx.storage.sql.exec(`EXPLAIN QUERY PLAN ${statement.sql}`, ...(statement.bindings as []))].map((row) => String(row.detail))
				: [],
		}));
	}

	async call(method: string, args: unknown[]) {
		await (this as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>)[method](...args);
		return null;
	}
}

export default {
	async fetch(request: Request, env: { MAILBOX: DurableObjectNamespace<ProbeMailboxDO> }) {
		const { action, method, args, count } = (await request.json()) as { action: "seed" | "probe" | "call"; method: string; args: unknown[]; count: number };
		const stub = env.MAILBOX.get(env.MAILBOX.idFromName("probe@example.com"));
		if (action === "seed") return Response.json(await stub.seed(count));
		if (action === "probe") return Response.json(await stub.probe(method, args));
		return Response.json(await stub.call(method, args));
	},
};
