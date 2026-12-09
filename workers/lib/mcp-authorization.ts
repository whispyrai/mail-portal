export const DEFAULT_MCP_SCOPES = ["email.read", "email.send"] as const;
export const MCP_SCOPES: string[] = [...DEFAULT_MCP_SCOPES];

export function mcpCredentialVersionMatches(
	identity: { sessionVersion?: number },
	user: { session_version: number },
): boolean {
	return mcpCredentialSessionVersion(identity) === user.session_version;
}

export function mcpCredentialSessionVersion(
	identity: { sessionVersion?: number },
): number {
	// OAuth grants created before credential generations were persisted are
	// explicitly generation one. New grants always carry their exact generation.
	return identity.sessionVersion ?? 1;
}
