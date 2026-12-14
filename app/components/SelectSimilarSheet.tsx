import { Button } from "@cloudflare/kumo";
import { Sheet } from "~/components/ui/Sheet";
import type { Email } from "~/types";

import type { SimilarScope } from "~/lib/similar-mail";
import { BidiText } from "~/components/ui/BidiText";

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
					{label} <BidiText text={value} className="min-w-0 truncate text-kumo-subtle" />
				</Button>)}
			</div>
		</Sheet>
	);
}
