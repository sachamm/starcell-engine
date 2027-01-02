import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { _electron } from "@playwright/test";
import { DESKTOP_CSP_META, launchProvince } from "./package-release.js";

export function validateDesktopHtml(html: string): void {
  const offset = html.indexOf(DESKTOP_CSP_META);
  assert(offset >= 0 && /<head\b[^>]*>\s*$/i.test(html.slice(0, offset)) &&
    !/<script\b/i.test(html.slice(0, offset)), "Expected strict desktop CSP before scripts");
}

interface WorkerProbe {
  errors: string[];
  decision?: { campaignId: string; scenarioId: string };
  snapshotConfirmed: boolean;
}

interface Probe extends WorkerProbe {
  blocked: boolean;
  probing: boolean;
  violations: string[];
}

// Self-contained for injection into the renderer. Each worker tracks its own request IDs.
export function createWorkerProbeTracker(state: WorkerProbe) {
  const pending = new Map<string, NonNullable<WorkerProbe["decision"]>>();
  let initialized = false;
  let awaitingSnapshot = false;
  let snapshotId: string | undefined;
  return {
    sent(message: unknown) {
      const request = message as { type: string; requestId: string; observed?: { tier: string; campaignId: string; scenarioId: string } };
      if (request?.type === "decide" && request.observed?.tier === "province") {
        const { campaignId, scenarioId } = request.observed;
        pending.set(request.requestId, { campaignId, scenarioId });
      }
      if (awaitingSnapshot && request?.type === "snapshot") snapshotId = request.requestId;
    },
    received(data: { type: string; op?: string; requestId?: string; fallback?: boolean;
      result?: { fallback?: boolean; action?: { type: string } } }) {
      if (data?.type === "ok" && data.op === "init") initialized = true;
      if (data?.type === "error" || data?.type === "fallback" || data?.fallback || data?.result?.fallback)
        state.errors.push("Worker failed or fell back");
      if (data?.type === "decision" && initialized && data.requestId && data.result?.action?.type) {
        const identity = pending.get(data.requestId);
        if (!identity) return;
        pending.delete(data.requestId);
        state.decision = identity;
        state.snapshotConfirmed = false;
        awaitingSnapshot = true;
        snapshotId = undefined;
      }
      if (data?.type === "snapshot" && awaitingSnapshot && snapshotId && data.requestId === snapshotId) {
        state.snapshotConfirmed = true;
        awaitingSnapshot = false;
      }
    },
  };
}

export function isWorkerProbeReady(state: WorkerProbe): boolean {
  return !!state.decision && state.snapshotConfirmed && !state.errors.length;
}

declare global {
  interface Window { desktopProbe: Probe }
}

// Record only public identifiers and response status. Keep the real worker and message channel.
function installProbe(createTracker: typeof createWorkerProbeTracker): void {
  const state: Probe = window.desktopProbe = { blocked: false, probing: false, violations: [], errors: [], snapshotConfirmed: false };
  document.addEventListener("securitypolicyviolation", event => {
    if (state.probing && event.effectiveDirective === "script-src" && event.blockedURI === "eval" &&
        event.disposition === "enforce") {
      state.probing = false;
      state.blocked = true;
    } else state.violations.push(event.effectiveDirective + " " + event.blockedURI);
  });
  window.Worker = class extends Worker {
    private readonly tracker = createTracker(state);

    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      this.addEventListener("error", () => state.errors.push("Worker startup or execution failed"));
      this.addEventListener("message", ({ data }) => this.tracker.received(data));
    }

    override postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions): void {
      this.tracker.sent(message);
      if (Array.isArray(options)) super.postMessage(message, options);
      else super.postMessage(message, options);
    }
  };
}

async function smoke(app: string): Promise<void> {
  validateDesktopHtml(readFileSync(path.join(app, "web/index.html"), "utf8"));
  const { campaign } = JSON.parse(readFileSync(path.resolve(app, "../release-manifest.json"), "utf8")) as {
    campaign: { id: string; provinceScenarioIds: string[] };
  };
  assert(campaign.id && campaign.provinceScenarioIds.length, "Smoke requires a packaged Province scenario");
  const desktop = fileURLToPath(new URL("../../desktop/", import.meta.url));
  const executablePath = createRequire(import.meta.url)(path.join(desktop, "node_modules/electron")) as string;
  const profile = mkdtempSync(path.join(tmpdir(), "desktop-smoke-"));
  try {
    const electron = await _electron.launch({ executablePath, args: ["--user-data-dir=" + profile, app], chromiumSandbox: true });
    try {
      const page = await electron.firstWindow();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("console", message => {
        if (/fallback|fell back/i.test(message.text())) errors.push(message.text());
      });
      await page.addInitScript({ content: `(${installProbe})(${createWorkerProbeTracker})` });
      const home = pathToFileURL(path.join(app, "web/index.html"));
      home.searchParams.set("screen", "home");
      await page.goto(home.href);
      // Run outside the debugger evaluation stack, which may itself bypass CSP.
      await page.evaluate(() => {
        setTimeout(() => {
          window.desktopProbe.probing = true;
          try {
            eval("1 + 1");
            window.desktopProbe.errors.push("eval succeeded");
          } catch (error) {
            if (!(error instanceof EvalError)) window.desktopProbe.errors.push("Unexpected eval error");
          }
        }, 0);
      });
      await page.waitForFunction(() => window.desktopProbe.blocked || window.desktopProbe.errors.length);
      const enforcement = await page.evaluate(() => window.desktopProbe);
      assert.deepEqual([...enforcement.violations, ...enforcement.errors], []);
      assert(enforcement.blocked);
      await page.getByRole("button", { name: /New Operation/i }).click();
      await page.evaluate(() => {
        delete window.desktopProbe.decision;
        window.desktopProbe.snapshotConfirmed = false;
      });
      await launchProvince(page, true);
      await page.waitForFunction(() => window.desktopProbe.snapshotConfirmed || window.desktopProbe.errors.length);
      const probe = await page.evaluate(() => window.desktopProbe);
      assert.deepEqual([...errors, ...probe.violations, ...probe.errors], []);
      assert(probe.blocked);
      assert(isWorkerProbeReady(probe));
      assert(probe.decision && probe.decision.campaignId === campaign.id && campaign.provinceScenarioIds.includes(probe.decision.scenarioId));
      assert.equal(await page.getByTestId("ai-failure-banner").isVisible(), false);
      console.log("Sandboxed desktop CSP and Province worker passed", probe.decision);
    } finally { await electron.close(); }
  } finally { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = process.argv.indexOf("--app");
  const app = process.argv[index + 1];
  if (index < 2 || !app) throw new Error("Expected --app <release>/desktop");
  await smoke(path.resolve(process.env["INIT_CWD"] ?? process.cwd(), app));
}
