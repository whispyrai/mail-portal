import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const app = new URL("../../", import.meta.url);

test("a relationship brief reaches the model only through an explicit request", async () => {
	const [query, service] = await Promise.all([
		readFile(new URL("queries/relationship-brief.ts", app), "utf8"),
		readFile(new URL("services/relationship-brief.ts", app), "utf8"),
	]);
	assert.match(query, /queryFn: skipToken/);
	assert.match(query, /useMutation/);
	assert.match(query, /controller\.abort\(\)/);
	assert.match(query, /isAttemptActive/);
	assert.doesNotMatch(query, /refetchInterval/);
	assert.match(service, /method: "POST"/);
	assert.match(service, /JSON\.stringify\(\{ refresh: input\.refresh \}\)/);
	assert.doesNotMatch(service, /method: "GET"/);
});
