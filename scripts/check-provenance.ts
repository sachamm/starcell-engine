import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverJsonFilesDeterministic, readJsonFileSafe } from "../engine/loader/fs-utils.js";
import { loadManifestFromDirNode } from "../engine/loader/node.js";

/**
 * Machine-verified asset provenance CLI (`--target <dir>`, optional `--check-orphans`).
 * Enforces:
 * - 1:1 bijection between `assets/` files (excluding `assets/SOURCES.md`, `README.md`, `.gitkeep` —
 *   explicitly INCLUDING `assets/ui/theme-tokens.json`) and markdown table rows in `assets/SOURCES.md`
 * - Strict SPDX license allowlist: `Original (MIT)`, `MIT`, `CC0-1.0`, `CC-BY-4.0`
 * - Optional `--check-orphans`: verifies every asset is referenced in campaign JSON discovered via `campaign.json` manifest paths (or `data/` when no `campaign.json` is present)
 */

export const ALLOWED_PROVENANCE_LICENSES = new Set([
  "Original (MIT)",
  "MIT",
  "CC0-1.0",
  "CC-BY-4.0",
]);

export interface ProvenanceRow {
  readonly filePath: string;
  readonly author: string;
  readonly license: string;
  readonly notes: string;
}

export interface ProvenanceCheckResult {
  readonly ok: boolean;
  readonly assetCount: number;
  readonly rowCount: number;
  readonly errors: readonly string[];
}

export function parseSourcesMarkdown(markdown: string): {
  readonly rows: readonly ProvenanceRow[];
  readonly parseErrors: readonly string[];
} {
  const rows: ProvenanceRow[] = [];
  const parseErrors: string[] = [];
  const lines = markdown.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("|")) {
      continue;
    }
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cells.length < 4) {
      continue;
    }
    // Skip header and separator rows
    if (/^file\s+path$/i.test(cells[0]!) || /^-+$/.test(cells[0]!.replaceAll(":", ""))) {
      continue;
    }

    const rawPath = cells[0]!.replace(/^`+|`+$/g, "").trim().replaceAll("\\", "/");
    const author = cells[1]!;
    const license = cells[2]!;
    const notes = cells[3]!;

    if (rawPath.length === 0) {
      parseErrors.push(`assets/SOURCES.md line ${i + 1}: empty File Path column.`);
      continue;
    }
    rows.push({ filePath: rawPath, author, license, notes });
  }

  return { rows, parseErrors };
}

function collectAssetFiles(
  dirPath: string,
  rootDir: string,
  out: string[],
  errors: string[],
): void {
  if (!existsSync(dirPath)) {
    return;
  }
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    const rel = path.relative(rootDir, dirPath).replaceAll("\\", "/") || ".";
    errors.push(`Symbolic link is forbidden under assets/: "${rel}".`);
    return;
  }
  if (!stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(dirPath)) {
    const abs = path.join(dirPath, entry);
    const childStat = lstatSync(abs);
    if (childStat.isSymbolicLink()) {
      const rel = path.relative(rootDir, abs).replaceAll("\\", "/");
      errors.push(`Symbolic link is forbidden under assets/: "${rel}".`);
      continue;
    }
    if (childStat.isDirectory()) {
      collectAssetFiles(abs, rootDir, out, errors);
    } else if (childStat.isFile()) {
      const rel = path.relative(rootDir, abs).replaceAll("\\", "/");
      const base = path.basename(rel);
      if (rel === "assets/SOURCES.md" || base === "README.md" || base === ".gitkeep") {
        continue;
      }
      out.push(rel);
    }
  }
}

function collectJsonStringRefs(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "");
    out.add(normalized);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonStringRefs(item, out);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      collectJsonStringRefs(child, out);
    }
  }
}

function collectJsonRefsFromDir(dirPath: string, out: Set<string>, errors: string[]): void {
  if (!existsSync(dirPath)) {
    return;
  }
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    errors.push(`Symbolic link is forbidden while checking orphans: "${dirPath}".`);
    return;
  }
  if (!stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(dirPath)) {
    const abs = path.join(dirPath, entry);
    const childStat = lstatSync(abs);
    if (childStat.isSymbolicLink()) {
      errors.push(`Symbolic link is forbidden while checking orphans: "${abs}".`);
      continue;
    }
    if (childStat.isDirectory()) {
      collectJsonRefsFromDir(abs, out, errors);
    } else if (childStat.isFile() && entry.toLowerCase().endsWith(".json")) {
      try {
        collectJsonStringRefs(JSON.parse(readFileSync(abs, "utf8")), out);
      } catch {
        errors.push(`Failed to parse JSON while checking orphans: ${abs}`);
      }
    }
  }
}

export function runProvenanceCheck(
  targetDir: string,
  options: { readonly checkOrphans?: boolean } = {},
): ProvenanceCheckResult {
  const absTarget = path.resolve(targetDir);
  const assetsDir = path.join(absTarget, "assets");
  const sourcesPath = path.join(assetsDir, "SOURCES.md");
  const errors: string[] = [];

  if (!existsSync(absTarget)) {
    return {
      ok: false,
      assetCount: 0,
      rowCount: 0,
      errors: [`Target directory does not exist: ${absTarget}`],
    };
  }
  if (lstatSync(absTarget).isSymbolicLink()) {
    return {
      ok: false,
      assetCount: 0,
      rowCount: 0,
      errors: [`Target path must not be a symbolic link: ${absTarget}`],
    };
  }

  if (!existsSync(assetsDir)) {
    return {
      ok: false,
      assetCount: 0,
      rowCount: 0,
      errors: [`Missing assets directory: ${assetsDir}`],
    };
  }
  if (lstatSync(assetsDir).isSymbolicLink()) {
    return {
      ok: false,
      assetCount: 0,
      rowCount: 0,
      errors: [`Symbolic link is forbidden for assets directory: ${assetsDir}`],
    };
  }
  if (!existsSync(sourcesPath)) {
    return {
      ok: false,
      assetCount: 0,
      rowCount: 0,
      errors: [`Missing provenance log: ${sourcesPath}`],
    };
  }
  if (lstatSync(sourcesPath).isSymbolicLink()) {
    return {
      ok: false,
      assetCount: 0,
      rowCount: 0,
      errors: [`Symbolic link is forbidden for provenance log: ${sourcesPath}`],
    };
  }

  const assetFiles: string[] = [];
  collectAssetFiles(assetsDir, absTarget, assetFiles, errors);
  assetFiles.sort();

  const sourcesContent = readFileSync(sourcesPath, "utf8");
  const { rows, parseErrors } = parseSourcesMarkdown(sourcesContent);
  errors.push(...parseErrors);

  const assetSet = new Set(assetFiles);
  const seenRowPaths = new Set<string>();

  for (const row of rows) {
    if (seenRowPaths.has(row.filePath)) {
      errors.push(`assets/SOURCES.md: duplicate entry "${row.filePath}".`);
    }
    seenRowPaths.add(row.filePath);

    if (!assetSet.has(row.filePath)) {
      errors.push(`assets/SOURCES.md: entry "${row.filePath}" does not exist on disk.`);
    }
    if (!ALLOWED_PROVENANCE_LICENSES.has(row.license)) {
      errors.push(
        `assets/SOURCES.md: "${row.filePath}" uses disallowed license "${row.license}" (allowed: ${Array.from(ALLOWED_PROVENANCE_LICENSES).join(", ")}).`,
      );
    }
    if (row.author.length === 0) {
      errors.push(`assets/SOURCES.md: "${row.filePath}" is missing Author / Tool.`);
    }
    if (row.notes.length === 0) {
      errors.push(`assets/SOURCES.md: "${row.filePath}" is missing Provenance / Notes.`);
    }
  }

  for (const asset of assetFiles) {
    if (!seenRowPaths.has(asset)) {
      errors.push(`Untracked asset missing from assets/SOURCES.md: "${asset}".`);
    }
  }

  if (options.checkOrphans === true) {
    const referencedPaths = new Set<string>();
    const manifestPath = path.join(absTarget, "campaign.json");
    if (existsSync(manifestPath)) {
      const manifestRes = loadManifestFromDirNode(absTarget);
      if (!manifestRes.ok) {
        errors.push(...manifestRes.errors);
      } else {
        collectJsonStringRefs(manifestRes.value, referencedPaths);
        for (const [domainKey, relPath] of Object.entries(manifestRes.value.paths)) {
          if (domainKey === "assets" || typeof relPath !== "string") {
            continue;
          }
          const discovered = discoverJsonFilesDeterministic(absTarget, relPath);
          if (!discovered.ok) {
            errors.push(`Orphan check (${domainKey}: ${relPath}): ${discovered.error}`);
            continue;
          }
          for (const file of discovered.files) {
            const parsed = readJsonFileSafe(file);
            if (!parsed.ok) {
              errors.push(parsed.error);
              continue;
            }
            collectJsonStringRefs(parsed.data, referencedPaths);
          }
        }
      }
    } else {
      collectJsonRefsFromDir(path.join(absTarget, "data"), referencedPaths, errors);
    }
    for (const asset of assetFiles) {
      if (!referencedPaths.has(asset)) {
        errors.push(`Orphan asset not referenced by campaign JSON: "${asset}".`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    assetCount: assetFiles.length,
    rowCount: rows.length,
    errors,
  };
}

function parseCliArgs(argv: readonly string[]): { readonly target: string; readonly checkOrphans: boolean } {
  let target = process.cwd();
  let checkOrphans = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--target") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --target.");
      }
      target = path.resolve(next);
      i += 1;
    } else if (arg === "--check-orphans") {
      checkOrphans = true;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}".`);
    }
  }
  return { target, checkOrphans };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { target, checkOrphans } = parseCliArgs(process.argv.slice(2));
  const result = runProvenanceCheck(target, { checkOrphans });
  if (!result.ok) {
    console.error(`Provenance check FAILED (${result.errors.length} errors):`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `Provenance check OK (1:1 bijection verified for ${result.assetCount} assets against assets/SOURCES.md).`,
  );
}
