import { redirect, type LoaderFunctionArgs } from "react-router";
import { mailboxPath } from "~/lib/mail-path";

export function loader({ params, request }: LoaderFunctionArgs) {
	const to = new URL(mailboxPath(params.mailboxId!), request.url);
	for (const [key, value] of new URL(request.url).searchParams) to.searchParams.set(key, value);
	return redirect(to.pathname + to.search);
}

export default function MailboxIndex() {
	return null;
}
