import assert from "node:assert/strict";
import {
	createHash,
	generateKeyPairSync,
	sign,
	type KeyObject,
} from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import test from "node:test";
import type {
	AuthenticationResponseJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Env } from "../types.ts";
import {
	passkeyLoginOptions,
	passkeySession,
	passkeySetupOptions,
	savePasskey,
	type PasskeySite,
} from "./passkeys.ts";
import { revokeUserCredentials, setUserPassword } from "./users.ts";

class Statement {
	#values: unknown[] = [];
	readonly #db: DatabaseSync;
	readonly #sql: string;
	constructor(db: DatabaseSync, sql: string) {
		this.#db = db;
		this.#sql = sql;
	}
	bind(...values: unknown[]) {
		this.#values = values;
		return this;
	}
	async run() {
		return this.runSync();
	}
	async first<T>() {
		return (this.statement().get(...this.#values) as T | undefined) ?? null;
	}
	async all<T>() {
		return { success: true, results: this.statement().all(...this.#values) as T[] };
	}
	runSync() {
		return { success: true, results: this.statement().all(...this.#values) };
	}
	private statement(): StatementSync {
		return this.#db.prepare(this.#sql);
	}
}

function portal() {
	const db = new DatabaseSync(":memory:");
	db.exec("PRAGMA foreign_keys = ON");
	const migrations = new URL("../../migrations/", import.meta.url);
	for (const migration of readdirSync(migrations).sort()) {
		db.exec(readFileSync(new URL(migration, migrations), "utf8"));
	}
	db.exec(`
		INSERT INTO users (
			id, email, password_hash, password_salt, session_version, role, is_active,
			mailbox_address, created_at, updated_at
		) VALUES
			('usr_sara', 'sara@whispyrcrm.com', 'hash', 'salt', 1, 'AGENT', 1,
			 'sara@whispyrcrm.com', 1, 1),
			('usr_omar', 'omar@whispyrcrm.com', 'hash', 'salt', 1, 'AGENT', 1,
			 'omar@whispyrcrm.com', 1, 1);
	`);
	const env = {
		JWT_SECRET: "test-secret",
		DB: {
			prepare: (sql: string) => new Statement(db, sql),
			async batch(statements: Statement[]) {
				return statements.map((statement) => statement.runSync());
			},
		},
	} as unknown as Env;
	return { db, env };
}

const site: PasskeySite = {
	origin: "https://mail.whispyrcrm.com",
	rpID: "mail.whispyrcrm.com",
};
const sara = { id: "usr_sara", email: "sara@whispyrcrm.com", session_version: 1 };
const omar = { id: "usr_omar", email: "omar@whispyrcrm.com", session_version: 1 };

const sha256 = (data: Uint8Array | string) =>
	createHash("sha256").update(data).digest();
const base64url = (data: Uint8Array) => Buffer.from(data).toString("base64url");

/** A device with a fingerprint reader: it holds one key and always verifies its owner. */
function device(id = "ZGV2aWNlLXBhc3NrZXktMDE") {
	const { privateKey, publicKey } = generateKeyPairSync("ec", {
		namedCurve: "P-256",
	});
	const jwk = publicKey.export({ format: "jwk" });
	// COSE EC2 key {1: 2, 3: -7, -1: 1, -2: x, -3: y}.
	const coseKey = Buffer.concat([
		Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
		Buffer.from(jwk.x ?? "", "base64url"),
		Buffer.from([0x22, 0x58, 0x20]),
		Buffer.from(jwk.y ?? "", "base64url"),
	]);
	const clientData = (type: string, challenge: string, origin: string) =>
		Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
	const authenticatorData = (rpID: string, flags: number, tail = Buffer.alloc(0)) =>
		Buffer.concat([sha256(rpID), Buffer.from([flags, 0, 0, 0, 0]), tail]);
	return {
		id,
		create(challenge: string, at: PasskeySite = site): RegistrationResponseJSON {
			const credentialId = Buffer.from(id, "base64url");
			const authData = authenticatorData(
				at.rpID,
				0x45,
				Buffer.concat([
					Buffer.alloc(16),
					Buffer.from([0, credentialId.length]),
					credentialId,
					coseKey,
				]),
			);
			// CBOR {"fmt": "none", "attStmt": {}, "authData": bytes}.
			const attestationObject = Buffer.concat([
				Buffer.from("a363666d74646e6f6e656761747453746d74a068617574684461746158", "hex"),
				Buffer.from([authData.length]),
				authData,
			]);
			return {
				id,
				rawId: id,
				type: "public-key",
				clientExtensionResults: {},
				response: {
					clientDataJSON: base64url(
						clientData("webauthn.create", challenge, at.origin),
					),
					attestationObject: base64url(attestationObject),
				},
			};
		},
		get(challenge: string, at: PasskeySite = site): AuthenticationResponseJSON {
			const clientDataJSON = clientData("webauthn.get", challenge, at.origin);
			const authData = authenticatorData(at.rpID, 0x05);
			return {
				id,
				rawId: id,
				type: "public-key",
				clientExtensionResults: {},
				response: {
					clientDataJSON: base64url(clientDataJSON),
					authenticatorData: base64url(authData),
					signature: base64url(
						sign(
							"sha256",
							Buffer.concat([authData, sha256(clientDataJSON)]),
							privateKey as KeyObject,
						),
					),
				},
			};
		},
	};
}

async function setUp(env: Env, user: typeof sara, phone = device()) {
	const { options, txn } = await passkeySetupOptions(env, site, user, "Whispyr Mail");
	const saved = await savePasskey(env, site, user, {
		txn,
		credential: phone.create(options.challenge),
	});
	return { phone, saved };
}

async function signIn(
	env: Env,
	phone: ReturnType<typeof device>,
	at: PasskeySite = site,
) {
	const { options, txn } = await passkeyLoginOptions(env, site);
	return passkeySession(env, site, {
		txn,
		credential: phone.get(options.challenge, at),
	});
}

test("a device set up with a fingerprint signs its owner in without a password", async () => {
	const { env } = portal();
	const { phone, saved } = await setUp(env, sara);

	assert.equal(saved, true);
	assert.deepEqual(await signIn(env, phone), {
		sub: "usr_sara",
		email: "sara@whispyrcrm.com",
		role: "AGENT",
		mailbox: "sara@whispyrcrm.com",
		sessionVersion: 1,
	});
});

test("setup asks for this device's own fingerprint or face and skips a device already set up", async () => {
	const { env } = portal();
	const { phone } = await setUp(env, sara);

	const { options } = await passkeySetupOptions(env, site, sara, "Whispyr Mail");

	assert.deepEqual(options.authenticatorSelection, {
		authenticatorAttachment: "platform",
		residentKey: "required",
		requireResidentKey: true,
		userVerification: "required",
	});
	assert.deepEqual(
		options.excludeCredentials?.map(({ id }) => id),
		[phone.id],
	);
});

test("a password change keeps the passkey usable in the new session generation", async () => {
	const { env } = portal();
	const { phone } = await setUp(env, sara);

	await setUserPassword(env, "usr_sara", "new-hash", "new-salt");

	assert.equal((await signIn(env, phone))?.sessionVersion, 2);
});

test("setting up again after credential revocation clears old passkeys", async () => {
	const { db, env } = portal();
	await setUp(env, sara);
	await revokeUserCredentials(env, "usr_sara", "new-hash", "new-salt");

	const second = device("c2Vjb25kLWRldmljZS0wMDI");
	const { saved } = await setUp(env, { ...sara, session_version: 2 }, second);

	assert.equal(saved, true);
	assert.deepEqual(
		db.prepare("SELECT id FROM passkeys").all().map((row) => row.id),
		[second.id],
	);
	assert.equal((await signIn(env, second))?.sub, "usr_sara");
});

test("a deactivated user's passkey no longer signs in", async () => {
	const { db, env } = portal();
	const { phone } = await setUp(env, sara);

	db.exec("UPDATE users SET is_active = 0 WHERE id = 'usr_sara'");

	assert.equal(await signIn(env, phone), null);
});

test("a passkey answer made for another site is refused", async () => {
	const { env } = portal();
	const { phone } = await setUp(env, sara);

	assert.equal(
		await signIn(env, phone, {
			origin: "https://mail.evil.example",
			rpID: "mail.evil.example",
		}),
		null,
	);
});

test("a setup started by one person cannot add a passkey to another", async () => {
	const { db, env } = portal();
	const { options, txn } = await passkeySetupOptions(env, site, sara, "Whispyr Mail");

	const saved = await savePasskey(env, site, omar, {
		txn,
		credential: device().create(options.challenge),
	});

	assert.equal(saved, false);
	assert.deepEqual(db.prepare("SELECT id FROM passkeys").all(), []);
});

test("a setup transaction cannot be replayed as a sign-in", async () => {
	const { env } = portal();
	const { phone } = await setUp(env, sara);
	const { options, txn } = await passkeySetupOptions(env, site, sara, "Whispyr Mail");

	assert.equal(
		await passkeySession(env, site, {
			txn,
			credential: phone.get(options.challenge),
		}),
		null,
	);
});
