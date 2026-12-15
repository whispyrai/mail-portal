const CRLF = "\r\n";

function encodeHeader(value) {
	return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`;
}

function encodeAddress(address) {
	const match = /^(.*?)\s*<([^>]+)>$/.exec(address);
	if (!match || !match[1]) return address;
	const name = match[1].replace(/^"|"$/g, "");
	return `${/^[\w .'-]*$/.test(name) ? `"${name}"` : encodeHeader(name)} <${match[2]}>`;
}

function base64Lines(buffer) {
	return buffer.toString("base64").replace(/.{76}/g, `$&${CRLF}`);
}

function part(contentType, content, extra = []) {
	const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
	return [`Content-Type: ${contentType}`, "Content-Transfer-Encoding: base64", ...extra, "", base64Lines(buffer)].join(CRLF);
}

function multipart(subtype, parts) {
	const boundary = `climb-${subtype}-${Math.random().toString(36).slice(2, 12)}`;
	return [`Content-Type: multipart/${subtype}; boundary="${boundary}"`, "", ...parts.map((body) => `--${boundary}${CRLF}${body}`), `--${boundary}--`, ""].join(CRLF);
}

/** Build one RFC 5322 message. `raw` overrides the whole body section (for odd encodings). */
export function eml({ from, to, cc, subject, messageId, inReplyTo, references, date, text, html, attachments = [], headers = [], raw }) {
	const head = [
		`From: ${encodeAddress(from)}`,
		`To: ${to}`,
		...(cc ? [`Cc: ${cc}`] : []),
		`Subject: ${encodeHeader(subject)}`,
		`Message-ID: <${messageId}>`,
		`Date: ${new Date(date).toUTCString()}`,
		...(inReplyTo ? [`In-Reply-To: <${inReplyTo}>`] : []),
		...(references?.length ? [`References: ${references.map((id) => `<${id}>`).join(" ")}`] : []),
		"MIME-Version: 1.0",
		...headers,
	];
	if (raw) return `${head.join(CRLF)}${CRLF}${raw}`;
	const inline = attachments.filter((file) => file.cid);
	const attached = attachments.filter((file) => !file.cid);
	const textPart = text === undefined ? null : part("text/plain; charset=utf-8", text);
	let htmlPart = html === undefined ? null : part("text/html; charset=utf-8", html);
	if (htmlPart && inline.length) {
		htmlPart = multipart("related", [htmlPart, ...inline.map((file) => part(file.contentType, file.content, [`Content-ID: <${file.cid}>`, `Content-Disposition: inline; filename="${file.filename}"`]))]);
	}
	let body = textPart && htmlPart ? multipart("alternative", [textPart, htmlPart]) : textPart ?? htmlPart ?? part("text/plain; charset=utf-8", "");
	if (attached.length) {
		body = multipart("mixed", [body, ...attached.map((file) => part(file.contentType, file.content, [`Content-Disposition: attachment; filename="${file.filename}"`]))]);
	}
	return `${head.join(CRLF)}${CRLF}${body}`;
}

export const pixelPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
