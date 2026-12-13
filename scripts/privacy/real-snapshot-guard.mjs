import { createHash } from "node:crypto";

/** An identifier as compared: lower case, without the angle brackets a Message-ID is written in. */
export const normalizeId = (value) => String(value).trim().replace(/^<|>$/g, "").toLowerCase();
/** A salted, shortened digest: enough to tell a real identifier, not enough to recover one. */
export const digestOf = (value) => createHash("sha256").update(`mail-portal real snapshot\n${normalizeId(value)}`).digest("hex").slice(0, 12);
/** The tokens of a text shaped like an identifier: long hex, a UUID, or a Message-ID / address shape. */
export const idTokens = (text) => text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{16,}\b|[\w.+=$-]{6,}@[\w-]+(?:\.[\w-]+)+/gi) ?? [];
