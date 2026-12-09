import { Tooltip } from "@cloudflare/kumo";
import { UsersIcon } from "@phosphor-icons/react";
import { recipientName } from "~/lib/recipient-input";
import { useConversationPresence } from "~/queries/presence";
import { normalizedAddress, parseRecipientText, sendableRecipients } from "../../../shared/recipient-addresses.ts";

const domainOf = (address: string) => normalizedAddress(address).split("@")[1] ?? "";

function Person({ address, outside }: { address: string; outside: boolean }) {
	const name = recipientName(address);
	return (
		<span>
			{name ? <span dir="auto">{name}</span> : <Tooltip content={address} asChild><span dir="ltr" tabIndex={0} className="inline-block max-w-full truncate align-bottom">{address}</span></Tooltip>}
			{outside && <span className="text-kumo-warning"> (outside)</span>}
		</span>
	);
}

/** Who a reply goes to, read before Send: every person by name, the ones outside the company marked. */
export function WhoGetsIt({ to, cc, bcc, mailboxAddress }: { to: string; cc: string; bcc: string; mailboxAddress: string }) {
	const fields = sendableRecipients({ to, cc, bcc });
	const home = domainOf(mailboxAddress);
	const groups = (["to", "cc", "bcc"] as const)
		.map((field) => ({ field, people: fields[field].filter((address) => parseRecipientText(address).length > 0) }))
		.filter((group) => group.people.length > 0);
	if (groups.length === 0) return null;
	return (
		<p className="flex min-w-0 items-start gap-1.5 text-xs text-kumo-subtle">
			<UsersIcon size={14} aria-hidden="true" className="mt-px shrink-0" />
			<span className="min-w-0">
				{groups.map((group, index) => (
					<span key={group.field}>
						{index > 0 && " · "}
						<span className="font-medium text-kumo-default">{group.field === "to" ? "To" : group.field === "cc" ? "Cc" : "Bcc"} </span>
						{group.people.map((address, position) => (
							<span key={address}>
								{position > 0 && ", "}
								<Person address={address} outside={Boolean(home) && domainOf(address) !== home} />
							</span>
						))}
					</span>
				))}
			</span>
		</p>
	);
}

const firstName = (email: string) => {
	const local = email.split("@")[0] ?? email;
	const word = local.split(/[._-]/)[0] ?? local;
	return word.charAt(0).toUpperCase() + word.slice(1);
};

/** On a shared mailbox, a teammate writing in the same conversation right now ("Salma is replying"), beside Send. */
export function ReplyingNow({ mailboxId, conversationId }: { mailboxId: string; conversationId: string | null }) {
	const replying = useConversationPresence(mailboxId, conversationId).filter((entry) => entry.state === "replying");
	if (replying.length === 0) return null;
	const names = replying.map((entry) => recipientName(entry.email) ?? firstName(entry.email));
	return (
		<p role="status" className="min-w-0 truncate text-xs font-medium text-kumo-warning">
			{names.length === 1 ? `${names[0]} is replying` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)} are replying`}
		</p>
	);
}
