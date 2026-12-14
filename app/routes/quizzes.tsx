import { Badge, Button, buttonVariants, Checkbox, Radio, Surface, Textarea } from "@cloudflare/kumo";
import { CheckCircleIcon, ClipboardTextIcon } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, redirect, useNavigate, useParams, type LoaderFunctionArgs } from "react-router";
import type { AvailableQuiz, QuizAnswer, QuizSession } from "../../shared/quiz";
import { quizFeatureOn } from "../../workers/lib/features";
import { MailPage } from "~/components/global/MailPage";
import { localize, quizCopy, type QuizLanguage } from "~/components/quizzes/quiz-copy";
import { scoreSummary } from "~/components/quizzes/quiz-score";
import { BackButton } from "~/components/ui/BackButton";
import { QuizReviewRows } from "~/components/quizzes/QuizReviewRows";
import { BidiText } from "~/components/ui/BidiText";
import { useConfirm } from "~/components/ui/Confirm";
import { EmptyState } from "~/components/ui/EmptyState";
import { ErrorState } from "~/components/ui/ErrorState";
import { SkeletonRows } from "~/components/ui/SkeletonRows";
import { failureReason } from "~/components/ui/notice";
import { quizPath } from "~/lib/mail-path";
import { quizAnswerUrl, quizApi, quizListKey, quizSessionKey, useAvailableQuizzes } from "~/queries/quizzes";

export function loader({ context }: LoaderFunctionArgs) {
	if (!quizFeatureOn(context.cloudflare.env)) throw new Response(null, { status: 404 });
	if (context.session?.role === "ADMIN") throw redirect("/team/quizzes");
	return null;
}

const languageTabs = [{ value: "en", label: <span lang="en">EN</span> }, { value: "ar", label: <span lang="ar">عربي</span> }];
const answerBlank: QuizAnswer = { selected: [], text: "" };
const answered = (answer: QuizAnswer | undefined) => Boolean(answer && (answer.selected.length || answer.text.trim()));
const optionsRow = "w-full rounded-md px-2.5 py-3 text-start hover:bg-kumo-tint has-[[data-checked]]:bg-kumo-fill";

function QuizCard({ item, language }: { item: AvailableQuiz; language: QuizLanguage }) {
	const copy = quizCopy[language];
	const navigate = useNavigate();
	const cache = useQueryClient();
	const start = useMutation({ mutationFn: async () => {
		await quizApi.start(item.id);
		cache.removeQueries({ queryKey: quizSessionKey(item.id), exact: true });
		void cache.invalidateQueries({ queryKey: quizListKey });
		void navigate(quizPath(item.id));
	} });
	const label = { ready: copy.start, in_progress: copy.resume, submitted: copy.view, released: copy.result }[item.status];
	return <Surface as="article" className="grid gap-3 rounded-lg border border-kumo-line p-4 sm:p-5">
		<BidiText as="h2" text={localize(item.title, language)} className="text-lg font-semibold" />
		<p className="text-sm text-kumo-subtle">{item.questionCount} {copy.questions} · {copy.minutes.replace("{n}", String(item.minutes))}</p>
		{start.error && <p role="alert" className="text-sm text-kumo-danger">{failureReason(start.error)}</p>}
		{item.status === "ready" ? <Button variant="primary" loading={start.isPending} className="w-full sm:w-fit" onClick={() => start.mutate()}>{label}</Button>
			: <Link to={quizPath(item.id)} className={`${buttonVariants({ variant: item.status === "in_progress" ? "primary" : "secondary" })} w-full justify-center sm:w-fit`}>{label}</Link>}
	</Surface>;
}

function TakeQuiz({ session, language, refresh }: {
	session: Extract<QuizSession, { state: "taking" }>;
	language: QuizLanguage;
	refresh(): Promise<void>;
}) {
	const copy = quizCopy[language];
	const ask = useConfirm();
	const { quiz, questions } = session;
	const [answers, setAnswers] = useState(session.answers);
	const [position, setPosition] = useState(() => {
		const first = questions.findIndex((question) => !answered(session.answers[question.id]));
		return first < 0 ? questions.length : first;
	});
	const [fromReview, setFromReview] = useState(false);
	const pending = useRef(new Map<string, QuizAnswer>());
	const chain = useRef(Promise.resolve());
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const heading = useRef<HTMLDivElement>(null);
	const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
	const flush = () => {
		if (timer.current) clearTimeout(timer.current);
		const next = chain.current.catch(() => undefined).then(async () => {
			for (const [question, answer] of pending.current) {
				await quizApi.save(quiz.id, question, answer);
				if (pending.current.get(question) === answer) pending.current.delete(question);
			}
			setSaveStatus(pending.current.size ? "saving" : "saved");
		});
		chain.current = next;
		void next.catch(() => setSaveStatus("failed"));
		return next;
	};
	const edit = (question: string, answer: QuizAnswer, typing = false) => {
		setAnswers((current) => ({ ...current, [question]: answer }));
		pending.current.set(question, answer);
		setSaveStatus("saving");
		if (timer.current) clearTimeout(timer.current);
		if (typing) timer.current = setTimeout(() => { void flush(); }, 260);
		else void flush();
	};
	useEffect(() => {
		const saveBeforeLeaving = () => {
			if (timer.current) clearTimeout(timer.current);
			for (const [question, answer] of pending.current) {
				void fetch(quizAnswerUrl(quiz.id, question), {
					method: "PUT", keepalive: true, credentials: "same-origin",
					headers: { "content-type": "application/json" }, body: JSON.stringify(answer),
				}).catch(() => undefined);
			}
		};
		addEventListener("pagehide", saveBeforeLeaving);
		return () => {
			saveBeforeLeaving();
			removeEventListener("pagehide", saveBeforeLeaving);
		};
	}, [quiz.id]);
	const move = async (target: number, returnToReview = false) => {
		try {
			await flush();
			setPosition(target);
			setFromReview(returnToReview);
			requestAnimationFrame(() => { heading.current?.focus(); heading.current?.scrollIntoView({ block: "nearest" }); });
		} catch {
			setSaveStatus("failed");
		}
	};
	const submit = () => ask({
		title: copy.submitTitle, description: copy.submitDescription, confirmLabel: copy.submit,
		cancelLabel: copy.cancel, dir: language === "ar" ? "rtl" : "ltr",
		action: async () => { await flush(); await quizApi.submit(quiz.id); await refresh(); },
	});
	const q = questions[position];
	const current = q ? answers[q.id] ?? answerBlank : answerBlank;
	const progress = language === "ar"
		? `${Math.min(position + 1, questions.length)} من ${questions.length}`
		: `${Math.min(position + 1, questions.length)} of ${questions.length}`;
	return <div className="flex min-h-[min(34rem,70dvh)] flex-col">
		<div className="sticky top-0 z-10 grid gap-2 bg-kumo-base pb-3 pt-2">
			<div className="flex min-h-7 flex-wrap items-center justify-between gap-1 text-sm text-kumo-strong">
				<bdi>{progress}</bdi>
				<div className="flex items-center gap-1" role="status">
					{saveStatus === "saving" ? copy.saving : saveStatus === "saved" ? copy.saved : saveStatus === "failed" && <>
						<span className="text-kumo-danger">{copy.saveError}</span>
						<Button variant="ghost" size="sm" onClick={() => void flush()}>{copy.retrySave}</Button>
					</>}
				</div>
			</div>
			<progress aria-label={progress} value={Math.min(position + 1, questions.length)} max={questions.length || 1}
				className="h-1 w-full overflow-hidden rounded-full bg-kumo-fill accent-kumo-brand [&::-webkit-progress-bar]:bg-kumo-fill [&::-webkit-progress-value]:bg-kumo-brand" />
		</div>
		<div ref={heading} tabIndex={-1} className="flex-1 scroll-mt-20 pt-4 outline-none">
			{q ? <div className="grid gap-4">
				{localize(q.title, language) && <BidiText as="h2" text={localize(q.title, language)} className="text-sm font-semibold text-kumo-subtle" />}
				<BidiText as="div" block text={localize(q.prompt, language)} className="text-xl font-semibold leading-relaxed break-words sm:text-2xl" />
				{q.type === "short" ? <Textarea key={q.id} label={copy.answer} aria-label={copy.answer} dir="auto" rows={6} maxLength={20_000}
					className="text-base" value={current.text} onValueChange={(value) => edit(q.id, { selected: [], text: value }, true)} onBlur={() => { if (pending.current.size) void flush(); }} />
					: q.type === "multi" ? <Checkbox.Group key={q.id} legend={copy.pickAll} value={current.selected}
						onValueChange={(selected) => edit(q.id, { text: "", selected })}>
						{q.options.map((option) => <Checkbox.Item key={option.id} value={option.id}
							label={localize(option, language)} className={optionsRow} />)}
					</Checkbox.Group> : <Radio.Group key={q.id} legend={copy.pickOne} value={current.selected[0] ?? ""}
						onValueChange={(value) => edit(q.id, { text: "", selected: [value] })}>
						{q.options.map((option) => <Radio.Item key={option.id} value={option.id} label={localize(option, language)} className={optionsRow} />)}
					</Radio.Group>}
			</div> : <section>
				<h2 className="mb-2 text-xl font-semibold">{copy.review}</h2>
				<ol className="divide-y divide-kumo-line">
					{questions.map((question, index) => <li key={question.id}>
						<Button variant="ghost" onClick={() => void move(index, true)} className="h-auto w-full justify-start whitespace-normal py-3 text-start">
							<div className="grid min-w-0 gap-1">
								<span className="font-semibold">{index + 1}. <BidiText text={localize(question.title, language) || localize(question.prompt, language)} /></span>
								{localize(question.title, language) && <BidiText block text={localize(question.prompt, language)} className="font-normal break-words" />}
								{question.options.filter((option) => answers[question.id]?.selected.includes(option.id)).map((option) =>
									<BidiText key={option.id} block text={localize(option, language)} className="font-normal break-words" />)}
								{(!answered(answers[question.id]) || question.type === "short") &&
									<BidiText block text={answers[question.id]?.text.trim() || copy.notAnswered} className="font-normal break-words text-kumo-subtle" />}
							</div>
						</Button>
					</li>)}
				</ol>
			</section>}
		</div>
		<div className="sticky bottom-0 z-10 mt-6 grid grid-cols-2 gap-3 border-t border-kumo-line bg-kumo-base py-3 sm:flex sm:justify-end">
			{position > 0 && !fromReview && <Button variant="secondary" className="w-full justify-center sm:w-auto" onClick={() => void move(position - 1)}>{copy.back}</Button>}
			<Button variant="primary" className={`${position > 0 && !fromReview ? "col-start-2" : "col-span-2"} w-full justify-center sm:w-auto`} onClick={() => q ? void move(fromReview ? questions.length : position + 1) : submit()}>
				{!q ? copy.submit : fromReview || position === questions.length - 1 ? copy.check : copy.next}
			</Button>
		</div>
	</div>;
}

export default function Quizzes() {
	const { quizId } = useParams();
	const [language, setLanguage] = useState<QuizLanguage>("en");
	useEffect(() => { setLanguage(navigator.language.toLowerCase().startsWith("ar") ? "ar" : "en"); }, []);
	const copy = quizCopy[language];
	const navigate = useNavigate();
	const cache = useQueryClient();
	const list = useAvailableQuizzes();
	const detail = useQuery({
		queryKey: quizSessionKey(quizId ?? ""), queryFn: () => quizApi.session(quizId!), enabled: Boolean(quizId),
		refetchOnWindowFocus: false, refetchInterval: (query) => query.state.data?.state === "submitted" ? 10_000 : false,
	});
	const session = detail.data;
	const refresh = async () => {
		cache.setQueryData(quizSessionKey(quizId!), await quizApi.session(quizId!));
		void cache.invalidateQueries({ queryKey: quizListKey });
	};
	const start = useMutation({ mutationFn: async () => { await quizApi.start(quizId!); await refresh(); } });
	const title = quizId && session ? localize(session.quiz.title, language) : copy.quizzes;
	return <MailPage title={title} compactTabs headerDir={language === "ar" ? "rtl" : "ltr"} titleContent={
		<span dir={language === "ar" ? "rtl" : "ltr"} className="flex min-w-0 items-center gap-1 text-start">
			{quizId && <BackButton label={language === "ar" ? "ارجع للاختبارات" : "Back to Quizzes"} onClick={() => navigate(quizPath())} />}
			<span className="grid min-w-0 items-center">
				<BidiText as="span" text={title} className="col-start-1 row-start-1" />
				{session && <span aria-hidden="true" className="invisible col-start-1 row-start-1">{localize(session.quiz.title, language === "ar" ? "en" : "ar")}</span>}
			</span>
		</span>}
		tabs={languageTabs} active={language} onTab={(next) => setLanguage(next === "ar" ? "ar" : "en")}>
		<div lang={language === "ar" ? "ar-EG" : "en"} dir={language === "ar" ? "rtl" : "ltr"} className="mx-auto w-full max-w-3xl px-4 py-4 text-start md:px-6">
			{(quizId ? detail.isError : list.isError) ? <ErrorState title={copy.cannotLoad}
				onRetry={() => void (quizId ? detail.refetch() : list.refetch())} /> :
				(quizId ? detail.isPending : list.isPending) ? <SkeletonRows count={4} /> :
					!quizId ? (list.data?.quizzes.length
						? <div className="grid gap-3">{list.data.quizzes.map((item) => <QuizCard key={item.id} item={item} language={language} />)}</div>
						: <EmptyState title={copy.noQuizzes} icon={<ClipboardTextIcon size={20} />} />)
					: session?.state === "taking" ? <TakeQuiz key={quizId} session={session} language={language} refresh={refresh} />
						: session?.state === "released" ? <>
							<div className="grid gap-1 border-b border-kumo-line pb-4">
								<h2 className="text-sm font-medium text-kumo-subtle">{copy.score}</h2>
								<p dir="ltr" className="w-fit text-3xl font-semibold tabular-nums">{scoreSummary(session.score, session.total)}</p>
							</div>
							<h2 className="mt-4 text-lg font-semibold">{copy.reviewResult}</h2>
							<QuizReviewRows questions={session.questions} language={language} />
						</> : session?.state === "submitted"
							? <EmptyState role="status" title={copy.pending} icon={<CheckCircleIcon size={20} />} />
							: session?.state === "paused" ? <EmptyState title={copy.closed} icon={<ClipboardTextIcon size={20} />} />
								: session && <div className="grid gap-3">
									<Badge variant="secondary" className="w-fit">{session.quiz.questionCount} {copy.questions} · {copy.minutes.replace("{n}", String(session.quiz.minutes))}</Badge>
									{start.isError && <p role="alert" className="text-sm text-kumo-danger">{failureReason(start.error)}</p>}
									<Button variant="primary" loading={start.isPending} disabled={start.isPending} className="w-full sm:w-fit" onClick={() => start.mutate()}>{copy.start}</Button>
								</div>}
		</div>
	</MailPage>;
}
