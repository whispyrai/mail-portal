import type { Operation, OperationState } from "../../../shared/operation.ts";
import type { getMailboxStub } from "../email-helpers.ts";
import { NothingToAnswer, UnsupportedDraft } from "./drafts.ts";
import { AiPaused, AiTimedOut } from "./usage.ts";

export type AiSubject = Operation["subject"] & { kind: "conversation" | "draft" };
export const conversationSubject = (id: string): AiSubject => ({ kind: "conversation", id });

export async function runAiOperation<T>(
	stub: Pick<ReturnType<typeof getMailboxStub>, "recordWork">,
	actor: Operation["actor"],
	kind: "draft" | "brief",
	subject: AiSubject,
	signal: AbortSignal | undefined,
	run: (writing: () => void) => Promise<T>,
	onInferenceOnly = false,
) {
	const id = `${kind}_${crypto.randomUUID()}`;
	let written = Promise.resolve();
	let opened = false;
	let running = false;
	const record = (state: OperationState, error?: Operation["error"]) => {
		written = written.then(async () => {
			await stub.recordWork({ id, kind, subject, state, actor, error });
		}).catch((failure: unknown) => console.warn("[ai] operation row not written", {
			kind, state, error: failure instanceof Error ? failure.name : "Unknown",
		}));
		return written;
	};
	const request = () => {
		if (opened) return;
		opened = true;
		void record("queued");
	};
	if (!onInferenceOnly) request();
	try {
		const result = await run(() => {
			if (running) return;
			request();
			running = true;
			void record("running");
		});
		signal?.throwIfAborted();
		if (opened) await record("done");
		return result;
	} catch (error) {
		const code = error instanceof AiTimedOut ? "timeout" : error instanceof AiPaused ? "budget_paused" :
			error instanceof NothingToAnswer ? "nothing_to_answer" : error instanceof UnsupportedDraft ? "unsupported" : "unavailable";
		if (opened) await record(signal?.aborted ? "cancelled" : "failed", { code, retryable: !(error instanceof UnsupportedDraft) });
		throw error;
	}
}
