import { Button, Dialog } from "@cloudflare/kumo";
import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { failureReason } from "./notice";

export type ConfirmRequest = {
	title: string;
	description?: string;
	confirmLabel: string;
	cancelLabel?: string;
	dir?: "ltr" | "rtl";
	destructive?: boolean;
	/** Runs on confirm. The dialog stays open, both buttons busy, until it settles; a failure keeps it open with the reason (law 8.5). */
	action(): unknown;
	onCancel?(): void;
};

const ConfirmContext = createContext<(request: ConfirmRequest) => void>(() => {
	throw new Error("useConfirm needs <ConfirmProvider> above it");
});

/** The house confirmation, in place of window.confirm. */
export function useConfirm() {
	return useContext(ConfirmContext);
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
	const [request, setRequest] = useState<ConfirmRequest | null>(null);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const ask = useCallback((next: ConfirmRequest) => {
		setError("");
		setRequest(next);
	}, []);
	const cancel = () => {
		request?.onCancel?.();
		setRequest(null);
	};
	const accept = async () => {
		if (!request) return;
		setPending(true);
		setError("");
		try {
			await request.action();
			setRequest(null);
		} catch (actionError) {
			setError(failureReason(actionError));
		} finally {
			setPending(false);
		}
	};
	return (
		<ConfirmContext.Provider value={ask}>
			{children}
			<Dialog.Root role="alertdialog" open={request !== null} onOpenChange={(open) => !open && !pending && cancel()}>
				<Dialog size="sm" className="w-[calc(100vw-2rem)] p-5 sm:w-96">
					<div dir={request?.dir}>
						<Dialog.Title className="text-base font-semibold text-kumo-default">{request?.title}</Dialog.Title>
						{request?.description && <Dialog.Description className="mt-1.5 text-sm text-kumo-subtle">{request.description}</Dialog.Description>}
						{error && <p role="alert" className="mt-3 text-sm text-kumo-danger">{error}</p>}
						<div className="mt-5 flex justify-end gap-2">
							<Button variant="ghost" disabled={pending} onClick={cancel}>{request?.cancelLabel ?? "Cancel"}</Button>
							<Button variant={request?.destructive ? "destructive" : "primary"} loading={pending} disabled={pending} onClick={() => void accept()}>
								{request?.confirmLabel}
							</Button>
						</div>
					</div>
				</Dialog>
			</Dialog.Root>
		</ConfirmContext.Provider>
	);
}
