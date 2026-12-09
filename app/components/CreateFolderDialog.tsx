import { Button, Dialog, Input } from "@cloudflare/kumo";
import { useState, type FormEvent } from "react";
import { useCreateFolder } from "~/queries/folders";
import { ApiError } from "~/services/api-request";

export default function CreateFolderDialog({ mailboxId, close }: { mailboxId: string; close(): void }) {
	const createFolder = useCreateFolder();
	const [name, setName] = useState("");
	const [operationId, setOperationId] = useState(() => crypto.randomUUID());
	const folderError = createFolder.error;
	const folderErrorMessage = folderError instanceof ApiError && folderError.status < 500
		? folderError.message
		: "Couldn’t confirm the folder was created. Choose Create folder again to recover it.";
	function addFolder(event: FormEvent) {
		event.preventDefault();
		if (!name.trim()) return;
		createFolder.mutate({ mailboxId, name: name.trim(), operationId }, { onSuccess: () => close() });
	}

	return <Dialog.Root open onOpenChange={(open) => { if (!open && !createFolder.isPending) close(); }}>
		<Dialog className="p-5 sm:p-6">
			<Dialog.Title>New Folder</Dialog.Title>
			<form onSubmit={addFolder} className="mt-4 grid gap-3">
				<Input label="Folder name" dir="auto" value={name} disabled={createFolder.isPending} onChange={(event) => { setName(event.target.value); setOperationId(crypto.randomUUID()); createFolder.reset(); }} required />
				{folderError && <p role="alert" className="text-sm text-kumo-danger">{folderErrorMessage}</p>}
				<div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
					<Button type="button" variant="secondary" className="w-full justify-center sm:w-auto" disabled={createFolder.isPending} onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" className="w-full justify-center sm:w-auto" loading={createFolder.isPending} disabled={createFolder.isPending}>Create folder</Button>
				</div>
			</form>
		</Dialog>
	</Dialog.Root>;
}
