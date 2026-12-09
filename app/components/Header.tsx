import { Button } from "@cloudflare/kumo";
import { ListIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router";
import { MAIL_FOCUS_SEARCH_EVENT } from "~/components/MailKeyboardController";
import { useUIStore } from "~/hooks/useUIStore";
import { searchPath } from "~/lib/mail-path";

export default function Header() {
	const toggleSidebar = useUIStore((state) => state.toggleSidebar);
	const open = useUIStore((state) => state.isSidebarOpen);
	const location = useLocation();
	const navigate = useNavigate();
	const input = useRef<HTMLInputElement>(null);
	const clearInProgress = useRef(false);
	const picked = useRef(false);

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
	return (
		<header className="z-10 flex min-w-0 shrink-0 items-center gap-2 border-b border-kumo-line bg-kumo-base px-3 py-2 md:px-6">
			<Button className="md:hidden" shape="square" variant="ghost" icon={<ListIcon size={20} />} aria-label="Mail menu" aria-expanded={open} aria-controls="mail-navigation" onClick={toggleSidebar} />
			<form role="search" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg bg-kumo-recessed px-2 md:max-w-xl" onSubmit={(event) => {
				event.preventDefault();
				const value = input.current?.value.trim();
				if (value) {
					navigate(searchPath(value));
					input.current?.blur();
				}
			}}>
				<MagnifyingGlassIcon size={17} className="shrink-0 text-kumo-subtle" aria-hidden="true" />
				<input ref={input} role="searchbox" name="q" dir="auto" defaultValue={query} aria-label="Search mail" placeholder="Search mail"
					// Coming back to the box picks the whole old query, so what is typed next replaces it instead of landing inside it.
					onFocus={(event) => { event.currentTarget.select(); picked.current = true; }}
					onMouseUp={(event) => { if (picked.current) event.preventDefault(); picked.current = false; }} className="min-w-0 flex-1 bg-transparent rounded-sm py-2 text-base outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-kumo-ring md:text-sm" />
				{query && <Button variant="ghost" shape="square" size="sm" type="button" aria-label="Clear search" icon={<XIcon size={14} />} onMouseDown={(event) => event.preventDefault()} onClick={() => { clearInProgress.current = true; if (input.current) input.current.value = ""; input.current?.focus(); navigate("/search"); }} />}
				<kbd aria-hidden="true" className="hidden shrink-0 text-xs text-kumo-subtle md:block">⌘ K</kbd>
			</form>
		</header>
	);
}
