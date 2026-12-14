import { Badge } from "@cloudflare/kumo";
import type { QuizReview } from "../../../shared/quiz.ts";
import { BidiText } from "~/components/ui/BidiText";
import { scorePoints } from "./quiz-score";
import { localize, quizCopy, type QuizLanguage } from "./quiz-copy";

export function QuizReviewRows({ questions, language = "en" }: { questions: QuizReview[]; language?: QuizLanguage }) {
	const copy = quizCopy[language];
	return <ol className="divide-y divide-kumo-line">
		{questions.map((q, index) => {
			const verdict = q.award == null ? null : q.award >= q.points ? copy.right : q.award > 0 ? copy.partial : copy.wrong;
			const title = localize(q.title, language);
			return <li key={q.id} className="grid gap-3 py-5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 className="font-semibold"><bdi>{index + 1}.</bdi> <BidiText text={title || localize(q.prompt, language)} /></h3>
					{verdict && <Badge variant={q.award === q.points ? "success" : q.award ? "secondary" : "destructive"}>
						<span>{verdict} · <bdi dir="ltr">{scorePoints(q.award ?? 0)}/{scorePoints(q.points)}</bdi></span>
					</Badge>}
				</div>
				{title && <BidiText block text={localize(q.prompt, language)} className="text-sm break-words" />}
				{q.type === "short"
					? <div className="grid gap-1">
						<p className="text-xs font-medium text-kumo-subtle">{copy.answer}</p>
						<BidiText block text={q.answer.text || copy.notAnswered} className="break-words" />
					</div>
					: <ul className="grid gap-1">
						{q.options.map((option) => {
							const correct = q.correct.includes(option.id);
							const alternative = q.alsoAccepted.includes(option.id);
							const selected = q.answer.selected.includes(option.id);
							return <li key={option.id} className={`grid gap-1 rounded-md px-2 py-1.5 sm:flex sm:items-baseline sm:justify-between sm:gap-3 ${selected ? "bg-kumo-fill" : ""}`}>
								<BidiText block text={localize(option, language)} className="min-w-0 break-words" />
								{(selected || correct || alternative) && <span className="shrink-0 text-xs text-kumo-strong">
									{[selected && copy.picked, correct && copy.correct, alternative && copy.alsoCorrect].filter(Boolean).join(" · ")}
								</span>}
							</li>;
						})}
					</ul>}
				{localize(q.explanation, language) && <div className="grid gap-1 text-sm"><strong>{copy.why}</strong><BidiText block text={localize(q.explanation, language)} className="break-words" /></div>}
				{q.note && <div className="grid gap-1 text-sm"><strong>{copy.note}</strong><BidiText block text={q.note} className="break-words" /></div>}
			</li>;
		})}
	</ol>;
}
