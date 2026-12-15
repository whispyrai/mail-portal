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

/** The new-message composer's place on screen: the whole screen under the bar on a phone, a window at the foot otherwise. */
export const COMPOSE_WINDOW = "fixed inset-x-0 top-14 bottom-0 z-30 flex flex-col sm:inset-x-auto sm:top-auto sm:end-4 sm:h-[min(40rem,calc(100dvh-5rem))] sm:w-[min(38rem,calc(100vw-2rem))]";
/** Its frame inside that place. */
export const COMPOSE_FRAME = "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-kumo-base shadow-xl sm:rounded-t-lg sm:border sm:border-b-0 sm:border-kumo-line";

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
