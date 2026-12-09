import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const appDirectory = fileURLToPath(new URL("../", import.meta.url));
const indexStyleSheet = readFileSync(`${appDirectory}/index.css`, "utf8");
const emailListRoute = readFileSync(
	`${appDirectory}/routes/email-list.tsx`,
	"utf8",
);

test("every large portal dialog can shrink inside a mobile viewport", () => {
	const violations: string[] = [];

	for (const relativePath of globSync("**/*.tsx", { cwd: appDirectory })) {
		const source = readFileSync(`${appDirectory}/${relativePath}`, "utf8");
		const dialogTags = source.match(/<Dialog(?!\.)\b[\s\S]*?>/g) ?? [];

		for (const tag of dialogTags) {
			if (
				tag.includes('size="lg"') &&
				(!tag.includes("min-w-0") || !tag.includes("sm:min-w-[32rem]"))
			) {
				violations.push(relativePath);
			}
		}
	}

	assert.deepEqual(
		violations,
		[],
		`Large dialogs must shrink on mobile and restore Kumo's 32rem desktop minimum: ${violations.join(", ")}`,
	);
});

test("dialog portals render above application chrome and leave room for toasts", () => {
	assert.match(
		indexStyleSheet,
		/body > \[data-base-ui-portal\]:has\(> \[role="dialog"\]\)[^{]*\{[^}]*position:\s*fixed;[^}]*inset:\s*0 0 var\(--toast-room, 0px\);[^}]*z-index:\s*60;/s,
	);
});

test("toast feedback renders above open dialogs", () => {
	assert.match(
		indexStyleSheet,
		/body > \[data-base-ui-portal\]:has\(> \[role="region"\]\[aria-label="Notifications"\]\)\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*70;/s,
	);
});
