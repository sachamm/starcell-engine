import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import {
  checkBoundaries,
  checkRawCatalogCharacterLookups,
  isWorkerRoot,
  REQUIRED_WORKER_ROOTS,
  stripImportQuery,
} from "../../scripts/check-boundaries.js";
import { checkCssFocusShadows } from "../../scripts/check-css-focus-shadows.js";
import {
  buildPublicCampaignPack,
  starcellCampaignPlugin,
  VIRTUAL_CAMPAIGN_HOST_ID,
  VIRTUAL_CAMPAIGN_ID,
  VIRTUAL_CAMPAIGN_PUBLIC_ID,
} from "../../scripts/vite-campaign-plugin.js";

function writeFiles(rootDir: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(rootDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
}

test("production engine/ui/worker/ai-worker.ts and engine/ai/worker-entry.ts pass full transitive closure with 0 violations", () => {
  assert.ok(isWorkerRoot("engine/ui/worker/ai-worker.ts"));
  assert.ok(isWorkerRoot("engine/ai/worker-entry.ts"));
  assert.equal(stripImportQuery("../worker/ai-worker.ts?worker&inline"), "../worker/ai-worker.ts");

  const violations = checkBoundaries(process.cwd(), { requireWorkerRoots: true });
  assert.deepEqual(violations, []);
});

test("checkBoundaries with requireWorkerRoots fails if production worker root is missing", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-w6-missing-worker-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/ai/worker-entry.ts": "export const ok = true;\n",
  });

  const violations = checkBoundaries(tmpDir, { requireWorkerRoots: true });
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/worker/ai-worker.ts" &&
        v.reason.includes("Required worker closure root"),
    ),
    `Expected missing worker root violation, got: ${JSON.stringify(violations)}`,
  );
  assert.equal(REQUIRED_WORKER_ROOTS.includes("engine/ui/worker/ai-worker.ts"), true);
});

test("checkBoundaries rejects virtual:starcell-campaign-host from worker, AI, and non-main UI", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-w6-virtual-host-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/ai/worker-entry.ts": 'import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign-host";\nexport const p = BUNDLED_CAMPAIGN_PACK;\n',
    "engine/ai/planner.ts": 'import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign-host";\nexport const p = BUNDLED_CAMPAIGN_PACK;\n',
    "engine/ui/worker/ai-worker.ts": 'import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign-host";\nexport const p = BUNDLED_CAMPAIGN_PACK;\n',
    "engine/ui/app/panel.tsx": 'import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign-host";\nexport const p = BUNDLED_CAMPAIGN_PACK;\n',
    "engine/ui/app/main.tsx": [
      'import WorkerCtor from "../worker/ai-worker.ts?worker&inline";',
      'import { BUNDLED_CAMPAIGN_PACK } from "virtual:starcell-campaign-host";',
      "export const boot = { WorkerCtor, BUNDLED_CAMPAIGN_PACK };",
    ].join("\n"),
  });

  const violations = checkBoundaries(tmpDir, { requireWorkerRoots: true });
  assert.ok(
    violations.some((v) => v.file === "engine/ui/worker/ai-worker.ts" && v.specifier === "virtual:starcell-campaign-host"),
    `Expected worker virtual-host violation, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some((v) => v.file === "engine/ai/planner.ts" && v.specifier === "virtual:starcell-campaign-host"),
    `Expected AI virtual-host violation, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some((v) => v.file === "engine/ui/app/panel.tsx" && v.specifier === "virtual:starcell-campaign-host"),
    `Expected non-main UI virtual-host violation, got: ${JSON.stringify(violations)}`,
  );
  assert.equal(
    violations.some((v) => v.file === "engine/ui/app/main.tsx"),
    false,
    `main.tsx should be allowed to import virtual:starcell-campaign-host and ?worker&inline, got: ${JSON.stringify(violations)}`,
  );
});

test("checkBoundaries rejects ?worker&inline import outside main.tsx and Node/host imports from worker", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-w6-worker-neg-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/core/host.ts": "export const host = 1;\n",
    "engine/ai/helper.ts": 'import { readFileSync } from "node:fs";\nimport { host } from "../core/host.js";\nexport const h = [readFileSync, host];\n',
    "engine/ai/worker-entry.ts": 'import { h } from "./helper.js";\nexport const run = () => h;\n',
    "engine/ui/worker/ai-worker.ts": 'import { run } from "../../ai/worker-entry.js";\nexport const go = () => run();\n',
    "engine/ui/app/solo-controller.ts": 'import WorkerCtor from "../worker/ai-worker.ts?worker&inline";\nexport const ctor = WorkerCtor;\n',
  });

  const violations = checkBoundaries(tmpDir, { requireWorkerRoots: true });
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/app/solo-controller.ts" &&
        v.specifier === "../worker/ai-worker.ts?worker&inline" &&
        v.target === "engine/ui/worker/ai-worker.ts",
    ),
    `Expected ?worker&inline UI-outside-main violation, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some(
      (v) => v.file === "engine/ui/worker/ai-worker.ts" && v.target === "engine/core/host.ts",
    ),
    `Expected transitive host violation from worker, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/worker/ai-worker.ts" &&
        v.target.includes("node:fs") &&
        v.reason.includes("Node built-ins"),
    ),
    `Expected transitive node:fs violation from worker, got: ${JSON.stringify(violations)}`,
  );
});

test("virtual:starcell-campaign-public strips private scenario startingForces and hidden placement fields", () => {
  const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
  const loaded = loadCampaignPackFromDir(campaignDir);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const publicPack = buildPublicCampaignPack(loaded.value);
  assert.equal(publicPack.manifest.id, loaded.value.manifest.id);
  assert.equal(publicPack.factions.factions.length, loaded.value.factions.factions.length);
  assert.equal(publicPack.scenarios.length, loaded.value.scenarios.length);

  const serializedPublic = JSON.stringify(publicPack);
  assert.equal(serializedPublic.includes("startingForces"), false);
  assert.equal(serializedPublic.includes("reinforcements"), false);
  assert.equal(serializedPublic.includes("reserveOperativeIds"), false);
  assert.equal(serializedPublic.includes("startingInsurgentDeploymentPlanetIds"), false);
  assert.equal(serializedPublic.includes("secretBase"), false);

  // Verify plugin resolveId & load hooks serve distinct public vs host virtual modules
  const plugin = starcellCampaignPlugin({ defaultCampaignDir: campaignDir });
  const resolveId = plugin.resolveId as (id: string) => string | null;
  const load = plugin.load as (id: string) => string | null;

  const resolvedPublic = resolveId(VIRTUAL_CAMPAIGN_PUBLIC_ID);
  const resolvedHost = resolveId(VIRTUAL_CAMPAIGN_HOST_ID);
  const resolvedLegacy = resolveId(VIRTUAL_CAMPAIGN_ID);
  assert.ok(resolvedPublic !== null);
  assert.ok(resolvedHost !== null);
  assert.ok(resolvedLegacy !== null);

  const publicCode = load(resolvedPublic);
  const hostCode = load(resolvedHost);
  const legacyCode = load(resolvedLegacy);
  assert.ok(publicCode !== null && publicCode.includes("export const BUNDLED_PUBLIC_CAMPAIGN_PACK ="));
  assert.equal(publicCode.includes("startingForces"), false);
  assert.equal(publicCode.includes("reinforcements"), false);
  assert.ok(hostCode !== null && hostCode.includes("export const BUNDLED_CAMPAIGN_PACK ="));
  assert.ok(hostCode.includes("startingForces"));
  assert.ok(legacyCode !== null && legacyCode.includes("export const BUNDLED_CAMPAIGN_PACK ="));
});

test("production engine/rules and engine/ui pass checkRawCatalogCharacterLookups with 0 violations", () => {
  const violations = checkRawCatalogCharacterLookups(process.cwd());
  assert.deepEqual(violations, []);
});

test("checkRawCatalogCharacterLookups flags raw runtime-ID lookups while allowing substitute-aware resolution", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-w6-raw-chars-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/rules/legal/bad.ts": [
      "export function bad(catalog: any, id: string) {",
      "  const a = catalog.characters.find((c: any) => c.id === id);",
      "  const b = catalog.characters.some((c: any) => c.id === id);",
      "  return [a, b];",
      "}",
    ].join("\n"),
    "engine/ui/view-model/bad-map.ts": [
      "export function badMap(catalog: any) {",
      "  const m = new Map(catalog.characters.map((c: any) => [c.id, c]));",
      "  const o = Object.fromEntries(catalog.characters.map((c: any) => [c.id, c.navigation]));",
      "  return { m, o };",
      "}",
    ].join("\n"),
    "engine/ui/view-model/good.ts": [
      "export function good(catalog: any, id: string) {",
      "  return [...catalog.characters, ...(catalog.substituteTemplates ?? [])].find((c: any) => c.id === id);",
      "}",
    ].join("\n"),
  });

  const violations = checkRawCatalogCharacterLookups(tmpDir);
  assert.equal(violations.length, 4, `Expected 4 violations, got: ${JSON.stringify(violations)}`);
  assert.equal(
    violations.some((v) => v.file === "engine/ui/view-model/good.ts"),
    false,
  );
});

test("checkCssFocusShadows rejects bare box-shadow on interactive/focusable selectors and allows tokens, forced-colors, and ::after overlays", () => {
  const violations = checkCssFocusShadows({
    "bad.css": [
      "button { box-shadow: 0 2px 6px #0006; }",
      ".sp-drawer { box-shadow: -8px 0 24px rgba(0, 0, 0, 0.65); }",
      ".sp-orders-review { box-shadow: -18px 0 60px #0007; }",
      "a:focus-visible { box-shadow: 0 0 0 2px #fff; }",
      "[role=\"button\"]:focus { box-shadow: inset 3px 0 #f00; }",
      "[tabindex=\"-1\"] { box-shadow: 0 0 4px #000; }",
      "input, select, textarea { box-shadow: 0 1px 2px #000; }",
    ].join("\n"),
    "good.css": [
      "/* Decorative non-interactive element is allowed */",
      ".sp-planet-glow { box-shadow: 0 0 12px #81ead855; }",
      "button { box-shadow: var(--sp-shadow-focus), var(--sp-shadow-state); }",
      "a:focus-visible { box-shadow: var(--sp-shadow-focus); }",
      ".sp-drawer { box-shadow: var(--sp-shadow-state); }",
      "input { box-shadow: none; }",
      ".sp-card:focus-visible::after { box-shadow: 0 0 0 2px var(--sp-gold); }",
      ".sp-row:has(> .sp-btn:focus-visible)::after { box-shadow: inset 0 0 0 2px #fff; }",
      "@media (forced-colors: active) {",
      "  button:focus-visible { box-shadow: 0 0 0 2px Highlight; }",
      "  .sp-drawer { box-shadow: 0 0 0 1px CanvasText; }",
      "}",
    ].join("\n"),
  });

  assert.equal(violations.length, 7, `Expected 7 violations in bad.css, got: ${JSON.stringify(violations)}`);
  assert.ok(violations.every((v) => v.file === "bad.css"));
  assert.equal(
    violations.some((v) => v.file === "good.css"),
    false,
    `good.css should have 0 violations, got: ${JSON.stringify(violations)}`,
  );
});
