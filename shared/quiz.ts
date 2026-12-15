export type QuizStatus = "draft" | "open" | "closed";
export type AttemptStatus = "in_progress" | "submitted" | "graded";
export type QuizText = { en: string; ar: string };
export type QuizOption = QuizText & { id: string };
export type QuizAnswer = { selected: string[]; text: string };
export type QuizQuestion = { id: string; type: "single" | "multi" | "short"; title: QuizText; prompt: QuizText; options: QuizOption[] };
export type QuizReview = QuizQuestion & {
	correct: string[];
	alsoAccepted: string[];
	explanation: QuizText;
	points: number;
	award: number | null;
	note: string | null;
	answer: QuizAnswer;
};
export type QuizSummary = { id: string; title: QuizText; questionCount: number; minutes: number };
export type AvailableQuiz = QuizSummary & { status: "ready" | "in_progress" | "submitted" | "released" };
export type QuizSession = {
	quiz: QuizSummary;
} & (
	| { state: "ready" | "paused" | "submitted" }
	| { state: "taking"; questions: QuizQuestion[]; answers: Record<string, QuizAnswer> }
	| { state: "released"; score: number; total: number; questions: QuizReview[] }
);
export type QuizAdminSummary = QuizSummary & {
	status: QuizStatus;
	released: boolean;
	submitted: number;
	eligible: { name: string; email: string }[];
	toMark: number;
};
export type QuizPerson = {
	id: string;
	name: string;
	email: string;
	status: AttemptStatus | "not_started";
	answered: number;
	score: number | null;
	total: number | null;
	durationMs: number | null;
};
export type QuizMark = {
	person: string;
	firstName: string | null;
	personId: string;
	question: QuizQuestion;
	rubric: QuizText;
	answer: string;
	max: number;
};
export type QuizInsight = QuizQuestion & {
	rightPercent: number | null;
	wrongOption: QuizOption | null;
	correct: string[];
	alsoAccepted: string[];
	picks: Record<string, number>;
};
export type QuizAdminDetail = {
	quiz: QuizAdminSummary;
	people: QuizPerson[];
	toMark: QuizMark | null;
	questions: QuizInsight[];
};
