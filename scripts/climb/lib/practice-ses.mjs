// @ts-nocheck
// The climb's practice SES (a copy of climb/tool/lib/ses-fake.mjs). The dev server hosts it for any
// session holding the practice credentials, so local dev behaves like the climb lanes. It answers
// SendEmail (API v2, Simple content) the way SES does, keeps what was "sent" in the run folder, and then:
//   - a recipient on this brand's own domains gets the mail through the app's inbound path;
//   - a recipient at invalid-domain.example bounces;
//   - anyone else is delivered.
// Delivery and bounce events reach the app through its SES events webhook, signed with its secret.
// Events are published only for a send that named the configuration set.

import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export const BOUNCE_DOMAIN = "invalid-domain.example";
export const isSesHost = (host) => /^email\.[a-z0-9-]+\.amazonaws\.com$/.test(host);

const bareAddress = (value) => (String(value).match(/<([^>]+)>/)?.[1] ?? String(value)).trim().toLowerCase();
const domainOf = (address) => address.split("@")[1] ?? "";
const encodeWord = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`);
const base64Lines = (buffer) => buffer.toString("base64").replace(/.{1,76}/g, "$&\r\n");
const boundary = () => `climb-${randomBytes(8).toString("hex")}`;

function part(type, content, extra = []) {
  return [`Content-Type: ${type}`, "Content-Transfer-Encoding: base64", ...extra, "", base64Lines(content)].join("\r\n");
}

function multipart(type, parts) {
  const mark = boundary();
  return { type: `${type}; boundary="${mark}"`, body: `${parts.map((p) => `--${mark}\r\n${p}`).join("\r\n")}\r\n--${mark}--\r\n` };
}

/** The message SES would put on the wire for a Simple-content SendEmail. */
export function mimeOf(payload, sesMessageId, region, date = new Date()) {
  const simple = payload.Content.Simple;
  const destination = payload.Destination ?? {};
  const own = new Map((simple.Headers ?? []).map((h) => [h.Name.toLowerCase(), h]));
  const headers = [
    `From: ${payload.FromEmailAddress}`,
    `To: ${(destination.ToAddresses ?? []).join(", ")}`,
    ...(destination.CcAddresses?.length ? [`Cc: ${destination.CcAddresses.join(", ")}`] : []),
    ...(payload.ReplyToAddresses?.length ? [`Reply-To: ${payload.ReplyToAddresses.join(", ")}`] : []),
    `Subject: ${encodeWord(simple.Subject?.Data ?? "")}`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${sesMessageId}@${region}.amazonses.com>`,
    "MIME-Version: 1.0",
    ...[...own.values()].filter((h) => !["message-id", "from", "to", "cc", "subject", "date"].includes(h.Name.toLowerCase())).map((h) => `${h.Name}: ${h.Value}`),
  ];
  const text = simple.Body?.Text ? part("text/plain; charset=UTF-8", Buffer.from(simple.Body.Text.Data)) : null;
  const html = simple.Body?.Html ? part("text/html; charset=UTF-8", Buffer.from(simple.Body.Html.Data)) : null;
  const bodies = [text, html].filter(Boolean);
  let top = bodies.length === 1 ? { single: bodies[0] } : multipart("multipart/alternative", bodies);
  const files = (simple.Attachments ?? []).map((a) =>
    part(`${a.ContentType}; name="${encodeWord(a.FileName)}"`, Buffer.from(a.RawContent, "base64"), [
      `Content-Disposition: ${a.ContentDisposition === "INLINE" ? "inline" : "attachment"}; filename="${encodeWord(a.FileName)}"`,
      ...(a.ContentId ? [`Content-ID: <${a.ContentId.replace(/^<|>$/g, "")}>`] : []),
    ]),
  );
  if (files.length) {
    const first = top.single ?? `Content-Type: ${top.type}\r\n\r\n${top.body}`;
    top = multipart("multipart/mixed", [first, ...files]);
  }
  const head = top.single ? headers.join("\r\n") : `${headers.join("\r\n")}\r\nContent-Type: ${top.type}`;
  return `${head}\r\n${top.single ? top.single : `\r\n${top.body}`}`;
}

/** The EventBridge envelope SES events arrive in. */
export function sesEvent(type, payload, sesMessageId, recipients, at = new Date()) {
  const tags = Object.fromEntries((payload.EmailTags ?? []).map((t) => [t.Name, [t.Value]]));
  const mail = { timestamp: at.toISOString(), source: payload.FromEmailAddress, messageId: sesMessageId, destination: recipients, tags };
  const detail =
    type === "Bounce"
      ? {
          eventType: "Bounce",
          mail,
          bounce: {
            bounceType: "Permanent",
            bounceSubType: "General",
            bouncedRecipients: recipients.map((emailAddress) => ({ emailAddress, action: "failed", status: "5.1.2", diagnosticCode: "smtp; 550 5.1.2 Host or domain name not found" })),
            timestamp: at.toISOString(),
            feedbackId: `${sesMessageId}-bounce`,
          },
        }
      : { eventType: "Delivery", mail, delivery: { timestamp: at.toISOString(), recipients, processingTimeMillis: 900, smtpResponse: "250 2.0.0 OK" } };
  return { version: "0", id: randomUUID(), "detail-type": type === "Bounce" ? "Email Bounced" : "Email Delivered", source: "aws.ses", time: at.toISOString(), region: "eu-west-2", detail };
}

/**
 * handle(request) answers one SES request. `site` is the lane's own address,
 * `domains` the brand's DOMAINS, `secret` the lane's SES_EVENT_WEBHOOK_SECRET.
 */
export function fakeSes({ runDir, site, domains, secret, delayMs = 1500 }) {
  const outbox = path.join(runDir, "outbound");
  mkdirSync(outbox, { recursive: true });
  const journal = (entry) => appendFileSync(path.join(outbox, "journal.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  const own = domains.split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);

  async function post(url, body, headers) {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        const response = await fetch(url, { method: "POST", headers, body });
        if (response.status < 500) return response.status;
      } catch {
        /* the lane is restarting: try again */
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
    return "gave up";
  }

  async function afterSend(payload, sesMessageId, region) {
    const destination = payload.Destination ?? {};
    const everyone = [...(destination.ToAddresses ?? []), ...(destination.CcAddresses ?? []), ...(destination.BccAddresses ?? [])].map(bareAddress);
    const bounced = everyone.filter((a) => domainOf(a) === BOUNCE_DOMAIN);
    const delivered = everyone.filter((a) => domainOf(a) !== BOUNCE_DOMAIN);
    const mime = mimeOf(payload, sesMessageId, region);
    for (const to of delivered.filter((a) => own.includes(domainOf(a)))) {
      const status = await post(`${site}/cdn-cgi/handler/email?${new URLSearchParams({ from: bareAddress(payload.FromEmailAddress), to })}`, mime, { "content-type": "message/rfc822" });
      journal({ kind: "inbound", sesMessageId, to, status });
    }
    if (!payload.ConfigurationSetName) return;
    const hook = { "content-type": "application/json", authorization: `Bearer ${secret}` };
    for (const [type, recipients] of [["Delivery", delivered], ["Bounce", bounced]]) {
      if (!recipients.length) continue;
      const status = await post(`${site}/webhooks/ses`, JSON.stringify(sesEvent(type, payload, sesMessageId, recipients)), hook);
      journal({ kind: type.toLowerCase(), sesMessageId, recipients, status });
    }
  }

  return async function handle(request) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/v2/email/outbound-emails") {
      journal({ kind: "refused", method: request.method, url: request.url });
      return new Response(JSON.stringify({ message: "The practice SES only takes SendEmail." }), { status: 400, headers: { "content-type": "application/json" } });
    }
    const payload = await request.json();
    const sesMessageId = `0100${Date.now().toString(16)}-${randomUUID()}-000000`;
    const region = url.hostname.split(".")[1];
    writeFileSync(path.join(outbox, `${Date.now()}-${sesMessageId}.json`), `${JSON.stringify(payload, null, 2)}\n`);
    journal({ kind: "sent", sesMessageId, from: payload.FromEmailAddress, destination: payload.Destination, subject: payload.Content?.Simple?.Subject?.Data });
    setTimeout(() => afterSend(payload, sesMessageId, region).catch((error) => journal({ kind: "error", sesMessageId, error: error.message })), delayMs);
    return new Response(JSON.stringify({ MessageId: sesMessageId }), { status: 200, headers: { "content-type": "application/json" } });
  };
}
