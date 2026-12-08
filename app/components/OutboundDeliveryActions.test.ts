import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const component = readFileSync(
	new URL("./OutboundDeliveryActions.tsx", import.meta.url),
	"utf8",
);

test("Outbox controls expose keyboard and touch accessible action state", () => {
	assert.match(component, /type="button"/);
	assert.match(component, /onKeyDown=\{\(event\) => event\.stopPropagation\(\)\}/);
	assert.match(component, /aria-live="polite"/);
	assert.match(component, /aria-busy=\{isPending\}/);
	assert.match(component, /role="alert"/);
	assert.match(component, /lastErrorCode/);
	assert.match(component, /sr-only sm:not-sr-only sm:block/);
	assert.match(component, /Retry anyway/);
});

test("unknown delivery retry requires explicit duplicate-risk confirmation", () => {
	assert.match(component, /requiresDuplicateRiskConfirmation/);
	assert.match(component, /ask\(\{/);
	assert.match(component, /could send it twice/);
});
