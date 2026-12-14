// 4. Send feedback and Undo.
import { mailboxId, progress, detail, record, formatFailure, delay } from "./harness.mjs";
import { shot, openInbox, readToasts, composeRealMessage } from "./page.mjs";

export async function verifySendFeedback(page, baseUrl, name) {
	const item = "04-send-feedback";
	const shots = [];
	const subject = "Journey send lifecycle";
	const emailId = "journey-send";
	const deliveryId = "journey-delivery";
	const date = new Date().toISOString();
	let undoUntil = new Date(Date.now() + 10_000).toISOString();
	let status = "queued";
	let submitted = false;
	// The send is an operation: the enqueue answer carries it, GET /operations lists it, and the feed carries each move.
	const operation = () => ({
		id: deliveryId, mailboxId, kind: "send", subject: { kind: "conversation", id: emailId }, emailId,
		state: status === "failed" ? "failed" : "queued", title: "journey-recipient@example.com",
		progress: null, error: status === "failed" ? { code: "ses_rejected", retryable: true } : null,
		deadlineAt: status === "failed" ? null : undoUntil, scheduled: false, resentAs: null,
		actor: { kind: "user", id: actorId }, createdAt: date, updatedAt: status === "failed" ? new Date().toISOString() : date,
	});
	const actorId = (await (await page.request.get(`${baseUrl}/api/v1/me`)).json()).id;
	await page.route("**/api/v1/mailboxes/*/emails", async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		submitted = true;
		undoUntil = new Date(Date.now() + 10_000).toISOString();
		await route.fulfill({ status: 202, json: { deliveryId, id: emailId, status, undoUntil, scheduledFor: null, replayed: false, outcome: "enqueued", operation: operation() } });
	});
	await page.route("**/api/v1/operations", (route) => route.fulfill({ json: { mailboxes: { [mailboxId]: submitted ? [operation()] : [] } } }));
	await page.route("**/api/v1/changes", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		if (submitted && body.mailboxes?.[mailboxId]) body.mailboxes[mailboxId].operations = [operation()];
		await route.fulfill({ response, json: body });
	});
	await page.route("**/api/v1/mailboxes/*/emails?*", (route) => {
		if (new URL(route.request().url()).searchParams.get("folder") !== "outbox") return route.fallback();
		return route.fulfill({ json: { emails: [{
			id: emailId, conversation_id: emailId, folder_id: "outbox", subject,
			sender: mailboxId, recipient: "journey-recipient@example.com", date,
			read: true, snippet: "Sending from the polish journey verification.",
		}], totalCount: 1 } });
	});
	try {
		await openInbox(page, baseUrl);
		await composeRealMessage(page, "Sending from the polish journey verification.", subject);
		await page.getByRole("button", { name: "Send", exact: true }).click();
		const notices = page.getByRole("region", { name: "Notifications" });
		// The toast counts down the Undo window, naming the recipient, and ends with its countdown.
		const countdown = notices.getByText(/^Sending to journey-recipient@example\.com in\s\d+\ss$/);
		await countdown.waitFor();
		await notices.getByRole("button", { name: "Undo", exact: true }).waitFor();
		if (!submitted) throw new Error("Send did not enqueue a message");
		const save = async (label) => {
			const path = shot(name, item, label);
			await page.screenshot({ path });
			shots.push(path);
		};
		await save("sending");

		if (name === "mobile") await page.getByRole("button", { name: "Mail menu", exact: true }).click();
		await page.getByRole("link", { name: "Sent", exact: true }).first().click();
		await page.waitForURL((url) => url.pathname.endsWith("/sent"));
		await countdown.waitFor();
		await save("away-mid-send");
		await page.goBack();
		await page.waitForURL((url) => url.pathname === "/inbox");
		const pending = (await readToasts(page)).filter((toast) => toast.text.startsWith("Sending"));
		if (pending.length !== 1) throw new Error(`Expected one sending notice after returning, got ${pending.length}`);

		status = "failed";
		await notices.getByText("Couldn’t send", { exact: true }).waitFor();
		await notices.getByText(/The message could not be sent/).waitFor();
		const outlived = (await readToasts(page)).filter((toast) => toast.text.startsWith("Sending"));
		if (outlived.length) throw new Error(`The sending notice outlived its countdown: ${JSON.stringify(outlived)}`);
		await save("resolved");
		await notices.getByRole("button", { name: "Open message" }).click();
		await page.waitForURL((url) => url.pathname.endsWith(`/open/${emailId}`));
		await save("opened");
		record(item, name, "PASS", "Sending and Undo survive in-app navigation. The failure shows its reason and opens the message that failed.", shots);
	} catch (error) {
		const path = shot(name, item, "error");
		await page.screenshot({ path }).catch(() => {});
		record(item, name, "FAIL", formatFailure(error), [...shots, path]);
	}
}

export async function verifyUndo(page, baseUrl, name) {
	const item = "04b-undo";
	const shots = [];
	const problems = [];
	try {
		await openInbox(page, baseUrl);
		await delay(500);
		await composeRealMessage(
			page,
			"This message is cancelled inside the undo window.",
			"Journey undo window",
		);
		await page.getByRole("button", { name: /^Send$/ }).first().click();
		await delay(900);
		const undo = page.getByRole("button", { name: "Undo" }).first();
		if (!(await undo.count())) {
			const noUndoShot = shot(name, item, "no-undo");
			await page.screenshot({ path: noUndoShot });
			record(item, name, "PARTIAL",
				`no Undo action appeared within 900ms of send; toasts ${JSON.stringify(await readToasts(page))}`,
				[noUndoShot]);
			return;
		}
		const cancelCalls = [];
		const onCancel = async (response) => {
			const path = new URL(response.url()).pathname;
			if (/operations\/[^/]+\/cancel/.test(path)) {
				cancelCalls.push({ path, status: response.status(), body: (await response.text().catch(() => "")).slice(0, 200) });
			}
		};
		page.on("response", onCancel);
		await undo.click();
		await delay(4_000);
		const undoShot = shot(name, item, "cancelled");
		await page.screenshot({ path: undoShot });
		shots.push(undoShot);
		const toasts = await readToasts(page);
		const bodyText = await page.locator("body").innerText();
		page.off("response", onCancel);
		detail(`${name} undo toasts ${JSON.stringify(toasts)} cancelCalls ${JSON.stringify(cancelCalls)}`);
		if (cancelCalls.length === 0) {
			problems.push("clicking Undo issued no cancel request");
		} else if (cancelCalls[0].status >= 300) {
			problems.push(`cancel request failed: ${JSON.stringify(cancelCalls[0])}`);
		}
		if (!/Send canceled/i.test(bodyText)) {
			problems.push(`no "Send canceled" confirmation; toasts ${JSON.stringify(toasts)}; cancel ${JSON.stringify(cancelCalls)}`);
		}
		if (toasts.some((t) => /Couldn.t send|Still sending/i.test(t.text))) {
			problems.push("a cancelled send still resolved to a failure/timeout toast");
		}
		record(item, name, problems.length === 0 ? "PASS" : "FAIL", problems.length === 0
			? "Undo inside the window cancels and confirms; no stale failure toast follows"
			: problems.join(" | "), shots);
	} catch (error) {
		const failShot = shot(name, item, "error");
		await page.screenshot({ path: failShot, fullPage: true }).catch(() => {});
		record(item, name, "FAIL", `threw: ${formatFailure(error)}`, [failShot]);
	}
}
