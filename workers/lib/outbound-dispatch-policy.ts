import { InternalFolders } from "../../shared/folders.ts";

export const CANCELLED_OUTBOUND_FOLDER_ID = InternalFolders.RETIRED_OUTBOUND;

export function cancellationRecoveryPending(
	status: string,
	snapshotFolderId: string | null | undefined,
): boolean {
	return status === "cancelled" &&
		snapshotFolderId !== CANCELLED_OUTBOUND_FOLDER_ID;
}

export function planCancelledOutboundRecovery(input: {
	sourceDraftEquivalent: boolean;
}): {
	folderId: typeof CANCELLED_OUTBOUND_FOLDER_ID;
	createRecoveredDraft: boolean;
	deleteSnapshotAttachments: boolean;
} {
	return input.sourceDraftEquivalent
		? {
				folderId: CANCELLED_OUTBOUND_FOLDER_ID,
				createRecoveredDraft: false,
				deleteSnapshotAttachments: true,
			}
		: {
				folderId: CANCELLED_OUTBOUND_FOLDER_ID,
				createRecoveredDraft: true,
				deleteSnapshotAttachments: false,
			};
}
