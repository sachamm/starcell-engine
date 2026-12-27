import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CAMPAIGN_MODE_ALLOWLIST,
  ENGINE_MODE_ALLOWLIST,
  loadHashedDenylist,
  runCleanRoomCheck,
  scanContentForCleanRoomViolations,
} from "../../scripts/check-clean-room.js";
import { runDeckBalanceCheck, validateDeckBalanceData } from "../../scripts/check-deck-balance.js";
import { runInventoryCheck, validateRequirementsInventory } from "../../scripts/check-inventory.js";
import { runProvenanceCheck } from "../../scripts/check-provenance.js";
import { sanitizeSvgContent } from "../../scripts/sanitize-svg.js";

test("check-inventory validates repo docs/REQUIREMENTS_INVENTORY.json and rejects bad counts or duplicate IDs", () => {
  const repoResult = runInventoryCheck(process.cwd());
  assert.equal(repoResult.ok, true, repoResult.errors.join("; "));
  assert.deepEqual(repoResult.summary.decisionKinds, { t1: 39, t2: 27, t3: 18, total: 84 });
  assert.deepEqual(repoResult.summary.queries, { t1: 18, t2: 11, t3: 5, total: 34 });
  assert.equal(repoResult.summary.variants, 19);
  assert.equal(repoResult.summary.errata, 22);

  const invalid = validateRequirementsInventory({
    schemaVersion: "0.2.0",
    rules: [],
    decisionKinds: [],
    queries: [],
    variants: [],
    errata: [],
  });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some((e) => e.includes("Expected 39 Tier 1 decisionKinds")));
});

test("check-clean-room exact path allowlists never exempt sibling filenames or nested paths", () => {
  const denylist = loadHashedDenylist(process.cwd());
  const thirdPartyTitle = ["Free", "dom in the Gal", "axy"].join("");

  // Verify exact allowlist keys exist and contain no wildcards
  for (const key of [...Object.keys(ENGINE_MODE_ALLOWLIST), ...Object.keys(CAMPAIGN_MODE_ALLOWLIST)]) {
    assert.equal(key.includes("*"), false, `Allowlist key must not contain wildcards: ${key}`);
  }

  // Exact policy path is allowed in engine mode
  assert.deepEqual(
    scanContentForCleanRoomViolations(
      "docs/CLEAN_ROOM_AND_LEGAL.md",
      `Never copy ${thirdPartyTitle}.`,
      denylist,
      { mode: "engine" },
    ),
    [],
  );

  // Sibling filename MUST NOT be exempted
  const siblingFindings = scanContentForCleanRoomViolations(
    "docs/CLEAN_ROOM_AND_LEGAL.md.bak",
    `Never copy ${thirdPartyTitle}.`,
    denylist,
    { mode: "engine" },
  );
  assert.ok(siblingFindings.length > 0, "Sibling filename must not be exempted");

  // Nested path MUST NOT be exempted
  const nestedFindings = scanContentForCleanRoomViolations(
    "nested/docs/CLEAN_ROOM_AND_LEGAL.md",
    `Never copy ${thirdPartyTitle}.`,
    denylist,
    { mode: "engine" },
  );
  assert.ok(nestedFindings.length > 0, "Nested path must not be exempted");

  const nestedReadme = scanContentForCleanRoomViolations(
    "sub/README.md",
    `Contains ${["Free", "hold Pro", "tocol"].join("")} reference.`,
    denylist,
    { mode: "engine" },
  );
  // sub/README.md is not in docs/, engine/, schemas/, examples/, tests/, or scripts/; test under docs/
  void nestedReadme;
  const nestedDocCoupling = scanContentForCleanRoomViolations(
    "docs/sub/README.md",
    `Contains ${["Free", "hold Pro", "tocol"].join("")} reference.`,
    denylist,
    { mode: "engine" },
  );
  assert.ok(nestedDocCoupling.length > 0, "Nested docs/sub/README.md must not be exempted");

  // Campaign mode: strictly docs/CLEAN_ROOM_AND_LEGAL.md and CONTRIBUTING.md
  assert.deepEqual(
    scanContentForCleanRoomViolations(
      "docs/CLEAN_ROOM_AND_LEGAL.md",
      `Never copy ${thirdPartyTitle}.`,
      denylist,
      { mode: "campaign" },
    ),
    [],
  );
  const campaignNested = scanContentForCleanRoomViolations(
    "docs/other/CLEAN_ROOM_AND_LEGAL.md",
    `Never copy ${thirdPartyTitle}.`,
    denylist,
    { mode: "campaign" },
  );
  assert.ok(campaignNested.length > 0, "Campaign mode must not exempt nested CLEAN_ROOM_AND_LEGAL.md");

  const campaignSibling = scanContentForCleanRoomViolations(
    "CONTRIBUTING.md.old",
    `Never copy ${thirdPartyTitle}.`,
    denylist,
    { mode: "campaign" },
  );
  assert.ok(campaignSibling.length > 0, "Campaign mode must not exempt sibling CONTRIBUTING.md.old");
});

test("check-clean-room --mode campaign exempts target pack manifest id/name and rejects third-party IP", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-cr-campaign-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFileSync(
    path.join(tmpDir, "campaign.json"),
    JSON.stringify({ id: "sample-pack", name: "Sample Pack" }),
    "utf8",
  );
  writeFileSync(path.join(tmpDir, "README.md"), "# Sample Pack\nOriginal content only.\n", "utf8");

  const okRes = runCleanRoomCheck(tmpDir, { mode: "campaign" });
  assert.deepEqual(okRes.findings, []);

  const thirdParty = ["A", "valon ", "Hill"].join("");
  writeFileSync(path.join(tmpDir, "README.md"), `# Sample Pack\nPublished by ${thirdParty}.\n`, "utf8");
  const badRes = runCleanRoomCheck(tmpDir, { mode: "campaign" });
  assert.ok(badRes.findings.length > 0);
});

test("sanitize-svg allows clean SVGs with same-document url(#id) and rejects unsafe constructs", () => {
  const cleanIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" preserveAspectRatio="xMidYMid meet">
    <defs><pattern id="pat-a" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="#18212A"/></pattern></defs>
    <rect x="0" y="0" width="48" height="48" fill="url(#pat-a)"/>
  </svg>`;
  assert.deepEqual(sanitizeSvgContent("assets/icons/unit_a.svg", cleanIcon), []);

  // Hardcoded width/height on icon rejected
  const sizedIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48" preserveAspectRatio="xMidYMid meet"></svg>`;
  assert.ok(sanitizeSvgContent("assets/icons/unit_a.svg", sizedIcon).some((v) => v.includes("width/height")));

  // Missing preserveAspectRatio on portrait rejected
  const badPortrait = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"></svg>`;
  assert.ok(sanitizeSvgContent("assets/portraits/p1.svg", badPortrait).some((v) => v.includes("preserveAspectRatio")));

  const unsafePayloads: readonly [string, string][] = [
    ["<script>", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>'],
    ["onclick", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect onclick="x()"/></svg>'],
    ["javascript:", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><a href="javascript:void(0)"/></svg>'],
    ["vbscript:", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><a href="vbscript:msgbox(1)"/></svg>'],
    ["foreignObject", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><foreignObject/></svg>'],
    ["data:", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><use href="data:image/svg+xml,"/></svg>'],
    ["<image>", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image href="x.png"/></svg>'],
    ["<font>", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><font/></svg>'],
    ["@font-face", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@font-face{}</style></svg>'],
    ["<animate>", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><animate attributeName="x"/></svg>'],
    ["<set>", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><set attributeName="x"/></svg>'],
    ["DOCTYPE", '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'],
    ["ENTITY", '<!ENTITY x "y"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'],
    ["CSS external url", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect style="fill:url(https://evil.example/a.svg)"/></svg>'],
    ["CSS @import", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@import url("x.css");</style></svg>'],
    ["external http", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><a href="https://evil.example/x"/></svg>'],
  ];

  for (const [label, svg] of unsafePayloads) {
    const violations = sanitizeSvgContent("assets/maps/m.svg", svg);
    assert.ok(violations.length > 0, `Expected sanitizer to reject ${label}`);
  }
});

test("check-provenance enforces 1:1 bijection, theme-tokens.json inclusion, SPDX allowlist, and orphan check", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-prov-test-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, "assets", "ui"), { recursive: true });
  mkdirSync(path.join(tmpDir, "data", "factions"), { recursive: true });
  writeFileSync(path.join(tmpDir, "assets", "ui", ".gitkeep"), "", "utf8");
  writeFileSync(path.join(tmpDir, "assets", "ui", "README.md"), "# UI\n", "utf8");
  writeFileSync(path.join(tmpDir, "assets", "ui", "theme-tokens.json"), '{"--sc-surface-canvas":"#0B0F14"}', "utf8");
  writeFileSync(
    path.join(tmpDir, "data", "factions", "factions.json"),
    JSON.stringify({ themeTokens: "assets/ui/theme-tokens.json" }),
    "utf8",
  );
  writeFileSync(
    path.join(tmpDir, "assets", "SOURCES.md"),
    [
      "| File Path | Author / Tool | License | Notes / Provenance |",
      "|---|---|---|---|",
      "| `assets/ui/theme-tokens.json` | Contributors | Original (MIT) | Theme tokens |",
    ].join("\n"),
    "utf8",
  );

  const okRes = runProvenanceCheck(tmpDir, { checkOrphans: true });
  assert.equal(okRes.ok, true, okRes.errors.join("; "));
  assert.equal(okRes.assetCount, 1);

  // Disallowed license rejected
  writeFileSync(
    path.join(tmpDir, "assets", "SOURCES.md"),
    [
      "| File Path | Author / Tool | License | Notes / Provenance |",
      "|---|---|---|---|",
      "| `assets/ui/theme-tokens.json` | Contributors | GPL-3.0 | Theme tokens |",
    ].join("\n"),
    "utf8",
  );
  const badLic = runProvenanceCheck(tmpDir);
  assert.equal(badLic.ok, false);
  assert.ok(badLic.errors.some((e) => e.includes("disallowed license")));
});

test("check-deck-balance validates examples/minimal-sandbox and rejects duplicate IDs or unbalanced decks", () => {
  const sandboxRes = runDeckBalanceCheck(path.join("examples", "minimal-sandbox"));
  assert.equal(sandboxRes.ok, true, sandboxRes.errors.join("; "));
  assert.equal(sandboxRes.actionCardCount, 30);

  const badDeck = validateDeckBalanceData(
    [
      {
        id: "dup_1",
        urban: { letters: ["A", "A"], event: { id: "e1" } },
        special: { letters: ["A"], event: { id: "e2" } },
        wild: { letters: ["A"], event: { id: "e3" } },
      },
      {
        id: "dup_1",
        urban: { letters: ["B"], event: { id: "e4" } },
        special: { letters: ["B"], event: { id: "e5" } },
        wild: { letters: ["B"], event: { id: "e6" } },
      },
    ],
    [
      { id: "ge_1", visibility: "private", duration: "immediate" },
      { id: "ge_1", visibility: "public", duration: "invalid" },
    ],
  );
  assert.equal(badDeck.ok, false);
  assert.ok(badDeck.errors.some((e) => e.includes("at least 30 cards")));
  assert.ok(badDeck.errors.some((e) => e.includes("duplicate action card id")));
  assert.ok(badDeck.errors.some((e) => e.includes("duplicate letter")));
  assert.ok(badDeck.errors.some((e) => e.includes("duplicate galactic event id")));
});
