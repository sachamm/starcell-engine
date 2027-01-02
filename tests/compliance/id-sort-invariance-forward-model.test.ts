import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkIdSortInvariance,
  GENERATED_ID_PREFIXES,
  isAlwaysProvinceScopedFile,
  isTargetFile,
} from "../../scripts/check-id-sort-invariance.js";

function withTempWorkspace(
  prefix: string,
  files: Readonly<Record<string, string>>,
  fn: (rootDir: string) => void,
): void {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = path.join(tmpDir, relPath);
      mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileSync(absPath, content, "utf8");
    }
    fn(tmpDir);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("check-id-sort-invariance derives GENERATED_ID_PREFIXES cleanly from GENERATED_ENTITY_ID_RE", () => {
  const expectedPrefixes = [
    "unit",
    "u_subvert",
    "grp",
    "mg",
    "sub",
    "drift",
    "batch",
    "domino",
    "reinf",
    "mod",
    "reveal",
  ];
  for (const prefix of expectedPrefixes) {
    assert.ok(
      GENERATED_ID_PREFIXES.includes(prefix),
      `Expected GENERATED_ID_PREFIXES to include "${prefix}", got ${JSON.stringify(GENERATED_ID_PREFIXES)}`,
    );
  }
  for (const prefix of GENERATED_ID_PREFIXES) {
    assert.match(prefix, /^[a-z][a-z0-9_]*[a-z0-9]$/, `Unexpected malformed prefix token "${prefix}"`);
    assert.notEqual(prefix, "z0", "Regex character-class fragment must not leak into GENERATED_ID_PREFIXES");
  }
});

test("isTargetFile and isAlwaysProvinceScopedFile cover forward-model Province paths", () => {
  assert.equal(isTargetFile("engine/rules/forward-model/determinize.ts"), true);
  assert.equal(isTargetFile("engine/rules/forward-model/province-determinize.ts"), true);
  assert.equal(isTargetFile("engine/rules/forward-model/province-step.ts"), true);
  assert.equal(isTargetFile("engine/rules/forward-model/province/solver.ts"), true);

  assert.equal(isAlwaysProvinceScopedFile("engine/rules/forward-model/province-determinize.ts"), true);
  assert.equal(isAlwaysProvinceScopedFile("engine/rules/forward-model/province-step.ts"), true);
  assert.equal(isAlwaysProvinceScopedFile("engine/rules/forward-model/province/solver.ts"), true);
  assert.equal(isAlwaysProvinceScopedFile("engine/rules/forward-model/province/nested/helper.ts"), true);
  assert.equal(isAlwaysProvinceScopedFile("engine/rules/forward-model/determinize.ts"), false);
  assert.equal(isAlwaysProvinceScopedFile("engine/rules/forward-model/step.ts"), false);
});

test("flags lexical .sort(), compareOrdinal, and unguarded [0]/.find()/.slice(0, ...) in forward-model Province paths", () => {
  withTempWorkspace(
    "starcell-id-sort-fm-bad-",
    {
      "engine/rules/forward-model/province-determinize.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "interface UnitRec { id: string; unitId: string; role: string; environId: string; }",
        "export function badDeterminize(units: UnitRec[], unitIds: string[], state: { units: Record<string, UnitRec> }) {",
        '  const a = ["unit_10", "unit_2"].sort();',
        '  const b = ["u_subvert_10", "u_subvert_2"].sort(compareOrdinal);',
        "  const c = [...units].sort((x, y) => compareOrdinal(x.id, y.id));",
        "  const d = [...units].sort((x, y) => compareOrdinal(x.unitId, y.unitId));",
        "  const e = [...unitIds].sort((x, y) => x.localeCompare(y));",
        "  const f = units[0];",
        "  const g = unitIds[0];",
        "  const h = Object.keys(state.units)[0];",
        '  const i = ["u_subvert_10", "u_subvert_2"][0];',
        '  const j = units.find((u) => u.role === "insurgent");',
        '  const k = ["u_subvert_10", "u_subvert_2"].find((id) => id.startsWith("u_subvert_"));',
        "  const l = units.slice(0, 2);",
        "  const m = Object.keys(state.units).slice(0, 1);",
        "  return { a, b, c, d, e, f, g, h, i, j, k, l, m };",
        "}",
      ].join("\n"),
      "engine/rules/forward-model/province-step.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "export function badProvinceStep(withheldUnits: { id: string; environId: string }[]) {",
        "  const a = [...withheldUnits].sort((x, y) => compareOrdinal(x.id, y.id));",
        "  const b = withheldUnits[0];",
        '  const c = withheldUnits.find((u) => u.environId === "env_1");',
        "  const d = withheldUnits.slice(0, 1);",
        "  return { a, b, c, d };",
        "}",
      ].join("\n"),
      "engine/rules/forward-model/province/solver.ts": [
        "export function badNestedSolver(missionGroups: { id: string; aborted: boolean }[], driftIds: string[]) {",
        "  const a = [...driftIds].sort();",
        "  const b = missionGroups[0];",
        "  const c = missionGroups.find((g) => !g.aborted);",
        "  const d = driftIds.slice(0, 2);",
        "  return { a, b, c, d };",
        "}",
      ].join("\n"),
      "engine/rules/forward-model/determinize.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "export function determinizeStep(board: { province?: { withheldUnits: { id: string; role: string }[] } }) {",
        "  if (board.province) {",
        "    const a = [...board.province.withheldUnits].sort((x, y) => compareOrdinal(x.id, y.id));",
        "    const b = board.province.withheldUnits[0];",
        '    const c = board.province.withheldUnits.find((u) => u.role === "hegemony");',
        "    const d = board.province.withheldUnits.slice(0, 2);",
        "    return { a, b, c, d };",
        "  }",
        "  return null;",
        "}",
      ].join("\n"),
    },
    (tmpDir) => {
      const violations = checkIdSortInvariance(tmpDir);

      const expected: readonly { readonly file: string; readonly line: number; readonly reasonPart: string }[] = [
        { file: "engine/rules/forward-model/province-determinize.ts", line: 4, reasonPart: "bare .sort()" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 5, reasonPart: "compareOrdinal" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 6, reasonPart: "compareOrdinal" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 7, reasonPart: "unitId" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 8, reasonPart: "localeCompare" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 9, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 10, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 11, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 12, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 13, reasonPart: "Unguarded .find(...)" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 14, reasonPart: "Unguarded .find(...)" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 15, reasonPart: "Unguarded .slice(0, ...)" },
        { file: "engine/rules/forward-model/province-determinize.ts", line: 16, reasonPart: "Unguarded .slice(0, ...)" },
        { file: "engine/rules/forward-model/province-step.ts", line: 3, reasonPart: "compareOrdinal" },
        { file: "engine/rules/forward-model/province-step.ts", line: 4, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/province-step.ts", line: 5, reasonPart: "Unguarded .find(...)" },
        { file: "engine/rules/forward-model/province-step.ts", line: 6, reasonPart: "Unguarded .slice(0, ...)" },
        { file: "engine/rules/forward-model/province/solver.ts", line: 2, reasonPart: "bare .sort()" },
        { file: "engine/rules/forward-model/province/solver.ts", line: 3, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/province/solver.ts", line: 4, reasonPart: "Unguarded .find(...)" },
        { file: "engine/rules/forward-model/province/solver.ts", line: 5, reasonPart: "Unguarded .slice(0, ...)" },
        { file: "engine/rules/forward-model/determinize.ts", line: 4, reasonPart: "compareOrdinal" },
        { file: "engine/rules/forward-model/determinize.ts", line: 5, reasonPart: "Unguarded [0]" },
        { file: "engine/rules/forward-model/determinize.ts", line: 6, reasonPart: "Unguarded .find(...)" },
        { file: "engine/rules/forward-model/determinize.ts", line: 7, reasonPart: "Unguarded .slice(0, ...)" },
      ];

      assert.equal(
        violations.length,
        expected.length,
        `Expected ${expected.length} violations, got ${violations.length}: ${JSON.stringify(violations, null, 2)}`,
      );

      for (const exp of expected) {
        const match = violations.find((v) => v.file === exp.file && v.line === exp.line);
        assert.ok(
          match !== undefined,
          `Missing expected violation at ${exp.file}:${exp.line}. Actual: ${JSON.stringify(violations)}`,
        );
        assert.ok(
          match.reason.includes(exp.reasonPart),
          `Expected reason at ${exp.file}:${exp.line} to include "${exp.reasonPart}", got: "${match.reason}"`,
        );
      }
    },
  );
});

test("zero false positives on creationOrdinal, creationRank, manifest-order sorting, unique-ID find, and id-sort-ok pragma", () => {
  withTempWorkspace(
    "starcell-id-sort-fm-ok-",
    {
      "engine/rules/forward-model/province-determinize.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "interface UnitRec { id: string; role: string; templateId: string; creationOrdinal: number; creationRank: number; manifestIndex: number; }",
        "export function safeDeterminize(",
        "  units: UnitRec[],",
        "  withheldUnits: UnitRec[],",
        "  planetIds: string[],",
        "  manifestOrder: string[],",
        "  targetId: string,",
        "  campaign: { units: { id: string; role: string }[] },",
        ") {",
        "  const byOrdinal = [...units].sort((a, b) => a.creationOrdinal - b.creationOrdinal);",
        "  const firstByOrdinal = byOrdinal[0];",
        '  const foundByOrdinal = byOrdinal.find((u) => u.role === "insurgent");',
        "  const slicedByOrdinal = byOrdinal.slice(0, 2);",
        "  const byRank = [...withheldUnits].sort((a, b) => a.creationRank - b.creationRank);",
        "  const firstByRank = byRank[0];",
        "  const slicedByRank = byRank.slice(0, 1);",
        "  const byManifestIdx = [...units].sort((a, b) => a.manifestIndex - b.manifestIndex);",
        "  const firstByManifestIdx = byManifestIdx[0];",
        "  const byManifestOrder = [...units].sort((a, b) => manifestOrder.indexOf(a.templateId) - manifestOrder.indexOf(b.templateId));",
        "  const firstByManifestOrder = byManifestOrder[0];",
        "  const exactLookup = units.find((u) => u.id === targetId);",
        '  const catalogLookup = campaign.units.find((t) => t.role === "hegemony");',
        "  const sortedPlanets = [...planetIds].sort(compareOrdinal);",
        "  const copiedUnits = units.slice(0);",
        "  // id-sort-ok: explicitly justified tie-break",
        "  const pragmaAllowed = units[0];",
        "  return {",
        "    firstByOrdinal, foundByOrdinal, slicedByOrdinal, firstByRank, slicedByRank,",
        "    firstByManifestIdx, firstByManifestOrder, exactLookup, catalogLookup,",
        "    sortedPlanets, copiedUnits, pragmaAllowed,",
        "  };",
        "}",
      ].join("\n"),
      "engine/rules/forward-model/determinize.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "export function legacyStarSystemDeterminize(units: { id: string }[]) {",
        "  const sorted = [...units].sort((a, b) => compareOrdinal(a.id, b.id));",
        "  return sorted[0];",
        "}",
      ].join("\n"),
    },
    (tmpDir) => {
      const violations = checkIdSortInvariance(tmpDir);
      assert.deepEqual(violations, []);
    },
  );
});

test("check-id-sort-invariance reports zero violations across the real repository including forward-model", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const violations = checkIdSortInvariance(repoRoot);
  assert.deepEqual(violations, []);
});
