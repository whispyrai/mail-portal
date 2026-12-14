import type { QuizText } from "../../../shared/quiz.ts";

export type QuizLanguage = "en" | "ar";
export const localize = (value: QuizText, language: QuizLanguage) => value[language] || value.en || value.ar;
export const quizCopy = {
	en: {
		quizzes: "Quizzes", noQuizzes: "Quizzes Will Appear Here When They Open", cannotLoad: "Quizzes Could Not Load",
		start: "Start", resume: "Resume", view: "View submission", result: "View result",
		questions: "questions", minutes: "About {n} min", back: "Back", next: "Next", answer: "Your answer",
		review: "Review Answers", reviewResult: "Question Review", check: "Review answers", notAnswered: "Not answered",
		submit: "Submit", submitTitle: "Submit Quiz?", submitDescription: "You can’t change your answers after submitting.", cancel: "Cancel",
		pickAll: "Pick all that apply.", pickOne: "Pick one.", pending: "Submitted. Your result will show here once your manager shares it.",
		closed: "Quiz Closed", score: "Your Score", right: "Right", partial: "Partly right", wrong: "Wrong",
		correct: "Right answer", alsoCorrect: "Also accepted", picked: "Your choice", why: "Why", note: "Grader’s note",
		saving: "Saving…", saved: "Saved", retrySave: "Retry save", saveError: "Your answer could not be saved.",
	},
	ar: {
		quizzes: "الاختبارات", noQuizzes: "الاختبارات هتظهر هنا لما تتفتح", cannotLoad: "مقدرناش نحمّل الاختبارات",
		start: "ابدأ", resume: "كمّل", view: "شوف التسليم", result: "شوف النتيجة",
		questions: "سؤال", minutes: "حوالي {n} دقيقة", back: "ارجع", next: "التالي", answer: "إجابتك",
		review: "مراجعة الإجابات", reviewResult: "مراجعة الأسئلة", check: "راجع إجاباتك", notAnswered: "لسه مجاوبتش",
		submit: "سلّم الاختبار", submitTitle: "تسلّم الاختبار؟", submitDescription: "بعد التسليم مش هتقدر تغيّر إجاباتك.", cancel: "إلغاء",
		pickAll: "اختار كل الإجابات اللي تنطبق.", pickOne: "اختار إجابة واحدة.", pending: "الاختبار اتسلّم. نتيجتك هتظهر هنا لما مديرك يشاركها.",
		closed: "الاختبار اتقفل", score: "درجتك", right: "صح", partial: "صح جزئيًا", wrong: "غلط",
		correct: "الإجابة الصح", alsoCorrect: "إجابة مقبولة كمان", picked: "اختيارك", why: "ليه", note: "ملاحظة التصحيح",
		saving: "بنحفظ…", saved: "اتحفظت", retrySave: "جرّب تحفظ تاني", saveError: "مقدرناش نحفظ إجابتك.",
	},
};
