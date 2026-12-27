import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Structural XML/CSS SVG sanitizer CLI (`--target <dir>`).
 * Uses a quote-aware, namespace-aware XML tokenizer with entity/character-reference decoding
 * and strict tag-balance validation (zero third-party XML dependencies).
 *
 * Enforces:
 * - Target directory exists and is a directory
 * - Well-formed XML with single root `<svg>` element and `xmlns="http://www.w3.org/2000/svg"`
 * - Valid `viewBox="minX minY width height"` (4 finite numbers, width > 0, height > 0)
 * - Icons & portraits (`icons/`, `portraits/`): `preserveAspectRatio="xMidYMid meet"`
 *   and NO hardcoded root `width` or `height` attributes
 * - Forbids: `<script`, `on*=` handlers, `javascript:`, `vbscript:`, `<foreignObject`,
 *   `data:`, `<image`, `<font`, `@font-face`, `<animate*`, `<set`, `<!DOCTYPE`, `<!ENTITY`,
 *   external CSS `url(`/`@import`, CSS backslash escapes masking forbidden tokens, and external
 *   `http://`/`https://` URLs except exact `http://www.w3.org/2000/svg` and
 *   `http://www.w3.org/1999/xlink` inside XML namespace attributes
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

const FORBIDDEN_LOCAL_ELEMENTS = new Set([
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

interface XmlAttr {
  readonly name: string;
  readonly localName: string;
  readonly value: string;
}

interface ParsedElement {
  readonly name: string;
  readonly localName: string;
  readonly attrs: readonly XmlAttr[];
}

interface XmlParseOutput {
  readonly elements: readonly ParsedElement[];
  readonly styleBlocks: readonly string[];
  readonly textNodes: readonly string[];
  readonly errors: readonly string[];
}

function localNameOf(qname: string): string {
  const idx = qname.indexOf(":");
  return (idx >= 0 ? qname.slice(idx + 1) : qname).toLowerCase();
}

function decodeXmlEntities(input: string, relPath: string, errors: string[]): string {
  return input.replace(/&([^;\s&]+);/g, (full, body: string) => {
    if (/^#x[0-9a-fA-F]+$/.test(body)) {
      const cp = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      errors.push(`${relPath}: invalid hexadecimal XML character reference "${full}"`);
      return full;
    }
    if (/^#[0-9]+$/.test(body)) {
      const cp = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      errors.push(`${relPath}: invalid decimal XML character reference "${full}"`);
      return full;
    }
    switch (body) {
      case "amp": return "&";
      case "lt": return "<";
      case "gt": return ">";
      case "quot": return '"';
      case "apos": return "'";
      default:
        errors.push(`${relPath}: unresolved or forbidden XML entity reference "${full}"`);
        return full;
    }
  });
}

function decodeCssEscapes(css: string): string {
  return css.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([^\r\n\f])/g, (full, hex, ch) => {
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return ch ?? full;
  });
}

function parseXmlDocument(xml: string, relPath: string): XmlParseOutput {
  const elements: ParsedElement[] = [];
  const styleBlocks: string[] = [];
  const textNodes: string[] = [];
  const errors: string[] = [];
  const stack: string[] = [];
  const styleAccumulators: string[] = [];
  let rootCount = 0;

  let i = 0;
  const len = xml.length;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      const tail = xml.slice(i);
      if (tail.trim().length > 0) {
        if (stack.length === 0) {
          errors.push(`${relPath}: malformed XML (non-whitespace text outside root element)`);
        } else {
          textNodes.push(decodeXmlEntities(tail, relPath, errors));
        }
      }
      break;
    }
    if (lt > i) {
      const text = xml.slice(i, lt);
      if (stack.length === 0) {
        if (text.trim().length > 0) {
          errors.push(`${relPath}: malformed XML (non-whitespace text outside root element)`);
        }
      } else if (localNameOf(stack[stack.length - 1]!) === "style") {
        styleAccumulators[styleAccumulators.length - 1] += decodeXmlEntities(text, relPath, errors);
      } else if (text.trim().length > 0) {
        textNodes.push(decodeXmlEntities(text, relPath, errors));
      }
    }

    // Comment
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) {
        errors.push(`${relPath}: malformed XML (unclosed comment)`);
        break;
      }
      i = end + 3;
      continue;
    }

    // CDATA
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) {
        errors.push(`${relPath}: malformed XML (unclosed CDATA section)`);
        break;
      }
      const cdata = xml.slice(lt + 9, end);
      if (stack.length === 0) {
        errors.push(`${relPath}: malformed XML (CDATA section outside root element)`);
      } else if (localNameOf(stack[stack.length - 1]!) === "style") {
        styleAccumulators[styleAccumulators.length - 1] += cdata;
      } else if (cdata.trim().length > 0) {
        textNodes.push(cdata);
      }
      i = end + 3;
      continue;
    }

    // XML declaration / processing instruction
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      if (end === -1) {
        errors.push(`${relPath}: malformed XML (unclosed processing instruction)`);
        break;
      }
      const piBody = xml.slice(lt + 2, end);
      if (!/^xml(?:\s|$)/.test(piBody)) {
        const piTarget = piBody.trim().split(/\s+/, 1)[0] ?? "";
        errors.push(`${relPath}: forbidden XML processing instruction "<?${piTarget} ...?>"`);
      }
      i = end + 2;
      continue;
    }

    // DOCTYPE / ENTITY / other markup declaration
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      if (end === -1) {
        errors.push(`${relPath}: malformed XML (unclosed declaration)`);
        break;
      }
      const decl = xml.slice(lt, end + 1);
      if (/^<!DOCTYPE\b/i.test(decl)) {
        errors.push(`${relPath}: forbidden <!DOCTYPE declaration`);
      } else if (/^<!ENTITY\b/i.test(decl)) {
        errors.push(`${relPath}: forbidden <!ENTITY declaration`);
      } else {
        errors.push(`${relPath}: forbidden XML declaration`);
      }
      i = end + 1;
      continue;
    }

    // Closing tag
    if (xml.startsWith("</", lt)) {
      const gt = xml.indexOf(">", lt + 2);
      if (gt === -1) {
        errors.push(`${relPath}: malformed XML (unclosed closing tag)`);
        break;
      }
      const closeName = xml.slice(lt + 2, gt).trim();
      const expected = stack.pop();
      if (expected !== closeName) {
        errors.push(`${relPath}: malformed XML (mismatched closing tag </${closeName}>, expected </${expected ?? "none"}>)`);
      } else if (localNameOf(closeName) === "style") {
        const accumulated = styleAccumulators.pop() ?? "";
        if (accumulated.trim().length > 0) {
          styleBlocks.push(accumulated);
        }
      }
      i = gt + 1;
      continue;
    }

    // Opening or self-closing tag — scan respecting quoted attribute values containing '>'
    let pos = lt + 1;
    const nameStart = pos;
    while (pos < len && /[A-Za-z0-9_:.-]/.test(xml[pos]!)) {
      pos += 1;
    }
    const tagName = xml.slice(nameStart, pos);
    if (tagName.length === 0) {
      errors.push(`${relPath}: malformed XML (empty tag name at offset ${lt})`);
      break;
    }

    const attrs: XmlAttr[] = [];
    let selfClosing = false;
    let closed = false;

    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos]!)) {
        pos += 1;
      }
      if (pos >= len) {
        break;
      }
      if (xml.startsWith("/>", pos)) {
        selfClosing = true;
        pos += 2;
        closed = true;
        break;
      }
      if (xml[pos] === ">") {
        pos += 1;
        closed = true;
        break;
      }

      const attrStart = pos;
      while (pos < len && /[A-Za-z0-9_:.-]/.test(xml[pos]!)) {
        pos += 1;
      }
      const attrName = xml.slice(attrStart, pos);
      if (attrName.length === 0) {
        errors.push(`${relPath}: malformed XML (unexpected character "${xml[pos]}" in <${tagName}>)`);
        break;
      }

      while (pos < len && /\s/.test(xml[pos]!)) {
        pos += 1;
      }
      if (xml[pos] !== "=") {
        errors.push(`${relPath}: malformed XML (attribute "${attrName}" missing "=" in <${tagName}>)`);
        break;
      }
      pos += 1;
      while (pos < len && /\s/.test(xml[pos]!)) {
        pos += 1;
      }
      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") {
        errors.push(`${relPath}: malformed XML (unquoted attribute "${attrName}" in <${tagName}>)`);
        break;
      }
      pos += 1;
      const valStart = pos;
      const quoteEnd = xml.indexOf(quote, valStart);
      if (quoteEnd === -1) {
        errors.push(`${relPath}: malformed XML (unclosed attribute value for "${attrName}" in <${tagName}>)`);
        pos = len;
        break;
      }
      const rawValue = xml.slice(valStart, quoteEnd);
      if (attrs.some((existing) => existing.name === attrName)) {
        errors.push(`${relPath}: malformed XML (duplicate attribute "${attrName}" on <${tagName}>)`);
      }
      attrs.push({
        name: attrName,
        localName: localNameOf(attrName),
        value: decodeXmlEntities(rawValue, relPath, errors),
      });
      pos = quoteEnd + 1;
    }

    if (!closed) {
      errors.push(`${relPath}: malformed XML (unclosed tag <${tagName}>)`);
      break;
    }

    if (stack.length === 0) {
      rootCount += 1;
    }
    elements.push({ name: tagName, localName: localNameOf(tagName), attrs });
    if (!selfClosing) {
      stack.push(tagName);
      if (localNameOf(tagName) === "style") {
        styleAccumulators.push("");
      }
    }
    i = pos;
  }

  if (stack.length > 0) {
    errors.push(`${relPath}: malformed XML (unclosed element(s): ${stack.join(", ")})`);
  }
  if (rootCount > 1) {
    errors.push(`${relPath}: malformed XML (multiple root elements)`);
  }

  return { elements, styleBlocks, textNodes, errors };
}

function checkCssContent(relPath: string, rawCss: string, contextLabel: string, violations: string[]): void {
  const css = decodeCssEscapes(rawCss).replace(/\/\*[\s\S]*?\*\//g, "");
  if (/@import\b/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS @import`);
  }
  if (/@font-face\b/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS @font-face`);
  }
  if (/\b(?:javascript|vbscript|data)\s*:/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden URI scheme in CSS`);
  }
  if (/expression\s*\(/i.test(css)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS expression()`);
  }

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
  return nums[2]! > 0 && nums[3]! > 0;
}

export function sanitizeSvgContent(relPath: string, content: string): readonly string[] {
  const violations: string[] = [];
  const normalizedPath = relPath.replaceAll("\\", "/");

  if (/<!DOCTYPE\b/i.test(content)) {
    violations.push(`${normalizedPath}: forbidden <!DOCTYPE declaration`);
  }
  if (/<!ENTITY\b/i.test(content)) {
    violations.push(`${normalizedPath}: forbidden <!ENTITY declaration`);
  }

  const parsed = parseXmlDocument(content, normalizedPath);
  for (const err of parsed.errors) {
    if (!violations.includes(err)) {
      violations.push(err);
    }
  }

  if (parsed.elements.length === 0) {
    if (violations.length === 0) {
      violations.push(`${normalizedPath}: empty or unparseable SVG document`);
    }
    return violations;
  }

  const root = parsed.elements[0]!;
  if (root.name !== "svg") {
    violations.push(`${normalizedPath}: root element must be unprefixed <svg>, found <${root.name}>`);
  } else {
    const rootAttrMap = new Map<string, string>();
    for (const attr of root.attrs) {
      rootAttrMap.set(attr.name, attr.value);
    }

    if (rootAttrMap.get("xmlns") !== "http://www.w3.org/2000/svg") {
      violations.push(`${normalizedPath}: root <svg> must declare xmlns="http://www.w3.org/2000/svg"`);
    }

    const viewBox = rootAttrMap.get("viewBox");
    if (viewBox === undefined || !isValidViewBox(viewBox)) {
      violations.push(`${normalizedPath}: root <svg> must declare a valid viewBox="minX minY w h"`);
    }

    const isIconOrPortrait = /(?:^|\/)(?:icons|portraits)\//.test(normalizedPath);
    if (isIconOrPortrait) {
      if (rootAttrMap.get("preserveAspectRatio") !== "xMidYMid meet") {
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

  for (const el of parsed.elements) {
    if (FORBIDDEN_LOCAL_ELEMENTS.has(el.localName)) {
      violations.push(`${normalizedPath}: forbidden SVG element <${el.name}>`);
    }

    for (const attr of el.attrs) {
      const lowerAttr = attr.name.toLowerCase();
      const val = attr.value.trim();
      const collapsedVal = val.replace(/[\u0000-\u0020]+/g, "");

      if (/^on[a-z]+$/i.test(attr.localName)) {
        violations.push(`${normalizedPath}: forbidden inline event handler attribute "${attr.name}"`);
      }

      if (/javascript:/i.test(collapsedVal)) {
        violations.push(`${normalizedPath}: forbidden javascript: URI in attribute "${attr.name}"`);
      }
      if (/vbscript:/i.test(collapsedVal)) {
        violations.push(`${normalizedPath}: forbidden vbscript: URI in attribute "${attr.name}"`);
      }
      if (/data:/i.test(collapsedVal)) {
        violations.push(`${normalizedPath}: forbidden data: URI in attribute "${attr.name}"`);
      }

      if (attr.localName === "style") {
        checkCssContent(normalizedPath, val, `<${el.name} style="...">`, violations);
      } else {
        const decodedCssVal = decodeCssEscapes(val).replace(/\/\*[\s\S]*?\*\//g, "");
        if (/url\s*\(|expression\s*\(|@import\b|@font-face\b/i.test(decodedCssVal)) {
          checkCssContent(normalizedPath, val, `<${el.name} ${attr.name}="...">`, violations);
        }
      }

      if (lowerAttr === "xml:base" || attr.localName === "base") {
        violations.push(`${normalizedPath}: forbidden XML base override attribute "${attr.name}"`);
      }

      if (attr.localName === "href") {
        if (!val.startsWith("#") || val.length <= 1) {
          violations.push(
            `${normalizedPath}: forbidden external or relative href "${val}" in attribute "${attr.name}" (only same-document "#id" fragments are allowed)`,
          );
        }
      }

      const httpMatches = val.match(/https?:\/\/[^\s"'<>)]+/gi);
      if (httpMatches !== null) {
        const isXmlnsAttr = lowerAttr === "xmlns" || lowerAttr.startsWith("xmlns:");
        for (const url of httpMatches) {
          if (!(isXmlnsAttr && ALLOWED_XMLNS_URLS.has(url))) {
            violations.push(`${normalizedPath}: forbidden external URL "${url}" in attribute "${attr.name}"`);
          }
        }
      }
    }
  }

  for (const css of parsed.styleBlocks) {
    checkCssContent(normalizedPath, css, "<style>", violations);
  }

  for (const text of parsed.textNodes) {
    const textUrls = text.match(/https?:\/\/[^\s"'<>)]+/gi);
    if (textUrls !== null) {
      for (const url of textUrls) {
        violations.push(`${normalizedPath}: forbidden external URL "${url}" in SVG text content`);
      }
    }
  }

  return violations;
}

function collectSvgFiles(dirPath: string, rootDir: string, out: string[]): void {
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
  if (!existsSync(absTarget)) {
    return { scannedCount: 0, violations: [`Target directory does not exist: ${absTarget}`] };
  }
  const targetStat = lstatSync(absTarget);
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return { scannedCount: 0, violations: [`Target path is not a directory: ${absTarget}`] };
  }

  const assetsDir = path.join(absTarget, "assets");
  const scanRoot = existsSync(assetsDir) && lstatSync(assetsDir).isDirectory() ? assetsDir : absTarget;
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
  let target = process.cwd();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--target") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --target.");
      }
      target = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}".`);
    }
  }
  return target;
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
