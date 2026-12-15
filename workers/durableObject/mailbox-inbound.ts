import { eq, and, asc, inArray, isNull, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { storedAttachmentKey } from "../lib/attachments";
import { type InboundDerivedContentManifest, type DirectInboundAuthority, type InboundArchiveAuthority } from "../lib/inbound-projection-contract.ts";
import { isInboundRawKeyForIngress } from "../lib/inbound-raw-key.ts";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import { R2_CLAIM_KEY_CHUNK_SIZE, sqlParameterChunks } from "./mailbox-support.ts";
import { MailboxReads } from "./mailbox-reads.ts";

export abstract class MailboxInbound extends MailboxReads {
  protected _directInboundAuthorityInputIsValid(
    input: DirectInboundAuthority,
  ): boolean {
    return (
      input.schemaVersion === 1 &&
      /^[A-Za-z0-9_-]{1,300}$/.test(input.ingressId) &&
      input.mailboxId.length > 2 &&
      input.mailboxId.length <= 320 &&
      Number.isSafeInteger(input.rawSize) &&
      input.rawSize > 0 &&
      input.rawSize <= 25 * 1024 * 1024 &&
      /^[a-f0-9]{64}$/.test(input.rawSha256) &&
      Number.isFinite(Date.parse(input.receivedAt)) &&
      new Date(input.receivedAt).toISOString() === input.receivedAt
    );
  }

  protected _directInboundAuthorityMatches(
    existing: typeof schema.directInboundDeliveryAuthorities.$inferSelect,
    input: DirectInboundAuthority,
    state: "deleted" | "projected",
  ): boolean {
    return (
      existing.state === state &&
      existing.schema_version === input.schemaVersion &&
      existing.id === input.ingressId &&
      existing.mailbox_id === input.mailboxId &&
      existing.raw_size === input.rawSize &&
      existing.raw_sha256 === input.rawSha256 &&
      existing.received_at === input.receivedAt &&
      (state === "projected"
        ? existing.generation === 1 && existing.deleted_at === null
        : existing.generation >= 2 && existing.deleted_at !== null)
    );
  }

  protected _archiveInboundAuthorityMatches(
    existing: typeof schema.inboundDeliveryAuthorities.$inferSelect,
    input: InboundArchiveAuthority,
    state: "deleted" | "projected",
  ): boolean {
    return (
      existing.state === state &&
      existing.schema_version === input.schemaVersion &&
      existing.id === input.ingressId &&
      existing.raw_key === input.rawKey &&
      existing.mailbox_id === input.mailboxId &&
      existing.raw_size === input.rawSize &&
      existing.raw_sha256 === input.rawSha256 &&
      existing.archived_at === input.archivedAt &&
      existing.archive_etag === input.etag &&
      existing.archive_version === input.version &&
      (state === "projected"
        ? existing.generation === 1 && existing.deleted_at === null
        : existing.generation >= 2 && existing.deleted_at !== null)
    );
  }

  protected _directAuthorityMatchesArchiveIdentity(
    existing: typeof schema.directInboundDeliveryAuthorities.$inferSelect,
    input: InboundArchiveAuthority,
    state: "deleted" | "projected",
  ): boolean {
    return (
      existing.state === state &&
      existing.schema_version === input.schemaVersion &&
      existing.id === input.ingressId &&
      existing.mailbox_id === input.mailboxId &&
      existing.raw_size === input.rawSize &&
      existing.raw_sha256 === input.rawSha256 &&
      existing.received_at === input.archivedAt &&
      (state === "projected"
        ? existing.generation === 1 && existing.deleted_at === null
        : existing.generation >= 2 && existing.deleted_at !== null)
    );
  }

  protected _archiveAuthorityMatchesDirectIdentity(
    existing: typeof schema.inboundDeliveryAuthorities.$inferSelect,
    input: DirectInboundAuthority,
    state: "deleted" | "projected",
  ): boolean {
    return (
      existing.state === state &&
      existing.schema_version === input.schemaVersion &&
      existing.id === input.ingressId &&
      existing.mailbox_id === input.mailboxId &&
      existing.raw_size === input.rawSize &&
      existing.raw_sha256 === input.rawSha256 &&
      existing.archived_at === input.receivedAt &&
      (state === "projected"
        ? existing.generation === 1 && existing.deleted_at === null
        : existing.generation >= 2 && existing.deleted_at !== null)
    );
  }

  async getInboundDeletionAuthority(
    input: InboundArchiveAuthority,
  ): Promise<{ generation: number; deletedAt: string } | null> {
    if (
      input.schemaVersion !== 1 ||
      !input.ingressId ||
      !isInboundRawKeyForIngress(input.rawKey, input.ingressId) ||
      !input.mailboxId ||
      !Number.isSafeInteger(input.rawSize) ||
      input.rawSize <= 0 ||
      input.rawSize > 25 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(input.rawSha256) ||
      !Number.isFinite(Date.parse(input.archivedAt)) ||
      new Date(input.archivedAt).toISOString() !== input.archivedAt ||
      !input.etag ||
      !input.version
    ) {
      return null;
    }
    const authority = this.db
      .select()
      .from(schema.inboundDeliveryAuthorities)
      .where(eq(schema.inboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const directAuthority = this.db
      .select()
      .from(schema.directInboundDeliveryAuthorities)
      .where(eq(schema.directInboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const tombstone = this.db
      .select({ deletedAt: schema.emailDeletionTombstones.deleted_at })
      .from(schema.emailDeletionTombstones)
      .where(eq(schema.emailDeletionTombstones.id, input.ingressId))
      .get();
    const liveEmail = this.db
      .select({ id: schema.emails.id })
      .from(schema.emails)
      .where(eq(schema.emails.id, input.ingressId))
      .get();
    if (authority && directAuthority) return null;
    const exactArchive = Boolean(
      authority &&
        authority.state === "deleted" &&
        authority.schema_version === input.schemaVersion &&
        authority.raw_key === input.rawKey &&
        authority.mailbox_id === input.mailboxId &&
        authority.raw_size === input.rawSize &&
        authority.raw_sha256 === input.rawSha256 &&
        authority.archived_at === input.archivedAt &&
        authority.archive_etag === input.etag &&
        authority.archive_version === input.version &&
        Number.isSafeInteger(authority.generation) &&
        authority.generation >= 2 &&
        authority.deleted_at,
    );
    const exactDirect = Boolean(
      directAuthority &&
        this._directAuthorityMatchesArchiveIdentity(
          directAuthority,
          input,
          "deleted",
        ),
    );
    const terminalAuthority = exactArchive ? authority : exactDirect ? directAuthority : null;
    if (
      !terminalAuthority ||
      !terminalAuthority.deleted_at ||
      tombstone?.deletedAt !== terminalAuthority.deleted_at ||
      Boolean(liveEmail)
    ) {
      return null;
    }
    return {
      generation: terminalAuthority.generation,
      deletedAt: terminalAuthority.deleted_at,
    };
  }

  async getInboundProjectionAuthority(
    input: InboundArchiveAuthority,
  ): Promise<{ generation: number } | null> {
    if (
      input.schemaVersion !== 1 ||
      !input.ingressId ||
      !isInboundRawKeyForIngress(input.rawKey, input.ingressId) ||
      !input.mailboxId ||
      !Number.isSafeInteger(input.rawSize) ||
      input.rawSize <= 0 ||
      input.rawSize > 25 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(input.rawSha256) ||
      !Number.isFinite(Date.parse(input.archivedAt)) ||
      new Date(input.archivedAt).toISOString() !== input.archivedAt ||
      !input.etag ||
      !input.version
    ) {
      return null;
    }
    const authority = this.db
      .select()
      .from(schema.inboundDeliveryAuthorities)
      .where(eq(schema.inboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const directAuthority = this.db
      .select()
      .from(schema.directInboundDeliveryAuthorities)
      .where(eq(schema.directInboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const liveEmail = this.db
      .select({
        origin: schema.emails.recipient_memory_origin,
      })
      .from(schema.emails)
      .where(eq(schema.emails.id, input.ingressId))
      .get();
    const tombstone = this.db
      .select({ id: schema.emailDeletionTombstones.id })
      .from(schema.emailDeletionTombstones)
      .where(eq(schema.emailDeletionTombstones.id, input.ingressId))
      .get();
    if (authority && directAuthority) return null;
    const exactArchive = Boolean(
      authority &&
        authority.state === "projected" &&
        authority.schema_version === input.schemaVersion &&
        authority.raw_key === input.rawKey &&
        authority.mailbox_id === input.mailboxId &&
        authority.raw_size === input.rawSize &&
        authority.raw_sha256 === input.rawSha256 &&
        authority.archived_at === input.archivedAt &&
        authority.archive_etag === input.etag &&
        authority.archive_version === input.version &&
        authority.generation === 1 &&
        authority.deleted_at === null,
    );
    const exactDirect = Boolean(
      directAuthority &&
        this._directAuthorityMatchesArchiveIdentity(
          directAuthority,
          input,
          "projected",
        ),
    );
    const terminalAuthority = exactArchive ? authority : exactDirect ? directAuthority : null;
    if (
      !terminalAuthority ||
      (liveEmail?.origin !== RecipientMemoryOrigins.LIVE_INBOUND &&
        !this._isDuplicateDelivery(input.ingressId)) ||
      tombstone
    ) {
      return null;
    }
    return { generation: terminalAuthority.generation };
  }

  protected _isDuplicateDelivery(ingressId: string): boolean {
    return (
      [
        ...this.ctx.storage.sql.exec(
          "SELECT 1 FROM inbound_duplicate_deliveries WHERE ingress_id = ?",
          ingressId,
        ),
      ].length > 0
    );
  }

  async getDirectInboundDeletionAuthority(
    input: DirectInboundAuthority,
  ): Promise<{ generation: number; deletedAt: string } | null> {
    if (!this._directInboundAuthorityInputIsValid(input)) return null;
    const authority = this.db
      .select()
      .from(schema.directInboundDeliveryAuthorities)
      .where(eq(schema.directInboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const archiveAuthority = this.db
      .select()
      .from(schema.inboundDeliveryAuthorities)
      .where(eq(schema.inboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const tombstone = this.db
      .select({ deletedAt: schema.emailDeletionTombstones.deleted_at })
      .from(schema.emailDeletionTombstones)
      .where(eq(schema.emailDeletionTombstones.id, input.ingressId))
      .get();
    const liveEmail = this.db
      .select({ id: schema.emails.id })
      .from(schema.emails)
      .where(eq(schema.emails.id, input.ingressId))
      .get();
    if (authority && archiveAuthority) return null;
    const exactDirect = Boolean(
      authority &&
        this._directInboundAuthorityMatches(authority, input, "deleted"),
    );
    const exactArchive = Boolean(
      archiveAuthority &&
        this._archiveAuthorityMatchesDirectIdentity(
          archiveAuthority,
          input,
          "deleted",
        ),
    );
    const terminalAuthority = exactDirect ? authority : exactArchive ? archiveAuthority : null;
    if (
      !terminalAuthority ||
      !terminalAuthority.deleted_at ||
      tombstone?.deletedAt !== terminalAuthority.deleted_at ||
      liveEmail
    ) {
      return null;
    }
    return {
      generation: terminalAuthority.generation,
      deletedAt: terminalAuthority.deleted_at,
    };
  }

  async getDirectInboundProjectionAuthority(
    input: DirectInboundAuthority,
  ): Promise<{ generation: number } | null> {
    if (!this._directInboundAuthorityInputIsValid(input)) return null;
    const authority = this.db
      .select()
      .from(schema.directInboundDeliveryAuthorities)
      .where(eq(schema.directInboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const archiveAuthority = this.db
      .select()
      .from(schema.inboundDeliveryAuthorities)
      .where(eq(schema.inboundDeliveryAuthorities.id, input.ingressId))
      .get();
    const liveEmail = this.db
      .select({ origin: schema.emails.recipient_memory_origin })
      .from(schema.emails)
      .where(eq(schema.emails.id, input.ingressId))
      .get();
    const tombstone = this.db
      .select({ id: schema.emailDeletionTombstones.id })
      .from(schema.emailDeletionTombstones)
      .where(eq(schema.emailDeletionTombstones.id, input.ingressId))
      .get();
    if (authority && archiveAuthority) return null;
    const exactDirect = Boolean(
      authority &&
        this._directInboundAuthorityMatches(authority, input, "projected"),
    );
    const exactArchive = Boolean(
      archiveAuthority &&
        this._archiveAuthorityMatchesDirectIdentity(
          archiveAuthority,
          input,
          "projected",
        ),
    );
    const terminalAuthority = exactDirect ? authority : exactArchive ? archiveAuthority : null;
    if (
      !terminalAuthority ||
      (liveEmail?.origin !== RecipientMemoryOrigins.LIVE_INBOUND &&
        !this._isDuplicateDelivery(input.ingressId)) ||
      tombstone
    ) {
      return null;
    }
    return { generation: terminalAuthority.generation };
  }

  async recordInboundTerminalFailure(input: {
    id: string;
    archiveAuthority: InboundArchiveAuthority;
    queueRef: string;
    attempts: number;
    errorCode: "QUEUE_RETRY_EXHAUSTED";
  }): Promise<"deleted" | "ledgered" | "stored"> {
    if (
      input.errorCode !== "QUEUE_RETRY_EXHAUSTED" ||
      input.archiveAuthority.ingressId !== input.id ||
      input.archiveAuthority.schemaVersion !== 1 ||
      !isInboundRawKeyForIngress(
        input.archiveAuthority.rawKey,
        input.archiveAuthority.ingressId,
      ) ||
      !/^[a-f0-9]{64}$/.test(input.archiveAuthority.rawSha256) ||
      !/^[a-f0-9]{16}$/.test(input.queueRef) ||
      !Number.isSafeInteger(input.attempts) ||
      input.attempts < 0
    ) {
      throw new Error("Inbound terminal failure is invalid");
    }
    return this.ctx.storage.transactionSync(() => {
      const authority = this.db
        .select()
        .from(schema.inboundDeliveryAuthorities)
        .where(eq(schema.inboundDeliveryAuthorities.id, input.id))
        .get();
      const directAuthority = this.db
        .select()
        .from(schema.directInboundDeliveryAuthorities)
        .where(eq(schema.directInboundDeliveryAuthorities.id, input.id))
        .get();
      const email = this.db
        .select({ origin: schema.emails.recipient_memory_origin })
        .from(schema.emails)
        .where(eq(schema.emails.id, input.id))
        .get();
      const tombstone = this.db
        .select({ deletedAt: schema.emailDeletionTombstones.deleted_at })
        .from(schema.emailDeletionTombstones)
        .where(eq(schema.emailDeletionTombstones.id, input.id))
        .get();
      const exactDeletedOwner =
        authority && !directAuthority
          ? this._archiveInboundAuthorityMatches(
              authority,
              input.archiveAuthority,
              "deleted",
            )
            ? authority
            : null
          : directAuthority && !authority
            ? this._directAuthorityMatchesArchiveIdentity(
                directAuthority,
                input.archiveAuthority,
                "deleted",
              )
              ? directAuthority
              : null
            : null;
      if (
        exactDeletedOwner?.deleted_at &&
        tombstone?.deletedAt === exactDeletedOwner.deleted_at &&
        !email
      ) {
        this.db
          .delete(schema.inboundTerminalFailures)
          .where(eq(schema.inboundTerminalFailures.id, input.id))
          .run();
        return "deleted";
      }
      const exactProjectedOwner =
        authority && !directAuthority
          ? this._archiveInboundAuthorityMatches(
              authority,
              input.archiveAuthority,
              "projected",
            )
          : directAuthority && !authority
            ? this._directAuthorityMatchesArchiveIdentity(
                directAuthority,
                input.archiveAuthority,
                "projected",
              )
            : false;
      if (
        exactProjectedOwner &&
        email?.origin === RecipientMemoryOrigins.LIVE_INBOUND &&
        !tombstone
      ) {
        this.db
          .delete(schema.inboundTerminalFailures)
          .where(eq(schema.inboundTerminalFailures.id, input.id))
          .run();
        return "stored";
      }
      this.db
        .insert(schema.inboundTerminalFailures)
        .values({
          id: input.id,
          queue_ref: input.queueRef,
          attempts: input.attempts,
          error_code: input.errorCode,
          recorded_at: new Date().toISOString(),
        })
        .onConflictDoNothing()
        .run();
      return "ledgered";
    });
  }

  async getInboundTerminalFailure(id: string): Promise<{
    queueRef: string;
    attempts: number;
    errorCode: "QUEUE_RETRY_EXHAUSTED";
    recordedAt: string;
  } | null> {
    const failure = this.db
      .select()
      .from(schema.inboundTerminalFailures)
      .where(eq(schema.inboundTerminalFailures.id, id))
      .get();
    if (!failure) return null;
    if (failure.error_code !== "QUEUE_RETRY_EXHAUSTED") {
      throw new Error("Inbound terminal failure error code is invalid");
    }
    return {
      queueRef: failure.queue_ref,
      attempts: failure.attempts,
      errorCode: failure.error_code,
      recordedAt: failure.recorded_at,
    };
  }

  async getInboundDerivedContentManifest(
    id: string,
  ): Promise<InboundDerivedContentManifest> {
    if (!id || id.length > 300) return { status: "missing" };
    if (
      this.db
        .select({ id: schema.emailDeletionTombstones.id })
        .from(schema.emailDeletionTombstones)
        .where(eq(schema.emailDeletionTombstones.id, id))
        .get()
    )
      return { status: "deleted" };
    const email = this.db
      .select({
        id: schema.emails.id,
        recipientMemoryOrigin: schema.emails.recipient_memory_origin,
      })
      .from(schema.emails)
      .where(eq(schema.emails.id, id))
      .get();
    if (!email) return { status: "missing" };
    if (email.recipientMemoryOrigin !== RecipientMemoryOrigins.LIVE_INBOUND) {
      return { status: "not_live_inbound" };
    }
    this.db
      .insert(schema.inboundDerivedContentState)
      .values({ email_id: id })
      .onConflictDoNothing()
      .run();
    const state = this.db
      .select({
        generation: schema.inboundDerivedContentState.generation,
        lastRepairMarkerId:
          schema.inboundDerivedContentState.last_repair_marker_id,
      })
      .from(schema.inboundDerivedContentState)
      .where(eq(schema.inboundDerivedContentState.email_id, id))
      .get();
    if (!state) throw new Error("Inbound derived-content state is unavailable");
    const attachments = this.db
      .select()
      .from(schema.attachments)
      .where(eq(schema.attachments.email_id, id))
      .orderBy(asc(schema.attachments.id))
      .all()
      .map((attachment) => ({
        id: attachment.id,
        r2Key: storedAttachmentKey(attachment),
        byteLength: attachment.size,
      }));
    const bodyObjects = this.db
      .select({
        id: schema.emailBodyObjects.id,
        r2Key: schema.emailBodyObjects.r2_key,
        byteLength: schema.emailBodyObjects.byte_length,
      })
      .from(schema.emailBodyObjects)
      .where(eq(schema.emailBodyObjects.email_id, id))
      .orderBy(asc(schema.emailBodyObjects.part_index))
      .all();
    return {
      status: "live_inbound",
      generation: state.generation,
      lastRepairMarkerId: state.lastRepairMarkerId,
      attachments,
      bodyObjects,
    };
  }

  protected _adoptR2OwnershipSync(
    ownedObjects: ReadonlyArray<{
      r2Key: string;
      projectionAttemptId: string | null;
    }>,
  ): boolean {
    if (ownedObjects.length === 0) return true;
    const ownedKeys = [...new Set(ownedObjects.map(({ r2Key }) => r2Key))];
    const projectionAttemptIds = [
      ...new Set(
        ownedObjects.flatMap(({ projectionAttemptId }) =>
          projectionAttemptId ? [projectionAttemptId] : [],
        ),
      ),
    ];
    for (const attemptChunk of sqlParameterChunks(
      projectionAttemptIds,
      R2_CLAIM_KEY_CHUNK_SIZE,
    )) {
      const retiredAttempt = this.db
        .select({
          attemptId: schema.inboundDerivedContentRetiredAttempts.attempt_id,
        })
        .from(schema.inboundDerivedContentRetiredAttempts)
        .where(
          inArray(
            schema.inboundDerivedContentRetiredAttempts.attempt_id,
            attemptChunk,
          ),
        )
        .limit(1)
        .get();
      if (retiredAttempt) return false;
    }

    for (const keyChunk of sqlParameterChunks(
      ownedKeys,
      R2_CLAIM_KEY_CHUNK_SIZE,
    )) {
      const exactFence = this.db
        .select({ r2Key: schema.r2RetiredKeyFences.r2_key })
        .from(schema.r2RetiredKeyFences)
        .where(inArray(schema.r2RetiredKeyFences.r2_key, keyChunk))
        .limit(1)
        .get();
      if (exactFence) return false;
      const activeDeletion = this.db
        .select({ state: schema.r2DeletionOutbox.state })
        .from(schema.r2DeletionOutbox)
        .where(
          and(
            inArray(schema.r2DeletionOutbox.r2_key, keyChunk),
            eq(schema.r2DeletionOutbox.state, "deleting"),
          ),
        )
        .limit(1)
        .get();
      if (activeDeletion) return false;
    }

    for (const keyChunk of sqlParameterChunks(
      ownedKeys,
      R2_CLAIM_KEY_CHUNK_SIZE,
    )) {
      this.db
        .delete(schema.r2DeletionOutbox)
        .where(
          and(
            inArray(schema.r2DeletionOutbox.r2_key, keyChunk),
            eq(schema.r2DeletionOutbox.state, "pending"),
          ),
        )
        .run();
    }
    return true;
  }

  protected _authoritativelyOwnedR2KeysSync(r2Keys: readonly string[]): Set<string> {
    const ownedKeys = new Set<string>();
    for (const keyChunk of sqlParameterChunks(
      [...new Set(r2Keys)],
      R2_CLAIM_KEY_CHUNK_SIZE,
    )) {
      for (const attachment of this.db
        .select({ r2Key: schema.attachments.r2_key })
        .from(schema.attachments)
        .where(inArray(schema.attachments.r2_key, keyChunk))
        .all()) {
        if (attachment.r2Key) ownedKeys.add(attachment.r2Key);
      }
      for (const bodyObject of this.db
        .select({ r2Key: schema.emailBodyObjects.r2_key })
        .from(schema.emailBodyObjects)
        .where(inArray(schema.emailBodyObjects.r2_key, keyChunk))
        .all()) {
        ownedKeys.add(bodyObject.r2Key);
      }

      const legacyEmailIds = [
        ...new Set(
          keyChunk.flatMap((r2Key) => {
            if (!r2Key.startsWith("attachments/")) return [];
            const emailId = r2Key.split("/", 3)[1];
            return emailId && emailId.length <= 300 ? [emailId] : [];
          }),
        ),
      ];
      if (legacyEmailIds.length === 0) continue;
      const legacyStoredKey = sql<string>`'attachments/' || ${schema.attachments.email_id} || '/' || ${schema.attachments.id} || '/' || ${schema.attachments.filename}`;
      for (const attachment of this.db
        .select({ r2Key: legacyStoredKey })
        .from(schema.attachments)
        .where(
          and(
            isNull(schema.attachments.r2_key),
            inArray(schema.attachments.email_id, legacyEmailIds),
            inArray(legacyStoredKey, keyChunk),
          ),
        )
        .all()) {
        ownedKeys.add(attachment.r2Key);
      }
    }
    return ownedKeys;
  }

  protected _enqueueUnownedR2DeletionSync(
    objects: ReadonlyArray<{
      r2Key: string;
      emailId: string;
      projectionAttemptId: string | null;
    }>,
    createdAt: string,
  ): void {
    const uniqueObjects = [
      ...new Map(objects.map((object) => [object.r2Key, object])).values(),
    ];
    const authoritativeKeys = this._authoritativelyOwnedR2KeysSync(
      uniqueObjects.map(({ r2Key }) => r2Key),
    );
    for (const object of uniqueObjects) {
      if (authoritativeKeys.has(object.r2Key)) continue;
      this._enqueueR2DeletionSync({ ...object, createdAt });
    }
  }

  protected _enqueueR2DeletionSync(input: {
    r2Key: string;
    emailId: string;
    projectionAttemptId: string | null;
    createdAt: string;
	nextAttemptAt?: string;
  }): void {
    this.db
      .insert(schema.r2DeletionOutbox)
      .values({
        r2_key: input.r2Key,
        email_id: input.emailId,
        projection_attempt_id: input.projectionAttemptId,
        state: "pending",
        claim_generation: 0,
        lease_token: null,
        lease_expires_at: null,
        attempts: 0,
		next_attempt_at: input.nextAttemptAt ?? input.createdAt,
        last_error: null,
        created_at: input.createdAt,
      })
      .onConflictDoNothing()
      .run();
  }
}
