import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkBoundaries } from "../../scripts/check-boundaries.js";
import {
  type RequirementsInventory,
  runInventoryCheck,
  validateRequirementsInventory,
} from "../../scripts/check-inventory.js";

function writeFiles(rootDir: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(rootDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
}

test("check-boundaries preserves isSimIsolatedFile view-model -> ui/app guard", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-b-vm-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/ui/app/widget.ts": "export const widget = 1;\n",
    "engine/ui/view-model/leak.ts": 'import { widget } from "../app/widget.js";\nexport const x = widget;\n',
  });

  const violations = checkBoundaries(tmpDir);
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/view-model/leak.ts" &&
        v.target === "engine/ui/app/widget.ts" &&
        v.reason.includes("engine/ui/app/**"),
    ),
    `Expected view-model -> ui/app violation, got: ${JSON.stringify(violations)}`,
  );
});

test("check-boundaries allows production worker roots to import AI and approved pure rules modules", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-b-worker-ok-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/rules/queries/preview.ts": "export const preview = 1;\n",
    "engine/rules/forward-model/step.ts": "export const step = 1;\n",
    "engine/rules/legal/reorganize.ts": "export const reorg = 1;\n",
    "engine/rules/tables/squad.ts": "export const squad = 1;\n",
    "engine/rules/policies/index.ts": "export const policy = 1;\n",
    "engine/ai/planner.ts": [
      'import { preview } from "../rules/queries/preview.js";',
      'import { step } from "../rules/forward-model/step.js";',
      'import { reorg } from "../rules/legal/reorganize.js";',
      'import { squad } from "../rules/tables/squad.js";',
      'import { policy } from "../rules/policies/index.js";',
      "export const plan = preview + step + reorg + squad + policy;",
    ].join("\n"),
    "engine/ai/worker-entry.ts": [
      'import { plan } from "./planner.js";',
      'import { squad } from "../rules/tables/squad.js";',
      'import { reorg } from "../rules/legal/reorganize.js";',
      "export const runWorker = () => plan + squad + reorg;",
    ].join("\n"),
    "engine/ui/worker/protocol.ts": "export type Msg = { readonly kind: 'ping' };\n",
    "engine/ui/worker/ai-worker.ts": [
      'import { runWorker } from "../../ai/worker-entry.js";',
      'import { preview } from "../../rules/queries/preview.js";',
      'import { step } from "../../rules/forward-model/step.js";',
      'import { reorg } from "../../rules/legal/reorganize.js";',
      'import { squad } from "../../rules/tables/squad.js";',
      'import { policy } from "../../rules/policies/index.js";',
      'import type { Msg } from "./protocol.js";',
      "export const handle = (_m: Msg) => runWorker() + preview + step + reorg + squad + policy;",
    ].join("\n"),
    "engine/ui/app/main.tsx": [
      'import WorkerCtor from "../worker/ai-worker.ts?worker&inline";',
      'import { BUNDLED_HOST } from "virtual:starcell-campaign-host";',
      "export const boot = () => ({ WorkerCtor, BUNDLED_HOST });",
    ].join("\n"),
  });

  const violations = checkBoundaries(tmpDir);
  assert.deepEqual(violations, []);
});

test("check-boundaries rejects forbidden worker imports (UI packages, ui/app, ?query, virtual:*, host/scheduler)", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-b-worker-bad-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/core/rng-adapter.ts": "export const rngAdapter = 1;\n",
    "engine/core/scheduler/loop.ts": "export const loop = 1;\n",
    "engine/ui/app/widget.ts": "export const widget = 1;\n",
    "engine/ui/worker/transitive-ui-pkg.ts": 'import { h } from "preact?raw";\nexport const fn = h;\n',
    "engine/ui/worker/transitive-virtual.ts": 'import { x } from "virtual:starcell-campaign-host";\nexport const v = x;\n',
    "engine/ui/worker/bad-worker.ts": [
      'import { h } from "preact";',
      'import { fn } from "./transitive-ui-pkg.js";',
      'import { v } from "./transitive-virtual.js";',
      'import { widget } from "../app/widget.ts?raw";',
      'import { rngAdapter } from "../../core/rng-adapter.js";',
      'import { loop } from "../../core/scheduler/loop.js";',
      'import { hostPack } from "virtual:starcell-campaign-host";',
      "export const bad = [h, fn, v, widget, rngAdapter, loop, hostPack];",
    ].join("\n"),
    "engine/ai/worker-entry.ts": [
      'import { widget } from "../ui/app/widget.ts?url";',
      'import { hostPack } from "virtual:starcell-campaign-host";',
      "export const badEntry = [widget, hostPack];",
    ].join("\n"),
  });

  const violations = checkBoundaries(tmpDir);
  const badWorkerViolations = violations.filter((v) => v.file === "engine/ui/worker/bad-worker.ts");
  assert.ok(
    badWorkerViolations.some((v) => v.specifier === "preact" && v.reason.includes("UI/DOM")),
    `Expected direct preact violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );
  assert.ok(
    badWorkerViolations.some((v) => v.target.includes("preact?raw") && v.reason.includes("transitively")),
    `Expected transitive preact violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );
  assert.ok(
    badWorkerViolations.some((v) => v.target === "engine/ui/app/widget.ts" && v.specifier === "../app/widget.ts?raw"),
    `Expected query-qualified ui/app violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );
  assert.ok(
    badWorkerViolations.some((v) => v.target === "engine/core/rng-adapter.ts"),
    `Expected rng-adapter violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );
  assert.ok(
    badWorkerViolations.some((v) => v.target === "engine/core/scheduler/loop.ts"),
    `Expected scheduler violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );
  assert.ok(
    badWorkerViolations.some((v) => v.specifier === "virtual:starcell-campaign-host"),
    `Expected direct virtual:starcell-campaign-host violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );
  assert.ok(
    badWorkerViolations.some((v) => v.target.includes("virtual:starcell-campaign-host") && v.reason.includes("transitively")),
    `Expected transitive virtual:starcell-campaign-host violation, got: ${JSON.stringify(badWorkerViolations)}`,
  );

  const workerEntryViolations = violations.filter((v) => v.file === "engine/ai/worker-entry.ts");
  assert.ok(
    workerEntryViolations.some((v) => v.target === "engine/ui/app/widget.ts"),
    `Expected worker-entry ui/app violation, got: ${JSON.stringify(workerEntryViolations)}`,
  );
  assert.ok(
    workerEntryViolations.some((v) => v.specifier === "virtual:starcell-campaign-host"),
    `Expected worker-entry virtual specifier violation, got: ${JSON.stringify(workerEntryViolations)}`,
  );
});

test("check-boundaries rejects UI importing engine/ui/worker/**, rules/tables/**, or host virtual outside main.tsx", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-b-ui-bad-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/rules/tables/squad.ts": "export const squad = 1;\n",
    "engine/ui/worker/ai-worker.ts": "export const w = 1;\n",
    "engine/ui/app/solo-controller.ts": [
      'import WorkerCtor from "../worker/ai-worker.ts?worker&inline";',
      'import { squad } from "../../rules/tables/squad.js";',
      'import { hostPack } from "virtual:starcell-campaign-host";',
      "export const bad = [WorkerCtor, squad, hostPack];",
    ].join("\n"),
  });

  const violations = checkBoundaries(tmpDir);
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/app/solo-controller.ts" &&
        v.target === "engine/ui/worker/ai-worker.ts" &&
        v.reason.includes("worker module"),
    ),
    `Expected UI->worker violation outside main.tsx, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/app/solo-controller.ts" &&
        v.target === "engine/rules/tables/squad.ts",
    ),
    `Expected UI->rules/tables violation, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some(
      (v) =>
        v.file === "engine/ui/app/solo-controller.ts" &&
        v.specifier === "virtual:starcell-campaign-host",
    ),
    `Expected UI->virtual:starcell-campaign-host violation, got: ${JSON.stringify(violations)}`,
  );
});

test("check-boundaries permits engine/ai/** importing engine/rules/tables/** and engine/rules/legal/**", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-b-ai-ok-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFiles(tmpDir, {
    "engine/rules/tables/hyperjump.ts": "export const hj = 1;\n",
    "engine/rules/legal/reorganize.ts": "export const classify = 1;\n",
    "engine/ai/planner.ts": [
      'import { hj } from "../rules/tables/hyperjump.js";',
      'import { classify } from "../rules/legal/reorganize.js";',
      "export const score = hj + classify;",
    ].join("\n"),
  });

  const violations = checkBoundaries(tmpDir);
  assert.deepEqual(violations, []);
});

test("check-inventory validates testIds across decisions, queries, variants, and errata", () => {
  const raw = readFileSync(path.resolve(process.cwd(), "docs", "REQUIREMENTS_INVENTORY.json"), "utf8");
  const base = JSON.parse(raw) as RequirementsInventory;

  // Baseline repo inventory passes cleanly
  const repoResult = runInventoryCheck(process.cwd());
  assert.equal(repoResult.ok, true, repoResult.errors.join("; "));

  // Verify W5 promoted headless status, REQ-T2-04 exception fix, and UI-gated Tier 2 DecisionKinds
  const t2Rules = base.rules.filter((r) => r.tier === "province");
  const t2Decisions = base.decisionKinds.filter((d) => d.tier === "province");
  const t2Queries = base.queries.filter((q) => q.tier === "province");
  assert.equal(t2Rules.length, 7);
  assert.equal(t2Decisions.length, 27);
  assert.equal(t2Queries.length, 11);
  assert.ok(t2Rules.every((r) => r.verificationStatus === "verified" && (r.testIds?.length ?? 0) > 0));
  assert.ok(t2Decisions.every((d) => d.verificationStatus === "in_progress" && (d.testIds?.length ?? 0) > 0));
  assert.ok(t2Queries.every((q) => q.verificationStatus === "verified" && (q.testIds?.length ?? 0) > 0));

  const reqT204 = base.rules.find((r) => r.requirementId === "REQ-T2-04");
  assert.ok(reqT204 !== undefined);
  assert.ok(reqT204.exceptions.includes("-2 columns defender's favor + 2× losses both sides"));
  assert.equal(reqT204.exceptions.includes("+2 column shift"), false);

  const reqVar18 = base.variants.find((v) => v.requirementId === "REQ-VAR-18");
  assert.equal(reqVar18?.verificationStatus, "verified");

  const promotedVarIds = new Set([
    "REQ-VAR-01",
    "REQ-VAR-02",
    "REQ-VAR-03",
    "REQ-VAR-06",
    "REQ-VAR-07",
    "REQ-VAR-08",
    "REQ-VAR-09",
    "REQ-VAR-10",
    "REQ-VAR-11",
    "REQ-VAR-12",
    "REQ-VAR-13",
    "REQ-VAR-14",
    "REQ-VAR-15",
    "REQ-VAR-17",
  ]);
  for (const id of promotedVarIds) {
    const entry = base.variants.find((v) => v.requirementId === id);
    assert.equal(entry?.verificationStatus, "verified", `Expected ${id} to be verified`);
    assert.ok((entry?.testIds?.length ?? 0) > 0, `Expected ${id} to list testIds`);
  }

  for (const id of ["REQ-ERR-04", "REQ-ERR-05", "REQ-ERR-08", "REQ-ERR-09", "REQ-ERR-16"]) {
    const entry = base.errata.find((e) => e.requirementId === id);
    assert.equal(entry?.verificationStatus, "verified", `Expected ${id} to be verified`);
    assert.ok((entry?.testIds?.length ?? 0) > 0, `Expected ${id} to list testIds`);
  }

  // Bad testIds rejected on all 4 entry types (invalid elements + empty array on verified)
  const mutatedBadTypes = {
    ...base,
    decisionKinds: base.decisionKinds.map((d, idx) =>
      idx === 0 ? { ...d, testIds: [""] } : idx === 1 ? { ...d, verificationStatus: "verified" as const, testIds: [] } : d,
    ),
    queries: base.queries.map((q, idx) =>
      idx === 0 ? { ...q, testIds: "not-an-array" } : idx === 1 ? { ...q, verificationStatus: "verified" as const, testIds: [] } : q,
    ),
    variants: base.variants.map((v, idx) =>
      idx === 0 ? { ...v, testIds: ["  "] } : idx === 3 ? { ...v, verificationStatus: "verified" as const, testIds: [] } : v,
    ),
    errata: base.errata.map((e, idx) =>
      idx === 0 ? { ...e, testIds: [42] } : idx === 1 ? { ...e, verificationStatus: "verified" as const, testIds: [] } : e,
    ),
  };

  const badResult = validateRequirementsInventory(mutatedBadTypes);
  assert.equal(badResult.ok, false);
  assert.ok(badResult.errors.some((e) => e.includes("decisionKinds[0]: testIds must be an array of non-empty strings.")));
  assert.ok(badResult.errors.some((e) => e.includes("decisionKinds[1]: verified decisionKind must list at least one testId.")));
  assert.ok(badResult.errors.some((e) => e.includes("queries[0]: testIds must be an array of non-empty strings.")));
  assert.ok(badResult.errors.some((e) => e.includes("queries[1]: verified query must list at least one testId.")));
  assert.ok(badResult.errors.some((e) => e.includes("variants[0]: testIds must be an array of non-empty strings.")));
  assert.ok(badResult.errors.some((e) => e.includes("variants[3]: verified variant must list at least one testId.")));
  assert.ok(badResult.errors.some((e) => e.includes("errata[0]: testIds must be an array of non-empty strings.")));
  assert.ok(badResult.errors.some((e) => e.includes("errata[1]: verified errata must list at least one testId.")));

  // Valid non-empty testIds on verified entries across all 4 entry types pass
  const mutatedValid = {
    ...base,
    decisionKinds: base.decisionKinds.map((d, idx) =>
      idx === 0 ? { ...d, verificationStatus: "verified" as const, testIds: ["tests/dk.test.ts"] } : d,
    ),
    queries: base.queries.map((q, idx) =>
      idx === 0 ? { ...q, verificationStatus: "verified" as const, testIds: ["tests/q.test.ts"] } : q,
    ),
    variants: base.variants.map((v, idx) =>
      idx === 3 ? { ...v, verificationStatus: "verified" as const, testIds: ["tests/var.test.ts"] } : v,
    ),
    errata: base.errata.map((e, idx) =>
      idx === 0 ? { ...e, verificationStatus: "verified" as const, testIds: ["tests/err.test.ts"] } : e,
    ),
  };
  const validResult = validateRequirementsInventory(mutatedValid);
  assert.equal(validResult.ok, true, validResult.errors.join("; "));
});
