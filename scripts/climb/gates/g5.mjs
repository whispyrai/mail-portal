import { api, delay, deliver } from "../lib/runtime.mjs";
import { eml } from "../lib/mail.mjs";

async function copies(app, subject) {
	const { emails } = await api(app.baseUrl, app.cookie, `${app.mailboxPath}/emails?folder=inbox&limit=100&page=1`);
	return emails.filter((email) => email.subject === subject).length;
}

async function settled(app, subject) {
	let last = -1;
	let stableSince = Date.now();
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const count = await copies(app, subject);
		if (count !== last) {
			last = count;
			stableSince = Date.now();
		} else if (count > 0 && Date.now() - stableSince > 3_000) return count;
		await delay(250);
	}
	return last;
}

export default {
	title: "Inbound is idempotent",
	threshold: "the same Message-ID delivered 3 times leaves exactly 1 copy",
	async run(ctx) {
		const app = await ctx.app();
		const results = [];
		for (const mode of ["sequential", "concurrent"]) {
			const subject = `G5 duplicate delivery (${mode}) ${Date.now()}`;
			const raw = eml({ from: "Duplicate Sender <dupe@partner.example>", to: app.mailbox, subject, messageId: `g5-${mode}-${Date.now()}@climb.example`, date: new Date().toISOString(), text: "Same message, delivered three times." });
			const send = () => deliver(app.baseUrl, { from: "dupe@partner.example", to: app.mailbox, raw });
			if (mode === "sequential") for (let index = 0; index < 3; index++) await send();
			else await Promise.all([send(), send(), send()]);
			results.push({ mode, copies: await settled(app, subject) });
		}
		const worst = Math.max(...results.map((result) => result.copies));
		return {
			status: results.every((result) => result.copies === 1) ? "pass" : "fail",
			value: worst,
			detail: results.map((result) => `${result.mode}: ${result.copies} cop${result.copies === 1 ? "y" : "ies"} in the inbox`).join("; "),
		};
	},
};
