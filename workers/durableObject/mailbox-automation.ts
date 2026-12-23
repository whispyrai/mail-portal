import { and, or, sql } from "drizzle-orm";
import { InternalFolders } from "../../shared/folders";
import { vapidConfig } from "../lib/push/transport";
import { ALERT_PUSH_CLICK_URL, ALERT_PUSH_PREFIX } from "../lib/push/types";
import { enqueuePushNotification, readPushHealth } from "../lib/push/outbox.ts";
import { AUTOMATION_RUN_STATES } from "../../shared/automation-rules.ts";
import { mailIcons } from "../../shared/mail-icons.ts";
import { AutomationRuleError, type AutomationRuleVersionRecord, type AutomationRuleRecord, type AutomationDryRunRecord, type AutomationRunRecord } from "../lib/automation-rules/index.ts";
import { readAutomationDryRunContexts } from "../lib/automation-rules/mailbox-runtime.ts";
import { resolveBrand } from "../routes/brand.ts";
import { MailboxOperations } from "./mailbox-operations.ts";

export abstract class MailboxAutomation extends MailboxOperations {
  // ── Deterministic inbound Automation Rules ─────────────────────

  protected _automationRuleHistory() {
    return new Map(
      [
        ...this.ctx.storage.sql.exec<{
          ruleId: string;
          lastRunAt: string;
          lastMatchedAt: string | null;
        }>(
          `SELECT rule_id AS ruleId, MAX(created_at) AS lastRunAt,
				        MAX(CASE WHEN outcome NOT IN ('not_matched', 'stopped')
				                 THEN created_at ELSE NULL END) AS lastMatchedAt
				 FROM automation_run_results GROUP BY rule_id`,
        ),
      ].map((row) => [row.ruleId, row]),
    );
  }

  protected _automationRuleView(
    rule: AutomationRuleRecord,
    versions: AutomationRuleVersionRecord[],
    history = this._automationRuleHistory(),
  ) {
    const active =
      versions.find((version) => version.version === rule.activeVersion) ??
      null;
    const draft =
      versions.find((version) => version.version === rule.draftVersion) ?? null;
    return {
      id: rule.id,
      name: rule.name,
      state: rule.state,
      position: rule.position,
      revision: rule.revision,
      activeVersion: rule.activeVersion,
      draftVersion: rule.draftVersion,
      activeDefinition: active?.definition ?? null,
      draftDefinition: draft?.definition ?? null,
      createdBy: rule.createdBy,
      createdAt: rule.createdAt,
      updatedBy: rule.updatedBy,
      updatedAt: rule.updatedAt,
      archivedBy: rule.archivedBy,
      archivedAt: rule.archivedAt,
      lastRunAt: history.get(rule.id)?.lastRunAt ?? null,
      lastMatchedAt: history.get(rule.id)?.lastMatchedAt ?? null,
    };
  }

  async listAutomationRules(includeArchived = true) {
    const automation = this._automationRules();
    const history = this._automationRuleHistory();
    const rules = automation.listRules(includeArchived).map((rule) => {
      try {
        return this._automationRuleView(
          rule,
          automation.listVersions(rule.id),
          history,
        );
      } catch {
        return {
          ...this._automationRuleView(rule, [], history),
          state:
            rule.state === "archived"
              ? rule.state
              : ("needs_attention" as const),
        };
      }
    });
    return { rules, ...automation.state() };
  }

  async getAutomationRule(ruleId: string) {
    const automation = this._automationRules();
    const rule = automation
      .listRules(true)
      .find((candidate) => candidate.id === ruleId);
    if (!rule) return null;
    const versions = automation.listVersions(ruleId);
    return {
      rule: this._automationRuleView(rule, versions),
      versions: versions.map((version) => ({
        ...version,
        isActive: version.version === rule.activeVersion,
        isDraft: version.version === rule.draftVersion,
      })),
    };
  }

  protected async _automationMutationResult(rule: AutomationRuleRecord) {
    const automation = this._automationRules();
    return {
      rule: this._automationRuleView(rule, automation.listVersions(rule.id)),
      ...automation.state(),
    };
  }

  async createAutomationRuleDraft(input: {
    definition: unknown;
    actorId: string;
    expectedOrderRevision: number;
  }) {
    const rule = await this._automationRules().createDraft(input);
    return this._automationMutationResult(rule);
  }

  async updateAutomationRuleDraft(input: {
    ruleId: string;
    definition: unknown;
    actorId: string;
    expectedRevision: number;
  }) {
    const rule = await this._automationRules().updateDraft(input);
    return this._automationMutationResult(rule);
  }

  async setAutomationRuleEnabled(input: {
    ruleId: string;
    enabled: boolean;
    actorId: string;
    expectedRevision: number;
  }) {
    const automation = this._automationRules();
    const rule = input.enabled
      ? (() => {
          const current = automation
            .listRules(true)
            .find((item) => item.id === input.ruleId);
          if (!current)
            throw new AutomationRuleError(
              "NOT_FOUND",
              "This rule was removed.",
            );
          return current.draftVersion === null
            ? automation.setEnabled(input)
            : automation.enable(input);
        })()
      : automation.setEnabled(input);
    return this._automationMutationResult(rule);
  }

  async archiveAutomationRule(input: {
    ruleId: string;
    actorId: string;
    expectedRevision: number;
  }) {
    return this._automationMutationResult(
      this._automationRules().archive(input),
    );
  }

  async reorderAutomationRules(input: {
    orderedRuleIds: string[];
    expectedOrderRevision: number;
    actorId: string;
  }) {
    this._automationRules().reorder(input);
    return this.listAutomationRules(true);
  }

  async restoreAutomationRuleVersion(input: {
    ruleId: string;
    version: number;
    actorId: string;
    expectedRevision: number;
  }) {
    const rule = await this._automationRules().restoreVersion(input);
    return this._automationMutationResult(rule);
  }

  async dryRunAutomationRule(input: {
    testId: string;
    definition: unknown;
    actorId: string;
    ruleId?: string;
    ruleVersion?: number;
    acknowledgedZero: boolean;
    emailIds?: string[];
  }) {
    const automation = this._automationRules();
    // Non-storage awaits can interleave Durable Object events. Keep replay selection,
    // current-draft validation, evaluation, and commit synchronous after preparation.
    // https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/#understand-how-input-and-output-gates-work
    const prepared = await automation.prepareDryRun(input.definition);
    const replay = automation.replayPreparedDryRun(input, prepared);
    if (replay) return this._automationTestView(replay);
    const currentRules = automation.listRules(false);
    const requestedRule = currentRules.find((rule) => rule.id === input.ruleId);
    if (input.ruleId && !requestedRule) {
      throw new AutomationRuleError(
        "NOT_FOUND",
        "This rule was removed.",
      );
    }
    if (
      requestedRule && input.ruleVersion !== undefined &&
      (input.ruleVersion !== requestedRule.draftVersion ||
        requestedRule.draftVersion === null)
    ) {
      throw new AutomationRuleError(
        "CONFLICT",
        "This rule changed. Refresh and try again.",
      );
    }
    const enabled = currentRules.filter(
      (rule) => rule.state === "enabled" && rule.activeVersion !== null,
    );
    const orderedRules = enabled.map((rule, ordinal) => {
      const version = automation
        .listVersions(rule.id)
        .find((candidate) => candidate.version === rule.activeVersion);
      if (!version) {
        throw new AutomationRuleError(
          "INVALID",
          "This rule is not on.",
        );
      }
      return {
        ordinal,
        ruleId: rule.id,
        ruleName: rule.name,
        version: version.version,
        definition: version.definition,
        definitionFingerprint: version.definitionFingerprint,
      };
    });
    const proposedOrdinal = enabled.filter(
      (rule) =>
        !requestedRule || (rule.id !== requestedRule.id && rule.position < requestedRule.position),
    ).length;
    return this._automationTestView(
      automation.dryRunPrepared({
        ...input,
        prepared,
        contexts: readAutomationDryRunContexts(
          this.ctx.storage.sql,
          Date.now(),
          input.emailIds,
        ),
        orderedRules,
        proposedOrdinal,
      }),
    );
  }

  protected _automationMessageView(messageId: string) {
    if (!messageId || messageId.length > 300) return null;
    const row = [
      ...this.ctx.storage.sql.exec<{
        emailId: string;
        folderId: string;
        threadId: string | null;
        sender: string | null;
        subject: string | null;
        date: string | null;
      }>(
        `SELECT id AS emailId, folder_id AS folderId, thread_id AS threadId,
			        sender, subject, date
			 FROM emails WHERE id = ? AND folder_id <> ? LIMIT 1`,
        messageId,
        InternalFolders.RETIRED_OUTBOUND,
      ),
    ][0];
    if (!row || !row.date || !Number.isFinite(Date.parse(row.date)))
      return null;
    return {
      emailId: row.emailId,
      folderId: row.folderId,
      conversationId: row.threadId ?? row.emailId,
      sender: (row.sender ?? "").slice(0, 320),
      subject: (row.subject ?? "").slice(0, 998),
      date: new Date(row.date).toISOString(),
    };
  }

  protected _automationRunView(run: AutomationRunRecord, includeResults = false) {
    return {
      ...run,
      message: this._automationMessageView(run.triggerMessageId),
      results: includeResults
        ? this._automationRules().listRunResults(run.id)
        : undefined,
    };
  }

  async listAutomationRuns(input: {
    state: string | null;
    beforeCreatedAt: string | null;
    beforeId: string | null;
    limit: number;
  }) {
    const beforeTime =
      input.beforeCreatedAt === null ? null : Date.parse(input.beforeCreatedAt);
    if (
      (input.state !== null &&
        !AUTOMATION_RUN_STATES.includes(
          input.state as (typeof AUTOMATION_RUN_STATES)[number],
        )) ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100 ||
      (input.beforeCreatedAt === null) !== (input.beforeId === null) ||
      (input.beforeCreatedAt !== null &&
        (!Number.isFinite(beforeTime) ||
          new Date(beforeTime!).toISOString() !== input.beforeCreatedAt)) ||
      (input.beforeId !== null &&
        (!input.beforeId || input.beforeId.length > 300))
    )
      throw new AutomationRuleError(
        "INVALID",
        "Automation Run query is invalid",
      );
    const rows = [
      ...this.ctx.storage.sql.exec<AutomationRunRecord>(
        `SELECT id, trigger_message_id AS triggerMessageId,
			        ruleset_generation AS rulesetGeneration, state,
			        attempt_count AS attemptCount, started_at AS startedAt,
			        completed_at AS completedAt, evaluated_count AS evaluatedCount,
			        matched_count AS matchedCount, applied_count AS appliedCount,
			        stopped_by_rule_id AS stoppedByRuleId,
			        failure_category AS failureCategory,
			        created_at AS createdAt, updated_at AS updatedAt
			 FROM automation_runs
			 WHERE (? IS NULL OR state = ?)
			   AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
			 ORDER BY created_at DESC, id DESC LIMIT ?`,
        input.state,
        input.state,
        input.beforeCreatedAt,
        input.beforeCreatedAt,
        input.beforeCreatedAt,
        input.beforeId,
        input.limit + 1,
      ),
    ];
    const page = rows.slice(0, input.limit);
    const last = rows.length > input.limit ? (page.at(-1) ?? null) : null;
    return {
      runs: page.map((run) => this._automationRunView(run)),
      next: last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  async getAutomationRun(runId: string) {
    try {
      return this._automationRunView(
        this._automationRules().getRun(runId),
        true,
      );
    } catch (error) {
      if (error instanceof AutomationRuleError && error.code === "NOT_FOUND")
        return null;
      throw error;
    }
  }

  protected _automationTestView<T extends AutomationDryRunRecord>(test: T) {
    return {
      ...test,
      result: {
        ...test.result,
        samples: test.result.samples.map((sample) => ({
          ...sample,
          location: this._automationMessageView(sample.messageId),
        })),
      },
    };
  }

  async listAutomationRuleTests(input: {
    ruleId: string | null;
    beforeCreatedAt: string | null;
    beforeId: string | null;
    limit: number;
  }) {
    const beforeTime =
      input.beforeCreatedAt === null ? null : Date.parse(input.beforeCreatedAt);
    if (
      (input.ruleId !== null && (!input.ruleId || input.ruleId.length > 300)) ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100 ||
      (input.beforeCreatedAt === null) !== (input.beforeId === null) ||
      (input.beforeCreatedAt !== null &&
        (!Number.isFinite(beforeTime) ||
          new Date(beforeTime!).toISOString() !== input.beforeCreatedAt)) ||
      (input.beforeId !== null &&
        (!input.beforeId || input.beforeId.length > 300))
    )
      throw new AutomationRuleError(
        "INVALID",
        "This test could not be read.",
      );
    const rows = [
      ...this.ctx.storage.sql.exec<{
        id: string;
        createdAt: string;
      }>(
        `SELECT id, created_at AS createdAt FROM automation_rule_tests
			 WHERE (? IS NULL OR rule_id = ?)
			   AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
			 ORDER BY created_at DESC, id DESC LIMIT ?`,
        input.ruleId,
        input.ruleId,
        input.beforeCreatedAt,
        input.beforeCreatedAt,
        input.beforeCreatedAt,
        input.beforeId,
        input.limit + 1,
      ),
    ];
    const page = rows.slice(0, input.limit);
    const automation = this._automationRules();
    const tests = page.map((row) => automation.getTest(row.id));
    const last = rows.length > input.limit ? (page.at(-1) ?? null) : null;
    return {
      tests: tests.map((test) => this._automationTestView(test)),
      next: last ? { createdAt: last.createdAt, id: last.id } : null,
    };
  }

  // ── Push subscriptions (WISER-240) ─────────────────────────────
  // Per-device capabilities for this mailbox. Live inbound writes snapshot their
  // opaque IDs into the durable outbox; alarm dispatch rechecks actor access and
  // the current capability generation before using any endpoint or key material.

  /** Push one admin alert to one person's devices registered on this mailbox. */
  async pushAlert(userId: string, mailboxId: string, alert: { id: string; title: string; body: string }) {
    const emailId = `${ALERT_PUSH_PREFIX}${alert.id}`;
    const brand = resolveBrand(this.env.BRAND);
    enqueuePushNotification(this.ctx.storage.sql, {
      emailId,
      mailboxId,
      targetUserId: userId,
      now: new Date().toISOString(),
      payload: {
        title: alert.title.slice(0, 120),
        body: alert.body.slice(0, 400),
        icon: mailIcons(brand.id).app192,
        badge: mailIcons(brand.id).badge,
        clickUrl: ALERT_PUSH_CLICK_URL,
        data: { emailId, mailboxId },
      },
    });
    await this._scheduleAlarmAt(Date.now() + 100);
  }

  async upsertPushSubscription(input: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    userAgent: string | null;
    deviceLabel: string;
  }): Promise<{ id: string; deviceLabel: string; generation: number }> {
    // Re-subscribing the same device yields the same endpoint, but every
    // accepted rebind advances its capability generation so an older in-flight
    // provider response can never act on the rebound record. Health is retained
    // only when the actor and key material are unchanged.
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, device_label)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(endpoint) DO UPDATE SET
				   user_id = excluded.user_id,
				   p256dh = excluded.p256dh,
				   auth = excluded.auth,
				   generation = push_subscriptions.generation + 1,
				   last_push_attempt_at = CASE WHEN
				     push_subscriptions.user_id IS NOT excluded.user_id OR
				     push_subscriptions.p256dh <> excluded.p256dh OR
				     push_subscriptions.auth <> excluded.auth
				   THEN NULL ELSE push_subscriptions.last_push_attempt_at END,
				   last_push_accepted_at = CASE WHEN
				     push_subscriptions.user_id IS NOT excluded.user_id OR
				     push_subscriptions.p256dh <> excluded.p256dh OR
				     push_subscriptions.auth <> excluded.auth
				   THEN NULL ELSE push_subscriptions.last_push_accepted_at END,
				   last_push_failure_at = CASE WHEN
				     push_subscriptions.user_id IS NOT excluded.user_id OR
				     push_subscriptions.p256dh <> excluded.p256dh OR
				     push_subscriptions.auth <> excluded.auth
				   THEN NULL ELSE push_subscriptions.last_push_failure_at END,
				   last_push_failure_reason = CASE WHEN
				     push_subscriptions.user_id IS NOT excluded.user_id OR
				     push_subscriptions.p256dh <> excluded.p256dh OR
				     push_subscriptions.auth <> excluded.auth
				   THEN NULL ELSE push_subscriptions.last_push_failure_reason END,
				   consecutive_push_failures = CASE WHEN
				     push_subscriptions.user_id IS NOT excluded.user_id OR
				     push_subscriptions.p256dh <> excluded.p256dh OR
				     push_subscriptions.auth <> excluded.auth
				   THEN 0 ELSE push_subscriptions.consecutive_push_failures END,
				   last_seen_at = datetime('now')`,
      id,
      input.userId,
      input.endpoint,
      input.p256dh,
      input.auth,
      input.userAgent,
      input.deviceLabel,
    );
    const [row] = this.ctx.storage.sql.exec<{
      id: string;
      device_label: string;
      generation: number;
    }>(
      `SELECT id, device_label, generation FROM push_subscriptions WHERE endpoint = ?`,
      input.endpoint,
    );
    if (!row) throw new Error("Push subscription was not stored");
    await this.ensurePushAlarm();
    return {
      id: row.id,
      deviceLabel: row.device_label,
      generation: row.generation,
    };
  }

  async deletePushSubscription(
    id: string,
    userId: string,
    expectedGeneration?: number,
  ): Promise<boolean> {
    const generationClause =
      expectedGeneration === undefined ? "" : " AND generation = ?";
    const bindings =
      expectedGeneration === undefined
        ? [id, userId]
        : [id, userId, expectedGeneration];
    const existing = [
      ...this.ctx.storage.sql.exec(
        `SELECT id FROM push_subscriptions WHERE id = ? AND user_id = ?${generationClause}`,
        ...bindings,
      ),
    ];
    if (existing.length === 0) return false;
    this.ctx.storage.sql.exec(
      `DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?${generationClause}`,
      ...bindings,
    );
    return true;
  }

  async removePushSubscriptionsForUser(userId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `DELETE FROM push_subscriptions WHERE user_id = ?`,
      userId,
    );
  }

  async ensurePushAlarm(): Promise<void> {
    const row = [
      ...this.ctx.storage.sql.exec<{ due_at: string | null }>(
        `SELECT MIN(due_at) AS due_at FROM (
			 SELECT next_attempt_at AS due_at FROM automation_runs
			 WHERE state = 'pending' AND next_attempt_at IS NOT NULL
			 UNION ALL
			 SELECT lease_expires_at AS due_at FROM automation_runs
			 WHERE state = 'processing' AND lease_expires_at IS NOT NULL
			 UNION ALL
			 SELECT next_attempt_at AS due_at FROM push_notification_deliveries
			 WHERE status IN ('pending', 'retrying')
			 UNION ALL
			 SELECT lease_expires_at AS due_at FROM push_notification_deliveries
			 WHERE status = 'sending' AND lease_expires_at IS NOT NULL
			 UNION ALL
			 SELECT strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(completed_at, created_at), '+7 days') AS due_at
			 FROM push_notifications
			 WHERE state IN ('completed', 'no_targets', 'expired')
			)`,
      ),
    ][0];
    if (row?.due_at) await this._scheduleAlarmAt(Date.parse(row.due_at));
  }

  async getPushHealth(userId: string) {
    await this.ensurePushAlarm();
    return readPushHealth(this.ctx.storage.sql, {
      userId,
      configured: vapidConfig(this.env) !== null,
      now: new Date().toISOString(),
    });
  }
}
