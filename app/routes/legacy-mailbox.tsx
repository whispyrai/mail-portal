import { redirect, type LoaderFunctionArgs } from "react-router";
import { mailboxPath } from "~/lib/mail-path";

export function loader({ params, request }: LoaderFunctionArgs) {
	const { mailboxId, folder } = params;
	const url = new URL(request.url);
	const email = url.searchParams.get("email");
	if (email) return redirect(mailboxPath(mailboxId!, "open", email));
	if (folder === "snoozed") return redirect("/later");
	return redirect(mailboxPath(mailboxId!, folder) + url.search);
}

export default function LegacyMailbox() {
	return null;
}
