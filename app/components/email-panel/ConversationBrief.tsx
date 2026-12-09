import { Button, Input } from "@cloudflare/kumo";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { AiSurface } from "~/components/ui/AiSurface";
import { Sheet } from "~/components/ui/Sheet";
import { useNotice } from "~/components/ui/notice";
import { isolateLtrRuns } from "~/lib/bidi";
import { useConversationBrief, useCorrectBrief, type BriefLine } from "~/queries/ai";
import { firstName } from "./conversation-facts";

type Cited = { id: string; sender: string };

export default function ConversationBrief({ mailboxId, conversationId, latestMessageId, messages, onCite, onNextStep }: {
	mailboxId: string;
	conversationId: string;
	latestMessageId: string;
	messages: Cited[];
	onCite(messageId: string): void;
	onNextStep(): void;
}) {
	const { data, isPending, isError, refetch } = useConversationBrief(mailboxId, conversationId, latestMessageId);
	const [fixing, setFixing] = useState(false);
	const slot = "mx-4 mt-3 h-44 overflow-y-auto md:mx-6 md:h-36";
	if (data?.state === "not_needed") return null;
	if (data?.state !== "ready") return <AiSurface title="Brief" className={slot}>
		{isPending ? <p role="status">Reading the conversation…</p> : isError
			? <Button type="button" variant="ghost" size="sm" onClick={() => void refetch()}>Retry Brief</Button>
			: data?.message}
	</AiSurface>;
	const { about, owedByUs, owedByThem, next } = data.brief;
	const citations = (line: BriefLine) => line.citations.flatMap((id) => {
		const index = messages.findIndex((candidate) => candidate.id === id);
		if (index < 0) return [];
		const name = firstName(messages[index]!.sender);
		return <button
			key={id}
			type="button"
			onClick={() => onCite(id)}
			aria-label={`Go to message ${index + 1} from ${name}`}
			className="ms-1 inline rounded-sm px-1 text-xs font-medium text-ai underline decoration-ai/50 underline-offset-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
		>
			<bdi>{name} · {index + 1}</bdi>
		</button>;
	});
	const line = (entry: BriefLine) => <p dir="auto" className="min-w-0 break-words">{isolateLtrRuns(entry.text)}{citations(entry)}</p>;
	return (
		<AiSurface
			title="Brief"
			className={slot}
			action={<Button type="button" size="sm" variant="ghost" onClick={() => setFixing(true)} className="text-ai">Fix Brief</Button>}
		>
			<div className="grid gap-1">
				{line(about)}
				{(owedByUs || owedByThem) && <div className="grid gap-1 sm:grid-cols-2">
					{owedByUs && <div className="min-w-0"><span className="text-xs font-medium text-kumo-subtle">Our side</span>{line(owedByUs)}</div>}
					{owedByThem && <div className="min-w-0"><span className="text-xs font-medium text-kumo-subtle">Their side</span>{line(owedByThem)}</div>}
				</div>}
				{next && <p dir="auto" className="min-w-0 break-words">
					<button type="button" dir="auto" onClick={onNextStep} className="rounded-sm text-start font-medium text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
						{isolateLtrRuns(next.text)} <ArrowRightIcon size={12} aria-hidden="true" className="inline rtl:-scale-x-100" />
					</button>
					{citations(next)}
				</p>}
			</div>
			<Sheet open={fixing} onOpenChange={setFixing} title="Fix Brief">
				{fixing && <BriefCorrection mailboxId={mailboxId} conversationId={conversationId} onClose={() => setFixing(false)} />}
			</Sheet>
		</AiSurface>
	);
}

function BriefCorrection({ mailboxId, conversationId, onClose }: { mailboxId: string; conversationId: string; onClose(): void }) {
	const [correction, setCorrection] = useState("");
	const correct = useCorrectBrief();
	const notice = useNotice();
	return <form className="grid gap-3 p-2" onSubmit={(event) => {
		event.preventDefault();
		if (!correction.trim()) return;
		correct.mutate({ mailboxId, conversationId, correction: correction.trim() }, {
			onSuccess: () => { notice.done("Brief correction saved."); onClose(); },
		});
	}}>
		<Input label="What should the Brief say?" maxLength={900} value={correction} onChange={(event) => setCorrection(event.target.value)} dir="auto" className="max-sm:text-base" />
		{correct.isError && <p role="alert" className="text-sm text-kumo-danger">Something went wrong. Please try again.</p>}
		<div className="flex justify-end gap-2">
			<Button type="button" size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
			<Button type="submit" size="sm" variant="primary" loading={correct.isPending} disabled={!correction.trim() || correct.isPending}>Save</Button>
		</div>
	</form>;
}
