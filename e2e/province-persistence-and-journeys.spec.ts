import { expect, test, type Page } from "@playwright/test";
import { readFile, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { AUTOSAVE_SLOT_ID, AUTOSAVE_PROTECTED_ALT_SLOT_ID } from "../engine/ui/view-model/save-slots.js";

const scenario = "scn_stress_province";
const campaign = "galactic-stress-sandbox";
const button = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" });

function inspect(raw: string) {
  expect(raw.startsWith("scv3:")).toBe(true);
  expect(raw.includes("solo_v1:")).toBe(false);
  const save = JSON.parse(raw.slice(5));
  expect(save.header).toMatchObject({
    campaignId: campaign, scenarioId: scenario, tierBodyKind: "province_checkpoint_suffix",
  });
  expect(save.privateBlock.length).toBe(349_528);
  const bytes = Buffer.from(save.privateBlock, "base64");
  expect(bytes.length).toBe(262_144);
  expect(bytes.readUInt32BE()).toBeGreaterThan(0);
  expect(bytes.readUInt32BE()).toBeLessThan(45 * 1024);
  return save;
}

async function quick(page: Page, role: string) {
  await page.goto("/?mode=live&scenario=" + scenario + "&role=" + role + "&seed=province");
  await expect(button(page, role === "insurgent" ? "Confirm Orbital Staging" : "Auto-Deploy")).toBeVisible();
  await button(page, "Save").click();
  await expect(page.getByTestId("aria-live-region")).toHaveText("Saved snapshot.");
  const raw = await page.evaluate(async role => {
    const open = indexedDB.open("starcell_saves_v1");
    return new Promise<string>((resolve, reject) => {
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const store = open.result.transaction("quick_saves").objectStore("quick_saves");
        const keys = store.getAllKeys(), values = store.getAll();
        values.onsuccess = () => {
          resolve(values.result[keys.result.findIndex(k => String(k).includes(role))]);
          open.result.close();
        };
      };
    });
  }, role);
  inspect(raw);
  return raw;
}

async function observeWorker(page: Page) {
  await page.addInitScript(() => {
    const log: string[] = [];
    Object.assign(window, { workerLog: log });
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      if (blob instanceof Blob && blob.type.startsWith("text/javascript"))
        Object.assign(window, { inlineSource: blob.text() });
      return url;
    };
    window.Worker = class extends Worker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (options?.name === "province-opponent") {
          this.addEventListener("message", ({ data }) => {
            log.push(data.type === "decision" ? data.result.action.type : data.type);
          });
        }
      }
      override postMessage(message: any) {
        if (message.type === "init") log.push(message.agentKind, message.roleSetup.role);
        super.postMessage(message);
      }
    };
  });
}

for (const role of ["hegemony", "insurgent"] as const) {
  test(role + " launches Province from setup, receives a worker decision and concedes", async ({ page }) => {
    await observeWorker(page);
    // Use the composition root's legal placement generator for the human setup
    // batch too. The sandbox map editor only offers surface destinations.
    await page.route("**/app/main.tsx", async route => {
      const response = await route.fetch();
      const body = (await response.text())
        .replace("async fallback() {", "async fallback() { window.workerLog.push('fallback');")
        .replace("function candidates() {", `
        const opponent = aiRole;
        window.seat = publication;
        window.advanceSetup = async () => {
          const actions = candidates(humanRole).candidateActions;
          const action = actions.find(a => a.data?.pass) ?? actions.at(-1);
          const d = await publication.playerSession.getActiveDecision();
          const result = await publication.playerSession.submitDecision({
            decisionToken: d.decisionToken, action: choose(action)
          });
          return result.ok;
        };
        function candidates(aiRole = opponent) {`);
      await route.fulfill({ response, body });
    });
    await page.goto("/?screen=home");
    await button(page, /New Operation/).click();
    await expect(page.getByRole("tab", { name: /Province/ })).toHaveAttribute("aria-selected", "true");
    await page.locator("button[data-role=" + role + "]").first().click();
    await button(page, /Deploy now/).click();
    await expect(page.getByText("Northern Province Stress Scenario", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(role + " decides", { exact: false }).first()).toBeVisible();
    if (role === "hegemony") {
      await button(page, "Auto-Deploy").click();
      for (const kind of ["province.deployReinforcements", "province.purchaseUnits", "province.deployReinforcements"]) {
        await expect(page.locator("body")).toContainText(kind);
        expect(await page.evaluate(() => (window as any).advanceSetup())).toBe(true);
      }
    } else {
      await expect(button(page, "Confirm Orbital Staging")).toBeVisible();
    }
    const log = () => page.evaluate(() => (window as any).workerLog as string[]);
    await expect.poll(log).toContain("snapshot");
    expect(await log()).toEqual(expect.arrayContaining(["province_heuristic_v2",
      role === "hegemony" ? "insurgent" : "hegemony", "province.deployReinforcements"]));
    expect(await log()).not.toContain("error");
    expect(await log()).not.toContain("fallback");
    const result = await page.evaluate(async () => {
      const seat = (window as any).seat;
      const response = await seat.playerSession.concede();
      const { observed } = await seat.client.getView();
      return [response.ok, observed.campaignId, observed.scenarioId, observed.viewerRole, observed.phase];
    });
    expect(result).toEqual([true, campaign, scenario, role, "game_over"]);
  });
}

test("reload and Continue select the newest compatible autosave and retain playback", async ({ page }) => {
  await page.route("**/app/main.tsx", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace(
      "client: publication.client,", "client: window.playbackSeat = publication.client,") });
  });
  const primary = await quick(page, "hegemony");
  const alternate = await quick(page, "insurgent");
  await page.evaluate(async ({ primary, alternate, ids, campaign, scenario }) => {
    const open = indexedDB.open("starcell_saves_v1");
    await new Promise<void>((resolve, reject) => {
      open.onsuccess = () => {
        const tx = open.result.transaction(["slot_index", "slot_payloads"], "readwrite");
        ids.forEach((slotId, i) => {
          const metadata = { slotId, label: slotId, campaignId: campaign, scenarioId: scenario,
            role: i ? "insurgent" : "hegemony", turn: 1, turnLimit: 10, difficulty: "standard",
            scenarioName: i ? "Latest Province" : "Prior Province", savedAtIso: new Date(1000 + i).toISOString() };
          tx.objectStore("slot_index").put({ slotId, metadata, generation: 1,
            publicationId: crypto.randomUUID(), deleted: false }, slotId);
          tx.objectStore("slot_payloads").put(i ? alternate : primary, slotId);
        });
        tx.oncomplete = () => { open.result.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
  }, { primary, alternate, ids: [AUTOSAVE_SLOT_ID, AUTOSAVE_PROTECTED_ALT_SLOT_ID], campaign, scenario });
  await page.goto("/?screen=home");
  await page.reload();
  const resume = button(page, /Continue Operation/);
  await expect(resume).toContainText("Latest Province");
  await resume.click();
  await expect(button(page, "Confirm Orbital Staging")).toBeVisible();
  const bounds = await page.evaluate(async () => {
    const path = "/view-model/playback.ts";
    const { seekPlaybackHistory } = await import(path);
    const retained = await (window as any).playbackSeat.getRetainedPlaybackWindow();
    const { replayFloorObsSeq, latestObsSeq } = retained;
    const seek = (seq: number) => seekPlaybackHistory({ queue: [] }, retained, seq).historyCursor;
    return { replayFloorObsSeq, latestObsSeq, first: seek(-1), last: seek(latestObsSeq + 1) };
  });
  expect(bounds.latestObsSeq).toBeGreaterThan(bounds.replayFloorObsSeq);
  expect(bounds.first).toBe(bounds.replayFloorObsSeq);
  expect(bounds.last).toBe(bounds.latestObsSeq);
  await button(page, "Pause").click();
  await expect(button(page, "Step Forward")).toBeVisible();
  await button(page, "Replay Last Beat").click();
  await expect(button(page, "Step Forward")).toBeEnabled();
  await button(page, "Step Forward").click();
  await expect(button(page, "Step Forward")).toBeDisabled();
});

test("quota rollback and divergent fallback recovery preserve both downloadable saves", async ({ page }) => {
  const prior = await quick(page, "hegemony");
  const recovered = await quick(page, "insurgent");
  const result = await page.evaluate(async ({ prior, recovered, campaign, scenario }) => {
    const path = "/app/storage.ts";
    const { AsyncSlotStorage } = await import(path);
    const slots = new AsyncSlotStorage();
    await slots.startup();
    const slotId = "slot_1";
    const meta = { slotId, campaignId: campaign, scenarioId: scenario, label: "Province",
      scenarioName: "Province", role: "hegemony", difficulty: "standard", turn: 1, turnLimit: 10,
      savedAtIso: new Date().toISOString() };
    const save = () => slots.saveManual(meta, prior, slots.captureHandle(slotId));
    await save();
    const original = IDBObjectStore.prototype.put;
    let code;
    try {
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === "slot_payloads") throw new DOMException("Full", "QuotaExceededError");
        return original.apply(this, args);
      };
      await slots.saveManual(meta, recovered, slots.captureHandle(slotId));
    } catch (e) { code = (e as Error).message; }
    finally { IDBObjectStore.prototype.put = original; }
    const offline = new AsyncSlotStorage({ indexedDB: null, local: localStorage });
    await offline.startup();
    await offline.saveManual({ ...meta, role: "insurgent" }, recovered, offline.captureHandle(slotId));
    return { code, fallback: !!localStorage.getItem("starcell_fallback_slot_v2:" + slotId) };
  }, { prior, recovered, campaign, scenario });
  expect(result).toEqual({ code: "QUOTA_EXCEEDED", fallback: true });
  await page.goto("/?screen=home");
  await button(page, /Load Save/).click();
  const section = page.getByRole("region", { name: "Recovered saves" });
  await expect(section).toBeVisible();
  const download = page.waitForEvent("download");
  await section.getByRole("button", { name: /Export/ }).click();
  const raw = await readFile(await (await download).path(), "utf8");
  inspect(raw);
  expect(raw === recovered).toBe(true);
  expect(await page.evaluate(async prior => {
    const path = "/app/storage.ts";
    const { AsyncSlotStorage } = await import(path);
    const slots = new AsyncSlotStorage();
    await slots.startup();
    return localStorage.getItem("starcell_fallback_slot_v2:slot_1") === null &&
      await slots.exportSlot("slot_1") === prior;
  }, prior)).toBe(true);
});

test("production UI and inline worker exclude private scenario data", async ({ page }) => {
  test.setTimeout(90_000);
  // The TypeScript build alone does not emit a browser bundle.
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], { stdio: "pipe" });
  const assets = await readdir("dist/ui/assets");
  const chunks = assets.filter(name => /^ui-.*\.js$/.test(name));
  expect(chunks.some(name => name.startsWith("ui-app-"))).toBe(true);
  await page.route("**/*", route => {
    if (/^(blob|data):/.test(route.request().url())) return route.continue();
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ path: "dist/ui/index.html" });
    if (path.startsWith("/assets/") && assets.includes(path.slice(8)))
      return route.fulfill({ path: "dist/ui" + path });
    return route.abort();
  });
  await observeWorker(page);
  await quick(page, "insurgent");
  await expect.poll(() => page.evaluate(() => (window as any).workerLog)).toContain("snapshot");
  const sentinel = /reserveOperativeIds["']?\s*:\s*\[\s*["']chr_ins_08|startingInsurgentDeploymentPlanetIds["']?\s*:\s*\[\s*["']pln_01/;
  const source = await page.evaluate(() => (window as any).inlineSource);
  expect(source.length).toBeGreaterThan(1000);
  expect(sentinel.test(source)).toBe(false);
  const leaks = [];
  for (const chunk of chunks) {
    const match = sentinel.exec(await readFile("dist/ui/assets/" + chunk, "utf8"));
    if (match) leaks.push({ chunk, field: match[0] });
  }
  expect(leaks).toEqual([]);
});
