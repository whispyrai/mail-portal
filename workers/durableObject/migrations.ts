// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0


import { mailboxCoreMigrations } from "./migrations-mailbox-core.ts";
import { automationSemanticMigrations } from "./migrations-automation-semantic.ts";
import { durabilityMigrations } from "./migrations-durability.ts";
import { conversationMigrations } from "./migrations-conversations.ts";
import { messageUnderstandingMigrations } from "./migrations-message-understanding.ts";
import { oneListMigrations } from "./migrations-one-list.ts";
import { operationMigrations } from "./migrations-operations.ts";
import { preparedReplyMigrations } from "./migrations-prepared-replies.ts";
import { conversationStateMigrations } from "./migrations-conversation-state.ts";
import { conversationListMigrations } from "./migrations-conversation-lists.ts";
import { inboxByDateMigrations } from "./migrations-inbox-by-date.ts";
import { vocabularyMigrations } from "./migrations-vocabulary.ts";
import { messagePartMigrations } from "./migrations-message-parts.ts";
import { txn, type Migration } from "./migrations-runner.ts";
import { RECOMPUTE_CONVERSATION_SQL } from "./migrations-sql.ts";

export { applyMigrations, type Migration } from "./migrations-runner.ts";

/** Every mailbox migration in the order it runs. */
export const mailboxMigrations: Migration[] = [
	...mailboxCoreMigrations,
	...automationSemanticMigrations,
	...durabilityMigrations,
	...conversationMigrations,
	...oneListMigrations,
	{
		// emails_conversation_insert ends by updating the conversation whose latest message is the new one; without
		// this index every new message read every conversation, and a campaign adds one conversation per recipient.
		name: "55_index_conversation_latest_email",
		sql: txn(`CREATE INDEX IF NOT EXISTS idx_conversations_latest_email ON conversations(latest_email_id);`),
	},
	...preparedReplyMigrations,
	...conversationStateMigrations,
	...messageUnderstandingMigrations(RECOMPUTE_CONVERSATION_SQL),
	...conversationListMigrations,
	...operationMigrations,
	...vocabularyMigrations,
	...messagePartMigrations,
	...inboxByDateMigrations,
];
