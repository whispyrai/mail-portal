import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("every isolated environment ships the scheduled maintenance entrypoint", () => {
  const app = readFileSync(new URL("../app.ts", import.meta.url), "utf8");
  const config = readFileSync(
    new URL("../../wrangler.jsonc", import.meta.url),
    "utf8",
  );
  const verifier = readFileSync(
    new URL("../../scripts/verify-built-environment.mjs", import.meta.url),
    "utf8",
  );
  assert.match(app, /async scheduled\(controller: ScheduledController, env: Env\)/);
  assert.match(app, /runScheduledMaintenance\(env, controller\)/);
  const exactCronTopology =
    /"crons": \["\* \* \* \* \*", "\*\/5 \* \* \* \*", "17 \* \* \* \*"\]/g;
  // The top-level template plus the whispyr, wiser, marquista, and 1997visuals envs.
  assert.equal(config.match(exactCronTopology)?.length, 5);
  assert.match(verifier, /Cron schedules/);
});
