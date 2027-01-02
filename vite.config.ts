import { defineConfig } from "vite";
import { starcellCampaignPlugin, VIRTUAL_CAMPAIGN_PUBLIC_ID } from "./scripts/vite-campaign-plugin.js";

function normalizeModuleId(id: string): string {
  return id.replaceAll("\\", "/");
}

export default defineConfig({
  root: "engine/ui",
  base: "./",
  plugins: [starcellCampaignPlugin()],
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "preact",
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "../../dist/ui",
    emptyOutDir: true,
    target: "es2023",
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = normalizeModuleId(id);
          if (
            normalized.includes("/node_modules/preact/") ||
            normalized.includes("/node_modules/@preact/signals/")
          ) {
            return "ui-vendor";
          }
          if (
            normalized === `\0${VIRTUAL_CAMPAIGN_PUBLIC_ID}` ||
            normalized.includes("/engine/ui/view-model/") ||
            (normalized.includes("/engine/ui/app/") && !normalized.endsWith("/engine/ui/app/main.tsx"))
          ) {
            return "ui-app";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
  },
});
