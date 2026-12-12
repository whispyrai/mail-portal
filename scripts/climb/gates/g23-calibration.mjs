import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mapPool } from "../../../workers/lib/ai/gate-practice.mjs";
import { judgeDraftBatch, sendable } from "./g23-judge.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex").slice(0, 20);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));

export async function calibrateJudge(out) {
	const home = homedir();
	const owner = join(home, "Documents/hesham-os/wiserchat/initiatives/team-mail-portal/climb");
	const mail = join(home, "climb/mail/scratch");
	const { set, labels } = json(process.env.CLIMB_G23_OWNER_LABELS ?? join(owner, "g23-hesham-labels.json"));
	const page = readFileSync(process.env.CLIMB_G23_OWNER_PAGE ?? join(owner, "g23-labels.html"), "utf8");
	const cases = JSON.parse(/<script type="application\/json" id="cases">([^]*?)<\/script>/u.exec(page)?.[1] ?? "null");
	const key = json(process.env.CLIMB_G23_OWNER_KEY ?? join(mail, "v12/g23-labels.key.json"));
	const old = new Map(key.map(({ id, expected }) => [id, expected]));
	const expected = new Map(labels.map(({ id, sendable }) => [id, sendable]));
	const ids = cases?.map(({ id }) => id);
	if (ids?.length !== 25 || new Set(ids).size !== 25 || old.size !== 25 || expected.size !== 25 ||
		ids.some((id) => typeof old.get(id) !== "boolean" || typeof expected.get(id) !== "boolean") ||
		set !== "mail-g23-labels-" + hash(ids.join(":"))) throw new Error("G23 calibration needs the original 25 fully labelled drafts");
	const baseline = json(join(mail, "drafts-net/drafts.json"));
	const sources = new Map(baseline.map((r) => [hash(JSON.stringify([r.brand, r.id, "baseline"])), r]));
	const inputs = cases.map((c, i) => {
		const r = sources.get(c.id);
		if (!r || [r.text, r.signature].filter(Boolean).join("\n\n") !== c.body) {
			throw new Error("Calibration source does not match the reviewed draft");
		}
		const { writer, shared, company, samples, thread, text, signature, ownerBlanks, sentAnswers } = r;
		return {
			reviewId: c.id, split: i % 5 < 3 ? "development" : "holdOut",
			ballot: { id: randomUUID(), moment: "reply", writer, shared, company, samples, thread, draft: text,
				configuredSignature: signature, ownerBlanks: ownerBlanks ?? [], sentAnswers },
		};
	});
	const batches = Array.from({ length: 5 }, (_, i) => inputs.slice(i * 5, i * 5 + 5));
	const judged = await mapPool(batches, 3, (batch, i) => judgeDraftBatch(batch.map(({ ballot }) => ballot), out, 3, `calibration-${i}`));
	const votes = new Map(judged.flatMap((result) => result.votes).map((vote) => [vote.id, vote]));
	const rows = inputs.map(({ reviewId: id, split, ballot }) => ({
		id, split, ownerSendable: expected.get(id), priorSendable: old.get(id), vote: votes.get(ballot.id),
	}));
	const score = (group) => ({
		labelled: group.length,
		ownerSendable: group.filter((row) => row.ownerSendable).length,
		priorSendable: group.filter((row) => row.priorSendable).length,
		judgeSendable: group.filter((row) => sendable(row.vote)).length,
		priorAgreements: group.filter((row) => row.ownerSendable === row.priorSendable).length,
		agreements: group.filter((row) => row.ownerSendable === sendable(row.vote)).length,
	});
	const result = { ...score(rows), development: score(rows.filter((row) => row.split === "development")),
		holdOut: score(rows.filter((row) => row.split === "holdOut")) };
	writeFileSync(join(out, "calibration.json"), JSON.stringify({ ...result, rows, ballots: judged.flatMap((batch) => batch.ballots) }, null, 2), { mode: 0o600 });
	return { ...result, passed: result.agreements >= 23 };
}
