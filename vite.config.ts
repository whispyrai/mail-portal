// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { fakeSes } from "./scripts/climb/lib/practice-ses.mjs";
import tsconfigPaths from "vite-tsconfig-paths";

/**
 * Phosphor ships six drawings of every icon and keeps all six in the bundle. The app draws only regular, bold,
 * fill and duotone, so thin and light are dropped from the icon files, and asking for one fails the build.
 */
const UNUSED_ICON_WEIGHT = /\[\s*"(?:thin|light)",[\s\S]*?\n {2}\],?\n/g;
const ASKS_FOR_UNUSED_WEIGHT = /weight(?:=\{?|:)\s*["'](?:thin|light)["']/;
function houseIconWeights(): Plugin {
  return {
    name: "house-icon-weights",
    enforce: "pre",
    transform(code, id) {
      if (id.includes("/@phosphor-icons/react/dist/defs/")) return code.replace(UNUSED_ICON_WEIGHT, "");
      if (id.includes("/app/") && !id.includes("/node_modules/") && ASKS_FOR_UNUSED_WEIGHT.test(code)) {
        this.error(`${id} draws a thin or light icon; add the weight back in houseIconWeights first.`);
      }
      return null;
    },
  };
}

/**
 * The dev server hosts the climb's practice SES. A session holding the practice credentials sends there
 * (workers/email-sender.ts), never to AWS. Builds never carry PRACTICE_SES_URL.
 */
let practiceSesUrl: string | undefined;
function practiceSes(): Plugin {
  return {
    name: "practice-ses",
    apply: "serve",
    config(config) {
      practiceSesUrl = `http://127.0.0.1:${config.server?.port ?? 5173}/__practice-ses`;
    },
    configureServer(server) {
      server.middlewares.use("/__practice-ses", async (req, res) => {
        const site = `http://127.0.0.1:${server.config.server.port}`;
        const runDir = join(process.env.MAIL_PORTAL_PLAYWRIGHT_STATE ?? ".wrangler", "practice-ses");
        const ses = fakeSes({ runDir, site, domains: String(req.headers["x-practice-domains"]), secret: String(req.headers.authorization).replace(/^Bearer /, "") });
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const answer = await ses(new Request("https://email.eu-west-2.amazonaws.com/v2/email/outbound-emails", { method: req.method, body: Buffer.concat(chunks) }));
        res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text());
      });
    },
  };
}

export default defineConfig({
  server: { watch: { ignored: ["**/script-logs/**"] } },
  optimizeDeps: {
    // Keep cold dev sessions from replacing React's shared chunk mid-navigation.
    include: [
      "@cloudflare/kumo", "@phosphor-icons/react", "@tanstack/react-query", "zustand", "zod", "dompurify",
      "@tiptap/react", "@tiptap/starter-kit", "@tiptap/extension-color", "@tiptap/extension-highlight",
      "@tiptap/extension-image", "@tiptap/extension-link", "@tiptap/extension-text-align",
      "@tiptap/extension-text-style", "@tiptap/extension-underline",
    ],
  },
  plugins: [
    practiceSes(),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      remoteBindings: false,
      config: () => (practiceSesUrl ? { vars: { PRACTICE_SES_URL: practiceSesUrl } } : undefined),
      ...(process.env.MAIL_PORTAL_PLAYWRIGHT_CONFIG
        ? {
            configPath: process.env.MAIL_PORTAL_PLAYWRIGHT_CONFIG,
          }
        : {}),
      ...(process.env.MAIL_PORTAL_PLAYWRIGHT_STATE
        ? { persistState: { path: process.env.MAIL_PORTAL_PLAYWRIGHT_STATE } }
        : {}),
    }),
    houseIconWeights(),
    tailwindcss(),
    reactRouter(),
    tsconfigPaths(),
  ],
});
