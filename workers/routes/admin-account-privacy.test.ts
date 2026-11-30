import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./admin.ts", import.meta.url), "utf8");

test("passwords and new people are managed from Mailboxes, not the admin console", () => {
  assert.doesNotMatch(source, /name="password"/);
  assert.doesNotMatch(source, /setUserPassword|provisionAccount/);
  assert.doesNotMatch(source, /adminApp\.post\("\/users(\/:id\/(deactivate|password))?"/);
  assert.match(source, /adminApp\.post\("\/users\/:id\/activate"/);

  assert.doesNotMatch(source, /action="\/admin\/users\/\$\{u\.id\}\/mcp-token"/);
  assert.doesNotMatch(source, /MCP token issued/);
  assert.doesNotMatch(source, /name="recoveryEmail"/);
  assert.match(source, /maskedRecoveryAddress/);
  assert.match(source, /Revoke sessions and credentials/);
});

test("the admin console no longer issues setup invitations", () => {
  assert.doesNotMatch(source, /issueSetupLink/);
  assert.doesNotMatch(source, /Resend secure setup link/);
  assert.doesNotMatch(source, /credentialRecoveryWorkflow/);
  assert.doesNotMatch(source, /purpose: "setup"/);
  assert.doesNotMatch(source, /\/admin\/users\/\$\{u\.id\}\/setup/);
});
