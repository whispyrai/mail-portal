import { Button, useKumoToastManager } from "@cloudflare/kumo";
import { Toast } from "@cloudflare/kumo/primitives/toast";
import { WarningIcon, WarningOctagonIcon, XIcon } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

/**
 * Toasts live in the flow of the page, never over it. Each screen offers a slot directly above its bottom bar (or at
 * the foot of the list beside an open conversation), and a toast takes its height from the scrolling area above the
 * slot. So a toast can never cover a control, nothing on screen moves when one comes or goes, and no strip is kept
 * empty for one. The visible slot with the highest rank shows the newest toast. A slot with a `place` takes only the
 * toasts raised for that place (a reply's send, shown at the end of its own conversation).
 */
type Slot = { id: number; element: HTMLElement; rank: number; place?: string };
type ToastObject = ReturnType<typeof useKumoToastManager>["toasts"][number] & { data?: { place?: string } };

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

function slotFor(place: string | undefined) {
	let best: Slot | undefined;
	for (const slot of slots) {
		if (slot.place !== undefined && slot.place !== place) continue;
		// An empty slot takes no room, so it is the pane holding it that has to be on screen.
		if (!slot.element.parentElement || !shown(slot.element.parentElement)) continue;
		if (!best || slot.rank > best.rank) best = slot;
	}
	return best;
}

export function ToastSlot({ rank, place, className = "" }: { rank: number; place?: string; className?: string }) {
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const slot = { id: nextId++, element: ref.current!, rank, place };
		slots.add(slot);
		changed();
		// A place slot sits in a conversation's scroll: what lands there is brought into sight, and the room it took stays
		// while the conversation is open, so the countdown giving way to "Sent", and "Sent" going, never move the messages.
		const arrival = new MutationObserver(() => slot.element.firstElementChild?.scrollIntoView({ block: "nearest" }));
		const room = new ResizeObserver(() => {
			const height = slot.element.firstElementChild ? slot.element.offsetHeight : 0;
			if (height <= (parseFloat(slot.element.style.minHeight) || 0)) return;
			slot.element.style.minHeight = `${height}px`;
			slot.element.style.display = "block";
		});
		if (place !== undefined) {
			arrival.observe(slot.element, { childList: true });
			room.observe(slot.element);
		}
		return () => {
			arrival.disconnect();
			room.disconnect();
			slots.delete(slot);
			changed();
		};
	}, [rank, place]);
	// Empty, it takes no room; the newest toast shows and older ones wait behind it.
	return <div ref={ref} data-toast-slot role="region" aria-label="Notifications" aria-live="polite" className={`shrink-0 empty:hidden [&>*+*]:hidden ${className}`} />;
}

function ToastItem({ toast }: { toast: ToastObject }) {
	const error = toast.variant === "error";
	const Icon = error ? WarningOctagonIcon : toast.variant === "warning" ? WarningIcon : null;
	return (
		<Toast.Root toast={toast} swipeDirection={[]} className="flex items-start gap-2 rounded-lg border border-kumo-line bg-kumo-control px-3 py-1.5 text-sm shadow-sm data-[ending-style]:hidden">
			{Icon && <Icon weight="fill" aria-hidden="true" className={`mt-2 size-4 shrink-0 ${error ? "text-kumo-danger" : "text-kumo-warning"}`} />}
			<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
				<Toast.Title data-toast-title className={`min-w-0 flex-1 basis-40 py-1.5 font-medium ${error ? "text-kumo-danger" : "text-kumo-default"}`} />
				{toast.actions && <div className="flex gap-2 py-0.5">{toast.actions.map((action, index) => <Button key={index} {...action} />)}</div>}
				{toast.description && <Toast.Description className="order-last basis-full pb-1.5 text-kumo-subtle" />}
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
		const slot = slotFor(toast.data?.place);
		bySlot.set(slot, [...(bySlot.get(slot) ?? []), <ToastItem key={toast.id} toast={toast} />]);
	}
	return [...bySlot].map(([slot, items]) => slot
		? createPortal(items, slot.element, String(slot.id))
		: <div key="loose" className="fixed inset-x-0 bottom-4 z-70 mx-auto w-[min(28rem,calc(100%-1rem))] [&>*+*]:hidden">{items}</div>);
}
