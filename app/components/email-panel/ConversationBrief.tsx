import { Button, Input } from "@cloudflare/kumo";
import { ArrowRightIcon } from "@phosphor-icons/react";
import { useState } from "react";
import { AiSurface } from "~/components/ui/AiSurface";
import { useNotice } from "~/components/ui/notice";
import { isolateLtrRuns } from "~/lib/bidi";
import { useConversationBrief, useCorrectBrief, type BriefLine } from "~/queries/ai";
import { firstName } from "./conversation-facts";

type Cited = { id: string; sender: string };

/**
 * The AI brief at the top of a conversation: what it is about, what is owed and by whom, the next step.
 * It appears only once it is ready; a brief that is not needed, held or missing renders nothing (law 8.7).
 */
export default function ConversationBrief({ mailboxId, conversationId, latestMessageId, messages, onCite, onNextStep }: {
	mailboxId: string;
	conversationId: string;
	latestMessageId: string;
	messages: Cited[];
	onCite(messageId: string): void;
	onNextStep(): void;
}) {
	const { data } = useConversationBrief(mailboxId, conversationId, latestMessageId);
	const [fixing, setFixing] = useState(false);
	if (data?.state !== "ready") return null;
	const { about, owed, next } = data.brief;
	const citations = (line: BriefLine) =>
		line.citations.flatMap((id) => {
			const message = messages.find((candidate) => candidate.id === id);
			if (!message) return [];
			const name = firstName(message.sender);
			return [
				<button
					key={id}
					type="button"
					onClick={() => onCite(id)}
					aria-label={`Go to ${name}'s message`}
					className="ms-1 rounded-sm px-1 text-xs font-medium text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring"
				>
					{name}
				</button>,
			];
		});
	return (
		<AiSurface
			title="Brief"
			className="mx-4 mt-3 md:mx-6"
			action={!fixing && (
				<button type="button" onClick={() => setFixing(true)} className="rounded-sm px-1 text-xs font-medium text-kumo-subtle hover:text-ai focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
					Fix Brief
				</button>
			)}
		>
			<p>{isolateLtrRuns(about.text)}{citations(about)}</p>
			{owed.text && <p>{isolateLtrRuns(owed.text)}{citations(owed)}</p>}
			{next.text && (
				<p>
					<button type="button" onClick={onNextStep} className="inline-flex items-baseline gap-1 rounded-sm text-start font-medium text-ai hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring">
						{isolateLtrRuns(next.text)}
						<ArrowRightIcon size={12} aria-hidden="true" className="shrink-0 self-center rtl:-scale-x-100" />
					</button>
					{citations(next)}
				</p>
			)}
			{fixing && <BriefCorrection mailboxId={mailboxId} conversationId={conversationId} onClose={() => setFixing(false)} />}
		</AiSurface>
	);
}

function BriefCorrection({ mailboxId, conversationId, onClose }: { mailboxId: string; conversationId: string; onClose(): void }) {
	const [correction, setCorrection] = useState("");
	const correct = useCorrectBrief();
	const notice = useNotice();
	const save = () =>
		correct.mutate(
			{ mailboxId, conversationId, correction: correction.trim() },
			{
				onSuccess: () => {
					notice.done("Thanks. The next brief uses your correction.");
					onClose();
				},
				onError: (error) => notice.failed("Couldn't save the correction", error, save),
			},
		);
	return (
		<form
			className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center"
			onSubmit={(event) => {
				event.preventDefault();
				if (correction.trim()) save();
			}}
		>
			<Input
				aria-label="What the brief got wrong"
				placeholder="What should it say?"
				value={correction}
				onChange={(event) => setCorrection(event.target.value)}
				dir="auto"
				className="min-w-0 flex-1 max-sm:text-base"
				autoFocus
			/>
			<div className="flex gap-2">
				<Button type="button" size="sm" variant="ghost" onClick={onClose} className="max-sm:flex-1">Cancel</Button>
				<Button type="submit" size="sm" variant="primary" loading={correct.isPending} disabled={!correction.trim() || correct.isPending} className="max-sm:flex-1">
					Save
				</Button>
			</div>
		</form>
	);
}
