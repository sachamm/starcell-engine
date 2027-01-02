import { basename, resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";

const matrix = process.env["STARCELL_E2E_MATRIX"] === "1";
const basePort = Number(process.env["STARCELL_TEST_PORT"] ?? 4173);
const minimal = { name: "minimal", dir: "examples/minimal-sandbox" };
const stress = { name: "stress-province", dir: "examples/galactic-stress-sandbox" };
const freeholdDir = process.env["STARCELL_FREEHOLD_DIR"]?.trim();
const dir = process.env["STARCELL_CAMPAIGN_DIR"]?.trim() || minimal.dir;
const name = freeholdDir && resolve(dir) === resolve(freeholdDir)
  ? "freehold"
  : basename(dir) === basename(minimal.dir) ? minimal.name
  : basename(dir) === basename(stress.dir) ? stress.name : "freehold";
const campaigns = matrix
  ? [minimal, stress, ...(freeholdDir ? [{ name: "freehold", dir: freeholdDir }] : [])]
  : [{ name, dir }];
if (!Number.isInteger(basePort) || basePort < 1 || basePort + campaigns.length - 1 > 65535) {
  throw new Error("Invalid STARCELL_TEST_PORT range");
}
const servers = campaigns.map((campaign, index) => {
  const port = basePort + index;
  return { ...campaign, port, url: `http://127.0.0.1:${port}` };
});
const browsers = [
  { name: "chromium", device: devices["Desktop Chrome"] },
  ...(process.env["PLAYWRIGHT_ALL_BROWSERS"] === "1" ? [
    { name: "firefox", device: devices["Desktop Firefox"] },
    { name: "webkit", device: devices["Desktop Safari"] },
  ] : []),
];

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env["CI"]),
  retries: process.env["CI"] ? 1 : 0,
  reporter: process.env["CI"] ? "github" : "list",
  use: { trace: "on-first-retry", viewport: { width: 1280, height: 720 } },
  webServer: servers.map(({ port, url, dir }) => ({
    command: `npm run dev:ui -- --port ${port} --strictPort`,
    env: { STARCELL_CAMPAIGN_DIR: dir },
    url,
    reuseExistingServer: !matrix && !process.env["CI"],
    timeout: 30_000,
  })),
  projects: servers.flatMap(({ name, url }) => browsers.map(browser => ({
    name: `${name}-${browser.name}`,
    testMatch: name === "minimal" ? "**/e2e/*.spec.ts" : "**/e2e/province-*.spec.ts",
    testIgnore: name === "minimal" ? ["**/e2e/province-*.spec.ts"] : [],
    use: { ...browser.device, baseURL: url },
  }))),
});
