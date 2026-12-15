import assert from "node:assert/strict";
import test from "node:test";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { history, redo, undo } from "@tiptap/pm/history";
import { DOMSerializer, type Node as ProseNode } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection, type Transaction } from "@tiptap/pm/state";
import { ComposeOwnerBlank } from "../components/compose/ComposeOwnerBlank.ts";
import { htmlToParts, messageMime, partsToHtml, signOffFor, splitSignatureSetting, type SignatureBlock } from "../../shared/message-parts.ts";
import {
	MESSAGE_EXTENSIONS,
	MessageParts,
	locateParts,
	messageDirection,
	replaceDraft,
	restoreDocument,
	setSignature,
} from "./compose-document.ts";

// The composer's document under every kind of edit the writer and the code make, run in random orders: the parts it
// sends are always whole. No browser here: the editor's own state, plugins and serializer, as the composer runs them.

type FakeNode = { nodeType: number; text?: string; tag?: string; attributes?: [string, string][]; children?: FakeNode[] };
const VOID = new Set(["br", "img"]);
const escapeText = (text: string) => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/ /gu, "&nbsp;");
const escapeAttribute = (text: string) => escapeText(text).replace(/"/gu, "&quot;");
function element(tag: string): FakeNode & { setAttribute(name: string, value: string): void; appendChild(child: FakeNode): FakeNode } {
	const node = {
		nodeType: 1, tag, attributes: [] as [string, string][], children: [] as FakeNode[],
		setAttribute(name: string, value: string) { node.attributes.push([name, value]); },
		appendChild(child: FakeNode) { node.children.push(child); return child; },
	};
	return node;
}
const fakeDocument = {
	createElement: element,
	createTextNode: (text: string): FakeNode => ({ nodeType: 3, text }),
	createDocumentFragment: () => element(""),
};
function html(node: FakeNode): string {
	if (node.nodeType === 3) return escapeText(node.text ?? "");
	const inner = (node.children ?? []).map(html).join("");
	if (!node.tag) return inner;
	const attributes = (node.attributes ?? []).map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("");
	return VOID.has(node.tag) ? `<${node.tag}${attributes}>` : `<${node.tag}${attributes}>${inner}</${node.tag}>`;
}

const schema = getSchema([StarterKit.configure({ document: false, paragraph: false, undoRedo: false }), ...MESSAGE_EXTENSIONS, ComposeOwnerBlank]);
const serializer = DOMSerializer.fromSchema(schema);
const serialize = (doc: ProseNode) => html(serializer.serializeFragment(doc.content, { document: fakeDocument as never }) as never);

let closing = "";
const partPlugins = MessageParts.config.addProseMirrorPlugins!.call({ options: { closing: () => closing } } as never);

const fromSetting = (setting: string) => {
	const { closing: line, block } = splitSignatureSetting(setting);
	return { closing: line, block: { text: block } as SignatureBlock | null };
};
const mailboxes = [
	fromSetting("Best regards,\nRawan Adel\nWiserChat"),
	fromSetting("مع أطيب التحيات،\nفريق وايزر شات"),
	{ closing: "", block: { text: "The WiserChat team" } },
	{ closing: "Cheers,", block: { text: "Sara", logo: { url: "https://mail.example.com/logo.png", alt: "Logo" } } },
	{ closing: "", block: null },
];

function random(seed: number) {
	let value = seed;
	return () => {
		value = (value + 0x6d2b79f5) | 0;
		let t = Math.imul(value ^ (value >>> 15), 1 | value);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const WORDS = ["Thanks", "the price is", "on Sunday", "شكراً", "السعر", "يوم الأحد", "+20 10 3455 1333", "Whispyr", "sara@example.com", "  "];

type World = { state: EditorState; mailbox: (typeof mailboxes)[number] | null };

function apply(world: World, tr: Transaction | null) {
	if (tr) world.state = world.state.apply(tr);
}

function step(world: World, next: () => number) {
	const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
	const { state } = world;
	const size = state.doc.content.size;
	const at = (pos: number) => TextSelection.near(state.doc.resolve(Math.max(0, Math.min(size, pos))));
	switch (pick(["type", "type", "delete", "enter", "from", "draft", "undo", "redo", "signOff", "remove", "restore"] as const)) {
		case "type": {
			const selection = at(Math.floor(next() * size));
			apply(world, state.tr.setSelection(selection).insertText(pick(WORDS) + " "));
			return;
		}
		case "delete": {
			const from = Math.floor(next() * size);
			apply(world, state.tr.delete(from, Math.min(size, from + 1 + Math.floor(next() * 40))));
			return;
		}
		case "enter": {
			const selection = at(Math.floor(next() * size));
			if (selection.$from.parent.type.name === "paragraph") apply(world, state.tr.setSelection(selection).split(selection.from));
			return;
		}
		case "from": {
			world.mailbox = pick(mailboxes);
			closing = world.mailbox.closing;
			apply(world, setSignature(state, world.mailbox.block, world.mailbox.closing));
			return;
		}
		case "draft":
			apply(world, replaceDraft(state, {
				greeting: pick(["Hi Sara,", "أهلاً سارة،", ""]),
				body: [{ kind: "text", text: `${pick(WORDS)}\n${pick(WORDS)} ` }, { kind: "blank", id: "b:0", label: pick(["the time", "الموعد"]) }, { kind: "text", text: "." }],
			}));
			return;
		case "undo":
			undo(state, (tr) => apply(world, tr));
			return;
		case "redo":
			redo(state, (tr) => apply(world, tr));
			return;
		case "signOff": {
			const { signOff } = locateParts(state.doc);
			if (signOff) apply(world, state.tr.insertText("!", signOff.pos + signOff.node.nodeSize - 1));
			return;
		}
		case "remove":
			world.mailbox = { closing: "", block: null };
			apply(world, setSignature(state, null, ""));
			return;
		case "restore":
			apply(world, restoreDocument(state, state.doc));
			return;
	}
}

function assertWhole(world: World, context: string) {
	const { doc } = world.state;
	const counts = (name: string) => doc.content.content.filter((node) => node.type.name === name).length;
	assert.ok(counts("messageSignOff") <= 1, `${context}: one sign-off`);
	assert.ok(counts("messageSignature") <= 1, `${context}: one signature`);

	const saved = serialize(doc);
	const parts = htmlToParts(saved);
	const located = locateParts(doc);
	assert.equal(parts.signature?.text ?? null, located.signature?.node.attrs.text ?? null, `${context}: the saved signature is the one shown`);
	assert.equal(parts.signOff?.text ?? null, located.signOff?.node.textContent ?? null, `${context}: the saved sign-off is the one shown`);
	if (located.signOff && !located.signOff.node.attrs.edited && messageDirection(doc)) {
		assert.equal(parts.signOff?.text, signOffFor(closing || parts.signOff!.text, messageDirection(doc)), `${context}: a code sign-off is in the message's language`);
	}

	const sent = messageMime(saved);
	assert.deepEqual(messageMime(sent.html), sent, `${context}: sending what was sent changes nothing\n${saved}`);
	const back = htmlToParts(sent.html);
	assert.equal(back.greeting, parts.greeting, `${context}: greeting survives send`);
	assert.deepEqual(back.signOff, parts.signOff, `${context}: sign-off survives send`);
	assert.deepEqual(back.signature, parts.signature, `${context}: signature survives send`);
	if (parts.signOff?.text.trim()) assert.ok(sent.text.includes(parts.signOff.text.trim()), `${context}: the text twin carries the sign-off`);
	assert.equal(sent.html.split('data-mail-part="sign-off"').length - 1, parts.signOff ? 1 : 0, `${context}: one sign-off sent`);
	assert.equal(sent.html.split('data-mail-part="signature"').length - 1, parts.signature ? 1 : 0, `${context}: one signature sent`);
}

test("random edits, From changes, drafts and Undo never lose, move or duplicate the sign-off or signature", () => {
	for (let seed = 1; seed <= 300; seed++) {
		const next = random(seed);
		closing = mailboxes[0]!.closing;
		const opening = EditorState.create({
			schema,
			plugins: [history(), ...partPlugins],
			doc: schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create()]),
		});
		const world: World = { state: opening, mailbox: mailboxes[0]! };
		apply(world, setSignature(opening, mailboxes[0]!.block, closing));
		for (let index = 0; index < 40; index++) {
			step(world, next);
			assertWhole(world, `seed ${seed} step ${index}`);
		}
	}
});

test("the writer's own edits never take the sign-off or signature out; only a From change or Remove does", () => {
	let state = EditorState.create({ schema, plugins: [history(), ...partPlugins], doc: schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create()]) });
	closing = "Best regards,";
	state = state.apply(setSignature(state, { text: "Rawan" }, closing));
	const before = state.doc;
	// Select everything and delete, as a writer would: the selection is the body; the parts stay.
	state = state.apply(state.tr.delete(0, state.doc.content.size));
	// Plain values only: a failing assert on an editor node prints the whole schema graph and runs out of memory.
	assert.ok(state.doc.eq(before), "select all + delete leaves the parts");
	const { signOff, signature } = locateParts(state.doc);
	assert.ok(signOff && signature, "the parts are there");
	state = state.apply(state.tr.delete(signature!.pos, signature!.pos + signature!.node.nodeSize));
	assert.ok(locateParts(state.doc).signature, "a stray delete never removes the signature");
	state = state.apply(state.tr.insertText("Thanks", 1));
	state = state.apply(setSignature(state, null, ""));
	assert.equal(locateParts(state.doc).signature?.node.attrs.text ?? null, null, "Remove takes the signature");
	assert.equal(locateParts(state.doc).signOff?.node.textContent ?? null, null, "Remove takes the sign-off");
	// Undo takes back what was written, never a part: a From change after Remove can't leave Undo two sign-offs.
	closing = "Cheers,";
	state = state.apply(setSignature(state, { text: "Sara" }, closing));
	undo(state, (tr) => { state = state.apply(tr); });
	assert.equal(locateParts(state.doc).signature?.node.attrs.text, "Sara");
	assert.equal(locateParts(state.doc).signOff?.node.textContent, "Cheers,");
});

test("Undo after Select All + Delete brings the writing back with the parts", () => {
	let state = EditorState.create({ schema, plugins: [history(), ...partPlugins], doc: schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create()]) });
	closing = "Best regards,";
	state = state.apply(setSignature(state, { text: "Rawan" }, closing));
	state = state.apply(state.tr.insertText("شكراً على وقتك", 1).setTime(1_000));
	const written = state.doc;
	const { bodyTo } = locateParts(state.doc);
	state = state.apply(state.tr.setSelection(TextSelection.between(state.doc.resolve(0), state.doc.resolve(bodyTo), -1)).deleteSelection().setTime(5_000));
	assert.equal(state.doc.firstChild?.textContent, "");
	undo(state, (tr) => { state = state.apply(tr); });
	assert.ok(state.doc.eq(written), "Undo restores the writing");
});

test("typing Arabic turns a code-written sign-off Arabic; one the writer edited stays theirs", () => {
	let state = EditorState.create({ schema, plugins: [history(), ...partPlugins], doc: schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create()]) });
	closing = "Best regards,";
	state = state.apply(setSignature(state, { text: "Rawan" }, closing));
	state = state.apply(state.tr.insertText("شكراً على رسالتك", 1));
	assert.equal(locateParts(state.doc).signOff?.node.textContent, "مع أطيب التحيات،");
	const { signOff } = locateParts(state.doc);
	state = state.apply(state.tr.insertText(" جداً", signOff!.pos + signOff!.node.nodeSize - 1));
	assert.equal(locateParts(state.doc).signOff?.node.attrs.edited, true);
	state = state.apply(state.tr.insertText("Thanks for the note, see you on Sunday ", 1));
	assert.equal(locateParts(state.doc).signOff?.node.textContent, "مع أطيب التحيات، جداً");
	assert.equal(htmlToParts(partsToHtml(htmlToParts(serialize(state.doc)))).signOff?.edited, true);
});

test("the forwarded history comes out whole when the writer takes it out, and no edit adds or doubles it", () => {
	const quotedNode = () => schema.nodes.messageQuoted!.create(null, [schema.nodes.paragraph!.create(null, schema.text("Original"))]);
	let state = EditorState.create({ schema, plugins: [history(), ...partPlugins], doc: schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, schema.text("See below")), quotedNode()]) });
	const stray = state.apply(state.tr.insert(state.doc.content.size, quotedNode()));
	assert.equal(stray.doc.childCount, state.doc.childCount, "an edit never doubles the history");
	const { quoted } = locateParts(state.doc);
	state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, quoted!.pos)).deleteSelection());
	assert.equal(locateParts(state.doc).quoted?.pos ?? null, null, "the writer took it out");
	assert.equal(state.doc.textContent, "See below");
	const back = state.apply(state.tr.insert(state.doc.content.size, quotedNode()));
	assert.equal(locateParts(back.doc).quoted?.pos ?? null, null, "an edit never puts history in");
});
