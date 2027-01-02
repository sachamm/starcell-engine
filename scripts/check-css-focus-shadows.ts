import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CssFocusShadowViolation {
  readonly file: string;
  readonly line: number;
  readonly selector: string;
  readonly value: string;
  readonly reason: string;
}

const EXEMPT_OVERLAY_PATTERNS: readonly RegExp[] = [
  /:focus-visible\s*::?after\s*$/i,
  /:has\(\s*>\s*[^)]*:focus-visible[^)]*\)\s*::?after\s*$/i,
];

const INTERACTIVE_OR_FOCUSABLE_PATTERNS: readonly RegExp[] = [
  /:focus(?:-visible|-within)?(?=$|[\s>+~,.:#\[])/i,
  /(?:^|[\s>+~,(])(?:button|a|input|select|textarea|summary)(?=$|[\s>+~,.:#\[])/i,
  /\[role\s*=\s*["']?(?:button|tab|menuitem|option|checkbox|radio|switch|link|gridcell|treeitem|combobox|listbox|dialog)["']?\s*\]/i,
  /\[tabindex(?:\s*=\s*["']?-?\d+["']?)?\s*\]/i,
  /\.(?:sp-drawer|sp-orders-review|sp-modal|sp-dialog|sp-btn|sp-tab)(?=$|[\s>+~,.:#\[])/i,
];

const ALLOWED_KEYWORD_VALUES = new Set(["none", "initial", "inherit", "unset", "revert"]);
const ALLOWED_TOKEN_LAYER_RE = /^var\(\s*--sp-shadow-(?:focus|state)(?:\s*,[^)]+)?\s*\)$/i;

function stripCssCommentsPreserveLines(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < input.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depthParen++;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === "[") {
      depthBracket++;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === delimiter && depthParen === 0 && depthBracket === 0) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

export function isExemptFocusOverlaySelector(selector: string): boolean {
  const trimmed = selector.trim();
  return EXEMPT_OVERLAY_PATTERNS.some((re) => re.test(trimmed));
}

export function isInteractiveOrFocusableSelector(selector: string): boolean {
  const trimmed = selector.trim();
  if (trimmed.length === 0 || isExemptFocusOverlaySelector(trimmed)) {
    return false;
  }
  return INTERACTIVE_OR_FOCUSABLE_PATTERNS.some((re) => re.test(trimmed));
}

export function isAllowedBoxShadowValue(rawValue: string): boolean {
  const cleaned = rawValue.replace(/!important\s*$/i, "").trim();
  if (cleaned.length === 0) {
    return true;
  }
  if (ALLOWED_KEYWORD_VALUES.has(cleaned.toLowerCase())) {
    return true;
  }
  const layers = splitTopLevel(cleaned, ",").map((layer) => layer.trim()).filter(Boolean);
  if (layers.length === 0) {
    return false;
  }
  return layers.every((layer) => ALLOWED_TOKEN_LAYER_RE.test(layer));
}

interface ParsedBlock {
  readonly header: string;
  readonly headerOffset: number;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

function findTopLevelBlocks(text: string, start: number, end: number): ParsedBlock[] {
  const blocks: ParsedBlock[] = [];
  let i = start;
  let stmtStart = start;
  let quote: string | null = null;

  while (i < end) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < end) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === ";") {
      stmtStart = i + 1;
      i++;
      continue;
    }
    if (ch === "{") {
      const header = text.slice(stmtStart, i).trim();
      const headerOffset = stmtStart + Math.max(0, text.slice(stmtStart, i).search(/\S/));
      const bodyStart = i + 1;
      let depth = 1;
      i++;
      while (i < end && depth > 0) {
        const inner = text[i]!;
        if (quote !== null) {
          if (inner === "\\" && i + 1 < end) {
            i += 2;
            continue;
          }
          if (inner === quote) {
            quote = null;
          }
          i++;
          continue;
        }
        if (inner === '"' || inner === "'") {
          quote = inner;
        } else if (inner === "{") {
          depth++;
        } else if (inner === "}") {
          depth--;
        }
        i++;
      }
      const bodyEnd = i - 1;
      blocks.push({ header, headerOffset, bodyStart, bodyEnd });
      stmtStart = i;
      continue;
    }
    i++;
  }

  return blocks;
}

function extractTopLevelDeclarations(
  text: string,
  bodyStart: number,
  bodyEnd: number,
): readonly { readonly prop: string; readonly value: string; readonly offset: number }[] {
  const decls: { readonly prop: string; readonly value: string; readonly offset: number }[] = [];
  let i = bodyStart;
  let stmtStart = bodyStart;
  let depthBrace = 0;
  let depthParen = 0;
  let quote: string | null = null;

  const flush = (endPos: number): void => {
    const raw = text.slice(stmtStart, endPos);
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("@")) {
      return;
    }
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) {
      return;
    }
    const prop = trimmed.slice(0, colonIdx).trim();
    const value = trimmed.slice(colonIdx + 1).trim();
    const leadWs = raw.search(/\S/);
    decls.push({
      prop,
      value,
      offset: stmtStart + (leadWs === -1 ? 0 : leadWs),
    });
  };

  while (i < bodyEnd) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < bodyEnd) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depthParen++;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === "{") {
      depthBrace++;
    } else if (ch === "}") {
      depthBrace = Math.max(0, depthBrace - 1);
      if (depthBrace === 0) {
        stmtStart = i + 1;
      }
    } else if (ch === ";" && depthBrace === 0 && depthParen === 0) {
      flush(i);
      stmtStart = i + 1;
    }
    i++;
  }

  if (depthBrace === 0 && stmtStart < bodyEnd) {
    flush(bodyEnd);
  }

  return decls;
}

function scanCssContent(
  file: string,
  rawCss: string,
): CssFocusShadowViolation[] {
  const text = stripCssCommentsPreserveLines(rawCss);
  const violations: CssFocusShadowViolation[] = [];

  const walk = (start: number, end: number, inForcedColors: boolean): void => {
    const blocks = findTopLevelBlocks(text, start, end);
    for (const block of blocks) {
      const header = block.header;
      if (header.startsWith("@")) {
        if (/^@(?:-\w+-)?keyframes\b/i.test(header) || /^@font-face\b/i.test(header)) {
          continue;
        }
        const forced = inForcedColors || /\bforced-colors\b/i.test(header);
        walk(block.bodyStart, block.bodyEnd, forced);
        continue;
      }

      if (inForcedColors) {
        continue;
      }

      const selectors = splitTopLevel(header, ",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      const offendingSelectors = selectors.filter((sel) => isInteractiveOrFocusableSelector(sel));
      if (offendingSelectors.length === 0) {
        continue;
      }

      const decls = extractTopLevelDeclarations(text, block.bodyStart, block.bodyEnd);
      for (const decl of decls) {
        if (decl.prop.toLowerCase() !== "box-shadow") {
          continue;
        }
        if (!isAllowedBoxShadowValue(decl.value)) {
          violations.push({
            file,
            line: lineNumberAt(text, decl.offset),
            selector: offendingSelectors.join(", "),
            value: decl.value,
            reason:
              "Interactive/focusable selector uses bare box-shadow instead of var(--sp-shadow-focus) / var(--sp-shadow-state) or none.",
          });
        }
      }
    }
  };

  walk(0, text.length, false);
  return violations;
}

function collectCssFilesFromRoot(rootOrDir: string): Readonly<Record<string, string>> {
  const stylesDir = path.resolve(rootOrDir, "engine/ui/styles");
  const targetDir = existsSync(stylesDir) ? stylesDir : path.resolve(rootOrDir);
  if (!existsSync(targetDir)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const entry of readdirSync(targetDir).sort()) {
    if (!entry.endsWith(".css")) {
      continue;
    }
    const abs = path.join(targetDir, entry);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    const rel = existsSync(stylesDir)
      ? path.relative(path.resolve(rootOrDir), abs).replaceAll("\\", "/")
      : entry;
    out[rel] = readFileSync(abs, "utf8");
  }
  return out;
}

/**
 * Checks CSS stylesheets for bare `box-shadow` declarations on non-`forced-colors`
 * interactive or programmatically focusable selectors, while exempting
 * `:focus-visible::after` and `:has(> ...:focus-visible)::after` overlay rules.
 */
export function checkCssFocusShadows(
  cssByFileOrRoot: string | Readonly<Record<string, string>>,
): CssFocusShadowViolation[] {
  const cssByFile =
    typeof cssByFileOrRoot === "string"
      ? collectCssFilesFromRoot(cssByFileOrRoot)
      : cssByFileOrRoot;

  const violations: CssFocusShadowViolation[] = [];
  for (const [file, content] of Object.entries(cssByFile)) {
    violations.push(...scanCssContent(file, content));
  }
  return violations;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const rootDir = process.cwd();
  const violations = checkCssFocusShadows(rootDir);
  if (violations.length > 0) {
    console.error("CSS focus-shadow check FAILED:");
    for (const v of violations) {
      console.error(`  - ${v.file}:${v.line} [${v.selector}] box-shadow: ${v.value} — ${v.reason}`);
    }
    process.exit(1);
  }
  console.log("CSS focus-shadow check OK.");
}
