import { defineConfig } from "vite";
import { starcellCampaignPlugin } from "./scripts/vite-campaign-plugin.js";

export default defineConfig({
  root: "engine/ui",
  base: "./",
  plugins: [starcellCampaignPlugin()],
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "preact",
  },
  build: {
    outDir: "../../dist/ui",
    emptyOutDir: true,
    target: "es2023",
  },
  server: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
  },
});
