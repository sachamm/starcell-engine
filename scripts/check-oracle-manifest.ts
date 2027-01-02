import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type WaveId = "W0" | "W1" | "W2" | "W3" | "W4" | "W5" | "W6";
export type ExecutionWaveId = "W0" | "W2" | "W3" | "W4";
export type OracleClassification = "formula" | "live";

export interface OracleManifestCase {
  readonly caseId: string;
  readonly suiteId: string;
  readonly requirementRef: string;
  readonly fixturePath: string;
  readonly classification: OracleClassification;
  readonly executionWave: ExecutionWaveId;
  readonly expectedAssertion: string;
}

export interface OracleManifestFile {
  readonly schemaVersion: number;
  readonly totalCases: number;
  readonly cases: readonly OracleManifestCase[];
}

export interface OracleWaveGateFile {
  readonly activeWave: WaveId;
}

export interface OracleEvidenceRecord {
  readonly caseId: string;
  readonly suiteId: string;
  readonly status: "pass" | "fail" | string;
  readonly detail?: string;
  readonly recordedAt?: string;
}

export interface OracleEvidenceFile {
  readonly schemaVersion: number;
  readonly runId: string;
  readonly headSha: string;
  readonly updatedAt: string;
  readonly cases: Readonly<Record<string, OracleEvidenceRecord>>;
}

export interface SuiteQuota {
  readonly suiteId: string;
  readonly prefix: string;
  readonly formula: number;
  readonly live: number;
  readonly total: number;
  readonly liveWave: ExecutionWaveId | null;
}

export const ALL_WAVES: readonly WaveId[] = ["W0", "W1", "W2", "W3", "W4", "W5", "W6"];
const EXECUTION_WAVES = new Set<string>(["W0", "W2", "W3", "W4"]);
const CLASSIFICATIONS = new Set<string>(["formula", "live"]);

export const EXPECTED_TOTAL_CASES = 950;

export const EXPECTED_WAVE_COUNTS: Readonly<Record<ExecutionWaveId, number>> = Object.freeze({
  W0: 641,
  W2: 146,
  W3: 87,
  W4: 76,
});

export const EXPECTED_SUITE_QUOTAS: readonly SuiteQuota[] = Object.freeze([
  { suiteId: "province-navigation-oracle.test.ts", prefix: "T2-ORC-NAV-", formula: 80, live: 18, total: 98, liveWave: "W2" },
  { suiteId: "province-detection-oracle.test.ts", prefix: "T2-ORC-DET-", formula: 268, live: 32, total: 300, liveWave: "W2" },
  { suiteId: "province-space-sequence.test.ts", prefix: "T2-ORC-SPC-", formula: 53, live: 33, total: 86, liveWave: "W2" },
  { suiteId: "province-movement-cargo.test.ts", prefix: "T2-ORC-MOV-", formula: 39, live: 35, total: 74, liveWave: "W2" },
  { suiteId: "province-economy-control.test.ts", prefix: "T2-ORC-ECO-", formula: 42, live: 28, total: 70, liveWave: "W2" },
  { suiteId: "province-domino-oracle.test.ts", prefix: "T2-ORC-DOM-", formula: 34, live: 10, total: 44, liveWave: "W3" },
  { suiteId: "province-mission-oracle.test.ts", prefix: "T2-ORC-MIS-", formula: 69, live: 39, total: 108, liveWave: "W3" },
  { suiteId: "province-victory-windows.test.ts", prefix: "T2-ORC-VIC-", formula: 22, live: 14, total: 36, liveWave: "W3" },
  { suiteId: "province-hq-transactions.test.ts", prefix: "T2-ORC-HQ-", formula: 34, live: 24, total: 58, liveWave: "W3" },
  { suiteId: "province-live-noninterference.test.ts", prefix: "T2-ORC-NI-", formula: 0, live: 76, total: 76, liveWave: "W4" },
]);

export function waveRank(wave: WaveId): number {
  return ALL_WAVES.indexOf(wave);
}

export function isValidWaveId(value: string): value is WaveId {
  return (ALL_WAVES as readonly string[]).includes(value);
}

export interface OracleManifestVerificationResult {
  readonly ok: boolean;
  readonly structuralOk: boolean;
  readonly evidenceOk: boolean;
  readonly activeWave: WaveId;
  readonly totalCases: number;
  readonly dueCases: number;
  readonly passingDueCases: number;
  readonly missingDueCases: readonly string[];
  readonly failingDueCases: readonly string[];
  readonly prematureEvidenceCases: readonly string[];
  readonly missingBySuite: Readonly<Record<string, number>>;
  readonly structuralErrors: readonly string[];
  readonly evidenceErrors: readonly string[];
}

export interface VerifyOracleManifestOptions {
  readonly repoRoot?: string;
  readonly requestedWave?: string;
  readonly manifestPath?: string;
  readonly waveGatePath?: string;
  readonly inventoryPath?: string;
  readonly evidencePath?: string;
  readonly headSha?: string;
}

function resolveRepoRoot(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const candidateA = path.resolve(thisDir, "..");
  if (existsSync(path.join(candidateA, "package.json"))) {
    return candidateA;
  }
  const candidateB = path.resolve(thisDir, "../..");
  if (existsSync(path.join(candidateB, "package.json"))) {
    return candidateB;
  }
  return process.cwd();
}

function loadInventoryRequirementIds(inventoryPath: string): ReadonlySet<string> {
  const raw = JSON.parse(readFileSync(inventoryPath, "utf8")) as {
    readonly rules?: readonly { readonly requirementId: string }[];
    readonly decisionKinds?: readonly { readonly requirementId: string }[];
    readonly queries?: readonly { readonly requirementId: string }[];
    readonly variants?: readonly { readonly requirementId: string }[];
    readonly errata?: readonly { readonly requirementId: string }[];
  };
  const ids = new Set<string>();
  for (const list of [raw.rules, raw.decisionKinds, raw.queries, raw.variants, raw.errata]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item.requirementId === "string" && item.requirementId.length > 0) {
        ids.add(item.requirementId);
      }
    }
  }
  return ids;
}

function resolveGitHeadSha(repoRoot: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
}

export function verifyOracleManifest(options: VerifyOracleManifestOptions = {}): OracleManifestVerificationResult {
  const repoRoot = options.repoRoot ?? resolveRepoRoot();
  const manifestPath = options.manifestPath ?? path.join(repoRoot, "tests/compliance/oracles/oracle-manifest.json");
  const waveGatePath = options.waveGatePath ?? path.join(repoRoot, "tests/compliance/oracles/oracle-wave-gate.json");
  const inventoryPath = options.inventoryPath ?? path.join(repoRoot, "docs/REQUIREMENTS_INVENTORY.json");
  const evidencePath = options.evidencePath ?? path.join(repoRoot, "reports/oracle-evidence.json");

  const structuralErrors: string[] = [];
  const evidenceErrors: string[] = [];

  if (!existsSync(waveGatePath)) {
    throw new Error(`Missing oracle wave gate file: ${waveGatePath}`);
  }
  const waveGate = JSON.parse(readFileSync(waveGatePath, "utf8")) as Partial<OracleWaveGateFile>;
  if (typeof waveGate.activeWave !== "string" || !isValidWaveId(waveGate.activeWave)) {
    throw new Error(`Invalid activeWave in ${waveGatePath}: ${String(waveGate.activeWave)}`);
  }
  const activeWave: WaveId = waveGate.activeWave;

  if (options.requestedWave !== undefined) {
    if (!isValidWaveId(options.requestedWave)) {
      structuralErrors.push(`Invalid --wave argument "${options.requestedWave}". Expected one of ${ALL_WAVES.join(", ")}.`);
    } else if (options.requestedWave !== activeWave) {
      structuralErrors.push(
        `Requested --wave ${options.requestedWave} does not match oracle-wave-gate.json activeWave "${activeWave}".`,
      );
    }
  }

  if (!existsSync(inventoryPath)) {
    throw new Error(`Missing requirements inventory: ${inventoryPath}`);
  }
  const validReqIds = loadInventoryRequirementIds(inventoryPath);

  if (!existsSync(manifestPath)) {
    throw new Error(`Missing oracle manifest: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<OracleManifestFile>;
  const cases: readonly OracleManifestCase[] = Array.isArray(manifest.cases) ? manifest.cases : [];

  if (manifest.totalCases !== EXPECTED_TOTAL_CASES) {
    structuralErrors.push(`Manifest totalCases=${String(manifest.totalCases)} does not equal ${EXPECTED_TOTAL_CASES}.`);
  }
  if (cases.length !== EXPECTED_TOTAL_CASES) {
    structuralErrors.push(`Manifest cases.length=${cases.length} does not equal ${EXPECTED_TOTAL_CASES}.`);
  }

  const quotaBySuite = new Map<string, SuiteQuota>();
  for (const quota of EXPECTED_SUITE_QUOTAS) {
    quotaBySuite.set(quota.suiteId, quota);
  }

  const seenCaseIds = new Set<string>();
  const caseById = new Map<string, OracleManifestCase>();
  const waveCounts: Record<ExecutionWaveId, number> = { W0: 0, W2: 0, W3: 0, W4: 0 };
  const suiteStats = new Map<string, { formula: number; live: number; total: number }>();

  for (let i = 0; i < cases.length; i += 1) {
    const entry = cases[i]!;
    const label = entry.caseId || `cases[${i}]`;

    if (typeof entry.caseId !== "string" || entry.caseId.trim().length === 0) {
      structuralErrors.push(`Entry ${label}: missing or empty caseId.`);
      continue;
    }
    if (seenCaseIds.has(entry.caseId)) {
      structuralErrors.push(`Duplicate caseId "${entry.caseId}".`);
    } else {
      seenCaseIds.add(entry.caseId);
      caseById.set(entry.caseId, entry);
    }

    const quota = quotaBySuite.get(entry.suiteId);
    if (!quota) {
      structuralErrors.push(`Entry ${label}: unknown suiteId "${entry.suiteId}".`);
    } else if (!entry.caseId.startsWith(quota.prefix)) {
      structuralErrors.push(`Entry ${label}: caseId must start with "${quota.prefix}" for suite "${entry.suiteId}".`);
    }

    if (typeof entry.requirementRef !== "string" || !validReqIds.has(entry.requirementRef)) {
      structuralErrors.push(`Entry ${label}: unmapped requirementRef "${String(entry.requirementRef)}".`);
    }

    if (typeof entry.fixturePath !== "string" || entry.fixturePath.trim().length === 0 || entry.fixturePath.includes("\\")) {
      structuralErrors.push(`Entry ${label}: invalid fixturePath "${String(entry.fixturePath)}".`);
    }

    if (!CLASSIFICATIONS.has(entry.classification)) {
      structuralErrors.push(`Entry ${label}: invalid classification "${String(entry.classification)}".`);
    }

    if (!EXECUTION_WAVES.has(entry.executionWave)) {
      structuralErrors.push(`Entry ${label}: invalid executionWave "${String(entry.executionWave)}".`);
    } else {
      waveCounts[entry.executionWave] += 1;
      if (entry.classification === "formula" && entry.executionWave !== "W0") {
        structuralErrors.push(`Entry ${label}: formula case must have executionWave="W0", got "${entry.executionWave}".`);
      }
      if (entry.classification === "live" && quota?.liveWave && entry.executionWave !== quota.liveWave) {
        structuralErrors.push(
          `Entry ${label}: live case in "${entry.suiteId}" must have executionWave="${quota.liveWave}", got "${entry.executionWave}".`,
        );
      }
    }

    if (typeof entry.expectedAssertion !== "string" || entry.expectedAssertion.trim().length === 0) {
      structuralErrors.push(`Entry ${label}: missing or empty expectedAssertion.`);
    }

    const current = suiteStats.get(entry.suiteId) ?? { formula: 0, live: 0, total: 0 };
    current.total += 1;
    if (entry.classification === "formula") current.formula += 1;
    if (entry.classification === "live") current.live += 1;
    suiteStats.set(entry.suiteId, current);
  }

  for (const wave of Object.keys(EXPECTED_WAVE_COUNTS) as ExecutionWaveId[]) {
    if (waveCounts[wave] !== EXPECTED_WAVE_COUNTS[wave]) {
      structuralErrors.push(
        `Wave ${wave} count mismatch: expected ${EXPECTED_WAVE_COUNTS[wave]}, got ${waveCounts[wave]}.`,
      );
    }
  }

  for (const quota of EXPECTED_SUITE_QUOTAS) {
    const actual = suiteStats.get(quota.suiteId) ?? { formula: 0, live: 0, total: 0 };
    if (actual.total !== quota.total || actual.formula !== quota.formula || actual.live !== quota.live) {
      structuralErrors.push(
        `Suite "${quota.suiteId}" count mismatch: expected total=${quota.total} (formula=${quota.formula}, live=${quota.live}), got total=${actual.total} (formula=${actual.formula}, live=${actual.live}).`,
      );
    }
  }

  const activeRank = waveRank(activeWave);
  const dueEntries = cases.filter((entry) => EXECUTION_WAVES.has(entry.executionWave) && waveRank(entry.executionWave) <= activeRank);

  const missingDueCases: string[] = [];
  const failingDueCases: string[] = [];
  const prematureEvidenceCases: string[] = [];
  const missingBySuite: Record<string, number> = {};
  let passingDueCases = 0;

  const expectedHeadSha = options.headSha ?? resolveGitHeadSha(repoRoot);

  if (!existsSync(evidencePath)) {
    evidenceErrors.push(`Missing oracle evidence report at ${evidencePath}. Run oracle test suites first.`);
    for (const entry of dueEntries) {
      missingDueCases.push(entry.caseId);
      missingBySuite[entry.suiteId] = (missingBySuite[entry.suiteId] ?? 0) + 1;
    }
  } else {
    let evidence: Partial<OracleEvidenceFile> | null = null;
    try {
      evidence = JSON.parse(readFileSync(evidencePath, "utf8")) as Partial<OracleEvidenceFile>;
    } catch (error) {
      evidenceErrors.push(`Failed to parse oracle evidence JSON at ${evidencePath}: ${(error as Error).message}`);
    }

    if (evidence !== null) {
      if (evidence.headSha !== expectedHeadSha) {
        evidenceErrors.push(
          `Stale oracle evidence: report headSha="${String(evidence.headSha)}" does not match current HEAD="${expectedHeadSha}".`,
        );
      }
      const recordedCases = evidence.cases && typeof evidence.cases === "object" ? evidence.cases : {};

      for (const [caseId, record] of Object.entries(recordedCases)) {
        const manifestEntry = caseById.get(caseId);
        if (!manifestEntry) {
          evidenceErrors.push(`Evidence contains unknown caseId "${caseId}" not present in oracle-manifest.json.`);
          continue;
        }
        if (waveRank(manifestEntry.executionWave) > activeRank) {
          prematureEvidenceCases.push(caseId);
          evidenceErrors.push(
            `Premature future-wave evidence for "${caseId}" (executionWave=${manifestEntry.executionWave} > activeWave=${activeWave}).`,
          );
        } else if (record.suiteId !== manifestEntry.suiteId) {
          evidenceErrors.push(
            `Evidence suiteId mismatch for "${caseId}": expected "${manifestEntry.suiteId}", got "${String(record.suiteId)}".`,
          );
        }
      }

      for (const entry of dueEntries) {
        const record = recordedCases[entry.caseId];
        if (!record) {
          missingDueCases.push(entry.caseId);
          missingBySuite[entry.suiteId] = (missingBySuite[entry.suiteId] ?? 0) + 1;
        } else if (record.status !== "pass") {
          failingDueCases.push(entry.caseId);
          evidenceErrors.push(
            `Due case "${entry.caseId}" (${entry.suiteId}) did not pass: status="${String(record.status)}"${record.detail ? ` (${record.detail})` : ""}.`,
          );
        } else if (record.suiteId === entry.suiteId) {
          passingDueCases += 1;
        }
      }

      if (missingDueCases.length > 0) {
        evidenceErrors.push(
          `Missing passing evidence for ${missingDueCases.length} of ${dueEntries.length} due cases at wave ${activeWave}.`,
        );
      }
    }
  }

  const structuralOk = structuralErrors.length === 0;
  const evidenceOk = evidenceErrors.length === 0 && missingDueCases.length === 0 && failingDueCases.length === 0 && prematureEvidenceCases.length === 0;

  return {
    ok: structuralOk && evidenceOk,
    structuralOk,
    evidenceOk,
    activeWave,
    totalCases: cases.length,
    dueCases: dueEntries.length,
    passingDueCases,
    missingDueCases,
    failingDueCases,
    prematureEvidenceCases,
    missingBySuite,
    structuralErrors,
    evidenceErrors,
  };
}

function parseCliArgs(argv: readonly string[]): { readonly requestedWave?: string } {
  let requestedWave: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--wave") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value after --wave.");
      }
      requestedWave = next;
      i += 1;
    } else if (arg.startsWith("--wave=")) {
      requestedWave = arg.slice("--wave=".length);
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }
  return requestedWave !== undefined ? { requestedWave } : {};
}

function main(): void {
  const args = parseCliArgs(process.argv.slice(2));
  const result = verifyOracleManifest(args.requestedWave !== undefined ? { requestedWave: args.requestedWave } : {});

  console.log(
    `[oracle-manifest] structural=${result.structuralOk ? "PASS" : "FAIL"} (${result.totalCases}/${EXPECTED_TOTAL_CASES} cases) | wave=${result.activeWave} | evidence=${result.passingDueCases}/${result.dueCases} passing`,
  );

  if (result.structuralErrors.length > 0) {
    console.error("[oracle-manifest] Structural errors:");
    for (const err of result.structuralErrors) {
      console.error(`  - ${err}`);
    }
  }

  if (result.evidenceErrors.length > 0) {
    console.error("[oracle-manifest] Evidence errors:");
    for (const err of result.evidenceErrors) {
      console.error(`  - ${err}`);
    }
  }

  const missingSuites = Object.entries(result.missingBySuite);
  if (missingSuites.length > 0) {
    console.error("[oracle-manifest] Missing due cases by suite:");
    for (const [suiteId, count] of missingSuites) {
      console.error(`  - ${suiteId}: ${count}`);
    }
  }

  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main();
}
