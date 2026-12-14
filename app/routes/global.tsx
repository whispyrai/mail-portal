import { redirect, type LoaderFunctionArgs } from "react-router";
import { canonicalPath } from "~/lib/mail-path";

/** Any link this app ever made lands on today's form of it, in one redirect (the shell does the same between pages). */
export function loader({ request }: LoaderFunctionArgs) {
	const url = new URL(request.url);
	const to = canonicalPath(url.pathname, url.search);
	if (to) throw redirect(to);
	return null;
}

export const shouldRevalidate = () => false;

export { default } from "~/components/global/GlobalShell";
