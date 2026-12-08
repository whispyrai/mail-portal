import { eml, pixelPng } from "./mail.mjs";

export const CORPUS_VERSION = 5;
const HOUR = 3_600_000;

const paragraph = (lead, count = 3) => Array.from({ length: count }, (_, index) => `<p>${lead} ${index + 1}: the numbers above stand, and we would like your answer before Thursday.</p>`).join("");

/**
 * G1 ground truth. Each conversation lists its messages oldest first; `folder` is
 * where the message ends up and `read` its final state. Subject edits, forwards
 * and cross-folder threads are the shapes the scorecard names.
 */
export const countThreads = [
	{ key: "subject-edit", messages: [
		{ subject: "Budget for the Q1 campaign", folder: "inbox", read: true },
		{ subject: "Re: Budget for the Q1 campaign", folder: "inbox", read: false },
		{ subject: "Budget for the Q1 campaign (revised numbers)", folder: "inbox", read: false },
		{ subject: "Re: Budget for the Q1 campaign (revised numbers)", folder: "inbox", read: false },
	] },
	{ key: "renamed-twice", messages: [
		{ subject: "Shoot schedule", folder: "inbox", read: true },
		{ subject: "Re: Shoot schedule", folder: "inbox", read: true },
		{ subject: "Shoot schedule - moved to Sunday", folder: "inbox", read: false },
		{ subject: "Shoot schedule - final", folder: "inbox", read: false },
		{ subject: "Re: Shoot schedule - final", folder: "inbox", read: true },
	] },
	{ key: "forward-in-thread", messages: [
		{ subject: "Site visit photos", folder: "inbox", read: true },
		{ subject: "Fwd: Site visit photos", folder: "inbox", read: false },
	] },
	{ key: "across-folders", messages: [
		{ subject: "Contract draft v3", folder: "archive", read: true },
		{ subject: "Re: Contract draft v3", folder: "inbox", read: false },
		{ subject: "Re: Contract draft v3", folder: "archive", read: false },
	] },
	{ key: "archived-only", messages: [
		{ subject: "Invoice 2291", folder: "archive", read: false },
		{ subject: "Re: Invoice 2291", folder: "archive", read: true },
	] },
	...Array.from({ length: 10 }, (_, index) => ({ key: `single-${index}`, messages: [
		{ subject: `Quick question number ${index + 1}`, folder: "inbox", read: index % 2 === 0 },
	] })),
];

const arabic = [
	{ name: "منى عبد الرحمن", subject: "عرض سعر للحملة الرمضانية", body: "صباح الخير، نرسل لكم عرض السعر النهائي للحملة. نرجو المراجعة والرد قبل يوم الخميس." },
	{ name: "كريم السيد", subject: "موعد التصوير يوم الأحد", body: "تم تأكيد موعد التصوير يوم الأحد الساعة العاشرة صباحاً في الاستوديو." },
	{ name: "Salma Nabil", subject: "Re: الشقة في التجمع الخامس", body: "أهلاً، الشقة ما زالت متاحة. Please call me back today if you are interested." },
];

/** G3 corpus: the shapes real mail takes. `css` marks fixtures whose look depends on a <style> block. */
export function bodyFixtures() {
	const list = [];
	const add = (name, spec) => list.push({ name, ...spec });
	for (let index = 0; index < 8; index++) {
		add(`newsletter-style-${index}`, { css: true, html: `<html><head><style>
			.wrap{max-width:600px;margin:0 auto;font-family:Georgia,serif}
			.probe-head{color:rgb(${20 + index}, 60, 140);font-size:${22 + index}px;text-align:center}
			.probe-cta{background-color:rgb(230, ${80 + index * 10}, 20);color:rgb(255, 255, 255);padding:12px}
			.probe-hidden{display:none}
			@media (max-width: 480px){.probe-head{font-size:18px}}
		</style></head><body><div class="wrap"><h1 class="probe-head">Weekly digest ${index + 1}</h1>${paragraph(`Story ${index + 1}`, 4)}<a class="probe-cta" href="https://example.com/read">Read more</a><div class="probe-hidden">preheader text that must stay hidden</div></div></body></html>` });
	}
	for (let index = 0; index < 6; index++) {
		const cid = `logo-${index}@climb.example`;
		const src = index % 2 ? `CID:${cid.toUpperCase()}` : `cid:${cid}`;
		add(`cid-image-${index}`, { html: `<p>Inline logo below (${index}).</p><img alt="inline ${index}" src="${src}" width="48" height="48"><p>Signed, the studio.</p>`, attachments: [{ filename: `logo-${index}.png`, contentType: "image/png", content: pixelPng, cid }] });
	}
	for (let index = 0; index < 4; index++) {
		add(`vh-wrapper-${index}`, { html: `<div style="height:${index % 2 ? "100vh" : "100%"};overflow:${index < 2 ? "auto" : "hidden"}">${paragraph("Wrapped line", 20)}</div>` });
	}
	for (let index = 0; index < 5; index++) {
		add(`wide-table-${index}`, { html: `<table width="100%" style="background:#eeeeee"><tr><td align="center"><table width="${600 + index * 50}" style="width:${600 + index * 50}px;background:#ffffff"><tr><td style="padding:24px"><h2>Verify your sign-in</h2><p style="font-size:36px;letter-spacing:10px">${516170 + index}</p>${paragraph("Security note", 2)}</td></tr></table></td></tr></table>` });
	}
	const plain = [
		"Hi,\n\nShort plain text message.\n\nThanks",
		`Long line ${"without breaks ".repeat(80)}\nend`,
		"See https://drive.google.com/drive/folders/abc123 for the files.\n\n> quoted earlier reply\n> second quoted line\n\nBest",
		`${"Line of a long plain text letter.\n".repeat(300)}`,
		"Tab\tseparated\tcolumns\nand    spaced    columns",
		"Emoji check 🎬🎉 and symbols © ® ™",
	];
	plain.forEach((text, index) => add(`plain-${index}`, { text }));
	arabic.forEach((entry, index) => {
		add(`arabic-html-${index}`, { html: `<div>${entry.body}</div><p>${entry.body}</p>` });
		add(`arabic-plain-${index}`, { text: `${entry.body}\n\nمع التحية` });
	});
	add("arabic-rtl-dir", { html: `<div dir="rtl" style="text-align:right">${arabic[0].body}</div>` });
	add("html-and-text", { text: "Plain alternative", html: "<p><b>Rich</b> alternative</p>" });
	add("malformed-html", { html: "<div><p>Unclosed paragraph<div><table><tr><td>cell<td>cell 2</table><b>bold never closed" });
	add("html-entities", { html: "<p>Caf&eacute; &amp; r&eacute;sum&eacute; &mdash; &#x2713; done &lt;tag&gt;</p>" });
	add("dark-meta", { html: `<html><head><meta name="color-scheme" content="light dark"><style>body{background:#111;color:#eee}</style></head><body><p>Dark styled mail body.</p></body></html>` });
	add("big-body", { html: `<div>${paragraph("Big body", 600)}</div>` });
	add("images-remote", { html: `<p>Hero below.</p><img src="https://images.example.com/hero.png" width="600" height="300" alt="hero"><p>Tail text after the image.</p>` });
	add("script-and-form", { html: `<p>Visible part.</p><script>document.body.innerHTML=''</script><form action="https://example.com"><input name="q"><button>Go</button></form>` });
	add("only-image", { html: `<img src="https://images.example.com/only.png" width="600" height="800" alt="Poster">` });
	add("empty-body", { text: "" });
	add("whitespace-body", { html: "<p>&nbsp;</p><div>   </div>" });
	add("attachment-only", { text: undefined, html: undefined, attachments: [{ filename: "brief.pdf", contentType: "application/pdf", content: Buffer.from("%PDF-1.4\n%climb\n") }] });
	add("windows-1256", { raw: ["Content-Type: text/plain; charset=windows-1256", "Content-Transfer-Encoding: base64", "", Buffer.from([0xc7, 0xe1, 0xd3, 0xe1, 0xc7, 0xe3, 0x20, 0xda, 0xe1, 0xed, 0xdf, 0xe3]).toString("base64")].join("\r\n") });
	add("quoted-printable", { raw: ["Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: quoted-printable", "", "<p>Quoted=20printable body with a soft=\r\n break and =E2=9C=93 check.</p>"].join("\r\n") });
	return list;
}

function dateAt(base, offsetHours) {
	return new Date(base - offsetHours * HOUR).toISOString();
}

/** Every message the fixture mailbox receives, oldest first, with what the gates need to find it. */
export function corpus({ mailbox, base = Date.now() }) {
	const messages = [];
	let hour = 400;
	for (const thread of countThreads) {
		const ids = [];
		thread.messages.forEach((message, index) => {
			const messageId = `${thread.key}-${index}@climb.example`;
			messages.push({
				group: "count",
				thread: thread.key,
				folder: message.folder,
				read: message.read,
				messageId,
				from: index % 2 ? "Nadia Farouk <nadia@partner.example>" : "Omar Hany <omar@studio.example>",
				raw: eml({ from: index % 2 ? "Nadia Farouk <nadia@partner.example>" : "Omar Hany <omar@studio.example>", to: mailbox, subject: message.subject, messageId, inReplyTo: ids.at(-1), references: [...ids], date: dateAt(base, hour--), html: `<p>${message.subject}: message ${index + 1} of the ${thread.key} thread.</p>` }),
			});
			ids.push(messageId);
		});
	}
	bodyFixtures().forEach((fixture, index) => {
		const messageId = `body-${fixture.name}@climb.example`;
		const subject = `[G3-${String(index).padStart(2, "0")}] ${fixture.name}`;
		messages.push({ group: "body", fixture, messageId, folder: "inbox", read: true, subject, from: "Fixture Sender <fixtures@newsletter.example>", raw: eml({ from: "Fixture Sender <fixtures@newsletter.example>", to: mailbox, subject, messageId, date: dateAt(base, hour--), text: fixture.text, html: fixture.html, attachments: fixture.attachments, raw: fixture.raw }) });
	});
	arabic.forEach((entry, index) => {
		const messageId = `arabic-${index}@climb.example`;
		messages.push({ group: "arabic", messageId, folder: "inbox", read: false, subject: entry.subject, from: `${entry.name} <arabic${index}@partner.example>`, raw: eml({ from: `${entry.name} <arabic${index}@partner.example>`, to: mailbox, subject: entry.subject, messageId, date: dateAt(base, hour--), text: entry.body, html: `<p>${entry.body}</p>` }) });
	});
	return messages;
}
