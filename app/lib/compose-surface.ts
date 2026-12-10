import type { ComposeOptions } from "../hooks/useUIStore.ts";

export type ComposeSurface = "modal" | "inline";

/**
 * The element an open thread offers as the home for an inline composer. The
 * composer stays a single mounted instance and renders into this node, so the
 * editor is never loaded through a second module path.
 */
export const INLINE_COMPOSE_HOST_ID = "inline-compose-host";

/**
 * Where a new message is written beside a mail list on a wider screen: the pane a conversation would open in. The
 * composer takes that pane in the page's flow, so it never covers a conversation, its Brief or a notice.
 */
export const COMPOSE_DOCK_ID = "compose-dock";

/**
 * Replies, reply-alls and forwards compose inline at the end of the thread they
 * answer, so the conversation stays readable while writing. Everything else,
 * including a reply with no thread on screen to host it, uses the modal.
 */
export function composeSurface(
	options: ComposeOptions,
	selectedEmailId: string | null,
): ComposeSurface {
	return options.mode !== "new" &&
		Boolean(options.originalEmail?.id) &&
		selectedEmailId !== null
		? "inline"
		: "modal";
}
