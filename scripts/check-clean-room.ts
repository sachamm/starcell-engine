import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Automated clean-room guard for starcell-engine.
 * Ensures engine source, schemas, and lore-free fixtures never introduce
 * third-party game titles, trademarks, or setting identifiers.
 */

const SCAN_DIRS = ["engine", "schemas", "examples"] as const;
const TEXT_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs", ".json", ".md", ".txt"]);

// Engine code, schemas, and synthetic fixtures must stay 100% generic and lore-free.
const FORBIDDEN_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: "third-party board game title", regex: /freedom\s+in\s+the\s+galaxy/i },
  { label: "third-party board game subtitle", regex: /the\s+star\s+rebellions/i },
  { label: "third-party franchise title", regex: /\bstar\s+wars\b/i },
  { label: "third-party publisher mark", regex: /\bavalon\s+hill\b/i },
  { label: "third-party publisher mark", regex: /\bhasbro\b/i },
  { label: "campaign-specific coupling in engine", regex: /\bfreehold\s+protocol\b/i },
];

function collectFiles(dirPath: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dirPath)) {
    const full = path.join(dirPath, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      out.push(...collectFiles(full));
    } else if (TEXT_EXTENSIONS.has(path.extname(entry).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const findings: string[] = [];

for (const dir of SCAN_DIRS) {
  const fullDir = path.resolve(dir);
  if (!existsSync(fullDir)) {
    findings.push(`${dir}: expected scan directory is missing`);
    continue;
  }
  for (const file of collectFiles(fullDir)) {
    const content = readFileSync(file, "utf8");
    const rel = path.relative(process.cwd(), file).replaceAll("\\", "/");
    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.regex.test(content)) {
        findings.push(`${rel}: matched forbidden pattern (${rule.label})`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error("Clean-room check FAILED:");
  for (const finding of findings) {
    console.error(`  - ${finding}`);
  }
  process.exit(1);
}

console.log(`Clean-room check OK (scanned ${SCAN_DIRS.join(", ")})`);
