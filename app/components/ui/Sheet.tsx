import { Dialog } from "@cloudflare/kumo";
import { useSyncExternalStore, type ReactNode } from "react";

const PHONE = "(max-width: 639px)";

/** True on a phone-width screen, where pickers and menus become bottom sheets (law 7.7). */
export function useIsPhone(): boolean {
	return useSyncExternalStore(
		(onChange) => {
			const media = matchMedia(PHONE);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		() => matchMedia(PHONE).matches,
		() => false,
	);
}

/**
 * The phone's picker and menu surface: a sheet from the bottom edge that leaves the page visible above it.
 * Nothing inside takes focus on open, so the keyboard stays down; it clears the home indicator through the inset token.
 */
export function Sheet({ open, onOpenChange, title, children }: { open: boolean; onOpenChange(open: boolean): void; title: string; children: ReactNode }) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog className="pb-safe max-sm:top-auto max-sm:bottom-0 max-sm:w-full max-sm:max-w-full max-sm:translate-y-0 max-sm:rounded-b-none max-sm:data-starting-style:translate-y-full max-sm:data-ending-style:translate-y-full">
				<div className="flex max-h-[70dvh] flex-col">
					<span aria-hidden="true" className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-kumo-interact" />
					<Dialog.Title className="px-4 pt-2 pb-1 text-sm font-semibold text-kumo-default">{title}</Dialog.Title>
					<div className="min-h-0 overflow-y-auto px-2 pb-2">{children}</div>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
