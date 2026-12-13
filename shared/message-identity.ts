/**
 * The one rule for "the same message" in several mailboxes, however it reached them (To, Cc or Bcc): its Message-ID. A
 * message without one is its sender, subject and Date header, which every copy shares (each mailbox stamps its own
 * arrival); without those it is only itself. Every merged list and search folds copies by this identity.
 */
export const messageIdentitySql = (e: string) => `CASE WHEN trim(COALESCE(${e}.message_id, ''), ' <>') <> ''
	THEN 'id:' || lower(trim(${e}.message_id, ' <>'))
	ELSE COALESCE('mail:' || lower(trim(${e}.sender)) || char(10) || COALESCE(${e}.subject, '') || char(10)
		|| (SELECT json_extract(h.value, '$.value') FROM json_each(CASE WHEN json_valid(${e}.raw_headers) AND json_type(${e}.raw_headers) = 'array' THEN ${e}.raw_headers ELSE '[]' END) h
			WHERE json_type(h.value) = 'object' AND lower(json_extract(h.value, '$.key')) = 'date' LIMIT 1), 'own:' || ${e}.id) END`;

/**
 * A short fixed-length digest of an identity (53 bits, cyrb53), what a mailbox sends when the merge only needs to know
 * which messages several mailboxes hold: a list's or a search's every identity, to count each message once.
 */
export function identityHash(identity: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let index = 0; index < identity.length; index++) {
		const code = identity.charCodeAt(index);
		h1 = Math.imul(h1 ^ code, 2654435761);
		h2 = Math.imul(h2 ^ code, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** Each identity's digest once, in no particular order. */
export const identityHashes = (identities: Iterable<string>) => [...new Set([...identities].map(identityHash))];
