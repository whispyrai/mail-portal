import type { UserRole } from "../db/users-schema.ts";

export const DEFAULT_MCP_SCOPES = ["email.read", "email.send"] as const;
export const QUIZ_MCP_SCOPES = ["quiz.read", "quiz.write"] as const;
export const MCP_SCOPES: string[] = [...DEFAULT_MCP_SCOPES, ...QUIZ_MCP_SCOPES];

export function mcpCredentialVersionMatches(
	identity: { sessionVersion?: number },
	user: { session_version: number },
): boolean {
	return mcpCredentialSessionVersion(identity) === user.session_version;
}

export function mcpCredentialSessionVersion(
	identity: { sessionVersion?: number },
): number {
	return identity.sessionVersion ?? 1;
}

export async function hasQuizScope(
	enabled: boolean,
	identity: { userId?: string; scopes?: readonly string[]; sessionVersion?: number } | undefined,
	scope: (typeof QUIZ_MCP_SCOPES)[number],
	loadUser: (userId: string) => Promise<{ role: UserRole; is_active: number; session_version: number } | undefined>,
): Promise<boolean> {
	if (!enabled || !identity?.userId || !identity.scopes?.includes(scope)) return false;
	const user = await loadUser(identity.userId);
	return user?.role === "ADMIN" && user.is_active === 1 && mcpCredentialVersionMatches(identity, user);
}
