import type { Operation } from "../../shared/operation.ts";
import { sendFailure } from "~/lib/operation-copy";
import { BidiText } from "~/components/ui/BidiText";

/** A failed send on its row in Sent: the short label and why, from its operation. Nothing once a resend answered it. */
export default function SendRowNote({ operation }: { operation: Operation | undefined }) {
	if (!operation || operation.state !== "failed" || operation.resentAs) return null;
	const failure = sendFailure(operation);
	return (
		<span className="flex min-w-0 items-center gap-1.5 text-xs">
			<span className="shrink-0 rounded-sm bg-kumo-danger/10 px-1.5 py-px text-2xs font-semibold text-kumo-danger">{failure.unclear ? "Not confirmed" : "Couldn’t deliver"}</span>
			<BidiText as="span" text={failure.reason} className="truncate text-kumo-danger" />
		</span>
	);
}
