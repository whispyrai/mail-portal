import { redirect, type LoaderFunctionArgs } from "react-router";
import { mailboxPath } from "~/lib/mail-path";

export function loader({ params }: LoaderFunctionArgs) {
	return redirect(mailboxPath(params.mailboxId!));
}

export default function MailboxIndex() {
	return null;
}
