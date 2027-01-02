import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Wave 4 Live Noninterference Oracle Suite (`T2-ORC-NI-001..076`).
 *
 * IMPORTANT (Wave 0 Scaffold):
 * - This suite owns 76 Wave 4 live noninterference, projection, determinization,
 *   private-allocator isolation, and forward-model differential probes.
 * - It MUST NOT record passing evidence into `reports/oracle-evidence.json` during Wave 0.
 * - Live probe implementations land in Wave 4 once full Province host/projection/forward-model
 *   wiring is in place.
 */

const SUITE_ID = "province-live-noninterference.test.ts";

interface ManifestCase {
  readonly caseId: string;
  readonly suiteId: string;
  readonly classification: "formula" | "live";
  readonly executionWave: string;
  readonly expectedAssertion: string;
}

interface OracleManifest {
  readonly cases: readonly ManifestCase[];
}

function loadSuiteManifestCases(): readonly ManifestCase[] {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateA = path.resolve(thisDir, "oracle-manifest.json");
  const candidateB = path.resolve(thisDir, "../../../../tests/compliance/oracles/oracle-manifest.json");
  let raw: string;
  try {
    raw = readFileSync(candidateA, "utf8");
  } catch {
    raw = readFileSync(candidateB, "utf8");
  }
  const parsed = JSON.parse(raw) as OracleManifest;
  return parsed.cases.filter((c) => c.suiteId === SUITE_ID);
}

test("W4 scaffold integrity: all 76 T2-ORC-NI-001..076 cases are registered as Wave 4 live cases (0 W0 evidence recorded)", () => {
  const cases = loadSuiteManifestCases();
  assert.equal(cases.length, 76);
  for (let i = 1; i <= 76; i += 1) {
    const expectedId = `T2-ORC-NI-${String(i).padStart(3, "0")}`;
    const entry = cases[i - 1];
    assert.notEqual(entry, undefined, `Missing manifest entry ${expectedId}`);
    assert.equal(entry!.caseId, expectedId);
    assert.equal(entry!.classification, "live");
    assert.equal(entry!.executionWave, "W4");
  }
});

// Wave 4 live noninterference probes — tracked as todo until Wave 4 activation.
const W4_PROBE_GROUPS: readonly { readonly range: string; readonly title: string }[] = [
  { range: "T2-ORC-NI-001..010", title: "V1-V7 hidden HQ, military strength, orbital handles, blockers, purchases, hyperjump reveals" },
  { range: "T2-ORC-NI-011..020", title: "V8-V9 possession-deck isolation, two-stage mission assignment, existential subgroups, search/combat scopes" },
  { range: "T2-ORC-NI-021..030", title: "Bidirectional private entity/frame allocator isolation & HQ substream RNG isolation" },
  { range: "T2-ORC-NI-031..045", title: "Determinization owner-HQ, forward-model victory/prisoner/squad/mission differentials" },
  { range: "T2-ORC-NI-046..060", title: "V10-V11 wire/worker/save-restore/replay observation equality & token rotation" },
  { range: "T2-ORC-NI-061..076", title: "Bounded conditional traits, substitute compaction, withheld rank, rollover & 10-turn soak" },
];

for (const group of W4_PROBE_GROUPS) {
  test(`${group.range}: ${group.title}`, { todo: "Wave 4 live noninterference suite (activates in W4)" }, () => {
    // Implemented in Wave 4; intentionally does not record oracle evidence in Wave 0.
  });
}
