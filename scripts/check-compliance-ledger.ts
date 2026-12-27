import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type LedgerStatus = "verified" | "ruling" | "source_missing";
export type LedgerSourceClass = "official" | "none";

export interface ComplianceLedgerEntry {
  readonly id: string;
  readonly status: LedgerStatus;
  readonly sourceClass: LedgerSourceClass;
  readonly tests: readonly string[];
  readonly approvedBy: string | null;
  readonly approvalRef: string | null;
  readonly summary?: string;
}

export interface ComplianceLedgerFile {
  readonly schemaVersion: number;
  readonly ledger: string;
  readonly entries: readonly ComplianceLedgerEntry[];
}

export interface LedgerVerificationResult {
  readonly filesChecked: number;
  readonly entriesChecked: number;
  readonly errors: readonly string[];
}

const VALID_STATUSES = new Set<string>(["verified", "ruling", "source_missing"]);
const VALID_SOURCE_CLASSES = new Set<string>(["official", "none"]);

export function checkComplianceLedgers(
  rootDir: string,
  ledgerDirRel = "tests/compliance/ledger",
): LedgerVerificationResult {
  const ledgerDir = path.resolve(rootDir, ledgerDirRel);
  const errors: string[] = [];

  if (!existsSync(ledgerDir) || !statSync(ledgerDir).isDirectory()) {
    return {
      filesChecked: 0,
      entriesChecked: 0,
      errors: [`Compliance ledger directory not found: ${ledgerDirRel}`],
    };
  }

  const jsonFiles = readdirSync(ledgerDir)
    .filter((name) => name.endsWith(".json"))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (jsonFiles.length === 0) {
    return {
      filesChecked: 0,
      entriesChecked: 0,
      errors: [`No compliance ledger JSON files found in ${ledgerDirRel}`],
    };
  }

  const seenIds = new Map<string, string>();
  let entriesChecked = 0;

  for (const fileName of jsonFiles) {
    const relFile = `${ledgerDirRel}/${fileName}`;
    const absFile = path.join(ledgerDir, fileName);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(absFile, "utf8")) as unknown;
    } catch (err) {
      errors.push(`${relFile}: invalid JSON (${String(err)})`);
      continue;
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`${relFile}: root must be an object`);
      continue;
    }

    const doc = parsed as Record<string, unknown>;
    const entries = doc["entries"];
    if (!Array.isArray(entries) || entries.length === 0) {
      errors.push(`${relFile}: must contain a non-empty "entries" array`);
      continue;
    }

    for (let i = 0; i < entries.length; i += 1) {
      const rawEntry = entries[i];
      const prefix = `${relFile}[${i}]`;
      if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        errors.push(`${prefix}: entry must be an object`);
        continue;
      }

      const entry = rawEntry as Record<string, unknown>;
      entriesChecked += 1;

      const id = entry["id"];
      if (typeof id !== "string" || id.trim().length === 0) {
        errors.push(`${prefix}: missing non-empty string "id"`);
      } else {
        const prev = seenIds.get(id);
        if (prev !== undefined) {
          errors.push(`${prefix} (${id}): duplicate id (already defined in ${prev})`);
        } else {
          seenIds.set(id, relFile);
        }
      }

      const entryLabel = typeof id === "string" && id.length > 0 ? `${relFile} (${id})` : prefix;

      const status = entry["status"];
      if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
        errors.push(`${entryLabel}: invalid status "${String(status)}"`);
      } else if (status === "source_missing") {
        errors.push(`${entryLabel}: "source_missing" entries are strictly forbidden in Phase 1`);
      }

      const sourceClass = entry["sourceClass"];
      if (typeof sourceClass !== "string" || !VALID_SOURCE_CLASSES.has(sourceClass)) {
        errors.push(`${entryLabel}: invalid sourceClass "${String(sourceClass)}"`);
      }

      if (status === "verified" && sourceClass !== "official") {
        errors.push(`${entryLabel}: status "verified" requires sourceClass "official" (got "${String(sourceClass)}")`);
      }

      const approvedBy = entry["approvedBy"];
      const approvalRef = entry["approvalRef"];
      if (!("approvedBy" in entry) || !("approvalRef" in entry)) {
        errors.push(`${entryLabel}: must explicitly include "approvedBy" and "approvalRef" fields`);
      }
      if (status === "ruling") {
        if (typeof approvedBy !== "string" || approvedBy.trim().length === 0) {
          errors.push(`${entryLabel}: status "ruling" requires non-empty "approvedBy"`);
        }
        if (typeof approvalRef !== "string" || approvalRef.trim().length === 0) {
          errors.push(`${entryLabel}: status "ruling" requires non-empty "approvalRef"`);
        }
      }

      const tests = entry["tests"];
      if (!Array.isArray(tests) || tests.length === 0) {
        errors.push(`${entryLabel}: "tests" must be a non-empty array of test file paths`);
      } else {
        for (const testRel of tests) {
          if (typeof testRel !== "string" || testRel.trim().length === 0) {
            errors.push(`${entryLabel}: test path must be a non-empty string`);
            continue;
          }
          if (testRel.includes("\\") || testRel.includes("..")) {
            errors.push(`${entryLabel}: test path "${testRel}" must be a clean forward-slash repo-relative path`);
            continue;
          }
          const absTest = path.resolve(rootDir, testRel);
          if (!existsSync(absTest) || !statSync(absTest).isFile()) {
            errors.push(`${entryLabel}: referenced test file does not exist: "${testRel}"`);
          }
        }
      }
    }
  }

  return {
    filesChecked: jsonFiles.length,
    entriesChecked,
    errors,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const result = checkComplianceLedgers(process.cwd());
  if (result.errors.length > 0) {
    console.error("Compliance ledger check FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `Compliance ledger check OK (${result.filesChecked} ledger file(s), ${result.entriesChecked} entries verified).`,
  );
}
