import { Checkbox } from "@cloudflare/kumo";
import { lazy, Suspense, type ReactNode } from "react";

const SelectedTriageActions = lazy(() => import("./SelectedTriageActions"));

export type BulkAction = "archive" | "later" | "read" | "unread" | "star" | "trash";

/**
 * The bar over a list: select every conversation it counts, loaded or not, then act on the whole selection at once.
 * The selection survives scrolling, so it can span every page the reader has loaded.
 */
export default function BatchTriageToolbar({
	loadedCount,
	totalCount,
	selectedCount,
	selecting = false,
	allowed,
	onToggleAll,
	onClear,
	onAction,
	moveTargets,
	onMove,
	labelControl,
	onMakeRule,
	scope,
}: {
	loadedCount: number;
	/** Every conversation in the list, loaded or not. */
	totalCount: number;
	selectedCount: number;
	/** The selection is still growing (mail from a sender that is not loaded yet); actions wait for it. */
	selecting?: boolean;
	allowed: ReadonlySet<BulkAction>;
	onToggleAll(): void;
	onClear(): void;
	onAction(action: BulkAction): void;
	moveTargets: { id: string; name: string }[];
	onMove(folderId: string): void;
	labelControl?: ReactNode;
	/** Present when the selection is all from one sender. */
	onMakeRule?: () => void;
	/** A control that narrows the list (which mailbox a search covers), at the bar's end while nothing is selected. */
	scope?: ReactNode;
}) {
	const allSelected = loadedCount > 0 && selectedCount >= loadedCount;
	const some = selectedCount > 0 && !selecting;
	return (
		<div className="@container flex min-h-10 min-w-0 items-center gap-1 border-b border-kumo-line px-2 py-1 sm:px-3" role="toolbar" aria-label="Bulk message actions">
			<Checkbox
				checked={allSelected}
				indeterminate={some && !allSelected}
				onCheckedChange={selectedCount > 0 ? onClear : onToggleAll}
				aria-label={selectedCount > 0 ? "Clear visible selection" : "Select all visible conversations"}
			/>
			<span className="me-1 whitespace-nowrap ps-1 text-sm text-kumo-strong" role="status" aria-live="polite">
				{selecting && selectedCount > 0 ? "Selecting…" : some ? `${selectedCount} selected` : `${totalCount} conversation${totalCount === 1 ? "" : "s"}`}
			</span>
			{some && <Suspense><SelectedTriageActions
				allowed={allowed} onClear={onClear} onAction={onAction} moveTargets={moveTargets}
				onMove={onMove} labelControl={labelControl} onMakeRule={onMakeRule}
			/></Suspense>}
			{scope && !some && <div className="ms-auto min-w-0">{scope}</div>}
		</div>
	);
}
