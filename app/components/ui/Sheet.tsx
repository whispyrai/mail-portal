import { Button, Dialog } from "@cloudflare/kumo";
import { XIcon } from "@phosphor-icons/react";
import { useSyncExternalStore, type ReactNode } from "react";

const PHONE = "(max-width: 639px)";

/** Whether the screen matches a media query now (false while rendering on the server). */
export function useMedia(query: string): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const media = matchMedia(query);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		() => matchMedia(query).matches,
		() => false,
	);
}

/** True on a phone-width screen, where pickers and menus become bottom sheets (law 7.7). */
export const useIsPhone = () => useMedia(PHONE);

/**
 * A picker, a menu or a short panel: on a phone a sheet from the bottom edge that leaves the page visible above it, and
 * on a desktop a small centred dialog. Both carry their title and a close button. Nothing inside takes focus on open, so
 * the keyboard stays down; the sheet clears the home indicator through the inset token.
 */
export function Sheet({ open, onOpenChange, title, children }: { open: boolean; onOpenChange(open: boolean): void; title: string; children: ReactNode }) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog size="sm" className="pb-safe max-sm:top-auto max-sm:bottom-0 max-sm:w-full max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none max-sm:data-starting-style:translate-y-full max-sm:data-ending-style:translate-y-full">
				<div className="flex max-h-[70dvh] flex-col">
					<span aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-kumo-interact sm:hidden" />
					<div className="flex shrink-0 items-center gap-2 ps-4 pe-2 pt-1 sm:pt-2">
						<Dialog.Title className="min-w-0 flex-1 text-sm font-semibold text-kumo-default">{title}</Dialog.Title>
						<Dialog.Close render={(props) => <Button {...props} variant="ghost" shape="square" size="sm" icon={<XIcon size={16} />} aria-label={`Close ${title}`} />} />
					</div>
					<div className="min-h-0 overflow-y-auto px-2 pb-2">{children}</div>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
