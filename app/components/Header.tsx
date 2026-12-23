import { Button } from "@cloudflare/kumo";
import { Popover } from "@cloudflare/kumo/primitives/popover";
import { ListIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { MAIL_FOCUS_SEARCH_EVENT, publish } from "~/components/MailKeyboardController";
import { useUIStore } from "~/hooks/useUIStore";
import { commandBarEntries, matchesEntry, type BarEntry } from "~/lib/command-bar";
import { listOfPath, scopeOf, searchPath } from "~/lib/mail-path";
import { useUnread } from "~/queries/conversations";
import { useMailboxes } from "~/queries/mailboxes";
import { useCurrentActor } from "~/queries/shell";
import { BidiText } from "~/components/ui/BidiText";

/** How many entries show at once: the bar is a short list to pick from, not a menu to read. */
const SHOWN = 8;
const noChange = () => () => {};
/** The key that focuses the bar, as this computer writes it; nothing until the browser says which. */
const focusKey = () => /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K";

/**
 * The one command bar. Focused, it offers what can be done here; typed into, the actions whose names start with the
 * words come first and searching the mail for them is always the last entry. Every entry is a command of the one map
 * (the keys the guide lists) or a view's URL (lib/command-bar.ts).
 */
export default function Header() {
	const toggleSidebar = useUIStore((state) => state.toggleSidebar);
	const open = useUIStore((state) => state.isSidebarOpen);
	const location = useLocation();
	const navigate = useNavigate();
	const { conversationId } = useParams();
	const scope = scopeOf(location.search);
	const { data: mailboxes = [] } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const unread = useUnread().all > 0;
	const input = useRef<HTMLInputElement>(null);
	const field = useRef<HTMLFormElement>(null);
	const clearInProgress = useRef(false);
	const picked = useRef(false);
	const [typed, setTyped] = useState("");
	const [focused, setFocused] = useState(false);
	const [active, setActive] = useState(0);
	const shortcut = useSyncExternalStore(noChange, focusKey, () => "");

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				input.current?.focus();
				input.current?.select();
			}
		};
		const focus = () => input.current?.focus();
		window.addEventListener("keydown", onKey);
		window.addEventListener(MAIL_FOCUS_SEARCH_EVENT, focus);
		return () => { window.removeEventListener("keydown", onKey); window.removeEventListener(MAIL_FOCUS_SEARCH_EVENT, focus); };
	}, []);

	const query = location.pathname.split("/")[1] === "search" ? new URLSearchParams(location.search).get("q") ?? "" : "";
	useEffect(() => {
		if (!query && clearInProgress.current) clearInProgress.current = false;
		else if (input.current) input.current.value = query;
	}, [query]);

	const entries = focused ? commandBarEntries({
		target: Boolean(conversationId) || new URLSearchParams(location.search).has("sel"),
		conversationOpen: Boolean(conversationId),
		admin: actor?.role === "ADMIN",
		list: listOfPath(location.pathname),
		scope,
		mailboxes,
	}) : [];
	const words = typed.trim();
	const options: BarEntry[] = words
		? [...entries.filter((entry) => matchesEntry(entry, words)).slice(0, SHOWN - 1), { id: "search", label: `Search mail for “${words}”`, run: { navigate: searchPath(words, scope) } }]
		: entries.slice(0, SHOWN);
	const showing = focused && options.length > 0;
	const run = (entry: BarEntry | undefined) => {
		if (!entry) return;
		input.current?.blur();
		if ("command" in entry.run) publish(entry.run.command);
		else navigate(entry.run.navigate);
	};
	return (
		<header className="z-10 flex min-w-0 shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-base px-3 py-2 md:px-6">
			<Button className="md:hidden" shape="square" variant="ghost" icon={<span className="relative"><ListIcon size={20} />{unread && <span aria-hidden="true" className="absolute -top-0.5 -end-0.5 size-2 rounded-full bg-unread ring-2 ring-kumo-base" />}</span>} aria-label={unread ? "Mail menu, unread mail" : "Mail menu"} aria-expanded={open} aria-controls="mail-navigation" onClick={toggleSidebar} />
			<form ref={field} role="search" className="relative flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-kumo-recessed px-2 md:max-w-xl" onSubmit={(event) => {
				event.preventDefault();
				run(options[Math.min(active, options.length - 1)]);
			}}>
				<MagnifyingGlassIcon size={17} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
				<input ref={input} name="q" dir="auto" defaultValue={query} aria-label="Search mail or run a command" placeholder="Search mail or type a command"
					role="combobox" aria-expanded={showing} aria-controls="mail-commands" aria-activedescendant={showing ? `command-${options[active]?.id}` : undefined} autoComplete="off"
					onChange={(event) => { setTyped(event.currentTarget.value); setActive(0); }}
					onKeyDown={(event) => {
						if (!showing) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							setActive((current) => (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
						} else if (event.key === "Escape") input.current?.blur();
					}}
					// Coming back to the box picks the whole old query, so what is typed next replaces it instead of landing inside it.
					onFocus={(event) => { event.currentTarget.select(); picked.current = true; setFocused(true); setActive(0); setTyped(event.currentTarget.value === query ? "" : event.currentTarget.value); }}
					// Leaving the box drops a half-typed command: the field shows what the URL searches, nothing else.
					onBlur={(event) => { setFocused(false); setTyped(""); event.currentTarget.value = query; }}
					onMouseUp={(event) => { if (picked.current) event.preventDefault(); picked.current = false; }} className="min-w-0 flex-1 bg-transparent rounded-sm py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:text-sm" />
				{query && <Button variant="ghost" shape="square" size="sm" type="button" aria-label="Clear search" icon={<XIcon size={14} />} onMouseDown={(event) => event.preventDefault()} onClick={() => { clearInProgress.current = true; if (input.current) input.current.value = ""; setTyped(""); input.current?.focus(); navigate(searchPath("", scope)); }} />}
				{shortcut && <kbd aria-hidden="true" className="hidden shrink-0 text-xs text-kumo-subtle md:block">{shortcut}</kbd>}
				{/* The list floats in the overlay layer under the field; focus stays in the field. */}
				<Popover.Root open={showing} modal={false}>
					<Popover.Portal>
						<Popover.Positioner anchor={field} side="bottom" align="start" sideOffset={4} className="w-(--anchor-width)">
							<Popover.Popup id="mail-commands" role="listbox" aria-label="Commands" initialFocus={false} finalFocus={false}
								className="grid overflow-hidden rounded-lg border border-kumo-line bg-kumo-base py-1 shadow-lg">
								{options.map((option, index) => <div key={option.id} id={`command-${option.id}`} role="option" aria-selected={index === active} data-command={option.id}
									onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(index)} onClick={() => run(option)}
									className={`flex cursor-pointer items-baseline gap-3 px-3 py-1.5 text-sm ${index === active ? "bg-kumo-tint text-kumo-default" : "text-kumo-strong"}`}>
									<BidiText as="span" text={option.label} className="min-w-0 flex-1 truncate" />
									{option.detail && <span className="shrink-0 text-xs text-kumo-subtle">{option.detail}</span>}
									{option.keys && <kbd className="hidden shrink-0 font-sans text-xs text-kumo-subtle md:inline">{option.keys}</kbd>}
								</div>)}
							</Popover.Popup>
						</Popover.Positioner>
					</Popover.Portal>
				</Popover.Root>
			</form>
		</header>
	);
}
