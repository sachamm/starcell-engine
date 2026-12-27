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

function isValidXmlCharCodePoint(cp: number): boolean {
  if (!Number.isFinite(cp)) {
    return false;
  }
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
    return true;
  }
  if (cp >= 0x20 && cp <= 0xd7ff) {
    return true;
  }
  if (cp >= 0xe000 && cp <= 0xfffd) {
    return true;
  }
  if (cp >= 0x10000 && cp <= 0x10ffff) {
    return true;
  }
  return false;
}

function decodeXmlEntities(input: string, relPath: string, errors: string[]): string {
  let out = "";
  let i = 0;
  const len = input.length;

  while (i < len) {
    const amp = input.indexOf("&", i);
    if (amp === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const semi = input.indexOf(";", amp + 1);
    if (semi === -1) {
      errors.push(`${relPath}: malformed XML (unescaped "&" without terminating ";")`);
      out += "&";
      i = amp + 1;
      continue;
    }
    const body = input.slice(amp + 1, semi);
    if (body.length === 0 || /[\s&<]/.test(body)) {
      errors.push(`${relPath}: malformed XML (unescaped "&" or invalid entity reference)`);
      out += "&";
      i = amp + 1;
      continue;
    }
    const full = input.slice(amp, semi + 1);
    if (/^#x[0-9a-fA-F]+$/.test(body)) {
      const cp = Number.parseInt(body.slice(2), 16);
      if (isValidXmlCharCodePoint(cp)) {
        out += String.fromCodePoint(cp);
      } else {
        errors.push(`${relPath}: invalid hexadecimal XML character reference "${full}"`);
        out += full;
      }
    } else if (/^#[0-9]+$/.test(body)) {
      const cp = Number.parseInt(body.slice(1), 10);
      if (isValidXmlCharCodePoint(cp)) {
        out += String.fromCodePoint(cp);
      } else {
        errors.push(`${relPath}: invalid decimal XML character reference "${full}"`);
        out += full;
      }
    } else {
      switch (body) {
        case "amp":
          out += "&";
          break;
        case "lt":
          out += "<";
          break;
        case "gt":
          out += ">";
          break;
        case "quot":
          out += '"';
          break;
        case "apos":
          out += "'";
          break;
        default:
          errors.push(`${relPath}: unresolved or forbidden XML entity reference "${full}"`);
          out += full;
          break;
      }
    }
    i = semi + 1;
  }

  return out;
}

function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\(?:\r\n|[\r\n\f])/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|\\([^\r\n\f])/g, (full, hex, ch) => {
      if (hex !== undefined) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
      }
      return ch ?? full;
    });
}

function validateQNamePrefix(
  qname: string,
  nsScope: ReadonlySet<string>,
  relPath: string,
  context: string,
  isAttribute: boolean,
  errors: string[],
): void {
  const firstColon = qname.indexOf(":");
  if (firstColon === -1) {
    return;
  }
  const lastColon = qname.lastIndexOf(":");
  if (firstColon !== lastColon || firstColon === 0 || firstColon === qname.length - 1) {
    errors.push(`${relPath}: malformed XML QName "${qname}" in ${context}`);
    return;
  }
  const prefix = qname.slice(0, firstColon);
  if (isAttribute && prefix === "xmlns") {
    return;
  }
  if (prefix === "xml") {
    return;
  }
  if (!nsScope.has(prefix)) {
    errors.push(`${relPath}: malformed XML (undeclared namespace prefix "${prefix}" in ${context})`);
  }
}

function parseXmlDocument(xml: string, relPath: string): XmlParseOutput {
  const elements: ParsedElement[] = [];
  const styleBlocks: string[] = [];
  const textNodes: string[] = [];
  const errors: string[] = [];
  const stack: string[] = [];
  const nsStack: Set<string>[] = [new Set(["xml"])];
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
      } else if (text.includes("&")) {
        decodeXmlEntities(text, relPath, errors);
      }
    }

    // Comment
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      if (end === -1) {
        errors.push(`${relPath}: malformed XML (unclosed comment)`);
        break;
      }
      const commentBody = xml.slice(lt + 4, end);
      if (commentBody.includes("--") || commentBody.endsWith("-")) {
        errors.push(`${relPath}: malformed XML (invalid "--" sequence inside comment)`);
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
      const rawClose = xml.slice(lt + 2, gt);
      if (/^\s/.test(rawClose)) {
        errors.push(`${relPath}: malformed XML (unexpected whitespace after "</")`);
      }
      const closeName = rawClose.trim();
      const expected = stack.pop();
      if (nsStack.length > 1) {
        nsStack.pop();
      }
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
    if (pos < len && /[A-Za-z_:]/.test(xml[pos]!)) {
      pos += 1;
      while (pos < len && /[A-Za-z0-9_:.-]/.test(xml[pos]!)) {
        pos += 1;
      }
    }
    const tagName = xml.slice(nameStart, pos);
    if (tagName.length === 0) {
      errors.push(`${relPath}: malformed XML (empty or invalid tag name at offset ${lt})`);
      break;
    }

    const attrs: XmlAttr[] = [];
    let selfClosing = false;
    let closed = false;

    while (pos < len) {
      const wsStart = pos;
      while (pos < len && /\s/.test(xml[pos]!)) {
        pos += 1;
      }
      const hadWhitespace = pos > wsStart;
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

      if (!hadWhitespace) {
        errors.push(`${relPath}: malformed XML (missing required whitespace before attribute in <${tagName}>)`);
      }

      const attrStart = pos;
      if (pos < len && /[A-Za-z_:]/.test(xml[pos]!)) {
        pos += 1;
        while (pos < len && /[A-Za-z0-9_:.-]/.test(xml[pos]!)) {
          pos += 1;
        }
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
      if (rawValue.includes("<")) {
        errors.push(`${relPath}: malformed XML (unescaped "<" inside attribute "${attrName}" on <${tagName}>)`);
      }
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

    // Build namespace scope for this element and validate QName prefixes on element + attributes.
    const currentNs = new Set(nsStack[nsStack.length - 1]!);
    for (const attr of attrs) {
      if (attr.name.startsWith("xmlns:")) {
        const nsPrefix = attr.name.slice("xmlns:".length);
        if (nsPrefix.length === 0 || nsPrefix.includes(":") || nsPrefix === "xml" || nsPrefix === "xmlns") {
          errors.push(`${relPath}: malformed XML (invalid namespace declaration "${attr.name}" on <${tagName}>)`);
        } else if (attr.value.trim().length === 0) {
          errors.push(`${relPath}: malformed XML (empty namespace URI for "${attr.name}" on <${tagName}>)`);
        } else {
          currentNs.add(nsPrefix);
        }
      }
    }
    validateQNamePrefix(tagName, currentNs, relPath, `<${tagName}>`, false, errors);
    for (const attr of attrs) {
      validateQNamePrefix(
        attr.name,
        currentNs,
        relPath,
        `attribute "${attr.name}" on <${tagName}>`,
        true,
        errors,
      );
    }

    if (stack.length === 0) {
      rootCount += 1;
    }
    elements.push({ name: tagName, localName: localNameOf(tagName), attrs });
    if (!selfClosing) {
      stack.push(tagName);
      nsStack.push(currentNs);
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

interface CssSegment {
  readonly kind: "normal" | "string";
  readonly raw: string;
}

function isCssHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function consumeCssEscape(css: string, backslashIndex: number): number {
  let i = backslashIndex + 1;
  if (i >= css.length) {
    return i;
  }
  if (isCssHexDigit(css[i]!)) {
    let hexCount = 0;
    while (i < css.length && hexCount < 6 && isCssHexDigit(css[i]!)) {
      i += 1;
      hexCount += 1;
    }
    if (i < css.length) {
      if (css[i] === "\r" && css[i + 1] === "\n") {
        i += 2;
      } else if (
        css[i] === " " ||
        css[i] === "\t" ||
        css[i] === "\n" ||
        css[i] === "\r" ||
        css[i] === "\f"
      ) {
        i += 1;
      }
    }
    return i;
  }
  return i + 1;
}

function tokenizeCssSegments(
  relPath: string,
  cssInput: string,
  contextLabel: string,
  violations: string[],
): CssSegment[] {
  // Unified single-pass CSS tokenizer (normal / single-quoted / double-quoted / comment).
  // Consumes backslash escapes in normal mode BEFORE recognizing quote or comment delimiters
  // so escaped quotes like \" outside strings never open a string (F7).
  const segments: CssSegment[] = [];
  let state: "normal" | "single" | "double" | "comment" = "normal";
  let buf = "";
  let i = 0;

  while (i < cssInput.length) {
    const ch = cssInput[i]!;
    const next = cssInput[i + 1];

    if (state === "normal") {
      if (ch === "\\" && next !== undefined && next !== "\n" && next !== "\r" && next !== "\f") {
        const end = consumeCssEscape(cssInput, i);
        buf += cssInput.slice(i, end);
        i = end;
        continue;
      }
      if (ch === "/" && next === "*") {
        state = "comment";
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        if (buf.length > 0) {
          segments.push({ kind: "normal", raw: buf });
          buf = "";
        }
        state = ch === "'" ? "single" : "double";
        i += 1;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }

    if (state === "comment") {
      if (ch === "*" && next === "/") {
        state = "normal";
        buf += " ";
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // Inside single- or double-quoted string
    const quoteChar = state === "single" ? "'" : '"';
    if (ch === "\\") {
      if (next === "\r" && cssInput[i + 2] === "\n") {
        i += 3;
        continue;
      }
      if (next === "\n" || next === "\r" || next === "\f") {
        i += 2;
        continue;
      }
      if (next !== undefined) {
        const end = consumeCssEscape(cssInput, i);
        buf += cssInput.slice(i, end);
        i = end;
        continue;
      }
      buf += ch;
      i += 1;
      continue;
    }
    if (ch === quoteChar) {
      segments.push({ kind: "string", raw: buf });
      buf = "";
      state = "normal";
      i += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === "\f") {
      violations.push(`${relPath} (${contextLabel}): malformed CSS (unescaped newline in string)`);
      segments.push({ kind: "string", raw: buf });
      buf = "";
      state = "normal";
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }

  if (state === "comment") {
    violations.push(`${relPath} (${contextLabel}): malformed CSS (unclosed comment)`);
  } else if (state === "single" || state === "double") {
    violations.push(`${relPath} (${contextLabel}): malformed CSS (unclosed string)`);
    if (buf.length > 0) {
      segments.push({ kind: "string", raw: buf });
      buf = "";
    }
  }
  if (state === "normal" && buf.length > 0) {
    segments.push({ kind: "normal", raw: buf });
  }
  return segments;
}

function checkCssContent(relPath: string, rawCss: string, contextLabel: string, violations: string[]): void {
  // Single unified tokenization pass strips comments and splits normal/string segments consistently.
  const segments = tokenizeCssSegments(relPath, rawCss, contextLabel, violations);

  // Decode CSS escapes strictly inside each normal/string segment independently so a hex-escaped
  // quote (e.g. \22) inside a string can NEVER close the string or create comments.
  const decodedSegments = segments.map((seg) => ({
    kind: seg.kind,
    value: decodeCssEscapes(seg.raw),
  }));

  // Check forbidden CSS constructs on the concatenation of decoded normal segments (plus URI schemes everywhere).
  const normalCss = decodedSegments
    .filter((s) => s.kind === "normal")
    .map((s) => s.value)
    .join(" ");
  const allCssDecoded = decodedSegments
    .map((s) => (s.kind === "string" ? `"${s.value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : s.value))
    .join("");

  if (/@import\b/i.test(normalCss)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS @import`);
  }
  if (/@font-face\b/i.test(normalCss)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS @font-face`);
  }
  if (/\b(?:javascript|vbscript|data)\s*:/i.test(allCssDecoded)) {
    violations.push(`${relPath} (${contextLabel}): forbidden URI scheme in CSS`);
  }
  if (/expression\s*\(/i.test(normalCss)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS expression()`);
  }
  if (/\b(?:image-set|src)\s*\(/i.test(normalCss)) {
    violations.push(`${relPath} (${contextLabel}): forbidden CSS image-set()/src()`);
  }

  // Segment-aware parser for every CSS url(...) call (only same-document url(#id) allowed).
  for (let idx = 0; idx < decodedSegments.length; idx += 1) {
    const seg = decodedSegments[idx]!;
    if (seg.kind !== "normal") {
      continue;
    }
    const urlStartRe = /\burl\s*\(/gi;
    let match: RegExpExecArray | null;
    while ((match = urlStartRe.exec(seg.value)) !== null) {
      let pos = match.index + match[0].length;
      while (pos < seg.value.length && /\s/.test(seg.value[pos]!)) {
        pos += 1;
      }

      let rawTarget = "";
      if (pos === seg.value.length) {
        // Expect quoted string token immediately followed by ")" in next normal segment.
        const nextStr = decodedSegments[idx + 1];
        const closeSeg = decodedSegments[idx + 2];
        if (nextStr?.kind !== "string" || closeSeg?.kind !== "normal") {
          violations.push(`${relPath} (${contextLabel}): malformed unclosed CSS url(`);
          break;
        }
        rawTarget = nextStr.value.trim();
        let cPos = 0;
        while (cPos < closeSeg.value.length && /\s/.test(closeSeg.value[cPos]!)) {
          cPos += 1;
        }
        if (closeSeg.value[cPos] !== ")") {
          violations.push(
            `${relPath} (${contextLabel}): malformed CSS url() with unexpected trailing content`,
          );
          continue;
        }
      } else {
        const closeParen = seg.value.indexOf(")", pos);
        if (closeParen === -1) {
          violations.push(`${relPath} (${contextLabel}): malformed unclosed CSS url(`);
          break;
        }
        rawTarget = seg.value.slice(pos, closeParen).trim();
        if (/['"(\s]/.test(rawTarget)) {
          violations.push(
            `${relPath} (${contextLabel}): malformed unquoted CSS url("${rawTarget}")`,
          );
          urlStartRe.lastIndex = closeParen + 1;
          continue;
        }
        urlStartRe.lastIndex = closeParen + 1;
      }

      if (!/^#[A-Za-z_][A-Za-z0-9_.-]*$/.test(rawTarget)) {
        violations.push(
          `${relPath} (${contextLabel}): forbidden external or non-fragment CSS url("${rawTarget}") (only same-document url(#id) is allowed)`,
        );
      }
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

function collectSvgFiles(
  dirPath: string,
  rootDir: string,
  out: string[],
  violations: string[],
): void {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    const rel = path.relative(rootDir, dirPath).replaceAll("\\", "/") || ".";
    violations.push(`${rel}: symbolic links are forbidden in SVG asset directories`);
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
      violations.push(`${rel}: symbolic links are forbidden in SVG asset directories`);
      continue;
    }
    if (childStat.isDirectory()) {
      collectSvgFiles(abs, rootDir, out, violations);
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
  if (targetStat.isSymbolicLink()) {
    return {
      scannedCount: 0,
      violations: [`Target path must not be a symbolic link: ${absTarget}`],
    };
  }
  if (!targetStat.isDirectory()) {
    return { scannedCount: 0, violations: [`Target path is not a directory: ${absTarget}`] };
  }

  const violations: string[] = [];
  const assetsDir = path.join(absTarget, "assets");
  let scanRoot = absTarget;
  if (existsSync(assetsDir)) {
    const assetsStat = lstatSync(assetsDir);
    if (assetsStat.isSymbolicLink()) {
      violations.push("assets: symbolic links are forbidden in SVG asset directories");
      return { scannedCount: 0, violations };
    }
    if (assetsStat.isDirectory()) {
      scanRoot = assetsDir;
    }
  }

  const svgRelPaths: string[] = [];
  collectSvgFiles(scanRoot, absTarget, svgRelPaths, violations);
  svgRelPaths.sort();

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
