import type { SessionClaims } from "./auth.ts";
import { sessionMatchesUserVersion } from "./auth.ts";
import { getUserById } from "./users.ts";
import type { Env } from "../types.ts";

export type LiveSessionUser = NonNullable<
	Awaited<ReturnType<typeof getUserById>>
>;

/** Resolve only the active user represented by this exact credential generation. */
export async function resolveLiveSessionUser(
	env: Env,
	claims: Pick<SessionClaims, "sub" | "sessionVersion">,
	loadUser: (env: Env, userId: string) => Promise<LiveSessionUser | undefined> = getUserById,
): Promise<LiveSessionUser | null> {
	const user = await loadUser(env, claims.sub);
	return user && user.is_active === 1 && sessionMatchesUserVersion(claims, user)
		? user
		: null;
}
