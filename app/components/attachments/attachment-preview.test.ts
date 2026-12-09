import assert from "node:assert/strict";
import test from "node:test";
import {
	createObjectUrlLease,
	fileTypeLabel,
	previewTypeForAttachment,
} from "./attachment-preview.ts";

test("only supported MIME and extension pairs can preview", () => {
	assert.equal(previewTypeForAttachment("scan.PDF", "application/pdf"), "pdf");
	assert.equal(previewTypeForAttachment("photo.jpeg", "image/jpeg"), "image");
	assert.equal(previewTypeForAttachment("photo.png", "image/png; charset=binary"), "image");
	assert.equal(previewTypeForAttachment("animation.gif", "image/gif"), "image");
	assert.equal(previewTypeForAttachment("vector.svg", "image/svg+xml"), null);
	assert.equal(previewTypeForAttachment("page.html", "text/html"), null);
	assert.equal(previewTypeForAttachment("photo.jpg", "image/png"), null);
	assert.equal(previewTypeForAttachment("report.pdf", "application/octet-stream"), null);
	assert.equal(previewTypeForAttachment("brief.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), "docx");
	assert.equal(previewTypeForAttachment("brief.docm", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"), null);
});

test("an object URL lease revokes exactly once", () => {
	const revoked: string[] = [];
	const lease = createObjectUrlLease(new Blob(["preview"]), {
		createObjectURL: () => "blob:preview-1",
		revokeObjectURL: (url) => revoked.push(url),
	});

	assert.equal(lease.url, "blob:preview-1");
	lease.revoke();
	lease.revoke();
	assert.deepEqual(revoked, ["blob:preview-1"]);
});

test("a file's type is named the way people say it", () => {
	assert.equal(fileTypeLabel("KSC - final delivery pack.pdf"), "PDF");
	assert.equal(fileTypeLabel("interview order.docx"), "DOCX");
	assert.equal(fileTypeLabel("untitled"), null);
});
