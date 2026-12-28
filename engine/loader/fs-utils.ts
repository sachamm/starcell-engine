import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { isSafeCampaignRelativePath } from "./validate.js";

/**
 * Node-only safe filesystem helpers for campaign pack discovery.
 * Enforces path containment, symlink rejection, and deterministic ASCII ordering.
 */

export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isContainedRelativePath(rootDir: string, relPath: string): boolean {
  if (!isSafeCampaignRelativePath(relPath)) {
    return false;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/**
 * Resolves `relPath` inside `rootDir` while rejecting any symbolic link along the
 * traversed segments and verifying realpath containment.
 */
export function resolveContainedNoSymlinks(
  rootDir: string,
  relPath: string,
): { readonly ok: true; readonly absPath: string } | { readonly ok: false; readonly error: string } {
  if (!isContainedRelativePath(rootDir, relPath)) {
    return {
      ok: false,
      error: `"${relPath}" must be a safe, forward-slash relative path inside the campaign root.`,
    };
  }

  const resolvedRoot = path.resolve(rootDir);
  if (!existsSync(resolvedRoot)) {
    return { ok: false, error: `Campaign root does not exist: ${resolvedRoot}` };
  }
  if (lstatSync(resolvedRoot).isSymbolicLink()) {
    return { ok: false, error: `Campaign root must not be a symbolic link: ${resolvedRoot}` };
  }

  const realRoot = realpathSync(resolvedRoot);
  const segments = relPath.split("/");
  let current = resolvedRoot;

  for (const seg of segments) {
    current = path.join(current, seg);
    if (!existsSync(current)) {
      return { ok: false, error: `Path does not exist: ${relPath}` };
    }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      return { ok: false, error: `Symbolic links are not permitted in campaign packs: ${relPath}` };
    }
  }

  const realTarget = realpathSync(current);
  const relativeReal = path.relative(realRoot, realTarget);
  if (
    relativeReal === "" ||
    relativeReal === ".." ||
    relativeReal.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeReal)
  ) {
    return { ok: false, error: `Resolved path escapes campaign root: ${relPath}` };
  }

  return { ok: true, absPath: current };
}

/**
 * Discovers all `.json` files under `relPath` (either a single JSON file or a directory tree),
 * rejecting any symbolic link and returning absolute paths sorted in deterministic ASCII order.
 */
export function discoverJsonFilesDeterministic(
  rootDir: string,
  relPath: string,
): { readonly ok: true; readonly files: readonly string[] } | { readonly ok: false; readonly error: string } {
  const resolved = resolveContainedNoSymlinks(rootDir, relPath);
  if (!resolved.ok) {
    return resolved;
  }

  const stat = lstatSync(resolved.absPath);
  if (stat.isFile()) {
    if (!resolved.absPath.endsWith(".json")) {
      return { ok: false, error: `Expected a .json file at "${relPath}".` };
    }
    return { ok: true, files: [resolved.absPath] };
  }

  if (!stat.isDirectory()) {
    return { ok: false, error: `Path "${relPath}" is neither a file nor a directory.` };
  }

  const discovered: { readonly relPath: string; readonly absPath: string }[] = [];
  const walk = (dirAbs: string, dirRel: string): string | null => {
    const entries = readdirSync(dirAbs).sort(compareAscii);
    for (const entry of entries) {
      const childAbs = path.join(dirAbs, entry);
      const childRel = `${dirRel}/${entry}`;
      const childStat = lstatSync(childAbs);
      if (childStat.isSymbolicLink()) {
        return `Symbolic links are not permitted in campaign packs: ${childRel}`;
      }
      if (childStat.isDirectory()) {
        const nestedErr = walk(childAbs, childRel);
        if (nestedErr !== null) {
          return nestedErr;
        }
      } else if (childStat.isFile() && entry.endsWith(".json")) {
        discovered.push({ relPath: childRel, absPath: childAbs });
      }
    }
    return null;
  };

  const err = walk(resolved.absPath, relPath);
  if (err !== null) {
    return { ok: false, error: err };
  }

  // L-P2-6: Sort strictly by normalized forward-slash campaign-relative paths
  // so Windows (\) and POSIX (/) produce identical merge order and fingerprints.
  discovered.sort((a, b) => compareAscii(a.relPath, b.relPath));
  if (discovered.length === 0) {
    return { ok: false, error: `No .json files found under "${relPath}".` };
  }
  return { ok: true, files: discovered.map((entry) => entry.absPath) };
}

export function readJsonFileSafe(
  absPath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly error: string } {
  let raw: string;
  try {
    raw = readFileSync(absPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Could not read ${absPath}: ${message}` };
  }
  try {
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid JSON in ${absPath}: ${message}` };
  }
}
