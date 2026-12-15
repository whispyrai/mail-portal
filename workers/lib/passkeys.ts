// Sign-in with the device's Face ID, Touch ID or fingerprint (WebAuthn passkeys).
//
// A passkey belongs to the credential generation it was enrolled under
// (users.session_version). A voluntary password change or device sign-out
// advances existing keys with the new generation. Recovery and deactivation
// revoke them by leaving the keys in the old generation.
//
// The challenge is not stored: it travels in a signed ten-minute transaction
// that names the ceremony it was issued for.

import {
	generateAuthenticationOptions,
	generateRegistrationOptions,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
	type AuthenticationResponseJSON,
	type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { signAuthTxn, verifyAuthTxn, type SessionClaims } from "./auth.ts";
import type { UserRole } from "../db/users-schema.ts";
import type { Env } from "../types.ts";

/** The portal as the browser sees it: a passkey only works on this exact site. */
export type PasskeySite = { origin: string; rpID: string };

type Ceremony =
	| { passkey: "setup"; challenge: string; sub: string }
	| { passkey: "login"; challenge: string };

type PasskeyUser = { id: string; email: string; session_version: number };

export async function passkeySetupOptions(
	env: Env,
	site: PasskeySite,
	user: PasskeyUser,
	rpName: string,
) {
	const live = await env.DB.prepare(
		"SELECT id FROM passkeys WHERE user_id = ? AND session_version = ?",
	)
		.bind(user.id, user.session_version)
		.all<{ id: string }>();
	const options = await generateRegistrationOptions({
		rpName,
		rpID: site.rpID,
		userName: user.email,
		userID: new TextEncoder().encode(user.id),
		attestationType: "none",
		excludeCredentials: live.results.map(({ id }) => ({ id })),
		authenticatorSelection: {
			authenticatorAttachment: "platform",
			residentKey: "required",
			userVerification: "required",
		},
	});
	const ceremony: Ceremony = {
		passkey: "setup",
		challenge: options.challenge,
		sub: user.id,
	};
	return { options, txn: await signAuthTxn(ceremony, env.JWT_SECRET) };
}

/** Record the passkey the signed-in user just created. False when it does not verify. */
export async function savePasskey(
	env: Env,
	site: PasskeySite,
	user: PasskeyUser,
	input: { txn: string; credential: RegistrationResponseJSON },
): Promise<boolean> {
	const ceremony = await verifyAuthTxn<Ceremony>(input.txn, env.JWT_SECRET);
	if (ceremony?.passkey !== "setup" || ceremony.sub !== user.id) return false;
	const verification = await verifyRegistrationResponse({
		response: input.credential,
		expectedChallenge: ceremony.challenge,
		expectedOrigin: site.origin,
		expectedRPID: site.rpID,
		requireUserVerification: true,
	}).catch(() => null);
	if (!verification?.verified) return false;
	const { credential } = verification.registrationInfo;
	await env.DB.batch([
		env.DB.prepare(
			"DELETE FROM passkeys WHERE user_id = ? AND session_version <> ?",
		).bind(user.id, user.session_version),
		env.DB.prepare(
			`INSERT INTO passkeys (id, user_id, session_version, public_key, counter, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
		).bind(
			credential.id,
			user.id,
			user.session_version,
			isoBase64URL.fromBuffer(credential.publicKey),
			credential.counter,
			Date.now(),
		),
	]);
	return true;
}

export async function passkeyLoginOptions(env: Env, site: PasskeySite) {
	const options = await generateAuthenticationOptions({
		rpID: site.rpID,
		userVerification: "required",
	});
	const ceremony: Ceremony = { passkey: "login", challenge: options.challenge };
	return { options, txn: await signAuthTxn(ceremony, env.JWT_SECRET) };
}

/**
 * The session a passkey sign-in earns, or null. Only an active user's passkey
 * from their current credential generation is ever considered.
 */
export async function passkeySession(
	env: Env,
	site: PasskeySite,
	input: { txn: string; credential: AuthenticationResponseJSON },
): Promise<SessionClaims | null> {
	const ceremony = await verifyAuthTxn<Ceremony>(input.txn, env.JWT_SECRET);
	if (ceremony?.passkey !== "login") return null;
	const row = await env.DB.prepare(
		`SELECT p.public_key, p.counter, u.id AS sub, u.email, u.role,
		        u.mailbox_address AS mailbox, u.session_version AS sessionVersion
		 FROM passkeys p
		 JOIN users u ON u.id = p.user_id AND u.session_version = p.session_version
		 WHERE p.id = ? AND u.is_active = 1`,
	)
		.bind(input.credential.id)
		.first<{
			public_key: string;
			counter: number;
			sub: string;
			email: string;
			role: UserRole;
			mailbox: string;
			sessionVersion: number;
		}>();
	if (!row) return null;
	const verification = await verifyAuthenticationResponse({
		response: input.credential,
		expectedChallenge: ceremony.challenge,
		expectedOrigin: site.origin,
		expectedRPID: site.rpID,
		credential: {
			id: input.credential.id,
			publicKey: isoBase64URL.toBuffer(row.public_key),
			counter: row.counter,
		},
		requireUserVerification: true,
	}).catch(() => null);
	if (!verification?.verified) return null;
	const { newCounter } = verification.authenticationInfo;
	if (newCounter !== row.counter) {
		await env.DB.prepare("UPDATE passkeys SET counter = ? WHERE id = ?")
			.bind(newCounter, input.credential.id)
			.run();
	}
	return {
		sub: row.sub,
		email: row.email,
		role: row.role,
		mailbox: row.mailbox,
		sessionVersion: row.sessionVersion,
	};
}

export function carryPasskeysToNextSession(db: D1Database, userId: string, version?: number) {
	return db.prepare(
		`UPDATE passkeys SET session_version = session_version + 1
		 WHERE user_id = ? AND session_version = (
		   SELECT session_version FROM users
		   WHERE id = ? AND is_active = 1 AND (? IS NULL OR session_version = ?)
		 )`,
	).bind(userId, userId, version ?? null, version ?? null);
}
