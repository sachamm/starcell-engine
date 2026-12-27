import assert from "node:assert/strict";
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

test("manifest accepts both schemaVersion 0.1.0 and 0.2.0 and rejects unsupported versions", () => {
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
  assert.equal(validateCampaignManifestShape({ ...base, schemaVersion: "0.2.0" }).ok, true);

  const unsupported = validateCampaignManifestShape({ ...base, schemaVersion: "0.3.0" });
  assert.equal(unsupported.ok, false);
});

test("0.1.0 packs remain 100% backwards-compatible", () => {
  const raw = loadMinimalSandboxRaw();
  const res = validateCampaignPack(raw);
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
});

test("0.2.0 additive Province and Galactic extensions validate cleanly", () => {
  const raw = loadMinimalSandboxRaw();
  (raw.manifest as Record<string, unknown>)["schemaVersion"] = "0.2.0";

  // Galaxy 0.2.0 fields
  const galaxy = raw.galaxy as Record<string, unknown>;
  galaxy["provinces"] = [
    {
      id: "prov_alpha",
      name: "Alpha Province",
      capitalPlanetId: "pl_alpha_1",
      taxScheduleSlot: 1,
      adjacentProvinceIds: ["prov_beta"],
      assetRefs: { provinceMap: "assets/maps/map_prov_alpha.svg" },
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
    pop_navigators: ["pl_alpha_1"],
  };
  galaxy["strategicAssignments"] = [
    {
      id: "sa_01",
      name: "Sector Sweep",
      provinceIds: ["prov_alpha"],
    },
  ];
  const sys0 = (galaxy["systems"] as Record<string, unknown>[])[0]!;
  sys0["provinceId"] = "prov_alpha";
  sys0["coordinates"] = { x: 10, y: 20 };
  sys0["spaceRoutes"] = [{ toSystemId: "sys_beta", jumpDistance: 2, hazardModifier: 1 }];
  sys0["hqForbidden"] = false;

  const planet0 = (sys0["planets"] as Record<string, unknown>[])[0]!;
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
  char0["characterClass"] = "operative";
  char0["homePlanetIds"] = ["pl_alpha_1"];
  char0["assetRefs"] = { portrait: "assets/portraits/op_01.svg" };
  charsRoot["sovereigns"] = [
    {
      id: "sov_alpha",
      name: "Archon Alpha",
      provinceId: "prov_alpha",
      homePlanetId: "pl_alpha_1",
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

  // Units 0.2.0 fields
  const unit0 = (raw.units as { units: Record<string, unknown>[] }).units[0]!;
  unit0["recruitmentCategory"] = "urban";
  unit0["navigationRating"] = 2;
  unit0["resourceCost"] = 4;
  unit0["upkeepCost"] = 1;
  unit0["unpaidUpkeepBehavior"] = "replace_or_remove";
  unit0["atrocityCapabilities"] = ["devastate_environ", "destroy_planet"];
  unit0["assetRefs"] = { counterIcon: "assets/icons/unit_01.svg" };

  // Missions 0.2.0 fields
  const mission0 = (raw.missions as { missions: Record<string, unknown>[] }).missions[0]!;
  mission0["actionDrawMode"] = "environ_size";
  mission0["checkAttribute"] = "diplomacy";
  mission0["triggersRebellionOnAbort"] = false;

  // Events 0.2.0 fields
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
      id: "sa_01",
      name: "Sector Sweep",
      provinceIds: ["prov_alpha"],
    },
  ];

  // Possessions 0.2.0 fields
  const posRoot = raw.possessions as { possessions: Record<string, unknown>[]; transports: Record<string, unknown>[] };
  posRoot.possessions[0]!["lifecycleMode"] = "repairable";
  posRoot.possessions[0]!["orbitalSecretDetection"] = false;
  posRoot.transports[0]!["shields"] = 2;
  posRoot.transports[0]!["offense"] = 1;

  // Scenarios 0.2.0 fields (including closed VictoryConditionAST with required scoringRole & optional planetClassWeights)
  const scn0 = (raw.scenarios as { scenarios: Record<string, unknown>[] }).scenarios[0]!;
  const ruleset = scn0["ruleset"] as Record<string, unknown>;
  ruleset["variantProfile"] = "standard";
  ruleset["hqMode"] = "relocatable_extension";
  ruleset["hqConcealmentModifier"] = 2;
  ruleset["hqRelocationCooldownPlayerTurns"] = 4;
  scn0["activeProvinceIds"] = ["prov_alpha"];
  scn0["expectedTurnBand"] = [6, 12];
  scn0["victoryConditionAst"] = {
    instantPredicates: [
      {
        id: "pred_all_ops",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "min_operatives_neutralized", targetRole: "insurgent", count: "all" },
      },
    ],
    runningTerritorialSchedule: {
      id: "sched_vp",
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
      id: "end_scoring",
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
      ],
    },
    terminalPrecedence: ["pred_all_ops", "sched_vp", "end_scoring"],
  };

  const res = validateCampaignPack(raw);
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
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
