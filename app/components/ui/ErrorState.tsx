import { Button } from "@cloudflare/kumo";
import { ArrowClockwiseIcon, WarningCircleIcon, WifiSlashIcon } from "@phosphor-icons/react";
import { useSyncExternalStore } from "react";
import { EmptyState } from "./EmptyState";

function useOnline() {
	return useSyncExternalStore(
		(onChange) => {
			addEventListener("online", onChange);
			addEventListener("offline", onChange);
			return () => {
				removeEventListener("online", onChange);
				removeEventListener("offline", onChange);
			};
		},
		() => navigator.onLine,
		() => true,
	);
}

/** A failed read (law 8.4): what could not load and Retry; with no signal, it says so calmly instead. */
export function ErrorState({ title, description, onRetry, retrying }: { title: string; description?: string; onRetry(): void; retrying?: boolean }) {
	const online = useOnline();
	const retry = <Button variant="secondary" icon={<ArrowClockwiseIcon size={16} />} onClick={onRetry} loading={retrying} disabled={retrying}>Try again</Button>;
	return online ? (
		<EmptyState role="alert" icon={<WarningCircleIcon size={20} />} title={title} description={description ?? "Something went wrong. Please try again."} action={retry} />
	) : (
		<EmptyState role="status" icon={<WifiSlashIcon size={20} />} title="You Are Offline" description="This comes back when your connection does." action={retry} />
	);
}
