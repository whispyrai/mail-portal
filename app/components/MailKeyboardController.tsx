import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import {
	activatesFocusedControl,
	isMailShortcutProtectedTarget,
	resolveMailShortcut,
	type MailCommand,
} from "~/lib/mail-keyboard";
import { mailboxPath } from "~/lib/mail-path";
import { useUIStore } from "~/hooks/useUIStore";
import { useCurrentActor } from "~/queries/push";

export const MAIL_COMMAND_EVENT = "mail-portal:command";
export const MAIL_FOCUS_SEARCH_EVENT = "mail-portal:focus-search";

const MailShortcutGuide = lazy(() => import("./MailShortcutGuide"));


export function publish(command: MailCommand) {
	window.dispatchEvent(
		new CustomEvent<MailCommand>(MAIL_COMMAND_EVENT, { detail: command }),
	);
}

export default function MailKeyboardController() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const { data: actor } = useCurrentActor();
	const navigate = useNavigate();
	// null until first asked for: the guide loads then and stays mounted so it can animate closed.
	const [showShortcuts, setShowShortcuts] = useState<boolean | null>(null);
	const prefixRef = useRef<"g" | undefined>(undefined);
	const prefixTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const { startCompose, isComposing, selectedEmailId, closePanel } = useUIStore();

	// The command palette publishes onto the same bus as list-level keyboard
	// actions. Keep global commands here so every input surface has one owner.
	useEffect(() => {
		const onMailCommand = (event: Event) => {
			const command = (event as CustomEvent<MailCommand>).detail;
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
				case "go-inbox":
				case "go-sent":
				case "go-drafts":
				case "go-archive": {
					const folder = { "go-inbox": "inbox", "go-sent": "sent", "go-drafts": "draft", "go-archive": "archive" }[command];
					// Outside a mailbox, the Inbox is everyone's Inbox and the other folders are the person's own.
					const box = mailboxId ?? (folder === "inbox" ? undefined : actor?.mailbox);
					navigate(box ? mailboxPath(box, folder) : "/inbox");
					return;
				}
				default:
					return;
			}
		};

		window.addEventListener(MAIL_COMMAND_EVENT, onMailCommand);
		return () => window.removeEventListener(MAIL_COMMAND_EVENT, onMailCommand);
	}, [startCompose, mailboxId, actor?.mailbox, navigate]);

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
		actor?.mailbox,
		closePanel,
		isComposing,
		mailboxId,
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
