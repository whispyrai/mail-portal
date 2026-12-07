// Face ID, Touch ID or fingerprint sign-in: the endpoints behind the button on
// the login page and behind the "turn it on" dialog in the mail app.

import type { Context } from "hono";
import type {
	AuthenticationResponseJSON,
	RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { safeReturnTo, type SessionClaims } from "../lib/auth";
import {
	passkeyLoginOptions,
	passkeySession,
	passkeySetupOptions,
	savePasskey,
	type PasskeySite,
} from "../lib/passkeys";
import type { Env } from "../types";
import { startSession } from "./auth-pages";
import { resolveBrand } from "./brand";

type Ctx = Context<{ Bindings: Env; Variables: { session?: SessionClaims } }>;

function site(c: Ctx): PasskeySite {
	const url = new URL(c.req.url);
	return { origin: url.origin, rpID: url.hostname };
}

/** The signed-in person, as the session gate resolved them for this request. */
function signedIn(c: Ctx) {
	const session = c.get("session");
	return (
		session && {
			id: session.sub,
			email: session.email,
			session_version: session.sessionVersion ?? 1,
		}
	);
}

// ── Sign in (public) ────────────────────────────────────────────────

export async function passkeyLoginStart(c: Ctx) {
	return c.json(await passkeyLoginOptions(c.env, site(c)));
}

export async function handlePasskeyLogin(c: Ctx) {
	const body = await c.req
		.json<{
			txn: string;
			credential: AuthenticationResponseJSON;
			returnTo?: string;
		}>()
		.catch(() => null);
	const claims =
		typeof body?.credential?.id === "string"
			? await passkeySession(c.env, site(c), body)
			: null;
	if (!claims) return c.json({ error: "Unauthorized" }, 401);
	await startSession(c, claims);
	return c.json({ redirectTo: safeReturnTo(body?.returnTo) ?? "/" });
}

// ── Turn it on (signed in) ──────────────────────────────────────────

export async function passkeySetupStart(c: Ctx) {
	const user = signedIn(c);
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const brand = resolveBrand(c.env.BRAND);
	return c.json(await passkeySetupOptions(c.env, site(c), user, brand.appName));
}

export async function handlePasskeySetup(c: Ctx) {
	const user = signedIn(c);
	if (!user) return c.json({ error: "Unauthorized" }, 401);
	const body = await c.req
		.json<{ txn: string; credential: RegistrationResponseJSON }>()
		.catch(() => null);
	if (!body || !(await savePasskey(c.env, site(c), user, body))) {
		return c.json({ error: "Passkey was not saved" }, 400);
	}
	return c.body(null, 204);
}
