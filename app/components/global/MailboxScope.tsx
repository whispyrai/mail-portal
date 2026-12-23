import { useLocation, useNavigate } from "react-router";
import { Select } from "~/components/ui/Select";
import { scopeOf, viewOf, pathOf } from "~/lib/mail-path";
import { useMailboxes } from "~/queries/mailboxes";
import { useCurrentActor } from "~/queries/shell";
import type { Mailbox } from "~/types";

/** Which mailbox a row of the picker is, said under its address. */
const kindOf = (box: Mailbox, own?: string) => box.id === own ? "Yours" : box.type === "SHARED" ? "Shared" : "Teammate";

/** The person's mailboxes first (their own, then shared ones), then teammates'. */
export function orderedMailboxes(boxes: Mailbox[], own?: string) {
	const rank = (box: Mailbox) => box.id === own ? 0 : box.type === "SHARED" ? 1 : 2;
	return [...boxes].sort((a, b) => rank(a) - rank(b) || a.email.localeCompare(b.email));
}

/** Whose settings these are, picked here; the lists pick theirs in the sidebar. Absent when the person reads only one mailbox. */
export function MailboxPicker({ label, className = "max-w-72 shrink" }: { label?: string; className?: string }) {
	const { pathname, search } = useLocation();
	const navigate = useNavigate();
	const { data: boxes = [] } = useMailboxes();
	const { data: actor } = useCurrentActor();
	const view = viewOf(pathname, search);
	if (view?.view !== "settings" || boxes.length < 2) return null;
	const options = orderedMailboxes(boxes, actor?.mailbox).map((box) => ({ value: box.id, label: box.email, detail: kindOf(box, actor?.mailbox) }));
	return <Select aria-label="Mailbox" label={label} size="sm" className={className} value={scopeOf(search) ?? actor?.mailbox ?? ""}
		onChange={(mailbox) => navigate(pathOf({ ...view, mailbox }))} options={options} />;
}

/** Which mailbox a list shows, beside its title. Absent when the person reads only one mailbox. */
export function MailboxName() {
	const { search } = useLocation();
	const { data: boxes = [] } = useMailboxes();
	const scope = scopeOf(search);
	if (boxes.length < 2) return null;
	return <span className="min-w-0 truncate text-sm font-normal text-kumo-subtle"><bdi dir="ltr">{scope ? boxes.find((box) => box.id === scope)?.email ?? scope : "All your mailboxes"}</bdi></span>;
}
