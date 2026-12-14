import { useLocation, useNavigate } from "react-router";
import { Select } from "~/components/ui/Select";
import { scopeOf, viewOf, pathOf } from "~/lib/mail-path";
import { useMailboxes } from "~/queries/mailboxes";
import { useCurrentActor } from "~/queries/shell";
import type { Mailbox } from "~/types";

const ALL = "";

/** Which mailbox a row of the picker is, said under its address. */
const kindOf = (box: Mailbox, own?: string) => box.id === own ? "Yours" : box.type === "SHARED" ? "Shared" : "Teammate";

/** The person's mailboxes first (their own, then shared ones they belong to), then what only an admin opens. */
export function orderedMailboxes(boxes: Mailbox[], own?: string) {
	const rank = (box: Mailbox) => box.id === own ? 0 : box.mine !== false ? 1 : box.type === "SHARED" ? 2 : 3;
	return [...boxes].sort((a, b) => rank(a) - rank(b) || a.email.localeCompare(b.email));
}

/**
 * The one way to choose a mailbox: every list, search and Settings say in their header which mailbox they show, and
 * picking another keeps the view and changes only `?mailbox=`. Lists offer every mailbox at once; Settings is always
 * one mailbox's. Absent when the person reads only one mailbox.
 */
export function MailboxScope({ all = true, label, className = "max-w-72 shrink" }: { all?: boolean; label?: string; className?: string }) {
	const { pathname, search } = useLocation();
	const navigate = useNavigate();
	const { data: boxes = [] } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const view = viewOf(pathname, search);
	if (!view || boxes.length < 2) return null;
	const scope = scopeOf(search) ?? (all ? ALL : actor?.mailbox ?? ALL);
	const options = [
		...all ? [{ value: ALL, label: "All your mailboxes", detail: undefined }] : [],
		...orderedMailboxes(boxes, actor?.mailbox).map((box) => ({ value: box.id, label: box.email, detail: kindOf(box, actor?.mailbox) })),
	];
	// A mailbox an admin reached from a link but cannot pick here (a teammate's, before the list loads) still says which.
	if (scope && !options.some((option) => option.value === scope)) options.push({ value: scope, label: scope, detail: undefined });
	const pick = (mailbox: string) => {
		const params = new URLSearchParams(search);
		params.delete("sel");
		// The open conversation may not be in the mailbox picked: the list it was opened over stays.
		const next = view.view === "settings" ? { ...view, mailbox: mailbox || null }
			: view.view === "team" ? view
			: { ...view, mailbox: mailbox || null, open: null };
		const url = new URL(pathOf(next), "https://mail.invalid");
		for (const [key, value] of params) if (key !== "mailbox" && key !== "q") url.searchParams.set(key, value);
		navigate(url.pathname + url.search);
	};
	return <Select aria-label="Mailbox" label={label} size="sm" className={className} value={scope} onChange={pick} options={options} />;
}
