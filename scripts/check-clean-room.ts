import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Automated dual-mode clean-room guard (`--mode engine | campaign`, `--target <dir>`).
 * Uses exact normalized repo-relative path-scoped allowlists (zero wildcards).
 *
 * Scans tracked/workspace files enforcing:
 * - Zero third-party game titles, trademarks, or setting identifiers (plaintext + hashed denylist)
 * - Zero local filesystem paths, third-party rulebook filenames, or source card-number citations
 * - Zero executable JS/TS snippets inside JSON files
 * - Zero unexpected binary files
 * - In `--mode engine`: zero campaign-specific coupling in engine/schemas/examples/tests/scripts/normative specs
 * - In `--mode campaign`: strictly allowlists `docs/CLEAN_ROOM_AND_LEGAL.md` and `CONTRIBUTING.md`,
 *   exempting the target pack's own manifest `id` and `name`.
 */

export type CleanRoomMode = "engine" | "campaign";

export interface HashedDenylist {
  readonly version: number;
  readonly algorithm: "sha256";
  readonly normalization: string;
  readonly singleWordHashes: readonly string[];
  readonly multiWordHashes: readonly string[];
  readonly maxPhraseWords: number;
}

export interface CleanRoomScanOptions {
  readonly mode?: CleanRoomMode;
  readonly exemptPackTokens?: readonly string[];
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

/**
 * Exact normalized repo-relative path-scoped allowlists (ZERO wildcards).
 * Sibling filenames (e.g. `README.md.bak`) and nested paths (e.g. `sub/README.md`) are NEVER exempted.
 */
export const ENGINE_MODE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  "README.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "AGENTS.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "CONTRIBUTING.md": ["third_party_title", "hashed_denylist", "campaign_coupling_in_engine"],
  "docs/ARCHITECTURE.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "docs/DATA_CONTRACT.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "docs/IMPLEMENTATION_PLAN.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "docs/CLEAN_ROOM_AND_LEGAL.md": [
    "third_party_title",
    "third_party_publisher_ah",
    "third_party_publisher_hasbro",
    "hashed_denylist",
    "campaign_coupling_in_engine",
  ],
  "docs/ADR/0001-clean-room-separation.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "docs/ADR/0002-typescript-web-pvp-ready-stack.md": ["hashed_denylist", "campaign_coupling_in_engine"],
  "docs/ADR/0003-phase1-star-system-vertical-slice.md": ["hashed_denylist"],
  "docs/ADR/0004-phase2-schema-v020-agent-v2-and-tiers.md": ["hashed_denylist"],
};

export const CAMPAIGN_MODE_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  "docs/CLEAN_ROOM_AND_LEGAL.md": [
    "third_party_title",
    "third_party_subtitle",
    "third_party_franchise",
    "third_party_publisher_ah",
    "third_party_publisher_hasbro",
    "hashed_denylist",
  ],
  "CONTRIBUTING.md": [
    "third_party_title",
    "third_party_subtitle",
    "third_party_franchise",
    "third_party_publisher_ah",
    "third_party_publisher_hasbro",
    "hashed_denylist",
  ],
};

const EXECUTABLE_JSON_KEYS = new Set(["eval", "script", "code", "function", "js", "ts", "handlerCode"]);
const EXECUTABLE_JSON_VALUE_RE = /\b(?:function\s*\(|require\s*\(|import\s*\(|eval\s*\(|new\s+Function\s*\()|=>\s*\{/;

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeRelPath(relPath: string): string {
  const forward = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  return forward;
}

export function loadHashedDenylist(rootDir?: string, options?: { readonly ignoreTargetDenylist?: boolean }): HashedDenylist {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(rootDir !== undefined && options?.ignoreTargetDenylist !== true
      ? [path.resolve(rootDir, "scripts", "clean-room-denylist.json")]
      : []),
    path.resolve(scriptDir, "clean-room-denylist.json"),
    path.resolve(scriptDir, "..", "..", "scripts", "clean-room-denylist.json"),
  ];
  const denylistPath = candidates.find((p) => existsSync(p));
  if (denylistPath === undefined) {
    throw new Error(`Missing mandatory hashed denylist (searched: ${candidates.join(", ")})`);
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

function buildExemptHashes(exemptPackTokens: readonly string[] | undefined): ReadonlySet<string> {
  const set = new Set<string>();
  if (exemptPackTokens === undefined) {
    return set;
  }
  for (const raw of exemptPackTokens) {
    // Only exempt the complete normalized manifest id/name phrase (never split multi-word names
    // into globally exempted constituent words).
    const normalized = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    if (normalized.length > 0) {
      set.add(sha256Hex(normalized));
    }
  }
  return set;
}

function inspectJsonValues(
  value: unknown,
  jsonPath: string,
  findings: string[],
  relPath: string,
  mode: CleanRoomMode,
  isEngineArea: boolean,
  allowlist: ReadonlySet<string>,
  denylist: HashedDenylist,
  singleSet: ReadonlySet<string>,
  multiSet: ReadonlySet<string>,
  exemptHashes: ReadonlySet<string>,
  matchedHashes: Set<string>,
): void {
  if (typeof value === "string") {
    if (EXECUTABLE_JSON_VALUE_RE.test(value)) {
      findings.push(`${relPath} (${jsonPath}): suspicious executable JS/TS snippet inside JSON value`);
    }
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.scope === "engine_only" && (mode !== "engine" || !isEngineArea)) {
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
        exemptHashes,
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
        mode,
        isEngineArea,
        allowlist,
        denylist,
        singleSet,
        multiSet,
        exemptHashes,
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
        mode,
        isEngineArea,
        allowlist,
        denylist,
        singleSet,
        multiSet,
        exemptHashes,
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
  exemptHashes: ReadonlySet<string>,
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
    if (singleSet.has(h1) && !exemptHashes.has(h1) && !matchedHashes.has(h1)) {
      matchedHashes.add(h1);
      findings.push(`${label}: matched hashed clean-room denylist entry (${h1.slice(0, 12)}…)`);
    }

    let phrase = w1;
    const maxLen = Math.min(denylist.maxPhraseWords, tokens.length - i);
    for (let len = 2; len <= maxLen; len += 1) {
      phrase = `${phrase} ${tokens[i + len - 1]!}`;
      const hm = sha256Hex(phrase);
      if (multiSet.has(hm) && !exemptHashes.has(hm) && !matchedHashes.has(hm)) {
        matchedHashes.add(hm);
        findings.push(`${label}: matched hashed clean-room denylist phrase (${hm.slice(0, 12)}…)`);
      }
    }
  }
}

function getAllowlistForPath(normalizedPath: string, mode: CleanRoomMode): ReadonlySet<string> {
  const table = mode === "campaign" ? CAMPAIGN_MODE_ALLOWLIST : ENGINE_MODE_ALLOWLIST;
  // Strictly exact own-property lookup (zero wildcards, zero prototype fallback)
  if (Object.prototype.hasOwnProperty.call(table, normalizedPath)) {
    return new Set(table[normalizedPath]);
  }
  return new Set();
}

export function scanContentForCleanRoomViolations(
  relPath: string,
  content: string,
  denylist: HashedDenylist,
  options: CleanRoomScanOptions = {},
): string[] {
  const mode: CleanRoomMode = options.mode ?? "engine";
  const findings: string[] = [];
  const normalizedPath = normalizeRelPath(relPath);
  const allowlist = getAllowlistForPath(normalizedPath, mode);
  const isEngineArea =
    mode === "engine" &&
    (normalizedPath.startsWith("engine/") ||
      normalizedPath.startsWith("schemas/") ||
      normalizedPath.startsWith("examples/") ||
      normalizedPath.startsWith("tests/") ||
      normalizedPath.startsWith("scripts/") ||
      (normalizedPath.startsWith("docs/") && !allowlist.has("campaign_coupling_in_engine")));

  const isScannerSelf = mode === "engine" && normalizedPath === "scripts/check-clean-room.ts";

  if (!isScannerSelf) {
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.scope === "engine_only" && (mode !== "engine" || !isEngineArea)) {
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

  const singleSet = new Set(denylist.singleWordHashes);
  const multiSet = new Set(denylist.multiWordHashes);
  const exemptHashes = buildExemptHashes(options.exemptPackTokens);
  const matchedHashes = new Set<string>();
  if (!allowlist.has("hashed_denylist") && !isScannerSelf) {
    scanTextWithHashedDenylist(
      normalizedPath,
      content,
      denylist,
      singleSet,
      multiSet,
      exemptHashes,
      matchedHashes,
      findings,
    );
  }

  const lowerNormalizedPath = normalizedPath.toLowerCase();
  if (
    lowerNormalizedPath.endsWith(".json") &&
    lowerNormalizedPath !== "package.json" &&
    lowerNormalizedPath !== "package-lock.json" &&
    lowerNormalizedPath !== "desktop/package-lock.json"
  ) {
    try {
      const parsed: unknown = JSON.parse(content);
      inspectJsonValues(
        parsed,
        "$",
        findings,
        normalizedPath,
        mode,
        isEngineArea,
        allowlist,
        denylist,
        singleSet,
        multiSet,
        exemptHashes,
        matchedHashes,
      );
    } catch {
      findings.push(`${normalizedPath}: invalid JSON file`);
    }
  }

  return findings;
}

// Reviewed original engine artwork and score only. An edited file, renamed copy
// or external campaign with the same paths must still fail the binary guard.
const engineMedia = new Map([
  ["engine/ui/media/hegemony-crew.webp", "4b7a1ef42c0f2d8e5a7bee885eeb1dde35b6335b46bebf7128840779122348dd"],
  ["engine/ui/media/insurgent-crew.webp", "51cbed981cf07b947f1dc9bb5f133334433318b24730d18e1c2274ece6183a2b"],
  ["engine/ui/media/night-signal.mp3", "077af6383da11f48b12999dcee09bb19ee5a7584b5dd377971b1f128713d426f"],
  ["engine/ui/media/operations.webp", "a6274e494d58606d3c4d7b7b3d8e119fdd310f32bff137e7429e8fefaa71adf6"],
  ["engine/ui/media/outer-patrol.mp3", "498c884158a8fc6793fccc0d8cc5659f75d475ffa189a047d218072dcca49fc3"],
  ["engine/ui/media/dust.webp", "a5635b84c5acf369a04e078d25ad603fbc756c3700b8f4e6707f860f463ea348"],
  ["engine/ui/media/first-light.mp3", "d96470125f391b82b74fdfa0abe61bcfe79d64e31efacdd0bffd1aa4bd86c6d1"],
  ["engine/ui/media/horizon.webp", "857b3486b76723bb8c3464e356c7514fe54d746d74bb7f34632b8706ac243e38"],
  ["engine/ui/media/terrain.webp", "3dcf2ff00bff88361c4a012bf5fc92ab4b82e9799bcadb8dda11cef2a08fbe84"],
]);

function approvedEngineMedia(mode: CleanRoomMode, file: string, contents: Buffer): boolean {
  return mode === "engine" && engineMedia.has(file) &&
    engineMedia.get(file) === createHash("sha256").update(contents).digest("hex");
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

function getTrackedFilesOrWalk(rootDir: string): { readonly files: string[]; readonly fromGit: boolean } {
  try {
    const stdout = execFileSync("git", ["ls-files", "-z"], {
      cwd: rootDir,
      encoding: "buffer",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files = stdout
      .toString("utf8")
      .split("\0")
      .filter((entry) => entry.length > 0);
    if (files.length > 0) {
      return { files, fromGit: true };
    }
  } catch {
    // Non-git target directory: fall back to deterministic recursive walk
  }
  const walked: string[] = [];
  collectFilesInDir(rootDir, ".", walked);
  return { files: walked.sort(), fromGit: false };
}

function readCampaignManifestExemptions(rootDir: string): string[] {
  const manifestPath = path.resolve(rootDir, "campaign.json");
  if (!existsSync(manifestPath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      readonly id?: unknown;
      readonly name?: unknown;
    };
    const tokens: string[] = [];
    if (typeof parsed.id === "string" && parsed.id.length > 0) {
      tokens.push(parsed.id);
    }
    if (typeof parsed.name === "string" && parsed.name.length > 0) {
      tokens.push(parsed.name);
    }
    return tokens;
  } catch {
    return [];
  }
}

export function runCleanRoomCheck(
  rootDir: string,
  options: { readonly mode?: CleanRoomMode; readonly denylist?: HashedDenylist } = {},
): { readonly scannedCount: number; readonly findings: readonly string[] } {
  const mode: CleanRoomMode = options.mode ?? "engine";
  if (!existsSync(rootDir) || !lstatSync(rootDir).isDirectory()) {
    return {
      scannedCount: 0,
      findings: [`Target directory does not exist or is not a directory: ${rootDir}`],
    };
  }
  // In campaign mode, ALWAYS load the trusted engine-owned denylist (never allow target to override it).
  const denylist =
    options.denylist ??
    loadHashedDenylist(rootDir, { ignoreTargetDenylist: mode === "campaign" });
  const exemptPackTokens = mode === "campaign" ? readCampaignManifestExemptions(rootDir) : [];
  const { files: trackedFiles, fromGit } = getTrackedFilesOrWalk(rootDir);
  const trackedSet = new Set(trackedFiles.map((f) => normalizeRelPath(f)));
  const findings: string[] = [];

  for (const rel of trackedFiles) {
    const normalized = normalizeRelPath(rel);
    const abs = path.resolve(rootDir, normalized);
    if (!existsSync(abs)) {
      continue;
    }
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }

    const buf = readFileSync(abs);
    if (approvedEngineMedia(mode, normalized, buf)) continue;
    if (mode === "engine" && engineMedia.has(normalized)) {
      findings.push(`${normalized}: content does not match the approved media digest`);
      continue;
    }
    if (buf.includes(0)) {
      findings.push(`${normalized}: unexpected tracked binary file (NUL bytes detected)`);
      continue;
    }

    const content = buf.toString("utf8");
    findings.push(
      ...scanContentForCleanRoomViolations(normalized, content, denylist, {
        mode,
        exemptPackTokens,
      }),
    );
  }

  let untrackedScanned = 0;
  if (fromGit) {
    const repoScanFiles: string[] = [];
    collectFilesInDir(rootDir, ".", repoScanFiles);
    for (const rel of repoScanFiles) {
      const normalized = normalizeRelPath(rel);
      if (trackedSet.has(normalized)) {
        continue;
      }
      untrackedScanned += 1;
      const abs = path.resolve(rootDir, normalized);
      const ext = path.extname(normalized).toLowerCase();
      const buf = readFileSync(abs);
      if (approvedEngineMedia(mode, normalized, buf)) continue;
      if (buf.includes(0) || BINARY_MEDIA_EXTENSIONS.has(ext)) {
        findings.push(`${normalized}: unexpected untracked binary/media asset`);
        continue;
      }
      // Run full content scan on eligible untracked text files as well (prevents unstaged IP leaks)
      const content = buf.toString("utf8");
      findings.push(
        ...scanContentForCleanRoomViolations(normalized, content, denylist, {
          mode,
          exemptPackTokens,
        }),
      );
    }
  }

  return { scannedCount: trackedFiles.length + untrackedScanned, findings };
}

function parseCliArgs(argv: readonly string[]): { readonly mode: CleanRoomMode; readonly target: string } {
  let mode: CleanRoomMode = "engine";
  let target = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--mode") {
      const val = argv[i + 1];
      if (val !== "engine" && val !== "campaign") {
        throw new Error(`Invalid or missing --mode "${String(val)}". Expected "engine" or "campaign".`);
      }
      mode = val;
      i += 1;
    } else if (arg === "--target") {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        throw new Error("Missing value for --target.");
      }
      target = path.resolve(val);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}".`);
    }
  }
  return { mode, target };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { mode, target } = parseCliArgs(process.argv.slice(2));
  const { scannedCount, findings } = runCleanRoomCheck(target, { mode });
  if (findings.length > 0) {
    console.error(`Clean-room check FAILED (mode=${mode}, target=${target}):`);
    for (const finding of findings) {
      console.error(`  - ${finding}`);
    }
    process.exit(1);
  }
  console.log(
    `Clean-room check OK (mode=${mode}, scanned ${scannedCount} files + hashed denylist).`,
  );
}
