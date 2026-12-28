import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  checkBoundaries,
  extractModuleSpecifiersDetailed,
} from "../../scripts/check-boundaries.js";
import {
  loadHashedDenylist,
  scanContentForCleanRoomViolations,
} from "../../scripts/check-clean-room.js";
import { isLicenseExpressionAllowed } from "../../scripts/check-licenses.js";
import { runProvenanceCheck } from "../../scripts/check-provenance.js";
import { runSvgSanitizer, sanitizeSvgContent } from "../../scripts/sanitize-svg.js";

test("C-P2-10: check-boundaries extracts ImportEqualsDeclaration and rejects unsupported module-loading forms in isolated modules", (t) => {
  const parsed = extractModuleSpecifiersDetailed(
    "engine/core/example.ts",
    [
      'import type Fs = require("node:fs");',
      'const mod = require("node:path");',
      'const builtin = process.getBuiltinModule("fs");',
      'export type T = Fs.Stats;',
    ].join("\n"),
  );
  assert.ok(parsed.specifiers.includes("node:fs"));
  assert.ok(parsed.specifiers.includes("node:path"));
  assert.ok(parsed.unsupportedModuleLoads.length >= 2);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-boundary-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, "engine", "core"), { recursive: true });
  mkdirSync(path.join(tmpDir, "engine", "ai"), { recursive: true });
  writeFileSync(path.join(tmpDir, "engine", "core", "host.ts"), "export const host = 1;\n", "utf8");
  writeFileSync(
    path.join(tmpDir, "engine", "ai", "bad-import-equals.ts"),
    [
      'import type Host = require("../core/host.js");',
      'import type Fs = require("node:fs");',
      'export const x = (globalThis as unknown as { require: (s: string) => unknown }).require("fs");',
      "export type H = typeof Host;",
      "export type F = typeof Fs;",
    ].join("\n"),
    "utf8",
  );

  const violations = checkBoundaries(tmpDir);
  assert.ok(
    violations.some((v) => v.specifier === "node:fs"),
    `Expected node:fs ImportEqualsDeclaration violation, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some((v) => v.target === "engine/core/host.ts"),
    `Expected AI->host ImportEqualsDeclaration violation, got: ${JSON.stringify(violations)}`,
  );
  assert.ok(
    violations.some((v) => v.reason.includes("unsupported module-loading forms")),
    `Expected unsupported module-loading form violation, got: ${JSON.stringify(violations)}`,
  );

  // TA-P3 & F13: bracket element-access and parenthesized module loading forms also rejected
  const bracketParsed = extractModuleSpecifiersDetailed(
    "engine/core/bracket.ts",
    [
      'const a = process["getBuiltinModule"]("node:fs");',
      'const b = globalThis["require"]("node:path");',
      'const c = mod[`createRequire`]("node:url");',
      'const d = (globalThis["require"])("node:fs");',
      'const e = ((process)["getBuiltinModule"])("node:fs");',
    ].join("\n"),
  );
  assert.equal(bracketParsed.unsupportedModuleLoads.length, 5);
  assert.ok(bracketParsed.specifiers.includes("node:fs"));
  assert.ok(bracketParsed.specifiers.includes("node:path"));
  assert.ok(bracketParsed.specifiers.includes("node:url"));
});

test("C-P2-11: check-licenses strictly parses complete SPDX expressions and check-clean-room inspects uppercase .JSON files", () => {
  // Valid SPDX expressions
  assert.equal(isLicenseExpressionAllowed("MIT"), true);
  assert.equal(isLicenseExpressionAllowed("MIT OR Apache-2.0"), true);
  assert.equal(isLicenseExpressionAllowed("(MIT AND ISC) OR BSD-3-Clause"), true);
  assert.equal(isLicenseExpressionAllowed("MIT OR GPL-3.0-only"), true);
  assert.equal(isLicenseExpressionAllowed("MIT AND GPL-3.0-only"), false);

  // Malformed SPDX expressions MUST be rejected (no OR short-circuit bypass)
  assert.equal(isLicenseExpressionAllowed("MIT OR ()"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR (ISC AND)"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR (AND ISC)"), false);
  assert.equal(isLicenseExpressionAllowed("() OR MIT"), false);
  assert.equal(isLicenseExpressionAllowed("MIT ISC"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR"), false);
  assert.equal(isLicenseExpressionAllowed("MIT or ISC"), false);
  assert.equal(isLicenseExpressionAllowed("MIT WITH Classpath-exception-2.0"), false);
  // TA-P3 & F14: malformed/invented identifiers and bare DocumentRef in optional OR branches rejected
  assert.equal(isLicenseExpressionAllowed("MIT OR GPL++"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR FakeLicense-99"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR GPL-Bogus"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR GPL-99.9"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR DocumentRef-foo"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR DocumentRef-doc1:LicenseRef-custom"), true);

  // Clean-room scanner must inspect .JSON / .Json case-insensitively
  const denylist = loadHashedDenylist(process.cwd());
  const upperJsonHits = scanContentForCleanRoomViolations(
    "examples/ROGUE.JSON",
    JSON.stringify({ script: "() => { return 1; }" }),
    denylist,
  );
  assert.ok(
    upperJsonHits.some((h) => h.includes("forbidden executable key")),
    `Expected forbidden executable key in .JSON, got: ${JSON.stringify(upperJsonHits)}`,
  );

  const mixedJsonHits = scanContentForCleanRoomViolations(
    "data/Nested.Json",
    JSON.stringify({ handlerCode: "eval(x)" }),
    denylist,
  );
  assert.ok(
    mixedJsonHits.some((h) => h.includes("forbidden executable key")),
    `Expected forbidden executable key in .Json, got: ${JSON.stringify(mixedJsonHits)}`,
  );
});

test("C-P2-12: sanitize-svg enforces strict XML/CSS rules and both sanitize-svg and check-provenance reject symbolic links", (t) => {
  // 1. Unescaped '&' in text and attributes
  const unescapedAmpText =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>A & B</title></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/a.svg", unescapedAmpText).some((v) =>
      v.includes('unescaped "&"'),
    ),
  );
  const unescapedAmpAttr =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect aria-label="A&B"/></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/b.svg", unescapedAmpAttr).some((v) =>
      v.includes('unescaped "&"'),
    ),
  );

  // 2. Undeclared namespace prefixes on element and attribute
  const undeclaredElNs =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><u:rect width="1" height="1"/></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/c.svg", undeclaredElNs).some((v) =>
      v.includes('undeclared namespace prefix "u"'),
    ),
  );
  const undeclaredAttrNs =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect u:x="1"/></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/d.svg", undeclaredAttrNs).some((v) =>
      v.includes('undeclared namespace prefix "u"'),
    ),
  );

  // 3. Missing required whitespace between attributes
  const noAttrWs = '<svg xmlns="http://www.w3.org/2000/svg"viewBox="0 0 10 10"/>';
  assert.ok(
    sanitizeSvgContent("assets/maps/e.svg", noAttrWs).some((v) =>
      v.includes("missing required whitespace before attribute"),
    ),
  );

  // 4. Restricted CSS fragment-only url(#...) and malformed CSS
  const quotedParenUrl =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{fill:url("https://evil.example/a)b")}</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/f.svg", quotedParenUrl).some((v) =>
      v.includes("forbidden external or non-fragment CSS url"),
    ),
  );
  const unclosedUrl =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{fill:url(#good</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/g.svg", unclosedUrl).some((v) =>
      v.includes("malformed unclosed CSS url"),
    ),
  );
  const imageSetCss =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{background:image-set("a.png" 1x)}</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/h.svg", imageSetCss).some((v) =>
      v.includes("forbidden CSS image-set"),
    ),
  );
  // TA-P2-13: quoted comment delimiters and escaped quotes cannot hide external url()
  const quotedCommentBypass =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{--a:"/*";background:url(evil.svg);--b:"*/"}</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/quoted-comment.svg", quotedCommentBypass).some((v) =>
      v.includes("forbidden external or non-fragment CSS url"),
    ),
  );
  const escapedQuoteBypass =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{--a:"\\"/*";background:url(https://evil.example/x.svg);--b:"*/"}</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/escaped-quote.svg", escapedQuoteBypass).some((v) =>
      v.includes("forbidden external or non-fragment CSS url"),
    ),
  );
  const hexEscapedQuoteBypass =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{--a:"\\22 /*";background:url(evil.svg);--b:"*/"}</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/hex-escaped-quote.svg", hexEscapedQuoteBypass).some((v) =>
      v.includes("forbidden external or non-fragment CSS url"),
    ),
  );
  // F7: escaped quote outside a string in normal mode must NOT open a string and mask external url()
  const normalModeEscapedQuote =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>.x{--a:\\";fill:url(evil.svg);/* " */}</style></svg>';
  assert.ok(
    sanitizeSvgContent("assets/maps/normal-escaped-quote.svg", normalModeEscapedQuote).some((v) =>
      v.includes("forbidden external or non-fragment CSS url"),
    ),
  );
  const validFragmentAndComment =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>/* safe comment */.x{fill:url(#grad_1)}</style></svg>';
  assert.deepEqual(sanitizeSvgContent("assets/maps/valid-css.svg", validFragmentAndComment), []);

  // 5. Symbolic links reported as validation failures in BOTH sanitize-svg and check-provenance
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-symlink-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const outsideDir = path.join(tmpDir, "outside");
  const packDir = path.join(tmpDir, "pack");
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(path.join(packDir, "assets", "icons"), { recursive: true });
  writeFileSync(
    path.join(outsideDir, "escaped.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet"/>',
    "utf8",
  );
  writeFileSync(
    path.join(packDir, "assets", "SOURCES.md"),
    "| File Path | Author / Tool | License | Notes / Provenance |\n|---|---|---|---|\n",
    "utf8",
  );

  // Use directory junction on Windows (works unprivileged) or dir symlink on POSIX
  const linkPath = path.join(packDir, "assets", "linked-dir");
  symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

  const svgRes = runSvgSanitizer(packDir);
  assert.ok(
    svgRes.violations.some((v) => v.toLowerCase().includes("symbolic link")),
    `Expected sanitize-svg to report symlink violation, got: ${JSON.stringify(svgRes.violations)}`,
  );

  const provRes = runProvenanceCheck(packDir);
  assert.equal(provRes.ok, false);
  assert.ok(
    provRes.errors.some((e) => e.toLowerCase().includes("symbolic link")),
    `Expected check-provenance to report symlink error, got: ${JSON.stringify(provRes.errors)}`,
  );
});
