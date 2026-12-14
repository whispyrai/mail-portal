import { useLocation, useNavigate, useParams } from "react-router";

export const listPath = (pathname: string) => pathname.split("/").slice(0, 2).join("/");

/** A list's identity for its memory (list-memory.ts): its path and query, without the selection (picking rows never moves the list). */
export function listKey(pathname: string, search: string) {
	const params = new URLSearchParams(search);
	params.delete("sel");
	const path = pathname.startsWith("/quizzes/") || pathname.startsWith("/team/quizzes/") ? pathname : listPath(pathname);
	return `${path}?${params}`;
}

export function useListConversation() {
	const location = useLocation();
	const navigate = useNavigate();
	const { conversationId } = useParams();
	const path = listPath(location.pathname);
	return {
		/** `openBatch` is the read that opening did, for the conversation's Undo to take back. */
		open(mailboxId: string, messageId: string, openBatch?: string) {
			navigate({
				pathname: [path, mailboxId, messageId].map((part, index) => index ? encodeURIComponent(part) : part).join("/"),
				search: location.search,
			}, { replace: Boolean(conversationId), state: { ...(conversationId ? location.state : { listEntry: true }), openBatch }, preventScrollReset: true });
		},
		close() {
			if (location.state?.listEntry) navigate(-1);
			else navigate({ pathname: path, search: location.search }, { replace: true, preventScrollReset: true });
		},
	};
}
