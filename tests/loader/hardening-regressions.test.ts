import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateCampaignPack } from "../../engine/loader/validate.js";
import { validateCampaignReferentialIntegrity } from "../../engine/loader/validate-integrity.js";
import { checkBoundaries } from "../../scripts/check-boundaries.js";
import {
  loadHashedDenylist,
  runCleanRoomCheck,
  scanContentForCleanRoomViolations,
} from "../../scripts/check-clean-room.js";
import {
  checkLockfileLicenses,
  isLicenseExpressionAllowed,
  runLicenseCheck,
} from "../../scripts/check-licenses.js";

const SANDBOX_DIR = path.resolve(process.cwd(), "examples/minimal-sandbox");

function loadValidPack() {
  const res = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(res.ok, true, res.ok ? undefined : res.errors.join("\n"));
  return res.value;
}

test("R1-P1-5: missions schema and semantic validator reject huge/unbounded maxLetters without hanging", () => {
  const pack = loadValidPack();
  const hugeMission = {
    ...pack.missions[0]!,
    minLetters: 1,
    maxLetters: 9007199254740992,
  };

  const t0 = Date.now();
  const semanticErrors = validateCampaignReferentialIntegrity({
    ...pack,
    missions: [hugeMission, ...pack.missions.slice(1)],
  });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 500, `Expected instant validation, took ${elapsedMs}ms`);
  assert.equal(semanticErrors.some((e) => e.includes("maxLetters")), true);

  const schemaRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: [hugeMission, ...pack.missions.slice(1)] },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(schemaRes.ok, false);
});

test("R1-P2-13: integrity validator enforces starting possession ownership feasibility, unit tier eligibility, and active planet membership in nested victory predicates", () => {
  const pack = loadValidPack();
  const scn0 = pack.scenarios[0]!;

  // 1. Starting possessions with 0 starting insurgent operatives
  const noInsOpsErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [
      {
        ...scn0,
        startingForces: {
          ...scn0.startingForces,
          insurgent: {
            ...scn0.startingForces.insurgent,
            operativeIds: [],
            possessionIds: [pack.possessions.possessions[0]!.id],
          },
        },
      },
    ],
  });
  assert.equal(
    noInsOpsErrors.some((e) => e.includes("starting possessions require at least one")),
    true,
  );

  // 2. Unit template unavailable in scenario tier
  const wrongTierUnit = {
    ...pack.units[0]!,
    availableTiers: ["galactic" as const],
  };
  const tierErrors = validateCampaignReferentialIntegrity({
    ...pack,
    units: [wrongTierUnit, ...pack.units.slice(1)],
  });
  assert.equal(
    tierErrors.some((e) => e.includes('not available in scenario tier "star_system"')),
    true,
  );

  // 3. Nested instantVictory predicate referencing a planet outside activeSystemIds
  const basePlanet = pack.galaxy.systems[0]!.planets[0]!;
  const inactiveSystem = {
    id: "sys_inactive",
    name: "Inactive System",
    planets: [
      {
        ...basePlanet,
        id: "planet_inactive",
        name: "Inactive Planet",
        environs: [
          {
            ...basePlanet.environs[0]!,
            id: "env_inactive",
            name: "Inactive Env",
          },
        ],
      },
    ],
  };
  const victoryErrors = validateCampaignReferentialIntegrity({
    ...pack,
    galaxy: {
      ...pack.galaxy,
      systems: [...pack.galaxy.systems, inactiveSystem],
    },
    scenarios: [
      {
        ...scn0,
        instantVictory: {
          ...scn0.instantVictory,
          insurgent: {
            kind: "all_of",
            predicates: [
              {
                kind: "any_of",
                predicates: [
                  {
                    kind: "specific_planet_plus_others_controlled",
                    role: "insurgent",
                    planetId: "planet_inactive",
                    otherCount: 0,
                  },
                ],
              },
            ],
          },
        },
      },
    ],
  });
  assert.equal(
    victoryErrors.some((e) => e.includes("not in the scenario's active systems")),
    true,
  );
});

test("R1-P3-16: Node loader validates multi-file fragments before merging and rejects duplicate sentryFallbacks", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-loader-test-"));
  try {
    cpSync(SANDBOX_DIR, tmpDir, { recursive: true });
    // Add a second galaxy fragment with a conflicting sentryFallbacks singleton
    writeFileSync(
      path.join(tmpDir, "data/galaxy/extra.json"),
      JSON.stringify({
        sentryFallbacks: { one: "creature_01", two: "creature_01" },
      }),
      "utf8",
    );
    const dupRes = loadCampaignPackFromDir(tmpDir);
    assert.equal(dupRes.ok, false);
    if (!dupRes.ok) {
      assert.equal(
        dupRes.errors.some((e) => e.includes("conflicting duplicate singleton")),
        true,
      );
    }

    // Replace with unknown property in multi-file possessions fragment
    rmSync(path.join(tmpDir, "data/galaxy/extra.json"));
    writeFileSync(
      path.join(tmpDir, "data/possessions/extra.json"),
      JSON.stringify({ bogusKey: [] }),
      "utf8",
    );
    const badFragRes = loadCampaignPackFromDir(tmpDir);
    assert.equal(badFragRes.ok, false);
    if (!badFragRes.ok) {
      assert.equal(
        badFragRes.errors.some((e) => e.includes('unexpected top-level property "bogusKey"')),
        true,
      );
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R1-P2-14: checkBoundaries catches package self-references, static template imports, dynamic imports, and node:module builtins", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-boundary-test-"));
  try {
    writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        name: "starcell-engine",
        exports: {
          ".": { import: "./dist/engine/index.js" },
          "./core/client": { import: "./dist/engine/core/client.js" },
        },
      }),
      "utf8",
    );
    mkdirSync(path.join(tmpDir, "engine/core"), { recursive: true });
    mkdirSync(path.join(tmpDir, "engine/ui/view-model"), { recursive: true });
    writeFileSync(path.join(tmpDir, "engine/index.ts"), 'export * from "./core/host.js";\n', "utf8");
    writeFileSync(path.join(tmpDir, "engine/core/host.ts"), "export const host = 1;\n", "utf8");
    writeFileSync(
      path.join(tmpDir, "engine/ui/view-model/bad.ts"),
      [
        'import { host } from "starcell-engine";',
        "const a = import(`diagnostics_channel`);",
        "export function load(p: string) { return import(p); }",
        "void host; void a;",
      ].join("\n"),
      "utf8",
    );

    const violations = checkBoundaries(tmpDir);
    assert.equal(
      violations.some((v) => v.specifier === "starcell-engine" && v.target === "engine/core/host.ts"),
      true,
    );
    assert.equal(
      violations.some((v) => v.specifier === "diagnostics_channel"),
      true,
    );
    assert.equal(
      violations.some((v) => v.specifier.startsWith("import(") && v.reason.includes("dynamic import")),
      true,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R1-P3-15: clean-room scanner inspects decoded JSON strings and catches untracked binary assets under assets/", () => {
  const denylist = loadHashedDenylist(process.cwd());
  // Unicode-escaped forbidden title inside JSON string value
  const escapedJson = JSON.stringify({ note: "PLACEHOLDER" }).replace(
    "PLACEHOLDER",
    "\\u0066reedom in the galaxy",
  );
  const findings = scanContentForCleanRoomViolations("examples/test.json", escapedJson, denylist);
  assert.equal(
    findings.some((f) => f.includes("decoded JSON string matched forbidden pattern")),
    true,
  );

  // Untracked binary/media asset check under assets/ in an isolated temp git repo
  const tmpRepo = mkdtempSync(path.join(os.tmpdir(), "starcell-cleanroom-test-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpRepo, stdio: "ignore" });
    mkdirSync(path.join(tmpRepo, "scripts"), { recursive: true });
    cpSync(
      path.resolve(process.cwd(), "scripts/clean-room-denylist.json"),
      path.join(tmpRepo, "scripts/clean-room-denylist.json"),
    );
    mkdirSync(path.join(tmpRepo, "assets"), { recursive: true });
    writeFileSync(
      path.join(tmpRepo, "assets/untracked_probe.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
    );
    const res = runCleanRoomCheck(tmpRepo);
    assert.equal(
      res.findings.some((f) => f.includes("assets/untracked_probe.png")),
      true,
    );
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("Item 20: check-licenses verifies repository package-lock.json and rejects copyleft licenses and axe-core", () => {
  assert.equal(isLicenseExpressionAllowed("MIT"), true);
  assert.equal(isLicenseExpressionAllowed("ISC"), true);
  assert.equal(isLicenseExpressionAllowed("Apache-2.0"), true);
  assert.equal(isLicenseExpressionAllowed("BSD-3-Clause"), true);
  assert.equal(isLicenseExpressionAllowed("(MIT OR Apache-2.0)"), true);
  assert.equal(isLicenseExpressionAllowed("MPL-2.0"), false);
  assert.equal(isLicenseExpressionAllowed("GPL-3.0-only"), false);
  assert.equal(isLicenseExpressionAllowed("MIT AND LGPL-2.1"), false);
  assert.equal(isLicenseExpressionAllowed("MIT OR (GPL-3.0-only"), false);

  const repoRes = runLicenseCheck(process.cwd());
  assert.equal(repoRes.violations.length, 0);
  assert.ok(repoRes.checkedCount > 0);

  const badLock = checkLockfileLicenses({
    packages: {
      "node_modules/axe-core": { license: "MPL-2.0" },
      "node_modules/gpl-pkg": { license: "GPL-3.0" },
      "node_modules/good-pkg": { license: "ISC" },
    },
  });
  assert.equal(badLock.violations.length, 2);
});
