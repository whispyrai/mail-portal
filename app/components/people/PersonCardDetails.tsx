import { Button } from "@cloudflare/kumo";
import { SparkleIcon } from "@phosphor-icons/react";
import { Link } from "react-router";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { messagePath, searchPath } from "~/lib/mail-path";
import { useMailPeople, useMailPerson } from "~/queries/people";
import { useRelationshipBrief } from "~/queries/relationship-brief";
import { BidiText } from "~/components/ui/BidiText";
import { NO_SUBJECT } from "~/lib/concepts";

export default function PersonCardDetails({ mailboxId, address }: { mailboxId: string; address: string }) {
	const search = useMailPeople(mailboxId, { q: address, sort: "recent" });
	const id = search.items.find((person) => person.address.toLowerCase() === address.toLowerCase())?.id ?? null;
	const detail = useMailPerson(mailboxId, id);
	const person = detail.data?.status === "ready" ? detail.data.person : null;
	const busy = search.isPending || Boolean(search.building) || (id && detail.isPending);
	return <>
		{busy ? <SkeletonRows lines count={2} label="Finding recent conversations" /> :
			search.isError || detail.isError ? <ErrorState title="Person Could Not Load" onRetry={() => void (search.isError ? search.refetch() : detail.refetch())} /> :
			person?.conversations.length ? <div className="grid gap-1">
				<h3 className="text-xs font-semibold text-kumo-subtle">Recent Conversations</h3>
				{person.conversations.slice(0, 3).map((conversation) =>
					<Link key={conversation.conversationId} to={messagePath(mailboxId, conversation.representativeMessageId)} className="truncate rounded-sm text-sm hover:underline focus-visible:ring-2 focus-visible:ring-kumo-ring"><BidiText text={conversation.subject || NO_SUBJECT} /></Link>)}
			</div> : null}
		{id && person && <Brief mailboxId={mailboxId} personId={id} />}
		<Link to={searchPath(`from:${address}`)} className="text-sm font-medium text-kumo-link hover:underline">Find messages</Link>
	</>;
}

function Brief({ mailboxId, personId }: { mailboxId: string; personId: string }) {
	const brief = useRelationshipBrief(mailboxId, personId, () => {});
	const result = brief.data;
	if (result?.state === "cached" || result?.state === "generated") {
		return <div className="grid gap-1 rounded-md bg-ai/10 p-2 text-sm text-ai">
			<h3 className="font-semibold">Relationship Brief</h3>
			<BidiText as="p" text={result.brief.topics[0]?.text ?? result.brief.suggestedNextStep.text} />
		</div>;
	}
	if (result?.state === "budget_paused") return <p className="text-sm text-ai">AI is paused for this month’s budget.</p>;
	const again = Boolean(brief.error) || result?.state === "preparing";
	return <div>
		{brief.error ? <p role="alert" className="text-sm text-kumo-danger">The brief could not load.</p>
			: result?.state === "preparing" && <p role="status" className="text-sm text-kumo-subtle">The brief is still being written.</p>}
		<Button variant="ghost" size="sm" className="text-ai" icon={<SparkleIcon size={15} />} onClick={() => void brief.request(false).catch(() => {})} loading={brief.isLoading} disabled={brief.isLoading}>{again ? "Try again" : "Relationship brief"}</Button>
	</div>;
}
