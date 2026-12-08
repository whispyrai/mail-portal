import { EnvelopeSimpleIcon } from "@phosphor-icons/react";
import { Link, redirect, type LoaderFunctionArgs } from "react-router";
import { EmptyState } from "~/components/ui/EmptyState";

export function loader({ request }: LoaderFunctionArgs) {
	const path = new URL(request.url).pathname;
	if (["/today", "/meaning", "/mailboxes"].includes(path)) return redirect("/inbox");
	return null;
}

export default function NotFound() {
	return <EmptyState icon={<EnvelopeSimpleIcon size={20} />} title="Page Not Found" action={<Link to="/inbox" className="rounded-md border border-kumo-line px-3 py-1.5 text-sm font-medium hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring">All Inboxes</Link>} />;
}
