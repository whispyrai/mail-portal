import { Badge, Button, Popover, Textarea, useKumoToastManager } from "@cloudflare/kumo";
import { ClipboardTextIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import type { QuizAdminDetail, QuizAdminSummary, QuizInsight, QuizMark, QuizPerson } from "../../../shared/quiz";
import { PageTabs } from "~/components/global/MailPage";
import { BackButton } from "~/components/ui/BackButton";
import { BidiText } from "~/components/ui/BidiText";
import { useConfirm } from "~/components/ui/Confirm";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { Initials } from "~/components/ui/PersonChip";
import { RecordTable } from "~/components/ui/RecordTable";
import { Sheet } from "~/components/ui/Sheet";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { failureReason } from "~/components/ui/notice";
import { teamQuizPath } from "~/lib/mail-path";
import { adminQuizKey, quizApi, quizListKey } from "~/queries/quizzes";
import { scorePoints, scoreSummary } from "./quiz-score";
import { QuizReviewRows } from "./QuizReviewRows";

const statusNames = { draft: "Draft", open: "Open", closed: "Closed" };
const actionFor = { draft: "open", open: "close", closed: "release" };
const labels = { open: "Open quiz", close: "Close quiz", release: "Release results" };
const confirmations = {
	open: { title: "Open Quiz?", description: "Teammates can start taking the quiz as soon as it opens.", success: "Quiz opened" },
	close: { title: "Close Quiz?", description: "Anyone still taking it will stop here. Submitted answers stay available for marking.", success: "Quiz closed" },
	release: { title: "Release Results?", description: "Everyone who submitted can see their score, the right answers, and your notes.", success: "Results released" },
};

function useQuizRefresh(id: string) {
	const cache = useQueryClient();
	return () => {
		void cache.invalidateQueries({ queryKey: adminQuizKey });
		void cache.invalidateQueries({ queryKey: quizListKey });
		void cache.invalidateQueries({ queryKey: ["quiz", id] });
	};
}

function StatusAction({ quiz }: { quiz: QuizAdminSummary }) {
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const refresh = useQuizRefresh(quiz.id);
	if (quiz.released) return <span className="text-sm text-kumo-subtle">Results released</span>;
	const change = actionFor[quiz.status] as keyof typeof labels;
	if (change === "release" && quiz.toMark) return <Link to={teamQuizPath(quiz.id) + "?view=to-mark"} className="text-sm font-medium underline">Mark {quiz.toMark} {quiz.toMark === 1 ? "answer" : "answers"}</Link>;
	return <Button variant="secondary" size="sm" onClick={() => ask({
		...confirmations[change], confirmLabel: labels[change],
		action: async () => {
			await quizApi.status(quiz.id, change);
			refresh();
			toast.add({ title: confirmations[change].success });
		},
	})}>{labels[change]}</Button>;
}

const titleClass = "font-medium hover:underline focus-visible:outline-2 focus-visible:outline-kumo-ring";
function Submissions({ quiz }: { quiz: QuizAdminSummary }) {
	return <Popover>
		<Popover.Trigger
			render={<Button variant="ghost" size="sm" className="px-0 tabular-nums" />}
			aria-label={`${quiz.submitted} of ${quiz.eligible.length} submitted. See who can take this quiz.`}>
			{quiz.submitted} of {quiz.eligible.length} submitted
		</Popover.Trigger>
		<Popover.Content align="start" className="max-w-72 p-3 text-sm">
			<p className="font-semibold">Eligible Teammates</p>
			<p className="mt-1 text-kumo-subtle">Active Members can take the quiz while it’s open.</p>
			{quiz.eligible.length > 0 && <ul className="mt-2 max-h-48 overflow-auto">
				{quiz.eligible.map((person) => <li key={person.email} className="py-1"><BidiText text={person.name} /></li>)}
			</ul>}
		</Popover.Content>
	</Popover>;
}

function QuizList() {
	const query = useQuery({ queryKey: adminQuizKey, queryFn: quizApi.list, refetchInterval: 12_000 });
	if (query.isError) return <ErrorState title="Quizzes Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows count={3} />;
	const quizzes = query.data.quizzes;
	if (!quizzes.length) return <EmptyState title="Quizzes Will Appear Here When They’re Ready" icon={<ClipboardTextIcon size={20} />} />;
	const columns = [
		{ label: "Quiz", render: (quiz: QuizAdminSummary) => <Link className={titleClass} to={teamQuizPath(quiz.id)}><BidiText text={quiz.title.en} /></Link> },
		{ label: "Status", width: "w-24", render: (quiz: QuizAdminSummary) => <Badge variant={quiz.status === "open" ? "success" : "secondary"}>{statusNames[quiz.status]}</Badge> },
		{ label: "Submissions", width: "w-36", render: (quiz: QuizAdminSummary) => <Submissions quiz={quiz} /> },
		{ label: "Action", width: "w-40", render: (quiz: QuizAdminSummary) => <StatusAction quiz={quiz} /> },
	];
	return <RecordTable label="Quizzes" rows={quizzes} rowKey={(row) => row.id} columns={columns} renderMobile={(row) => <div className="grid gap-2">
		{columns[0].render(row)}
		<div className="flex flex-wrap items-center gap-2 text-sm">{columns[1].render(row)}{columns[2].render(row)}</div>
		<div>{columns[3].render(row)}</div>
	</div>} />;
}

const personStatus = { not_started: "Not started", in_progress: "In progress", submitted: "Submitted", graded: "Marked" };
function People({ detail }: { detail: QuizAdminDetail }) {
	const { people, quiz } = detail;
	const columns = [
		{ label: "Person", render: (person: QuizPerson) => <div className="flex min-w-0 items-center gap-2">
			<Initials name={person.name} />
			<div className="min-w-0">
				{person.status !== "not_started"
					? <Link to={teamQuizPath(quiz.id, person.id)} className={titleClass}><BidiText text={person.name} /></Link>
					: <BidiText text={person.name} />}
				{person.name !== person.email && <bdi dir="ltr" className="block break-all text-xs text-kumo-subtle">{person.email}</bdi>}
			</div>
		</div> },
		{ label: "Status", width: "w-40", render: (person: QuizPerson) => <div>
			<span>{personStatus[person.status]}</span>
			{person.status === "in_progress" && <span className="block text-xs text-kumo-subtle">{person.answered} of {quiz.questionCount} answered</span>}
		</div> },
		{ label: "Score", width: "w-36", render: (person: QuizPerson) => person.score !== null && person.total !== null && <bdi dir="ltr" className="tabular-nums">{scoreSummary(person.score, person.total)}</bdi> },
		{ label: "Time Taken", width: "w-28", render: (person: QuizPerson) => person.durationMs !== null && <span className="tabular-nums">{person.durationMs < 60_000
			? `${Math.max(1, Math.round(person.durationMs / 1000))} sec` : `${Math.round(person.durationMs / 60_000)} min`}</span> },
	];
	return people.length ? <RecordTable label="Quiz participants" rows={people} rowKey={(row) => row.id} columns={columns}
		renderMobile={(row) => <div className="grid gap-2">{columns[0].render(row)}
			<div className="flex flex-wrap items-start gap-3 text-sm">{columns[1].render(row)}
				{row.score !== null && <span>Score {columns[2].render(row)}</span>}
				{row.durationMs !== null && <span>Time taken {columns[3].render(row)}</span>}
			</div>
		</div>} /> : <p className="text-sm text-kumo-subtle">Teammates will appear here when they join the team.</p>;
}

function MarkAnswer({ quiz, mark }: { quiz: QuizAdminSummary; mark: QuizMark }) {
	const cache = useQueryClient();
	const refresh = useQuizRefresh(quiz.id);
	const [points, setPoints] = useState<number | null>(null);
	const [note, setNote] = useState("");
	const save = useMutation({ mutationFn: async () => {
		if (points === null) return;
		await quizApi.mark(quiz.id, { questionId: mark.question.id, personId: mark.personId, points, note });
		const updated = await quizApi.detail(quiz.id);
		cache.setQueryData([...adminQuizKey, quiz.id], updated);
		refresh();
	} });
	const rubric = mark.rubric.en || mark.rubric.ar;
	const guidance = rubric.split(/\n(?=\s*[-•]\s)/).map((text) => text.trim()).filter(Boolean);
	const noteLabel = `Note to ${mark.firstName || "teammate"} (optional)`;
	return <div className="grid w-full max-w-3xl gap-4">
		<div className="grid gap-1">
			<BidiText as="h3" text={mark.question.title.en || mark.question.prompt.en} className="font-semibold" />
			{mark.question.title.en && <BidiText as="p" block text={mark.question.prompt.en} className="text-sm break-words" />}
		</div>
		{guidance.length > 0 && <div className="grid gap-1.5 text-sm">
			<h3 className="font-semibold">Rubric</h3>
			{guidance.length === 1 && !/^[-•]\s/.test(guidance[0])
				? <BidiText block text={guidance[0]} className="break-words" />
				: <ul className="grid list-disc gap-1.5 ps-4">{guidance.map((text, index) =>
					<li key={index}><BidiText block text={text.replace(/^[-•]\s+/, "")} className="break-words" /></li>)}</ul>}
		</div>}
		<div className="grid gap-1 border-s-2 border-kumo-line ps-3">
			<BidiText as="strong" text={mark.person} className="text-sm" />
			<BidiText block text={mark.answer || "Not answered"} className="w-fit max-w-full break-words" />
		</div>
		<fieldset className="flex min-w-0 flex-wrap gap-1 sm:gap-1.5" disabled={save.isPending}>
			<legend className="mb-2 text-sm font-medium">Score out of {scorePoints(mark.max)}</legend>
			{Array.from({ length: mark.max * 2 + 1 }, (_, step) => step / 2).map((score) =>
				<Button key={score} variant={points === score ? "primary" : "secondary"} aria-pressed={points === score}
					className="min-w-10 px-2 tabular-nums sm:px-3" onClick={() => setPoints(score)}>{scorePoints(score)}</Button>)}
		</fieldset>
		<Textarea label={noteLabel} aria-label={noteLabel} dir="auto" rows={3} maxLength={20_000} value={note} onValueChange={setNote} disabled={save.isPending} />
		{save.error && <p role="alert" className="text-sm text-kumo-danger">{failureReason(save.error)}</p>}
		<Button variant={points === null ? "secondary" : "primary"} className="w-full sm:w-fit" disabled={points === null || save.isPending} loading={save.isPending} onClick={() => save.mutate()}>Save and next{points === null && <span className="font-normal"> · Pick a score first</span>}</Button>
	</div>;
}

function Questions({ detail }: { detail: QuizAdminDetail }) {
	const { quiz, questions } = detail;
	const [picker, setPicker] = useState<QuizInsight | null>(null);
	const ask = useConfirm();
	const toast = useKumoToastManager();
	const refresh = useQuizRefresh(quiz.id);
	const choicesFor = (question: QuizInsight) => question.options.filter((option) =>
		!question.correct.includes(option.id) && !question.alsoAccepted.includes(option.id));
	const current = picker && questions.find((question) => question.id === picker.id);
	const columns = [
		{ label: "Question", render: (q: QuizInsight) => <span className="font-medium">{questions.indexOf(q) + 1}. <BidiText text={q.title.en || q.prompt.en || q.prompt.ar} /></span> },
		{ label: "Right", width: "w-24", render: (q: QuizInsight) => q.rightPercent !== null && <span className="tabular-nums">{q.rightPercent}% right</span> },
		{ label: "Most-Picked Wrong Answer", width: "w-[32%]", render: (q: QuizInsight) => q.wrongOption && <BidiText text={q.wrongOption.en || q.wrongOption.ar} /> },
		{ label: "Action", width: "w-32", render: (q: QuizInsight) =>
			!quiz.released && q.type !== "short" && choicesFor(q).length > 0 &&
				<Button variant="ghost" size="sm" onClick={() => setPicker(q)}>Also accept…</Button> },
	];
	return <>
		<RecordTable label="Questions" rows={questions} rowKey={(row) => row.id} columns={columns} renderMobile={(row) => <div className="grid min-w-0 gap-1.5 text-sm">
			<div className="flex items-start justify-between gap-2">
				<span className="min-w-0 break-words">{columns[0].render(row)}</span>
				<span className="shrink-0 text-kumo-subtle">{columns[1].render(row)}</span>
			</div>
			{row.wrongOption && <div className="text-kumo-subtle">Most-picked wrong answer <BidiText as="span" text={row.wrongOption.en || row.wrongOption.ar} className="block break-words text-kumo-default" /></div>}
			{columns[3].render(row)}
		</div>} />
		{current && !quiz.released && <Sheet open onOpenChange={(open) => { if (!open) setPicker(null); }} title="Also Accept an Option">
			<p className="px-2 py-2 text-sm text-kumo-subtle"><BidiText text={current.prompt.en || current.prompt.ar} /></p>
			<ul className="divide-y divide-kumo-line">
				{choicesFor(current).map((option) => <li key={option.id}>
					<Button variant="ghost" className="h-auto w-full justify-start whitespace-normal py-2 text-start" onClick={() => {
						const attemptCount = current.picks[option.id] ?? 0;
						setPicker(null);
						ask({
							title: "Also Accept This Option?",
							description: `“${option.en || option.ar}” will count as an accepted answer. ${attemptCount} submitted ${attemptCount === 1 ? "attempt" : "attempts"} will be rescored.`,
							confirmLabel: "Accept and rescore",
							action: async () => {
								await quizApi.accept(quiz.id, current.id, option.id, attemptCount);
								refresh();
								toast.add({ title: "Option accepted" });
							},
						});
					}}><BidiText text={option.en || option.ar} /></Button>
				</li>)}
			</ul>
		</Sheet>}
	</>;
}

function PersonAnswers({ quizId, personId, person }: { quizId: string; personId: string; person: QuizPerson | undefined }) {
	const navigate = useNavigate();
	const query = useQuery({ queryKey: [...adminQuizKey, quizId, personId], queryFn: () => quizApi.person(quizId, personId) });
	return <>
		<div className="flex min-w-0 items-center gap-2 border-b border-kumo-line pb-3">
			<BackButton label="Back to quiz" onClick={() => navigate(teamQuizPath(quizId))} />
			{person && <BidiText as="h2" text={person.name} className="min-w-0 flex-1 text-xl font-semibold" />}
			{person?.score != null && person.total !== null && <Badge variant="secondary">{scoreSummary(person.score, person.total)}</Badge>}
		</div>
		{query.isError ? <ErrorState title="Answers Could Not Load" onRetry={() => void query.refetch()} />
			: !query.data ? <SkeletonRows count={4} /> : <QuizReviewRows questions={query.data.questions} />}
	</>;
}

function QuizDetail({ quizId, personId }: { quizId: string; personId?: string }) {
	const navigate = useNavigate();
	const [search, setSearch] = useSearchParams();
	const view = search.get("view");
	const active = view === "to-mark" || view === "questions" ? view : "people";
	const query = useQuery({ queryKey: [...adminQuizKey, quizId], queryFn: () => quizApi.detail(quizId),
		refetchInterval: (entry) => entry.state.data?.quiz.status === "open" ? 5_000 : false });
	if (query.isError) return <ErrorState title="Quiz Could Not Load" onRetry={() => void query.refetch()} />;
	if (!query.data) return <SkeletonRows count={4} />;
	const detail = query.data;
	if (personId) return <PersonAnswers quizId={quizId} personId={personId} person={detail.people.find((person) => person.id === personId)} />;
	return <div className="grid gap-3">
		<div className="flex min-w-0 flex-wrap items-center gap-2">
			<BackButton label="Back to Quizzes" onClick={() => navigate(teamQuizPath())} />
			<BidiText as="h2" text={detail.quiz.title.en} className="min-w-0 flex-1 basis-40 text-xl font-semibold" />
			{!(active === "to-mark" && detail.quiz.status === "closed" && detail.quiz.toMark > 0) && <StatusAction quiz={detail.quiz} />}
		</div>
		<div className="@container border-b border-kumo-line">
			<PageTabs active={active} onTab={(next) => setSearch(next === "people" ? {} : { view: next })}
				tabs={[
					{ value: "people", label: "People" },
					{ value: "to-mark", label: `To Mark (${detail.quiz.toMark})` },
					{ value: "questions", label: "Questions" },
				]} />
		</div>
		{active === "people" ? <People detail={detail} /> : active === "questions" ? <Questions detail={detail} /> :
			detail.toMark ? <MarkAnswer key={`${detail.toMark.personId}:${detail.toMark.question.id}`} quiz={detail.quiz} mark={detail.toMark} /> :
				<EmptyState title="You’re Caught Up" description="Submitted short answers will appear here." icon={<ClipboardTextIcon size={20} />} />}
	</div>;
}

export function AdminQuizzes({ quizId, personId }: { quizId?: string; personId?: string }) {
	return quizId ? <QuizDetail quizId={quizId} personId={personId} /> : <QuizList />;
}
