import { index, layout, type RouteConfig, route } from "@react-router/dev/routes";

export default [
	layout("routes/global.tsx", [
		index("routes/global-index.tsx"),
		route("inbox/:mailboxId?/:folder?/:conversationId?", "routes/all-inboxes.tsx"),
		route("follow-up/:mailboxId?/:folder?/:conversationId?", "routes/follow-up.tsx"),
		route("later/:mailboxId?/:folder?/:conversationId?", "routes/later.tsx"),
		route("search/:mailboxId?/:folder?/:conversationId?", "routes/search-results.tsx"),
		route("settings/:tab?", "routes/settings.tsx"),
		route("team/:tab?", "routes/team.tsx"),
		route("mailbox/:mailboxId/bulk", "routes/bulk-send.tsx"),
		route("mailbox/:mailboxId/open/:emailId", "routes/open-message.tsx"),
		route("mailbox/:mailboxId/emails/:folder", "routes/legacy-mailbox.tsx"),
		route("mailbox/:mailboxId", "routes/mailbox-index.tsx"),
		route("mailbox/:mailboxId/:folder/:conversationId?", "routes/email-list.tsx"),
		route("*", "routes/not-found.tsx"),
	]),
] satisfies RouteConfig;
