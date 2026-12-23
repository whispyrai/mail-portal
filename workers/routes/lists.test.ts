import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { listRoutes } from "./lists.ts";

test("a page size that is no whole number is refused before any mailbox is read", async () => {
	const app = new Hono<{ Variables: { session?: unknown } }>();
	app.use("*", async (c, next) => { c.set("session", { sub: "u" }); await next(); });
	app.route("/", listRoutes as never);
	for (const limit of ["2.5", "abc"]) assert.equal((await app.request(`/api/v1/lists/inbox?limit=${limit}`, {}, {})).status, 400, limit);
});
