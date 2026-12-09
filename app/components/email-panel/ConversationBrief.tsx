import { Button, Textarea } from "@cloudflare/kumo";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { Fragment, useState } from "react";
import { AiSurface } from "~/components/ui/AiSurface";
import { Sheet } from "~/components/ui/Sheet";
import { isolateLtrRuns } from "~/lib/bidi";
import { useConversationBrief, useCorrectBrief, type BriefLine, type BriefContent, type BriefEdits } from "~/queries/ai";
import { firstName } from "./conversation-facts";

type Cited = { id: string; sender: string };

/**
 * A Brief line reads in the page's direction, unless it has no Latin letters at all; each sentence is isolated so an
 * Arabic quote inside an English line (or the reverse) keeps its own order, and the source links stay at the end.
 */
const lineDir = (text: string) => /[A-Za-z]/.test(text) ? undefined : "auto";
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
	const [fixing, setFixing] = useState(false);
	const change = useCorrectBrief();
	const card = "mx-4 mt-3 md:mx-6";
	const applyEdit = (edits: BriefEdits | null) =>
		change.mutate({ mailboxId, conversationId, edits, latest: latestMessageId }, { onSuccess: () => setFixing(false) });
	if (data?.state === "not_needed" || data?.state === "timed_out") return null;
	if (!data && !isError) return null;
	if (data?.state !== "ready") return <AiSurface title="Brief" className={card}>
		{isError
			? <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>Retry Brief</Button>
			: data?.message}
	</AiSurface>;
	const { about, owedByUs, owedByThem, next, canUndo } = data.brief;
	const citations = (line: BriefLine) => line.citations.flatMap((id) => {
		const index = messages.findIndex((candidate) => candidate.id === id);
		if (index < 0) return [];
		const name = firstName(messages[index]!.sender);
		return <button
			key={id}
			type="button"
			onClick={() => onCite(id)}
			aria-label={`Go to message ${index + 1} from ${name}`}
			className="ms-1 inline-block whitespace-nowrap rounded-sm px-1 text-xs font-medium text-ai underline decoration-ai/50 underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
		>
			<bdi dir="auto">{name}</bdi> <bdi dir="ltr">· {index + 1}</bdi>
		</button>;
	});
	const line = (entry: BriefLine) => <p dir={lineDir(entry.text)} className="min-w-0 break-words">{sentences(entry.text)}{citations(entry)}</p>;
	return (
		<AiSurface
			title="Brief"
			className={card}
			action={<>
				{canUndo && <Button type="button" size="sm" variant="ghost" aria-label="Undo Brief correction" onClick={() => applyEdit(null)} disabled={change.isPending}>Undo</Button>}
				<Button type="button" size="sm" variant="ghost" onClick={() => setFixing(true)} className="text-ai" disabled={change.isPending}>Fix Brief</Button>
			</>}
		>
			<div className="grid gap-1 pb-1">
				{line(about)}
				{(owedByUs || owedByThem) && <div className="grid gap-1 sm:grid-cols-2">
					{owedByUs && <div className="min-w-0"><span className="text-xs font-medium text-kumo-subtle">Our side</span>{line(owedByUs)}</div>}
					{owedByThem && <div className="min-w-0"><span className="text-xs font-medium text-kumo-subtle">Their side</span>{line(owedByThem)}</div>}
				</div>}
				{next && <p dir={lineDir(next.text)} className="min-w-0 break-words">
					<button type="button" onClick={onNextStep} className="rounded-sm text-start font-medium text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
						{sentences(next.text)} <ArrowRightIcon size={12} aria-hidden="true" className="inline rtl:-scale-x-100" />
					</button>
					{citations(next)}
				</p>}
			</div>
			{change.isError && !fixing && <p role="alert" className="text-sm text-kumo-danger">Couldn't update the Brief. Try again.</p>}
			<Sheet open={fixing} onOpenChange={setFixing} title="Fix Brief">
				{fixing && <BriefCorrection brief={data.brief} saving={change.isPending} failed={change.isError}
					onSave={applyEdit} onClose={() => setFixing(false)} />}
			</Sheet>
		</AiSurface>
	);
}

function BriefCorrection({ brief, saving, failed, onSave, onClose }: {
	brief: BriefContent; saving: boolean; failed: boolean; onSave(edits: BriefEdits): void; onClose(): void;
}) {
	const [edits, setEdits] = useState<BriefEdits>({});
	const sections = [["about", "Summary"], ["owedByUs", "Our side"], ["owedByThem", "Their side"], ["next", "Next step"]] as const;
	const changes = Object.fromEntries(sections.flatMap(([key]) =>
		edits[key]?.trim() !== undefined && edits[key]?.trim() !== brief[key]?.text ? [[key, edits[key]!.trim()]] : []));
	const canSave = Object.keys(changes).length > 0 && changes.about !== "";
	return <form className="grid gap-3 p-2" onSubmit={(event) => {
		event.preventDefault();
		if (canSave) onSave(changes);
	}}>
		{sections.map(([key, label]) => brief[key] && <Textarea key={key} label={label} aria-label={label} maxLength={400}
			value={edits[key] ?? brief[key].text} onChange={(event) => setEdits((current) => ({ ...current, [key]: event.target.value }))}
			rows={2} dir="auto" className="max-sm:text-base" />)}
		{failed && <p role="alert" className="text-sm text-kumo-danger">Couldn't update the Brief. Try again.</p>}
		<div className="flex justify-end gap-2">
			<Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
			<Button type="submit" size="sm" variant="primary" loading={saving} disabled={!canSave || saving}>Save</Button>
		</div>
	</form>;
}
