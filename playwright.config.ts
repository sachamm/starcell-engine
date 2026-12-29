import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env["STARCELL_TEST_PORT"] ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid STARCELL_TEST_PORT");
const url = `http://127.0.0.1:${port}`;
const runAllBrowsers = process.env["PLAYWRIGHT_ALL_BROWSERS"] === "1";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env["CI"]),
  retries: process.env["CI"] ? 1 : 0,
  reporter: process.env["CI"] ? "github" : "list",
  use: {
    baseURL: url,
    trace: "on-first-retry",
    viewport: { width: 1280, height: 720 },
  },
  webServer: {
    command: `npm run dev:ui -- --port ${port}`,
    url: url,
    reuseExistingServer: !process.env["CI"],
    timeout: 30_000,
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    ...(runAllBrowsers
      ? [
          {
            name: "firefox",
            use: { ...devices["Desktop Firefox"] },
          },
          {
            name: "webkit",
            use: { ...devices["Desktop Safari"] },
          },
        ]
      : []),
  ],
});
