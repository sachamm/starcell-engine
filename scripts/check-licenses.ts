import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Dependency license compliance verifier for starcell-engine (ADR 0003 D10).
 * Verifies every package entry in `package-lock.json` against the permissive allowlist
 * (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `ISC`) and strictly
 * bans copyleft licenses (`MPL-2.0`, `LGPL*`, `GPL*`, `AGPL*`) and `axe-core`.
 */

export const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "ISC",
]);

const DESKTOP_BUILD_LICENSES = new Set([
  ...ALLOWED_LICENSES, "BlueOak-1.0.0", "Python-2.0", "WTFPL", "CC0-1.0", "Zlib", "Unlicense",
]);

const BANNED_LICENSE_RE = /\b(?:MPL|LGPL|GPL|AGPL)(?:-[0-9.]+(?:-only|-or-later)?)?\b/i;
const BANNED_PACKAGE_NAMES: ReadonlySet<string> = new Set(["axe-core"]);

export interface LicenseViolation {
  readonly packagePath: string;
  readonly license: string;
  readonly reason: string;
}

type SpdxToken =
  | { readonly kind: "lparen" }
  | { readonly kind: "rparen" }
  | { readonly kind: "or" }
  | { readonly kind: "and" }
  | { readonly kind: "id"; readonly value: string };

type SpdxAst =
  | { readonly kind: "id"; readonly value: string }
  | { readonly kind: "or"; readonly left: SpdxAst; readonly right: SpdxAst }
  | { readonly kind: "and"; readonly left: SpdxAst; readonly right: SpdxAst };

const SPDX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*\+?$/;
const LICENSE_REF_RE = /^LicenseRef-[A-Za-z0-9.-]+$/;
const DOCUMENT_LICENSE_REF_RE = /^DocumentRef-[A-Za-z0-9.-]+:LicenseRef-[A-Za-z0-9.-]+$/;

const KNOWN_BANNED_SPDX_IDS: ReadonlySet<string> = new Set([
  "GPL-1.0",
  "GPL-1.0+",
  "GPL-1.0-only",
  "GPL-1.0-or-later",
  "GPL-2.0",
  "GPL-2.0+",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
  "GPL-3.0",
  "GPL-3.0+",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "LGPL-2.0",
  "LGPL-2.0+",
  "LGPL-2.0-only",
  "LGPL-2.0-or-later",
  "LGPL-2.1",
  "LGPL-2.1+",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0",
  "LGPL-3.0+",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "AGPL-1.0",
  "AGPL-1.0-only",
  "AGPL-1.0-or-later",
  "AGPL-3.0",
  "AGPL-3.0+",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "MPL-1.0",
  "MPL-1.1",
  "MPL-2.0",
  "MPL-2.0-no-copyleft-exception",
]);

function isValidSpdxLeafId(id: string): boolean {
  if (id.includes("--") || id.endsWith("-") || id.endsWith(".")) {
    return false;
  }
  // Strict SPDX custom-reference syntax: bare DocumentRef-foo (without :LicenseRef-...) is rejected.
  if (id.startsWith("DocumentRef-")) {
    return DOCUMENT_LICENSE_REF_RE.test(id);
  }
  if (id.startsWith("LicenseRef-")) {
    return LICENSE_REF_RE.test(id);
  }
  if (!SPDX_ID_RE.test(id)) {
    return false;
  }
  // Separate identifier validity from policy matching: only exact recognized SPDX IDs are valid.
  return (
    ALLOWED_LICENSES.has(id) ||
    KNOWN_BANNED_SPDX_IDS.has(id) ||
    KNOWN_OTHER_SPDX_IDS.has(id)
  );
}

const KNOWN_OTHER_SPDX_IDS: ReadonlySet<string> = new Set([
  "CC0-1.0",
  "CC-BY-3.0",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "BlueOak-1.0.0",
  "Unlicense",
  "WTFPL",
  "Zlib",
  "Python-2.0",
  "PSF-2.0",
  "Artistic-2.0",
  "EPL-1.0",
  "EPL-2.0",
  "CDDL-1.0",
  "BSL-1.0",
  "BSD-3-Clause-Clear",
  "Apache-2.0-only",
]);

function tokenizeSpdxExpression(expression: string): SpdxToken[] | null {
  const tokens: SpdxToken[] = [];
  let i = 0;
  const len = expression.length;

  while (i < len) {
    const ch = expression[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i += 1;
      continue;
    }
    const start = i;
    while (i < len && !/\s/.test(expression[i]!) && expression[i] !== "(" && expression[i] !== ")") {
      i += 1;
    }
    const word = expression.slice(start, i);
    if (word === "OR") {
      tokens.push({ kind: "or" });
    } else if (word === "AND") {
      tokens.push({ kind: "and" });
    } else if (word === "WITH" || word.toUpperCase() === "OR" || word.toUpperCase() === "AND" || word.toUpperCase() === "WITH") {
      // Lowercase/mixed-case operators and unsupported WITH clauses are rejected strictly.
      return null;
    } else if (isValidSpdxLeafId(word)) {
      tokens.push({ kind: "id", value: word });
    } else {
      return null;
    }
  }

  return tokens;
}

function parseSpdxExpression(expression: string): SpdxAst | null {
  const tokens = tokenizeSpdxExpression(expression);
  if (tokens === null || tokens.length === 0) {
    return null;
  }
  let pos = 0;

  const parsePrimary = (): SpdxAst | null => {
    const tok = tokens[pos];
    if (tok === undefined) {
      return null;
    }
    if (tok.kind === "lparen") {
      pos += 1;
      const inner = parseOr();
      if (inner === null) {
        return null;
      }
      const close = tokens[pos];
      if (close === undefined || close.kind !== "rparen") {
        return null;
      }
      pos += 1;
      return inner;
    }
    if (tok.kind === "id") {
      pos += 1;
      return { kind: "id", value: tok.value };
    }
    return null;
  };

  const parseAnd = (): SpdxAst | null => {
    let left = parsePrimary();
    if (left === null) {
      return null;
    }
    while (tokens[pos]?.kind === "and") {
      pos += 1;
      const right = parsePrimary();
      if (right === null) {
        return null;
      }
      left = { kind: "and", left, right };
    }
    return left;
  };

  const parseOr = (): SpdxAst | null => {
    let left = parseAnd();
    if (left === null) {
      return null;
    }
    while (tokens[pos]?.kind === "or") {
      pos += 1;
      const right = parseAnd();
      if (right === null) {
        return null;
      }
      left = { kind: "or", left, right };
    }
    return left;
  };

  const ast = parseOr();
  if (ast === null || pos !== tokens.length) {
    return null;
  }
  return ast;
}

function evaluateSpdxAst(ast: SpdxAst, allowed = ALLOWED_LICENSES): boolean {
  switch (ast.kind) {
    case "id":
      return allowed.has(ast.value);
    case "or":
      return evaluateSpdxAst(ast.left, allowed) || evaluateSpdxAst(ast.right, allowed);
    case "and":
      return evaluateSpdxAst(ast.left, allowed) && evaluateSpdxAst(ast.right, allowed);
  }
}

/**
 * Strictly parses and validates a complete SPDX license expression (supporting `OR`, `AND`,
 * and balanced parentheses with full syntax validation across all branches) against `ALLOWED_LICENSES`.
 */
export function isLicenseExpressionAllowed(expression: string): boolean {
  const ast = parseSpdxExpression(expression);
  if (ast === null) {
    return false;
  }
  return evaluateSpdxAst(ast);
}

function extractPackageName(pkgPath: string, entry: Record<string, unknown>): string {
  if (typeof entry["name"] === "string" && entry["name"].length > 0) {
    return entry["name"];
  }
  const idx = pkgPath.lastIndexOf("node_modules/");
  if (idx >= 0) {
    return pkgPath.slice(idx + "node_modules/".length);
  }
  return pkgPath;
}

export function checkLockfileLicenses(lockfileData: unknown, scope: "root" | "desktop" = "root"): {
  readonly checkedCount: number;
  readonly violations: readonly LicenseViolation[];
} {
  if (lockfileData === null || typeof lockfileData !== "object" || Array.isArray(lockfileData)) {
    return {
      checkedCount: 0,
      violations: [
        {
          packagePath: "<root>",
          license: "<missing>",
          reason: "package-lock.json must be a valid JSON object.",
        },
      ],
    };
  }

  const packages = (lockfileData as Record<string, unknown>)["packages"];
  if (packages === null || typeof packages !== "object" || Array.isArray(packages)) {
    return {
      checkedCount: 0,
      violations: [
        {
          packagePath: "<root>",
          license: "<missing>",
          reason: "package-lock.json is missing top-level 'packages' map.",
        },
      ],
    };
  }

  const violations: LicenseViolation[] = [];
  let checkedCount = 0;

  for (const [pkgPath, rawEntry] of Object.entries(packages as Record<string, unknown>)) {
    checkedCount += 1;
    if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      violations.push({
        packagePath: pkgPath || "<root>",
        license: "<invalid>",
        reason: "Malformed non-object package entry in package-lock.json.",
      });
      continue;
    }
    const entry = rawEntry as Record<string, unknown>;

    const pkgName = extractPackageName(pkgPath, entry);
    if (BANNED_PACKAGE_NAMES.has(pkgName)) {
      violations.push({
        packagePath: pkgPath || "<root>",
        license: String(entry["license"] ?? "<unknown>"),
        reason: `Package "${pkgName}" is explicitly banned by ADR 0003 D10.`,
      });
      continue;
    }

    const rawLicense = entry["license"];
    if (typeof rawLicense !== "string" || rawLicense.trim().length === 0) {
      violations.push({
        packagePath: pkgPath || "<root>",
        license: "<missing>",
        reason: "Package entry is missing a declared SPDX license.",
      });
      continue;
    }

    const buildOnly = scope === "desktop" && pkgPath !== "" && entry["dev"] === true && !entry["devOptional"];
    const ast = parseSpdxExpression(rawLicense);
    if (!ast || BANNED_LICENSE_RE.test(rawLicense) || !evaluateSpdxAst(ast, buildOnly ? DESKTOP_BUILD_LICENSES : ALLOWED_LICENSES)) {
      const copyleftNote = BANNED_LICENSE_RE.test(rawLicense)
        ? " (copyleft license banned by ADR 0003 D10)"
        : "";
      violations.push({
        packagePath: pkgPath || "<root>",
        license: rawLicense,
        reason: `License "${rawLicense}" is not in the approved permissive allowlist${copyleftNote}.`,
      });
    }
  }

  return { checkedCount, violations };
}

export function runLicenseCheck(rootDir: string): {
  readonly checkedCount: number;
  readonly violations: readonly LicenseViolation[];
} {
  const lockPath = path.resolve(rootDir, "package-lock.json");
  if (!existsSync(lockPath)) {
    return {
      checkedCount: 0,
      violations: [
        {
          packagePath: "package-lock.json",
          license: "<missing>",
          reason: "Missing package-lock.json.",
        },
      ],
    };
  }
  const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
  const root = checkLockfileLicenses(parsed);
  const desktopPath = path.resolve(rootDir, "desktop/package-lock.json");
  if (!existsSync(desktopPath)) return root;
  const desktop = checkLockfileLicenses(JSON.parse(readFileSync(desktopPath, "utf8")), "desktop");
  return {
    checkedCount: root.checkedCount + desktop.checkedCount,
    violations: [...root.violations, ...desktop.violations.map(v => ({ ...v, packagePath: "desktop/" + v.packagePath }))],
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const { checkedCount, violations } = runLicenseCheck(process.cwd());
  if (violations.length > 0) {
    console.error("License check FAILED:");
    for (const v of violations) {
      console.error(`  - ${v.packagePath} [${v.license}]: ${v.reason}`);
    }
    process.exit(1);
  }
  console.log(`License check OK (verified ${checkedCount} package-lock.json entries against ADR 0003 D10 allowlist).`);
}
