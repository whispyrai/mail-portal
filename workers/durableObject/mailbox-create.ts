import { apply } from "./commands.ts";
import { identityHash, messageIdentitySql } from "../../shared/message-identity.ts";
import { classifyMessage } from "../lib/classify-message.ts";
import { mailWritingText } from "../lib/ai/writing.ts";
import { eq, and, or, sql } from "drizzle-orm";
import * as schema from "../db/schema";
import { Folders, placeOfList } from "../../shared/folders";
import { storedAttachmentKey } from "../lib/attachments";
import { type DirectInboundAuthority, type InboundArchiveAuthority, type InboundProjectionResult, type StoredEmailBodyObject } from "../lib/inbound-projection-contract.ts";
import { classifyInboundProjectionDerivedContent, projectionAttemptIdFromDerivedContentKey, type InboundDerivedContentCleanupCandidate } from "../lib/inbound-derived-content-cleanup.ts";
import { enqueuePushNotification } from "../lib/push/outbox.ts";
import { type ActivityActor } from "../lib/activity";
import { recipientMemoryFolderEligible, recordRecipientInteractions, storedEmailInteraction } from "../lib/recipient-memory.ts";
import { RecipientMemoryOrigins } from "../../shared/recipient-suggestions.ts";
import { createMailPeopleProjector } from "../lib/people/index.ts";
import { normalizeMailAddress } from "../lib/mail-address.ts";
import { type EmailData, type AttachmentData, IMPORT_PROMOTION_RECONCILE_BATCH_SIZE, insertSqliteRowsBounded, assertInboundProjectionDeadlineIsActive } from "./mailbox-support.ts";
import { MailboxArrivals } from "./mailbox-arrivals.ts";

export abstract class MailboxCreate extends MailboxArrivals {
  async createEmail(
    folder: string,
    email: EmailData,
    attachments: AttachmentData[],
    actor?: ActivityActor,
    mailboxAddress?: string,
    inboundProjection?: {
      bodyObjects: StoredEmailBodyObject[];
      allowTerminalRecovery: boolean;
      projectionExpiresAt?: number;
      projectionAttemptId?: string;
      derivedContentProof?: InboundDerivedContentCleanupCandidate[];
    } & (
      | { kind: "archive"; archiveAuthority: InboundArchiveAuthority }
      | { kind: "direct"; directAuthority: DirectInboundAuthority }
    ),
    importProjection?: {
      claimToken: string;
      proofFingerprint: string;
      identitySource: "message-id" | "raw-sha256";
      rawSha256: string | null;
      legacyId: string;
    },
  ): Promise<InboundProjectionResult> {
    if (
      email.recipient_memory_origin === RecipientMemoryOrigins.ADMIN_IMPORT &&
      !importProjection
    ) {
      throw new Error("Admin import requires a sealed promotion intent");
    }
    const signal = {
      sender: email.sender ?? "", senderName: email.sender_name ?? undefined,
      subject: email.subject ?? "", rawHeaders: email.raw_headers,
    };
    // The message's folder is its kind. An import names where its conversation goes (a new one only): the Inbox, Sent
    // or Done; mail we wrote that it files in Done is ours all the same.
    const filed = importProjection ? placeOfList(folder) ?? undefined : undefined;
    const ownAddress = mailboxAddress && normalizeMailAddress(mailboxAddress);
    const ours = folder === Folders.SENT || (filed !== undefined && Boolean(ownAddress) && normalizeMailAddress(signal.sender) === ownAddress);
    const folderId = ours ? Folders.SENT : [Folders.DRAFT, Folders.OUTBOX].includes(folder as never) ? folder : Folders.INBOX;
    const isSent = folderId === Folders.SENT;
    let pushTargetCount: number | null = null;
    let automationCaptureError: unknown = null;
    if (email.automation_trigger !== undefined) {
      if (
        email.automation_trigger !== "live_inbound" ||
        folderId !== Folders.INBOX ||
        email.recipient_memory_origin !== RecipientMemoryOrigins.LIVE_INBOUND
      )
        throw new Error("Automation trigger is not eligible for this Message");
    }
    if (
      email.automation_trigger !== undefined ||
      (!inboundProjection && attachments.length > 0)
    ) {
      // Register cleanup liveness before a transaction that can persist work. The
      // input gate keeps the alarm from running until this event completes; a
      // successful adoption leaves only a harmless alarm with no due cleanup.
      await this._scheduleAlarmAt(Date.now() + 100);
    }
    const inboundCleanupCreatedAt = new Date().toISOString();
    const importValidationNow = Date.now();

    assertInboundProjectionDeadlineIsActive(
      inboundProjection?.projectionExpiresAt,
    );
    // Sent emails are always read — the sender obviously knows what they wrote.
    // This prevents sent replies from inflating thread_unread_count.
    const result = this.ctx.storage.transactionSync<InboundProjectionResult>(
      () => {
        const inboundArchiveAuthorityMatches = (
          existing: typeof schema.inboundDeliveryAuthorities.$inferSelect,
          authority: InboundArchiveAuthority,
        ): boolean =>
          this._archiveInboundAuthorityMatches(
            existing,
            authority,
            "projected",
          );
        const sealInboundAuthority = () => {
          if (!inboundProjection) return;
          if (inboundProjection.kind === "archive") {
            const authority = inboundProjection.archiveAuthority;
            const direct = this.db
              .select({ id: schema.directInboundDeliveryAuthorities.id })
              .from(schema.directInboundDeliveryAuthorities)
              .where(eq(schema.directInboundDeliveryAuthorities.id, email.id))
              .get();
            if (direct) throw new Error("Direct inbound authority conflicts");
            const existing = this.db
              .select()
              .from(schema.inboundDeliveryAuthorities)
              .where(eq(schema.inboundDeliveryAuthorities.id, email.id))
              .get();
            if (existing) {
              if (!inboundArchiveAuthorityMatches(existing, authority)) {
                throw new Error("Inbound archive authority conflicts");
              }
              return;
            }
            this.db
              .insert(schema.inboundDeliveryAuthorities)
              .values({
                id: authority.ingressId,
                schema_version: authority.schemaVersion,
                raw_key: authority.rawKey,
                mailbox_id: authority.mailboxId,
                raw_size: authority.rawSize,
                raw_sha256: authority.rawSha256,
                archived_at: authority.archivedAt,
                archive_etag: authority.etag,
                archive_version: authority.version,
                generation: 1,
                state: "projected",
                deleted_at: null,
              })
              .run();
            return;
          }
          const authority = inboundProjection.directAuthority;
          const archived = this.db
            .select({ id: schema.inboundDeliveryAuthorities.id })
            .from(schema.inboundDeliveryAuthorities)
            .where(eq(schema.inboundDeliveryAuthorities.id, email.id))
            .get();
          if (archived) throw new Error("Archived inbound authority conflicts");
          const existing = this.db
            .select()
            .from(schema.directInboundDeliveryAuthorities)
            .where(eq(schema.directInboundDeliveryAuthorities.id, email.id))
            .get();
          if (existing) {
            if (
              !this._directInboundAuthorityMatches(
                existing,
                authority,
                "projected",
              )
            ) {
              throw new Error("Direct inbound authority conflicts");
            }
            return;
          }
          this.db
            .insert(schema.directInboundDeliveryAuthorities)
            .values({
              id: authority.ingressId,
              schema_version: authority.schemaVersion,
              mailbox_id: authority.mailboxId,
              raw_size: authority.rawSize,
              raw_sha256: authority.rawSha256,
              received_at: authority.receivedAt,
              generation: 1,
              state: "projected",
              deleted_at: null,
            })
            .run();
        };
        const finishInboundProjection = (
          status: InboundProjectionResult["status"],
          intendedOwnedSizes?: ReadonlyMap<string, number>,
        ): InboundProjectionResult => {
          const proof = inboundProjection?.derivedContentProof;
          if (!proof) return { status };
          const ownedSizes = new Map(intendedOwnedSizes);
          const currentAuthoritativeKeys = new Set<string>();
          const addOwnedObject = (r2Key: string, byteLength: number) => {
            const existingSize = ownedSizes.get(r2Key);
            if (existingSize !== undefined && existingSize !== byteLength) {
              throw new Error(
                "Inbound projection has contradictory owned sizes",
              );
            }
            ownedSizes.set(r2Key, byteLength);
          };
          for (const attachment of this.db
            .select()
            .from(schema.attachments)
            .where(eq(schema.attachments.email_id, email.id))
            .all()) {
            const r2Key = storedAttachmentKey(attachment);
            currentAuthoritativeKeys.add(r2Key);
            addOwnedObject(r2Key, attachment.size);
          }
          for (const bodyObject of this.db
            .select({
              r2Key: schema.emailBodyObjects.r2_key,
              byteLength: schema.emailBodyObjects.byte_length,
            })
            .from(schema.emailBodyObjects)
            .where(eq(schema.emailBodyObjects.email_id, email.id))
            .all()) {
            currentAuthoritativeKeys.add(bodyObject.r2Key);
            addOwnedObject(bodyObject.r2Key, bodyObject.byteLength);
          }
          const projectionAttemptId = inboundProjection?.projectionAttemptId;
          if (!projectionAttemptId) {
            throw new Error("Inbound projection cleanup proof is incomplete");
          }
          const cleanup = classifyInboundProjectionDerivedContent(
            proof,
            ownedSizes,
            { emailId: email.id, projectionAttemptId },
          );
          if (
            intendedOwnedSizes &&
            cleanup.ownedKeys.length !== intendedOwnedSizes.size
          ) {
            throw new Error("Inbound projection ownership proof is incomplete");
          }
          this._enqueueUnownedR2DeletionSync(
            cleanup.cleanupKeys.map((r2Key) => ({
              r2Key,
              emailId: email.id,
              projectionAttemptId,
            })),
            inboundCleanupCreatedAt,
          );
          if (
            !this._adoptR2OwnershipSync(
              cleanup.ownedKeys.map((r2Key) => ({
                r2Key,
                projectionAttemptId,
              })),
            )
          ) {
            this._enqueueUnownedR2DeletionSync(
              cleanup.ownedKeys
                .filter((r2Key) => !currentAuthoritativeKeys.has(r2Key))
                .map((r2Key) => ({
                  r2Key,
                  emailId: email.id,
                  projectionAttemptId,
                })),
              inboundCleanupCreatedAt,
            );
            return { status: "cleanup_conflict" };
          }
          return { status, cleanupKeys: cleanup.cleanupKeys };
        };
        if (importProjection) {
		  const candidateIds = importProjection.legacyId === email.id
			? [email.id]
			: [email.id, importProjection.legacyId];
		  const sourceEvidence = new Map<string, string>();
		  for (const candidateId of candidateIds) {
			const evidence = [
			  ...this.ctx.storage.sql.exec<{ raw_sha256: string }>(
				`SELECT raw_sha256 FROM import_source_identities
				 WHERE email_id = ? LIMIT 1`,
				candidateId,
			  ),
			][0];
			if (evidence) sourceEvidence.set(candidateId, evidence.raw_sha256);
		  }
		  if (
			(importProjection.identitySource === "message-id" && sourceEvidence.size > 0) ||
			(importProjection.identitySource === "raw-sha256" &&
			  sourceEvidence.get(email.id) !== importProjection.rawSha256)
		  ) {
			throw new Error("Import source identity conflict");
		  }
          const intent = [
            ...this.ctx.storage.sql.exec<{
              object_count: number;
              proof_fingerprint: string | null;
              state: string;
            }>(
              `SELECT object_count, proof_fingerprint, state
               FROM import_promotion_intents
               WHERE email_id = ? AND claim_token = ? LIMIT 1`,
              email.id,
              importProjection.claimToken,
            ),
          ][0];
          const claim = [
            ...this.ctx.storage.sql.exec<{
              legacy_id: string | null;
              identity_source: string | null;
              raw_sha256: string | null;
            }>(
              `SELECT legacy_id, identity_source, raw_sha256
               FROM import_generation_claims
               WHERE message_id = ? AND claim_token = ? AND expires_at > ? LIMIT 1`,
              email.id,
              importProjection.claimToken,
              importValidationNow,
            ),
          ][0];
          if (
            !claim ||
			claim.legacy_id !== importProjection.legacyId ||
			claim.identity_source !== importProjection.identitySource ||
			claim.raw_sha256 !== importProjection.rawSha256 ||
            !intent ||
            intent.state !== "recorded" ||
            intent.proof_fingerprint !== importProjection.proofFingerprint ||
            intent.object_count !== attachments.length
          ) {
            throw new Error(
              "Import promotion commitment is not live and sealed",
            );
          }
          const original = this._storedCopyOfMessage(email);
          if (original) return { status: "duplicate", folder: original.folder };
          for (
            let offset = 0;
            offset < intent.object_count;
            offset += IMPORT_PROMOTION_RECONCILE_BATCH_SIZE
          ) {
            const intendedPage = [
              ...this.ctx.storage.sql.exec<{
                ordinal: number;
                r2_key: string;
                byte_length: number;
              }>(
                `SELECT ordinal, r2_key, byte_length
                 FROM import_promotion_intent_objects
                 WHERE email_id = ? AND claim_token = ? AND ordinal >= ?
                 ORDER BY ordinal LIMIT ?`,
                email.id,
                importProjection.claimToken,
                offset,
                IMPORT_PROMOTION_RECONCILE_BATCH_SIZE,
              ),
            ];
            const expectedPageLength = Math.min(
              IMPORT_PROMOTION_RECONCILE_BATCH_SIZE,
              intent.object_count - offset,
            );
            if (
              intendedPage.length !== expectedPageLength ||
              intendedPage.some((object, index) => {
                const supplied = attachments[offset + index];
                return (
                  object.ordinal !== offset + index ||
                  !supplied ||
                  storedAttachmentKey(supplied) !== object.r2_key ||
                  supplied.size !== object.byte_length
                );
              })
            ) {
              throw new Error(
                "Import promotion proof does not match Message attachments",
              );
            }
            if (
              !this._adoptR2OwnershipSync(
                intendedPage.map((object) => ({
                  r2Key: object.r2_key,
                  projectionAttemptId: null,
                })),
              )
            ) {
              return { status: "cleanup_conflict" };
            }
          }
          const existingImportedEmail = this.db
            .select({ id: schema.emails.id, folder: schema.emails.folder_id })
            .from(schema.emails)
            .where(eq(schema.emails.id, email.id))
            .get();
          if (existingImportedEmail) {
            return {
              status: "duplicate",
              folder: existingImportedEmail.folder,
            };
          }
        }
        if (inboundProjection) {
          const deleted = this.db
            .select({ deletedAt: schema.emailDeletionTombstones.deleted_at })
            .from(schema.emailDeletionTombstones)
            .where(eq(schema.emailDeletionTombstones.id, email.id))
            .get();
          if (deleted) {
            if (inboundProjection.kind === "direct") {
              const directAuthority = this.db
                .select()
                .from(schema.directInboundDeliveryAuthorities)
                .where(
                  eq(schema.directInboundDeliveryAuthorities.id, email.id),
                )
                .get();
              const archiveAuthority = this.db
                .select()
                .from(schema.inboundDeliveryAuthorities)
                .where(eq(schema.inboundDeliveryAuthorities.id, email.id))
                .get();
              if (
                (directAuthority && archiveAuthority) ||
                !(
                  (directAuthority &&
                    this._directInboundAuthorityMatches(
                      directAuthority,
                      inboundProjection.directAuthority,
                      "deleted",
                    ) &&
                    directAuthority.deleted_at === deleted.deletedAt) ||
                  (archiveAuthority &&
                    this._archiveAuthorityMatchesDirectIdentity(
                      archiveAuthority,
                      inboundProjection.directAuthority,
                      "deleted",
                    ) &&
                    archiveAuthority.deleted_at === deleted.deletedAt)
                )
              ) {
                return finishInboundProjection("identity_conflict");
              }
            } else {
              const directAuthority = this.db
                .select()
                .from(schema.directInboundDeliveryAuthorities)
                .where(
                  eq(schema.directInboundDeliveryAuthorities.id, email.id),
                )
                .get();
              const archiveAuthority = this.db
                .select()
                .from(schema.inboundDeliveryAuthorities)
                .where(eq(schema.inboundDeliveryAuthorities.id, email.id))
                .get();
              const authorityMatches = Boolean(
                !(directAuthority && archiveAuthority) &&
                  ((archiveAuthority &&
                    this._archiveInboundAuthorityMatches(
                      archiveAuthority,
                      inboundProjection.archiveAuthority,
                      "deleted",
                    ) &&
                    archiveAuthority.deleted_at === deleted.deletedAt) ||
                    (directAuthority &&
                      this._directAuthorityMatchesArchiveIdentity(
                        directAuthority,
                        inboundProjection.archiveAuthority,
                        "deleted",
                      ) &&
                      directAuthority.deleted_at === deleted.deletedAt)),
              );
              if (!authorityMatches) {
                return finishInboundProjection("identity_conflict");
              }
            }
            return finishInboundProjection("deleted");
          }

          const existing = this.db
            .select({
              id: schema.emails.id,
              origin: schema.emails.recipient_memory_origin,
            })
            .from(schema.emails)
            .where(eq(schema.emails.id, email.id))
            .get();
          if (existing) {
            let authorityMatches = false;
            if (inboundProjection.kind === "archive") {
              const archiveAuthority = this.db
                .select()
                .from(schema.inboundDeliveryAuthorities)
                .where(eq(schema.inboundDeliveryAuthorities.id, email.id))
                .get();
              const directAuthority = this.db
                .select()
                .from(schema.directInboundDeliveryAuthorities)
                .where(
                  eq(schema.directInboundDeliveryAuthorities.id, email.id),
                )
                .get();
              authorityMatches = Boolean(
                !(archiveAuthority && directAuthority) &&
                  ((archiveAuthority &&
                    inboundArchiveAuthorityMatches(
                      archiveAuthority,
                      inboundProjection.archiveAuthority,
                    )) ||
                    (directAuthority &&
                      this._directAuthorityMatchesArchiveIdentity(
                        directAuthority,
                        inboundProjection.archiveAuthority,
                        "projected",
                      ))),
              );
            } else {
              const directAuthority = this.db
                .select()
                .from(schema.directInboundDeliveryAuthorities)
                .where(
                  eq(schema.directInboundDeliveryAuthorities.id, email.id),
                )
                .get();
              const archiveAuthority = this.db
                .select()
                .from(schema.inboundDeliveryAuthorities)
                .where(eq(schema.inboundDeliveryAuthorities.id, email.id))
                .get();
              authorityMatches = Boolean(
                !(archiveAuthority && directAuthority) &&
                  ((directAuthority &&
                    this._directInboundAuthorityMatches(
                      directAuthority,
                      inboundProjection.directAuthority,
                      "projected",
                    )) ||
                    (archiveAuthority &&
                      this._archiveAuthorityMatchesDirectIdentity(
                        archiveAuthority,
                        inboundProjection.directAuthority,
                        "projected",
                      ))),
              );
            }
            if (
              existing.origin !== RecipientMemoryOrigins.LIVE_INBOUND ||
              !authorityMatches
            ) {
              return finishInboundProjection("identity_conflict");
            }
            const duplicateResult = finishInboundProjection("duplicate");
            if (duplicateResult.status === "cleanup_conflict") {
              return duplicateResult;
            }
            if (inboundProjection.kind === "archive") {
              this.db
                .delete(schema.inboundTerminalFailures)
                .where(eq(schema.inboundTerminalFailures.id, email.id))
                .run();
            }
            return duplicateResult;
          }

          const terminal = this.db
            .select({ id: schema.inboundTerminalFailures.id })
            .from(schema.inboundTerminalFailures)
            .where(eq(schema.inboundTerminalFailures.id, email.id))
            .get();
          if (
            inboundProjection.kind === "archive" &&
            terminal &&
            !inboundProjection.allowTerminalRecovery
          )
            return finishInboundProjection("terminal");

          // A redelivery of mail this mailbox already holds is acknowledged,
          // not stored: its delivery is sealed and pointed at the stored copy.
          const original = this._storedCopyOfMessage(email);
          if (original) {
            const duplicateResult = finishInboundProjection("duplicate");
            if (duplicateResult.status === "cleanup_conflict") {
              return duplicateResult;
            }
            sealInboundAuthority();
            this.ctx.storage.sql.exec(
              `INSERT OR IGNORE INTO inbound_duplicate_deliveries (ingress_id, email_id, received_at)
							 VALUES (?, ?, ?)`,
              email.id,
              original.id,
              email.date,
            );
            return duplicateResult;
          }
        }
        let storedProjectionResult: InboundProjectionResult | undefined;
        if (inboundProjection) {
          const intendedOwnedSizes = new Map<string, number>();
          for (const attachment of attachments) {
            intendedOwnedSizes.set(
              storedAttachmentKey(attachment),
              attachment.size,
            );
          }
          for (const bodyObject of inboundProjection.bodyObjects) {
            intendedOwnedSizes.set(bodyObject.r2_key, bodyObject.byte_length);
          }
          storedProjectionResult = finishInboundProjection(
            "stored",
            intendedOwnedSizes,
          );
          if (storedProjectionResult.status === "cleanup_conflict") {
            return storedProjectionResult;
          }
        }
        if (!inboundProjection && !importProjection && attachments.length > 0) {
          const ownershipObjects = attachments.map((attachment) => {
            const r2Key = storedAttachmentKey(attachment);
            return {
              r2Key,
              projectionAttemptId: projectionAttemptIdFromDerivedContentKey(
                email.id,
                r2Key,
              ),
            };
          });
          if (!this._adoptR2OwnershipSync(ownershipObjects)) {
            this._enqueueUnownedR2DeletionSync(
              ownershipObjects.map((object) => ({
                ...object,
                emailId: email.id,
              })),
              inboundCleanupCreatedAt,
            );
            return { status: "cleanup_conflict" };
          }
        }
        const classification = classifyMessage({ ...signal, body: mailWritingText(email.body ?? "") }, folderId !== Folders.INBOX);
        const suspicious = folderId === Folders.INBOX && (classification.authenticity === "lookalike" ||
          this.ctx.storage.sql.exec("SELECT 1 FROM sender_decisions WHERE address = ? AND decision = 'blocked'",
            signal.sender.trim()).toArray().length > 0);
        const machineMail = classification.kind !== "person";
        sealInboundAuthority();
        this.db
          .insert(schema.emails)
          .values({
            id: email.id,
            folder_id: folderId,
            category: machineMail ? "updates" : "people",
            classification: JSON.stringify(classification),
            subject: email.subject,
            sender: email.sender,
            sender_name: email.sender_name ?? null,
            recipient: email.recipient,
            cc: email.cc ?? null,
            bcc: email.bcc ?? null,
            date: email.date,
            read: isSent ? 1 : email.read ? 1 : 0,
            body: email.body,
            in_reply_to: email.in_reply_to ?? null,
            email_references: email.email_references ?? null,
            thread_id: email.thread_id ?? null,
            message_id: email.message_id ?? null,
            raw_headers: email.raw_headers ?? null,
            recipient_memory_origin: email.recipient_memory_origin ?? null,
          })
          .run();
        if (importProjection?.identitySource === "message-id" && importProjection.rawSha256 !== null) {
          throw new Error("Message-ID imports cannot persist raw identity authority");
        }
        if (inboundProjection) {
          this.db
            .insert(schema.inboundDerivedContentState)
            .values({ email_id: email.id })
            .run();
        }

        if (attachments.length > 0) {
          insertSqliteRowsBounded(attachments, 10, (chunk) => {
            this.db.insert(schema.attachments).values(chunk).run();
          });
        }
        if (inboundProjection?.bodyObjects.length) {
          insertSqliteRowsBounded(inboundProjection.bodyObjects, 8, (chunk) => {
            this.db.insert(schema.emailBodyObjects).values(chunk).run();
          });
        }
        if (!suspicious && email.automation_trigger !== undefined) {
          const captured = this._automationRules().captureLiveInbound(
            email.id,
            email.date,
          );
          if (captured.captureFailed) automationCaptureError = captured.error;
        }
        if (
          mailboxAddress && !suspicious &&
          email.recipient_memory_origin ===
            RecipientMemoryOrigins.LIVE_INBOUND &&
          recipientMemoryFolderEligible(folderId)
        ) {
          const interaction = storedEmailInteraction(email, mailboxAddress);
          recordRecipientInteractions(this.ctx.storage.sql, {
            sourceEmailId: email.id,
            direction: interaction.direction,
            occurredAt: email.date,
            mailboxAddress,
            addresses: interaction.addresses,
          });
        }
        if (mailboxAddress && !suspicious && email.recipient_memory_origin) {
          createMailPeopleProjector({
            store: this.ctx.storage,
            mailboxAddress,
          }).projectMessage(email.id);
        }
        if (folderId === Folders.INBOX || folderId === Folders.SENT) {
          apply(this.ctx.storage.sql, {
            actor: { kind: "system" },
            command: { kind: "arrive", emailId: email.id, arrival: isSent ? "sent" : suspicious ? "junk" : "received", ...(filed ? { place: filed } : {}) },
            conversationIds: [email.thread_id || email.id], mailboxAddress,
          });
        }
        if (!suspicious && email.push_notification !== undefined) {
          const { identity } = this.ctx.storage.sql.exec<{ identity: string }>(`SELECT ${messageIdentitySql("e")} AS identity FROM emails e WHERE e.id = ?`, email.id).one();
          if (
            folderId !== Folders.INBOX ||
            email.recipient_memory_origin !==
              RecipientMemoryOrigins.LIVE_INBOUND ||
            !mailboxAddress
          )
            throw new Error(
              "Push notification is not eligible for this Message",
            );
          pushTargetCount = enqueuePushNotification(this.ctx.storage.sql, {
            emailId: email.id,
            mailboxId: mailboxAddress,
            payload: {
              ...email.push_notification,
              data: { ...email.push_notification.data, message: identityHash(identity) },
            },
            now: email.date,
          }).targetCount;
        }
        if (inboundProjection?.kind === "archive") {
          this.db
            .delete(schema.inboundTerminalFailures)
            .where(eq(schema.inboundTerminalFailures.id, email.id))
            .run();
        }
        return storedProjectionResult ?? { status: "stored" };
      },
    );
    if (result.status !== "stored") return result;
    if (automationCaptureError) {
      console.error(
        "[automation-rules] capture failed after Message acceptance",
        {
          emailId: email.id,
          error:
            automationCaptureError instanceof Error
              ? automationCaptureError.message
              : String(automationCaptureError),
        },
      );
    }
    if (pushTargetCount !== null) {
      await this._scheduleAlarmAt(Date.now() + 100).catch((error) =>
        console.error("[push-outbox] failed to schedule durable delivery", {
          emailId: email.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return result;
  }
}
