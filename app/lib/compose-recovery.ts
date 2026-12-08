import type { ComposeAttachmentRecord } from "./compose-attachment-policy";
import {
	composeDraftIsDirty,
	composeDraftTransition,
	type ComposeDraftLifecycle,
} from "./compose-draft-lifecycle.ts";

export interface ComposeRecoverySnapshot {
	mailboxId: string;
	to: string;
	cc: string;
	bcc: string;
	subject: string;
	body: string;
	identity: { id: string; version: number } | null;
	createKey: string;
	attachments: ComposeAttachmentRecord[];
	lifecycle: ComposeDraftLifecycle;
}

let recovery: ComposeRecoverySnapshot | null = null;

/** The copy on this device that outlives a killed tab; files in flight cannot be kept, finished ones are. */
const STORAGE_KEY = "mail-portal.compose-recovery";

function storage(): Storage | null {
	return typeof localStorage === "undefined" ? null : localStorage;
}

export function writeComposeRecovery(value: ComposeRecoverySnapshot): void {
	recovery = value;
	const kept = { ...value, attachments: value.attachments.filter((attachment) => attachment.status === "ready").map(({ file: _file, ...rest }) => rest), savedAt: Date.now() };
	try {
		if (hasContent(value)) storage()?.setItem(STORAGE_KEY, JSON.stringify(kept));
		else storage()?.removeItem(STORAGE_KEY);
	} catch {
		// A full or blocked storage keeps only the in-memory copy and the server draft.
	}
}

/** The message a killed tab left behind on this device, when it holds anything. */
export function readStoredComposeRecovery(): (ComposeRecoverySnapshot & { savedAt: number }) | null {
	try {
		const raw = storage()?.getItem(STORAGE_KEY);
		return raw ? JSON.parse(raw) : null;
	} catch {
		return null;
	}
}

function hasContent(value: ComposeRecoverySnapshot): boolean {
	return Boolean(value.to.trim() || value.cc.trim() || value.bcc.trim() || value.subject.trim() || value.body.replace(/<[^>]*>/g, "").trim() || value.attachments.length > 0);
}

export function readComposeRecovery(
	mailboxId: string | undefined,
): ComposeRecoverySnapshot | null {
	return mailboxId && recovery?.mailboxId === mailboxId ? recovery : null;
}

export function peekComposeRecovery(): ComposeRecoverySnapshot | null {
	return recovery;
}

export function restoredComposeLifecycle(
	lifecycle: ComposeDraftLifecycle,
): ComposeDraftLifecycle {
	const unconfirmed =
		lifecycle.phase !== "saved" ||
		lifecycle.localRevision !== lifecycle.savedRevision;
	if (!unconfirmed) {
		return { ...lifecycle, phase: "saved", activeSave: null, error: null };
	}
	return {
		localRevision: Math.max(
			lifecycle.localRevision,
			lifecycle.savedRevision + 1,
		),
		savedRevision: lifecycle.savedRevision,
		phase: lifecycle.phase === "failed" ? "failed" : "pending",
		activeSave: null,
		error: lifecycle.phase === "failed" ? lifecycle.error : null,
	};
}

export function composeRecoveryLifecycleForRender(
	lifecycle: ComposeDraftLifecycle,
	snapshotChanged: boolean,
): ComposeDraftLifecycle {
	return snapshotChanged
		? composeDraftTransition(lifecycle, { type: "edited" })
		: lifecycle;
}

export function hasComposeRecovery(): boolean {
	if (!recovery) return false;
	// Unsaved work is not the same as non-empty work. Clearing a persisted draft
	// down to nothing IS an edit, and autosave is debounced, so judging by
	// content alone replaced the composer and threw the deletion away. A pristine
	// composer starts "saved" with matching revisions, so this stays quiet until
	// the reader actually changes something.
	if (composeDraftIsDirty(recovery.lifecycle)) return true;
	return hasContent(recovery);
}

export function clearComposeRecovery(): void {
	recovery = null;
	try {
		storage()?.removeItem(STORAGE_KEY);
	} catch {
		// Nothing stored to clear.
	}
}
