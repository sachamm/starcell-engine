import { expect, type Locator, type Page } from "@playwright/test";

export const decisionSurface = (page: Page) => page.getByTestId("decision-drawer");
export const commitButton = (surface: Locator) => surface.locator(".sp-orders-commit button");
export const enabledButtons = (locator: Locator) =>
  locator.locator('button:not([disabled]):not([aria-disabled="true"])');

export async function saveStores(page: Page, clear = false) {
  return page.evaluate(async clear => {
    const db = await new Promise<IDBDatabase | null>((resolve, reject) => {
      const request = indexedDB.open("starcell_saves_v1");
      // A fixture may have no database. Avoid creating an empty version 1 schema.
      request.onupgradeneeded = () => {
        request.transaction!.abort();
        resolve(null);
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const stores: Record<string, Record<string, unknown>> = {};
    if (!db) return stores;
    try {
      const names = Array.from(db.objectStoreNames);
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(names, clear ? "readwrite" : "readonly");
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        for (const name of names) {
          const store = tx.objectStore(name);
          if (clear) {
            store.clear();
            continue;
          }
          const keys = store.getAllKeys();
          const values = store.getAll();
          values.onsuccess = () => {
            // Structured-clone metadata includes Maps and Sets, which JSON would drop.
            const entries = keys.result.map((key, i) => [String(key), values.result[i]]);
            stores[name] = JSON.parse(JSON.stringify(Object.fromEntries(entries), (_, value) =>
              value instanceof Map || value instanceof Set ? [...value] : value));
          };
        }
      });
      return stores;
    } finally {
      db.close();
    }
  }, clear);
}

export async function collectClientLeakSurface(page: Page, consoleLogs: readonly string[] = []) {
  const dom = await page.evaluate(() => [
    document.title, document.documentElement.innerHTML, document.body.innerText,
    ...Array.from(document.querySelectorAll("*"), el => el.getAttributeNames()
      .filter(name => name.startsWith("aria-") || name === "title")
      .map(name => el.getAttribute(name)).join(" ")),
    ...Object.entries(localStorage).flat(), ...Object.entries(sessionStorage).flat(),
  ].join("\n"));
  return [dom, JSON.stringify(await saveStores(page)), ...consoleLogs].join("\n");
}

export async function assertLoadedCampaign(page: Page, expected: {
  campaignId: string;
  scenarioId: string;
  tier: "star_system" | "province";
  role: "hegemony" | "insurgent";
}) {
  await expect(page.locator('[data-session-mode="live"]')).toHaveAttribute("data-viewer-role", expected.role);
  const loaded = await page.evaluate(async () => {
    const modulePath = "/app/campaign-bundle.ts";
    const { BUNDLED_PUBLIC_CAMPAIGN: pack } = await import(modulePath);
    return { campaignId: pack.manifest.id, scenarios: pack.scenarios };
  });
  expect(loaded.campaignId).toBe(expected.campaignId);
  const scenario = loaded.scenarios.find((s: { id: string }) => s.id === expected.scenarioId);
  expect(scenario).toMatchObject({ tier: expected.tier });
  await expect(page.locator(".sp-left-rail")).toContainText(`Scenario: ${scenario.name}`);
  const selector = page.locator("#sp-scenario-select");
  if (await selector.count()) await expect(selector).toHaveValue(expected.scenarioId);
}

export async function assertNoRejection(page: Page) {
  await expect(page.getByTestId("drawer-rejection-banner")).toHaveCount(0);
  await expect(page.getByTestId("status-toast").filter({ hasText: /Submission rejected/i })).toHaveCount(0);
  await expect(page.getByTestId("aria-live-region")).not.toContainText(/Submission rejected/i);
}
