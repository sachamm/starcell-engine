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

const BANNED_LICENSE_RE = /\b(?:MPL|LGPL|GPL|AGPL)(?:-[0-9.]+(?:-only|-or-later)?)?\b/i;
const BANNED_PACKAGE_NAMES: ReadonlySet<string> = new Set(["axe-core"]);

export interface LicenseViolation {
  readonly packagePath: string;
  readonly license: string;
  readonly reason: string;
}

/**
 * Evaluates a simple or compound SPDX license expression (supporting `OR`, `AND`, and parentheses)
 * against `ALLOWED_LICENSES`.
 */
export function isLicenseExpressionAllowed(expression: string): boolean {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return false;
  }

  // Strip matching outer parentheses
  const stripParens = (expr: string): string => {
    let s = expr.trim();
    while (s.startsWith("(") && s.endsWith(")")) {
      let depth = 0;
      let wrapsAll = true;
      for (let i = 0; i < s.length; i += 1) {
        if (s[i] === "(") depth += 1;
        else if (s[i] === ")") depth -= 1;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
      if (!wrapsAll) break;
      s = s.slice(1, -1).trim();
    }
    return s;
  };

  const splitTopLevel = (expr: string, op: "OR" | "AND"): string[] => {
    const parts: string[] = [];
    let depth = 0;
    let start = 0;
    const token = ` ${op} `;
    for (let i = 0; i < expr.length; i += 1) {
      if (expr[i] === "(") depth += 1;
      else if (expr[i] === ")") depth -= 1;
      else if (depth === 0 && expr.slice(i, i + token.length) === token) {
        parts.push(expr.slice(start, i));
        i += token.length - 1;
        start = i + 1;
      }
    }
    parts.push(expr.slice(start));
    return parts;
  };

  // First verify balanced parentheses across the entire expression before evaluating branches.
  let parenDepth = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === "(") parenDepth += 1;
    else if (trimmed[i] === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) return false;
    }
  }
  if (parenDepth !== 0) {
    return false;
  }

  const evalExpr = (raw: string): boolean => {
    const s = stripParens(raw);
    if (s.length === 0) return false;
    const orParts = splitTopLevel(s, "OR");
    if (orParts.length > 1) {
      if (orParts.some((p) => p.trim().length === 0)) return false;
      return orParts.some((part) => evalExpr(part));
    }
    const andParts = splitTopLevel(s, "AND");
    if (andParts.length > 1) {
      if (andParts.some((p) => p.trim().length === 0)) return false;
      return andParts.every((part) => evalExpr(part));
    }
    return ALLOWED_LICENSES.has(s);
  };

  return evalExpr(trimmed);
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

export function checkLockfileLicenses(lockfileData: unknown): {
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

    if (!isLicenseExpressionAllowed(rawLicense)) {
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
  return checkLockfileLicenses(parsed);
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
