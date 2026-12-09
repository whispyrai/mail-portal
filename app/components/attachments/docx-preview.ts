const documentPath = "word/document.xml";
const directoryEnd = 0x06054b50;
const directoryFile = 0x02014b50;
const localFile = 0x04034b50;
export const DOCX_PREVIEW_LIMIT = 12 * 1024 * 1024;
const XML_LIMIT = 2 * 1024 * 1024;

function openDocument(archive: ArrayBuffer) {
	const view = new DataView(archive);
	const word = (offset: number) => view.getUint16(offset, true);
	const size = (offset: number) => view.getUint32(offset, true);
	let end = archive.byteLength - 22;
	const minimum = Math.max(0, end - 65535);
	while (end >= minimum && (size(end) !== directoryEnd || end + 22 + word(end + 20) !== archive.byteLength)) end--;
	if (end < minimum) throw new Error("Missing Word document directory");
	const files = word(end + 10);
	let offset = size(end + 16);
	const decoder = new TextDecoder();
	for (let i = 0; i < files; i++) {
		if (size(offset) !== directoryFile) break;
		const nameLength = word(offset + 28);
		const path = decoder.decode(new Uint8Array(archive, offset + 46, nameLength));
		if (path === documentPath) {
			const stored = size(offset + 20);
			const expanded = size(offset + 24);
			const local = size(offset + 42);
			const method = word(offset + 10);
			if (expanded > XML_LIMIT || stored > XML_LIMIT || size(local) !== localFile || (word(offset + 8) & 1)) break;
			const start = local + 30 + word(local + 26) + word(local + 28);
			return { method, bytes: archive.slice(start, start + stored) };
		}
		offset += 46 + nameLength + word(offset + 30) + word(offset + 32);
	}
	throw new Error("Missing Word document body");
}

async function boundedBlob(response: Blob | Response, maximum: number): Promise<Blob> {
	const stream = response instanceof Blob ? response.stream() : response.body;
	if (!stream) throw new Error("Missing preview bytes");
	const reader = stream.getReader();
	const chunks: Uint8Array<ArrayBuffer>[] = [];
	let total = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return new Blob(chunks);
			total += value.byteLength;
			if (total > maximum) throw new Error("File is too large to preview");
			chunks.push(new Uint8Array(value));
		}
	} finally {
		await reader.cancel();
	}
}

export async function readDocxParagraphs(response: Response): Promise<string[]> {
	if (!response.ok) throw new Error("Word document could not load");
	const archive = await boundedBlob(response, DOCX_PREVIEW_LIMIT);
	const { method, bytes } = openDocument(await archive.arrayBuffer());
	const blob = new Blob([bytes]);
	const xml = method === 0 ? await blob.text() : method === 8
		? await (await boundedBlob(new Response(blob.stream().pipeThrough(new DecompressionStream("deflate-raw"))), XML_LIMIT)).text()
		: "";
	const doc = new DOMParser().parseFromString(xml, "text/xml");
	const paragraphs = [...doc.getElementsByTagNameNS("*", "p")].map((p) => [...p.getElementsByTagNameNS("*", "t")].map((t) => t.textContent ?? "").join(""));
	if (!paragraphs.some((paragraph) => paragraph.trim())) throw new Error("No readable Word document text");
	return paragraphs;
}
