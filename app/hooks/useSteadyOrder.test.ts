import assert from "node:assert/strict";
import test from "node:test";
import { keepPlaces } from "./useSteadyOrder.ts";

const same = (row: string) => row;
const placesOf = (rows: string[]) => new Map(rows.map((row, index) => [row, index]));

test("a row answered and sorted lower by the list stays where it was seen", () => {
	assert.deepEqual(keepPlaces(["B", "C", "A", "D"], same, placesOf(["A", "B", "C", "D"])), ["A", "B", "C", "D"]);
});

test("new mail takes its own place at the top, and a next page comes in below", () => {
	assert.deepEqual(keepPlaces(["X", "B", "C", "A", "D"], same, placesOf(["A", "B", "C", "D"])), ["X", "A", "B", "C", "D"]);
	assert.deepEqual(keepPlaces(["B", "A", "E", "F"], same, placesOf(["A", "B"])), ["A", "B", "E", "F"]);
});

test("a row that left closes its gap without moving the others", () => {
	assert.deepEqual(keepPlaces(["C", "A", "D"], same, placesOf(["A", "B", "C", "D"])), ["A", "C", "D"]);
});
