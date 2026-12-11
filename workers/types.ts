// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env extends Cloudflare.Env {
  // AWS SES credentials for outbound mail (set via `wrangler secret put`).
  // AWS_REGION is a plain var in wrangler.jsonc and comes through Cloudflare.Env.
  AWS_ACCESS_KEY_ID: string;
  AWS_SECRET_ACCESS_KEY: string;
  // SES configuration set that publishes Delivery, Bounce, and Complaint events
  // to the authenticated EventBridge API Destination targeting /webhooks/ses.
  SES_CONFIGURATION_SET: Cloudflare.Env["SES_CONFIGURATION_SET"];
  // Dedicated bearer secret for authenticated SES EventBridge API Destination
  // callbacks. It must not be reused as a user or session credential.
  SES_EVENT_WEBHOOK_SECRET: string;
  // The SES account's maximum send rate (messages per second, its MaxSendRate in AWS_REGION). A plain var in
  // wrangler.jsonc; bulk sending paces itself to it (workers/lib/bulk-pace.ts).
  SES_MAX_SEND_RATE: Cloudflare.Env["SES_MAX_SEND_RATE"];
  // Set only by the dev server (vite.config.ts): where the practice SES listens.
  PRACTICE_SES_URL?: string;
  CREDENTIAL_RECOVERY_PAYLOAD_KEY_V1: string;
  // HMAC secret for signing session JWTs (set via `wrangler secret put`).
  JWT_SECRET: string;
  // Web Push VAPID keys (WISER-240). VAPID_SUBJECT is a plain var (a mailto:
  // contact, in wrangler.jsonc); the keypair is secret. Generate once with
  // `npx web-push generate-vapid-keys`, then `wrangler secret put VAPID_PUBLIC_KEY`
  // + `VAPID_PRIVATE_KEY` per env. When unset, push self-disables (mail still
  // receives); see workers/lib/push/transport.ts vapidConfig().
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  // Email allowed to self-provision the first ADMIN account on first login.
  ADMIN_BOOTSTRAP_EMAIL: string;
  // Platform-operator managed JSON mapping portal email -> external recovery
  // address. Application administrators cannot read or modify it.
  ACCOUNT_RECOVERY_DIRECTORY: string;
  // KV namespace backing the OAuth provider (grants, clients, tokens). Required by
  // @cloudflare/workers-oauth-provider. Created via `wrangler kv namespace create OAUTH_KV`.
  OAUTH_KV: KVNamespace;
  // Injected into the handler env at runtime by OAuthProvider. The helper API the
  // consent handler uses to parse / look up / complete authorization requests.
  OAUTH_PROVIDER: OAuthHelpers;
}
