import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "../../shared/api-request.ts";
import type { AvailableQuiz, QuizAdminDetail, QuizAdminSummary, QuizAnswer, QuizReview, QuizSession } from "../../shared/quiz.ts";

const rep = "/api/v1/quizzes";
const admin = "/api/v1/admin/quizzes";
const segment = encodeURIComponent;

export const quizListKey = ["quizzes"] as const;
export const adminQuizKey = ["team", "quizzes"] as const;
export const quizSessionKey = (id: string) => ["quiz", id] as const;
export const quizAnswerUrl = (id: string, question: string) => `${rep}/${segment(id)}/answers/${segment(question)}`;

export function useAvailableQuizzes() {
	return useQuery({
		queryKey: quizListKey,
		queryFn: () => apiRequest<{ quizzes: AvailableQuiz[] }>("GET", rep),
		staleTime: 10_000,
		refetchInterval: 15_000,
	});
}

export const quizApi = {
	session: (id: string) => apiRequest<QuizSession>("GET", `${rep}/${segment(id)}`),
	start: (id: string) => apiRequest("POST", `${rep}/${segment(id)}/start`),
	submit: (id: string) => apiRequest("POST", `${rep}/${segment(id)}/submit`),
	save: (id: string, question: string, answer: QuizAnswer) => apiRequest("PUT", quizAnswerUrl(id, question), answer),
	list: () => apiRequest<{ quizzes: QuizAdminSummary[] }>("GET", admin),
	detail: (id: string) => apiRequest<QuizAdminDetail>("GET", `${admin}/${segment(id)}`),
	person: (id: string, person: string) => apiRequest<{ questions: QuizReview[] }>("GET", `${admin}/${segment(id)}/people/${segment(person)}`),
	status: (id: string, action: string) => apiRequest("POST", `${admin}/${segment(id)}/status`, { action }),
	mark: (id: string, mark: { questionId: string; personId: string; points: number; note: string }) =>
		apiRequest("POST", `${admin}/${segment(id)}/mark`, mark),
	accept: (id: string, question: string, optionId: string, attemptCount: number) =>
		apiRequest("POST", `${admin}/${segment(id)}/questions/${segment(question)}/accept`, { optionId, attemptCount }),
};
