// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { join } from "node:path";
import { defineConfig, type Plugin, type Rollup } from "vite";
import { fakeSes } from "./scripts/climb/lib/practice-ses.mjs";
import tsconfigPaths from "vite-tsconfig-paths";

// Phosphor keeps all six drawings in each icon module. Keep regular and the variants the app draws.
const iconVariants: Record<string, readonly string[]> = {
  Bell: ["duotone"],
  Check: ["bold"],
  CheckCircle: ["fill"],
  ClockCountdown: ["fill"],
  DotsThree: ["bold"],
  EnvelopeSimple: ["duotone"],
  Lightning: ["duotone"],
  Plugs: ["duotone"],
  Sparkle: ["fill"],
  Star: ["fill"],
  WarningCircle: ["fill"],
  Wrench: ["bold"],
  X: ["bold"],
};
const ICON_DRAWING = /\[\s*"(thin|light|bold|duotone|fill|regular)",[\s\S]*?\n {2}\],?/g;
const ICON_WEIGHT = /<(\w+)Icon\b[^<>]*?\bweight=(?:"(\w+)"|\{([^{}]*)\})/g;

function houseIconWeights(): Plugin {
  const hasWeight = (icon: string, weight: string) => weight === "regular" || Boolean(iconVariants[icon]?.includes(weight));
  return {
    name: "house-icon-weights",
    enforce: "pre",
    transform(code, id) {
      const icon = /\/@phosphor-icons\/react\/dist\/defs\/(\w+)\.es\.js$/.exec(id)?.[1];
      if (icon) return code.replace(ICON_DRAWING, (drawing, weight) => hasWeight(icon, weight) ? drawing : "");
      if (id.includes("/app/") && !id.includes("/node_modules/")) {
        for (const [, name, literal, expression] of code.matchAll(ICON_WEIGHT)) {
          const weights = literal ? [literal] : [...expression.matchAll(/["'](\w+)["']/g)].map(([, weight]) => weight);
          if (!weights.length || weights.some((weight) => !hasWeight(name, weight))) {
            this.error(`Add the ${name} drawing to iconVariants before using this weight.`);
          }
        }
      }
      return null;
    },
  };
}

/**
 * Root and the global layout load with every page, but each route is its own build entry, so Rollup cuts the app code
 * they import into dozens of small files by which other routes share it. Ship that code as one file, the icons it
 * draws as a second (apart, so kumo's chunks that draw them too never import the shell back) and TanStack Query,
 * which every page boots with, as a third.
 */
const SHELL_ROUTE = /\/app\/(root|routes\/global)\.tsx/;
const ICON_IMPORT = /import\s*\{([^}]*)\}\s*from\s*["']@phosphor-icons\/react["']/g;
const ICON_MODULE = /\/@phosphor-icons\/react\/dist\/(?:csr|defs)\/(\w+)\.es\.js$/;
const shellChunks = new WeakMap<object, Map<string, string>>();

function shellChunk(id: string, { getModuleIds, getModuleInfo }: Rollup.ManualChunkMeta) {
  if (id.includes("/node_modules/@tanstack/")) return "query";
  let chunks = shellChunks.get(getModuleInfo);
  if (!chunks) {
    const ids = [...getModuleIds()];
    const shell = new Set(ids.filter((module) => SHELL_ROUTE.test(module)));
    for (const module of shell) {
      for (const dep of getModuleInfo(module)?.importedIds ?? []) if (!dep.includes("/node_modules/")) shell.add(dep);
    }
    const icons = new Set<string>();
    for (const module of shell) {
      for (const [, names] of (getModuleInfo(module)?.code ?? "").matchAll(ICON_IMPORT)) {
        for (const name of names.split(",")) icons.add(name.trim().split(/\s+as\s+/)[0].replace(/Icon$/, ""));
      }
    }
    chunks = new Map([...shell].map((module) => [module, "shell"]));
    for (const module of ids) {
      const icon = ICON_MODULE.exec(module)?.[1];
      if (icon && icons.has(icon)) chunks.set(module, "shell-icons");
    }
    shellChunks.set(getModuleInfo, chunks);
  }
  return chunks.get(id);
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
  environments: {
    client: { build: { rollupOptions: { output: { manualChunks: shellChunk, onlyExplicitManualChunks: true } } } },
  },
  optimizeDeps: {
    // Keep cold dev sessions from replacing React's shared chunk mid-navigation.
    include: [
      "@cloudflare/kumo", "@cloudflare/kumo/primitives/toast", "@phosphor-icons/react", "@tanstack/react-query", "zustand", "zod", "dompurify",
      "@tiptap/react", "@tiptap/starter-kit", "@tiptap/extension-color", "@tiptap/extension-highlight",
      "@tiptap/extension-image", "@tiptap/extension-link", "@tiptap/extension-text-align",
      "@tiptap/extension-text-style", "@tiptap/extension-underline", "@tiptap/pm/state", "@tiptap/pm/view",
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
