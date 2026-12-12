// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { lazy, Suspense, type ReactNode } from "react";
import LazyLoadBoundary from "~/components/LazyLoadBoundary";
import { useUIStore } from "~/hooks/useUIStore";
import { COMPOSE_DOCK_ID, composeSurface } from "~/lib/compose-surface";
import { useIsPhone } from "~/components/ui/Sheet";
import { ToastSlot } from "~/components/ui/ToastSlot";

const EmailPanel = lazy(() => import("~/components/EmailPanel"));

function EmailPanelLoadingFallback({ onBack }: { onBack: () => void }) {
	return (
		<div className="animate-pulse p-5 space-y-4" role="status" aria-label="Opening conversation">
			<button
				type="button"
				className="rounded-md px-3 text-sm font-medium text-kumo-default hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring md:hidden"
				onClick={onBack}
			>
				Back to messages
			</button>
			<div className="h-5 w-2/3 rounded bg-kumo-fill" />
			<div className="flex items-center gap-3">
				<div className="size-10 rounded-full bg-kumo-fill" />
				<div className="flex-1 space-y-2">
					<div className="h-3 w-40 rounded bg-kumo-fill" />
					<div className="h-2.5 w-24 rounded bg-kumo-fill" />
				</div>
			</div>
			<span className="sr-only">Opening conversation…</span>
		</div>
	);
}

function EmailPanelLoadError({ onBack }: { onBack: () => void }) {
	return (
		<div className="grid h-full place-items-center p-5" role="alert">
			<div className="max-w-sm text-center">
				<h2 className="font-semibold text-kumo-default">Conversation could not open</h2>
				<p className="mt-2 text-sm text-kumo-subtle">
					The message list is safe. Reload to try loading this conversation again.
				</p>
				<div className="mt-4 flex flex-wrap justify-center gap-2">
					<button
						type="button"
						className="rounded-md border border-kumo-line px-3 text-sm font-medium text-kumo-default"
						onClick={onBack}
					>
						Back to messages
					</button>
					<button
						type="button"
						className="rounded-md bg-kumo-brand px-3 text-sm font-medium text-kumo-on-brand"
						onClick={() => window.location.reload()}
					>
						Reload mail
					</button>
				</div>
			</div>
		</div>
	);
}

interface MailboxSplitViewProps {
	selectedEmailId: string | null;
	/** The folder the open conversation's rows live in, when it is not the one in the URL (an Inbox tab of sent mail). */
	folderId?: string;
	/** Shown in the reading pane in place of a conversation (a message sent to many people, opened from Sent). */
	panel?: ReactNode;
	children: ReactNode;
}

export default function MailboxSplitView({ selectedEmailId, folderId, panel, children }: MailboxSplitViewProps) {
	// New mail is written in the conversation's pane, so the composer covers nothing (law 8: calm and solid).
	const phone = useIsPhone();
	const docked = useUIStore((store) => store.isComposing && composeSurface(store.composeOptions, store.selectedEmailId) === "modal") && !phone;
	const isPanelOpen = selectedEmailId !== null || Boolean(panel) || docked;
	const closePanel = useUIStore((store) => store.closePanel);
	return (
		<div className="relative flex h-full min-h-0 min-w-0 overflow-hidden">
			<section aria-label="Message list" className={`flex min-h-0 min-w-0 flex-col overflow-hidden ${isPanelOpen ? "invisible pointer-events-none absolute inset-0 xl:visible xl:pointer-events-auto xl:static xl:w-2/5 xl:shrink-0 xl:border-e xl:border-kumo-line" : "flex-1"}`}>
				{children}
				<ToastSlot rank={2} />
			</section>
			{docked && <div id={COMPOSE_DOCK_ID} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" />}
			{panel && !selectedEmailId && <section aria-label="Sent to Many People" className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${docked ? "hidden" : "flex"}`}>{panel}</section>}
			{selectedEmailId && (
				<section
					aria-label="Conversation"
					className={`min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${docked ? "hidden" : "flex"}`}
				>
					<LazyLoadBoundary
						fallback={<EmailPanelLoadError onBack={closePanel} />}
						resetKey={selectedEmailId}
					>
						<Suspense fallback={<EmailPanelLoadingFallback onBack={closePanel} />}>
							<EmailPanel emailId={selectedEmailId} folderId={folderId} />
						</Suspense>
					</LazyLoadBoundary>
				</section>
			)}
		</div>
	);
}
