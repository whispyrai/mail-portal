import { Button } from "@cloudflare/kumo";
import { ListIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { MAIL_FOCUS_SEARCH_EVENT, publish } from "~/components/MailKeyboardController";
import { useUIStore } from "~/hooks/useUIStore";
import { laterPresets, laterWhen, pickLater } from "~/lib/later-time";
import { SHORTCUT_GROUPS } from "~/lib/mail-shortcuts";
import { mailboxInView, mailboxPath, searchPath } from "~/lib/mail-path";
import { useMailboxes } from "~/queries/mailboxes";
import { useCurrentActor } from "~/queries/shell";
import { Folders, getFolderDisplayName } from "shared/folders";

type Action = { id: string; label: string; detail?: string; run(): void };

const words = (text: string) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** An action matches when every word typed starts a word of its name: "later sun", "hello", "trash". */
function matches(action: Action, query: string) {
	const typed = words(query);
	const own = words(`${action.label} ${action.detail ?? ""}`);
	return typed.length > 0 && typed.every((word) => own.some((each) => each.startsWith(word)));
}

/** Everything ⌘K can do besides searching: each shortcut, Later at a set time, a mailbox, a place. */
function usePaletteActions(): Action[] {
	const navigate = useNavigate();
	const { data: mailboxes = [] } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const own = actor?.mailbox;
	return [
		...SHORTCUT_GROUPS.flatMap((group) => group.items
			.filter((item) => item.command !== "focus-search")
			.map((item) => ({ id: item.command, label: group.label === "Go to" && item.command.startsWith("go-") ? `Go to ${item.label}` : item.label, detail: item.keys, run: () => publish(item.command) }))),
		...laterPresets().map((preset) => ({
			id: `later-${preset.label}`, label: `Later: ${preset.label}`, detail: laterWhen(preset.at),
			run: () => { pickLater(preset.at); publish("later"); },
		})),
		{ id: "go-later", label: "Go to Later", run: () => navigate("/later") },
		...own ? [{ id: `go-${Folders.TRASH}`, label: `Go to ${getFolderDisplayName(Folders.TRASH)}`, run: () => navigate(mailboxPath(own, Folders.TRASH)) }] : [],
		{ id: "go-junk", label: "Go to Junk", run: () => navigate("/junk") },
		...mailboxes.map((box) => ({ id: `mailbox-${box.id}`, label: `Inbox: ${box.email}`, run: () => navigate(mailboxPath(box.id)) })),
		{ id: "settings", label: "Settings", run: () => navigate("/settings/you") },
		...actor?.role === "ADMIN" ? [{ id: "team", label: "Team", run: () => navigate("/team/people") }] : [],
	];
}

/**
 * The search box is the ⌘K palette too: typed words that name an action offer it first ("later sun", "hello",
 * "archive"), and searching the mail for them is always the last option.
 */
export default function Header() {
	const toggleSidebar = useUIStore((state) => state.toggleSidebar);
	const open = useUIStore((state) => state.isSidebarOpen);
	const location = useLocation();
	const navigate = useNavigate();
	const scope = mailboxInView(location.pathname, new URLSearchParams(location.search), useParams().mailboxId);
	const input = useRef<HTMLInputElement>(null);
	const clearInProgress = useRef(false);
	const picked = useRef(false);
	const [typed, setTyped] = useState("");
	const [focused, setFocused] = useState(false);
	const [active, setActive] = useState(0);
	const actions = usePaletteActions();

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
	const found = typed.trim() ? actions.filter((action) => matches(action, typed)).slice(0, 7) : [];
	const options: Action[] = typed.trim() ? [...found, { id: "search", label: `Search mail for “${typed.trim()}”`, run: () => navigate(searchPath(typed, scope)) }] : [];
	const showing = focused && options.length > 0;
	const run = (action: Action | undefined) => {
		if (!action) return;
		if (input.current) input.current.value = action.id === "search" ? typed.trim() : "";
		setTyped("");
		input.current?.blur();
		action.run();
	};
	return (
		<header className="z-10 flex min-w-0 shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-base px-3 py-2 md:px-6">
			<Button className="md:hidden" shape="square" variant="ghost" icon={<ListIcon size={20} />} aria-label="Mail menu" aria-expanded={open} aria-controls="mail-navigation" onClick={toggleSidebar} />
			<form role="search" className="relative flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-kumo-recessed px-2 md:max-w-xl" onSubmit={(event) => {
				event.preventDefault();
				run(options[Math.min(active, options.length - 1)]);
			}}>
				<MagnifyingGlassIcon size={17} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
				<input ref={input} name="q" dir="auto" defaultValue={query} aria-label="Search mail or run an action" placeholder="Search or do anything"
					role="combobox" aria-expanded={showing} aria-controls="mail-palette" aria-activedescendant={showing ? `palette-${options[active]?.id}` : undefined} autoComplete="off"
					onChange={(event) => { setTyped(event.currentTarget.value); setActive(0); }}
					onKeyDown={(event) => {
						if (!showing) return;
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							setActive((current) => (current + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
						} else if (event.key === "Escape") input.current?.blur();
					}}
					// Coming back to the box picks the whole old query, so what is typed next replaces it instead of landing inside it.
					onFocus={(event) => { event.currentTarget.select(); picked.current = true; setFocused(true); setTyped(event.currentTarget.value === query ? "" : event.currentTarget.value); }}
					onBlur={() => setFocused(false)}
					onMouseUp={(event) => { if (picked.current) event.preventDefault(); picked.current = false; }} className="min-w-0 flex-1 bg-transparent rounded-sm py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:text-sm" />
				{query && <Button variant="ghost" shape="square" size="sm" type="button" aria-label="Clear search" icon={<XIcon size={14} />} onMouseDown={(event) => event.preventDefault()} onClick={() => { clearInProgress.current = true; if (input.current) input.current.value = ""; setTyped(""); input.current?.focus(); navigate(searchPath("", scope)); }} />}
				<kbd aria-hidden="true" className="hidden shrink-0 text-xs text-kumo-subtle md:block">⌘ K</kbd>
				{showing && <ul id="mail-palette" role="listbox" aria-label="Actions" className="absolute inset-x-0 top-full z-50 mt-1 grid overflow-hidden rounded-lg border border-kumo-line bg-kumo-base py-1 shadow-lg">
					{options.map((option, index) => <li key={option.id} id={`palette-${option.id}`} role="option" aria-selected={index === active}
						onMouseDown={(event) => event.preventDefault()} onMouseEnter={() => setActive(index)} onClick={() => run(option)}
						className={`flex cursor-pointer items-baseline gap-3 px-3 py-1.5 text-sm ${index === active ? "bg-kumo-tint text-kumo-default" : "text-kumo-strong"}`}>
						<span dir="auto" className="min-w-0 flex-1 truncate">{option.label}</span>
						{option.detail && <span className="shrink-0 text-xs text-kumo-subtle">{option.detail}</span>}
					</li>)}
				</ul>}
			</form>
		</header>
	);
}
