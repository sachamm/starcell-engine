import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkIdSortInvariance } from "../../scripts/check-id-sort-invariance.js";

function writeFixtureFiles(rootDir: string, files: Readonly<Record<string, string>>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(rootDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
}

function withTempWorkspace(
  prefix: string,
  files: Readonly<Record<string, string>>,
  fn: (rootDir: string) => void,
): void {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    writeFixtureFiles(tmpDir, files);
    fn(tmpDir);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("check-id-sort-invariance allows creationOrdinal, creationRank, manifestIndex, authored catalog IDs, and id-sort-ok pragma", () => {
  withTempWorkspace(
    "starcell-id-sort-ok-",
    {
      "engine/rules/province/safe.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "interface Item { id: string; creationOrdinal: number; creationRank: number; manifestIndex: number; planetId: string; environId: string; }",
        "export function sortSafe(withheldUnits: Item[], planetIds: string[], environIds: string[]) {",
        "  const byOrdinal = [...withheldUnits].sort((a, b) => a.creationOrdinal - b.creationOrdinal);",
        "  const byRank = [...withheldUnits].sort((a, b) => a.creationRank - b.creationRank);",
        "  const byManifest = [...withheldUnits].sort((a, b) => a.manifestIndex - b.manifestIndex);",
        "  const byPlanet = [...withheldUnits].sort((a, b) => compareOrdinal(a.planetId, b.planetId));",
        "  const byEnviron = [...withheldUnits].sort((a, b) => compareOrdinal(a.environId, b.environId));",
        "  const sortedPlanetIds = [...planetIds].sort(compareOrdinal);",
        "  const sortedEnvironIds = [...environIds].sort();",
        "  // id-sort-ok: deterministic catalog tie-break",
        "  const allowedPragma = [...withheldUnits].sort((a, b) => compareOrdinal(a.id, b.id));",
        "  return { byOrdinal, byRank, byManifest, byPlanet, byEnviron, sortedPlanetIds, sortedEnvironIds, allowedPragma };",
        "}",
      ].join("\n"),
      "engine/core/projection/military.ts": [
        'import { compareOrdinal } from "../canonical.js";',
        "export function legacyTier1Sort(units: { id: string }[]) {",
        "  return [...units].sort((a, b) => compareOrdinal(a.id, b.id));",
        "}",
      ].join("\n"),
    },
    (tmpDir) => {
      const violations = checkIdSortInvariance(tmpDir);
      assert.deepEqual(violations, []);
    },
  );
});

test("check-id-sort-invariance flags bare .sort() and compareOrdinal on generated IDs in province, hq, and projection/province", () => {
  withTempWorkspace(
    "starcell-id-sort-bad-",
    {
      "engine/rules/province/bad-province.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "export function badProvinceSorts(withheldUnits: { id: string }[], missionGroups: { id: string }[]) {",
        '  const a = ["unit_10", "unit_2"].sort();',
        '  const b = ["u_subvert_10", "u_subvert_2"].sort(compareOrdinal);',
        '  const c = ["sub_10", "sub_2"].sort();',
        "  const d = [...withheldUnits].sort((x, y) => compareOrdinal(x.id, y.id));",
        "  const e = [...missionGroups].sort((x, y) => x.id.localeCompare(y.id));",
        "  // id-sort-ok:",
        '  const f = ["unit_1", "unit_2"].sort();',
        "  return { a, b, c, d, e, f };",
        "}",
      ].join("\n"),
      "engine/rules/hq/bad-hq.ts": [
        'import { compareOrdinal } from "../../core/canonical.js";',
        "export function badHqSorts(items: { reinfId: string; dominoId: string }[]) {",
        "  const a = [...items].sort((x, y) => compareOrdinal(x.reinfId, y.reinfId));",
        "  const b = [...items].sort((x, y) => compareOrdinal(x.dominoId, y.dominoId));",
        "  return { a, b };",
        "}",
      ].join("\n"),
      "engine/core/projection/province.ts": [
        'import { compareOrdinal } from "../canonical.js";',
        "export function badProjectionSorts(driftStacks: { id: string; driftId: string }[]) {",
        '  const a = ["drift_10", "drift_2"].sort();',
        "  const b = [...driftStacks].sort((x, y) => compareOrdinal(x.id, y.id));",
        "  const c = [...driftStacks].sort((x, y) => compareOrdinal(x.driftId, y.driftId));",
        "  return { a, b, c };",
        "}",
      ].join("\n"),
      "engine/core/host.ts": [
        'import { compareOrdinal } from "./canonical.js";',
        "export function hostDispatch(board: { province?: { withheldUnits: { id: string }[] } }) {",
        "  if (board.province) {",
        "    return [...board.province.withheldUnits].sort((a, b) => compareOrdinal(a.id, b.id));",
        "  }",
        "  return [];",
        "}",
      ].join("\n"),
    },
    (tmpDir) => {
      const violations = checkIdSortInvariance(tmpDir);

      const expected: readonly { readonly file: string; readonly line: number; readonly reasonPart: string }[] = [
        { file: "engine/rules/province/bad-province.ts", line: 3, reasonPart: "unit_10" },
        { file: "engine/rules/province/bad-province.ts", line: 4, reasonPart: "u_subvert_10" },
        { file: "engine/rules/province/bad-province.ts", line: 5, reasonPart: "sub_10" },
        { file: "engine/rules/province/bad-province.ts", line: 6, reasonPart: "withheldUnits" },
        { file: "engine/rules/province/bad-province.ts", line: 7, reasonPart: "missionGroups" },
        { file: "engine/rules/province/bad-province.ts", line: 9, reasonPart: "unit_1" },
        { file: "engine/rules/hq/bad-hq.ts", line: 3, reasonPart: "reinfId" },
        { file: "engine/rules/hq/bad-hq.ts", line: 4, reasonPart: "dominoId" },
        { file: "engine/core/projection/province.ts", line: 3, reasonPart: "drift_10" },
        { file: "engine/core/projection/province.ts", line: 4, reasonPart: "driftStacks" },
        { file: "engine/core/projection/province.ts", line: 5, reasonPart: "driftId" },
        { file: "engine/core/host.ts", line: 4, reasonPart: "withheldUnits" },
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
          `Expected reason at ${exp.file}:${exp.line} to mention "${exp.reasonPart}", got: "${match.reason}"`,
        );
      }
    },
  );
});

test("check-id-sort-invariance reports zero violations on the real repository root", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const violations = checkIdSortInvariance(repoRoot);
  assert.deepEqual(violations, []);
});
