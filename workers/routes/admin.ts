import { resolveBrand } from "./brand";
// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
//
// Administrator-only quiz and operator recovery routes.

import { Hono } from "hono";
import type { SessionClaims } from "../lib/auth";
import { normalizeMailAddress } from "../lib/mail-address";
import { adminQuizApp } from "../quiz/admin-routes";
import type { Env } from "../types";
import {
  MailboxAccessError,
  mailboxAccess,
} from "../lib/mailbox-access";
import { isQuizEnabled, isSemanticSearchEnabled } from "../lib/features.ts";
import { createAdminReadDisclosureGuard } from "./admin-read-disclosure-guard.ts";
import { adminInboundRecoveryApp } from "./admin-inbound-recovery.ts";
import { adminOutboundRecoveryApp } from "./admin-outbound-recovery.ts";
import { createAdminImportRouteHandler } from "./admin-import.ts";

type AdminEnv = { Bindings: Env; Variables: { session?: SessionClaims } };

const adminApp = new Hono<AdminEnv>();

// Gate: ADMIN only (the app-level gate already guarantees a valid session).
adminApp.use("*", async (c, next) => {
  const session = c.get("session");
  if (!session) return c.redirect("/login", 302);
  if (session.role !== "ADMIN") return c.text("Forbidden", 403);
  return next();
});
adminApp.use(
  "*",
  createAdminReadDisclosureGuard({
    checkAdministrator: async (env, userId) => {
      try {
        await mailboxAccess(env).requireMailboxAdministrator(userId);
        return true;
      } catch (error) {
        if (error instanceof MailboxAccessError && error.code === "FORBIDDEN") {
          return false;
        }
        throw error;
      }
    },
  }),
);

// Quiz admin console (open/close, edit questions, grade, results, seed). Mounted
// inside adminApp so it inherits the ADMIN-only guard above.
adminApp.route("/quizzes", adminQuizApp);
adminApp.route("/", adminInboundRecoveryApp);
adminApp.route("/", adminOutboundRecoveryApp);

adminApp.post("/mailboxes/:mailboxId/semantic-rebuild", async (c) => {
  const brand = resolveBrand(c.env.BRAND);
  if (
    !isSemanticSearchEnabled(c.env.FEATURES, brand.id) ||
    !c.env.SEMANTIC_INDEX
  ) {
    return c.json({ error: "Meaning search is not enabled in this environment." }, 409);
  }
  const mailboxId = normalizeMailAddress(c.req.param("mailboxId"));
  const managed = await mailboxAccess(c.env).listManagedMailboxes(
    c.get("session")!.sub,
  );
  if (
    !mailboxId ||
    !managed.some(
      (mailbox) => mailbox.address === mailboxId && mailbox.is_active === 1,
    )
  ) {
    return c.json({ error: "Active Mailbox not found." }, 404);
  }
  try {
    const stub = c.env.MAILBOX.get(c.env.MAILBOX.idFromName(mailboxId));
    await stub.rebuildSemanticIndex(mailboxId);
    return c.json({ scheduled: true });
  } catch {
    return c.json({ error: "Meaning index rebuild could not be scheduled." }, 503);
  }
});

adminApp.post("/import/:mailboxId", createAdminImportRouteHandler());

export { adminApp };
