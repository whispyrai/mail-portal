import { Button } from "@cloudflare/kumo";
import { Sheet } from "~/components/ui/Sheet";
import type { Email } from "~/types";

export type SimilarScope = "address" | "domain" | "name";

/** What two rows share when they are "similar" by this scope: the sender's address, their domain, or their name. */
export const similarKey = (scope: SimilarScope) => (row: Email) =>
	scope === "name" ? row.sender_name?.trim().toLowerCase() : scope === "domain" ? row.sender.toLowerCase().split("@").at(-1) : row.sender.toLowerCase();

/** Select similar: pick what the selection should share with this row. */
export default function SelectSimilarSheet({ email, onPick, onClose }: { email: Email; onPick(scope: SimilarScope): void; onClose(): void }) {
	return (
		<Sheet open onOpenChange={(open) => !open && onClose()} title="Select Similar">
			<div className="grid gap-1">
				{([
					["address", "Sender", email.sender],
					["domain", "Domain", email.sender.includes("@") && email.sender.split("@").at(-1)],
					["name", "Name", email.sender_name],
				] as const).map(([scope, label, value]) => value && <Button key={scope} variant="ghost" className="justify-start" onClick={() => { onPick(scope); onClose(); }}>
					{label} <bdi dir="auto" className="min-w-0 truncate text-kumo-subtle">{value}</bdi>
				</Button>)}
			</div>
		</Sheet>
	);
}
