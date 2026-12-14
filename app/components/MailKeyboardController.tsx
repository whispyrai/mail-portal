import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { commandById } from "~/lib/commands";
import { listPath, scopeOf } from "~/lib/mail-path";
import {
	activatesFocusedControl,
	isMailShortcutProtectedTarget,
	resolveMailShortcut,
	type MailCommand,
} from "~/lib/mail-keyboard";
import { useUIStore } from "~/hooks/useUIStore";

export const MAIL_COMMAND_EVENT = "mail-portal:command";
export const MAIL_FOCUS_SEARCH_EVENT = "mail-portal:focus-search";

const MailShortcutGuide = lazy(() => import("./MailShortcutGuide"));


export function publish(command: MailCommand) {
	window.dispatchEvent(
		new CustomEvent<MailCommand>(MAIL_COMMAND_EVENT, { detail: command }),
	);
}

export default function MailKeyboardController() {
	const navigate = useNavigate();
	// null until first asked for: the guide loads then and stays mounted so it can animate closed.
	const [showShortcuts, setShowShortcuts] = useState<boolean | null>(null);
	const prefixRef = useRef<"g" | undefined>(undefined);
	const prefixTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const { startCompose, isComposing, selectedEmailId, closePanel } = useUIStore();

	// The command bar publishes onto the same bus as the keys. Global commands live here; a list and the open
	// conversation answer the ones about mail.
	useEffect(() => {
		const onMailCommand = (event: Event) => {
			const command = (event as CustomEvent<MailCommand>).detail;
			const does = commandById(command)?.does;
			if (does && "go" in does) {
				// A list keeps the mailbox the screen is narrowed to.
				navigate(listPath(does.go, scopeOf(window.location.search)));
				return;
			}
			switch (command) {
				case "compose":
					startCompose();
					return;
				case "focus-search":
					window.dispatchEvent(new Event(MAIL_FOCUS_SEARCH_EVENT));
					return;
				case "show-shortcuts":
					setShowShortcuts(true);
					return;
				default:
					return;
			}
		};

		window.addEventListener(MAIL_COMMAND_EVENT, onMailCommand);
		return () => window.removeEventListener(MAIL_COMMAND_EVENT, onMailCommand);
	}, [startCompose, navigate]);

	useEffect(() => {
		const resetPrefix = () => {
			prefixRef.current = undefined;
			if (prefixTimerRef.current) clearTimeout(prefixTimerRef.current);
			prefixTimerRef.current = null;
		};

		const onKeyDown = (event: globalThis.KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const resolution = resolveMailShortcut({
				key: event.key,
				isTextEntry: isMailShortcutProtectedTarget(event.target),
				isComposing: event.isComposing,
				altKey: event.altKey,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
				...(prefixRef.current
					? { pendingPrefix: prefixRef.current }
					: {}),
			});

			resetPrefix();
			if (resolution.nextPrefix) {
				event.preventDefault();
				prefixRef.current = resolution.nextPrefix;
				prefixTimerRef.current = setTimeout(resetPrefix, 1_200);
				return;
			}
			if (!resolution.command) return;
			// Enter belongs to whatever control has focus. Buttons, links and menu
			// items are unprotected above so shortcuts survive a focused mail row,
			// but that must not cost them their own activation.
			if (activatesFocusedControl(event.key, event.target)) return;
			if (isComposing) return;
			if (
				showShortcuts &&
				resolution.command !== "close-surface" &&
				resolution.command !== "show-shortcuts"
			) {
				return;
			}
			event.preventDefault();

			switch (resolution.command) {
				case "compose":
					startCompose();
					return;
				case "focus-search":
					window.dispatchEvent(new Event(MAIL_FOCUS_SEARCH_EVENT));
					return;
				case "show-shortcuts":
					setShowShortcuts(true);
					return;
				case "close-surface":
					if (showShortcuts) setShowShortcuts(false);
					else if (selectedEmailId) closePanel();
					// With nothing open, Escape is the list's: it clears the selection.
					else publish("close-surface");
					return;
				default:
					publish(resolution.command);
			}
		};

		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("keydown", onKeyDown);
			resetPrefix();
		};
	}, [
		closePanel,
		isComposing,
		navigate,
		selectedEmailId,
		showShortcuts,
		startCompose,
	]);

	if (showShortcuts === null) return null;
	return (
		<Suspense>
			<MailShortcutGuide open={showShortcuts} onOpenChange={setShowShortcuts} />
		</Suspense>
	);
}
