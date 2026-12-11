import { Button } from "@cloudflare/kumo";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { Fragment, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
	// The Brief never moves the thread under the reader. One still being written when the conversation shows takes a
	// single line, its summary once it lands, and opens in full on Show all. One already on screen keeps its height while
	// it reloads after new mail, and what no longer fits opens with Show all.
	const body = useRef<HTMLDivElement | null>(null);
	const [height, setHeight] = useState<number | null>(null);
	const [overflows, setOverflows] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [folded] = useState(() => !data && !isError);
	useLayoutEffect(() => {
		if (!body.current) return;
		if (height === null) setHeight(body.current.offsetHeight);
		else setOverflows(!expanded && body.current.scrollHeight > body.current.clientHeight + 1);
	});
	const card = "mx-4 mt-3 md:mx-6";
	// The Brief written again measures its own height, so a longer one is never cut off.
	const notRight = <Button type="button" size="sm" variant="ghost" className="text-kumo-subtle" loading={regenerate.isPending} disabled={regenerate.isPending}
		onClick={() => regenerate.mutate(undefined, {
			onSuccess: () => setHeight(null),
			onError: (error) => notice.failed("Couldn't write the Brief again", error),
		})}>Not right</Button>;
	// The held height is for this width: a wider or narrower pane (a resized window, a turned phone) measures again,
	// so the lines it rewraps into are never cut off at the bottom.
	const holdFor = useCallback((node: HTMLDivElement | null) => {
		body.current = node;
		if (!node) return;
		let width = node.offsetWidth;
		const observer = new ResizeObserver(() => {
			if (node.offsetWidth === width) return;
			width = node.offsetWidth;
			setHeight(null);
		});
		observer.observe(node);
		return () => {
			observer.disconnect();
			body.current = null;
		};
	}, []);
	const frame = (content: ReactNode) => <div ref={holdFor} style={height !== null && !expanded ? { height } : undefined}
		className={`overflow-hidden ${overflows ? "[mask-image:linear-gradient(to_bottom,#000_calc(100%-1.25rem),transparent)]" : ""}`}>
		{content}
	</div>;
	const writing = <div aria-hidden="true" className="h-3 w-2/3 animate-pulse rounded bg-ai/15 motion-reduce:animate-none" />;
	const retry = <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>Retry Brief</Button>;
	// A conversation that opened without a Brief keeps it away until it is opened again: a reply sent from here that
	// makes the thread long enough for one never pushes the messages down under the reader.
	const [absent, setAbsent] = useState<boolean | null>(null);
	if (absent === null && data) setAbsent(data.state === "not_needed");
	if (absent || data?.state === "not_needed") return null;
	// A Brief that never showed leaves no trace; space already held keeps a way to ask again.
	if (data?.state === "timed_out" && !folded && height === null) return null;
	if (folded && !expanded) return <AiSurface title="Brief" className={card}
		summary={data?.state === "ready" ? <bdi>{data.brief.about.text}</bdi> : !data && !isError ? <>{writing}<span className="sr-only">Writing the Brief…</span></> : data && "message" in data ? data.message : null}
		action={data?.state === "ready"
			? <Button type="button" size="sm" variant="ghost" className="text-ai" onClick={() => setExpanded(true)}>Show all</Button>
			: isError || data?.state === "timed_out" ? retry : null} />;
	if (!data && !isError) return <AiSurface title="Brief" className={card}>
		{frame(<div className="grid gap-2 pt-1">{writing}<div aria-hidden="true" className="h-3 w-1/2 animate-pulse rounded bg-ai/15 motion-reduce:animate-none" /></div>)}
		<span className="sr-only">Writing the Brief…</span>
	</AiSurface>;
	if (data?.state !== "ready") return <AiSurface title="Brief" className={card}>
		{frame(isError || data?.state === "timed_out" ? retry : data?.message)}
	</AiSurface>;
	const { about, owedByUs, owedByThem, next } = data.brief;
	const arabic = lineDir(about.text) === "rtl";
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
				<bdi dir="ltr">{group.map(({ id, index }, at) => <Fragment key={id}>{at === 0 ? " · " : ", "}<button
					type="button"
					onClick={() => onCite(id)}
					aria-label={`Go to message ${index + 1} from ${name}`}
					className="rounded-sm px-0.5 underline decoration-ai/50 underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
				>{index + 1}</button></Fragment>)}</bdi>
			</span>;
		});
	};
	const line = (entry: BriefLine) => <p dir={lineDir(entry.text)} className="min-w-0 break-words">{sentences(entry.text)}{citations(entry)}</p>;
	return (
		<AiSurface
			title="Brief"
			className={card}
			action={<>
				{overflows && <Button type="button" size="sm" variant="ghost" className="text-ai" onClick={() => setExpanded(true)}>Show all</Button>}
				{notRight}
			</>}
		>
			{frame(<div className="grid gap-1 pb-1">
				{line(about)}
				{/* Each side is a full-width line under its label, so neither is ever squeezed into a narrow column. */}
				{(owedByUs || owedByThem) && <dl dir={arabic ? "rtl" : undefined} className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1">
					{owedByUs && <><dt className="text-xs font-medium text-kumo-subtle">{arabic ? "من ناحيتنا" : "Our side"}</dt><dd className="min-w-0">{line(owedByUs)}</dd></>}
					{owedByThem && <><dt className="text-xs font-medium text-kumo-subtle">{arabic ? "من ناحيتهم" : "Their side"}</dt><dd className="min-w-0">{line(owedByThem)}</dd></>}
				</dl>}
				{next && <p dir={lineDir(next.text)} className="min-w-0 break-words">
					<button type="button" onClick={onNextStep} className="rounded-sm text-start font-medium text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
						{sentences(next.text)} <ArrowRightIcon size={12} aria-hidden="true" className="inline rtl:-scale-x-100" />
					</button>
					{citations(next)}
				</p>}
			</div>)}
		</AiSurface>
	);
}
