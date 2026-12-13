import assert from "node:assert/strict";
import test from "node:test";
import { searchPage, type ReadSearch } from "./search-merge.ts";

function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Mailboxes whose own search order is arbitrary (relevance ties, meaning-only hits), read in fixed pages of 25. */
function mailboxes(seed: number) {
	const next = random(seed);
	const boxes = new Map<string, Array<{ id: string; date: string; search_relevance: number }>>();
	for (const box of ["a@x.example", "b@x.example", "c@x.example"]) {
		boxes.set(box, Array.from({ length: Math.floor(next() * 90) }, (_, index) => ({
			id: `${box}#${index}`, date: new Date(Date.UTC(2026, 0, 1 + Math.floor(next() * 300))).toISOString(), search_relevance: Math.floor(next() * 3),
		})));
	}
	const read: ReadSearch = async (mailboxId, page) => {
		const rows = boxes.get(mailboxId)!;
		return { results: rows.slice((page - 1) * 25, page * 25).map((lexical) => ({ lexical })), totalCount: rows.length, filters: null, interpretationState: "lexical" } as never;
	};
	return { boxes, read };
}

test("search pages across mailboxes never repeat or skip a hit, and keep each mailbox's own order", async () => {
	for (const seed of [1, 2, 3, 4, 5, 6]) {
		const { boxes, read } = mailboxes(seed);
		const seen: Array<{ mailboxId: string; id: string }> = [];
		let cursor: string | null = null;
		let total = -1;
		for (let pages = 0; ; pages++) {
			assert(pages < 50, "paging ends");
			const page = await searchPage(read, { mailboxes: [...boxes.keys()], query: "plan", cursor });
			assert(page);
			if (total < 0) total = page.total;
			seen.push(...page.items.map((hit) => ({ mailboxId: hit.mailboxId, id: hit.email.id })));
			cursor = page.nextCursor;
			if (!cursor) break;
			assert.equal(page.items.length, 25, `seed ${seed}: a page with more after it is full`);
		}
		const ids = seen.map((hit) => hit.id);
		assert.equal(new Set(ids).size, ids.length, `seed ${seed}: no hit twice`);
		assert.equal(ids.length, total, `seed ${seed}: every hit once, as many as the count`);
		for (const [box, rows] of boxes) {
			assert.deepEqual(seen.filter((hit) => hit.mailboxId === box).map((hit) => hit.id), rows.map((row) => row.id), `seed ${seed}: ${box} in its own order`);
		}
	}
});

test("a cursor that is not a search cursor is refused", async () => {
	const { read } = mailboxes(1);
	assert.equal(await searchPage(read, { mailboxes: ["a@x.example"], query: "plan", cursor: "bm90LWEtY3Vyc29y" }), null);
});

test("a message that reached several of the mailboxes is one hit carrying every copy, on whatever page its copies fall", async () => {
	for (const seed of [11, 12, 13, 14]) {
		const next = random(seed);
		const names = ["a@x.example", "b@x.example", "c@x.example"];
		const boxes = new Map(names.map((box) => [box, [] as Array<{ id: string; message_id: string; conversation_id: string; date: string; search_relevance: number }>]));
		for (let index = 0; index < 140; index++) {
			const date = new Date(Date.UTC(2026, 0, 1 + Math.floor(next() * 300))).toISOString();
			const relevance = Math.floor(next() * 3);
			const reached = names.filter(() => next() < 0.45);
			for (const [order, box] of (reached.length ? reached : [names[index % 3]!]).entries()) {
				// Each mailbox stamps its own arrival, a few ms apart.
				boxes.get(box)!.push({ id: `${box}#${index}`, message_id: `<m${index}@x>`, conversation_id: `${box}~c${index}`, date: new Date(Date.parse(date) + order * 7).toISOString(), search_relevance: relevance });
			}
		}
		for (const rows of boxes.values()) rows.sort((a, b) => a.search_relevance - b.search_relevance || b.date.localeCompare(a.date));
		const read: ReadSearch = async (mailboxId, page) => {
			const rows = boxes.get(mailboxId)!;
			return { results: rows.slice((page - 1) * 25, page * 25).map((lexical) => ({ lexical: { ...lexical } })), totalCount: rows.length, filters: null, interpretationState: "lexical" } as never;
		};
		const shown: Array<{ message: string; copies: string[] }> = [];
		let cursor: string | null = null;
		let total = -1;
		for (let pages = 0; ; pages++) {
			assert(pages < 50, "paging ends");
			const page = await searchPage(read, { mailboxes: names, query: "plan", cursor });
			assert(page);
			total = page.total;
			shown.push(...page.items.map((hit) => ({ message: String(hit.email.message_id), copies: (hit.email.copies ?? [{ mailboxId: hit.mailboxId }]).map((copy) => copy.mailboxId) })));
			cursor = page.nextCursor;
			if (!cursor) break;
		}
		const messages = shown.map((hit) => hit.message);
		assert.equal(new Set(messages).size, messages.length, `seed ${seed}: each message once`);
		assert.equal(messages.length, 140, `seed ${seed}: every message`);
		assert.equal(total, 140, `seed ${seed}: the count read with the last page is the rows shown`);
		for (const hit of shown) {
			const where = names.filter((box) => boxes.get(box)!.some((row) => row.message_id === hit.message));
			assert.deepEqual(hit.copies.slice().sort(), where, `seed ${seed}: ${hit.message} carries a copy in each mailbox it reached`);
		}
	}
});
