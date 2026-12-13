import type { Operation } from "../../shared/operation.ts";
import type { OutboundDeliveryActor } from "../lib/outbound-delivery-contract.ts";
import type { BulkJob } from "./mailbox-support.ts";
import { MailboxAlarmLanes } from "./mailbox-alarm-lanes.ts";
import { liveOperations, readOperation, recordOperation } from "./operations.ts";

/** The mailbox's long operations as the app reads and acts on them: one row each, cancelled or retried by its id. */
export abstract class MailboxOperations extends MailboxAlarmLanes {
  async listOperations(): Promise<Operation[]> {
    return liveOperations(this.ctx.storage.sql, this._mailboxId);
  }

  async getOperation(id: string): Promise<Operation | null> {
    return readOperation(this.ctx.storage.sql, this._mailboxId, id);
  }

  /** The worker running an AI draft or a Brief says where it is; the row reaches every open tab through the feed. */
  async recordWork(input: Omit<Parameters<typeof recordOperation>[1], "kind" | "subject"> & { kind: "draft" | "brief"; conversationId: string }) {
    const { conversationId, ...rest } = input;
    const sql = this.ctx.storage.sql;
    // A draft or Brief already settled is not reopened by a late writer: the person's Cancel or a newer run stands.
    const current = readOperation(sql, this._mailboxId, input.id);
    if (current && (current.state === "cancelled" || (current.state !== input.state && !["queued", "running"].includes(current.state)))) return current;
    recordOperation(sql, { ...rest, subject: { kind: "conversation", id: conversationId } });
    return readOperation(sql, this._mailboxId, input.id)!;
  }

  /**
   * Stop a campaign: no further copy is queued, the copies still waiting are cancelled (each leaves no draft), a copy
   * still being prepared stops before it reaches the provider, and the operation ends cancelled. Only copies already
   * with the provider land, and are counted: "Sent to 40 of 75, stopped".
   * Null when there is nothing left to stop.
   */
  async cancelCampaign(jobId: string, actor: OutboundDeliveryActor): Promise<Operation | null> {
    const job = this.ctx.storage.kv.get<BulkJob>(`bulk:job:${jobId}`);
    if (!job || job.status === "done" || job.status === "failed" || job.status === "cancelled") {
      const waiting = this._waitingCampaignCopies(jobId);
      if (!waiting.length) return null;
    } else {
      // The operation ends first: the copies cancelled next are counted on a campaign that no longer moves on its own.
      this._commitBulkTerminalSync(jobId, { ...job, status: "cancelled", updatedAt: Date.now() });
    }
    await this._stopCampaignCopies(jobId, actor);
    return readOperation(this.ctx.storage.sql, this._mailboxId, jobId);
  }

  /** Send a campaign's failed copies again, each as the retry of its own delivery. */
  async retryCampaign(jobId: string, actor: OutboundDeliveryActor) {
    const failed = this.ctx.storage.sql.exec<{ id: string }>(
      `SELECT id FROM outbound_deliveries WHERE kind = 'bulk' AND status = 'failed' AND idempotency_key GLOB ?`,
      `bulk:${jobId}:*`,
    ).toArray();
    let retried = 0;
    for (const { id } of failed) {
      try {
        await this.retryOutboundDelivery(id, actor, false);
        retried++;
      } catch (error) {
        // A copy that cannot go again as it was stays failed and counted; the rest still go.
        console.warn("[operations] campaign copy not retried", { jobId, deliveryId: id, error: error instanceof Error ? error.name : "Unknown" });
      }
    }
    return { retried, failed: failed.length };
  }
}
