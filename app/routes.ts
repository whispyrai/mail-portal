import { index, layout, type RouteConfig, route } from "@react-router/dev/routes";

// One form per view (app/lib/mail-path.ts): a list, a conversation open over it, search, settings, team, and the one
// resolver for links to a single message. Old forms redirect in the layout.
export default [
	layout("routes/global.tsx", [
		route("inbox/:mailboxId?/:conversationId?", "routes/all-inboxes.tsx"),
		route("later/:mailboxId?/:conversationId?", "routes/later.tsx"),
		route("junk/:mailboxId?/:conversationId?", "routes/junk.tsx"),
		...(["done", "trash", "sent", "drafts"] as const).map((list) => route(`${list}/:mailboxId?/:conversationId?`, "routes/list.tsx", { id: list })),
		route("search/:mailboxId?/:conversationId?", "routes/search-results.tsx"),
		route("settings/:tab", "routes/settings.tsx"),
		route("team/:tab", "routes/team.tsx"),
		route("team/:tab/:quizId/:personId?", "routes/team.tsx", { id: "team-quiz-detail" }),
		route("quizzes/:quizId?", "routes/quizzes.tsx"),
		route("mailbox/:mailboxId/open/:emailId", "routes/open-message.tsx"),
		// "/" has no view of its own: it is here only so the layout's loader sends it to the Inbox.
		index("routes/not-found.tsx", { id: "home" }),
		route("*", "routes/not-found.tsx"),
	]),
] satisfies RouteConfig;
