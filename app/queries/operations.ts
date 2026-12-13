import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { mailApi } from "../../shared/mail-api.ts";
import { needsAttention, type Operation } from "../../shared/operation.ts";

/**
 * The app's copy of the mailbox's operation rows: one list for every mailbox, read once and then kept by the feed,
 * which carries each row that moves. Every toast, row badge and status line about long work reads from here.
 */
export const operationsKey = ["operations"] as const;

const keyOf = (operation: Pick<Operation, "mailboxId" | "id">) => `${operation.mailboxId}\u0000${operation.id}`;

/** Take the newer of each row: a read that answers late never moves an operation back. */
export function mergeOperations(current: readonly Operation[] | undefined, incoming: readonly Operation[]): Operation[] {
	const byKey = new Map((current ?? []).map((operation) => [keyOf(operation), operation]));
	for (const operation of incoming) {
		const held = byKey.get(keyOf(operation));
		if (!held || operation.updatedAt >= held.updatedAt) byKey.set(keyOf(operation), operation);
	}
	return [...byKey.values()];
}

/** Write rows the server sent (the feed, a send's answer) into the one copy. */
export function learnOperations(queryClient: QueryClient, mailboxId: string, operations: readonly Operation[]) {
	if (operations.length === 0) return;
	queryClient.setQueryData<Operation[]>(operationsKey, (current) => mergeOperations(current, operations.map((operation) => ({ ...operation, mailboxId }))));
}

export function useOperations<T = Operation[]>(select?: (operations: Operation[]) => T) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: operationsKey,
		queryFn: async () => {
			const { mailboxes } = await mailApi.operations();
			const read = Object.entries(mailboxes).flatMap(([mailboxId, rows]) => rows.map((row) => ({ ...row, mailboxId })));
			return mergeOperations(queryClient.getQueryData<Operation[]>(operationsKey), read);
		},
		// The feed keeps it current; a read again only on a fresh start or a tab coming back.
		staleTime: Number.POSITIVE_INFINITY,
		refetchOnWindowFocus: true,
		select,
	});
}

/** Each message's send in one mailbox, by the message it placed. */
export function useSendsByEmail(mailboxId: string | undefined) {
	return useOperations((operations) => new Map(operations
		.filter((operation) => operation.mailboxId === mailboxId && operation.kind === "send" && operation.emailId)
		.map((operation) => [operation.emailId!, operation] as const))).data ?? EMPTY;
}
const EMPTY = new Map<string, Operation>();

/**
 * What a row in Sent says about mail on its way out or that failed, across mailboxes: the send a message placed, and
 * the failure in a conversation that still needs the person (one a resend answered does not).
 */
export function useSendLookup() {
	const index = useOperations((operations) => {
		const byEmail = new Map<string, Operation>();
		const failedIn = new Map<string, Operation>();
		for (const operation of operations) {
			if (operation.kind !== "send") continue;
			if (operation.emailId) byEmail.set(`${operation.mailboxId}\u0000${operation.emailId}`, operation);
			if (needsAttention(operation)) failedIn.set(`${operation.mailboxId}\u0000${operation.subject.id}`, operation);
		}
		return { byEmail, failedIn };
	}).data;
	return {
		send: (mailboxId: string, emailId: string) => index?.byEmail.get(`${mailboxId}\u0000${emailId}`),
		failureIn: (mailboxId: string, conversationId: string) => index?.failedIn.get(`${mailboxId}\u0000${conversationId}`),
	};
}

export function useOperation(mailboxId: string | undefined, id: string | null | undefined) {
	return useOperations((operations) => operations.find((operation) => operation.mailboxId === mailboxId && operation.id === id) ?? null).data ?? null;
}

/** The newest operation of a kind about one conversation (its AI draft, its Brief). */
export function useConversationOperation(mailboxId: string | undefined, kind: "draft" | "brief", conversationId: string | undefined) {
	return useOperations((operations) => operations
		.filter((operation) => operation.mailboxId === mailboxId && operation.kind === kind && operation.subject.id === conversationId)
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null).data ?? null;
}

export function useCancelOperation() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: (operation: Pick<Operation, "mailboxId" | "id">) => mailApi.cancelOperation(operation.mailboxId, operation.id),
		onSuccess: (result, operation) => {
			if (result.operation) learnOperations(queryClient, operation.mailboxId, [result.operation]);
		},
	});
}

export function useRetryOperation() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: ({ operation, acknowledgeDuplicateRisk = false }: { operation: Pick<Operation, "mailboxId" | "id">; acknowledgeDuplicateRisk?: boolean }) =>
			mailApi.retryOperation(operation.mailboxId, operation.id, acknowledgeDuplicateRisk),
		onSuccess: (result, { operation }) => {
			if (result.operation) learnOperations(queryClient, operation.mailboxId, [result.operation]);
		},
	});
}
