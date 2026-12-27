import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Automated clean-room guard for starcell-engine.
 * Scans ALL git-tracked files (regardless of extension), enforcing:
 * - Zero third-party game titles, trademarks, or setting identifiers (plaintext + hashed denylist)
 * - Zero local filesystem paths, third-party rulebook filenames, or source card-number citations
 * - Zero executable JS/TS snippets inside JSON files
 * - Zero unexpected tracked binary files
 */

export interface HashedDenylist {
  readonly version: number;
  readonly algorithm: "sha256";
  readonly normalization: string;
  readonly singleWordHashes: readonly string[];
  readonly multiWordHashes: readonly string[];
  readonly maxPhraseWords: number;
}

interface PatternRule {
  readonly id: string;
  readonly label: string;
  readonly regex: RegExp;
  readonly scope: "all" | "engine_only";
}

const FORBIDDEN_PATTERNS: readonly PatternRule[] = [
  {
    id: "third_party_title",
    label: "third-party board game title",
    regex: /freedom\s+in\s+the\s+galaxy/i,
    scope: "all",
  },
  {
    id: "third_party_subtitle",
    label: "third-party board game subtitle",
    regex: /the\s+star\s+rebellions/i,
    scope: "all",
  },
  {
    id: "third_party_franchise",
    label: "third-party franchise title",
    regex: /\bstar\s+wars\b/i,
    scope: "all",
  },
  {
    id: "third_party_publisher_ah",
    label: "third-party publisher mark",
    regex: /\bavalon\s+hill\b/i,
    scope: "all",
  },
  {
    id: "third_party_publisher_hasbro",
    label: "third-party publisher mark",
    regex: /\bhasbro\b/i,
    scope: "all",
  },
  {
    id: "local_reference_path",
    label: "local filesystem reference path",
    regex: /(?:[a-zA-Z]:[\\/]Projects[\\/]references|file:\/\/\/)/i,
    scope: "all",
  },
  {
    id: "rulebook_filename",
    label: "third-party rulebook or card-scan path",
    regex: /\b(?:FiTGUpdated|Galactic_Guide|official-cards\/|Mission_5[3-9]|Mission_6[0-7]|Action_[6-9][0-9])\b/i,
    scope: "all",
  },
  {
    id: "card_number_citation",
    label: "third-party source card number citation",
    regex: /#(?:33|53|68)\s*[–-]\s*#?(?:52|67|97)\b/,
    scope: "all",
  },
  {
    id: "campaign_coupling_in_engine",
    label: "campaign-specific coupling in engine/schemas/examples",
    regex: /\bfreehold\s+protocol\b/i,
    scope: "engine_only",
  },
];

// Narrow per-file pattern allowlist ONLY for explicit legal/policy disclaimers.
// Never exempts docs/ADR/0003-*.md or docs/plans/*.md.
const POLICY_DOC_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  "docs/CLEAN_ROOM_AND_LEGAL.md": [
    "third_party_title",
    "third_party_publisher_ah",
    "third_party_publisher_hasbro",
    "hashed_denylist",
  ],
  "docs/ADR/0001-clean-room-separation.md": ["hashed_denylist"],
  "docs/DATA_CONTRACT.md": ["hashed_denylist"],
  "CONTRIBUTING.md": ["third_party_title", "hashed_denylist"],
};

const EXECUTABLE_JSON_KEYS = new Set(["eval", "script", "code", "function", "js", "ts", "handlerCode"]);
const EXECUTABLE_JSON_VALUE_RE = /\b(?:function\s*\(|require\s*\(|import\s*\(|eval\s*\(|new\s+Function\s*\()|=>\s*\{/;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function loadHashedDenylist(rootDir: string): HashedDenylist {
  const denylistPath = path.resolve(rootDir, "scripts", "clean-room-denylist.json");
  if (!existsSync(denylistPath)) {
    throw new Error(`Missing mandatory hashed denylist: ${denylistPath}`);
  }
  const parsed = JSON.parse(readFileSync(denylistPath, "utf8")) as HashedDenylist;
  if (
    parsed.version !== 1 ||
    parsed.algorithm !== "sha256" ||
    !Array.isArray(parsed.singleWordHashes) ||
    !Array.isArray(parsed.multiWordHashes) ||
    parsed.singleWordHashes.length === 0 ||
    parsed.multiWordHashes.length === 0
  ) {
    throw new Error("Invalid or empty clean-room hashed denylist.");
  }
  return parsed;
}

function isBenignMissionCodeProperty(key: string, child: unknown): boolean {
  if (key !== "code") {
    return false;
  }
  if (typeof child === "string" && /^[A-Z]$/.test(child)) {
    return true;
  }
  if (
    child !== null &&
    typeof child === "object" &&
    !Array.isArray(child) &&
    (child as Record<string, unknown>)["$ref"] ===
      "https://github.com/sachamm/starcell-engine/schemas/common.schema.json#/$defs/MissionCode"
  ) {
    return true;
  }
  return false;
}

function inspectJsonValues(
  value: unknown,
  jsonPath: string,
  findings: string[],
  relPath: string,
  isEngineArea: boolean,
  allowlist: ReadonlySet<string>,
  denylist: HashedDenylist,
  singleSet: ReadonlySet<string>,
  multiSet: ReadonlySet<string>,
  matchedHashes: Set<string>,
): void {
  if (typeof value === "string") {
    if (EXECUTABLE_JSON_VALUE_RE.test(value)) {
      findings.push(`${relPath} (${jsonPath}): suspicious executable JS/TS snippet inside JSON value`);
    }
    // Also scan decoded JSON string values for path/IP patterns & hashed denylist (catches \uXXXX / \\ escapes).
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.scope === "engine_only" && !isEngineArea) {
        continue;
      }
      if (allowlist.has(rule.id)) {
        continue;
      }
      if (rule.regex.test(value)) {
        findings.push(`${relPath} (${jsonPath}): decoded JSON string matched forbidden pattern (${rule.label})`);
      }
    }
    if (!allowlist.has("hashed_denylist")) {
      scanTextWithHashedDenylist(
        `${relPath} (${jsonPath})`,
        value,
        denylist,
        singleSet,
        multiSet,
        matchedHashes,
        findings,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      inspectJsonValues(
        value[i],
        `${jsonPath}[${i}]`,
        findings,
        relPath,
        isEngineArea,
        allowlist,
        denylist,
        singleSet,
        multiSet,
        matchedHashes,
      );
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (EXECUTABLE_JSON_KEYS.has(key) && !isBenignMissionCodeProperty(key, child)) {
        findings.push(`${relPath} (${jsonPath}.${key}): forbidden executable key "${key}" inside JSON`);
      }
      inspectJsonValues(
        child,
        `${jsonPath}.${key}`,
        findings,
        relPath,
        isEngineArea,
        allowlist,
        denylist,
        singleSet,
        multiSet,
        matchedHashes,
      );
    }
  }
}

function scanTextWithHashedDenylist(
  label: string,
  text: string,
  denylist: HashedDenylist,
  singleSet: ReadonlySet<string>,
  multiSet: ReadonlySet<string>,
  matchedHashes: Set<string>,
  findings: string[],
): void {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  for (let i = 0; i < tokens.length; i += 1) {
    const w1 = tokens[i]!;
    const h1 = sha256Hex(w1);
    if (singleSet.has(h1) && !matchedHashes.has(h1)) {
      matchedHashes.add(h1);
      findings.push(`${label}: matched hashed clean-room denylist entry (${h1.slice(0, 12)}…)`);
    }

    let phrase = w1;
    const maxLen = Math.min(denylist.maxPhraseWords, tokens.length - i);
    for (let len = 2; len <= maxLen; len += 1) {
      phrase = `${phrase} ${tokens[i + len - 1]!}`;
      const hm = sha256Hex(phrase);
      if (multiSet.has(hm) && !matchedHashes.has(hm)) {
        matchedHashes.add(hm);
        findings.push(`${label}: matched hashed clean-room denylist phrase (${hm.slice(0, 12)}…)`);
      }
    }
  }
}

export function scanContentForCleanRoomViolations(
  relPath: string,
  content: string,
  denylist: HashedDenylist,
): string[] {
  const findings: string[] = [];
  const normalizedPath = relPath.replaceAll("\\", "/");
  const allowlist = new Set(POLICY_DOC_ALLOWLIST[normalizedPath] ?? []);
  const isEngineArea =
    normalizedPath.startsWith("engine/") ||
    normalizedPath.startsWith("schemas/") ||
    normalizedPath.startsWith("examples/");

  // Skip self-scanning the scanner's own regex definitions for pattern literals
  const isScannerSelf = normalizedPath === "scripts/check-clean-room.ts";

  if (!isScannerSelf) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.scope === "engine_only" && !isEngineArea) {
        continue;
      }
      if (allowlist.has(rule.id)) {
        continue;
      }
      if (rule.regex.test(content)) {
        findings.push(`${normalizedPath}: matched forbidden pattern (${rule.label})`);
      }
    }
  }

  // Hashed denylist check (single-word and multi-word sliding windows)
  const singleSet = new Set(denylist.singleWordHashes);
  const multiSet = new Set(denylist.multiWordHashes);
  const matchedHashes = new Set<string>();
  if (!allowlist.has("hashed_denylist") && !isScannerSelf) {
    scanTextWithHashedDenylist(
      normalizedPath,
      content,
      denylist,
      singleSet,
      multiSet,
      matchedHashes,
      findings,
    );
  }

  // Decoded JSON string & executable JSON check (for data/schema/fixture JSON)
  if (
    normalizedPath.endsWith(".json") &&
    normalizedPath !== "package.json" &&
    normalizedPath !== "package-lock.json"
  ) {
    try {
      const parsed: unknown = JSON.parse(content);
      inspectJsonValues(
        parsed,
        "$",
        findings,
        normalizedPath,
        isEngineArea,
        allowlist,
        denylist,
        singleSet,
        multiSet,
        matchedHashes,
      );
    } catch {
      findings.push(`${normalizedPath}: invalid JSON file`);
    }
  }

  return findings;
}

const BINARY_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".tif",
  ".tiff",
  ".pdf",
  ".mp3",
  ".wav",
  ".ogg",
  ".mp4",
  ".webm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".zip",
  ".tar",
  ".gz",
  ".vmod",
]);

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "test-results",
  "playwright-report",
]);

function collectFilesInDir(rootDir: string, dirRel: string, out: string[]): void {
  const absDir = dirRel === "." ? path.resolve(rootDir) : path.resolve(rootDir, dirRel);
  if (!existsSync(absDir)) {
    return;
  }
  const stat = lstatSync(absDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(absDir)) {
    if (IGNORED_SCAN_DIRS.has(entry)) {
      continue;
    }
    const childRel = dirRel === "." ? entry : `${dirRel}/${entry}`;
    const childAbs = path.resolve(rootDir, childRel);
    const childStat = lstatSync(childAbs);
    if (childStat.isSymbolicLink()) {
      continue;
    }
    if (childStat.isDirectory()) {
      collectFilesInDir(rootDir, childRel, out);
    } else if (childStat.isFile()) {
      out.push(childRel);
    }
  }
}

function getTrackedFiles(rootDir: string): string[] {
  const stdout = execFileSync("git", ["ls-files", "-z"], {
    cwd: rootDir,
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

export function runCleanRoomCheck(rootDir: string): { readonly scannedCount: number; readonly findings: readonly string[] } {
  const denylist = loadHashedDenylist(rootDir);
  const trackedFiles = getTrackedFiles(rootDir);
  const trackedSet = new Set(trackedFiles.map((f) => f.replaceAll("\\", "/")));
  const findings: string[] = [];

  for (const rel of trackedFiles) {
    const abs = path.resolve(rootDir, rel);
    if (!existsSync(abs)) {
      continue;
    }
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }

    const buf = readFileSync(abs);
    if (buf.includes(0)) {
      findings.push(`${rel}: unexpected tracked binary file (NUL bytes detected)`);
      continue;
    }

    const content = buf.toString("utf8");
    findings.push(...scanContentForCleanRoomViolations(rel, content, denylist));
  }

  // Also scan untracked binary/media assets across the entire repo (excluding ignored build/report dirs).
  const repoScanFiles: string[] = [];
  collectFilesInDir(rootDir, ".", repoScanFiles);
  let untrackedScanned = 0;
  for (const rel of repoScanFiles) {
    const normalized = rel.replaceAll("\\", "/");
    if (trackedSet.has(normalized)) {
      continue;
    }
    untrackedScanned += 1;
    const abs = path.resolve(rootDir, normalized);
    const ext = path.extname(normalized).toLowerCase();
    const buf = readFileSync(abs);
    if (buf.includes(0) || BINARY_MEDIA_EXTENSIONS.has(ext)) {
      findings.push(`${normalized}: unexpected untracked binary/media asset`);
    }
  }

  return { scannedCount: trackedFiles.length + untrackedScanned, findings };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { scannedCount, findings } = runCleanRoomCheck(process.cwd());
  if (findings.length > 0) {
    console.error("Clean-room check FAILED:");
    for (const finding of findings) {
      console.error(`  - ${finding}`);
    }
    process.exit(1);
  }
  console.log(`Clean-room check OK (scanned ${scannedCount} git-tracked files + hashed denylist).`);
}
