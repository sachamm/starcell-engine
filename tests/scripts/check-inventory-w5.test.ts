import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type RequirementsInventory,
  runInventoryCheck,
  validateRequirementsInventory,
} from "../../scripts/check-inventory.js";

const PROMOTED_RULE_IDS = [
  "REQ-CORE-02",
  "REQ-T2-01",
  "REQ-T2-02",
  "REQ-T2-03",
  "REQ-T2-04",
  "REQ-T2-05",
  "REQ-T2-06",
  "REQ-T2-07",
] as const;

const PROMOTED_QUERY_IDS = [
  "REQ-Q-T2-01",
  "REQ-Q-T2-02",
  "REQ-Q-T2-03",
  "REQ-Q-T2-04",
  "REQ-Q-T2-05",
  "REQ-Q-T2-06",
  "REQ-Q-T2-07",
  "REQ-Q-T2-08",
  "REQ-Q-T2-09",
  "REQ-Q-T2-10",
  "REQ-Q-T2-11",
] as const;

const PROMOTED_VARIANT_IDS = [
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
] as const;

const PROMOTED_ERRATA_IDS = [
  "REQ-ERR-04",
  "REQ-ERR-05",
  "REQ-ERR-08",
  "REQ-ERR-09",
  "REQ-ERR-16",
] as const;

function loadRepoInventory(): RequirementsInventory {
  const raw = readFileSync(path.resolve(process.cwd(), "docs", "REQUIREMENTS_INVENTORY.json"), "utf8");
  return JSON.parse(raw) as RequirementsInventory;
}

test("W5-5: runInventoryCheck with verifyTestPaths passes cleanly on repository inventory", () => {
  const result = runInventoryCheck(process.cwd(), { verifyTestPaths: true });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.deepEqual(result.summary.decisionKinds, { t1: 39, t2: 27, t3: 18, total: 84 });
  assert.deepEqual(result.summary.queries, { t1: 18, t2: 11, t3: 5, total: 34 });
  assert.equal(result.summary.variants, 19);
  assert.equal(result.summary.errata, 22);
});

test("W5-5: all 38 headless Province and core rows are promoted to verified with concrete testIds", () => {
  const inv = loadRepoInventory();

  assert.equal(
    PROMOTED_RULE_IDS.length +
      PROMOTED_QUERY_IDS.length +
      PROMOTED_VARIANT_IDS.length +
      PROMOTED_ERRATA_IDS.length,
    38,
  );

  for (const id of PROMOTED_RULE_IDS) {
    const entry = inv.rules.find((r) => r.requirementId === id);
    assert.ok(entry !== undefined, `Missing rule ${id}`);
    assert.equal(entry.verificationStatus, "verified", `Expected rule ${id} to be verified`);
    assert.ok(entry.testIds.length > 0, `Expected rule ${id} to have non-empty testIds`);
  }

  for (const id of PROMOTED_QUERY_IDS) {
    const entry = inv.queries.find((q) => q.requirementId === id);
    assert.ok(entry !== undefined, `Missing query ${id}`);
    assert.equal(entry.verificationStatus, "verified", `Expected query ${id} to be verified`);
    assert.ok(Array.isArray(entry.testIds) && entry.testIds.length > 0, `Expected query ${id} to have non-empty testIds`);
  }

  for (const id of PROMOTED_VARIANT_IDS) {
    const entry = inv.variants.find((v) => v.requirementId === id);
    assert.ok(entry !== undefined, `Missing variant ${id}`);
    assert.equal(entry.verificationStatus, "verified", `Expected variant ${id} to be verified`);
    assert.ok(Array.isArray(entry.testIds) && entry.testIds.length > 0, `Expected variant ${id} to have non-empty testIds`);
  }

  for (const id of PROMOTED_ERRATA_IDS) {
    const entry = inv.errata.find((e) => e.requirementId === id);
    assert.ok(entry !== undefined, `Missing errata ${id}`);
    assert.equal(entry.verificationStatus, "verified", `Expected errata ${id} to be verified`);
    assert.ok(Array.isArray(entry.testIds) && entry.testIds.length > 0, `Expected errata ${id} to have non-empty testIds`);
  }
});

test("W5-5: all 27 Tier 2 DecisionKinds remain in_progress with populated non-empty testIds", () => {
  const inv = loadRepoInventory();
  const t2Decisions = inv.decisionKinds.filter((d) => d.tier === "province");
  assert.equal(t2Decisions.length, 27);

  for (let i = 1; i <= 27; i += 1) {
    const reqId = `REQ-DK-T2-${String(i).padStart(2, "0")}`;
    const entry = t2Decisions.find((d) => d.requirementId === reqId);
    assert.ok(entry !== undefined, `Missing ${reqId}`);
    assert.equal(entry.verificationStatus, "in_progress", `Expected ${reqId} to remain in_progress until Wave 6 UI E2E`);
    assert.ok(
      Array.isArray(entry.testIds) && entry.testIds.length > 0,
      `Expected ${reqId} to have populated non-empty testIds`,
    );
  }
});

test("W5-5: runInventoryCheck with verifyTestPaths rejects nonexistent test file paths across sections", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-inv-w5-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const base = loadRepoInventory();
  const stripTestIds = <T extends { readonly testIds?: readonly string[] }>(entry: T): Omit<T, "testIds"> => {
    const { testIds: _ignored, ...rest } = entry;
    return rest;
  };

  const mutated: RequirementsInventory = {
    ...base,
    rules: base.rules.map((r) =>
      r.requirementId === "REQ-T2-01"
        ? { ...r, testIds: ["tests/does-not-exist.test.ts"] }
        : { ...r, testIds: ["legacy-short-id"] },
    ),
    decisionKinds: base.decisionKinds.map((d) =>
      d.requirementId === "REQ-DK-T2-01"
        ? { ...d, testIds: ["tests/missing-dk.test.ts"] }
        : stripTestIds(d),
    ),
    queries: base.queries.map((q) => stripTestIds(q)),
    variants: base.variants.map((v) => stripTestIds(v)),
    errata: base.errata.map((e) => stripTestIds(e)),
  };

  mkdirSync(path.join(tmpDir, "docs"), { recursive: true });
  writeFileSync(
    path.join(tmpDir, "docs", "REQUIREMENTS_INVENTORY.json"),
    JSON.stringify(mutated, null, 2),
    "utf8",
  );

  // Without verifyTestPaths, schema check passes
  const withoutFlag = runInventoryCheck(tmpDir);
  assert.equal(withoutFlag.ok, true, withoutFlag.errors.join("; "));

  // With verifyTestPaths, nonexistent tests/*.ts paths are rejected while legacy short IDs pass
  const withFlag = runInventoryCheck(tmpDir, { verifyTestPaths: true });
  assert.equal(withFlag.ok, false);
  assert.ok(
    withFlag.errors.some((e) => e.includes("REQ-T2-01") && e.includes("tests/does-not-exist.test.ts")),
    `Expected missing rule test path error, got: ${withFlag.errors.join("; ")}`,
  );
  assert.ok(
    withFlag.errors.some((e) => e.includes("REQ-DK-T2-01") && e.includes("tests/missing-dk.test.ts")),
    `Expected missing decisionKind test path error, got: ${withFlag.errors.join("; ")}`,
  );
  assert.equal(
    withFlag.errors.some((e) => e.includes("legacy-short-id")),
    false,
    "Legacy short-name testIds must not fail --verify-test-paths",
  );
});

test("W5-5: validateRequirementsInventory rejects verified entries with empty testIds", () => {
  const base = loadRepoInventory();
  const mutated: RequirementsInventory = {
    ...base,
    rules: base.rules.map((r) =>
      r.requirementId === "REQ-CORE-02" ? { ...r, verificationStatus: "verified", testIds: [] } : r,
    ),
    queries: base.queries.map((q) =>
      q.requirementId === "REQ-Q-T2-01" ? { ...q, verificationStatus: "verified", testIds: [] } : q,
    ),
    variants: base.variants.map((v) =>
      v.requirementId === "REQ-VAR-01" ? { ...v, verificationStatus: "verified", testIds: [] } : v,
    ),
    errata: base.errata.map((e) =>
      e.requirementId === "REQ-ERR-04" ? { ...e, verificationStatus: "verified", testIds: [] } : e,
    ),
  };

  const result = validateRequirementsInventory(mutated);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("verified rule must list at least one testId")));
  assert.ok(result.errors.some((e) => e.includes("verified query must list at least one testId")));
  assert.ok(result.errors.some((e) => e.includes("verified variant must list at least one testId")));
  assert.ok(result.errors.some((e) => e.includes("verified errata must list at least one testId")));
});

test("W5-5: CLI --verify-test-paths passes on repo and rejects unknown flags", () => {
  const scriptPath = path.resolve("dist/scripts/check-inventory.js");
  const out = execFileSync(process.execPath, [scriptPath, "--verify-test-paths"], {
    encoding: "utf8",
  });
  assert.ok(out.includes("Requirements inventory OK"));
  assert.ok(out.includes("test paths verified"));

  assert.throws(() => {
    execFileSync(process.execPath, [scriptPath, "--unknown-flag"], { stdio: "pipe" });
  });
});
