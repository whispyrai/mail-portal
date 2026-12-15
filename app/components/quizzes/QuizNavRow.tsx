import { ClipboardTextIcon } from "@phosphor-icons/react";
import { NavRow } from "~/components/Sidebar";
import { quizPath } from "~/lib/mail-path";
import { useAvailableQuizzes } from "~/queries/quizzes";

/** The Quizzes row shows while a quiz is open for the Member or has their result; its dot says one is waiting. */
export default function QuizNavRow({ pathname }: { pathname: string }) {
	const { data } = useAvailableQuizzes();
	if (!data?.quizzes.length) return null;
	return <NavRow to={quizPath()} name="Quizzes" icon={<ClipboardTextIcon size={17} />}
		active={pathname === quizPath() || pathname.startsWith(quizPath() + "/")}
		dot={data.quizzes.some((quiz) => quiz.status === "ready" || quiz.status === "in_progress")} />;
}
