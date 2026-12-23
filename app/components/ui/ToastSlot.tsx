import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { Toast } from "@cloudflare/kumo/primitives/toast";
import { WarningIcon, WarningOctagonIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

/**
 * Toasts float, they never take room: each screen offers a slot on the line above its bottom bar (or at the foot of the
 * list beside an open conversation, or on a composer's top edge), and a toast rises from that line over what scrolls
 * above it. So nothing on screen moves when one comes or goes, and no bar, Send row or message being written is ever
 * covered. The visible slot with the highest rank shows the newest toast. A slot with a `place` takes only the toasts raised for
 * that place (a reply's send, shown at the foot of its own conversation). An ambient toast (a campaign's progress, up
 * for minutes) never sits over a composer: it waits in the slot of the page behind.
 */
type Slot = { id: number; element: HTMLElement; rank: number; place?: string; ambient: boolean };
type ToastObject = ReturnType<typeof useKumoToastManager>["toasts"][number] & { data?: { place?: string; ambient?: boolean } };

const slots = new Set<Slot>();
const listeners = new Set<() => void>();
let version = 0;
let nextId = 0;
const changed = () => {
	version += 1;
	for (const listener of listeners) listener();
};

function subscribe(listener: () => void) {
	listeners.add(listener);
	window.addEventListener("resize", changed);
	return () => {
		listeners.delete(listener);
		if (!listeners.size) window.removeEventListener("resize", changed);
	};
}

const shown = (element: HTMLElement) => element.checkVisibility?.({ visibilityProperty: true }) ?? element.getClientRects().length > 0;

function slotFor({ place, ambient }: { place?: string; ambient?: boolean } = {}) {
	let best: Slot | undefined;
	for (const slot of slots) {
		if (slot.place !== undefined && slot.place !== place) continue;
		if (ambient && !slot.ambient) continue;
		// An empty slot takes no room, so it is the pane holding it that has to be on screen.
		if (!slot.element.parentElement || !shown(slot.element.parentElement)) continue;
		if (!best || slot.rank > best.rank) best = slot;
	}
	return best;
}

export function ToastSlot({ rank, place, ambient = true, className = "pb-2" }: { rank: number; place?: string; ambient?: boolean; className?: string }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const slot = { id: nextId++, element: ref.current!, rank, place, ambient };
		slots.add(slot);
		changed();
		return () => {
			slots.delete(slot);
			changed();
		};
	}, [rank, place, ambient]);
	// A line with no height; the newest toast shows above it and older ones wait behind it.
	return <div className="relative h-0 shrink-0">
		<div ref={ref} data-toast-slot role="region" aria-label="Notifications" aria-live="polite"
			className={`pointer-events-none absolute inset-x-0 bottom-0 z-30 px-3 md:px-6 [&>*]:pointer-events-auto [&>*]:max-w-md [&>*+*]:hidden ${className}`} />
	</div>;
}

function ToastItem({ toast }: { toast: ToastObject }) {
	const error = toast.variant === "error";
	const Icon = error ? WarningOctagonIcon : toast.variant === "warning" ? WarningIcon : null;
	return (
		<Toast.Root toast={toast} swipeDirection={[]} className="flex items-start gap-2 rounded-lg border border-kumo-line bg-kumo-control px-3 py-1.5 text-sm shadow-lg data-[ending-style]:hidden">
			{Icon && <Icon weight="fill" aria-hidden="true" className={`mt-2 size-4 shrink-0 ${error ? "text-kumo-danger" : "text-kumo-warning"}`} />}
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
				<Toast.Title data-toast-title className={`min-w-0 flex-1 basis-40 py-1.5 font-medium wrap-anywhere ${error ? "text-kumo-danger" : "text-kumo-default"}`} />
				{toast.actions && <div className="flex gap-2 py-0.5">{toast.actions.map((action, index) => <Button key={index} {...action} />)}</div>}
				{toast.description && <Toast.Description className="order-last basis-full pb-1.5 whitespace-pre-line text-kumo-subtle wrap-anywhere" />}
			</div>
			{/* Base UI hides Close from assistive tech until its viewport expands on hover; these toasts have no viewport. */}
			<Toast.Close aria-label="Close" aria-hidden={false} className="mt-1 grid size-6 shrink-0 place-items-center rounded text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default">
				<XIcon size={14} />
			</Toast.Close>
		</Toast.Root>
	);
}

/** Puts every toast in the slot that is on screen for it. Before any slot exists (sign-in), it floats at the foot. */
export function ToastHost() {
	const { toasts } = useKumoToastManager();
	useSyncExternalStore(subscribe, () => version, () => 0);
	// One list per slot, newest first, so the newest is the one that shows.
	const bySlot = new Map<Slot | undefined, ReactNode[]>();
	for (const toast of toasts as ToastObject[]) {
		const slot = slotFor(toast.data);
		bySlot.set(slot, [...(bySlot.get(slot) ?? []), <ToastItem key={toast.id} toast={toast} />]);
	}
	return [...bySlot].map(([slot, items]) => slot
		? createPortal(items, slot.element, String(slot.id))
		: <div key="loose" className="fixed inset-x-0 bottom-4 z-70 mx-auto w-[min(28rem,calc(100%-1rem))] [&>*+*]:hidden">{items}</div>);
}
