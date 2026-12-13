import { redirect, type LoaderFunctionArgs } from "react-router";
import { mailboxPath } from "~/lib/mail-path";

/** Old mailbox links: each list is one place across mailboxes now, narrowed by `?mailbox=`. */
export function loader({ params }: LoaderFunctionArgs) {
	const { mailboxId, folder, conversationId } = params;
	if (folder === "people" || folder === "attachments" || folder === "search") return redirect(folder === "attachments" ? "/search?tab=files" : "/search");
	if (folder === "settings" || folder === "automations") {
		return redirect(`/settings/${folder === "settings" ? "you" : "rules"}?${new URLSearchParams({ mailbox: mailboxId! })}`);
	}
	const path = mailboxPath(mailboxId!, folder, conversationId);
	return redirect(path.startsWith("/mailbox/") ? mailboxPath(mailboxId!, "inbox") : path);
}

export default function OldMailboxList() {
	return null;
}
