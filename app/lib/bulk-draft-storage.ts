export type BulkDraftText = { csvName: string; emailColumn: string; subject: string; body: string };

export const emptyBulkText: BulkDraftText = { csvName: "", emailColumn: "", subject: "", body: "" };

const fileStore = "csv";
const sessionKey = "mail:bulk-drafts:session";

export function bulkDraftKey(actor: string, mailbox: string): string | null {
	try {
		const session = sessionStorage.getItem(sessionKey) ?? crypto.randomUUID();
		sessionStorage.setItem(sessionKey, session);
		return JSON.stringify([session, actor, mailbox]);
	} catch { return null; }
}

export function readBulkDraftText(key: string | null): BulkDraftText {
	try {
		const value = key && sessionStorage.getItem(`mail:bulk-draft:${key}`);
		return value ? JSON.parse(value) : emptyBulkText;
	} catch { return emptyBulkText; }
}

export function writeBulkDraftText(key: string | null, text: BulkDraftText) {
	try {
		if (key) sessionStorage.setItem(`mail:bulk-draft:${key}`, JSON.stringify(text));
	} catch { /* The same-tab query cache still holds the editor state. */ }
}

interface SavedCsv {
	file: File;
	updatedAt: number;
}

async function accessCsv<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open("mail-bulk-drafts", 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore(fileStore).createIndex("updatedAt", "updatedAt");
		};
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve(request.result);
	});
	try {
		return await new Promise<T>((resolve, reject) => {
			const transaction = db.transaction(fileStore, mode);
			const request = operation(transaction.objectStore(fileStore));
			transaction.oncomplete = () => resolve(request.result);
			transaction.onabort = transaction.onerror = () => reject(transaction.error ?? request.error);
			if (mode === "readwrite") {
				const expired = transaction.objectStore(fileStore).index("updatedAt").openCursor(IDBKeyRange.upperBound(Date.now() - 7 * 86400_000));
				expired.onsuccess = () => {
					expired.result?.delete();
					expired.result?.continue();
				};
			}
		});
	} finally { db.close(); }
}

export async function savedBulkCsv(key: string) {
	const record = await accessCsv<SavedCsv | undefined>("readonly", (store) => store.get(key));
	return record?.file;
}

export async function storeBulkCsv(key: string, file: File | null) {
	if (file) await accessCsv("readwrite", (store) => store.put({ file, updatedAt: Date.now() } satisfies SavedCsv, key));
	else await accessCsv("readwrite", (store) => store.delete(key));
}
