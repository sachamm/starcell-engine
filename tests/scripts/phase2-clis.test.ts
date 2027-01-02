import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import {
  CAMPAIGN_MODE_ALLOWLIST,
  ENGINE_MODE_ALLOWLIST,
  type HashedDenylist,
  loadHashedDenylist,
  runCleanRoomCheck,
  scanContentForCleanRoomViolations,
} from "../../scripts/check-clean-room.js";
import { checkComplianceLedgers } from "../../scripts/check-compliance-ledger.js";
import { runDeckBalanceCheck, validateDeckBalanceData } from "../../scripts/check-deck-balance.js";
import { runInventoryCheck, validateRequirementsInventory } from "../../scripts/check-inventory.js";
import { runProvenanceCheck } from "../../scripts/check-provenance.js";
import { runSvgSanitizer, sanitizeSvgContent } from "../../scripts/sanitize-svg.js";
import { parseCliArgs, runTierSmoke } from "../../scripts/smoke-tiers.js";

test("Province smoke replays the stress scenario from genesis", async () => {
  const loaded = loadCampaignPackFromDir("examples/galactic-stress-sandbox");
  assert.ok(loaded.ok);
  const report = await runTierSmoke(loaded.value, "scn_stress_province", { seeds: 2, multiProfile: true });
  assert.equal(report.seedsRun, 2);
  assert.equal(report.faults, 0, report.errors.join("\n"));
  assert.equal(report.infiniteLoops, 0);
  assert.equal(report.invariantViolations, 0);
  assert.equal(report.replayMismatches, 0, report.errors.join("\n"));
  assert.equal(report.replayParityPercent, 100);
});

test("Province multi-profile smoke is opt-in and preserves the seed count", () => {
  const args = ["--campaign", "examples/galactic-stress-sandbox", "--scenario", "scn_stress_province"];
  assert.equal(parseCliArgs(args).multiProfile, false);
  for (const seeds of [20, 2000]) {
    const parsed = parseCliArgs([...args, "--multi-profile", "--seeds", String(seeds)]);
    assert.equal(parsed.multiProfile, true);
    assert.equal(parsed.seeds, seeds);
  }
});

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

test("check-inventory validates repo docs/REQUIREMENTS_INVENTORY.json and rejects bad counts and duplicate IDs", () => {
  const repoResult = runInventoryCheck(process.cwd());
  assert.equal(repoResult.ok, true, repoResult.errors.join("; "));
  assert.deepEqual(repoResult.summary.decisionKinds, { t1: 39, t2: 27, t3: 18, total: 84 });
  assert.deepEqual(repoResult.summary.queries, { t1: 18, t2: 11, t3: 5, total: 34 });
  assert.equal(repoResult.summary.variants, 19);
  assert.equal(repoResult.summary.errata, 22);

  const dupResult = validateRequirementsInventory({
    schemaVersion: "0.2.0",
    rules: [
      { requirementId: "REQ-DUP", tier: "star_system", subsystem: "a", summary: "s1", verificationStatus: "verified" },
      { requirementId: "REQ-DUP", tier: "star_system", subsystem: "b", summary: "s2", verificationStatus: "verified" },
    ],
    decisionKinds: [],
    queries: [],
    variants: [],
    errata: [],
  });
  assert.equal(dupResult.ok, false);
  assert.ok(dupResult.errors.some((e) => e.includes('duplicate requirementId "REQ-DUP"')));
  assert.ok(dupResult.errors.some((e) => e.includes("Expected 39 Tier 1 decisionKinds")));
});

test("check-clean-room exact path allowlists never exempt sibling filenames or nested paths", () => {
  const denylist = loadHashedDenylist(process.cwd());
  const thirdPartyTitle = ["Free", "dom in the Gal", "axy"].join("");

  for (const key of [...Object.keys(ENGINE_MODE_ALLOWLIST), ...Object.keys(CAMPAIGN_MODE_ALLOWLIST)]) {
    assert.equal(key.includes("*"), false, `Allowlist key must not contain wildcards: ${key}`);
  }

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
  assert.ok(
    scanContentForCleanRoomViolations(
      "docs/CLEAN_ROOM_AND_LEGAL.md.bak",
      `Never copy ${thirdPartyTitle}.`,
      denylist,
      { mode: "engine" },
    ).length > 0,
  );

  // Nested path MUST NOT be exempted
  assert.ok(
    scanContentForCleanRoomViolations(
      "nested/docs/CLEAN_ROOM_AND_LEGAL.md",
      `Never copy ${thirdPartyTitle}.`,
      denylist,
      { mode: "engine" },
    ).length > 0,
  );
  assert.ok(
    scanContentForCleanRoomViolations(
      "docs/sub/README.md",
      `Contains ${["Free", "hold Pro", "tocol"].join("")} reference.`,
      denylist,
      { mode: "engine" },
    ).length > 0,
  );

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
  assert.ok(
    scanContentForCleanRoomViolations(
      "docs/other/CLEAN_ROOM_AND_LEGAL.md",
      `Never copy ${thirdPartyTitle}.`,
      denylist,
      { mode: "campaign" },
    ).length > 0,
  );
  assert.ok(
    scanContentForCleanRoomViolations(
      "CONTRIBUTING.md.old",
      `Never copy ${thirdPartyTitle}.`,
      denylist,
      { mode: "campaign" },
    ).length > 0,
  );
});

test("check-clean-room campaign mode enforces trusted engine denylist, scans untracked git text files, and avoids constituent-word exemptions", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-cr-campaign-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  // 1. Multi-word campaign name with a prohibited constituent word must NOT exempt that word standalone
  const syntheticDenylist: HashedDenylist = {
    version: 1,
    algorithm: "sha256",
    normalization: "lowercase-alnum-space",
    singleWordHashes: [sha256("forbiddenword")],
    multiWordHashes: [sha256("sample pack")],
    maxPhraseWords: 2,
  };
  writeFileSync(
    path.join(tmpDir, "campaign.json"),
    JSON.stringify({ id: "sample-pack", name: "Sample Forbiddenword" }),
    "utf8",
  );
  // Exact full phrase "sample pack" is exempted, while standalone constituent "forbiddenword" is STILL caught
  const phraseOk = scanContentForCleanRoomViolations("README.md", "Welcome to Sample Pack!", syntheticDenylist, {
    mode: "campaign",
    exemptPackTokens: ["sample-pack", "Sample Forbiddenword"],
  });
  assert.deepEqual(phraseOk, []);

  const constituentCaught = scanContentForCleanRoomViolations(
    "README.md",
    "Unrelated mention of forbiddenword alone.",
    syntheticDenylist,
    {
      mode: "campaign",
      exemptPackTokens: ["sample-pack", "Sample Forbiddenword"],
    },
  );
  assert.ok(constituentCaught.length > 0, "Prohibited constituent word must not be globally exempted");

  // 2. Target-supplied fake denylist in campaign mode MUST be ignored in favor of engine denylist
  mkdirSync(path.join(tmpDir, "scripts"), { recursive: true });
  writeFileSync(
    path.join(tmpDir, "scripts", "clean-room-denylist.json"),
    JSON.stringify({
      version: 1,
      algorithm: "sha256",
      normalization: "test",
      singleWordHashes: [sha256("nonexistent_fake_word")],
      multiWordHashes: [sha256("nonexistent fake phrase")],
      maxPhraseWords: 2,
    }),
    "utf8",
  );
  // 3. Git-managed campaign with tracked clean file + untracked text file containing prohibited IP
  execFileSync("git", ["init", "-q"], { cwd: tmpDir });
  writeFileSync(path.join(tmpDir, "README.md"), "# Sample Pack\nClean tracked file.\n", "utf8");
  execFileSync("git", ["add", "README.md", "campaign.json"], { cwd: tmpDir });

  const thirdParty = ["A", "valon ", "Hill"].join("");
  writeFileSync(path.join(tmpDir, "untracked-notes.md"), `Unstaged mention of ${thirdParty}.\n`, "utf8");
  const gitRes = runCleanRoomCheck(tmpDir, { mode: "campaign" });
  assert.ok(
    gitRes.findings.some((f) => f.includes("untracked-notes.md")),
    "Untracked text files in a Git repo must be content-scanned",
  );
});

test("sanitize-svg allows clean SVGs with url(#id), catches XML/namespace/entity evasions, and rejects missing targets", (t) => {
  const cleanIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" preserveAspectRatio="xMidYMid meet">
    <defs><pattern id="pat-a" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="4" fill="#18212A"/></pattern></defs>
    <rect x="0" y="0" width="48" height="48" fill="url(#pat-a)" aria-label="A > B"/>
  </svg>`;
  assert.deepEqual(sanitizeSvgContent("assets/icons/unit_a.svg", cleanIcon), []);

  const sizedIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="48" height="48" preserveAspectRatio="xMidYMid meet"></svg>`;
  assert.ok(sanitizeSvgContent("assets/icons/unit_a.svg", sizedIcon).some((v) => v.includes("width/height")));

  const badPortrait = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"></svg>`;
  assert.ok(sanitizeSvgContent("assets/portraits/p1.svg", badPortrait).some((v) => v.includes("preserveAspectRatio")));

  const unsafePayloads: readonly [string, string][] = [
    ["<script>", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script></svg>'],
    ["namespace-qualified <svg:script>", '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><s:script>alert(1)</s:script></svg>'],
    ["entity-encoded javascript:", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><a href="&#x6a;avascript:alert(1)"/></svg>'],
    ["quoted '>' hiding onclick", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect data-x="1>2" onclick="alert(1)"/></svg>'],
    ["malformed unclosed tag", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect></svg>'],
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
    ["split <style> across text+CDATA", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>@im<![CDATA[port url("x.css");]]></style></svg>'],
    ["duplicate attribute", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" viewBox="0 0 10 10"/>'],
    ["prefixed root element", '<foo:svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'],
    ["text outside root", 'junk<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'],
    ["unresolved entity", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>&unknownEntity;</title></svg>'],
    ["external http", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><a href="https://evil.example/x"/></svg>'],
  ];

  for (const [label, svg] of unsafePayloads) {
    const violations = sanitizeSvgContent("assets/maps/m.svg", svg);
    assert.ok(violations.length > 0, `Expected sanitizer to reject ${label}`);
  }

  // Nonexistent target directory MUST fail
  const missingTarget = path.join(os.tmpdir(), "starcell-nonexistent-svg-dir-12345");
  const missingRes = runSvgSanitizer(missingTarget);
  assert.ok(missingRes.violations.some((v) => v.includes("does not exist")));

  // Ordinary file as target MUST fail
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-svg-file-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, "not-a-dir.txt");
  writeFileSync(filePath, "hello", "utf8");
  const fileRes = runSvgSanitizer(filePath);
  assert.ok(fileRes.violations.some((v) => v.includes("not a directory")));
});

test("check-provenance enforces 1:1 bijection, SPDX allowlist, and exact JSON-decoded orphan matching", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-prov-test-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, "assets", "ui"), { recursive: true });
  mkdirSync(path.join(tmpDir, "assets", "icons"), { recursive: true });
  mkdirSync(path.join(tmpDir, "data", "factions"), { recursive: true });
  writeFileSync(path.join(tmpDir, "assets", "ui", ".gitkeep"), "", "utf8");
  writeFileSync(path.join(tmpDir, "assets", "ui", "README.md"), "# UI\n", "utf8");
  writeFileSync(path.join(tmpDir, "assets", "ui", "theme-tokens.json"), '{"--sc-surface-canvas":"#0B0F14"}', "utf8");
  writeFileSync(path.join(tmpDir, "assets", "icons", "unit.svg"), "<svg/>", "utf8");
  writeFileSync(
    path.join(tmpDir, "data", "factions", "factions.json"),
    // JSON-escaped slash for theme-tokens.json; overlapping filename unit.svg.backup must NOT match unit.svg!
    '{"themeTokens":"assets\\/ui\\/theme-tokens.json","other":"assets/icons/unit.svg.backup"}',
    "utf8",
  );
  writeFileSync(
    path.join(tmpDir, "assets", "SOURCES.md"),
    [
      "| File Path | Author / Tool | License | Notes / Provenance |",
      "|---|---|---|---|",
      "| `assets/ui/theme-tokens.json` | Contributors | Original (MIT) | Theme tokens |",
      "| `assets/icons/unit.svg` | Contributors | MIT | Unit icon |",
    ].join("\n"),
    "utf8",
  );

  // Without --check-orphans: bijection passes
  assert.equal(runProvenanceCheck(tmpDir).ok, true);

  // With --check-orphans: theme-tokens.json matches via JSON decoding, while unit.svg is detected as orphan!
  const orphanRes = runProvenanceCheck(tmpDir, { checkOrphans: true });
  assert.equal(orphanRes.ok, false);
  assert.ok(orphanRes.errors.some((e) => e.includes('Orphan asset') && e.includes('assets/icons/unit.svg')));
  assert.equal(orphanRes.errors.some((e) => e.includes('theme-tokens.json')), false);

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
  assert.ok(badLic.errors.some((e) => e.includes('Untracked asset missing from assets/SOURCES.md: "assets/icons/unit.svg"')));
});

test("check-deck-balance handles null events, rejects malformed deck collections, and validates examples/minimal-sandbox", (t) => {
  const sandboxRes = runDeckBalanceCheck(path.join("examples", "minimal-sandbox"));
  assert.equal(sandboxRes.ok, true, sandboxRes.errors.join("; "));
  assert.equal(sandboxRes.actionCardCount, 30);

  // Null event must return structured error instead of throwing TypeError
  const badDeck = validateDeckBalanceData(
    [
      {
        id: "dup_1",
        urban: { letters: ["A", "A"], event: null },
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
  assert.ok(badDeck.errors.some((e) => e.includes("missing or invalid event object/id")));
  assert.ok(badDeck.errors.some((e) => e.includes("at least 30 cards")));
  assert.ok(badDeck.errors.some((e) => e.includes("duplicate action card id")));
  assert.ok(badDeck.errors.some((e) => e.includes("duplicate letter")));
  assert.ok(badDeck.errors.some((e) => e.includes("duplicate galactic event id")));

  // Malformed non-array galacticEvents property must NOT be silently ignored
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-deck-malformed-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(path.join(tmpDir, "data", "events"), { recursive: true });
  writeFileSync(
    path.join(tmpDir, "data", "events", "bad.json"),
    JSON.stringify({ actionCards: [], galacticEvents: { not: "an array" } }),
    "utf8",
  );
  const malformedRes = runDeckBalanceCheck(tmpDir);
  assert.equal(malformedRes.ok, false);
  assert.ok(malformedRes.errors.some((e) => e.includes('"galacticEvents" must be an array')));
});

test("sanitize-svg decodes CSS escapes on presentation attributes before checking urls", () => {
  const escapedExternal =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" preserveAspectRatio="xMidYMid meet"><rect width="32" height="32" fill="u\\72l(other.svg#paint)"/></svg>';
  const badRes = sanitizeSvgContent("assets/icons/escaped.svg", escapedExternal);
  assert.ok(
    badRes.some((v) => v.includes("forbidden external or non-fragment CSS url")),
    `Expected forbidden external CSS url violation, got: ${badRes.join("; ")}`,
  );

  const escapedLocal =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" preserveAspectRatio="xMidYMid meet"><rect width="32" height="32" fill="u\\72l(#valid-grad)"/></svg>';
  const okRes = sanitizeSvgContent("assets/icons/escaped-ok.svg", escapedLocal);
  assert.deepEqual(okRes, []);

  const xmlBaseSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" xml:base="other.svg"><use href="#shape"/></svg>';
  const xmlBaseRes = sanitizeSvgContent("assets/maps/base.svg", xmlBaseSvg);
  assert.ok(
    xmlBaseRes.some((v) => v.includes("forbidden XML base override")),
    `Expected forbidden XML base override violation, got: ${xmlBaseRes.join("; ")}`,
  );

  const nonBaseAttrs =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" baseProfile="full"><filter id="f"><feTurbulence baseFrequency="0.5"/></filter></svg>';
  assert.deepEqual(sanitizeSvgContent("assets/maps/no-false-positive.svg", nonBaseAttrs), []);
});

test("check-provenance --check-orphans discovers JSON through manifest domain paths", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-prov-manifest-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, "assets", "icons"), { recursive: true });
  mkdirSync(path.join(tmpDir, "catalog"), { recursive: true });
  mkdirSync(path.join(tmpDir, "data"), { recursive: true });

  writeFileSync(path.join(tmpDir, "assets", "icons", "live.svg"), "<svg/>", "utf8");
  writeFileSync(path.join(tmpDir, "assets", "icons", "orphan.svg"), "<svg/>", "utf8");
  writeFileSync(
    path.join(tmpDir, "assets", "SOURCES.md"),
    [
      "| File Path | Author / Tool | License | Notes / Provenance |",
      "|---|---|---|---|",
      "| `assets/icons/live.svg` | Contributors | MIT | Live icon |",
      "| `assets/icons/orphan.svg` | Contributors | MIT | Orphan icon |",
    ].join("\n"),
    "utf8",
  );

  const emptyJson = "{}";
  writeFileSync(path.join(tmpDir, "catalog", "galaxy.json"), emptyJson, "utf8");
  writeFileSync(
    path.join(tmpDir, "catalog", "factions.json"),
    JSON.stringify({ crest: "assets/icons/live.svg" }),
    "utf8",
  );
  writeFileSync(path.join(tmpDir, "catalog", "characters.json"), emptyJson, "utf8");
  writeFileSync(path.join(tmpDir, "catalog", "missions.json"), emptyJson, "utf8");
  writeFileSync(path.join(tmpDir, "catalog", "events.json"), emptyJson, "utf8");
  writeFileSync(path.join(tmpDir, "catalog", "units.json"), emptyJson, "utf8");
  writeFileSync(path.join(tmpDir, "catalog", "possessions.json"), emptyJson, "utf8");
  writeFileSync(path.join(tmpDir, "catalog", "scenarios.json"), emptyJson, "utf8");
  // Stray unused file under data/ must NOT keep orphan.svg alive when campaign.json is present
  writeFileSync(
    path.join(tmpDir, "data", "unused.json"),
    JSON.stringify({ icon: "assets/icons/orphan.svg" }),
    "utf8",
  );
  writeFileSync(
    path.join(tmpDir, "campaign.json"),
    JSON.stringify({
      schemaVersion: "0.2.0",
      id: "manifest-orphan-test",
      name: "Manifest Orphan Test",
      version: "0.2.0",
      engineVersion: ">=0.2.0-alpha.1 <1.0.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "catalog/galaxy.json",
        factions: "catalog/factions.json",
        characters: "catalog/characters.json",
        missions: "catalog/missions.json",
        events: "catalog/events.json",
        units: "catalog/units.json",
        possessions: "catalog/possessions.json",
        scenarios: "catalog/scenarios.json",
      },
    }),
    "utf8",
  );

  const res = runProvenanceCheck(tmpDir, { checkOrphans: true });
  assert.equal(res.ok, false);
  assert.equal(
    res.errors.some((e) => e.includes("assets/icons/live.svg")),
    false,
    `Expected live.svg referenced in catalog/factions.json to pass, got: ${res.errors.join("; ")}`,
  );
  assert.ok(
    res.errors.some((e) => e.includes("Orphan asset") && e.includes("assets/icons/orphan.svg")),
    `Expected orphan.svg referenced only in unused data/unused.json to fail, got: ${res.errors.join("; ")}`,
  );
});

test("Phase 2 CLI entrypoints reject unknown flags and missing option values with nonzero exit", () => {
  const cliCases: readonly [string, readonly string[]][] = [
    ["dist/scripts/sanitize-svg.js", ["--target"]],
    ["dist/scripts/sanitize-svg.js", ["--unknown-flag"]],
    ["dist/scripts/check-provenance.js", ["--target"]],
    ["dist/scripts/check-deck-balance.js", ["--unknown"]],
    ["dist/scripts/check-clean-room.js", ["--mode", "invalid"]],
  ];
  for (const [scriptRel, args] of cliCases) {
    assert.throws(() => {
      execFileSync(process.execPath, [path.resolve(scriptRel), ...args], { stdio: "pipe" });
    });
  }
});

test("L-P2-13: checkComplianceLedgers requires explicit coverage under --strict-engine, actual *.test.ts/*.spec.ts files, and ID/testRef evidence", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-ledger-hardening-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFileSync(
    path.join(tmpDir, "audit.json"),
    JSON.stringify({
      schemaVersion: 1,
      ledger: "audit",
      entries: [
        {
          id: "ERR-01",
          status: "verified",
          sourceClass: "official",
          // intentionally omitted coverage
          tests: ["tests/compliance/errata/errata-faq.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "ERR-02",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          // non-test file must be rejected
          tests: ["package.json"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "ERR-999-MISSING",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          // real test file, but requirement ID never appears in it
          tests: ["tests/compliance/errata/errata-faq.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "SS-FAKE-01",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/compliance/errata/errata-faq.test.ts"],
          testRefs: ["Nonexistent Test Title"],
          approvedBy: null,
          approvalRef: null,
        },
      ],
    }),
    "utf8",
  );

  const relDir = path.relative(process.cwd(), tmpDir).replaceAll("\\", "/");
  const nonStrict = checkComplianceLedgers(process.cwd(), {
    ledgerDirRel: relDir,
    strictEngineCoverage: false,
  });
  // Omitted coverage MUST NOT be auto-counted as "engine"
  assert.equal(nonStrict.missingCoverageCount, 1);
  assert.equal(nonStrict.coverageCounts.engine, 3);
  assert.ok(nonStrict.errors.some((e) => e.includes("ERR-02") && e.includes("*.test.ts")));
  assert.ok(nonStrict.errors.some((e) => e.includes("ERR-999-MISSING") && e.includes("does not appear")));
  assert.ok(nonStrict.errors.some((e) => e.includes("SS-FAKE-01") && e.includes("testRef")));

  const strict = checkComplianceLedgers(process.cwd(), {
    ledgerDirRel: relDir,
    strictEngineCoverage: true,
  });
  assert.ok(
    strict.errors.some((e) => e.includes("ERR-01") && e.includes('missing required "coverage"')),
  );
});

test("Pre-review P2-5: checkComplianceLedgers rejects test.skip, test.todo, test.describe, { skip: true }, and comment-only requirement IDs", (t) => {
  const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "starcell-ledger-skip-"));
  t.after(() => rmSync(tmpRepo, { recursive: true, force: true }));

  mkdirSync(path.join(tmpRepo, "tests", "compliance", "ledger"), { recursive: true });
  writeFileSync(
    path.join(tmpRepo, "tests", "fake.test.ts"),
    [
      'import test from "node:test";',
      "// REQ-COMMENT-ONLY: mentioned only in a comment",
      'test.skip("REQ-SKIP-01: skipped dot test", () => {});',
      'test.todo("REQ-TODO-01: todo dot test");',
      'test.describe("REQ-DESC-01: suite only", () => {});',
      'test("REQ-OPT-SKIP: options skip", { skip: true }, () => {});',
      'describe.skip("disabled suite", () => { test("REQ-SUITE-SKIP-01: nested in describe.skip", () => {}); });',
      'test.describe.skip("disabled test.describe", () => { test("REQ-SUITE-SKIP-02: nested in test.describe.skip", () => {}); });',
      'describe("options disabled suite", { skip: true }, () => { test("REQ-SUITE-SKIP-03: nested in describe options skip", () => {}); });',
      'test("REQ-REAL-01: real executable test", () => {});',
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    path.join(tmpRepo, "tests", "compliance", "ledger", "check.json"),
    JSON.stringify({
      schemaVersion: 1,
      ledger: "check",
      entries: [
        {
          id: "REQ-COMMENT-ONLY",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-SKIP-01",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          testRefs: ["REQ-SKIP-01: skipped dot test"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-TODO-01",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          testRefs: ["REQ-TODO-01: todo dot test"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-DESC-01",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          testRefs: ["REQ-DESC-01: suite only"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-OPT-SKIP",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          testRefs: ["REQ-OPT-SKIP: options skip"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-SUITE-SKIP-01",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-SUITE-SKIP-02",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-SUITE-SKIP-03",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
        {
          id: "REQ-REAL-01",
          status: "verified",
          sourceClass: "official",
          coverage: "engine",
          tests: ["tests/fake.test.ts"],
          approvedBy: null,
          approvalRef: null,
        },
      ],
    }),
    "utf8",
  );

  const res = checkComplianceLedgers(tmpRepo, { strictEngineCoverage: true });
  assert.ok(res.errors.some((e) => e.includes("REQ-COMMENT-ONLY")));
  assert.ok(res.errors.some((e) => e.includes("REQ-SKIP-01")));
  assert.ok(res.errors.some((e) => e.includes("REQ-TODO-01")));
  assert.ok(res.errors.some((e) => e.includes("REQ-DESC-01")));
  assert.ok(res.errors.some((e) => e.includes("REQ-OPT-SKIP")));
  assert.ok(res.errors.some((e) => e.includes("REQ-SUITE-SKIP-01")));
  assert.ok(res.errors.some((e) => e.includes("REQ-SUITE-SKIP-02")));
  assert.ok(res.errors.some((e) => e.includes("REQ-SUITE-SKIP-03")));
  assert.equal(res.errors.some((e) => e.includes("REQ-REAL-01")), false);
});

test("R-P2-14: check-inventory validates required evidence fields and known query/variant names", () => {
  const result = validateRequirementsInventory({
    schemaVersion: "0.2.0",
    generatedForPhase: "test",
    counts: {
      tier1DecisionKinds: 0,
      tier2DecisionKinds: 0,
      tier3DecisionKinds: 0,
      totalDecisionKinds: 0,
      tier1Queries: 1,
      tier2Queries: 1,
      tier3Queries: 0,
      totalQueries: 2,
      variants: 1,
      errata: 1,
    },
    rules: [
      {
        requirementId: "REQ-RULE-1",
        tier: "star_system",
        profile: ["standard"],
        subsystem: "combat",
        summary: "Test rule",
        preconditions: "",
        transition: "",
        exceptions: "",
        observability: "",
        testIds: [],
        verificationStatus: "verified",
      },
    ],
    decisionKinds: [],
    queries: [
      {
        requirementId: "REQ-Q-BAD-T1",
        queryName: "previewNotARealTier1Query",
        tier: "star_system",
        subsystem: "",
        verificationStatus: "verified",
      },
      {
        requirementId: "REQ-Q-BAD-T2",
        queryName: "previewNotARealTier2Query",
        tier: "province",
        subsystem: "space",
        verificationStatus: "planned",
      },
    ],
    variants: [
      {
        requirementId: "REQ-VAR-BAD",
        variantId: "VAR-OB-01",
        flag: "wrongFlagName",
        profile: ["extended_overhaul"],
        applicableTiers: ["galactic"],
        summary: "",
        verificationStatus: "verified",
      },
    ],
    errata: [
      {
        requirementId: "REQ-ERR-BAD",
        errataId: "ERR-01",
        applicableTiers: [],
        summary: "",
        verificationStatus: "verified",
      },
    ],
  });

  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("invalid profile")));
  assert.ok(result.errors.some((e) => e.includes("missing preconditions")));
  assert.ok(result.errors.some((e) => e.includes("verified rule must list at least one testId")));
  assert.ok(result.errors.some((e) => e.includes("previewNotARealTier1Query")));
  assert.ok(result.errors.some((e) => e.includes("previewNotARealTier2Query")));
  assert.ok(result.errors.some((e) => e.includes("does not match VARIANT_CATALOG flag")));
  assert.ok(result.errors.some((e) => e.includes("errata[0]: applicableTiers")));
});
