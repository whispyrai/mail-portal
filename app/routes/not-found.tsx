import { buttonVariants } from "@cloudflare/kumo";
import { EnvelopeSimpleIcon } from "@phosphor-icons/react";
import { Link } from "react-router";
import { EmptyState } from "~/components/ui/EmptyState";
import { NOT_FOUND_DESCRIPTION } from "~/lib/concepts";

/** A link that leads nowhere: the sidebar stays beside it, and the Inbox is one tap away. */
export default function NotFound() {
	return <EmptyState icon={<EnvelopeSimpleIcon size={20} />} title="Page Not Found" description={`${NOT_FOUND_DESCRIPTION} Every list is in the menu.`} action={<Link to="/inbox" className={buttonVariants({ variant: "secondary" })}>Go to Inbox</Link>} />;
}
