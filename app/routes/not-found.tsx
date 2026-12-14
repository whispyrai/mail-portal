import { EnvelopeSimpleIcon } from "@phosphor-icons/react";
import { Link } from "react-router";
import { EmptyState } from "~/components/ui/EmptyState";

/** A link that leads nowhere: the sidebar stays beside it, and the Inbox is one tap away. */
export default function NotFound() {
	return <EmptyState icon={<EnvelopeSimpleIcon size={20} />} title="Page Not Found" description="This link does not lead to any mail. Every list is in the menu." action={<Link to="/inbox" className="rounded-md border border-kumo-line px-3 py-1.5 text-sm font-medium hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-ring">Go to Inbox</Link>} />;
}
