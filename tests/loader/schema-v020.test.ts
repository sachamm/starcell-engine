import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { CampaignPack } from "../../engine/core/campaign.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import {
  type RawCampaignPackInput,
  SUPPORTED_SCHEMA_VERSIONS,
  validateCampaignManifestShape,
  validateCampaignPack,
  validateThemeTokens,
} from "../../engine/loader/validate.js";
import { runCleanRoomCheck } from "../../scripts/check-clean-room.js";
import { runDeckBalanceCheck } from "../../scripts/check-deck-balance.js";
import { sanitizeSvgContent } from "../../scripts/sanitize-svg.js";

function loadMinimalSandboxRaw(): RawCampaignPackInput {
  const res = loadCampaignPackFromDir(path.join("examples", "minimal-sandbox"));
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
  const pack: CampaignPack = res.value;
  return {
    manifest: structuredClone(pack.manifest),
    galaxy: structuredClone(pack.galaxy),
    factions: structuredClone(pack.factions),
    characters: { characters: structuredClone(pack.characters) },
    units: { units: structuredClone(pack.units) },
    missions: { missions: structuredClone(pack.missions) },
    events: { actionCards: structuredClone(pack.events) },
    possessions: structuredClone(pack.possessions),
    scenarios: { scenarios: structuredClone(pack.scenarios) },
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyMinimalSandboxToTemp(prefix: string): string {
  const dir = makeTempDir(prefix);
  cpSync(path.join("examples", "minimal-sandbox"), dir, { recursive: true });
  return dir;
}

test("manifest accepts 0.1.0 without paths.possessions, requires paths.possessions for 0.2.0, and rejects unsupported versions", () => {
  assert.deepEqual(SUPPORTED_SCHEMA_VERSIONS, ["0.1.0", "0.2.0"]);

  const base = {
    schemaVersion: "0.1.0",
    id: "synthetic-pack",
    name: "Synthetic Pack",
    version: "0.1.0",
    engineVersion: "^0.1.0",
    license: "MIT",
    defaultPlayerRole: "insurgent",
    playableRoles: ["insurgent", "hegemony"],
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

  assert.equal(validateCampaignManifestShape(base).ok, true);

  // 0.2.0 requires paths.possessions (enforced directly in campaign-manifest.schema.json via if/then)
  const v020MissingPossessions = validateCampaignManifestShape({ ...base, schemaVersion: "0.2.0" });
  assert.equal(v020MissingPossessions.ok, false);
  assert.ok(
    !v020MissingPossessions.ok &&
      v020MissingPossessions.errors.some((e) => e.includes("possessions")),
  );

  // 0.2.0 with paths.possessions succeeds
  const v020Valid = validateCampaignManifestShape({
    ...base,
    schemaVersion: "0.2.0",
    paths: { ...base.paths, possessions: "data/possessions" },
  });
  assert.equal(v020Valid.ok, true, v020Valid.ok ? "" : v020Valid.errors.join("; "));

  const unsupported = validateCampaignManifestShape({ ...base, schemaVersion: "0.3.0" });
  assert.equal(unsupported.ok, false);
});

test("0.1.0 packs remain 100% backwards-compatible", () => {
  const raw = loadMinimalSandboxRaw();
  const res = validateCampaignPack(raw);
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
  if (res.ok) {
    assert.equal(res.value.sovereigns, undefined);
    assert.equal(res.value.galacticEvents, undefined);
    assert.equal(res.value.planetarySecrets, undefined);
    assert.equal(res.value.strategicAssignments, undefined);
  }
});

test("0.2.0 additive Province, Galactic, 19 variant flags, exposed-HQ predicate, and space/elite units validate cleanly", () => {
  const raw = loadMinimalSandboxRaw();
  const manifest = raw.manifest as Record<string, unknown>;
  manifest["schemaVersion"] = "0.2.0";

  // Galaxy 0.2.0 fields
  const galaxy = raw.galaxy as Record<string, unknown>;
  const systems = galaxy["systems"] as Record<string, unknown>[];
  const sys0 = systems[0]!;
  const planet0 = (sys0["planets"] as Record<string, unknown>[])[0]!;
  const planet0Id = planet0["id"] as string;
  const secondPlanet = (sys0["planets"] as Record<string, unknown>[])[1] ?? planet0;
  const secondPlanetId = secondPlanet["id"] as string;

  // Add a second system to test valid spaceRoutes
  const sysBeta = structuredClone(sys0);
  sysBeta["id"] = "sys_beta";
  sysBeta["name"] = "Beta System";
  sysBeta["provinceId"] = "prov_beta";
  sysBeta["planets"] = [
    {
      ...structuredClone(planet0),
      id: "pl_beta_1",
      name: "Beta Prime",
      environs: [
        {
          ...structuredClone((planet0["environs"] as Record<string, unknown>[])[0]!),
          id: "env_beta_1",
          name: "Beta Enclave",
        },
      ],
    },
  ];
  systems.push(sysBeta);

  galaxy["provinces"] = [
    {
      id: "prov_alpha",
      name: "Alpha Province",
      capitalPlanetId: planet0Id,
      taxScheduleSlot: 1,
      adjacentProvinceIds: ["prov_beta"],
      assetRefs: { provinceMap: "assets/maps/map_prov_alpha.svg" },
    },
    {
      id: "prov_beta",
      name: "Beta Province",
      capitalPlanetId: "pl_beta_1",
      taxScheduleSlot: 2,
      adjacentProvinceIds: ["prov_alpha"],
    },
  ];
  galaxy["provincePolygons"] = {
    prov_alpha: [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
    ],
  };
  galaxy["populationHomeworlds"] = {
    pop_navigators: [planet0Id],
  };
  galaxy["strategicAssignments"] = [
    {
      id: "sa_01",
      name: "Sector Sweep",
      provinceIds: ["prov_alpha"],
    },
  ];

  sys0["provinceId"] = "prov_alpha";
  sys0["coordinates"] = { x: 10, y: 20 };
  sys0["spaceRoutes"] = [{ toSystemId: "sys_beta", jumpDistance: 2, hazardModifier: 1 }];
  sys0["hqForbidden"] = false;

  planet0["isProvincialCapital"] = true;
  planet0["isCentralGovernmentSeat"] = false;
  planet0["taxValue"] = 5;
  planet0["forcePointValue"] = 3;
  planet0["starFaringPopulations"] = ["pop_navigators"];
  planet0["sovereignId"] = "sov_alpha";
  planet0["secretEligible"] = true;
  planet0["assetRefs"] = { mapIcon: "assets/icons/pl_alpha.svg" };

  const env0 = (planet0["environs"] as Record<string, unknown>[])[0]!;
  env0["hidingCapacity"] = 3;
  env0["searchModifier"] = -1;
  env0["isHqEligible"] = true;

  // Factions 0.2.0 fields
  const factions = (raw.factions as { factions: Record<string, unknown>[] }).factions;
  factions[0]!["resourceCap"] = 199;
  factions[0]!["assetRefs"] = {
    crest: "assets/icons/crest_ins.svg",
    themeTokens: "assets/ui/theme-tokens.json",
  };
  factions[0]!["aiPersonalityPresets"] = ["shadow_cell", "mass_uprising"];

  // Characters & Sovereigns 0.2.0 fields
  const charsRoot = raw.characters as Record<string, unknown>;
  const char0 = (charsRoot["characters"] as Record<string, unknown>[])[0]!;
  const posRoot = raw.possessions as {
    possessions: Record<string, unknown>[];
    transports: Record<string, unknown>[];
  };
  const firstPossessionId = posRoot.possessions[0]!["id"] as string;
  char0["characterClass"] = "operative";
  char0["homePlanetIds"] = [planet0Id];
  char0["royalAffiliationIds"] = ["sov_alpha"];
  char0["startingPossessionIds"] = [firstPossessionId];
  char0["assetRefs"] = { portrait: "assets/portraits/op_01.svg" };
  charsRoot["sovereigns"] = [
    {
      id: "sov_alpha",
      name: "Archon Alpha",
      provinceId: "prov_alpha",
      homePlanetId: planet0Id,
      combat: 2,
      endurance: 3,
      diplomacy: 3,
      sovereignConfig: {
        activationThreshold: 2,
        alignmentEligibility: ["insurgent", "hegemony"],
        localRecruitmentBonus: 1,
        immobile: true,
      },
    },
  ];

  // Units 0.2.0 fields (space & elite categories, unitClass, replacementUnitId)
  const unitsList = (raw.units as { units: Record<string, unknown>[] }).units;
  const hegemonyUnit = unitsList.find((u) => u["role"] === "hegemony")!;
  const hegemonyFallbackId = hegemonyUnit["id"] as string;
  unitsList.push(
    {
      id: "heg_dreadnought",
      name: "Heavy Dreadnought",
      role: "hegemony",
      category: "space",
      unitClass: "space",
      environCombat: 0,
      spaceCombat: 6,
      mobile: true,
      hiddenStrength: false,
      forcePointCost: 4,
      availableTiers: ["province", "galactic"],
      recruitmentCategory: "space",
      navigationRating: 2,
      resourceCost: 6,
      upkeepCost: 1,
      canInterceptInOrbit: true,
      canRakeFire: true,
      atrocityCapabilities: ["devastate_environ", "destroy_planet"],
      assetRefs: { counterIcon: "assets/icons/unit_dread.svg" },
    },
    {
      id: "heg_elite_guard",
      name: "Imperial Vanguard",
      role: "hegemony",
      category: "elite",
      unitClass: "elite",
      environCombat: 5,
      spaceCombat: 0,
      mobile: true,
      hiddenStrength: false,
      forcePointCost: 3,
      availableTiers: ["province", "galactic"],
      recruitmentCategory: "urban",
      resourceCost: 5,
      upkeepCost: 1,
      unpaidUpkeepBehavior: "replace_or_remove",
      replacementUnitId: hegemonyFallbackId,
    },
  );

  // Missions 0.2.0 fields
  const mission0 = (raw.missions as { missions: Record<string, unknown>[] }).missions[0]!;
  mission0["actionDrawMode"] = "environ_size";
  mission0["checkAttribute"] = "diplomacy";
  mission0["triggersRebellionOnAbort"] = false;

  // Events 0.2.0 fields (distinct strategicAssignment id from galaxy.strategicAssignments)
  const eventsRoot = raw.events as Record<string, unknown>;
  eventsRoot["galacticEvents"] = [
    {
      id: "ge_01",
      name: "Solar Flare",
      targetPhase: "galactic_event",
      visibility: "public",
      duration: "until_game_turn_end",
      effects: [],
    },
  ];
  eventsRoot["planetarySecrets"] = [
    {
      id: "sec_01",
      name: "Dormant Vault",
      secretType: "cache",
      revealTiming: "insurgent_opposing_search_start",
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [],
    },
  ];
  eventsRoot["strategicAssignments"] = [
    {
      id: "sa_02",
      name: "Border Lockdown",
      provinceIds: ["prov_alpha", "prov_beta"],
    },
  ];

  // Possessions & Transports 0.2.0 fields
  posRoot.possessions[0]!["lifecycleMode"] = "repairable";
  posRoot.possessions[0]!["orbitalSecretDetection"] = false;
  posRoot.transports[0]!["shields"] = 2;
  posRoot.transports[0]!["offense"] = 1;
  posRoot.transports[0]!["nonRepairable"] = true;
  posRoot.transports[0]!["genericHegemonyPool"] = false;

  // Scenarios 0.2.0 fields: all 19 variant flags + exposed-HQ predicate + VictoryConditionAST
  const scn0 = (raw.scenarios as { scenarios: Record<string, unknown>[] }).scenarios[0]!;
  const ruleset = scn0["ruleset"] as Record<string, unknown>;
  ruleset["variantProfile"] = "extended_overhaul";
  ruleset["hqMode"] = "relocatable_extension";
  ruleset["hqConcealmentModifier"] = 2;
  ruleset["hqRelocationCooldownPlayerTurns"] = 4;
  ruleset["hqRelocationInterruptionCooldownPlayerTurns"] = 2;
  ruleset["allowStationaryOrbitalInterception"] = true;
  ruleset["purchaseDeploymentMode"] = "tier_source_specific";
  ruleset["variantFlags"] = {
    keepMobileRevealed: false,
    rebellionControlIgnoresPdb: false,
    actionResolutionMode: "card_deck",
    persistInspectedMobileVisibility: true,
    alternateControlConversion: true,
    rebellionPropagationEligibility: true,
    restrictEmergencyCrossProvinceMove: false,
    disableExposedHqInstantDefeat: false,
    permanentOperativeEliminationWithCappedSubs: true,
    largeBattleCasualtyScaling: true,
    unitDependentSquadGeneration: true,
    diceBasedMissionResolution: false,
    expandedMissionEventsAndAbortShield: true,
    alternateLandingBlockadeEligibility: true,
    shipOffenseInDefensiveEncounters: true,
    unifiedOrbitalBattlesAndPdbParticipation: false,
    alternateHomeworldPropagation: true,
    expandedSovereignActivationAndPolitics: true,
    revisedSecretsAndEvents: true,
    distributedMilitiaRecruitment: true,
    revisedAtrocityTargetingAndDestruction: true,
    graduatedEndgameWithoutInstantVictory: false,
  };

  scn0["activeProvinceIds"] = ["prov_alpha", "prov_beta"];
  scn0["activeSovereignIds"] = ["sov_alpha"];
  scn0["activeSecretIds"] = ["sec_01"];
  scn0["activeStrategicAssignmentIds"] = ["sa_01", "sa_02"];
  scn0["startingForcePoints"] = { hegemony: 12, insurgent: 8 };
  scn0["startingResources"] = { hegemony: 20, insurgent: 10 };
  scn0["expectedTurnBand"] = [6, 12];
  scn0["victoryConditionAst"] = {
    instantPredicates: [
      {
        id: "instant_all_operatives_neutralized",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "min_operatives_neutralized", targetRole: "insurgent", count: "all" },
      },
      {
        id: "instant_exposed_hq_zero_planets",
        winner: "hegemony",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: {
          kind: "all_of",
          predicates: [
            { kind: "hq_revealed" },
            { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
          ],
        },
      },
    ],
    runningTerritorialSchedule: {
      id: "insurgent_territorial_threshold",
      role: "insurgent",
      evaluationWindow: "end_of_hegemony_player_turn",
      threshold: 26,
      weights: {
        centralSeat: 5,
        firstProvinceCapital: 5,
        otherCapital: 4,
        starFaringHomeworld: 3,
        standardPlanet: 1,
      },
    },
    endOfGameScoring: {
      id: "turn_deadline_hegemony",
      turnDeadline: 20,
      evaluationWindow: "end_of_game_turn",
      deadlineScoreThreshold: { role: "insurgent", minScore: 26 },
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "controlled_planets_weighted",
          subject: { kind: "all_planets" },
          weight: 1,
          planetClassWeights: {
            centralSeat: 5,
            firstProvinceCapital: 5,
            otherCapital: 4,
            starFaringHomeworld: 3,
            standardPlanet: 1,
          },
        },
        {
          scoringRole: "insurgent",
          metric: "named_planet_subset_controlled",
          subject: { kind: "named_planet_ids", planetIds: [planet0Id, secondPlanetId] },
          weight: 2,
        },
        {
          scoringRole: "hegemony",
          metric: "operatives_eliminated",
          subject: { kind: "all_role_operatives", role: "insurgent" },
          weight: 1,
        },
        {
          scoringRole: "hegemony",
          metric: "hq_revealed_status",
          subject: { kind: "role", role: "insurgent" },
          weight: 3,
        },
      ],
    },
    terminalPrecedence: [
      "instant_all_operatives_neutralized",
      "instant_exposed_hq_zero_planets",
      "insurgent_territorial_threshold",
      "turn_deadline_hegemony",
    ],
  };

  const res = validateCampaignPack(raw);
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
  if (res.ok) {
    assert.equal(res.value.sovereigns?.length, 1);
    assert.equal(res.value.galacticEvents?.length, 1);
    assert.equal(res.value.planetarySecrets?.length, 1);
    assert.equal(res.value.strategicAssignments?.length, 1);
  }
});

test("multi-file 0.2.0 directory loading preserves additive catalogs and rejects duplicate map keys", () => {
  const dir = copyMinimalSandboxToTemp("starcell-v020-multifile-");
  try {
    // Upgrade manifest to 0.2.0
    const manifestPath = path.join(dir, "campaign.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest["schemaVersion"] = "0.2.0";
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Read planet id from existing sandbox pack
    const sandbox = loadMinimalSandboxRaw();
    const galaxyDir = path.join(dir, "data", "galaxy");
    const galaxySystems = (sandbox.galaxy as { systems: { id: string; planets: { id: string }[] }[] }).systems;
    const planet0Id = galaxySystems[0]!.planets[0]!.id;

    // Add second galaxy fragment with provinces, provincePolygons, populationHomeworlds, strategicAssignments
    writeFileSync(
      path.join(galaxyDir, "provinces.json"),
      JSON.stringify({
        provinces: [
          {
            id: "prov_alpha",
            name: "Alpha Province",
            capitalPlanetId: planet0Id,
            taxScheduleSlot: 1,
            adjacentProvinceIds: [],
          },
        ],
        provincePolygons: {
          prov_alpha: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 10, y: 10 },
          ],
        },
        populationHomeworlds: {
          pop_alpha: [planet0Id],
        },
        strategicAssignments: [
          {
            id: "sa_gal_1",
            name: "Alpha Patrol",
            provinceIds: ["prov_alpha"],
          },
        ],
      }),
    );

    // Add sovereigns fragment in data/characters
    writeFileSync(
      path.join(dir, "data", "characters", "sovereigns.json"),
      JSON.stringify({
        sovereigns: [
          {
            id: "sov_alpha",
            name: "Archon Alpha",
            provinceId: "prov_alpha",
            homePlanetId: planet0Id,
            sovereignConfig: {
              activationThreshold: 2,
              alignmentEligibility: ["insurgent", "hegemony"],
              immobile: true,
            },
          },
        ],
      }),
    );

    // Add galactic events, planetary secrets, and strategic assignments fragment in data/events
    writeFileSync(
      path.join(dir, "data", "events", "galactic-additions.json"),
      JSON.stringify({
        galacticEvents: [
          {
            id: "ge_01",
            name: "Ion Storm",
            targetPhase: "galactic_event",
            visibility: "public",
            duration: "immediate",
            effects: [],
          },
        ],
        planetarySecrets: [
          {
            id: "sec_01",
            name: "Hidden Cache",
            secretType: "cache",
            revealTiming: "insurgent_opposing_search_start",
            privateToDiscoverer: false,
            removableByArchive: false,
            oneShot: true,
            rebellionResourceExempt: false,
            effects: [],
          },
        ],
        strategicAssignments: [
          {
            id: "sa_ev_1",
            name: "Sector Interdiction",
            provinceIds: ["prov_alpha"],
          },
        ],
      }),
    );

    const loaded = loadCampaignPackFromDir(dir);
    assert.equal(loaded.ok, true, loaded.ok ? "" : loaded.errors.join("; "));
    if (loaded.ok) {
      assert.equal(loaded.value.galaxy.provinces?.length, 1);
      assert.ok(loaded.value.galaxy.provincePolygons?.["prov_alpha"]);
      assert.deepEqual(loaded.value.galaxy.populationHomeworlds?.["pop_alpha"], [planet0Id]);
      assert.equal(loaded.value.galaxy.strategicAssignments?.length, 1);
      assert.equal(loaded.value.sovereigns?.length, 1);
      assert.equal(loaded.value.galacticEvents?.length, 1);
      assert.equal(loaded.value.planetarySecrets?.length, 1);
      assert.equal(loaded.value.strategicAssignments?.length, 1);
    }

    // Duplicate key in provincePolygons across files MUST fail
    const dupPolyPath = path.join(galaxyDir, "z-dup-polygons.json");
    writeFileSync(
      dupPolyPath,
      JSON.stringify({
        provincePolygons: {
          prov_alpha: [
            { x: 1, y: 1 },
            { x: 2, y: 1 },
            { x: 2, y: 2 },
          ],
        },
      }),
    );
    const dupPolyRes = loadCampaignPackFromDir(dir);
    assert.equal(dupPolyRes.ok, false);
    assert.ok(
      !dupPolyRes.ok && dupPolyRes.errors.some((e) => e.includes('duplicate provincePolygons key "prov_alpha"')),
    );
    rmSync(dupPolyPath);

    // Duplicate key in populationHomeworlds across files MUST fail
    const dupHomePath = path.join(galaxyDir, "z-dup-homeworlds.json");
    writeFileSync(
      dupHomePath,
      JSON.stringify({
        populationHomeworlds: {
          pop_alpha: [planet0Id],
        },
      }),
    );
    const dupHomeRes = loadCampaignPackFromDir(dir);
    assert.equal(dupHomeRes.ok, false);
    assert.ok(
      !dupHomeRes.ok && dupHomeRes.errors.some((e) => e.includes('duplicate populationHomeworlds key "pop_alpha"')),
    );
    rmSync(dupHomePath);

    // __proto__ map key in provincePolygons MUST be preserved and rejected (never silently dropped)
    const protoPolyPath = path.join(galaxyDir, "z-proto-polygons.json");
    writeFileSync(
      protoPolyPath,
      '{"provincePolygons": {"__proto__": [{"x": 0, "y": 0}, {"x": 1, "y": 0}, {"x": 1, "y": 1}]}}',
    );
    const protoPolyRes = loadCampaignPackFromDir(dir);
    assert.equal(protoPolyRes.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VictoryConditionAST rejects broken terminalPrecedence bijection, incompatible metric selectors, and missing planetClassWeights", () => {
  // 1. Missing ID in terminalPrecedence
  const raw1 = loadMinimalSandboxRaw();
  const scn1 = (raw1.scenarios as { scenarios: Record<string, unknown>[] }).scenarios[0]!;
  scn1["victoryConditionAst"] = {
    instantPredicates: [
      {
        id: "pred_a",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "hq_revealed" },
      },
    ],
    endOfGameScoring: {
      id: "end_a",
      turnDeadline: 10,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "rebellions_active",
          subject: { kind: "all_planets" },
          weight: 1,
        },
      ],
    },
    terminalPrecedence: ["pred_a"], // missing end_a
  };
  const res1 = validateCampaignPack(raw1);
  assert.equal(res1.ok, false);
  assert.ok(!res1.ok && res1.errors.some((e) => e.includes('missing victory component id "end_a"')));

  // 2. Incompatible metric-to-selector
  const raw2 = loadMinimalSandboxRaw();
  const scn2 = (raw2.scenarios as { scenarios: Record<string, unknown>[] }).scenarios[0]!;
  scn2["victoryConditionAst"] = {
    instantPredicates: [],
    endOfGameScoring: {
      id: "end_b",
      turnDeadline: 10,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "hegemony",
          metric: "operatives_eliminated",
          subject: { kind: "all_planets" }, // must be all_role_operatives
          weight: 1,
        },
      ],
    },
    terminalPrecedence: ["end_b"],
  };
  const res2 = validateCampaignPack(raw2);
  assert.equal(res2.ok, false);
  assert.ok(!res2.ok && res2.errors.some((e) => e.includes('requires subject.kind "all_role_operatives"')));

  // 3. controlled_planets_weighted without planetClassWeights when runningTerritorialSchedule is absent
  const raw3 = loadMinimalSandboxRaw();
  const scn3 = (raw3.scenarios as { scenarios: Record<string, unknown>[] }).scenarios[0]!;
  scn3["victoryConditionAst"] = {
    instantPredicates: [],
    endOfGameScoring: {
      id: "end_c",
      turnDeadline: 10,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "controlled_planets_weighted",
          subject: { kind: "all_planets" },
          weight: 1,
        },
      ],
    },
    terminalPrecedence: ["end_c"],
  };
  const res3 = validateCampaignPack(raw3);
  assert.equal(res3.ok, false);
  assert.ok(!res3.ok && res3.errors.some((e) => e.includes("requires planetClassWeights")));
});

test("0.2.0 referential integrity rejects unit replacementUnitId role mismatch, duplicate strategicAssignment IDs, dangling system provinceId, and invalid character sovereignConfig refs", () => {
  const raw = loadMinimalSandboxRaw();
  (raw.manifest as Record<string, unknown>)["schemaVersion"] = "0.2.0";
  const unitsList = (raw.units as { units: Record<string, unknown>[] }).units;
  const hegUnit = unitsList.find((u) => u["role"] === "hegemony")!;
  const insUnit = unitsList.find((u) => u["role"] === "insurgent")!;
  hegUnit["replacementUnitId"] = insUnit["id"];

  const resRole = validateCampaignPack(raw);
  assert.equal(resRole.ok, false);
  assert.ok(!resRole.ok && resRole.errors.some((e) => e.includes("replacementUnitId")));

  const rawDupSa = loadMinimalSandboxRaw();
  (rawDupSa.manifest as Record<string, unknown>)["schemaVersion"] = "0.2.0";
  const galaxy = rawDupSa.galaxy as Record<string, unknown>;
  const sys0 = (galaxy["systems"] as Record<string, unknown>[])[0]!;
  const planet0Id = (sys0["planets"] as Record<string, unknown>[])[0]!["id"] as string;
  galaxy["provinces"] = [
    {
      id: "prov_alpha",
      name: "Alpha Province",
      capitalPlanetId: planet0Id,
      taxScheduleSlot: 1,
      adjacentProvinceIds: [],
    },
  ];
  galaxy["strategicAssignments"] = [{ id: "sa_dup", name: "A", provinceIds: ["prov_alpha"] }];
  (rawDupSa.events as Record<string, unknown>)["strategicAssignments"] = [
    { id: "sa_dup", name: "B", provinceIds: ["prov_alpha"] },
  ];
  const resDup = validateCampaignPack(rawDupSa);
  assert.equal(resDup.ok, false);
  assert.ok(!resDup.ok && resDup.errors.some((e) => e.includes('duplicate strategic assignment id "sa_dup"')));

  // Dangling system provinceId when galaxy.provinces is omitted MUST fail
  const rawDanglingProv = loadMinimalSandboxRaw();
  (rawDanglingProv.manifest as Record<string, unknown>)["schemaVersion"] = "0.2.0";
  const danglingSys = ((rawDanglingProv.galaxy as Record<string, unknown>)["systems"] as Record<string, unknown>[])[0]!;
  danglingSys["provinceId"] = "prov_missing";
  const resDangling = validateCampaignPack(rawDanglingProv);
  assert.equal(resDangling.ok, false);
  assert.ok(!resDangling.ok && resDangling.errors.some((e) => e.includes('unknown province "prov_missing"')));

  // Character sovereignConfig with unknown provinceId and homePlanetId MUST fail
  const rawBadCharSov = loadMinimalSandboxRaw();
  (rawBadCharSov.manifest as Record<string, unknown>)["schemaVersion"] = "0.2.0";
  const char0 = ((rawBadCharSov.characters as Record<string, unknown>)["characters"] as Record<string, unknown>[])[0]!;
  char0["characterClass"] = "sovereign";
  char0["sovereignConfig"] = {
    activationThreshold: 2,
    alignmentEligibility: ["insurgent"],
    immobile: true,
    provinceId: "prov_ghost",
    homePlanetId: "pl_ghost",
  };
  const resBadCharSov = validateCampaignPack(rawBadCharSov);
  assert.equal(resBadCharSov.ok, false);
  assert.ok(!resBadCharSov.ok && resBadCharSov.errors.some((e) => e.includes('unknown province "prov_ghost"')));
  assert.ok(!resBadCharSov.ok && resBadCharSov.errors.some((e) => e.includes('unknown planet "pl_ghost"')));
});

test("0.2.0 rejects invalid VictoryConditionAST (missing scoringRole) and unsafe assetRefs", () => {
  const raw = loadMinimalSandboxRaw();
  const scn0 = (raw.scenarios as { scenarios: Record<string, unknown>[] }).scenarios[0]!;
  scn0["victoryConditionAst"] = {
    instantPredicates: [],
    endOfGameScoring: {
      id: "end_bad",
      turnDeadline: 10,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      schedules: [
        {
          // missing required scoringRole
          metric: "controlled_planets_weighted",
          subject: { kind: "all_planets" },
          weight: 1,
        },
      ],
    },
    terminalPrecedence: ["end_bad"],
  };
  const res1 = validateCampaignPack(raw);
  assert.equal(res1.ok, false);

  const raw2 = loadMinimalSandboxRaw();
  const unit0 = (raw2.units as { units: Record<string, unknown>[] }).units[0]!;
  unit0["assetRefs"] = { counterIcon: "assets/../evil.svg" };
  const res2 = validateCampaignPack(raw2);
  assert.equal(res2.ok, false);
});

test("theme-tokens.schema.json accepts valid --sc-* hex tokens and rejects retired #D64045 and CSS injection", () => {
  const validTokens = {
    "--sc-surface-canvas": "#0B0F14",
    "--sc-text-primary": "#EDF2F5",
    "--sc-status-rebellion": "#F16A6F",
  };
  assert.equal(validateThemeTokens(validTokens).ok, true);

  // Retired #D64045 (both upper and lower case) MUST fail
  assert.equal(validateThemeTokens({ "--sc-status-rebellion": "#D64045" }).ok, false);
  assert.equal(validateThemeTokens({ "--sc-status-rebellion": "#d64045" }).ok, false);

  // Unknown key MUST fail
  assert.equal(validateThemeTokens({ "--sc-unknown-key": "#FFFFFF" }).ok, false);
  assert.equal(validateThemeTokens({ "background-image": "#FFFFFF" }).ok, false);

  // CSS injection MUST fail
  assert.equal(validateThemeTokens({ "--sc-surface-canvas": "url(https://evil.example/x.png)" }).ok, false);
  assert.equal(validateThemeTokens({ "--sc-surface-canvas": "#0B0F14; color: red" }).ok, false);
});

test("Phase 2 CLI hardening: SVG stylesheet PI & external hrefs, custom events path, and nonexistent clean-room target", () => {
  // 1. SVG sanitizer rejects xml-stylesheet PI and relative/protocol-relative href, allows #id fragment
  const piViolations = sanitizeSvgContent(
    "icons/test.svg",
    '<?xml version="1.0"?><?xml-stylesheet type="text/css" href="https://evil.example/a.css"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet"><circle cx="12" cy="12" r="4"/></svg>',
  );
  assert.ok(piViolations.some((v) => v.includes("xml-stylesheet")));

  const hrefViolations = sanitizeSvgContent(
    "icons/test.svg",
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet"><use href="other.svg#shape"/><use xlink:href="//evil.example/a.svg#s"/></svg>',
  );
  assert.ok(hrefViolations.some((v) => v.includes("other.svg#shape")));
  assert.ok(hrefViolations.some((v) => v.includes("//evil.example/a.svg#s")));

  const validFragmentViolations = sanitizeSvgContent(
    "icons/test.svg",
    '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" preserveAspectRatio="xMidYMid meet"><defs><circle id="c" cx="12" cy="12" r="4"/></defs><use href="#c"/></svg>',
  );
  assert.deepEqual(validFragmentViolations, []);

  // 2. check-deck-balance respects custom manifest.paths.events
  const dir = copyMinimalSandboxToTemp("starcell-custom-events-");
  try {
    const manifestPath = path.join(dir, "campaign.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      paths: Record<string, string>;
    };
    const customDir = path.join(dir, "data", "cards");
    mkdirSync(customDir, { recursive: true });
    cpSync(path.join(dir, "data", "events"), customDir, { recursive: true });
    rmSync(path.join(dir, "data", "events"), { recursive: true, force: true });
    manifest.paths["events"] = "data/cards";
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const deckRes = runDeckBalanceCheck(dir);
    assert.equal(deckRes.ok, true, deckRes.errors.join("; "));
    assert.ok(deckRes.actionCardCount >= 30);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. check-clean-room rejects nonexistent target directory
  const missingTarget = path.join(os.tmpdir(), "starcell-definitely-does-not-exist-999999");
  const cleanRoomRes = runCleanRoomCheck(missingTarget, { mode: "campaign" });
  assert.equal(cleanRoomRes.scannedCount, 0);
  assert.ok(cleanRoomRes.findings.length > 0);
});

test("loadCampaignPackFromDir validates optional on-disk assets/ui/theme-tokens.json", () => {
  const dir = copyMinimalSandboxToTemp("starcell-theme-tokens-");
  try {
    const uiDir = path.join(dir, "assets", "ui");
    mkdirSync(uiDir, { recursive: true });
    const tokensPath = path.join(uiDir, "theme-tokens.json");

    // Valid theme tokens pass
    writeFileSync(tokensPath, JSON.stringify({ "--sc-surface-canvas": "#0B0F14" }));
    const validRes = loadCampaignPackFromDir(dir);
    assert.equal(validRes.ok, true, validRes.ok ? "" : validRes.errors.join("; "));

    // Retired #D64045 rejected
    writeFileSync(tokensPath, JSON.stringify({ "--sc-danger": "#D64045" }));
    const retiredRes = loadCampaignPackFromDir(dir);
    assert.equal(retiredRes.ok, false);
    assert.ok(!retiredRes.ok && retiredRes.errors.some((e) => e.includes("themeTokens")));

    // Arbitrary non---sc-* property rejected
    writeFileSync(tokensPath, JSON.stringify({ "--evil-bg": "#0B0F14" }));
    const arbitraryRes = loadCampaignPackFromDir(dir);
    assert.equal(arbitraryRes.ok, false);
    assert.ok(!arbitraryRes.ok && arbitraryRes.errors.some((e) => e.includes("themeTokens")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Schema 0.2.0 validates declarative open_atrocity_opportunity effect and rejects invalid shapes", () => {
  const makeV020 = (): RawCampaignPackInput => {
    const raw = loadMinimalSandboxRaw();
    const manifest = raw.manifest as Record<string, unknown>;
    manifest["schemaVersion"] = "0.2.0";
    (manifest["paths"] as Record<string, unknown>)["possessions"] = "data/possessions";
    return raw;
  };

  const validRaw = makeV020();
  (validRaw.events as Record<string, unknown>)["galacticEvents"] = [
    {
      id: "ge_atrocity_valid",
      name: "Escalation",
      duration: "immediate",
      visibility: "public",
      targetPhase: "missions",
      effects: [{ kind: "open_atrocity_opportunity", decider: "hegemony", scope: "environ" }],
    },
  ];
  const validRes = validateCampaignPack(validRaw);
  assert.equal(validRes.ok, true, validRes.ok ? "" : validRes.errors.join("; "));

  const badDeciderRaw = makeV020();
  (badDeciderRaw.events as Record<string, unknown>)["galacticEvents"] = [
    {
      id: "ge_atrocity_bad",
      name: "Escalation",
      duration: "immediate",
      visibility: "public",
      targetPhase: "missions",
      effects: [{ kind: "open_atrocity_opportunity", decider: "nobody" }],
    },
  ];
  const badRes = validateCampaignPack(badDeciderRaw);
  assert.equal(badRes.ok, false);
});
