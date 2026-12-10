import { Hono } from "hono";
import {
	MAILBOX_SIGNATURE_LIMITS,
	type MailboxSignatureSettingsResponse,
} from "../../shared/mailbox-signature-settings.ts";
import type { SessionClaims } from "../lib/auth.ts";
import { getMailboxStub } from "../lib/email-helpers.ts";
import { mailboxAccess } from "../lib/mailbox-access.ts";
import { normalizeMailAddress } from "../lib/mail-address.ts";
import {
	InvalidMailboxSignatureError,
	defaultMailboxSignature,
	identitySignOff,
	learnMailboxSignature,
	normalizeEffectiveSignature,
	resolveMailboxSignature,
	parseSignatureUpdate,
} from "../lib/mailbox-signature-settings.ts";
import {
	MailboxSettingsConflictError,
	MailboxSettingsNotFoundError,
	mergeSignatureMailboxSettings,
	updateMailboxSettings,
} from "../lib/mailbox-settings-store.ts";
import { resolveBrand } from "./brand.ts";
import type { Env } from "../types.ts";

export type MailboxSignatureSettingsRouteContext = {
	Bindings: Env;
	Variables: { authorizedMailboxId: string; session?: SessionClaims };
};

type SignatureAccess = { canRead: boolean; canManage: boolean };

export interface MailboxSignatureSettingsOperations {
	access(env: Env, userId: string, mailboxAddress: string): Promise<SignatureAccess>;
	read(env: Env, mailboxAddress: string): Promise<Record<string, unknown> | null>;
	learnSignature?(env: Env, mailboxAddress: string, ownerUserId: string | null): Promise<string>;
	updateSignature(
		env: Env,
		mailboxAddress: string,
		signature: ReturnType<typeof parseSignatureUpdate>,
	): Promise<Record<string, unknown>>;
}

export interface MailboxSignatureSettingsDependencies {
	operations: MailboxSignatureSettingsOperations;
}

const productionOperations: MailboxSignatureSettingsOperations = {
	async access(env, userId, mailboxAddress) {
		const access = mailboxAccess(env);
		const [canRead, canManage] = await Promise.all([
			access.canAccessMailbox(userId, mailboxAddress),
			access.canManageMailboxSettings(userId, mailboxAddress),
		]);
		return { canRead, canManage };
	},
	async read(env, mailboxAddress) {
		const [object, box] = await Promise.all([
			env.BUCKET.get(`mailboxes/${mailboxAddress}.json`),
			env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ?").bind(mailboxAddress).first<{ type: string; owner_user_id: string | null }>(),
		]);
		if (!object) return null;
		const value = await object.json();
		return {
			...(value && typeof value === "object" && !Array.isArray(value) ? value : {}),
			type: box?.type,
			ownerUserId: box?.owner_user_id,
		};
	},
	async learnSignature(env, mailboxAddress, ownerUserId) {
		const candidates = await getMailboxStub(env, mailboxAddress).signatureSamples(mailboxAddress, ownerUserId);
		return learnMailboxSignature(candidates, mailboxAddress);
	},
	async updateSignature(env, mailboxAddress, signature) {
		const [settings, box] = await Promise.all([
			updateMailboxSettings(env.BUCKET, mailboxAddress, (current) => mergeSignatureMailboxSettings(current, signature)),
			env.DB.prepare("SELECT type, owner_user_id FROM mailboxes WHERE id = ?").bind(mailboxAddress).first<{ type: string; owner_user_id: string | null }>(),
		]);
		return { ...settings, type: box?.type, ownerUserId: box?.owner_user_id };
	},
};

type SignatureRouteCode = "INVALID" | "FORBIDDEN" | "NOT_FOUND" | "REQUEST_TOO_LARGE" | "SETTINGS_CONFLICT" | "SETTINGS_UNAVAILABLE";

class SignatureRouteError extends Error {
	readonly code: SignatureRouteCode;
	readonly status: 400 | 403 | 404 | 409 | 413 | 500;

	constructor(
		code: SignatureRouteCode,
		message: string,
		status: 400 | 403 | 404 | 409 | 413 | 500,
	) {
		super(message);
		this.name = "SignatureRouteError";
		this.code = code;
		this.status = status;
	}
}

async function boundedJsonBody(request: Request): Promise<unknown> {
	const declared = request.headers.get("content-length");
	if (declared !== null && Number(declared) > MAILBOX_SIGNATURE_LIMITS.requestBytes) {
		throw new SignatureRouteError("REQUEST_TOO_LARGE", "Signature settings request is too large", 413);
	}
	if (!request.body) throw new InvalidMailboxSignatureError();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAILBOX_SIGNATURE_LIMITS.requestBytes) {
				await reader.cancel().catch(() => undefined);
				throw new SignatureRouteError("REQUEST_TOO_LARGE", "Signature settings request is too large", 413);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new InvalidMailboxSignatureError();
	}
}

function mailboxAddress(authorizedMailboxId: string): string {
	const address = normalizeMailAddress(authorizedMailboxId);
	if (!address || address !== authorizedMailboxId) {
		throw new SignatureRouteError("INVALID", "Mailbox address is invalid", 400);
	}
	return address;
}

function signatureResponse(
	c: { env: Env; req: { url: string } },
	address: string,
	settings: Record<string, unknown>,
	canManage: boolean,
	learned?: string,
): MailboxSignatureSettingsResponse {
	const brand = resolveBrand(c.env.BRAND);
	const fromName = settings.fromName;
	const company = ({ whispyr: "Whispyr AI CRM", wiser: "WiserChat", marquista: "Marquista", "1997visuals": "1997 Visuals" })[brand.id];
	const host = c.env.DOMAINS?.split(",")[0]?.trim();
	const requestUrl = new URL(c.req.url);
	const loopback = requestUrl.hostname === "localhost" || requestUrl.hostname === "127.0.0.1";
	const origin = !loopback && host ? `https://mail.${host}` : requestUrl.origin;
	const fallback = defaultMailboxSignature({
		address, fromName, shared: String(settings.type).toUpperCase() === "SHARED", company,
		logoUrl: new URL(brand.appleTouchIcon, origin).href,
	});
	const defaultSignature = learned ? { enabled: true, text: learned } : fallback;
	return { signature: resolveMailboxSignature(settings.signature, defaultSignature), canManage, defaultSignature };
}

export function createMailboxSignatureSettingsRoutes(
	dependencies: MailboxSignatureSettingsDependencies = { operations: productionOperations },
) {
	const app = new Hono<MailboxSignatureSettingsRouteContext>();
	app.onError((error, c) => {
		if (error instanceof InvalidMailboxSignatureError) {
			return c.json({ error: error.message, code: "INVALID" }, 400);
		}
		if (error instanceof SignatureRouteError) {
			return c.json({ error: error.message, code: error.code }, error.status);
		}
		if (error instanceof MailboxSettingsNotFoundError) {
			return c.json({ error: error.message, code: "NOT_FOUND" }, 404);
		}
		if (error instanceof MailboxSettingsConflictError) {
			return c.json({ error: error.message, code: "SETTINGS_CONFLICT" }, 409);
		}
		return c.json({ error: "Mailbox settings are unavailable", code: "SETTINGS_UNAVAILABLE" }, 500);
	});
	app.use("/api/v1/mailboxes/:mailboxId/settings", async (c, next) => {
		if (!c.get("session")) return c.json({ error: "Unauthorized" }, 401);
		await next();
	});
	app.use("/api/v1/mailboxes/:mailboxId/settings/signature", async (c, next) => {
		if (!c.get("session")) return c.json({ error: "Unauthorized" }, 401);
		await next();
	});

	function learnFromMail(env: Env, mailbox: string, settings: Record<string, unknown>) {
		if (identitySignOff(mailbox) || String(settings.type).toUpperCase() === "SHARED" || normalizeEffectiveSignature(settings.signature).text.trim()) return undefined;
		const ownerUserId = typeof settings.ownerUserId === "string" ? settings.ownerUserId : null;
		return dependencies.operations.learnSignature?.(env, mailbox, ownerUserId).catch(() => undefined);
	}

	app.get("/api/v1/mailboxes/:mailboxId/settings", async (c) => {
		const mailbox = mailboxAddress(c.var.authorizedMailboxId);
		const access = await dependencies.operations.access(c.env, c.get("session")!.sub, mailbox);
		if (!access.canRead && !access.canManage) {
			throw new SignatureRouteError("FORBIDDEN", "Mailbox settings are not available", 403);
		}
		const read = await dependencies.operations.read(c.env, mailbox).then(
			(settings) => ({ status: "success" as const, settings }),
			(error: unknown) => ({ status: "failed" as const, error }),
		);
		const learned = read.status === "success" && read.settings && access.canRead
			? await learnFromMail(c.env, mailbox, read.settings) : undefined;
		const currentAccess = await dependencies.operations.access(
			c.env,
			c.get("session")!.sub,
			mailbox,
		);
		if (!currentAccess.canRead && !currentAccess.canManage) {
			throw new SignatureRouteError("FORBIDDEN", "Mailbox settings are not available", 403);
		}
		if (read.status === "failed") throw read.error;
		const settings = read.settings;
		if (!settings) throw new SignatureRouteError("NOT_FOUND", "Mailbox settings were not found", 404);
		return c.json(signatureResponse(c, mailbox, settings, currentAccess.canManage, currentAccess.canRead ? learned : undefined));
	});

	app.patch("/api/v1/mailboxes/:mailboxId/settings/signature", async (c) => {
		const mailbox = mailboxAddress(c.var.authorizedMailboxId);
		const access = await dependencies.operations.access(c.env, c.get("session")!.sub, mailbox);
		if (!access.canManage) {
			throw new SignatureRouteError("FORBIDDEN", "Signature settings cannot be changed", 403);
		}
		const signature = parseSignatureUpdate(await boundedJsonBody(c.req.raw));
		const settings = await dependencies.operations.updateSignature(c.env, mailbox, signature);
		const learned = access.canRead ? await learnFromMail(c.env, mailbox, settings) : undefined;
		const current = learned ? await dependencies.operations.access(c.env, c.get("session")!.sub, mailbox) : access;
		if (!current.canManage) throw new SignatureRouteError("FORBIDDEN", "Signature settings cannot be changed", 403);
		return c.json(signatureResponse(c, mailbox, settings, true, current.canRead ? learned : undefined));
	});
	return app;
}

export const mailboxSignatureSettingsRoutes = createMailboxSignatureSettingsRoutes();
