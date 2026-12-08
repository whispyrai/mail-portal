// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { useFolderDeltas } from "~/lib/folder-counts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import api from "~/services/api";
import type { Folder } from "~/types";
import { queryKeys } from "./keys";

export function useFolders(mailboxId: string | undefined, fetch = true) {
	const deltas = useFolderDeltas(mailboxId);
	return useQuery<Folder[]>({
		queryKey: mailboxId
			? queryKeys.folders.list(mailboxId)
			: ["folders", "_disabled"],
		queryFn: () => api.listFolders(mailboxId!) as Promise<Folder[]>,
		enabled: !!mailboxId && fetch,
		select: (rows) => deltas.size ? rows.map((row) => ({ ...row, unreadCount: Math.max(0, row.unreadCount + (deltas.get(row.id) ?? 0)) })) : rows,
	});
}

export function useCreateFolder() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			mailboxId,
			name,
      operationId,
    }: { mailboxId: string; name: string;
      operationId: string;
    }) =>
			api.createFolder(mailboxId, name, operationId),
		onSuccess: (_data, { mailboxId }) => {
			qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
		},
    onError: (error, { mailboxId }) => {
      if (
        error instanceof Error &&
        "body" in error &&
        ["creation_superseded", "creation_unavailable"].includes(
          String((error as { body?: { code?: unknown } }).body?.code),
        )
      ) {
        qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
}
    },
  });
}

export function useUpdateFolder() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			mailboxId,
			id,
			name,
		}: { mailboxId: string; id: string; name: string }) =>
			api.updateFolder(mailboxId, id, name),
		onSuccess: (_data, { mailboxId }) => {
			qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
		},
	});
}

export function useDeleteFolder() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			mailboxId,
			id,
		}: { mailboxId: string; id: string }) =>
			api.deleteFolder(mailboxId, id),
		onSuccess: (_data, { mailboxId }) => {
			qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
		},
	});
}
