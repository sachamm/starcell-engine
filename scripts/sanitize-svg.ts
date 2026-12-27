import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Structural XML/CSS SVG sanitizer CLI (`--target <dir>`).
 * Enforces:
 * - Valid root `<svg>` element with `xmlns="http://www.w3.org/2000/svg"`
 * - Valid `viewBox="minX minY width height"` (4 finite numbers, width > 0, height > 0)
 * - Icons & portraits (`icons/`, `portraits/`): `preserveAspectRatio="xMidYMid meet"`
 *   and NO hardcoded root `width` or `height` attributes
 * - Forbids: `<script`, `on*=` handlers, `javascript:`, `vbscript:`, `<foreignObject`,
 *   `data:`, `<image`, `<font`, `@font-face`, `<animate*`, `<set`, `<!DOCTYPE`, `<!ENTITY`,
 *   external CSS `url(`/`@import`, and external `http://`/`https://` URLs except exact
 *   `http://www.w3.org/2000/svg` and `http://www.w3.org/1999/xlink` inside XML namespace attributes
 * - Explicitly ALLOWS same-document fragment references `url(#id)`.
 */

export interface SvgSanitizeResult {
  readonly scannedCount: number;
  readonly violations: readonly string[];
}

const ALLOWED_XMLNS_URLS = new Set([
  "http://www.w3.org/2000/svg",
  "http://www.w3.org/1999/xlink",
]);

const FORBIDDEN_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "image",
  "font",
  "font-face",
  "animate",
  "animatetransform",
  "animatemotion",
  "animatecolor",
  "set",
]);

interface ParsedTag {
  readonly name: string;
  readonly attrs: readonly { readonly name: string; readonly value: string }[];
  readonly isClosing: boolean;
}

function parseAttributes(attrText: string): { readonly name: string; readonly value: string }[] {
  const attrs: { readonly name: string; readonly value: string }[] = [];
  const attrRe = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    const name = match[1]!;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.push({ name, value });
  }
  return attrs;
}

function extractTags(svgText: string): ParsedTag[] {
  const tags: ParsedTag[] = [];
  // Strip XML comments before structural tag parsing (comments are checked separately for DOCTYPE/ENTITY)
  const withoutComments = svgText.replace(/<!--[\s\S]*?-->/g, "");
  const tagRe = /<(\/?)([a-zA-Z_:][\w:.-]*)([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(withoutComments)) !== null) {
    const isClosing = match[1] === "/";
    const name = match[2]!;
    const attrText = match[3] ?? "";
    tags.push({
      name,
      attrs: isClosing ? [] : parseAttributes(attrText),
      isClosing,
    });
  }
  return tags;
}

function checkCssContent(relPath: string, css: string, contextLabel: string, violations: string[]): void {
  if (/@import\b/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS @import`);
  }
  if (/@font-face\b/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS @font-face`);
  }
  if (/\b(?:javascript|vbscript|data)\s*:/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden URI scheme in CSS`);
  }

  // Check every url(...) reference: allow strictly same-document fragment url(#id)
  const urlRe = /url\s*\(\s*([^)]*?)\s*\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(css)) !== null) {
    const rawTarget = (match[1] ?? "").trim().replace(/^['"]|['"]$/g, "").trim();
    if (!/^#[A-Za-z_][\w:.-]*$/.test(rawTarget)) {
      violations.push(
        `${relPath} (${contextLabel}): forbidden external or non-fragment CSS url("${rawTarget}") (only same-document url(#id) is allowed)`,
      );
    }
  }
}

function isValidViewBox(viewBox: string): boolean {
  const parts = viewBox.trim().split(/[\s,]+/);
  if (parts.length !== 4) {
    return false;
  }
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n))) {
    return false;
  }
  const width = nums[2]!;
  const height = nums[3]!;
  return width > 0 && height > 0;
}

export function sanitizeSvgContent(relPath: string, content: string): readonly string[] {
  const violations: string[] = [];
  const normalizedPath = relPath.replaceAll("\\", "/");

  // 1. Structural declaration checks (DOCTYPE / ENTITY)
  if (/<!DOCTYPE\b/i.test(content)) {
    violations.push(`${normalizedPath}: forbidden <!DOCTYPE declaration`);
  }
  if (/<!ENTITY\b/i.test(content)) {
    violations.push(`${normalizedPath}: forbidden <!ENTITY declaration`);
  }

  // 2. Parse XML tags
  const tags = extractTags(content);
  const openingTags = tags.filter((t) => !t.isClosing);
  if (openingTags.length === 0) {
    violations.push(`${normalizedPath}: empty or unparseable SVG document`);
    return violations;
  }

  const rootTag = openingTags[0]!;
  if (rootTag.name.toLowerCase() !== "svg") {
    violations.push(`${normalizedPath}: root element must be <svg>, found <${rootTag.name}>`);
  } else {
    const rootAttrMap = new Map<string, string>();
    for (const attr of rootTag.attrs) {
      rootAttrMap.set(attr.name, attr.value);
    }

    const xmlns = rootAttrMap.get("xmlns");
    if (xmlns !== "http://www.w3.org/2000/svg") {
      violations.push(
        `${normalizedPath}: root <svg> must declare xmlns="http://www.w3.org/2000/svg"`,
      );
    }

    const viewBox = rootAttrMap.get("viewBox");
    if (viewBox === undefined || !isValidViewBox(viewBox)) {
      violations.push(`${normalizedPath}: root <svg> must declare a valid viewBox="minX minY w h"`);
    }

    const isIconOrPortrait =
      /(?:^|\/)(?:icons|portraits)\//.test(normalizedPath);
    if (isIconOrPortrait) {
      const par = rootAttrMap.get("preserveAspectRatio");
      if (par !== "xMidYMid meet") {
        violations.push(
          `${normalizedPath}: icon/portrait <svg> must declare preserveAspectRatio="xMidYMid meet"`,
        );
      }
      if (rootAttrMap.has("width") || rootAttrMap.has("height")) {
        violations.push(
          `${normalizedPath}: icon/portrait <svg> must not declare hardcoded root width/height attributes`,
        );
      }
    }
  }

  // 3. Inspect every element and attribute
  for (const tag of openingTags) {
    const lowerTag = tag.name.toLowerCase();
    if (FORBIDDEN_ELEMENTS.has(lowerTag)) {
      violations.push(`${normalizedPath}: forbidden SVG element <${tag.name}>`);
    }

    for (const attr of tag.attrs) {
      const lowerAttr = attr.name.toLowerCase();
      const val = attr.value.trim();

      if (/^on[a-z]+$/i.test(lowerAttr)) {
        violations.push(`${normalizedPath}: forbidden inline event handler attribute "${attr.name}"`);
      }

      if (/\bjavascript\s*:/i.test(val)) {
        violations.push(`${normalizedPath}: forbidden javascript: URI in attribute "${attr.name}"`);
      }
      if (/\bvbscript\s*:/i.test(val)) {
        violations.push(`${normalizedPath}: forbidden vbscript: URI in attribute "${attr.name}"`);
      }
      if (/\bdata\s*:/i.test(val)) {
        violations.push(`${normalizedPath}: forbidden data: URI in attribute "${attr.name}"`);
      }

      if (lowerAttr === "style") {
        checkCssContent(normalizedPath, val, `<${tag.name} style="...">`, violations);
      } else if (/url\s*\(/i.test(val)) {
        checkCssContent(normalizedPath, val, `<${tag.name} ${attr.name}="...">`, violations);
      }

      // Check external http:// / https:// URLs in attribute values
      const httpMatches = val.match(/https?:\/\/[^\s"'<>)]+/gi);
      if (httpMatches !== null) {
        const isXmlnsAttr = lowerAttr === "xmlns" || lowerAttr.startsWith("xmlns:");
        for (const url of httpMatches) {
          if (!(isXmlnsAttr && ALLOWED_XMLNS_URLS.has(url))) {
            violations.push(
              `${normalizedPath}: forbidden external URL "${url}" in attribute "${attr.name}"`,
            );
          }
        }
      }
    }
  }

  // 4. Inspect <style> blocks
  const styleBlockRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let styleMatch: RegExpExecArray | null;
  while ((styleMatch = styleBlockRe.exec(content)) !== null) {
    checkCssContent(normalizedPath, styleMatch[1] ?? "", "<style>", violations);
  }

  // 5. Inspect text nodes outside tags for unanchored external http/https URLs or bare data:/javascript:
  const textOnly = content
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<[^>]+>/g, " ");
  const textUrls = textOnly.match(/https?:\/\/[^\s"'<>)]+/gi);
  if (textUrls !== null) {
    for (const url of textUrls) {
      violations.push(`${normalizedPath}: forbidden external URL "${url}" in SVG text content`);
    }
  }

  return violations;
}

function collectSvgFiles(dirPath: string, rootDir: string, out: string[]): void {
  if (!existsSync(dirPath)) {
    return;
  }
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return;
  }
  for (const entry of readdirSync(dirPath)) {
    const abs = path.join(dirPath, entry);
    const childStat = lstatSync(abs);
    if (childStat.isSymbolicLink()) {
      continue;
    }
    if (childStat.isDirectory()) {
      collectSvgFiles(abs, rootDir, out);
    } else if (childStat.isFile() && entry.toLowerCase().endsWith(".svg")) {
      out.push(path.relative(rootDir, abs).replaceAll("\\", "/"));
    }
  }
}

export function runSvgSanitizer(targetDir: string): SvgSanitizeResult {
  const absTarget = path.resolve(targetDir);
  const assetsDir = path.join(absTarget, "assets");
  const scanRoot = existsSync(assetsDir) ? assetsDir : absTarget;
  const svgRelPaths: string[] = [];
  collectSvgFiles(scanRoot, absTarget, svgRelPaths);
  svgRelPaths.sort();

  const violations: string[] = [];
  for (const rel of svgRelPaths) {
    const content = readFileSync(path.resolve(absTarget, rel), "utf8");
    violations.push(...sanitizeSvgContent(rel, content));
  }
  return { scannedCount: svgRelPaths.length, violations };
}

function parseTargetArg(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--target" && argv[i + 1] !== undefined) {
      return path.resolve(argv[i + 1]!);
    }
  }
  return process.cwd();
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const target = parseTargetArg(process.argv.slice(2));
  const result = runSvgSanitizer(target);
  if (result.violations.length > 0) {
    console.error(`SVG sanitizer FAILED (${result.violations.length} violations):`);
    for (const v of result.violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }
  console.log(`SVG sanitizer OK (verified ${result.scannedCount} SVG files).`);
}
