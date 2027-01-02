import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type OracleCaseStatus = "pass" | "fail";

export interface OracleEvidenceEntry {
  readonly caseId: string;
  readonly status: OracleCaseStatus;
  readonly detail?: string;
}

export interface OracleEvidenceRecord {
  readonly caseId: string;
  readonly suiteId: string;
  readonly status: OracleCaseStatus;
  readonly detail?: string;
  readonly recordedAt: string;
}

export interface OracleEvidenceFile {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly headSha: string;
  readonly updatedAt: string;
  readonly cases: Record<string, OracleEvidenceRecord>;
}

export interface RecordOracleEvidenceOptions {
  readonly evidencePath?: string;
  readonly headSha?: string;
  readonly runId?: string;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoRootFromModule(): string {
  // Works both from `tests/compliance/oracles/` and `dist/tests/compliance/oracles/`.
  const candidateA = path.resolve(THIS_DIR, "../../..");
  if (existsSync(path.join(candidateA, "package.json"))) {
    return candidateA;
  }
  const candidateB = path.resolve(THIS_DIR, "../../../..");
  if (existsSync(path.join(candidateB, "package.json"))) {
    return candidateB;
  }
  return process.cwd();
}

export const REPO_ROOT = resolveRepoRootFromModule();
export const DEFAULT_EVIDENCE_PATH = path.join(REPO_ROOT, "reports", "oracle-evidence.json");

let cachedHeadSha: string | null = null;
const PROCESS_RUN_ID = `orc_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;

export function getCurrentHeadSha(repoRoot: string = REPO_ROOT): string {
  if (repoRoot === REPO_ROOT && cachedHeadSha !== null) {
    return cachedHeadSha;
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    throw new Error(`Unable to resolve git HEAD SHA (got "${sha}").`);
  }
  if (repoRoot === REPO_ROOT) {
    cachedHeadSha = sha;
  }
  return sha;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireLock(lockPath: string, timeoutMs = 10_000): void {
  const deadline = Date.now() + timeoutMs;
  const staleThresholdMs = 30_000;

  while (true) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, `${process.pid}:${Date.now()}\n`, "utf8");
      closeSync(fd);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw error;
      }
      try {
        const stats = statSync(lockPath);
        if (Date.now() - stats.mtimeMs > staleThresholdMs) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock was released between openSync and statSync; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for oracle evidence lock at ${lockPath}.`);
      }
      sleepSync(15);
    }
  }
}

function writeFileAtomically(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPath, content, "utf8");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      renameSync(tmpPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        rmSync(tmpPath, { force: true });
        throw error;
      }
      sleepSync(15 * (attempt + 1));
    }
  }
  // Fallback under the exclusive lockfile if Windows AV briefly holds rename.
  writeFileSync(targetPath, content, "utf8");
  rmSync(tmpPath, { force: true });
}

function readExistingEvidence(evidencePath: string, expectedHeadSha: string): OracleEvidenceFile | null {
  if (!existsSync(evidencePath)) {
    return null;
  }
  try {
    const raw = JSON.parse(readFileSync(evidencePath, "utf8")) as Partial<OracleEvidenceFile>;
    if (
      raw.schemaVersion === 1 &&
      typeof raw.runId === "string" &&
      raw.headSha === expectedHeadSha &&
      raw.cases !== undefined &&
      raw.cases !== null &&
      typeof raw.cases === "object"
    ) {
      return raw as OracleEvidenceFile;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Atomically merges oracle test case outcomes into `reports/oracle-evidence.json`,
 * stamped with `{ runId, headSha }`. Safe across sequential and parallel `node --test`
 * workers via a lockfile + atomic temp-file swap.
 */
export function recordOracleEvidence(
  suiteId: string,
  entries: readonly OracleEvidenceEntry[],
  options?: RecordOracleEvidenceOptions,
): OracleEvidenceFile {
  const evidencePath = options?.evidencePath ?? DEFAULT_EVIDENCE_PATH;
  const headSha = options?.headSha ?? getCurrentHeadSha();
  const dir = path.dirname(evidencePath);
  mkdirSync(dir, { recursive: true });

  const lockPath = path.join(dir, `.${path.basename(evidencePath)}.lock`);
  acquireLock(lockPath);
  try {
    const existing = readExistingEvidence(evidencePath, headSha);
    const now = new Date().toISOString();
    const cases: Record<string, OracleEvidenceRecord> = existing ? { ...existing.cases } : {};

    for (const entry of entries) {
      cases[entry.caseId] = {
        caseId: entry.caseId,
        suiteId,
        status: entry.status,
        ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
        recordedAt: now,
      };
    }

    const next: OracleEvidenceFile = {
      schemaVersion: 1,
      runId: existing?.runId ?? options?.runId ?? PROCESS_RUN_ID,
      headSha,
      updatedAt: now,
      cases,
    };

    writeFileAtomically(evidencePath, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } finally {
    rmSync(lockPath, { force: true });
  }
}

export interface OracleEvidenceCollector {
  readonly suiteId: string;
  recordPass(caseId: string, detail?: string): void;
  recordFail(caseId: string, detail?: string): void;
  record(entry: OracleEvidenceEntry): void;
  entries(): readonly OracleEvidenceEntry[];
  flush(options?: RecordOracleEvidenceOptions): OracleEvidenceFile;
}

export function createOracleEvidenceCollector(suiteId: string): OracleEvidenceCollector {
  const collected = new Map<string, OracleEvidenceEntry>();
  return {
    suiteId,
    recordPass(caseId: string, detail?: string): void {
      collected.set(caseId, detail !== undefined ? { caseId, status: "pass", detail } : { caseId, status: "pass" });
    },
    recordFail(caseId: string, detail?: string): void {
      collected.set(caseId, detail !== undefined ? { caseId, status: "fail", detail } : { caseId, status: "fail" });
    },
    record(entry: OracleEvidenceEntry): void {
      collected.set(entry.caseId, entry);
    },
    entries(): readonly OracleEvidenceEntry[] {
      return [...collected.values()];
    },
    flush(options?: RecordOracleEvidenceOptions): OracleEvidenceFile {
      return recordOracleEvidence(suiteId, [...collected.values()], options);
    },
  };
}
