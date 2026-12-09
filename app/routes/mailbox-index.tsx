import { redirect, type LoaderFunctionArgs } from "react-router";
import { mailboxPath } from "~/lib/mail-path";

export function loader({ params, request }: LoaderFunctionArgs) {
	return redirect(mailboxPath(params.mailboxId!) + new URL(request.url).search);
}

export default function MailboxIndex() {
	return null;
}
