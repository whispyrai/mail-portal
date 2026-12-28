// A seeded mail world of one brand, served locally until Ctrl+C. The same command later serves the same world.
// npm run world -- [whispyr|wiser|marquista|1997visuals|byoutak] [--port 5400] [--fresh]
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { port: { type: "string", default: "5400" }, fresh: { type: "boolean" } } });
process.env.CLIMB_BRAND = positionals[0] ?? "whispyr";
process.env.CLIMB_GATES_WORK ??= join(homedir(), "climb/mail/worlds", process.env.CLIMB_BRAND);
const { admin, api, deliver, delay, domain, ensureBuild, migrate, sessionCookie, startApp, work } = await import("./lib/runtime.mjs");
const { eml } = await import("./lib/mail.mjs");

const log = (line) => console.error(`  ${line}`);
const at = (name) => `${name}@${domain}`;
const password = admin.password;
const people = [["aley", "Aley Hassan"], ["mona", "منى سمير"], ["solo", "Karim Adel"], ["many", "Omar Fathy"]];
const shared = ["hello", "sales", "support", "accounts", "careers", "events", "finance", "legal", "marketing", "partners", "press", "production", "projects", "seo", "studio"];
const minutes = (count) => new Date(Date.now() - count * 60_000).toISOString();

async function seed(app) {
	const cookie = await sessionCookie(app.baseUrl);
	const call = (path, body) => api(app.baseUrl, cookie, path, body && { method: "POST", body });
	log(`making ${people.length} people and ${shared.length} shared mailboxes`);
	for (const [name, label] of people) await call("/api/v1/mailboxes", { email: at(name), name: label, password });
	for (const name of shared) await call("/api/v1/mailboxes", { email: at(name), name: `${name[0].toUpperCase()}${name.slice(1)}` });
	const ids = Object.fromEntries((await call("/api/v1/admin/people")).people.map((person) => [person.email, person.id]));
	const join = (mailbox, person) => call(`/api/v1/admin/shared-mailboxes/${encodeURIComponent(at(mailbox))}/members`, { userId: ids[person] });
	for (const name of shared) await join(name, at("many"));
	for (const name of shared.slice(0, 3)) for (const person of [admin.email, at("aley")]) await join(name, person);

	let made = 0;
	const message = (mail) => ({ messageId: `world-${++made}@mail.example`, references: mail.inReplyTo ? [mail.inReplyTo] : [], ...mail });
	const past = async (mailbox, mail) => {
		const raw = eml(message({ to: mailbox, ...mail }));
		// A path that ends in ".com" is served as a public file, without the session.
		const response = await fetch(`${app.baseUrl}/admin/import/${encodeURIComponent(mailbox).replaceAll(".", "%2E")}?folder=${mail.folder ?? "Inbox"}`, { method: "POST", headers: { cookie, origin: app.baseUrl, "content-type": "message/rfc822" }, body: raw });
		if (response.status !== 201) throw new Error(`import -> ${response.status} ${(await response.text()).slice(0, 300)}`);
	};
	const now = (to, mail) => deliver(app.baseUrl, { from: /<([^>]+)>/.exec(mail.from)[1], to, raw: eml(message({ to, date: new Date().toISOString(), ...mail })) });

	log("importing older mail");
	const me = admin.email;
	const news = ["Notion", "Figma", "Stripe", "Canva", "Vercel", "Linear", "Dropbox", "Shopify"];
	const digest = (name, index) => ({ from: `${name} <news@${name.toLowerCase()}.example>`, subject: `${name} weekly, issue ${index + 1}`, text: `What changed at ${name} this week, and three things to try before Sunday.`, headers: [`List-Unsubscribe: <https://${name.toLowerCase()}.example/unsubscribe>`] });
	for (let index = 0; index < 140; index++) await past(at("hello"), { ...digest(news[index % news.length], index), date: minutes(300 + index * 170) });
	for (let index = 0; index < 34; index++) await past(me, { ...digest(news[index % news.length], index), date: minutes(400 + index * 700) });
	const quote = { from: "Dalia Mansour <dalia@nile-foods.example>", subject: "Quote for the Ramadan campaign", date: minutes(3_100), text: "Hi, could you send the final quote for the three films? We decide on Thursday.", messageId: "quote-1@nile-foods.example" };
	await past(me, quote);
	await past(me, { folder: "Sent", from: me, to: "dalia@nile-foods.example", subject: `Re: ${quote.subject}`, date: minutes(2_900), text: "Hi Dalia, the quote is attached. The price holds until the end of the month.", inReplyTo: quote.messageId });
	await past(me, { from: "كريم السيد <karim@studio-cairo.example>", subject: "موعد التصوير يوم الأحد", date: minutes(1_500), text: "صباح الخير،\n\nتم تأكيد موعد التصوير يوم الأحد الساعة العاشرة صباحاً في الاستوديو. نرجو إرسال قائمة المعدات قبل يوم الخميس.\n\nمع التحية،\nكريم" });
	for (const name of ["sales", "support", "aley", "solo"]) for (let index = 0; index < 4; index++) await past(at(name), { from: `Client ${index + 1} <client${index + 1}@partner.example>`, subject: ["Can we move the call?", "Invoice for November", "Access to the shared folder", "Two questions about the plan"][index], date: minutes(700 + index * 900), text: "Hello, please have a look when you can and tell me what suits you." });

	log("delivering today's mail");
	await now(me, { from: "Dalia Mansour <dalia@nile-foods.example>", subject: `Re: ${quote.subject}`, text: "Thank you, this works for us. Can we sign on Sunday?", inReplyTo: quote.messageId });
	const both = { from: "Hany Lotfy <hany@delta-group.example>", messageId: "both@delta-group.example", subject: "Contract for the new branch", text: "Hello both, the signed contract is ready. Who should receive it?", to: `${me}, ${at("sales")}` };
	for (const to of [me, at("sales")]) await now(to, both);
	for (const [index, name] of shared.entries()) if (index > 2 && index % 2) await now(at(name), { from: "Youssef Amin <youssef@agency.example>", subject: `A question for ${name}`, text: "Who is the right person to talk to about this?" });
	for (const name of ["support", "solo", "aley", "mona"]) await now(at(name), { from: "منى عبد الرحمن <mona@partner.example>", subject: "عرض سعر للحملة", text: "صباح الخير، نرسل لكم عرض السعر النهائي للحملة. نرجو المراجعة والرد قبل يوم الخميس." });
	await now(me, { from: "Prize Desk <win@prizes.example>", subject: "You have won a gift card", text: "Claim your prize today." });
	for (const to of [me, at("solo")]) await now(to, { from: "GitHub <noreply@github.example>", subject: "Your verification code is 481 516", text: "Use 481 516 to finish signing in. The code works for 10 minutes." });

	const inbox = async (mailbox, items = [], cursor = "") => {
		const page = await call(`/api/v1/lists/inbox?${new URLSearchParams({ mailbox, limit: "50", ...(cursor && { cursor }) })}`);
		return page.nextCursor ? inbox(mailbox, [...items, ...page.items], page.nextCursor) : [...items, ...page.items];
	};
	let rows = [];
	for (let attempt = 0; attempt < 60 && !["gift card", "verification", "Contract"].every((word) => rows.some((row) => row.subject.includes(word))); attempt++) {
		await delay(1_000);
		rows = await inbox(me);
	}
	const act = async (mailbox, command, some) => {
		for (let start = 0; start < some.length; start += 50) await call(`/api/v1/mailboxes/${encodeURIComponent(mailbox)}/commands`, { command, conversationIds: some.slice(start, start + 50).map((row) => row.conversation_id) });
	};
	await act(me, { kind: "place", place: "junk" }, rows.filter((row) => row.subject.includes("gift card")));
	// Imported mail arrives read: the big unread pile is hello's, and a few rows of everyone's.
	await act(at("hello"), { kind: "read", read: false }, await inbox(at("hello")));
	await act(me, { kind: "read", read: false }, rows.slice(5, 8));
	for (const name of ["sales", "support"]) await act(at(name), { kind: "read", read: false }, (await inbox(at(name))).slice(0, 2));
}

function vapidKeys() {
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const { x, y, d } = { ...publicKey.export({ format: "jwk" }), ...privateKey.export({ format: "jwk" }) };
	return { VAPID_PUBLIC_KEY: Buffer.concat([Buffer.from([4]), Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]).toString("base64url"), VAPID_PRIVATE_KEY: d };
}

await ensureBuild(log);
const current = join(work, "world.json");
const kept = !values.fresh && existsSync(current) ? JSON.parse(readFileSync(current, "utf8")) : null;
const world = kept ?? { dir: join(work, `world-${Date.now()}`), bindings: vapidKeys() };
mkdirSync(world.dir, { recursive: true });
await migrate(world.dir);
const app = await startApp({ stateDir: world.dir, port: Number(values.port), bindings: world.bindings });
let stopping = false;
const stop = async () => {
	if (stopping) return;
	stopping = true;
	await app.stop();
	process.exit();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
if (!kept) {
	await seed(app);
	writeFileSync(current, JSON.stringify(world));
}
console.log(`${app.baseUrl}  password for everyone: ${password}
  ${admin.email}  administrator, 3 shared mailboxes, teammates
  ${at("solo")}  one mailbox
  ${at("many")}  16 mailboxes
  ${at("aley")}  3 shared mailboxes, not an administrator`);
