import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { registeredPaths } from "./climb/gates/g19.mjs";

test("route registration resolves path constants in the scope of each router", () => {
	const fixture = "/g19-fixture.ts";
	const content = `
		const root = '/api/v1/account';
		app.get(root, read);
		function mount(router) {
			const root = "/api/v1/mailboxes/:mailboxId/emails/:emailId/activity";
			router.get(root, list);
			const alias = root;
			router.delete(alias, remove);
		}
		app.post(\`/api/v1/mailboxes\`, create);
	`;
	const options = { noLib: true, types: [] };
	const host = ts.createCompilerHost(options);
	host.getSourceFile = (name) => name === fixture
		? ts.createSourceFile(fixture, content, ts.ScriptTarget.Latest)
		: undefined;
	const program = ts.createProgram([fixture], options, host);

	assert.deepEqual(registeredPaths(program.getSourceFile(fixture), program.getTypeChecker()), [
		["app", "get", "/api/v1/account"],
		["router", "get", "/api/v1/mailboxes/:mailboxId/emails/:emailId/activity"],
		["router", "delete", "/api/v1/mailboxes/:mailboxId/emails/:emailId/activity"],
		["app", "post", "/api/v1/mailboxes"],
	]);
});
