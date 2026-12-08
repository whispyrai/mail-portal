import { useKumoToastManager } from "@cloudflare/kumo";

const UNREACHABLE = "We could not reach the server. Check your connection and try again.";

/** What a failed action tells the person: the server's own reason, or the connection sentence (law 8.4). */
export function failureReason(error: unknown): string {
	return error instanceof Error && error.message && error.name !== "TypeError" ? error.message : UNREACHABLE;
}

/** The house toasts: a result with an optional Undo, and a failure that says why. */
export function useNotice() {
	const toasts = useKumoToastManager();
	return {
		done(title: string, undo?: () => void) {
			const id: string = toasts.add({
				title,
				timeout: undo ? 10_000 : 5_000,
				actions: undo ? [{ children: "Undo", size: "sm", variant: "secondary", onClick: () => { toasts.close(id); undo(); } }] : undefined,
			});
		},
		failed(title: string, error: unknown, retry?: () => void) {
			const id: string = toasts.add({
				title,
				description: failureReason(error),
				variant: "error",
				actions: retry ? [{ children: "Try again", size: "sm", variant: "secondary", onClick: () => { toasts.close(id); retry(); } }] : undefined,
			});
		},
	};
}
