import { apply, settleQueued } from "./commands.ts";
import { LATER_PAGE_SQL, laterItem } from "./lists.ts";
import { MAX_COMMAND_CONVERSATIONS, type ConversationCommand } from "../../shared/conversation-state.ts";
import { eq, and, or, inArray, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders, isInternalFolderId } from "../../shared/folders";
import { storedAttachmentKey } from "../lib/attachments";
import { projectionAttemptIdFromDerivedContentKey } from "../lib/inbound-derived-content-cleanup.ts";
import { type LaterItem } from "../../shared/conversation";
import { type ActivityActor } from "../lib/activity";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import { classifyDraftCreateReplay } from "../lib/draft-create-replay.ts";
import { MailboxDerivedContent } from "./mailbox-derived-content.ts";

export abstract class MailboxConversations extends MailboxDerivedContent {
  // ── Commands (commands.ts): the one way a conversation changes ──
  /**
   * What a person does to conversations (Done, Later, Move to Inbox, Junk, Trash, read or unread), or the Undo of one
   * batch of it. One command over many conversations, one event each, under one batch; Undo is one more command.
   */
  async command(input: { command: ConversationCommand | { kind: "undo"; batch: string }; conversationIds: string[]; batch?: string }, actor: ActivityActor) {
    const sql = this.ctx.storage.sql;
    const result = this.ctx.storage.transactionSync(() => {
      settleQueued(sql);
      return apply(sql, { actor, command: input.command, conversationIds: input.conversationIds.slice(0, MAX_COMMAND_CONVERSATIONS), batch: input.batch });
    });
    if (input.command.kind === "later" || input.command.kind === "undo") await this._scheduleLaterAlarm();
    return {
      batch: result.batch,
      conversations: result.applied.flatMap(({ conversationId, seq, after }) => (after ? [{ conversationId, seq, state: after }] : [])),
    };
  }

  /** The conversation a message belongs to: the one id every link, search result, notification and draft uses. */
  async conversationOf(emailId: string): Promise<string | null> {
    return this.ctx.storage.sql.exec<{ id: string }>("SELECT COALESCE(thread_id, id) AS id FROM emails WHERE id = ?", emailId).toArray()[0]?.id ?? null;
  }

  /** One keyset page of this mailbox's Later, soonest first; `ties` admits rows at `until` after `after`. */
  async listLater(mailboxId: string, page: { until: string; ties: boolean; after: string; limit: number }): Promise<LaterItem[]> {
    this._settle();
    return this.ctx.storage.sql.exec(LATER_PAGE_SQL, page.until, page.ties ? 1 : 0, page.after, Math.min(Math.max(page.limit, 1), 100))
      .toArray().map((row) => laterItem(mailboxId, row));
  }

  /** The alarm wakes for the soonest conversation in Later. */
  protected async _scheduleLaterAlarm() {
    const next = this.ctx.storage.sql.exec<{ at: string | null }>("SELECT MIN(later_until) AS at FROM conversation_state WHERE place = 'later'").one().at;
    if (next) await this._scheduleAlarmAt(Date.parse(next));
  }

  /** Conversations whose Later time has come are back in the Inbox. */
  protected async _bringBackLater(now: number) {
    const sql = this.ctx.storage.sql;
    const at = new Date(now).toISOString();
    const due = sql.exec<{ conversation_id: string }>(
      "SELECT conversation_id FROM conversation_state WHERE place = 'later' AND later_until <= ? LIMIT ?", at, MAX_COMMAND_CONVERSATIONS,
    ).toArray().map((row) => row.conversation_id);
    if (due.length) this.ctx.storage.transactionSync(() => apply(sql, { actor: { kind: "system" }, command: { kind: "due" }, conversationIds: due, at }));
    await this._scheduleLaterAlarm();
  }

  async deleteEmail(id: string) {
    const email = this.db
      .select({
        id: schema.emails.id,
        folder_id: schema.emails.folder_id,
        recipient_memory_origin: schema.emails.recipient_memory_origin,
        draft_version: schema.emails.draft_version,
      })
      .from(schema.emails)
      .where(eq(schema.emails.id, id))
      .get();

    if (!email || isInternalFolderId(email.folder_id)) return null;

    const emailAttachments = this.db
      .select({
        id: schema.attachments.id,
        email_id: schema.attachments.email_id,
        filename: schema.attachments.filename,
        r2_key: schema.attachments.r2_key,
      })
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, id))
      .all();

    const bodyObjects = this.db
      .select()
      .from(schema.emailBodyObjects)
      .where(eq(schema.emailBodyObjects.email_id, id))
      .all();
    const occurredAt = new Date().toISOString();
    const tombstoneLiveInbound =
      email.recipient_memory_origin === RecipientMemoryOrigins.LIVE_INBOUND;
    if (
      tombstoneLiveInbound &&
      (emailAttachments.length > 0 || bodyObjects.length > 0)
    ) {
      await this._scheduleAlarmAt(Date.now() + 100);
    }
    this.ctx.storage.transactionSync(() => {
      this._markDraftCreateOperation(
        id,
        "deleted",
        email.draft_version,
        occurredAt,
      );
      this._refreshTerminalDraftSaveRetention(id, occurredAt);
      if (tombstoneLiveInbound) {
        const archiveAuthority = this.db
          .select({
            id: schema.inboundDeliveryAuthorities.id,
            state: schema.inboundDeliveryAuthorities.state,
          })
          .from(schema.inboundDeliveryAuthorities)
          .where(eq(schema.inboundDeliveryAuthorities.id, id))
          .get();
        const directAuthority = this.db
          .select({
            id: schema.directInboundDeliveryAuthorities.id,
            state: schema.directInboundDeliveryAuthorities.state,
          })
          .from(schema.directInboundDeliveryAuthorities)
          .where(eq(schema.directInboundDeliveryAuthorities.id, id))
          .get();
        if (archiveAuthority && directAuthority) {
          throw new Error("Inbound email has conflicting authority owners");
        }
        if (
          archiveAuthority?.state !== undefined &&
          archiveAuthority.state !== "projected"
        ) {
          throw new Error("Inbound archive authority is not projected");
        }
        if (
          directAuthority?.state !== undefined &&
          directAuthority.state !== "projected"
        ) {
          throw new Error("Direct inbound authority is not projected");
        }
        const keys = [
          ...emailAttachments.map((attachment) =>
            storedAttachmentKey(attachment),
          ),
          ...bodyObjects.map((bodyObject) => bodyObject.r2_key),
        ];
        for (const key of keys) {
          this._enqueueR2DeletionSync({
            r2Key: key,
            emailId: id,
            projectionAttemptId: projectionAttemptIdFromDerivedContentKey(
              id,
              key,
            ),
            createdAt: occurredAt,
          });
        }
        this.db
          .insert(schema.emailDeletionTombstones)
          .values({ id, deleted_at: occurredAt })
          .onConflictDoUpdate({
            target: schema.emailDeletionTombstones.id,
            set: { deleted_at: occurredAt },
          })
          .run();
        if (archiveAuthority?.state === "projected") {
          this.db
            .update(schema.inboundDeliveryAuthorities)
            .set({
              state: "deleted",
              generation: sql`${schema.inboundDeliveryAuthorities.generation} + 1`,
              deleted_at: occurredAt,
            })
            .where(eq(schema.inboundDeliveryAuthorities.id, id))
            .run();
        } else if (directAuthority?.state === "projected") {
          this.db
            .update(schema.directInboundDeliveryAuthorities)
            .set({
              state: "deleted",
              generation: sql`${schema.directInboundDeliveryAuthorities.generation} + 1`,
              deleted_at: occurredAt,
            })
            .where(eq(schema.directInboundDeliveryAuthorities.id, id))
            .run();
        }
        if (archiveAuthority?.state === "projected") {
          this.db
            .delete(schema.inboundTerminalFailures)
            .where(eq(schema.inboundTerminalFailures.id, id))
            .run();
        }
      }
      this.db.delete(schema.emails).where(eq(schema.emails.id, id)).run();
    });
    return emailAttachments;
  }

  /** Permanently remove only a draft the user explicitly chose to discard. */
  async discardDraft(
    id: string,
    expectedVersion: number,
    actor: ActivityActor = { kind: "system" },
  ) {
    const email = this.db
      .select({
        id: schema.emails.id,
        folder_id: schema.emails.folder_id,
        draft_version: schema.emails.draft_version,
      })
      .from(schema.emails)
      .where(eq(schema.emails.id, id))
      .get();

    if (!email) return null;
    if (email.folder_id !== Folders.DRAFT) {
      return { status: "not_draft" as const };
    }
    if (email.draft_version !== expectedVersion) {
      return {
        status: "version_conflict" as const,
        currentVersion: email.draft_version,
      };
    }

    const emailAttachments = this.db
      .select({
        id: schema.attachments.id,
        email_id: schema.attachments.email_id,
        filename: schema.attachments.filename,
        r2_key: schema.attachments.r2_key,
      })
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, id))
      .all();
    const occurredAt = new Date().toISOString();

    this.ctx.storage.transactionSync(() => {
      this._markDraftCreateOperation(
        id,
        "discarded",
        expectedVersion,
        occurredAt,
      );
      this._refreshTerminalDraftSaveRetention(id, occurredAt);
	  for (const attachment of emailAttachments) {
		this._enqueueR2DeletionSync({
		  r2Key: storedAttachmentKey(attachment),
		  emailId: id,
		  projectionAttemptId: null,
		  createdAt: occurredAt,
		});
	  }
      this.db
        .delete(schema.emails)
        .where(
          and(
            eq(schema.emails.id, id),
            eq(schema.emails.draft_version, expectedVersion),
          ),
        )
        .run();
      this._recordActivity(
        actor,
        "draft_discarded",
        "email",
        id,
        { attachmentCount: emailAttachments.length },
        occurredAt,
      );
    });
	if (emailAttachments.length > 0) {
	  try {
		await this._scheduleAlarmAt(Date.now() + 100);
	  } catch (error) {
		console.error("Draft discarded with durable attachment cleanup pending", {
		  draftId: id,
		  objectCount: emailAttachments.length,
		  errorName: error instanceof Error ? error.name : "UnknownError",
		});
	  }
	}

    return { status: "discarded" as const };
  }

  protected _applyDraftUpdate(input: {
    draftId: string;
    expectedVersion: number;
    changes: { recipient: string; subject: string; body: string };
    actor: ActivityActor;
  }) {
    const draft = this.db
      .select({
        id: schema.emails.id,
        folder_id: schema.emails.folder_id,
        draft_version: schema.emails.draft_version,
      })
      .from(schema.emails)
      .where(eq(schema.emails.id, input.draftId))
      .get();
    if (!draft) return null;
    if (draft.folder_id !== Folders.DRAFT) {
      return { status: "not_draft" as const };
    }
    if (draft.draft_version !== input.expectedVersion) {
      return {
        status: "version_conflict" as const,
        currentVersion: draft.draft_version,
      };
    }

    const occurredAt = new Date().toISOString();
    const resultVersion = input.expectedVersion + 1;
    this.db
      .update(schema.emails)
      .set({
        recipient: input.changes.recipient.toLowerCase(),
        subject: input.changes.subject,
        body: input.changes.body,
        date: occurredAt,
        draft_version: resultVersion,
      })
      .where(
        and(
          eq(schema.emails.id, input.draftId),
          eq(schema.emails.draft_version, input.expectedVersion),
        ),
      )
      .run();
    this._markDraftCreateOperation(
      input.draftId,
      "active",
      resultVersion,
      occurredAt,
    );
    this._recordActivity(
      input.actor,
      "draft_updated",
      "email",
      input.draftId,
      {},
      occurredAt,
    );
    return {
      status: "updated" as const,
      draftId: input.draftId,
      draftVersion: resultVersion,
      occurredAt,
    };
  }

  async updateDraft(
    id: string,
    expectedVersion: number,
    changes: { recipient: string; subject: string; body: string },
    actor: ActivityActor = { kind: "system" },
  ) {
    const result = this.ctx.storage.transactionSync(() =>
      this._applyDraftUpdate({
        draftId: id,
        expectedVersion,
        changes,
        actor,
      }),
    );
    if (!result || result.status !== "updated") return result;
    return {
      status: result.status,
      draftId: result.draftId,
      draftVersion: result.draftVersion,
    };
  }

  async getDraftUpdateOutcome(updateKey: string, fingerprint: string) {
    const operation = this.db
      .select()
      .from(schema.draftUpdateOperations)
      .where(eq(schema.draftUpdateOperations.update_key, updateKey))
      .get();
    if (!operation) return { status: "missing" as const };
    if (operation.fingerprint !== fingerprint) {
      return { status: "conflict" as const };
    }
    return {
      status: "replay" as const,
      draftId: operation.draft_id,
      resultVersion: operation.result_version,
    };
  }

  async updateDraftIdempotently(input: {
    updateKey: string;
    fingerprint: string;
    draftId: string;
    expectedVersion: number;
    changes: { recipient: string; subject: string; body: string };
    actor?: ActivityActor;
  }) {
    return this.ctx.storage.transactionSync(() => {
      const prior = this.db
        .select()
        .from(schema.draftUpdateOperations)
        .where(eq(schema.draftUpdateOperations.update_key, input.updateKey))
        .get();
      if (prior) {
        return prior.fingerprint === input.fingerprint
          ? {
              status: "replay" as const,
              draftId: prior.draft_id,
              draftVersion: prior.result_version,
            }
          : { status: "idempotency_conflict" as const };
      }

      const result = this._applyDraftUpdate({
        draftId: input.draftId,
        expectedVersion: input.expectedVersion,
        changes: input.changes,
        actor: input.actor ?? { kind: "system" },
      });
      if (!result) return { status: "not_found" as const };
      if (result.status !== "updated") return result;
      this.db
        .insert(schema.draftUpdateOperations)
        .values({
          update_key: input.updateKey,
          fingerprint: input.fingerprint,
          draft_id: input.draftId,
          previous_version: input.expectedVersion,
          result_version: result.draftVersion,
          committed_at: result.occurredAt,
        })
        .run();
      return {
        status: "updated" as const,
        draftId: input.draftId,
        draftVersion: result.draftVersion,
      };
    });
  }

  protected _getDraftCreateRecord(createKey: string): {
    id: string;
    fingerprint: string;
    draftVersion: number;
    state: "active" | "discarded" | "consumed" | "deleted" | "unavailable";
  } | null {
    const row = this.db
      .select({
        id: schema.draftCreateOperations.draft_id,
        fingerprint: schema.draftCreateOperations.fingerprint,
        draft_version: schema.draftCreateOperations.draft_version,
        state: schema.draftCreateOperations.state,
      })
      .from(schema.draftCreateOperations)
      .where(eq(schema.draftCreateOperations.create_key, createKey))
      .limit(1)
      .get();
    return row
      ? {
          id: row.id,
          fingerprint: row.fingerprint,
          draftVersion: row.draft_version,
          state: row.state,
        }
      : null;
  }

  protected _markDraftCreateOperation(
    draftId: string,
    state: "active" | "discarded" | "consumed" | "deleted" | "unavailable",
    draftVersion: number,
    updatedAt: string,
  ) {
    this.db
      .update(schema.draftCreateOperations)
      .set({
        state,
        draft_version: draftVersion,
        updated_at: updatedAt,
      })
      .where(eq(schema.draftCreateOperations.draft_id, draftId))
      .run();
  }

  protected _refreshTerminalDraftSaveRetention(draftId: string, updatedAt: string) {
    this.db
      .update(schema.draftSaveOperations)
      .set({ updated_at: updatedAt })
      .where(
        and(
          eq(schema.draftSaveOperations.draft_id, draftId),
          inArray(schema.draftSaveOperations.state, ["committed", "aborted"]),
        ),
      )
      .run();
  }

  protected _getDraftCreateReplay(createKey: string, fingerprint: string) {
    const record = this._getDraftCreateRecord(createKey);
    if (
      record &&
      record.fingerprint === fingerprint &&
      record.state !== "active"
    ) {
      return {
        status: "unavailable" as const,
        draftId: record.id,
        currentVersion: record.draftVersion,
        reason: record.state,
      };
    }
    const replay = classifyDraftCreateReplay(record, fingerprint);
    if (replay.status !== "replay") return replay;
    if (!record) return { status: "missing" as const };
    const draft = this.db
      .select()
      .from(schema.emails)
      .where(eq(schema.emails.id, replay.draftId))
      .get();
    if (!draft || draft.folder_id !== Folders.DRAFT) {
      return {
        status: "unavailable" as const,
        draftId: replay.draftId,
        currentVersion: draft?.draft_version ?? record.draftVersion,
        reason: "unavailable" as const,
      };
    }
    if (draft.draft_version !== 1) {
      return {
        status: "superseded" as const,
        draftId: replay.draftId,
        currentVersion: draft.draft_version,
      };
    }
    const emailAttachments = this.db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, replay.draftId))
      .all();
    return {
      status: "replay" as const,
      draftId: replay.draftId,
      draft: {
        ...draft,
        read: !!draft.read,
        attachments: emailAttachments,
      },
    };
  }

  protected _readDraftSnapshot(draftId: string) {
	const draft = this.db
	  .select()
	  .from(schema.emails)
	  .where(eq(schema.emails.id, draftId))
	  .get();
	if (!draft || draft.folder_id !== Folders.DRAFT) return null;
	return {
	  ...draft,
	  read: Boolean(draft.read),
	  attachments: this.db
		.select()
		.from(schema.attachments)
		.where(eq(schema.attachments.email_id, draftId))
		.all(),
	};
  }

  async getDraftCreateReplay(createKey: string, fingerprint: string) {
    return this._getDraftCreateReplay(createKey, fingerprint);
  }
}
