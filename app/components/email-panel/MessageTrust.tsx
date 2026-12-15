import { Button } from "@cloudflare/kumo";
import { ShieldCheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "~/components/ui/Confirm";
import { useRun, type Target } from "~/queries/conversations";
import type { Email } from "~/types";
import { apiRequest, mailboxPath } from "../../../shared/api-request";
import type { SenderTrust } from "../../../shared/conversation";

const trustKey = (mailboxId: string, messageId: string) => ["ai", mailboxId, "trust", messageId] as const;
const mailboxAiPath = (mailboxId: string) => `${mailboxPath(mailboxId)}/ai`;

/**
 * The sender trust of one received message; `unsafe` when it is suspected or reported phishing, `checked` once known.
 * The message row carries it, so it is known on the first paint and its line never lands late; reporting updates it here.
 */
export function useMessageTrust(mailboxId: string, message: { id: string; sender_trust?: Email["sender_trust"] } | undefined, enabled = true) {
	const messageId = message?.id ?? "";
	const asks = enabled && mailboxId !== "" && messageId !== "";
	const carried = message?.sender_trust !== undefined ? { trust: message.sender_trust ?? null } : undefined;
	const { data, isFetched } = useQuery({
		queryKey: trustKey(mailboxId, messageId),
		queryFn: () => apiRequest<{ trust: SenderTrust }>("GET", `${mailboxAiPath(mailboxId)}/messages/${encodeURIComponent(messageId)}/trust`),
		initialData: carried,
		staleTime: Infinity,
		retry: false,
		enabled: asks,
	});
	return {
		trust: data?.trust,
		unsafe: data?.trust === "suspected_phishing" || data?.trust === "reported",
		checked: !asks || isFetched || data !== undefined,
	};
}

/** Report a message as phishing: its conversation goes to Junk, which is what reads as reported; Undo puts it back. */
export function useReportPhishing(mailboxId: string, email: Target, onReported?: () => void) {
	const queryKey = trustKey(mailboxId, email.id);
	const cache = useQueryClient();
	const ask = useConfirm();
	const run = useRun();
	return () => ask({
		title: "Report Phishing?",
		description: "Move this message to Junk, with its links and replies turned off.",
		confirmLabel: "Report phishing",
		action: async () => {
			const prior = cache.getQueryData(queryKey);
			cache.setQueryData(queryKey, { trust: "reported" });
			run({
				command: { kind: "place", place: "junk" },
				rows: [{ mailboxId, row: email }],
				done: "Reported and moved to Junk.",
				undone: "Report undone",
				onRestore: () => cache.setQueryData(queryKey, prior),
			});
			onReported?.();
		},
	});
}

export default function MessageTrust({ mailboxId, email, sender, onReported }: {
	mailboxId: string;
	email: Email;
	/** Whose domain signed it, named on the Verified line. */
	sender: string;
	onReported?(): void;
}) {
	const { trust } = useMessageTrust(mailboxId, email);
	const report = useReportPhishing(mailboxId, email, onReported);
	if (trust === "reported") return <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
		<WarningCircleIcon size={16} aria-hidden="true" /> Reported as phishing
	</p>;
	if (trust === "verified_meta_policy") return <p className="flex items-center gap-1.5 text-xs font-medium text-kumo-warning">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified Meta policy notice
	</p>;
	if (trust === "verified_meta") return <p className="flex items-center gap-1.5 text-xs text-kumo-success">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified Meta sender
	</p>;
	if (trust === "verified") return <p className="flex items-center gap-1.5 text-xs text-kumo-success">
		<ShieldCheckIcon size={16} aria-hidden="true" /> Verified sender<span className="text-kumo-subtle">· signed by {senderDomain(sender)}</span>
	</p>;
	if (trust !== "suspected_phishing") return null;
	return <div className="flex flex-wrap items-center justify-between gap-1.5">
		<p className="flex items-center gap-1.5 text-sm font-medium text-kumo-danger">
			<WarningCircleIcon size={16} aria-hidden="true" /> Suspected phishing
			<span className="font-normal text-kumo-subtle">· Links and replies are off</span>
		</p>
		<Button type="button" size="sm" variant="ghost" onClick={report}>Report phishing</Button>
	</div>;
}

/** The domain an address belongs to, as its signature names it. */
export function senderDomain(sender: string) {
	return (/<([^<>]+)>\s*$/.exec(sender)?.[1] ?? sender).split("@").at(-1)!.trim().toLowerCase();
}
