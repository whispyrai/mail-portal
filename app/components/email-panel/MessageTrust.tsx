import { Button } from "@cloudflare/kumo";
import { ShieldCheckIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { useConfirm } from "~/components/ui/Confirm";
import { useRun, type Target } from "~/queries/conversations";
import type { Email } from "~/types";
import type { SenderTrust } from "../../../shared/conversation";

/** Report a message as phishing: its conversation goes to Junk, which is what reads as reported; Undo puts it back. */
export function useReportPhishing(mailboxId: string, email: Target, onReported?: () => void) {
	const ask = useConfirm();
	const run = useRun();
	return () => ask({
		title: "Report Phishing?",
		description: "Move this message to Junk, with its links and replies turned off.",
		confirmLabel: "Report phishing",
		action: async () => {
			run({
				command: { kind: "place", place: "junk" },
				rows: [{ mailboxId, row: email }],
				done: "Reported and moved to Junk.",
				undone: "Report undone",
			});
			onReported?.();
		},
	});
}

export default function MessageTrust({ mailboxId, email, trust, sender, onReported }: {
	mailboxId: string;
	email: Email;
	trust: SenderTrust;
	/** Whose domain signed it, named on the Verified line. */
	sender: string;
	onReported?(): void;
}) {
	const report = useReportPhishing(mailboxId, email, onReported);
	if (trust === "reported") return <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
		<WarningCircleIcon size={16} aria-hidden="true" /> Reported as phishing
	</p>;
	if (trust === "blocked" || trust === "junk") return <p className="flex items-center gap-1.5 text-xs text-kumo-subtle">
		<WarningCircleIcon size={16} aria-hidden="true" /> {trust === "blocked" ? "Blocked sender" : "In Junk"} · Links and replies are off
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
