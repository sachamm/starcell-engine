import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverJsonFilesDeterministic } from "../../engine/loader/fs-utils.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateAgainstSchema, validateCampaignPack } from "../../engine/loader/validate.js";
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

test("L-P1-1: rejects unsafe huge starting/reinforcement unit counts (9007199254740992) and aggregate unitPoolLimits overflow", () => {
  const pack = loadValidPack();
  const scn0 = pack.scenarios[0]!;

  // 1. Unsafe integer 9007199254740992 in startingForces (both semantic & schema)
  const hugeStartingScenario = {
    ...scn0,
    startingForces: {
      ...scn0.startingForces,
      hegemony: {
        ...scn0.startingForces.hegemony,
        units: [{ unitTemplateId: "unit_heg_militia", count: 9007199254740992 }],
      },
    },
  };
  const hugeSemErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [hugeStartingScenario],
  });
  assert.equal(
    hugeSemErrors.some((e) => e.includes("startingForces.hegemony.units[0].count")),
    true,
  );

  const hugeSchemaRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: [hugeStartingScenario] },
  });
  assert.equal(hugeSchemaRes.ok, false);

  // 2. Unsafe integer 9007199254740992 in reinforcements
  const hugeReinfScenario = {
    ...scn0,
    reinforcements: [
      {
        ...scn0.reinforcements[0]!,
        count: 9007199254740992,
      },
    ],
  };
  const hugeReinfSemErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [hugeReinfScenario],
  });
  assert.equal(
    hugeReinfSemErrors.some((e) => e.includes("reinforcements[0].count")),
    true,
  );
  const hugeReinfSchemaRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: [hugeReinfScenario] },
  });
  assert.equal(hugeReinfSchemaRes.ok, false);

  // 3. Aggregate startingForces overflow across split duplicate template entries exceeding unitPoolLimits
  // unit_heg_line pool limit is 6 in minimal-sandbox; 4 + 3 = 7 > 6
  const poolOverflowScenario = {
    ...scn0,
    startingForces: {
      ...scn0.startingForces,
      hegemony: {
        ...scn0.startingForces.hegemony,
        units: [
          { unitTemplateId: "unit_heg_line", count: 4 },
          { unitTemplateId: "unit_heg_line", count: 3 },
        ],
      },
    },
  };
  const overflowErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [poolOverflowScenario],
  });
  assert.equal(
    overflowErrors.some((e) => e.includes("aggregate count (7)") && e.includes("unitPoolLimits (6)")),
    true,
  );
});

test("L-P1-2: constrains open schema dictionaries and recursively rejects JSON-decoded __proto__, constructor, and prototype keys", () => {
  const pack = loadValidPack();

  // 1. JSON-decoded __proto__ inside factions.rebellionSpawnCostTables is rejected
  const factionsWithProto = structuredClone(pack.factions) as unknown as {
    factions: Record<string, unknown>[];
  };
  factionsWithProto.factions[0]!["rebellionSpawnCostTables"] = JSON.parse(
    '{"__proto__":{"polluted":1},"standard":{"hegemony_controlled":1}}',
  );
  const protoFactionsRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: factionsWithProto,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(protoFactionsRes.ok, false);
  if (!protoFactionsRes.ok) {
    assert.equal(
      protoFactionsRes.errors.some((e) => e.includes('forbidden prototype key "__proto__"')),
      true,
    );
  }

  // 2. Arbitrary nested object / non-integer in rebellionSpawnCostTables is rejected by schema
  const badCostTableFactions = structuredClone(pack.factions) as unknown as {
    factions: Record<string, unknown>[];
  };
  badCostTableFactions.factions[0]!["rebellionSpawnCostTables"] = {
    standard: { hegemony_controlled: "not_an_integer" },
  };
  const badCostRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: badCostTableFactions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(badCostRes.ok, false);

  // 3. Unknown table name and JSON-decoded __proto__ / constructor in scenarios.ruleset.tableOverrides rejected
  const badTableScn = structuredClone(pack.scenarios) as unknown as Record<string, unknown>[];
  (badTableScn[0]!["ruleset"] as Record<string, unknown>)["tableOverrides"] = JSON.parse(
    '{"detection":{"__proto__":"U","constructor":"D"},"bogusTable":{"1":"2"}}',
  );
  const badTableRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: badTableScn },
  });
  assert.equal(badTableRes.ok, false);
  if (!badTableRes.ok) {
    assert.equal(
      badTableRes.errors.some((e) => e.includes('forbidden prototype key "__proto__"')),
      true,
    );
    assert.equal(
      badTableRes.errors.some((e) => e.includes('forbidden prototype key "constructor"')),
      true,
    );
  }
});

test("L-P1-3: validates starFaringPopulations and populationHomeworlds with prototype-safe lookups in single-file & multi-file packs (including constructor)", () => {
  const pack = loadValidPack();
  const planet0Id = pack.galaxy.systems[0]!.planets[0]!.id;

  // 1. Single-file: "constructor" in planet.starFaringPopulations rejected even when populationHomeworlds is valid
  const galaxyCtorPop = structuredClone(pack.galaxy) as unknown as Record<string, unknown>;
  galaxyCtorPop["populationHomeworlds"] = { pop_valid: [planet0Id] };
  ((galaxyCtorPop["systems"] as Record<string, unknown>[])[0]!["planets"] as Record<string, unknown>[])[0]![
    "starFaringPopulations"
  ] = ["constructor"];
  const singleCtorRes = validateCampaignPack({
    manifest: { ...pack.manifest, schemaVersion: "0.2.0" },
    galaxy: galaxyCtorPop,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(singleCtorRes.ok, false);
  if (!singleCtorRes.ok) {
    assert.equal(
      singleCtorRes.errors.some((e) => e.includes('forbidden prototype key "constructor"')),
      true,
    );
  }

  // 2. Single-file: undeclared starFaringPopulation rejected when populationHomeworlds is declared
  const galaxyUnknownPop = structuredClone(pack.galaxy) as unknown as Record<string, unknown>;
  galaxyUnknownPop["populationHomeworlds"] = { pop_valid: [planet0Id] };
  ((galaxyUnknownPop["systems"] as Record<string, unknown>[])[0]!["planets"] as Record<string, unknown>[])[0]![
    "starFaringPopulations"
  ] = ["pop_undeclared"];
  const unknownPopRes = validateCampaignPack({
    manifest: { ...pack.manifest, schemaVersion: "0.2.0" },
    galaxy: galaxyUnknownPop,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(unknownPopRes.ok, false);
  if (!unknownPopRes.ok) {
    assert.equal(
      unknownPopRes.errors.some((e) => e.includes('unknown star-faring population "pop_undeclared"')),
      true,
    );
  }

  // 3. Multi-file: "constructor" key in galaxy populationHomeworlds fragment rejected cleanly
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-pop-multifile-"));
  try {
    cpSync(SANDBOX_DIR, tmpDir, { recursive: true });
    writeFileSync(
      path.join(tmpDir, "data/galaxy/z-ctor-homeworlds.json"),
      JSON.stringify({
        populationHomeworlds: {
          constructor: [planet0Id],
        },
      }),
      "utf8",
    );
    const multiRes = loadCampaignPackFromDir(tmpDir);
    assert.equal(multiRes.ok, false);
    if (!multiRes.ok) {
      assert.equal(
        multiRes.errors.some((e) => e.includes('forbidden prototype key "constructor"')),
        true,
      );
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L-P2-4: enforces unique starting transportIds, 1:1 ownership, active-owner membership, and exclusive-pilot compatibility", () => {
  const pack = loadValidPack();
  const scn0 = pack.scenarios[0]!;

  // 1. Duplicate starting transportIds rejected by schema AND integrity validator
  const dupTransportScn = {
    ...scn0,
    startingForces: {
      ...scn0.startingForces,
      insurgent: {
        ...scn0.startingForces.insurgent,
        transportIds: ["tr_ins_explorer", "tr_ins_explorer"],
      },
      hegemony: {
        ...scn0.startingForces.hegemony,
        transportIds: ["tr_heg_standard", "tr_heg_standard"],
      },
    },
  };
  const dupSchemaRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: [dupTransportScn] },
  });
  assert.equal(dupSchemaRes.ok, false);
  const dupSemErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [dupTransportScn],
  });
  assert.equal(
    dupSemErrors.some((e) => e.includes('duplicate starting transport "tr_ins_explorer"')),
    true,
  );
  assert.equal(
    dupSemErrors.some((e) => e.includes('duplicate starting transport "tr_heg_standard"')),
    true,
  );

  // 2. Active-owner membership: transport ownerOperativeId not in startingForces.insurgent.operativeIds
  const missingOwnerScn = {
    ...scn0,
    startingForces: {
      ...scn0.startingForces,
      insurgent: {
        ...scn0.startingForces.insurgent,
        operativeIds: scn0.startingForces.insurgent.operativeIds.filter((id) => id !== "op_ins_01"),
      },
    },
  };
  const missingOwnerErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [missingOwnerScn],
  });
  assert.equal(
    missingOwnerErrors.some(
      (e) => e.includes('ownerOperativeId "op_ins_01"') && e.includes("not an active starting insurgent operative"),
    ),
    true,
  );

  // 3. 1:1 transport ownership: two starting transports owned by the same operative
  const extraOwnedTransport = {
    ...pack.possessions.transports[0]!,
    id: "tr_ins_second_owned",
    ownerOperativeId: "op_ins_01",
  };
  const multiOwnerErrors = validateCampaignReferentialIntegrity({
    ...pack,
    possessions: {
      ...pack.possessions,
      transports: [...pack.possessions.transports, extraOwnedTransport],
    },
    scenarios: [
      {
        ...scn0,
        startingForces: {
          ...scn0.startingForces,
          insurgent: {
            ...scn0.startingForces.insurgent,
            transportIds: [...scn0.startingForces.insurgent.transportIds, "tr_ins_second_owned"],
          },
        },
      },
    ],
  });
  assert.equal(
    multiOwnerErrors.some((e) => e.includes("cannot own multiple starting transports")),
    true,
  );

  // 4. Exclusive-pilot compatibility: exclusivePilotId missing from starting ops OR mismatched with ownerOperativeId
  const missingExclPilotScn = {
    ...scn0,
    startingForces: {
      ...scn0.startingForces,
      hegemony: {
        ...scn0.startingForces.hegemony,
        operativeIds: scn0.startingForces.hegemony.operativeIds.filter((id) => id !== "op_heg_01"),
      },
    },
  };
  const missingExclErrors = validateCampaignReferentialIntegrity({
    ...pack,
    scenarios: [missingExclPilotScn],
  });
  assert.equal(
    missingExclErrors.some(
      (e) => e.includes('exclusivePilotId "op_heg_01"') && e.includes("not an active starting hegemony operative"),
    ),
    true,
  );

  const mismatchedExclTransports = pack.possessions.transports.map((t) =>
    t.id === "tr_heg_exclusive" ? { ...t, ownerOperativeId: "op_heg_02" } : t,
  );
  const mismatchExclErrors = validateCampaignReferentialIntegrity({
    ...pack,
    possessions: {
      ...pack.possessions,
      transports: mismatchedExclTransports,
    },
  });
  assert.equal(
    mismatchExclErrors.some((e) => e.includes("incompatible with exclusivePilotId")),
    true,
  );
});

test("L-P2-5: campaign-manifest.schema.json enforces version-dependent paths.possessions and validateCampaignPack rejects missing/null declared catalogs", () => {
  const pack = loadValidPack();

  // 1. Direct JSON Schema check (if/then): 0.1.0 allows omitted paths.possessions, 0.2.0 rejects it
  const manifest010NoPos = {
    ...structuredClone(pack.manifest),
    schemaVersion: "0.1.0",
    paths: {
      galaxy: "data/galaxy",
      factions: "data/factions",
      characters: "data/characters",
      missions: "data/missions",
      events: "data/events",
      units: "data/units",
      scenarios: "data/scenarios",
    },
  };
  assert.deepEqual(validateAgainstSchema("campaignManifest", manifest010NoPos), []);

  const manifest020NoPos = { ...manifest010NoPos, schemaVersion: "0.2.0" };
  const schema020Errors = validateAgainstSchema("campaignManifest", manifest020NoPos);
  assert.ok(schema020Errors.length > 0);
  assert.equal(schema020Errors.some((e) => e.includes("possessions")), true);

  // 2. Missing possessions catalog is REJECTED when 0.1.0 manifest explicitly declares paths.possessions
  const missingDeclaredRes = validateCampaignPack({
    manifest: pack.manifest, // 0.1.0 with paths.possessions: "data/possessions"
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(missingDeclaredRes.ok, false);
  if (!missingDeclaredRes.ok) {
    assert.equal(
      missingDeclaredRes.errors.some((e) => e.includes("possessions") && e.includes("required")),
      true,
    );
  }

  // 3. Explicit `null` possessions catalog is ALWAYS rejected (even on 0.1.0 omitting paths.possessions)
  const nullPosRes = validateCampaignPack({
    manifest: manifest010NoPos,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: null,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(nullPosRes.ok, false);
  if (!nullPosRes.ok) {
    assert.equal(nullPosRes.errors.some((e) => e.includes("possessions")), true);
  }
});

test("L-P2-6: discoverJsonFilesDeterministic sorts by forward-slash campaign-relative paths (a/b.json before a0.json on Windows and POSIX)", () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-fs-order-"));
  try {
    mkdirSync(path.join(tmpDir, "data/items/a"), { recursive: true });
    writeFileSync(path.join(tmpDir, "data/items/a/b.json"), '{"items":["from_dir"]}', "utf8");
    writeFileSync(path.join(tmpDir, "data/items/a0.json"), '{"items":["from_file"]}', "utf8");

    const res = discoverJsonFilesDeterministic(tmpDir, "data/items");
    assert.equal(res.ok, true, res.ok ? undefined : res.error);
    if (res.ok) {
      const relPaths = res.files.map((f) => path.relative(tmpDir, f).replaceAll("\\", "/"));
      // ASCII '/' (47) < '0' (48), so "data/items/a/b.json" MUST sort before "data/items/a0.json"
      // even on Windows where native '\' (92) > '0' (48).
      assert.deepEqual(relPaths, ["data/items/a/b.json", "data/items/a0.json"]);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pre-review P2-1: deeply nested JSON (20,000 nested arrays) returns a structured validation error without stack overflow", () => {
  let nested: unknown = 1;
  for (let i = 0; i < 20_000; i += 1) {
    nested = [nested];
  }
  const errors = validateAgainstSchema("campaignManifest", { bogus: nested }, "manifest");
  assert.ok(errors.length > 0);
  assert.equal(
    errors.some((e) => e.includes("maximum nesting depth")),
    true,
  );
});

test("Pre-review P2-2: explicitly empty populationHomeworlds: {} rejects undeclared starFaringPopulations while omitted catalog allows non-reserved populations", () => {
  const pack = loadValidPack();

  // 1. Explicitly empty populationHomeworlds: {} MUST reject undeclared starFaringPopulations
  const galaxyEmptyCatalog = structuredClone(pack.galaxy) as unknown as Record<string, unknown>;
  galaxyEmptyCatalog["populationHomeworlds"] = {};
  ((galaxyEmptyCatalog["systems"] as Record<string, unknown>[])[0]!["planets"] as Record<string, unknown>[])[0]![
    "starFaringPopulations"
  ] = ["pop_undeclared"];
  const emptyRes = validateCampaignPack({
    manifest: { ...pack.manifest, schemaVersion: "0.2.0" },
    galaxy: galaxyEmptyCatalog,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) {
    assert.equal(
      emptyRes.errors.some((e) => e.includes('unknown star-faring population "pop_undeclared"')),
      true,
    );
  }

  // 2. Omitted populationHomeworlds allows valid starFaringPopulations, while still rejecting "constructor"
  const galaxyOmitted = structuredClone(pack.galaxy) as unknown as Record<string, unknown>;
  delete galaxyOmitted["populationHomeworlds"];
  ((galaxyOmitted["systems"] as Record<string, unknown>[])[0]!["planets"] as Record<string, unknown>[])[0]![
    "starFaringPopulations"
  ] = ["pop_nomads"];
  const omittedOk = validateCampaignPack({
    manifest: { ...pack.manifest, schemaVersion: "0.2.0" },
    galaxy: galaxyOmitted,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: pack.scenarios },
  });
  assert.equal(omittedOk.ok, true, omittedOk.ok ? undefined : omittedOk.errors.join("; "));
});

test("PR #9 Codex P2-1 & P2-2: TableOverrideKey permits canonical table-label punctuation and TableOverrides supports bounded flat/nested shapes while rejecting nested prototype keys and unknown fields", () => {
  const pack = loadValidPack();

  // 1. Positive: canonical table-label punctuation & all runtime-supported flat/nested override shapes
  const validScenarios = structuredClone(pack.scenarios) as unknown as Record<string, unknown>[];
  (validScenarios[0]!["ruleset"] as Record<string, unknown>)["tableOverrides"] = {
    search: {
      ">=8:1": "-",
      "<=1:23+": "Found",
      "2-3": { "4-6": 3, "1": "1", "23+": "Found" },
    },
    operativeCrt: {
      "+2..+3:1": "2/0",
      "<=-7": { "1": "4/0", "6": "2/1" },
      "+7..+10": { "3": "0/2*" },
    },
    militaryCrt: {
      "1-6*:1": "8/0",
      "6-1*": { "6": "0/8" },
      "1-1:3": { attackerLoss: 2, defenderLoss: 1 },
    },
    detection: {
      "9+:6": "U",
      "5-6": { "1": "U", "6": "D*" },
      "1:1": { outcome: "D", specialAttack: true },
    },
    defenseBaseDamage: {
      "0": "none",
      "2": "flip_down",
      "3+": "flip_down_and_reduce",
    },
    squad: {
      "1": { combat: 6, endurance: 4 },
      "12+": "14/8",
    },
    operativeBreakOff: {
      "active:+2..+3": 2,
      "<=-7": { active: 4, inactive: 6 },
      ">=+11": { active: 1, inactive: 3 },
    },
    planetControl: {
      "hegemony_controlled:up:hegemony_only": "hegemony",
      "rebellion:down:insurgent_only": {
        actualController: "neither",
        note2InsurgentOddRepair: true,
      },
    },
  };
  const validRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: validScenarios },
  });
  assert.equal(validRes.ok, true, validRes.ok ? undefined : validRes.errors.join("\n"));

  // 2. Negative: nested JSON-decoded __proto__ inside search["2-3"] is rejected
  const nestedProtoScenarios = structuredClone(pack.scenarios) as unknown as Record<string, unknown>[];
  (nestedProtoScenarios[0]!["ruleset"] as Record<string, unknown>)["tableOverrides"] = JSON.parse(
    '{"search":{"2-3":{"__proto__":"Found"}}}',
  );
  const nestedProtoRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: nestedProtoScenarios },
  });
  assert.equal(nestedProtoRes.ok, false);
  if (!nestedProtoRes.ok) {
    assert.equal(
      nestedProtoRes.errors.some((e) => e.includes('forbidden prototype key "__proto__"')),
      true,
    );
  }

  // 3. Negative: unknown field inside squad["1"] object is rejected
  const badSquadScenarios = structuredClone(pack.scenarios) as unknown as Record<string, unknown>[];
  (badSquadScenarios[0]!["ruleset"] as Record<string, unknown>)["tableOverrides"] = {
    squad: {
      "1": { combat: 6, endurance: 4, unknownField: 99 },
    },
  };
  const badSquadRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: badSquadScenarios },
  });
  assert.equal(badSquadRes.ok, false);

  // 4. Negative: out-of-range search cell and non-die nested key in militaryCrt are rejected
  const badCellScenarios = structuredClone(pack.scenarios) as unknown as Record<string, unknown>[];
  (badCellScenarios[0]!["ruleset"] as Record<string, unknown>)["tableOverrides"] = {
    search: { "2-3": { "4-6": 9 } },
    militaryCrt: { "1-6*": { "7": "8/0" } },
  };
  const badCellRes = validateCampaignPack({
    manifest: pack.manifest,
    galaxy: pack.galaxy,
    factions: pack.factions,
    characters: { characters: pack.characters },
    units: { units: pack.units },
    missions: { missions: pack.missions },
    events: { actionCards: pack.events },
    possessions: pack.possessions,
    scenarios: { scenarios: badCellScenarios },
  });
  assert.equal(badCellRes.ok, false);
});
