// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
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
    cloudflare({
      viteEnvironment: { name: "ssr" },
      remoteBindings: false,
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
