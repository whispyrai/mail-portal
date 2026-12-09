import assert from "node:assert/strict";
import test from "node:test";
import { projectEmailList } from "./email-list-projection.ts";

test("archiving 250 conversations changes a paginated list total by exactly 250, and Undo restores all 250", () => {
	const pages = Array.from({ length: 6 }, (_, page) => ({
		emails: Array.from({ length: 50 }, (_, index) => ({ id: String(page * 50 + index) })),
		totalCount: 572,
	}));
	const selected = new Set(pages.slice(0, 5).flatMap(({ emails }) => emails.map(({ id }) => id)));
	const pending = projectEmailList(pages, (row) => selected.has(row.id) ? null : row);
	assert.deepEqual(pending.map(({ totalCount }) => totalCount), Array(6).fill(322));
	assert.equal(pending.flatMap(({ emails }) => emails).length, 50);

	selected.clear();
	assert.deepEqual(projectEmailList(pages, (row) => selected.has(row.id) ? null : row), pages);
});

test("a row that overlaps two pages contributes one change to the count", () => {
	const item = { id: "same" };
	const pages = [{ emails: [item], totalCount: 15 }, { emails: [item], totalCount: 15 }];
	assert.deepEqual(projectEmailList(pages, () => null), [
		{ emails: [], totalCount: 14 }, { emails: [], totalCount: 14 },
	]);
});

test("rows selected past the loaded pages still come off the total the moment they leave", () => {
	const pages = [{ emails: [{ id: "a" }, { id: "b" }], totalCount: 573 }];
	const projected = projectEmailList(pages, (row) => (row.id === "a" ? null : row), 222);
	assert.deepEqual(projected, [{ emails: [{ id: "b" }], totalCount: 350 }]);
});
