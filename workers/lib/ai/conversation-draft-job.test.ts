import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationDraftJob } from "./conversation-draft-job.ts";
import { fixture, mailboxId } from "./writing-fixture.test.ts";

test("a click joins the running draft and a closed composer leaves the draft available", async () => {
	const f = fixture([]);
	const first = conversationDraftJob(f.env, mailboxId, ["reply", "conversation", "latest"]);
	const second = conversationDraftJob(f.env, mailboxId, ["reply", "conversation", "latest"]);
	const controller = new AbortController();
	const work: Promise<unknown>[] = [];
	let started!: () => void;
	let finish!: (draft: string) => void;
	const generating = new Promise<void>((resolve) => { started = resolve; });
	const finished = new Promise<string>((resolve) => { finish = resolve; });
	const abandoned = first.run(() => {
		started();
		return finished;
	}, controller.signal, (task) => work.push(task));
	await generating;
	assert.equal(await second.ready(), null);
	const clicked = second.run(async () => assert.fail("draft generation started twice"));
	controller.abort();
	await assert.rejects(abandoned, { name: "AbortError" });
	finish("ready");
	assert.equal(await clicked, "ready");
	assert.equal(await second.ready(), "ready");
	await Promise.all(work);
});
