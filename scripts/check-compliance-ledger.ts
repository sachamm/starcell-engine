import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export type LedgerStatus = "verified" | "ruling" | "source_missing";
export type LedgerSourceClass = "official" | "none";
export type LedgerCoverageLevel = "oracle" | "engine" | "scaffold";

export interface ComplianceLedgerEntry {
  readonly id: string;
  readonly status: LedgerStatus;
  readonly sourceClass: LedgerSourceClass;
  readonly coverage?: LedgerCoverageLevel;
  readonly tests: readonly string[];
  /**
   * Optional list of exact `test("...")` / `it("...")` titles in the cited test files
   * for summary ledger entries whose requirement ID does not appear verbatim in test code.
   */
  readonly testRefs?: readonly string[];
  readonly approvedBy: string | null;
  readonly approvalRef: string | null;
  readonly summary?: string;
}

export interface ComplianceLedgerFile {
  readonly schemaVersion: number;
  readonly ledger: string;
  readonly entries: readonly ComplianceLedgerEntry[];
}

export interface LedgerVerificationOptions {
  readonly ledgerDirRel?: string;
  /**
   * When true (Wave 3 full-integration gate), fail on any entry missing an explicit
   * `coverage` field or still at `coverage: "scaffold"`.
   */
  readonly strictEngineCoverage?: boolean;
}

export interface LedgerCliOptions {
  readonly strictEngineCoverage: boolean;
  readonly ledgerDirRel?: string;
}

export interface LedgerVerificationResult {
  readonly filesChecked: number;
  readonly entriesChecked: number;
  readonly coverageCounts: Readonly<Record<LedgerCoverageLevel, number>>;
  readonly missingCoverageCount: number;
  readonly errors: readonly string[];
}

const VALID_STATUSES = new Set<string>(["verified", "ruling", "source_missing"]);
const VALID_SOURCE_CLASSES = new Set<string>(["official", "none"]);
const VALID_COVERAGE_LEVELS = new Set<string>(["oracle", "engine", "scaffold"]);
const TEST_FILE_PATTERN = /^(?:tests|e2e)\/.*\.(?:test|spec)\.ts$/;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isSafeRepoRelativePath(rootDir: string, relPath: string): boolean {
  if (
    relPath.length === 0 ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("..") ||
    /^[a-zA-Z]:/.test(relPath) ||
    path.isAbsolute(relPath)
  ) {
    return false;
  }
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, relPath);
  const relativeBack = path.relative(absRoot, absTarget);
  return (
    relativeBack.length > 0 &&
    !relativeBack.startsWith("..") &&
    !path.isAbsolute(relativeBack)
  );
}

interface ParsedTestFileEvidence {
  readonly content: string;
  readonly testTitles: ReadonlySet<string>;
}

function isTruthySkipOrTodo(optionsArg: ts.Expression): boolean {
  if (!ts.isObjectLiteralExpression(optionsArg)) {
    return false;
  }
  for (const prop of optionsArg.properties) {
    if (!ts.isPropertyAssignment(prop)) {
      continue;
    }
    const propName =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (propName !== "skip" && propName !== "todo") {
      continue;
    }
    const init = prop.initializer;
    if (
      init.kind === ts.SyntaxKind.TrueKeyword ||
      (ts.isStringLiteral(init) && init.text.length > 0) ||
      (ts.isNoSubstitutionTemplateLiteral(init) && init.text.length > 0)
    ) {
      return true;
    }
  }
  return false;
}

function isSkippedOrPendingCall(node: ts.CallExpression): boolean {
  const expr = node.expression;

  // Match `describe.skip(...)`, `test.skip(...)`, `it.skip(...)`, `test.describe.skip(...)`,
  // `suite.skip(...)`, and `.todo(...)` equivalents.
  if (ts.isPropertyAccessExpression(expr)) {
    const method = expr.name.text;
    if (method === "skip" || method === "todo") {
      return true;
    }
    if (method === "describe" && node.arguments.length >= 3 && isTruthySkipOrTodo(node.arguments[1]!)) {
      return true;
    }
  }

  // Match `describe("...", { skip: true }, fn)`, `suite("...", { todo: true }, fn)`,
  // `test("...", { skip: true }, fn)`, `it("...", { todo: true }, fn)`.
  if (
    ts.isIdentifier(expr) &&
    (expr.text === "test" || expr.text === "it" || expr.text === "describe" || expr.text === "suite") &&
    node.arguments.length >= 3 &&
    isTruthySkipOrTodo(node.arguments[1]!)
  ) {
    return true;
  }

  return false;
}

function parseTestFileEvidence(absPath: string): ParsedTestFileEvidence {
  const content = readFileSync(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, content, ts.ScriptTarget.ES2023, true, ts.ScriptKind.TS);
  const testTitles = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      // Do not recurse into statically skipped or pending suites/tests so nested test()
      // calls inside `describe.skip(...)` / `test.describe.skip(...)` never count as evidence.
      if (isSkippedOrPendingCall(node)) {
        return;
      }

      const expr = node.expression;
      // L-P2-13: Accept ONLY direct executable test()/it() declarations — never test.skip,
      // test.todo, test.describe, or test("...", { skip: true | todo: true }, fn).
      const isDirectTestCall =
        ts.isIdentifier(expr) && (expr.text === "test" || expr.text === "it");
      if (isDirectTestCall && node.arguments.length >= 2) {
        const firstArg = node.arguments[0]!;
        const hasTitle =
          ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg);
        const lastArg = node.arguments[node.arguments.length - 1]!;
        const hasCallableBody =
          ts.isArrowFunction(lastArg) ||
          ts.isFunctionExpression(lastArg) ||
          ts.isIdentifier(lastArg);
        if (hasTitle && hasCallableBody) {
          testTitles.add(firstArg.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { content, testTitles };
}

export function parseLedgerArgs(argv: readonly string[]): LedgerCliOptions {
  let strictEngineCoverage = false;
  let ledgerDirRel: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--strict-engine") {
      strictEngineCoverage = true;
    } else if (arg === "--ledger-dir") {
      const val = argv[i + 1];
      if (val === undefined || val.length === 0 || val.startsWith("-")) {
        throw new RangeError("Missing value for --ledger-dir.");
      }
      ledgerDirRel = val;
      i += 1;
    } else {
      throw new RangeError(`Unknown argument "${arg}".`);
    }
  }

  return {
    strictEngineCoverage,
    ...(ledgerDirRel !== undefined ? { ledgerDirRel } : {}),
  };
}

export function checkComplianceLedgers(
  rootDir: string,
  options: string | LedgerVerificationOptions = {},
): LedgerVerificationResult {
  const opts: LedgerVerificationOptions =
    typeof options === "string" ? { ledgerDirRel: options } : options;
  const ledgerDirRel = opts.ledgerDirRel ?? "tests/compliance/ledger";
  const strictEngineCoverage = opts.strictEngineCoverage ?? false;
  const ledgerDir = path.resolve(rootDir, ledgerDirRel);
  const errors: string[] = [];
  const coverageCounts: Record<LedgerCoverageLevel, number> = {
    oracle: 0,
    engine: 0,
    scaffold: 0,
  };
  let missingCoverageCount = 0;

  if (!existsSync(ledgerDir) || !statSync(ledgerDir).isDirectory()) {
    return {
      filesChecked: 0,
      entriesChecked: 0,
      coverageCounts,
      missingCoverageCount,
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
      coverageCounts,
      missingCoverageCount,
      errors: [`No compliance ledger JSON files found in ${ledgerDirRel}`],
    };
  }

  const testFileCache = new Map<string, ParsedTestFileEvidence>();
  const getTestEvidence = (absTestPath: string): ParsedTestFileEvidence => {
    let cached = testFileCache.get(absTestPath);
    if (cached === undefined) {
      cached = parseTestFileEvidence(absTestPath);
      testFileCache.set(absTestPath, cached);
    }
    return cached;
  };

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
      const validId = typeof id === "string" && id.trim().length > 0;
      if (!validId) {
        errors.push(`${prefix}: missing non-empty string "id"`);
      } else {
        const prev = seenIds.get(id);
        if (prev !== undefined) {
          errors.push(`${prefix} (${id}): duplicate id (already defined in ${prev})`);
        } else {
          seenIds.set(id, relFile);
        }
      }

      const entryLabel = validId ? `${relFile} (${id})` : prefix;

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
        errors.push(
          `${entryLabel}: status "verified" requires sourceClass "official" (got "${String(sourceClass)}")`,
        );
      }

      // L-P2-13: Never auto-count omitted `coverage` as `"engine"`.
      const coverage = entry["coverage"];
      if (coverage !== undefined) {
        if (typeof coverage !== "string" || !VALID_COVERAGE_LEVELS.has(coverage)) {
          errors.push(
            `${entryLabel}: invalid coverage "${String(coverage)}" (expected oracle | engine | scaffold)`,
          );
        } else {
          coverageCounts[coverage as LedgerCoverageLevel] += 1;
          if (strictEngineCoverage && coverage === "scaffold") {
            errors.push(`${entryLabel}: coverage "scaffold" is not allowed under --strict-engine`);
          }
        }
      } else {
        missingCoverageCount += 1;
        if (strictEngineCoverage) {
          errors.push(
            `${entryLabel}: missing required "coverage" field under --strict-engine (expected oracle | engine | scaffold)`,
          );
        }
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
      const loadedTestFiles: { readonly rel: string; readonly evidence: ParsedTestFileEvidence }[] = [];
      if (!Array.isArray(tests) || tests.length === 0) {
        errors.push(`${entryLabel}: "tests" must be a non-empty array of test file paths`);
      } else {
        for (const testRel of tests) {
          if (typeof testRel !== "string" || testRel.trim().length === 0) {
            errors.push(`${entryLabel}: test path must be a non-empty string`);
            continue;
          }
          if (!isSafeRepoRelativePath(rootDir, testRel)) {
            errors.push(
              `${entryLabel}: test path "${testRel}" must be a clean forward-slash repo-relative path`,
            );
            continue;
          }
          if (!TEST_FILE_PATTERN.test(testRel)) {
            errors.push(
              `${entryLabel}: test path "${testRel}" must reference an actual *.test.ts or *.spec.ts file under tests/ or e2e/`,
            );
            continue;
          }
          const absTest = path.resolve(rootDir, testRel);
          if (!existsSync(absTest) || !statSync(absTest).isFile()) {
            errors.push(`${entryLabel}: referenced test file does not exist: "${testRel}"`);
            continue;
          }
          const evidence = getTestEvidence(absTest);
          if (evidence.testTitles.size === 0) {
            errors.push(`${entryLabel}: referenced test file "${testRel}" contains no test() declarations`);
            continue;
          }
          loadedTestFiles.push({ rel: testRel, evidence });
        }
      }

      // L-P2-13: Verify requirement ID (or explicit exact testRefs titles) is present in cited test files
      const testRefs = entry["testRefs"];
      if (testRefs !== undefined) {
        if (
          !Array.isArray(testRefs) ||
          testRefs.length === 0 ||
          testRefs.some((ref) => typeof ref !== "string" || ref.trim().length === 0)
        ) {
          errors.push(`${entryLabel}: "testRefs" must be a non-empty array of exact test title strings`);
        } else if (loadedTestFiles.length > 0) {
          for (const refTitle of testRefs as readonly string[]) {
            const matched = loadedTestFiles.some((tf) => tf.evidence.testTitles.has(refTitle));
            if (!matched) {
              errors.push(
                `${entryLabel}: cited testRef "${refTitle}" was not found as a test() title in cited test files`,
              );
            }
          }
        }
      } else if (validId && loadedTestFiles.length > 0) {
        const idPattern = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(id)}(?![A-Za-z0-9_-])`);
        const matched = loadedTestFiles.some((tf) => {
          for (const title of tf.evidence.testTitles) {
            if (idPattern.test(title)) {
              return true;
            }
          }
          return false;
        });
        if (!matched) {
          errors.push(
            `${entryLabel}: requirement ID "${id}" does not appear in any executable test() title in cited test files (${loadedTestFiles.map((tf) => tf.rel).join(", ")})`,
          );
        }
      }
    }
  }

  return {
    filesChecked: jsonFiles.length,
    entriesChecked,
    coverageCounts,
    missingCoverageCount,
    errors,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let cliOpts: LedgerCliOptions;
  try {
    cliOpts = parseLedgerArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Invalid arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const result = checkComplianceLedgers(process.cwd(), {
    strictEngineCoverage: cliOpts.strictEngineCoverage,
    ...(cliOpts.ledgerDirRel !== undefined ? { ledgerDirRel: cliOpts.ledgerDirRel } : {}),
  });
  if (result.errors.length > 0) {
    console.error("Compliance ledger check FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `Compliance ledger check OK (${result.filesChecked} ledger file(s), ${result.entriesChecked} entries; ` +
      `coverage: engine=${result.coverageCounts.engine}, oracle=${result.coverageCounts.oracle}, ` +
      `scaffold=${result.coverageCounts.scaffold}, missing=${result.missingCoverageCount}).`,
  );
}
