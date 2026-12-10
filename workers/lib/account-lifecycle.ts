export type AccountLifecycleStore = {
  deactivate(input: {
    userId: string;
    adminId?: string;
    at: number;
  }): Promise<{ mailboxIds: string[] }>;
  activate(userId: string): Promise<void>;
};

export function createAccountLifecycle(deps: {
  store: AccountLifecycleStore;
  purgePush: (userId: string, mailboxId: string) => Promise<void>;
  now?: () => number;
}) {
  return {
    async deactivate(userId: string, adminId?: string) {
      const result = await deps.store.deactivate({
        userId,
        adminId,
        at: (deps.now ?? Date.now)(),
      });
      const pushCleanup = await Promise.allSettled(
        result.mailboxIds.map((mailboxId) => deps.purgePush(userId, mailboxId)),
      );
      return {
        ...result,
        pushCleanupFailedMailboxIds: result.mailboxIds.filter(
          (_mailboxId, index) => pushCleanup[index]?.status === "rejected",
        ),
      };
    },

    async activate(userId: string) {
      await deps.store.activate(userId);
    },
  };
}
