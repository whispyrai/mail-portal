// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
//
// Public, Worker-rendered pages: the apex landing page and the login flow.
// Kept out of the React SPA so they sit cleanly in front of the auth gate.

import type { Context } from "hono";
import {
  hashPassword,
  verifyPassword,
  verifySession,
  readCookie,
  SESSION_COOKIE_NAME,
  signSession,
  buildSessionCookie,
  clearSessionCookie,
  cookieDomainFor,
  type SessionClaims,
} from "../lib/auth";
import { getUserByEmail, getUserById, countUsers } from "../lib/users";
import { provisionAccount } from "../lib/account-provisioning";
import { escapeHtml } from "../lib/email-helpers";
import { safeReturnTo } from "../lib/auth";
import { loginThrottle } from "../lib/login-throttle-d1";
import { pageShell, brandLogo, resolveBrand, type BrandConfig } from "./brand";
import type { Env } from "../types";
import { PASSKEY_OFFER_KEY } from "../../shared/passkey";

type Ctx = Context<{ Bindings: Env; Variables: { session?: SessionClaims } }>;

// Shown only where the browser can do it. On a device that has its own Face ID
// or fingerprint, a password sign-in leaves a note for the mail app, which then
// offers to turn it on.
const PASSKEY_SIGN_IN = `<button type="button" id="passkey" class="secondary block" style="margin-top:10px" hidden>Use Face ID or fingerprint</button>
      <div class="err" id="passkey-error" style="margin:10px 0 0" hidden></div>
      <script>
(() => {
  if (!window.PublicKeyCredential?.parseRequestOptionsFromJSON) return;
  const button = document.getElementById("passkey");
  const error = document.getElementById("passkey-error");
  const label = button.textContent;
  const post = (path, body) =>
    fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  button.hidden = false;
  PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then((available) => {
    if (available) {
      button.form.addEventListener("submit", () => sessionStorage.setItem("${PASSKEY_OFFER_KEY}", "1"));
    }
  });
  button.addEventListener("click", async () => {
    error.hidden = true;
    button.disabled = true;
    button.textContent = "Waiting for your device…";
    try {
      const { options, txn } = await (await post("/login/passkey/options", {})).json();
      const credential = await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
      });
      const returnTo = button.form.elements.returnTo?.value;
      const response = await post("/login/passkey", { txn, credential, returnTo });
      if (response.ok) {
        sessionStorage.removeItem("${PASSKEY_OFFER_KEY}");
        return location.replace((await response.json()).redirectTo);
      }
      error.textContent = "This device is not set up for Face ID or fingerprint sign-in. Sign in with your password.";
      error.hidden = false;
    } catch (failure) {
      if (failure.name !== "NotAllowedError") {
        error.textContent = "We could not reach the server. Check your connection and try again.";
        error.hidden = false;
      }
    }
    button.disabled = false;
    button.textContent = label;
  });
})();
      </script>`;

/** Start a session for these claims on this response. */
export async function startSession(c: Ctx, claims: SessionClaims) {
  const url = new URL(c.req.url);
  c.header(
    "Set-Cookie",
    buildSessionCookie(await signSession(claims, c.env.JWT_SECRET), {
      secure: url.protocol === "https:",
      domain: cookieDomainFor(c.req.header("host") || url.host, c.env.DOMAINS),
    }),
  );
}

function renderLogin(
  brand: BrandConfig,
  opts: {
    error?: string;
    notice?: string;
    email?: string;
    bootstrap?: boolean;
    returnTo?: string | null;
  } = {},
): string {
  const errorBlock = opts.error
    ? `<div class="err" role="alert">${opts.error}</div>`
    : opts.notice
      ? `<div class="flash warn" role="alert">${opts.notice}</div>`
      : "";
  const emailValue = opts.email ? ` value="${escapeHtml(opts.email)}"` : "";
  const heading = opts.bootstrap ? "Create the First Admin" : "Sign In";
  const sub = opts.bootstrap
    ? "No users exist yet. Sign in with the bootstrap email to create the admin account."
    : brand.loginTagline;
  // Carried through login so it resumes at the page that was asked for.
  const returnToField = opts.returnTo
    ? `<input type="hidden" name="returnTo" value="${escapeHtml(opts.returnTo)}">`
    : "";
  return pageShell(
    brand,
    `Sign In · ${brand.appName}`,
    `<main class="wrap--center">
  <div class="card card--auth">
    ${brandLogo(brand, { href: "/login" })}
    <h1 class="auth-heading">${heading}</h1>
    <p class="sub">${sub}</p>
    ${errorBlock}
    <form method="post" action="/login" autocomplete="off">
      ${returnToField}
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocapitalize="off" spellcheck="false" autocomplete="username" placeholder="you@${brand.mailDomain}"${emailValue}>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required autocomplete="current-password">
      <button type="submit" class="block">${opts.bootstrap ? "Create admin & sign in" : "Sign in"}</button>
      ${opts.bootstrap ? "" : PASSKEY_SIGN_IN}
    </form>
	    <p class="note"><a href="/account/recover/request">Forgot your password?</a></p>
	    <p class="note">${brand.loginNote}</p>
  </div>
</main>`,
  );
}

export async function loginPage(c: Ctx) {
  const bootstrap =
    (await countUsers(c.env)) === 0 && Boolean(c.env.ADMIN_BOOTSTRAP_EMAIL);
  const returnTo = safeReturnTo(c.req.query("returnTo"));
  // A teammate whose open tab was bounced here still carries their signed
  // session cookie; only they can learn from it that an admin turned them off.
  const token = readCookie(c.req.header("cookie"), SESSION_COOKIE_NAME);
  const claims = token ? await verifySession(token, c.env.JWT_SECRET) : null;
  const turnedOff =
    claims && (await getUserById(c.env, claims.sub))?.is_active === 0
      ? {
          notice:
            "You were signed out because your access was turned off. Ask your admin to turn it back on.",
          email: claims.email,
        }
      : {};
  return c.html(
    renderLogin(resolveBrand(c.env.BRAND), {
      bootstrap,
      returnTo,
      ...turnedOff,
    }),
  );
}

export async function handleLogin(c: Ctx) {
  const brand = resolveBrand(c.env.BRAND);
  const form = await c.req.parseBody();
  const email = String(form.email || "")
    .trim()
    .toLowerCase();
  const password = String(form.password || "");
  const returnTo = safeReturnTo(String(form.returnTo || ""));

  if (!email || !password) {
    return c.html(
      renderLogin(brand, {
        error: "Email and password are required.",
        email,
        returnTo,
      }),
      400,
    );
  }

  const loginIdentity = {
    email,
    ip: c.req.header("cf-connecting-ip") || "unknown",
    secret: c.env.JWT_SECRET,
  };
  const throttle = loginThrottle(c.env);
  const admission = await throttle.admit(loginIdentity);
  if (!admission.allowed) {
    return c.html(
      renderLogin(brand, {
        error: "Too many sign-in attempts. Try again later.",
        email,
        returnTo,
      }),
      429,
      { "Retry-After": String(admission.retryAfterSeconds) },
    );
  }
  const attempt = admission.attempt;

  let user = await getUserByEmail(c.env, email);

  // Bootstrap: with zero users, the configured bootstrap email self-provisions
  // the first ADMIN account (and its mailbox) on first login.
  if (!user && c.env.ADMIN_BOOTSTRAP_EMAIL) {
    const total = await countUsers(c.env);
    if (total === 0 && email === c.env.ADMIN_BOOTSTRAP_EMAIL.toLowerCase()) {
      if (!password) {
        await throttle.recordSuccess(attempt);
        return c.html(
          renderLogin(brand, {
            error: "Enter a password.",
            bootstrap: true,
            returnTo,
          }),
          400,
        );
      }

      const { hash, salt } = await hashPassword(password, c.env.JWT_SECRET);
      try {
        user = await provisionAccount(c.env, {
          email,
          passwordHash: hash,
          passwordSalt: salt,
          role: "ADMIN",
          mailboxAddress: email,
          displayName: email.split("@")[0],
          ownershipConfirmedAt: Date.now(),
        });
      } catch (error) {
        await throttle.recordSuccess(attempt);
        console.error("[auth] failed to bootstrap admin and mailbox", {
          email,
          error: error instanceof Error ? error.message : String(error),
        });
        return c.html(
          renderLogin(brand, {
            error:
              "Could not create the admin account and mailbox. Please retry or inspect logs.",
            bootstrap: true,
            returnTo,
          }),
          500,
        );
      }
    }
  }

  const ok =
    user !== undefined &&
    (await verifyPassword(
      password,
      user.password_salt,
      user.password_hash,
      c.env.JWT_SECRET,
    ));
  if (!user || !ok) {
    await throttle.recordFailure(attempt);
    return c.html(
      renderLogin(brand, {
        error: "Invalid email or password.",
        email,
        returnTo,
      }),
      401,
    );
  }
  await throttle.recordSuccess(attempt);
  // Said only to someone who proved the password, so a guessed email learns
  // nothing about the account.
  if (user.is_active !== 1) {
    return c.html(
      renderLogin(brand, {
        notice: "This account is turned off. Ask your admin to turn it back on.",
        email,
        returnTo,
      }),
      403,
    );
  }

  await startSession(c, {
    sub: user.id,
    email: user.email,
    role: user.role,
    mailbox: user.mailbox_address,
    sessionVersion: user.session_version,
  });
  return c.redirect(returnTo ?? "/", 302);
}

export async function handleLogout(c: Ctx) {
  const url = new URL(c.req.url);
  const host = c.req.header("host") || url.host;
  c.header(
    "Set-Cookie",
    clearSessionCookie({
      secure: url.protocol === "https:",
      domain: cookieDomainFor(host, c.env.DOMAINS),
    }),
  );
  return c.redirect("/login", 302);
}

// ── Landing page (apex, public) ────────────────────────────────────

export function landingPage(c: Ctx) {
  const brand = resolveBrand(c.env.BRAND);
  const websiteLabel = brand.websiteUrl.replace(/^https?:\/\//, "");
  return c.html(
    pageShell(
      brand,
      brand.appName,
      `<main class="wrap--center"><div class="card card--auth auth-landing">
  ${brandLogo(brand, { href: brand.websiteUrl })}
  <h1 class="auth-heading">Team Mail</h1>
  <p class="sub">
    ${brand.landingBlurb}
  </p>
  <div class="row">
    <a class="btn" href="/login">Team sign in</a>
    <a class="btn secondary" href="${brand.websiteUrl}">Visit ${websiteLabel}</a>
  </div>
  <p class="note">© ${brand.name}</p>
</div></main>`,
    ),
  );
}
