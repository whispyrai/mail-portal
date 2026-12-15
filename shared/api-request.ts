/** A failed API call: the status and the server's `{error, code}`, and its whole JSON body. Both clients throw this one class. */
export class ApiError extends Error {
	readonly status: number;
	readonly code?: string;
	readonly body: Record<string, unknown>;
	constructor(status: number, message: string, code?: string, body: Record<string, unknown> = {}) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		this.body = body;
	}
}

/** One same-origin JSON call with the session cookie. 204 resolves to undefined. */
export async function apiRequest<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
	const response = await fetch(path, {
		method,
		credentials: "same-origin",
		headers: body === undefined ? undefined : { "content-type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	});
	if (!response.ok) {
		const failure = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
		throw new ApiError(response.status, failure?.error ?? response.statusText, failure?.code, failure ?? {});
	}
	return (response.status === 204 ? undefined : await response.json()) as T;
}

export const mailboxPath = (mailboxId: string) => `/api/v1/mailboxes/${encodeURIComponent(mailboxId)}`;
