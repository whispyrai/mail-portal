import { Button, Tooltip } from "@cloudflare/kumo";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { Fragment, useState } from "react";
import { AiSurface } from "~/components/ui/AiSurface";
import { useNotice } from "~/components/ui/notice";
import { isolateLtrRuns } from "~/lib/bidi";
import { useConversationBrief, useRegenerateBrief, type BriefLine } from "~/queries/ai";
import { firstName } from "./conversation-facts";

type Cited = { id: string; sender: string };

/**
 * A Brief line reads in the page's direction, unless it has no Latin letters at all; each sentence is isolated so an
 * Arabic quote inside an English line (or the reverse) keeps its own order, and the source links stay at the end.
 */
const lineDir = (text: string) => {
	const arabic = text.match(/\p{Script=Arabic}/gu)?.length ?? 0;
	return arabic > (text.match(/\p{L}/gu)?.length ?? 0) / 2 ? "rtl" : "auto";
};
const sentences = (text: string) => text.split(/(?<=[.!?؟])\s+/u).map((sentence, index) =>
	<Fragment key={index}>{index > 0 && " "}<bdi>{isolateLtrRuns(sentence)}</bdi></Fragment>);

export default function ConversationBrief({ mailboxId, conversationId, latestMessageId, messages, onCite, onNextStep }: {
	mailboxId: string;
	conversationId: string;
	latestMessageId: string;
	messages: Cited[];
	onCite(messageId: string): void;
	onNextStep(): void;
}) {
	const { data, isError, refetch } = useConversationBrief(mailboxId, conversationId, latestMessageId);
	const regenerate = useRegenerateBrief(mailboxId, conversationId, latestMessageId);
	const notice = useNotice();
	const [expanded, setExpanded] = useState(false);
	const card = "mx-4 mt-3 md:mx-6";
	const notRight = <Button type="button" size="sm" variant="ghost" className="text-kumo-subtle" loading={regenerate.isPending} disabled={regenerate.isPending}
		onClick={() => regenerate.mutate(undefined, {
			onError: (error) => notice.failed("Couldn't write the Brief again", error),
		})}>Not right</Button>;
	const retry = <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>Retry Brief</Button>;
	if (data?.state === "not_needed") return null;
	if (!data && !isError) return <AiSurface title="Brief" className={card}>
		<div aria-hidden="true" className="grid min-h-10 content-center gap-2">
			<div className="h-3 w-2/3 animate-pulse rounded bg-ai/15 motion-reduce:animate-none" />
			<div className="h-3 w-1/2 animate-pulse rounded bg-ai/15 motion-reduce:animate-none" />
		</div>
		<span className="sr-only">Writing the Brief…</span>
	</AiSurface>;
	if (data?.state !== "ready") return <AiSurface title="Brief" className={card}>
		{isError ? retry : data?.message}
	</AiSurface>;
	const { about, context = [], owedByUs, owedByThem, next, commitments } = data.brief;
	const ourItems = [...(owedByUs ? [owedByUs] : []), ...(commitments?.us ?? [])];
	const theirItems = [...(owedByThem ? [owedByThem] : []), ...(commitments?.them ?? [])];
	const newestCommitment = [ourItems.at(-1), theirItems.at(-1), next].find((item) => item?.citations.includes(latestMessageId))
		?? ourItems.at(-1) ?? theirItems.at(-1) ?? next;
	// The lines are quoted from the mail, each in its own language; the headings follow what most of the Brief is in.
	const arabic = lineDir([about, ...context, ...ourItems, ...theirItems].map(({ text }) => text).join(" ")) === "rtl";
	const citations = (line: BriefLine) => {
		const sources = [...new Set(line.citations)].flatMap((id) => {
			const index = messages.findIndex((candidate) => candidate.id === id);
			return index < 0 ? [] : [{ id, index, sender: messages[index]!.sender }];
		});
		const groups = new Map<string, typeof sources>();
		for (const source of sources) {
			const group = groups.get(source.sender) ?? [];
			group.push(source);
			groups.set(source.sender, group);
		}
		return [...groups].map(([sender, group]) => {
			const name = firstName(sender);
			return <span key={sender} className="ms-1 inline-block whitespace-nowrap text-xs font-medium text-ai">
				<bdi dir="auto">{name}</bdi>
				{/* One name, then its messages: "Rawan · 6, 3", so no number reads as a source without a name. */}
				<bdi dir="ltr">{group.map(({ id, index }, at) => {
					const cite = <button
						type="button"
						onClick={() => onCite(id)}
						aria-label={`Go to message ${index + 1} from ${name}`}
						className="rounded-sm px-0.5 underline decoration-ai/50 underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
					>{index + 1}</button>;
					const quoted = line.spans?.find(({ messageId }) => messageId === id)?.text;
					return <Fragment key={id}>{at === 0 ? " · " : ", "}{quoted ? <Tooltip content={quoted} asChild>{cite}</Tooltip> : cite}</Fragment>;
				})}</bdi>
			</span>;
		});
	};
	const line = (entry: BriefLine) => <p dir={lineDir(entry.text)} className="min-w-0 break-words">{sentences(entry.text)}{citations(entry)}</p>;
	return (
		<AiSurface
			title="Brief"
			className={card}
			action={<>
				<Button type="button" size="sm" variant="ghost" className="text-ai" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
					{expanded ? "Show less" : "Show all"}
				</Button>
				{notRight}
			</>}
		>
			{!expanded ? <div className="min-h-10 leading-5">
				{line(about)}
				{newestCommitment && line(newestCommitment)}
			</div> : <div className="grid gap-2 pb-1">
				{line(about)}
				{context.map((entry) => <Fragment key={entry.text}>{line(entry)}</Fragment>)}
				{(ourItems.length > 0 || theirItems.length > 0) && <dl dir={arabic ? "rtl" : undefined} className="grid gap-2">
					{[
						{ label: arabic ? "من ناحيتنا" : "Our side", items: ourItems },
						{ label: arabic ? "من ناحيتهم" : "Their side", items: theirItems },
					].filter(({ items }) => items.length).map(({ label, items }) => <div key={label} className="grid gap-0.5">
						<dt className="text-xs font-medium text-kumo-subtle">{label}</dt>
						<dd className="grid min-w-0 gap-1">{items.map((item) => <Fragment key={item.text}>{line(item)}</Fragment>)}</dd>
					</div>)}
				</dl>}
				{next && <p dir={lineDir(next.text)} className="min-w-0 break-words">
					<button type="button" onClick={onNextStep} className="rounded-sm text-start font-medium text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
						{sentences(next.text)} <ArrowRightIcon size={12} aria-hidden="true" className="inline rtl:-scale-x-100" />
					</button>
					{citations(next)}
				</p>}
			</div>}
		</AiSurface>
	);
}
