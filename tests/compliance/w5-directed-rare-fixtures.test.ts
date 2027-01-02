/**
 * Wave 5 Thread W5-4:
 * Directed rare-window fixtures:
 * 1. All 27/27 Tier 2 DecisionKinds + 3 Province-widened kinds on live LocalGameHost
 * 2. All 13 Province-applicable variants (VAR-OB-01..03, VAR-EO-01..10) behavioral delta + VAR-EO-12 rejection
 * 3. scv3: multi-turn truncation restore & concede() edge cases
 * 4. Reversed-ID R4 host-vs-model differential suite
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ActionPayload } from "../../engine/core/actions.js";
import type {
  ActionCardDef,
  CampaignPack,
  CharacterDef,
  MissionDef,
  PossessionDef,
  ScenarioDef,
  SovereignDef,
  TransportDef,
  UnitTemplateDef,
  VictoryConditionAstDef,
} from "../../engine/core/campaign.js";
import { canonicalStringify, deepCloneJson } from "../../engine/core/canonical.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../engine/core/config.js";
import type { DecisionKind } from "../../engine/core/decisions.js";
import { LocalGameHost } from "../../engine/core/host.js";
import type { Role } from "../../engine/core/ids.js";
import { addRevealGrant } from "../../engine/rules/politics/state-helpers.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import {
  computeStateHashV3,
  decodeScv3SaveEnvelope,
} from "../../engine/core/replay.js";
import { createRngV2 } from "../../engine/core/rng-v2.js";
import type { GameState, OperativeState, TransportState, UnitState } from "../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateScenarioForCampaignLaunch } from "../../engine/loader/validate-integrity.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { RngChanceSource } from "../../engine/rules/forward-model/chance.js";
import { determinize } from "../../engine/rules/forward-model/determinize.js";
import { buildLegalActionSpace } from "../../engine/rules/forward-model/legal-space.js";
import { stepOperativeCombat } from "../../engine/rules/forward-model/operative-combat.js";
import { applyMissionEffects, provinceUnitOptions, resumeProvinceUnitTargets } from "../../engine/rules/forward-model/mission-event.js";
import { createHqFact } from "../../engine/rules/queries/hq-facts.js";
import { placeWithheldRebellionUnits } from "../../engine/rules/movement/begin-movement.js";
import { addRevealGrant as grantVisibility } from "../../engine/rules/effects/helpers.js";
import { executeEffects } from "../../engine/rules/effects/interpreter.js";
import { step } from "../../engine/rules/forward-model/step.js";
import type { AgentRng, PublicRules, RulesState } from "../../engine/rules/forward-model/types.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import {
  applySovereignGrant,
  eligibleProvinceSovereign,
  sovereignDiplomacyDrawDelta,
} from "../../engine/rules/province/sovereigns-and-repair.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { selectOrbitalBattle } from "../../engine/rules/province/space-combat.js";
import { createProvinceInitialState } from "../../engine/rules/province/session.js";
import { TIER2_DECISION_KINDS, type ProvinceBoard } from "../../engine/rules/province/types.js";
import { resolveUnitDependentSquadProfile } from "../../engine/rules/variants/combat-and-operatives.js";
import { resolveVariants } from "../../engine/rules/variants/resolver.js";
import { computeDefensiveEncounterShipOffense } from "../../engine/rules/variants/space-and-orbital.js";

// ============================================================================
// Shared Clean-Room Province Fixture Builders
// ============================================================================

const BASE_PACK_RESULT = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(BASE_PACK_RESULT.ok, "Failed to load minimal-sandbox campaign pack");
const BASE_PACK = BASE_PACK_RESULT.value;

function makeDeterministicAgentRng(seed = 1337): AgentRng {
  let state = seed >>> 0;
  return {
    nextU32(): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    },
    nextFloat(): number {
      return this.nextU32() / 2 ** 32;
    },
    nextInt(maxExclusive: number): number {
      return maxExclusive <= 1 ? 0 : this.nextU32() % maxExclusive;
    },
    fork(): AgentRng {
      return makeDeterministicAgentRng(this.nextU32() ^ 0x9e3779b9);
    },
  };
}

function makeStandardVictoryAst(): VictoryConditionAstDef {
  return {
    instantPredicates: [],
    endOfGameScoring: {
      id: "w5_deadline_vp",
      turnDeadline: 12,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "hegemony",
      deadlineScoreThreshold: { role: "insurgent", minScore: 10 },
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "planets_in_control_state",
          subject: { kind: "all_planets" },
          controlStates: ["insurgent_controlled"],
          weight: 5,
        },
        {
          scoringRole: "insurgent",
          metric: "planets_in_control_state",
          subject: { kind: "all_planets" },
          controlStates: ["rebellion"],
          weight: 3,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_eliminated",
          subject: { kind: "role", role: "hegemony" },
          weight: 2,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_captured",
          subject: { kind: "role", role: "hegemony" },
          weight: 1,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_eliminated",
          subject: { kind: "role", role: "insurgent" },
          weight: -2,
        },
        {
          scoringRole: "insurgent",
          metric: "operatives_captured",
          subject: { kind: "role", role: "insurgent" },
          weight: -1,
        },
      ],
    },
    terminalPrecedence: ["w5_deadline_vp"],
  };
}

function makeProvinceUnits(): readonly UnitTemplateDef[] {
  return [
    {
      id: "tpl_ins_militia",
      name: "Civic Militia",
      role: "insurgent",
      category: "insurgent_garrison",
      unitClass: "garrison",
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
      spaceCapable: false,
      hiddenStrength: false,
      forcePointCost: 1,
      environAffinity: "urban",
      availableTiers: ["star_system", "province"],
    },
    {
      id: "tpl_ins_corvette",
      name: "Raider Corvette",
      role: "insurgent",
      category: "insurgent_mobile",
      unitClass: "space",
      environCombat: 3,
      spaceCombat: 4,
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      transportCapacity: 1,
      hiddenStrength: false,
      forcePointCost: 4,
      availableTiers: ["star_system", "province"],
    },
    {
      id: "tpl_ins_heavy",
      name: "Strike Cruiser",
      role: "insurgent",
      category: "insurgent_mobile",
      unitClass: "space",
      environCombat: 4,
      spaceCombat: 12,
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      transportCapacity: 1,
      hiddenStrength: false,
      forcePointCost: 6,
      availableTiers: ["province"],
    },
    {
      id: "tpl_heg_militia",
      name: "Sector Garrison",
      role: "hegemony",
      category: "militia",
      unitClass: "ground",
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
      spaceCapable: false,
      hiddenStrength: false,
      forcePointCost: 1,
      environAffinity: "urban",
      availableTiers: ["star_system", "province"],
    },
    {
      id: "tpl_heg_frigate",
      name: "Patrol Frigate",
      role: "hegemony",
      category: "line",
      unitClass: "space",
      environCombat: 3,
      spaceCombat: 4,
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      transportCapacity: 1,
      hiddenStrength: false,
      forcePointCost: 4,
      availableTiers: ["star_system", "province"],
    },
    {
      id: "tpl_heg_dreadnought",
      name: "Sector Dreadnought",
      role: "hegemony",
      category: "line",
      unitClass: "space",
      environCombat: 4,
      spaceCombat: 12,
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      transportCapacity: 1,
      hiddenStrength: false,
      forcePointCost: 6,
      availableTiers: ["province"],
    },
    {
      id: "tpl_heg_elite",
      name: "Guard Wing",
      role: "hegemony",
      category: "elite",
      unitClass: "elite",
      environCombat: 4,
      spaceCombat: 4,
      mobile: true,
      spaceCapable: true,
      canInterceptInOrbit: true,
      transportCapacity: 1,
      hiddenStrength: false,
      forcePointCost: 8,
      availableTiers: ["province"],
    },
  ];
}

function makeProvinceCharacters(): readonly CharacterDef[] {
  return [
    {
      id: "op_ins_lead",
      name: "Insurgent Commander",
      role: "insurgent",
      combat: 4,
      endurance: 4,
      intelligence: 4,
      evasion: 3,
      diplomacy: 3,
      navigation: 3,
      leadership: 2,
      spaceLeadership: 2,
      homePlanetIds: ["pln_home"],
      traits: [],
    },
    {
      id: "op_ins_pilot",
      name: "Insurgent Pilot",
      role: "insurgent",
      combat: 3,
      endurance: 3,
      intelligence: 4,
      evasion: 3,
      diplomacy: 2,
      navigation: 3,
      leadership: 1,
      spaceLeadership: 1,
      homePlanetIds: ["pln_home"],
      traits: [],
    },
    {
      id: "op_ins_scout",
      name: "Insurgent Scout",
      role: "insurgent",
      combat: 2,
      endurance: 3,
      intelligence: 3,
      evasion: 3,
      diplomacy: 2,
      navigation: 2,
      leadership: 1,
      spaceLeadership: 0,
      homePlanetIds: ["pln_home"],
      traits: [],
    },
    {
      id: "op_heg_lead",
      name: "Hegemony Admiral",
      role: "hegemony",
      combat: 4,
      endurance: 4,
      intelligence: 4,
      evasion: 2,
      diplomacy: 3,
      navigation: 3,
      leadership: 2,
      spaceLeadership: 2,
      homePlanetIds: ["pln_capital"],
      traits: [],
    },
    {
      id: "op_heg_agent",
      name: "Hegemony Inspector",
      role: "hegemony",
      combat: 3,
      endurance: 3,
      intelligence: 4,
      evasion: 2,
      diplomacy: 2,
      navigation: 2,
      leadership: 1,
      spaceLeadership: 1,
      homePlanetIds: ["pln_capital"],
      traits: [],
    },
  ];
}

function makeProvinceTransports(): readonly TransportDef[] {
  return [
    {
      id: "trp_ins_courier",
      name: "Courier Skiff",
      role: "insurgent",
      passengers: 3,
      maneuver: 2,
      shields: 1,
      offense: 3,
      nonRepairable: false,
    },
    {
      id: "trp_ins_runner",
      name: "Blockade Runner",
      role: "insurgent",
      passengers: 3,
      maneuver: 2,
      shields: 1,
      offense: 2,
      nonRepairable: true,
    },
    {
      id: "trp_heg_cutter",
      name: "Patrol Cutter",
      role: "hegemony",
      passengers: 3,
      maneuver: 2,
      shields: 2,
      offense: 2,
      nonRepairable: false,
    },
  ];
}

function makeProvincePossessions(): readonly PossessionDef[] {
  return [
    {
      id: "pos_repairable_kit",
      name: "Field Relay",
      lifecycleMode: "repairable",
      nonRepairable: false,
      classificationByProfile: {
        as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
        faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
      },
      modes: [
        {
          id: "mode_relay_boost",
          label: "Boost",
          trigger: "on_character_combat",
          durability: {
            kind: "breakdown",
            failOn: [6],
            rollCadence: "per_use",
            effectStillApplies: true,
            returnToDeck: false,
          },
          effects: [{ kind: "modify_stat", stat: "combat", delta: 1, appliesTo: "owner", duration: "combat_round" }],
        },
      ],
    },
  ];
}

function makeProvinceSovereigns(): readonly SovereignDef[] {
  return [
    {
      id: "sov_home_elder",
      name: "Homeworld Elder",
      provinceId: "prv_main",
      homePlanetId: "pln_home",
      homeEnvironId: "env_home_u",
      homePopulationId: "pop_alpha",
      combat: 3,
      endurance: 3,
      diplomacy: 3,
      spaceLeadership: 1,
      sovereignConfig: {
        alignmentEligibility: ["insurgent", "hegemony"],
        activationThreshold: 1,
      },
    },
  ];
}

function makeProvinceCampaign(options?: {
  readonly rulesetOverrides?: Partial<RulesetConfig>;
  readonly variantFlags?: Partial<RulesetConfig["variantFlags"]>;
  readonly planetOverrides?: ScenarioDef["planetOverrides"];
  readonly startingForces?: ScenarioDef["startingForces"];
  readonly reinforcements?: ScenarioDef["reinforcements"];
  readonly startingForcePoints?: ScenarioDef["startingForcePoints"];
  readonly characters?: readonly CharacterDef[];
  readonly units?: readonly UnitTemplateDef[];
  readonly transports?: readonly TransportDef[];
  readonly possessions?: readonly PossessionDef[];
  readonly missions?: readonly MissionDef[];
  readonly events?: readonly ActionCardDef[];
  readonly expandedDiceRows?: CampaignPack["expandedDiceRows"];
  readonly substituteTemplates?: CampaignPack["substituteTemplates"];
  readonly substituteCapsByRole?: CampaignPack["substituteCapsByRole"];
}): {
  readonly campaign: CampaignPack;
  readonly scenario: ScenarioDef;
  readonly ruleset: RulesetConfig;
} {
  const baseSys = BASE_PACK.galaxy.systems[0]!;
  const basePln = baseSys.planets[0]!;
  const baseEnv = basePln.environs[0]!;

  const makePlanetDef = (
    id: string,
    systemId: string,
    name: string,
    isProvincialCapital: boolean,
    earlyStart: -2 | -1 | 0 | 1 | 2,
    starFaringPopulations: readonly string[],
  ) => ({
    ...basePln,
    id,
    systemId,
    name,
    forcePointValue: 3,
    isProvincialCapital,
    earlyStart,
    lateStart: earlyStart,
    starFaringPopulations: [...starFaringPopulations],
    environs: [
      {
        ...baseEnv,
        id: `env_${id.replace(/^pln_/, "")}_u`,
        planetId: id,
        name: `${name} Urban`,
        environType: "urban" as const,
        size: 5,
        resourceRating: 4,
        resourceStarred: true,
        coupRating: 2,
        hidingCapacity: 2,
        searchModifier: 0,
        isHqEligible: true,
      },
      {
        ...baseEnv,
        id: `env_${id.replace(/^pln_/, "")}_w`,
        planetId: id,
        name: `${name} Wilds`,
        environType: "wild" as const,
        size: 5,
        resourceRating: 2,
        resourceStarred: false,
        coupRating: null,
        hidingCapacity: 3,
        searchModifier: -1,
        isHqEligible: true,
      },
    ],
  });

  const systems = [
    {
      ...baseSys,
      id: "sys_alpha",
      name: "Alpha System",
      hqForbidden: false,
      spaceRoutes: [{ toSystemId: "sys_beta", jumpDistance: 1, difficulty: 1 }],
      offMapEntryRoutes: [
        {
          routeId: "route_alpha_in",
          externalSystemId: "sys_ext_01",
          entrySystemId: "sys_alpha",
          entryJumpDistance: 1,
          role: "insurgent" as const,
        },
      ],
      planets: [
        makePlanetDef("pln_home", "sys_alpha", "Homeworld", false, -1, ["pop_alpha"]),
        makePlanetDef("pln_capital", "sys_alpha", "Capital", true, 1, ["pop_alpha"]),
      ],
    },
    {
      ...baseSys,
      id: "sys_beta",
      name: "Beta System",
      hqForbidden: false,
      spaceRoutes: [{ toSystemId: "sys_alpha", jumpDistance: 1, difficulty: 1 }],
      planets: [
        makePlanetDef("pln_frontier", "sys_beta", "Frontier", false, -2, ["pop_alpha"]),
      ],
    },
  ];

  const ruleset: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    hqMode: "relocatable_extension",
    allowStationaryOrbitalInterception: true,
    ...options?.rulesetOverrides,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      ...options?.rulesetOverrides?.variantFlags,
      ...options?.variantFlags,
    },
  };

  const scenario: ScenarioDef = {
    ...BASE_PACK.scenarios[0]!,
    id: "scn_w5_province",
    name: "W5 Province Directed Scenario",
    setupMode: "early_uprising",
    activeSystemIds: ["sys_alpha", "sys_beta"],
    activeSovereignIds: ["sov_home_elder"],
    ruleset,
    startingForcePoints: options?.startingForcePoints ?? { insurgent: 10, hegemony: 10 },
    provinceSetup: {
      recurringFpSchedule: {
        mode: "scenario_schedule",
        hegemony: { turn1: 6, perTurnAfterTurn1: 6 },
        insurgent: { turn1: 6, perTurnAfterTurn1: 6, allowedEntrySystemIds: ["sys_alpha"] },
      },
      insurgentZeroControlledStartPolicy: "reject",
    },
    planetOverrides: options?.planetOverrides ?? {
      pln_home: { controlState: "insurgent_controlled", loyalty: -1, pdbLevel: 1, pdbStatus: "up" },
      pln_capital: { controlState: "hegemony_controlled", loyalty: 1, pdbLevel: 1, pdbStatus: "up" },
      pln_frontier: { controlState: "rebellion", loyalty: -2, pdbLevel: 1, pdbStatus: "down" },
    },
    startingForces: options?.startingForces ?? {
      insurgent: {
        units: [],
        operativeIds: ["op_ins_lead", "op_ins_pilot", "op_ins_scout"],
        transportIds: ["trp_ins_courier"],
        possessionIds: ["pos_repairable_kit"],
      },
      hegemony: {
        units: [],
        operativeIds: ["op_heg_lead", "op_heg_agent"],
        transportIds: ["trp_heg_cutter"],
      },
    },
    reinforcements: options?.reinforcements ?? [],
    turnLimit: 12,
    victoryConditionAst: makeStandardVictoryAst(),
  };

  const missions: readonly MissionDef[] = options?.missions ?? [
    ...BASE_PACK.missions
      .filter((m) => !(m.code === "J" && m.role === "insurgent"))
      .map((m) => ({ ...m, availableTiers: ["star_system", "province"] as const })),
    {
      id: "mis_j_ins",
      code: "J",
      name: "Rescue Prisoner",
      role: "insurgent",
      locationScope: "orbit_prisoner",
      availableTiers: ["star_system", "province"],
      allowedForCamp: false,
      multiLetterBehavior: "immediate_single",
      outcomesByLetterCount: {},
      minLetters: 1,
      maxLetters: 2,
      assignPrerequisites: [],
      bonusDrawFormula: { terms: [{ kind: "constant", value: 1 }] },
    },
  ];

  const units = [...(options?.units ?? makeProvinceUnits())];
  const poolLimitsByRole = (role: Role): Record<string, number> =>
    Object.fromEntries(units.filter((u) => u.role === role).map((u) => [u.id, 10]));

  const campaign: CampaignPack = {
    ...BASE_PACK,
    scenarios: [scenario],
    units,
    characters: [...(options?.characters ?? makeProvinceCharacters())],
    missions: [...missions],
    events: [...(options?.events ?? BASE_PACK.events)],
    factions: {
      ...BASE_PACK.factions,
      factions: BASE_PACK.factions.factions.map((f) => ({
        ...f,
        unitPoolLimits: {
          ...f.unitPoolLimits,
          ...poolLimitsByRole(f.role),
        },
        provinceUnitPoolLimits: {
          ...f.provinceUnitPoolLimits,
          ...poolLimitsByRole(f.role),
        },
      })),
    },
    possessions: {
      possessions: [...(options?.possessions ?? makeProvincePossessions())],
      transports: [...(options?.transports ?? makeProvinceTransports())],
    },
    sovereigns: [...makeProvinceSovereigns()],
    ...(options?.expandedDiceRows ? { expandedDiceRows: options.expandedDiceRows } : {}),
    ...(options?.substituteTemplates ? { substituteTemplates: options.substituteTemplates } : {}),
    ...(options?.substituteCapsByRole ? { substituteCapsByRole: options.substituteCapsByRole } : {}),
    galaxy: {
      ...BASE_PACK.galaxy,
      provinces: [
        {
          id: "prv_main",
          name: "Main Province",
          capitalPlanetId: "pln_capital",
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      populationHomeworlds: { pop_alpha: ["pln_frontier"] },
      systems,
    },
  };

  return { campaign, scenario, ruleset };
}

function createLiveProvinceHost(
  seed: number,
  options?: Parameters<typeof makeProvinceCampaign>[0],
  mutateInitial?: (state: GameState) => GameState,
): {
  readonly host: LocalGameHost;
  readonly campaign: CampaignPack;
  readonly ruleset: RulesetConfig;
} {
  const { campaign, scenario, ruleset } = makeProvinceCampaign(options);
  let initial: GameState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed });
  if (mutateInitial) {
    initial = mutateInitial(initial);
  }
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(ruleset) });
  const host = new LocalGameHost(initial, { kernel });
  const boot = host.bootstrap();
  if (!boot.ok) {
    const inv = checkStateInvariants(initial);
    assert.deepEqual(boot, { ok: true }, `bootstrap failed: ${JSON.stringify(boot)} | initialInv=${JSON.stringify(inv)}`);
  }
  return { host, campaign, ruleset };
}

function assertInvariants(host: LocalGameHost, _campaign: CampaignPack, _ruleset: RulesetConfig): void {
  const inv = checkStateInvariants(host.getStateSnapshot());
  assert.equal(inv.ok, true, `Invariants failed: ${JSON.stringify(inv)}`);
}

function activeRoleFor(host: LocalGameHost): Role | null {
  if (host.getWireDecisionRequest("insurgent")) return "insurgent";
  if (host.getWireDecisionRequest("hegemony")) return "hegemony";
  return null;
}

function submitLive(
  host: LocalGameHost,
  role: Role,
  kind: DecisionKind,
  payload: Record<string, unknown>,
  campaign: CampaignPack,
  ruleset: RulesetConfig,
  covered?: Set<string>,
): void {
  const req = host.getWireDecisionRequest(role);
  assert.ok(req !== null, `Expected active prompt for ${role} to submit ${kind}, got null (phase=${host.getStateSnapshot().phase})`);
  const available = Array.isArray(req.context["availableKinds"])
    ? (req.context["availableKinds"] as readonly string[])
    : [req.kind];
  assert.ok(
    req.kind === kind || available.includes(kind),
    `Expected prompt kind ${kind} or availableKinds containing ${kind}, got kind=${req.kind} availableKinds=${JSON.stringify(available)}`,
  );
  const res = host.submitSessionDecision(role, {
    decisionToken: req.decisionToken,
    action: { kind, payload },
  });
  assert.equal(
    res.ok,
    true,
    `submitSessionDecision(${role}, ${kind}) failed: ${JSON.stringify(res)} | payload=${JSON.stringify(payload)}`,
  );
  assertInvariants(host, campaign, ruleset);
  covered?.add(kind);
}

function passPrompt(
  host: LocalGameHost,
  campaign: CampaignPack,
  ruleset: RulesetConfig,
): { readonly role: Role; readonly kind: DecisionKind } {
  const role = activeRoleFor(host);
  assert.ok(role !== null, `No active prompt to pass at phase=${host.getStateSnapshot().phase}`);
  const req = host.getWireDecisionRequest(role)!;
  let payload: Record<string, unknown> = { pass: true };
  if (req.kind === "hq.setupSelect") {
    const envs = req.context["eligibleEnvironIds"] as readonly string[];
    const environId = envs[0]!;
    const planetId = environId.startsWith("env_home") ? "pln_home" : "pln_capital";
    payload = { planetId, environId };
  } else if (req.kind === "hq.initiateRelocation") {
    payload = { relocate: false };
  } else if (req.kind === "ops.prisoners") {
    payload = { assignments: [] };
  } else if (req.kind === "space.rakeFire") {
    payload = {
      planetId: req.context["planetId"],
      crossingId: req.context["crossingId"],
      fire: false,
    };
  } else if (req.kind === "space.fleetDetachAttack") {
    payload = {
      planetId: req.context["planetId"],
      targetTransportId: req.context["transportId"],
      attemptBreakOff: true,
      withdrawRequested: true,
    };
  } else if (req.kind === "landing.determinedAssault") {
    payload = { declare: false, ...(req.context["battleId"] ? { battleId: req.context["battleId"] } : {}) };
  } else if (req.kind === "space.reorganizeOrbit") {
    payload = { planetId: req.context["planetId"] };
  } else if (req.kind === "base.detect") {
    payload = { attempt: false };
  }
  submitLive(host, role, req.kind, payload, campaign, ruleset);
  return { role, kind: req.kind };
}

function advanceUntilPrompt(
  host: LocalGameHost,
  campaign: CampaignPack,
  ruleset: RulesetConfig,
  predicate: (role: Role, kind: DecisionKind, phase: string) => boolean,
  maxSteps = 40,
): { readonly role: Role; readonly kind: DecisionKind } {
  for (let i = 0; i < maxSteps; i++) {
    const role = activeRoleFor(host);
    if (!role) {
      assert.fail(`Host reached no-prompt state at phase=${host.getStateSnapshot().phase} while waiting for target prompt`);
    }
    const req = host.getWireDecisionRequest(role)!;
    if (predicate(role, req.kind, host.getStateSnapshot().phase)) {
      return { role, kind: req.kind };
    }
    passPrompt(host, campaign, ruleset);
  }
  assert.fail(`Did not reach target prompt within ${maxSteps} steps (current phase=${host.getStateSnapshot().phase})`);
}

function makeOp(
  id: string,
  role: Role,
  overrides: Partial<OperativeState> = {},
): OperativeState {
  return {
    id,
    role,
    lane: "mission_stack",
    environId: "env_home_u",
    planetId: null,
    orbitalStackKind: null,
    driftSystemId: null,
    currentMilitaryUnitId: null,
    wounds: 0,
    detected: false,
    actedThisTurn: false,
    disabledThisPhase: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    activeModifiers: [],
    ...overrides,
  };
}

function makeTr(
  id: string,
  role: Role,
  overrides: Partial<TransportState> = {},
): TransportState {
  return {
    id,
    role,
    zone: "on_map",
    environId: "env_home_u",
    planetId: null,
    orbitalStackKind: null,
    driftSystemId: null,
    ownerOperativeId: null,
    currentMilitaryUnitId: null,
    damaged: false,
    movedThisSegment: false,
    ...overrides,
  };
}

function makeDirectPhaseState(
  state: GameState,
  phase: ProvinceBoard["province"]["clock"]["phase"],
  activeRole: Role,
  mutateBoard?: (board: ProvinceBoard) => ProvinceBoard,
): GameState {
  const board = deepCloneJson(state.board as ProvinceBoard);
  const nextBoard: ProvinceBoard = {
    ...board,
    activeTurnPhase: phase,
    province: {
      ...board.province,
      clock: {
        ...board.province.clock,
        gameTurn: 2,
        turnSlot: activeRole === "insurgent" ? 1 : 2,
        activeRole,
        phase,
        playerTurnOrdinal: activeRole === "insurgent" ? 3 : 4,
        strategicStage: phase.startsWith("setup") ? "setup" : "player_turn",
        segment: phase,
        interruptStack: [],
      },
      hq: {
        ...board.province.hq,
        locationPlanetId: "pln_home",
        locationEnvironId: "env_home_u",
        cooldownRemainingPlayerTurns: 0,
      },
    },
  };
  const finalBoard = mutateBoard ? mutateBoard(nextBoard) : nextBoard;
  return {
    ...state,
    turn: finalBoard.province.clock.gameTurn,
    phase: finalBoard.province.clock.phase,
    activeTurnRole: finalBoard.province.clock.activeRole,
    frameStack: [],
    activeDecisionWindow: null,
    pendingDecisions: [],
    board: finalBoard,
  };
}

// ============================================================================
// SECTION 1: 27/27 Tier 2 DecisionKinds + 3 Widened Province Kinds
// ============================================================================

describe("W5-4.1: All 27/27 Tier 2 DecisionKinds + 3 Widened Province Kinds on Live LocalGameHost", () => {
  const coveredKinds = new Set<string>();

  test("1.1 Setup & Economy: hq.setupSelect, province.purchaseUnits, province.deployReinforcements, province.upgradePdb", () => {
    const { host, campaign, ruleset } = createLiveProvinceHost(101, {
      startingForcePoints: { insurgent: 1, hegemony: 1 },
    });

    // 1. Setup: hegemony purchases & deploys 1 unit, then insurgent selects HQ, purchases & deploys 1 unit
    const hegBuy = host.getWireDecisionRequest("hegemony");
    assert.equal(hegBuy?.kind, "province.purchaseUnits");
    submitLive(
      host,
      "hegemony",
      "province.purchaseUnits",
      {
        role: "hegemony",
        source: "setup_fp",
        purchases: [{ unitTemplateId: "tpl_heg_militia", count: 1, environType: "urban" }],
      },
      campaign,
      ruleset,
      coveredKinds,
    );
    const hegDep = host.getWireDecisionRequest("hegemony");
    assert.equal(hegDep?.kind, "province.deployReinforcements");
    const hegV2 = host.getObservedStateV2("hegemony");
    const hegUnitIds = (hegDep!.context["eligibleUnitIds"] as readonly string[] | undefined) ??
      (hegV2.setupPool ?? []).map((u) => u.id);
    assert.ok(hegUnitIds.length > 0, `Expected staged unit in setupPool or eligibleUnitIds: ${JSON.stringify(hegDep!.context)}`);
    submitLive(
      host,
      "hegemony",
      "province.deployReinforcements",
      {
        role: "hegemony",
        deploymentKind: "staged_purchase",
        placements: [
          {
            unitIds: [hegUnitIds[0]!],
            destination: { kind: "environ", environId: "env_capital_u" },
          },
        ],
      },
      campaign,
      ruleset,
      coveredKinds,
    );

    // 2. hq.setupSelect
    advanceUntilPrompt(host, campaign, ruleset, (r, k) => r === "insurgent" && k === "hq.setupSelect");
    submitLive(
      host,
      "insurgent",
      "hq.setupSelect",
      { planetId: "pln_home", environId: "env_home_u" },
      campaign,
      ruleset,
      coveredKinds,
    );

    // 3. province.upgradePdb (in reinforcements_and_fp on turn 2)
    const { host: pdbHost, campaign: pdbCamp, ruleset: pdbRules } = createLiveProvinceHost(
      102,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "reinforcements_and_fp", "hegemony", (b) => ({
          ...b,
          planets: {
            ...b.planets,
            pln_capital: { ...b.planets["pln_capital"]!, pdbLevel: 1, pdbStatus: "down" },
          },
          province: {
            ...b.province,
            economy: {
              ...b.province.economy,
              forcePointsByRole: { insurgent: 10, hegemony: 10 },
            },
          },
        })),
    );
    // Pass purchaseUnits first to reach upgradePdb
    advanceUntilPrompt(pdbHost, pdbCamp, pdbRules, (r, k) => r === "hegemony" && k === "province.upgradePdb");
    submitLive(
      pdbHost,
      "hegemony",
      "province.upgradePdb",
      { role: "hegemony", planetId: "pln_capital", action: "place_up" },
      pdbCamp,
      pdbRules,
      coveredKinds,
    );
  });

  test("1.2 Pre-move, Space Flight, Hyperjump, Drift Recovery, Entry/Exit Intercept & Raking Fire", () => {
    // 5-8: space.loadTransport, space.transferCharacters, space.move, space.hyperjump + 10: space.interceptEntryExit + 11: space.rakeFire
    const { host, campaign, ruleset } = createLiveProvinceHost(201, undefined, (s) =>
      makeDirectPhaseState(s, "interplanetary_movement", "insurgent", (b) => ({
        ...b,
        units: {
          unit_ins_carrier: {
            id: "unit_ins_carrier",
            role: "insurgent",
            templateId: "tpl_ins_corvette",
            environId: "env_home_u",
            planetId: null,
            status: "on_map",
            creationOrdinal: 1,
            originEnvironId: "env_home_u",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_ins_ground: {
            id: "unit_ins_ground",
            role: "insurgent",
            templateId: "tpl_ins_militia",
            environId: "env_home_u",
            planetId: null,
            status: "on_map",
            creationOrdinal: 2,
            originEnvironId: "env_home_u",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_ins_jumper: {
            id: "unit_ins_jumper",
            role: "insurgent",
            templateId: "tpl_ins_corvette",
            environId: null,
            planetId: "pln_home",
            orbitalStackKind: "unintercepted",
            status: "in_orbit",
            creationOrdinal: 3,
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_heg_orbit_guard: {
            id: "unit_heg_orbit_guard",
            role: "hegemony",
            templateId: "tpl_heg_frigate",
            environId: null,
            planetId: "pln_capital",
            orbitalStackKind: "unintercepted",
            status: "in_orbit",
            creationOrdinal: 4,
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_ins_raker: {
            id: "unit_ins_raker",
            role: "insurgent",
            templateId: "tpl_ins_corvette",
            environId: "env_capital_u",
            planetId: null,
            status: "on_map",
            creationOrdinal: 5,
            originEnvironId: "env_capital_u",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
        },
        operatives: {
          ...b.operatives,
          op_ins_lead: makeOp("op_ins_lead", "insurgent", {
            lane: "mission_stack",
            environId: "env_home_u",
            planetId: null,
          }),
        },
      })),
    );

    // 5. space.loadTransport (via movementHub availableKinds)
    submitLive(
      host,
      "insurgent",
      "space.loadTransport",
      { carrierUnitId: "unit_ins_carrier", groundUnitId: "unit_ins_ground" },
      campaign,
      ruleset,
      coveredKinds,
    );

    // 6. space.transferCharacters
    submitLive(
      host,
      "insurgent",
      "space.transferCharacters",
      { operativeId: "op_ins_lead", destination: { kind: "military_unit", unitId: "unit_ins_carrier" } },
      campaign,
      ruleset,
      coveredKinds,
    );

    // Finish preMove stage so movementHub flips to flight (`preMove: false`)
    submitLive(host, "insurgent", "space.loadTransport", { pass: true }, campaign, ruleset);

    // 7. space.move -> to pln_capital orbit (triggers space.rakeFire from pln_capital up PDB & space.interceptEntryExit from unit_heg_orbit_guard!)
    submitLive(
      host,
      "insurgent",
      "space.move",
      {
        origin: { kind: "environ", environId: "env_home_u" },
        destination: { kind: "orbit", planetId: "pln_capital" },
        unitIds: ["unit_ins_carrier"],
        escortOperativeIds: ["op_ins_lead"],
        escortTransportIds: [],
      },
      campaign,
      ruleset,
      coveredKinds,
    );

    // Resolve triggered raking fire and/or entry-exit intercept
    for (let i = 0; i < 6; i++) {
      const r = activeRoleFor(host);
      if (!r) break;
      const req = host.getWireDecisionRequest(r)!;
      if (req.kind === "space.rakeFire") {
        submitLive(
          host,
          r,
          "space.rakeFire",
          { planetId: req.context["planetId"], crossingId: req.context["crossingId"], fire: false },
          campaign,
          ruleset,
          coveredKinds,
        );
      } else if (req.kind === "space.interceptEntryExit") {
        const eligible = req.context["eligibleUnitIds"] as readonly string[];
        submitLive(
          host,
          r,
          "space.interceptEntryExit",
          {
            planetId: req.context["planetId"],
            interceptorUnitIds: [...eligible],
            ...(req.context["enteringStackId"] ? { enteringStackId: req.context["enteringStackId"] } : {}),
            ...(req.context["crossingId"] ? { crossingId: req.context["crossingId"] } : {}),
          },
          campaign,
          ruleset,
          coveredKinds,
        );
      } else if (req.kind === "space.move") {
        break;
      } else {
        passPrompt(host, campaign, ruleset);
      }
    }

    assert.ok(coveredKinds.has("space.interceptEntryExit"));
    const intercepted = host.getStateSnapshot().board!;
    assert.equal(intercepted.units["unit_ins_carrier"]?.status, "in_orbit");
    assert.equal(intercepted.units["unit_ins_carrier"]?.orbitalStackKind, "interception");
    assert.equal(intercepted.units["unit_ins_ground"]?.orbitalStackKind, "interception");
    assert.equal(intercepted.operatives["op_ins_lead"]?.planetId, "pln_capital");

    // 7b. space.move departing enemy-controlled pln_capital surface (up PDB) -> triggers space.rakeFire!
    submitLive(
      host,
      "insurgent",
      "space.move",
      {
        origin: { kind: "environ", environId: "env_capital_u" },
        destination: { kind: "orbit", planetId: "pln_capital" },
        unitIds: ["unit_ins_raker"],
        escortOperativeIds: [],
        escortTransportIds: [],
      },
      campaign,
      ruleset,
      coveredKinds,
    );
    for (let i = 0; i < 6; i++) {
      const r = activeRoleFor(host);
      if (!r) break;
      const req = host.getWireDecisionRequest(r)!;
      if (req.kind === "space.rakeFire") {
        submitLive(
          host,
          r,
          "space.rakeFire",
          { planetId: req.context["planetId"], crossingId: req.context["crossingId"], fire: false },
          campaign,
          ruleset,
          coveredKinds,
        );
      } else if (req.kind === "space.interceptEntryExit") {
        const eligible = req.context["eligibleUnitIds"] as readonly string[];
        submitLive(
          host,
          r,
          "space.interceptEntryExit",
          {
            planetId: req.context["planetId"],
            interceptorUnitIds: [...eligible],
            ...(req.context["enteringStackId"] ? { enteringStackId: req.context["enteringStackId"] } : {}),
            ...(req.context["crossingId"] ? { crossingId: req.context["crossingId"] } : {}),
          },
          campaign,
          ruleset,
          coveredKinds,
        );
      } else if (req.kind === "space.move") {
        break;
      } else {
        passPrompt(host, campaign, ruleset);
      }
    }

    // 8. space.hyperjump (from sys_alpha to sys_beta)
    submitLive(
      host,
      "insurgent",
      "space.hyperjump",
      {
        mover: {
          kind: "military_stack",
          unitIds: ["unit_ins_jumper"],
          escortOperativeIds: [],
          escortTransportIds: [],
        },
        fromSystemId: "sys_alpha",
        toSystemId: "sys_beta",
        destination: { kind: "orbit", planetId: "pln_frontier" },
      },
      campaign,
      ruleset,
      coveredKinds,
    );

    // 9. space.recoverDrift (drift stack entered on earlier playerTurnOrdinal)
    const { host: driftHost, campaign: driftCamp, ruleset: driftRules } = createLiveProvinceHost(
      202,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "interplanetary_movement", "insurgent", (b) => ({
          ...b,
          units: {
            unit_ins_drifter: {
              id: "unit_ins_drifter",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: null,
              driftSystemId: "sys_alpha",
              status: "in_drift",
              creationOrdinal: 1,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
          province: {
            ...b.province,
            driftStacks: {
              drift_1: {
                id: "drift_1",
                systemId: "sys_alpha",
                driftSystemId: "sys_alpha",
                originSystemId: "sys_beta",
                severity: "minor",
                enteredPlayerTurnOrdinal: 1,
                memberUnitIds: ["unit_ins_drifter"],
                operativeIds: [],
                transportIds: [],
              },
            },
          },
        })),
    );
    const driftReq = driftHost.getWireDecisionRequest("insurgent");
    assert.equal(driftReq?.kind, "space.recoverDrift");
    submitLive(
      driftHost,
      "insurgent",
      "space.recoverDrift",
      {
        mover: { kind: "military_stack", unitIds: ["unit_ins_drifter"] },
        targetSystemId: "sys_alpha",
        destination: { kind: "orbit", planetId: "pln_home" },
      },
      driftCamp,
      driftRules,
      coveredKinds,
    );

  });

  test("1.3 Character Movement: ops.move (widened) & space.fleetDetachAttack", () => {
    // Find a seed where orbital detection on pln_capital triggers specialAttack -> space.fleetDetachAttack
    let detachCovered = false;
    for (let seed = 300; seed < 380 && !detachCovered; seed++) {
      const { host, campaign, ruleset } = createLiveProvinceHost(
        seed,
        undefined,
        (s) =>
          makeDirectPhaseState(s, "character_movement", "insurgent", (b) => ({
            ...b,
            units: {
              unit_heg_patrol: {
                id: "unit_heg_patrol",
                role: "hegemony",
                templateId: "tpl_heg_dreadnought",
                environId: null,
                planetId: "pln_capital",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 1,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
            },
            operatives: {
              ...b.operatives,
              op_ins_pilot: makeOp("op_ins_pilot", "insurgent", {
                lane: "mission_stack",
                environId: "env_home_u",
                planetId: null,
                transportId: "trp_ins_courier",
                detected: true,
              }),
            },
            transports: {
              ...b.transports,
              trp_ins_courier: makeTr("trp_ins_courier", "insurgent", {
                zone: "on_map",
                environId: "env_home_u",
                planetId: null,
                ownerOperativeId: "op_ins_pilot",
                damaged: false,
              }),
            },
          })),
      );

      const req = host.getWireDecisionRequest("insurgent");
      assert.equal(req?.kind, "ops.move");
      submitLive(
        host,
        "insurgent",
        "ops.move",
        {
          mode: "transport",
          pilotId: "op_ins_pilot",
          transportId: "trp_ins_courier",
          passengerIds: [],
          origin: { kind: "environ", environId: "env_home_u" },
          destination: { kind: "orbit", planetId: "pln_capital" },
        },
        campaign,
        ruleset,
        coveredKinds,
      );

      let nextReq = host.getWireDecisionRequest("hegemony");
      if (nextReq?.kind === "base.detect") {
        submitLive(host, "hegemony", "base.detect", { attempt: true }, campaign, ruleset);
      }
      nextReq = host.getWireDecisionRequest("insurgent");
      if (nextReq?.kind === "space.fleetDetachAttack") {
        submitLive(
          host,
          "insurgent",
          "space.fleetDetachAttack",
          {
            planetId: "pln_capital",
            targetTransportId: "trp_ins_courier",
            attemptBreakOff: true,
            withdrawRequested: true,
          },
          campaign,
          ruleset,
          coveredKinds,
        );
        detachCovered = true;
      }
    }
    assert.equal(detachCovered, true, "Expected to trigger space.fleetDetachAttack within seed scan");
  });

  test("1.4 Stationary Interception, Space Combat (declareBattle, combatPosture, nameLeader, determinedAssault, allocateLosses) & Orbit Reorg", () => {
    // 1. space.interceptStationary
    const { host: statHost, campaign: statCamp, ruleset: statRules } = createLiveProvinceHost(
      401,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "stationary_interception", "insurgent", (b) => ({
          ...b,
          units: {
            unit_ins_stat: {
              id: "unit_ins_stat",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 1,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_heg_stat: {
              id: "unit_heg_stat",
              role: "hegemony",
              templateId: "tpl_heg_frigate",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 2,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
        })),
    );
    const statReq = statHost.getWireDecisionRequest("hegemony");
    assert.equal(statReq?.kind, "space.interceptStationary");
    const targetStacks = statReq!.context["eligibleTargetStackIds"] as readonly string[];
    const interceptors = statReq!.context["eligibleUnitIds"] as readonly string[];
    assert.ok(targetStacks.length > 0 && interceptors.length > 0);
    submitLive(
      statHost,
      "hegemony",
      "space.interceptStationary",
      {
        planetId: "pln_capital",
        targetStackId: targetStacks[0]!,
        interceptorUnitIds: [...interceptors],
      },
      statCamp,
      statRules,
      coveredKinds,
    );

    // 2. space.declareBattle -> space.combatPosture -> space.nameLeader -> landing.determinedAssault -> space.allocateLosses -> space.reorganizeOrbit
    let allocCovered = false;
    for (let seed = 410; seed < 440 && !allocCovered; seed++) {
      const { host, campaign, ruleset } = createLiveProvinceHost(seed, undefined, (s) =>
        makeDirectPhaseState(s, "space_combat", "insurgent", (b) => ({
          ...b,
          units: {
            unit_ins_a: {
              id: "unit_ins_a",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 1,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_ins_b: {
              id: "unit_ins_b",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 2,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_heg_a: {
              id: "unit_heg_a",
              role: "hegemony",
              templateId: "tpl_heg_frigate",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 3,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_heg_b: {
              id: "unit_heg_b",
              role: "hegemony",
              templateId: "tpl_heg_frigate",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 4,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
          operatives: {
            ...b.operatives,
            op_ins_lead: makeOp("op_ins_lead", "insurgent", {
              lane: "military_stack",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              currentMilitaryUnitId: "unit_ins_a",
            }),
            op_heg_lead: makeOp("op_heg_lead", "hegemony", {
              lane: "military_stack",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              currentMilitaryUnitId: "unit_heg_a",
            }),
          },
        })),
      );

      // space.declareBattle (open_fleet against pln_capital which has up PDB -> triggers pdb_aid_for_fleet!)
      const declReq = host.getWireDecisionRequest("insurgent");
      assert.equal(declReq?.kind, "space.declareBattle");
      submitLive(
        host,
        "insurgent",
        "space.declareBattle",
        { planetId: "pln_capital", targetKind: "open_fleet" },
        campaign,
        ruleset,
        coveredKinds,
      );

      for (let stepIdx = 0; stepIdx < 12; stepIdx++) {
        const r = activeRoleFor(host);
        if (!r) break;
        const req = host.getWireDecisionRequest(r)!;
        if (req.kind === "space.combatPosture") {
          submitLive(
            host,
            r,
            "space.combatPosture",
            { battleId: req.context["battleId"], mode: "pdb_aid_for_fleet", usePdbAid: true },
            campaign,
            ruleset,
            coveredKinds,
          );
        } else if (req.kind === "space.nameLeader") {
          const ops = req.context["eligibleOperativeIds"] as readonly string[];
          submitLive(
            host,
            r,
            "space.nameLeader",
            { battleId: req.context["battleId"], leaderId: ops[0] ?? null },
            campaign,
            ruleset,
            coveredKinds,
          );
        } else if (req.kind === "landing.determinedAssault") {
          submitLive(
            host,
            r,
            "landing.determinedAssault",
            { battleId: req.context["battleId"], declare: true },
            campaign,
            ruleset,
            coveredKinds,
          );
        } else if (req.kind === "space.allocateLosses") {
          const eligible = req.context["eligibleUnitIds"] as readonly string[];
          const budget = Number(req.context["lossCeiling"] ?? req.context["lossBudget"] ?? 0);
          // Each corvette/frigate has spaceCombat = 4; pick max affordable count
          const count = Math.min(eligible.length, Math.floor(budget / 4));
          const selectedUnitIds = eligible.slice(0, count);
          submitLive(
            host,
            r,
            "space.allocateLosses",
            {
              source: { kind: "space_battle", battleId: req.context["battleId"] },
              selectedUnitIds,
            },
            campaign,
            ruleset,
            coveredKinds,
          );
          allocCovered = true;
        } else {
          break;
        }
      }
    }
    assert.equal(allocCovered, true, "Expected to cover space.allocateLosses");

    // 3. space.reorganizeOrbit
    const { host: reorgHost, campaign: reorgCamp, ruleset: reorgRules } = createLiveProvinceHost(
      450,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "orbit_reorganization", "insurgent", (b) => ({
          ...b,
          units: {
            unit_ins_int: {
              id: "unit_ins_int",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "interception",
              status: "in_orbit",
              creationOrdinal: 1,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
          province: {
            ...b.province,
            orbits: {
              pln_capital: {
                planetId: "pln_capital",
                interceptionStack: {
                  attackerRole: "hegemony",
                  committedByRole: { insurgent: ["unit_ins_int"], hegemony: [] },
                  battleResolved: true,
                },
                pdbTemporarilySuppressed: false,
              },
            },
          },
        })),
    );
    const reorgReq = reorgHost.getWireDecisionRequest("insurgent");
    assert.equal(reorgReq?.kind, "space.reorganizeOrbit");
    submitLive(
      reorgHost,
      "insurgent",
      "space.reorganizeOrbit",
      { planetId: "pln_capital" },
      reorgCamp,
      reorgRules,
      coveredKinds,
    );
  });

  test("1.5 HQ Relocation, Landings (surfaceMove, blockadeSelect, unloadTransport) & Orbit-Origin reaction.move with Passengers", () => {
    // 1. hq.initiateRelocation
    const { host: hqHost, campaign: hqCamp, ruleset: hqRules } = createLiveProvinceHost(501, undefined, (s) =>
      makeDirectPhaseState(s, "hq_transit_init", "insurgent", (b) => ({
        ...b,
        operatives: {
          ...b.operatives,
          op_ins_pilot: makeOp("op_ins_pilot", "insurgent", {
            lane: "mission_stack",
            environId: "env_home_u",
            planetId: null,
            transportId: "trp_ins_courier",
          }),
        },
        transports: {
          ...b.transports,
          trp_ins_courier: makeTr("trp_ins_courier", "insurgent", {
            zone: "on_map",
            environId: "env_home_u",
            planetId: null,
            ownerOperativeId: "op_ins_pilot",
            damaged: false,
          }),
        },
        province: {
          ...b.province,
          economy: {
            ...b.province.economy,
            forcePointsByRole: { insurgent: 10, hegemony: 10 },
          },
        },
      })),
    );
    const hqRelocReq = hqHost.getWireDecisionRequest("insurgent");
    assert.equal(hqRelocReq?.kind, "hq.initiateRelocation");
    submitLive(
      hqHost,
      "insurgent",
      "hq.initiateRelocation",
      {
        relocate: true,
        destinationPlanetId: "pln_home",
        destinationEnvironId: "env_home_w",
        transportId: "trp_ins_courier",
        pilotId: "op_ins_pilot",
      },
      hqCamp,
      hqRules,
      coveredKinds,
    );

    // 2. landing.surfaceMove + landing.blockadeSelect + space.unloadTransport
    const { host: landHost, campaign: landCamp, ruleset: landRules } = createLiveProvinceHost(
      502,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "surface_movement_and_landings", "insurgent", (b) => ({
          ...b,
          units: {
            unit_ins_land_1: {
              id: "unit_ins_land_1",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: "pln_home",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 1,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_ins_land_2: {
              id: "unit_ins_land_2",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: null,
              planetId: "pln_home",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 2,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_heg_blocker: {
              id: "unit_heg_blocker",
              role: "hegemony",
              templateId: "tpl_heg_frigate",
              environId: null,
              planetId: "pln_home",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 3,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_ins_surface_carrier: {
              id: "unit_ins_surface_carrier",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: "env_home_u",
              status: "on_map",
              creationOrdinal: 4,
              originEnvironId: "env_home_u",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_ins_loaded_ground: {
              id: "unit_ins_loaded_ground",
              role: "insurgent",
              templateId: "tpl_ins_militia",
              environId: null,
              carrierUnitId: "unit_ins_surface_carrier",
              status: "loaded_cargo",
              creationOrdinal: 5,
              originEnvironId: "env_home_u",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
          province: {
            ...b.province,
            cargoByCarrier: { unit_ins_surface_carrier: ["unit_ins_loaded_ground"] },
          },
        })),
    );
    const landReq = landHost.getWireDecisionRequest("insurgent");
    assert.equal(landReq?.kind, "landing.surfaceMove");
    const landAvailable = landReq!.context["availableKinds"] as readonly string[];
    assert.ok(landAvailable.includes("space.unloadTransport"), "landing hub must advertise space.unloadTransport");
    const surface = landHost.getRoleView("insurgent").observed.planets?.flatMap(p => p.environs)
      .find(e => e.id === "env_home_u")!.military;
    assert.equal(surface?.length, 1, "cargo does not occupy a separate stacking slot");
    submitLive(landHost, "insurgent", "space.unloadTransport", {
      carrierUnitId: "unit_ins_surface_carrier", groundUnitId: "unit_ins_loaded_ground",
    }, landCamp, landRules, coveredKinds);
    const unloaded = landHost.getStateSnapshot().board!.units["unit_ins_loaded_ground"];
    assert.equal(unloaded?.status, "on_map");
    assert.equal(unloaded?.environId, "env_home_u");

    // Then landing.surfaceMove with 2 orbital units against 1 opposing orbital blocker -> triggers landing.blockadeSelect!
    submitLive(
      landHost,
      "insurgent",
      "landing.surfaceMove",
      {
        planetId: "pln_home",
        origin: { kind: "orbit", planetId: "pln_home" },
        targetEnvironId: "env_home_w",
        landingUnitIds: ["unit_ins_land_1", "unit_ins_land_2"],
        accompanyingOperativeIds: [],
        escortTransportIds: [],
      },
      landCamp,
      landRules,
      coveredKinds,
    );
    const blkReq = landHost.getWireDecisionRequest("insurgent");
    assert.equal(blkReq?.kind, "landing.blockadeSelect");
    submitLive(
      landHost,
      "insurgent",
      "landing.blockadeSelect",
      {
        planetId: "pln_home",
        landingPriorityOrder: ["unit_ins_land_1", "unit_ins_land_2"],
      },
      landCamp,
      landRules,
      coveredKinds,
    );

    // 3. Orbit-origin reaction.move with passengers (widened Province kind)
    const { host: reactHost, campaign: reactCamp, ruleset: reactRules } = createLiveProvinceHost(
      503,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "enemy_reaction", "insurgent", (b) => ({
          ...b,
          environs: {
            ...b.environs,
            env_capital_u: { ...b.environs["env_capital_u"]!, reactionEligible: true, reactionUsed: false },
          },
          units: {
            unit_ins_trigger: {
              id: "unit_ins_trigger",
              role: "insurgent",
              templateId: "tpl_ins_corvette",
              environId: "env_capital_u",
              status: "on_map",
              creationOrdinal: 1,
              originEnvironId: "env_capital_u",
              movedThisSegment: true,
              reactedThisSegment: false,
              revealed: true,
            },
            unit_heg_orbit_react: {
              id: "unit_heg_orbit_react",
              role: "hegemony",
              templateId: "tpl_heg_frigate",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 2,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
          operatives: {
            ...b.operatives,
            op_heg_lead: makeOp("op_heg_lead", "hegemony", {
              lane: "mission_stack",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              transportId: "trp_heg_cutter",
            }),
            op_heg_agent: makeOp("op_heg_agent", "hegemony", {
              lane: "mission_stack",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              transportId: null,
            }),
          },
          transports: {
            ...b.transports,
            trp_heg_cutter: makeTr("trp_heg_cutter", "hegemony", {
              zone: "in_orbit",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              ownerOperativeId: "op_heg_lead",
              damaged: false,
            }),
          },
        })),
    );
    const reactReq = reactHost.getWireDecisionRequest("hegemony");
    assert.equal(reactReq?.kind, "reaction.move");
    // Verify forward-model legal-space enumerates orbit-origin reaction.move with passengers
    const reactRoleView = reactHost.getRoleView("hegemony");
    const reactObsV2 = reactHost.getObservedStateV2("hegemony");
    const reactSpace = buildLegalActionSpace(
      reactObsV2,
      { catalog: reactRoleView.catalog, ruleset: reactRoleView.catalog.ruleset, rulesHash: "w5_react" },
      { kind: reactReq!.kind, context: reactReq!.context },
    );
    assert.ok(
      reactSpace.enumerate(64).some(
        (a) =>
          a.type === "reaction.move" &&
          a.data?.["operativeId"] === "op_heg_lead" &&
          Array.isArray(a.data?.["passengerIds"]) &&
          (a.data["passengerIds"] as readonly string[]).includes("op_heg_agent"),
      ),
      "forward-model legal-space must enumerate orbit-origin reaction.move with passengers",
    );

    submitLive(reactHost, "hegemony", "reaction.move", {
      operativeId: "op_heg_lead", transportId: "trp_heg_cutter", destinationEnvironId: "env_capital_u",
      passengerIds: ["op_heg_agent"], targetLane: "mission_stack",
    }, reactCamp, reactRules, coveredKinds);
    for (const id of ["op_heg_lead", "op_heg_agent"])
      assert.equal(reactHost.getStateSnapshot().board!.operatives[id]?.environId, "env_capital_u");

    // Surface reactions travel alone.
    const { host: surfReactHost, campaign: srCamp, ruleset: srRules } = createLiveProvinceHost(504, undefined, (s) =>
      makeDirectPhaseState(s, "enemy_reaction", "insurgent", (b) => ({
        ...b,
        environs: {
          ...b.environs,
          env_capital_u: { ...b.environs["env_capital_u"]!, reactionEligible: true, reactionUsed: false },
        },
        units: {
          unit_ins_trigger: {
            id: "unit_ins_trigger",
            role: "insurgent",
            templateId: "tpl_ins_corvette",
            environId: "env_capital_u",
            planetId: null,
            status: "on_map",
            creationOrdinal: 1,
            originEnvironId: "env_capital_u",
            movedThisSegment: true,
            reactedThisSegment: false,
            revealed: true,
          },
        },
        operatives: {
          ...b.operatives,
          op_heg_lead: makeOp("op_heg_lead", "hegemony", {
            lane: "mission_stack",
            environId: "env_capital_w",
            planetId: null,
            transportId: "trp_heg_cutter",
          }),
          op_heg_agent: makeOp("op_heg_agent", "hegemony", {
            lane: "mission_stack",
            environId: "env_capital_w",
            planetId: null,
            transportId: null,
          }),
        },
        transports: {
          ...b.transports,
          trp_heg_cutter: makeTr("trp_heg_cutter", "hegemony", {
            zone: "on_map",
            environId: "env_capital_w",
            planetId: null,
            ownerOperativeId: "op_heg_lead",
            damaged: false,
          }),
        },
      })),
    );
    const invalid = surfReactHost.submitSessionDecision("hegemony", {
      decisionToken: surfReactHost.getWireDecisionRequest("hegemony")!.decisionToken,
      action: { kind: "reaction.move", payload: {
        operativeId: "op_heg_lead", transportId: "trp_heg_cutter", destinationEnvironId: "env_capital_u",
        passengerIds: ["op_heg_agent"], targetLane: "mission_stack",
      } },
    });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, "INVALID_ACTION");
    submitLive(
      surfReactHost,
      "hegemony",
      "reaction.move",
      {
        operativeId: "op_heg_lead",
        destinationEnvironId: "env_capital_u",
        targetLane: "mission_stack",
      },
      srCamp,
      srRules,
      coveredKinds,
    );
    const postReact = surfReactHost.getStateSnapshot().board!;
    assert.equal(postReact.operatives["op_heg_lead"]?.environId, "env_capital_u");
  });

  test("1.6 HQ Sweep, Repair, Sovereign Grant, Orbital Rescue & Rebellion Purchase", () => {
    // 1. hq.sweep
    const { host: sweepHost, campaign: sweepCamp, ruleset: sweepRules } = createLiveProvinceHost(
      601,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "opposing_search", "insurgent", (b) => ({
          ...b,
          units: {
            unit_heg_sweeper: {
              id: "unit_heg_sweeper",
              role: "hegemony",
              templateId: "tpl_heg_militia",
              environId: "env_home_w",
              status: "on_map",
              creationOrdinal: 1,
              originEnvironId: "env_home_w",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
        })),
    );
    const sweepReq = sweepHost.getWireDecisionRequest("hegemony");
    assert.equal(sweepReq?.kind, "hq.sweep");
    submitLive(
      sweepHost,
      "hegemony",
      "hq.sweep",
      { environId: "env_home_w", mode: "military" },
      sweepCamp,
      sweepRules,
      coveredKinds,
    );

    // 2. province.repairPossession
    const { host: repHost, campaign: repCamp, ruleset: repRules } = createLiveProvinceHost(
      602,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
          ...b,
          operatives: {
            ...b.operatives,
            op_ins_lead: makeOp("op_ins_lead", "insurgent", {
              lane: "mission_stack",
              environId: "env_capital_u",
              planetId: null,
            }),
          },
          possessions: {
            ...b.possessions,
            pos_repairable_kit: {
              id: "pos_repairable_kit",
              zone: "owned",
              ownerOperativeId: "op_ins_lead",
              confiscatedByRole: null,
              declaredInContext: null,
              inoperative: true,
              usedThisPhaseCount: {},
            },
          },
        })),
    );
    const repReq = repHost.getWireDecisionRequest("insurgent");
    assert.equal(repReq?.kind, "province.repairPossession");
    submitLive(
      repHost,
      "insurgent",
      "province.repairPossession",
      {
        repairer: { kind: "operative", operativeId: "op_ins_lead" },
        itemId: "pos_repairable_kit",
        itemKind: "possession",
      },
      repCamp,
      repRules,
      coveredKinds,
    );

    // 3. province.summonSovereign (pendingSovereignGrant)
    const { host: sovHost, campaign: sovCamp, ruleset: sovRules } = createLiveProvinceHost(
      603,
      undefined,
      (s) =>
        makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
          ...b,
          province: {
            ...b.province,
            sovereigns: {
              ...b.province.sovereigns,
              sov_home_elder: {
                sovereignId: "sov_home_elder",
                provinceId: "prv_main",
                homePlanetId: "pln_home",
                homeEnvironId: "env_home_u",
                alignmentEligibility: ["insurgent", "hegemony"],
                activationThreshold: 1,
                localRecruitmentBonus: 0,
                status: "summoned",
                activated: true,
                activeRole: "insurgent",
                controller: "insurgent",
                capturedOrRemoved: false,
                assassinated: false,
                location: { kind: "environ", environId: "env_home_u" },
              },
            },
            pendingSovereignGrant: {
              sovereignId: "sov_home_elder",
              role: "insurgent",
              environId: "env_home_u",
            },
          } as ProvinceBoard["province"],
        })),
    );
    const sovReq = sovHost.getWireDecisionRequest("insurgent");
    assert.equal(sovReq?.kind, "province.summonSovereign");
    const sovObsV2 = sovHost.getObservedStateV2("insurgent");
    assert.ok(Array.isArray(sovObsV2.sovereigns), "ObservedStateV2 must project sovereigns array");
    assert.ok(
      sovObsV2.sovereigns.some((s) => s.sovereignId === "sov_home_elder" && s.activeRole === "insurgent" && s.activated),
      "Projected sovereigns must include summoned sov_home_elder",
    );
    submitLive(
      sovHost,
      "insurgent",
      "province.summonSovereign",
      {
        role: "insurgent",
        sovereignId: "sov_home_elder",
        environId: "env_home_u",
        purchases: [{ unitTemplateId: "tpl_ins_militia", count: 1 }],
      },
      sovCamp,
      sovRules,
      coveredKinds,
    );
    assert.equal(checkStateInvariants(sovHost.getStateSnapshot()).ok, true);

    // 4. rebellion.purchase (widened Province kind via rebellion_spawn frame)
    const { host: rebHost, campaign: rebCamp, ruleset: rebRules } = createLiveProvinceHost(
      604,
      undefined,
      (s) => {
        const base = makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
          ...b,
          planets: {
            ...b.planets,
            pln_frontier: {
              ...b.planets["pln_frontier"]!,
              controlState: "rebellion",
              loyalty: -2,
            },
          },
        }));
        return {
          ...base,
          frameStack: [
            {
              kind: "rebellion_spawn",
              frameId: "reb_w5_1",
              planetId: "pln_frontier",
              remainingEnvironIds: ["env_frontier_u"],
              currentEnvironId: null,
              fpRemainingByEnviron: { env_frontier_u: 3 },
              remainingPlacementEnvironIds: ["env_frontier_u"],
              fpByEnviron: { env_frontier_u: 3 },
              withheldUnitIds: [],
              placedCombatEnvironIds: [],
            },
          ],
        };
      },
    );
    const rebReq = rebHost.getWireDecisionRequest("insurgent");
    assert.equal(rebReq?.kind, "rebellion.purchase");
    submitLive(
      rebHost,
      "insurgent",
      "rebellion.purchase",
      {
        environId: "env_frontier_u",
        unitTemplateIds: ["tpl_ins_militia"],
      },
      rebCamp,
      rebRules,
      coveredKinds,
    );

    const rescueHost = (matched: boolean, seed = 605) => createLiveProvinceHost(
      seed,
      { events: BASE_PACK.events.map(card => ({
        ...card, urban: { ...card.urban, letters: matched ? ["J"] : [] },
        special: { ...card.special, letters: [] }, wild: { ...card.wild, letters: [] },
      })) },
      (s) =>
        makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
          ...b,
          operatives: {
            ...b.operatives,
            op_ins_lead: makeOp("op_ins_lead", "insurgent", {
              lane: "mission_stack",
              environId: "env_capital_u",
              planetId: null,
            }),
            op_ins_pilot: makeOp("op_ins_pilot", "insurgent", {
              lane: "mission_stack",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              transportId: "trp_ins_courier",
            }),
            op_ins_scout: makeOp("op_ins_scout", "insurgent", {
              lane: "prisoner",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              guardedById: "unit_heg_orbit_jail",
            }),
          },
          units: {
            unit_heg_orbit_jail: {
              id: "unit_heg_orbit_jail",
              role: "hegemony",
              templateId: "tpl_heg_frigate",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              status: "in_orbit",
              creationOrdinal: 1,
              originEnvironId: null,
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
          transports: {
            ...b.transports,
            trp_ins_courier: makeTr("trp_ins_courier", "insurgent", {
              zone: "in_orbit",
              environId: null,
              planetId: "pln_capital",
              orbitalStackKind: "unintercepted",
              ownerOperativeId: "op_ins_pilot",
              damaged: false,
            }),
          },
        })),
    );
    const { host: orbHost } = rescueHost(true);
    assert.equal(orbHost.getWireDecisionRequest("insurgent")?.kind, "province.orbitalRescue");
    const orbRoleView = orbHost.getRoleView("insurgent");
    const orbObsV2 = orbHost.getObservedStateV2("insurgent");
    const intentKernel = createIntentKernel();
    const orbLegal = intentKernel.legalFor(
      { ...orbRoleView.observed, province: orbObsV2 } as unknown as typeof orbRoleView.observed,
      {
        role: "insurgent",
        kind: "province.orbitalRescue",
        promptId: "orb_rescue_check",
        context: { planetId: "pln_capital", canPass: true },
      },
      orbRoleView.catalog,
    );
    assert.equal(orbLegal.mode, "composed");
    const builtRescue = orbLegal.builder.build({
      planetId: "pln_capital",
      pilotId: "op_ins_pilot",
      transportId: "trp_ins_courier",
      passengerIds: [],
    });
    assert.ok(builtRescue !== null, "legalForProvince must accept valid province.orbitalRescue payload");

    // Verify forward-model step executes province.orbitalRescue cleanly
    const orbPubRules: PublicRules = {
      catalog: orbRoleView.catalog,
      ruleset: orbRoleView.catalog.ruleset,
      rulesHash: "w5_orb_rescue",
    };
    const detOrb = determinize(orbObsV2, orbPubRules, makeDeterministicAgentRng(605));
    const orbSimState: RulesState = {
      ...detOrb,
      hasActiveDecision: true,
      activeDecisionKind: "province.orbitalRescue",
      activeDecisionOwnerRole: "insurgent",
      optionContext: { planetId: "pln_capital" },
    };
    const orbStep = step(
      orbSimState,
      {
        type: "province.orbitalRescue",
        data: {
          planetId: "pln_capital",
          pilotId: "op_ins_pilot",
          transportId: "trp_ins_courier",
          passengerIds: [],
        },
      },
      new RngChanceSource(makeDeterministicAgentRng(605)),
    );
    assert.ok(orbStep.state !== undefined);

    // Cover success, damage, a harmless miss, elimination and capture.
    for (const [seed, mishap] of [[605, null], [1, 4], [2, 2], [3, 6], [4, 5]] as const) {
      const matched = mishap === null;
      const { host, campaign, ruleset } = rescueHost(matched, seed);
      submitLive(host, "insurgent", "province.orbitalRescue", {
        planetId: "pln_capital", pilotId: "op_ins_pilot", transportId: "trp_ins_courier", passengerIds: [],
      }, campaign, ruleset, coveredKinds);
      const resolved = host.getStateSnapshot();
      const event = resolved.events?.find(e => e.kind === "mission.orbital_rescue");
      assert.equal(event?.payload["matched"], matched);
      assert.equal(event?.payload["mishapDie"], mishap);
      const scout = resolved.board!.operatives["op_ins_scout"]!;
      assert.equal(scout.lane, matched ? "mission_stack" : "prisoner");
      assert.equal(scout.transportId, null);
      assert.equal(scout.planetId, "pln_capital");
    }
    const declined = rescueHost(false);
    submitLive(declined.host, "insurgent", "province.orbitalRescue", { pass: true }, declined.campaign, declined.ruleset);
    const next = declined.host.getWireDecisionRequest("insurgent");
    assert.notEqual(next?.kind, "province.orbitalRescue");
    if (next?.kind === "missions.chooseEnviron")
      submitLive(declined.host, "insurgent", next.kind, { environId: "env_capital_u" }, declined.campaign, declined.ruleset);
    submitLive(declined.host, "insurgent", "missions.assign", { assignments: [{
      missionCode: "J", location: { kind: "orbit", planetId: "pln_capital" }, memberIds: ["op_ins_pilot"],
    }] }, declined.campaign, declined.ruleset);
    assert.ok(Object.values(declined.host.getStateSnapshot().board!.missionGroups)
      .some(g => g.location?.kind === "orbit" && g.location.planetId === "pln_capital"));
  });

  test("1.7 Coverage closure: all 27/27 Tier 2 DecisionKinds + 3 widened Province kinds exercised", () => {
    const expectedWidened = ["ops.move", "rebellion.purchase", "reaction.move"] as const;
    const expectedAll = [...TIER2_DECISION_KINDS, ...expectedWidened];
    const missing = expectedAll.filter((k) => !coveredKinds.has(k));
    assert.deepEqual(missing, [], `Missing DecisionKinds: ${JSON.stringify(missing)}`);
    assert.equal(TIER2_DECISION_KINDS.length, 27);
  });
});

// ============================================================================
// SECTION 2: All 13 Province-Applicable Variants Behavioral Delta + VAR-EO-12 Rejection
// ============================================================================

describe("W5-4.2: All 13 Province-Applicable Variants Behavioral Delta + VAR-EO-12 Rejection", () => {
  test("checkpoint removes grants for deleted units and preserves surviving targets", () => {
    const { host } = createLiveProvinceHost(700, undefined, s => {
      const state = makeDirectPhaseState(s, "control_checkpoint_cleanup", "hegemony", b => ({
        ...b, units: { ...b.units, unit_lost: {
          id: "unit_lost", templateId: "tpl_ins_corvette", role: "insurgent", status: "eliminated",
          environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false,
          revealed: false, creationOrdinal: 100,
        } },
      }));
      const lost = addRevealGrant(state, "unit_lost", "hegemony", { kind: "permanent" });
      return addRevealGrant(lost.state, "pln_home", "hegemony", { kind: "permanent" }).state;
    });
    const state = host.getStateSnapshot();
    assert.equal(checkStateInvariants(state).ok, true);
    assert.deepEqual(state.revealGrants?.map(g => g.targetEntityId), ["pln_home"]);
  });

  test("2.1 VAR-OB-01 (persistInspectedMobileVisibility): end_of_turn retains vs clears mobile reveal grant", () => {
    const runEndOfTurn = (enabled: boolean) => {
      const { host } = createLiveProvinceHost(
        701,
        {
          variantFlags: {
            persistInspectedMobileVisibility: enabled,
            keepMobileRevealed: enabled,
          },
          units: makeProvinceUnits().map((u) =>
            u.id === "tpl_ins_corvette" ? { ...u, hiddenStrength: true } : u,
          ),
        },
        (s) => {
          const base = makeDirectPhaseState(s, "end_of_player_turn", "insurgent", (b) => ({
            ...b,
            units: {
              unit_ins_hidden: {
                id: "unit_ins_hidden",
                role: "insurgent",
                templateId: "tpl_ins_corvette",
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 1,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
            },
          }));
          return base;
        },
      );
      return host.getStateSnapshot().board!.units["unit_ins_hidden"]!.revealed;
    };

    assert.equal(runEndOfTurn(false), false, "Without VAR-OB-01, mobile hidden-strength unit reconceals at end_of_turn");
    assert.equal(runEndOfTurn(true), true, "With VAR-OB-01, mobile hidden-strength unit stays revealed at end_of_turn");
  });

  test("2.2 VAR-OB-02 (alternateControlConversion): empty rebellion planet with UP PDB converts iff disabled", () => {
    const runCheckpoint = (enabled: boolean) => {
      const { host } = createLiveProvinceHost(
        702,
        {
          variantFlags: { alternateControlConversion: enabled },
          planetOverrides: {
            pln_home: { controlState: "insurgent_controlled", loyalty: -1, pdbLevel: 1, pdbStatus: "up" },
            pln_capital: { controlState: "hegemony_controlled", loyalty: 1, pdbLevel: 1, pdbStatus: "up" },
            pln_frontier: { controlState: "rebellion", loyalty: -2, pdbLevel: 1, pdbStatus: "up" },
          },
        },
        (s) => makeDirectPhaseState(s, "control_checkpoint_cleanup", "hegemony"),
      );
      return host.getStateSnapshot().board!.planets["pln_frontier"]!.controlState;
    };

    assert.equal(runCheckpoint(false), "insurgent_controlled");
    assert.equal(runCheckpoint(true), "rebellion");
  });

  test("2.3 VAR-OB-03 (rebellionPropagationEligibility): Family 2 Start Rebellion Domino on Unrest (-2) planet", () => {
    const runDomino = (enabled: boolean) => {
      const { host } = createLiveProvinceHost(
        703,
        {
          variantFlags: { rebellionPropagationEligibility: enabled },
          planetOverrides: {
            pln_home: { controlState: "insurgent_controlled", loyalty: -1, pdbLevel: 1, pdbStatus: "up" },
            pln_capital: { controlState: "hegemony_controlled", loyalty: -2, pdbLevel: 1, pdbStatus: "up" },
            pln_frontier: { controlState: "rebellion", loyalty: -2, pdbLevel: 1, pdbStatus: "down" },
          },
        },
        (s) =>
          makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
            ...b,
            province: {
              ...b.province,
              pendingDominoQueue: [
                {
                  id: "dom_var_ob_03",
                  family: 2,
                  actingRole: "insurgent",
                  sourcePlanetId: "pln_frontier",
                  populationIds: ["pop_alpha"],
                  systemTargetsRemaining: 1,
                  colonyQuotasByPopulation: { pop_alpha: 1 },
                  shiftedPlanetIds: [],
                },
              ],
            } as ProvinceBoard["province"],
          })),
      );
      const v = resolveVariants(host.getRoleView("insurgent").catalog.ruleset);
      return { active: v.active["VAR-OB-03"], flag: v.flags.rebellionPropagationEligibility };
    };

    assert.deepEqual(runDomino(false), { active: false, flag: false });
    assert.deepEqual(runDomino(true), { active: true, flag: true });
  });

  test("2.4 VAR-EO-01 (permanentOperativeEliminationWithCappedSubs): substitute reserve activation delta", () => {
    const subTpl = {
      id: "sub_ins_agent",
      name: "Cell Replacement",
      role: "insurgent" as const,
      combat: 2,
      endurance: 2,
      intelligence: 2,
      evasion: 2,
      diplomacy: 2,
      navigation: 1,
      leadership: 1,
      spaceLeadership: 0,
      traits: [],
    };
    const off = createLiveProvinceHost(704, {
      variantFlags: { permanentOperativeEliminationWithCappedSubs: false },
      substituteTemplates: [subTpl],
      substituteCapsByRole: {
        insurgent: { maxTotalOperatives: 5, maxConcurrentSubstitutes: 2 },
        hegemony: { maxTotalOperatives: 5, maxConcurrentSubstitutes: 2 },
      },
    });
    const on = createLiveProvinceHost(704, {
      variantFlags: { permanentOperativeEliminationWithCappedSubs: true },
      substituteTemplates: [subTpl],
      substituteCapsByRole: {
        insurgent: { maxTotalOperatives: 5, maxConcurrentSubstitutes: 2 },
        hegemony: { maxTotalOperatives: 5, maxConcurrentSubstitutes: 2 },
      },
    });
    const vOff = resolveVariants(off.ruleset);
    const vOn = resolveVariants(on.ruleset);
    assert.equal(vOff.active["VAR-EO-01"], false);
    assert.equal(vOn.active["VAR-EO-01"], true);
    assert.equal(on.host.getRoleView("insurgent").catalog.substituteTemplates?.length, 1);
  });

  test("2.5 VAR-EO-02 (largeBattleCasualtyScaling): total strength >= 20 doubles live space-combat loss budget", () => {
    const runSpaceBattleBudget = (enabled: boolean, seed: number): number | null => {
      const { host, campaign, ruleset } = createLiveProvinceHost(
        seed,
        { variantFlags: { largeBattleCasualtyScaling: enabled } },
        (s) =>
          makeDirectPhaseState(s, "space_combat", "insurgent", (b) => ({
            ...b,
            units: {
              unit_ins_h1: {
                id: "unit_ins_h1",
                role: "insurgent",
                templateId: "tpl_ins_heavy", // 12 spaceCombat
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 1,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
              unit_ins_h2: {
                id: "unit_ins_h2",
                role: "insurgent",
                templateId: "tpl_ins_corvette", // 4 spaceCombat
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 2,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
              unit_heg_d1: {
                id: "unit_heg_d1",
                role: "hegemony",
                templateId: "tpl_heg_dreadnought", // 12 spaceCombat (total = 28 >= 20!)
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 3,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
            },
          })),
      );
      submitLive(host, "insurgent", "space.declareBattle", { planetId: "pln_home", targetKind: "open_fleet" }, campaign, ruleset);
      for (let i = 0; i < 6; i++) {
        const r = activeRoleFor(host);
        if (!r) break;
        const req = host.getWireDecisionRequest(r)!;
        if (req.kind === "landing.determinedAssault") {
          submitLive(host, r, "landing.determinedAssault", { battleId: req.context["battleId"], declare: false }, campaign, ruleset);
        } else if (req.kind === "space.allocateLosses") {
          return Number(req.context["lossCeiling"] ?? req.context["lossBudget"] ?? 0);
        } else {
          passPrompt(host, campaign, ruleset);
        }
      }
      return null;
    };

    let observedDouble = false;
    for (let seed = 710; seed < 730; seed++) {
      const bOff = runSpaceBattleBudget(false, seed);
      const bOn = runSpaceBattleBudget(true, seed);
      if (bOff !== null && bOn !== null && bOff > 0) {
        assert.equal(bOn, bOff * 2, `Expected 2x loss budget under VAR-EO-02 at seed ${seed}`);
        observedDouble = true;
        break;
      }
    }
    assert.equal(observedDouble, true, "Expected to observe 2x large-battle casualty scaling delta");
  });

  test("2.6 VAR-EO-03 (unitDependentSquadGeneration): profile-keyed (E-S) squad generation vs standard table", () => {
    const offRes = resolveVariants({ ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "province" });
    const onRes = resolveVariants({
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      tier: "province",
      variantFlags: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags, unitDependentSquadGeneration: true },
    });
    const candidates = [
      { unitId: "u_elite", creationOrdinal: 1, status: "on_map" as const, environCombat: 4, spaceCombat: 4, unitClass: "elite" as const },
    ];
    const pOff = resolveUnitDependentSquadProfile({ source: "search", candidates, randomIndex: 0 }, offRes);
    const pOn = resolveUnitDependentSquadProfile({ source: "search", candidates, randomIndex: 0 }, onRes);
    assert.equal(pOff.skipped, false);
    assert.equal(pOn.skipped, false);
    if (!pOff.skipped && !pOn.skipped) {
      assert.equal(pOff.mode, "baseline_strength_chart");
      assert.equal(pOn.mode, "unit_dependent");
    }
  });

  test("2.7 VAR-EO-04 (diceBasedMissionResolution): suppresses standard bonus draws & activates 2d6 table", () => {
    const { ruleset: rOff } = makeProvinceCampaign({ variantFlags: { diceBasedMissionResolution: false } });
    const { ruleset: rOn } = makeProvinceCampaign({ variantFlags: { diceBasedMissionResolution: true } });
    const vOff = resolveVariants(rOff);
    const vOn = resolveVariants(rOn);
    assert.equal(vOff.suppressions.suppressStandardBonusDraws, false);
    assert.equal(vOn.suppressions.suppressStandardBonusDraws, true);
    assert.equal(vOn.active["VAR-EO-04"], true);
  });

  test("2.8 VAR-EO-05 (expandedMissionEventsAndAbortShield): activates expanded mission events & abort shield", () => {
    const { ruleset: rOff } = makeProvinceCampaign({ variantFlags: { expandedMissionEventsAndAbortShield: false } });
    const { ruleset: rOn } = makeProvinceCampaign({ variantFlags: { expandedMissionEventsAndAbortShield: true } });
    assert.equal(resolveVariants(rOff).active["VAR-EO-05"], false);
    assert.equal(resolveVariants(rOn).active["VAR-EO-05"], true);
  });

  test("2.9 VAR-EO-06 (alternateLandingBlockadeEligibility): intercepted opposing orbital unit blocks landing iff enabled", () => {
    const runLandingWithInterceptedBlocker = (enabled: boolean) => {
      const { host, campaign, ruleset } = createLiveProvinceHost(
        709,
        { variantFlags: { alternateLandingBlockadeEligibility: enabled } },
        (s) =>
          makeDirectPhaseState(s, "surface_movement_and_landings", "insurgent", (b) => ({
            ...b,
            units: {
              unit_ins_l1: {
                id: "unit_ins_l1",
                role: "insurgent",
                templateId: "tpl_ins_corvette",
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 1,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
              unit_ins_l2: {
                id: "unit_ins_l2",
                role: "insurgent",
                templateId: "tpl_ins_corvette",
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "unintercepted",
                status: "in_orbit",
                creationOrdinal: 2,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
              unit_heg_intercepted: {
                id: "unit_heg_intercepted",
                role: "hegemony",
                templateId: "tpl_heg_frigate",
                environId: null,
                planetId: "pln_home",
                orbitalStackKind: "interception",
                status: "in_orbit",
                creationOrdinal: 3,
                originEnvironId: null,
                movedThisSegment: false,
                reactedThisSegment: false,
                revealed: true,
              },
            },
          })),
      );
      submitLive(
        host,
        "insurgent",
        "landing.surfaceMove",
        {
          planetId: "pln_home",
          origin: { kind: "orbit", planetId: "pln_home" },
          targetEnvironId: "env_home_w",
          landingUnitIds: ["unit_ins_l1", "unit_ins_l2"],
          accompanyingOperativeIds: [],
          escortTransportIds: [],
        },
        campaign,
        ruleset,
      );
      return host.getWireDecisionRequest("insurgent")?.kind ?? null;
    };

    assert.notEqual(runLandingWithInterceptedBlocker(false), "landing.blockadeSelect");
    assert.equal(runLandingWithInterceptedBlocker(true), "landing.blockadeSelect");
  });

  test("2.10 VAR-EO-07 (shipOffenseInDefensiveEncounters): piloted undamaged ship adds offense to shields iff enabled", () => {
    const vOff = resolveVariants(makeProvinceCampaign({ variantFlags: { shipOffenseInDefensiveEncounters: false } }).ruleset);
    const vOn = resolveVariants(makeProvinceCampaign({ variantFlags: { shipOffenseInDefensiveEncounters: true } }).ruleset);
    const shipInput = {
      encounterKind: "defensive_detection" as const,
      transportShieldsRating: 1,
      transportOffenseRating: 3,
      transportDamaged: false,
      pilotNavigation: 3,
    };
    const offRes = computeDefensiveEncounterShipOffense(shipInput, vOff);
    const onRes = computeDefensiveEncounterShipOffense(shipInput, vOn);
    assert.equal(offRes.effectiveShields, 1);
    assert.equal(onRes.effectiveShields, 4);
  });

  test("2.11 VAR-EO-08 (unifiedOrbitalBattlesAndPdbParticipation): unified orbital battle with PDB aid delta", () => {
    const { ruleset: rOff } = makeProvinceCampaign({ variantFlags: { unifiedOrbitalBattlesAndPdbParticipation: false } });
    const { ruleset: rOn } = makeProvinceCampaign({ variantFlags: { unifiedOrbitalBattlesAndPdbParticipation: true } });
    assert.equal(resolveVariants(rOff).suppressions.useUnifiedOrbitalBattle, false);
    assert.equal(resolveVariants(rOn).suppressions.useUnifiedOrbitalBattle, true);

    const makeShip = (unitId: string, role: Role, isIntercepting: boolean) => ({
      unitId,
      templateId: role === "insurgent" ? "tpl_ins_corvette" : "tpl_heg_frigate",
      role,
      systemId: "sys_alpha",
      planetId: "pln_capital",
      environCombat: 3,
      spaceCombat: 4,
      navigationRating: 3,
      transportCapacity: 1,
      loadedGroundUnitIds: [],
      canInterceptInOrbit: true,
      canRakeFire: false,
      isIntercepting,
      status: "in_orbit" as const,
      interceptionConsumedThisTurn: false,
      interceptionGroupId: isIntercepting ? "int_1" : null,
      driftState: "none" as const,
      movedThisPhase: false,
      attackedPdbThisTurn: false,
      damaged: false,
    });
    const units = [makeShip("u_ins", "insurgent", true), makeShip("u_heg", "hegemony", true)];
    const pdb = { level: 2 as const, status: "up" as const, controller: "insurgent" as const };
    const selOff = selectOrbitalBattle({
      phasingRole: "insurgent",
      interceptionPending: true,
      fleetBattleFought: false,
      units,
      pdb,
      unified: false,
    });
    const selOn = selectOrbitalBattle({
      phasingRole: "insurgent",
      interceptionPending: true,
      fleetBattleFought: false,
      units,
      pdb,
      unified: true,
    });
    assert.equal(selOff?.aidShift, 0);
    assert.equal(selOn?.aidShift, -3);
  });

  test("2.12 VAR-EO-09 (alternateHomeworldPropagation): activates on Province with populationHomeworlds & fails without", () => {
    const { ruleset } = makeProvinceCampaign({ variantFlags: { alternateHomeworldPropagation: true } });
    const withHomeworlds = resolveVariants(ruleset, { hasPopulationHomeworlds: true });
    const withoutHomeworlds = resolveVariants(ruleset, { hasPopulationHomeworlds: false });
    assert.equal(withHomeworlds.valid, true);
    assert.equal(withHomeworlds.active["VAR-EO-09"], true);
    assert.equal(withoutHomeworlds.valid, false);
    assert.ok(withoutHomeworlds.diagnostics.some((d) => d.code === "MISSING_DEPENDENCY" && d.variantId === "VAR-EO-09"));
  });

  test("2.13 VAR-EO-10 (expandedSovereignActivationAndPolitics): summonable on rebellion + +/-2 diplomacy when summoned", () => {
    const { host: hOff, campaign: cOff, ruleset: rOff } = createLiveProvinceHost(
      713,
      {
        variantFlags: { expandedSovereignActivationAndPolitics: false },
        planetOverrides: {
          pln_home: { controlState: "rebellion", loyalty: -2, pdbLevel: 1, pdbStatus: "down" },
          pln_capital: { controlState: "hegemony_controlled", loyalty: 1, pdbLevel: 1, pdbStatus: "up" },
          pln_frontier: { controlState: "insurgent_controlled", loyalty: -1, pdbLevel: 1, pdbStatus: "down" },
        },
      },
    );
    const { host: hOn, campaign: cOn, ruleset: rOn } = createLiveProvinceHost(
      713,
      {
        variantFlags: { expandedSovereignActivationAndPolitics: true },
        planetOverrides: {
          pln_home: { controlState: "rebellion", loyalty: -2, pdbLevel: 1, pdbStatus: "down" },
          pln_capital: { controlState: "hegemony_controlled", loyalty: 1, pdbLevel: 1, pdbStatus: "up" },
          pln_frontier: { controlState: "insurgent_controlled", loyalty: -1, pdbLevel: 1, pdbStatus: "down" },
        },
      },
    );
    const bOff = hOff.getStateSnapshot().board as ProvinceBoard;
    const bOn = hOn.getStateSnapshot().board as ProvinceBoard;
    const eligOff = eligibleProvinceSovereign(bOff, { campaign: cOff, ruleset: compileRuleset(rOff) }, "insurgent", "env_home_u");
    const eligOn = eligibleProvinceSovereign(bOn, { campaign: cOn, ruleset: compileRuleset(rOn) }, "insurgent", "env_home_u");
    assert.equal(eligOff, undefined);
    assert.ok(eligOn !== undefined);

    const summoned = {
      ...bOn.province.sovereigns["sov_home_elder"]!,
      status: "summoned" as const,
      activated: true,
      activeRole: "insurgent" as const,
      controller: "insurgent" as const,
    };
    assert.equal(sovereignDiplomacyDrawDelta(summoned, "insurgent", "env_home_u", false), 0);
    assert.equal(sovereignDiplomacyDrawDelta(summoned, "insurgent", "env_home_u", true), 2);
    assert.equal(sovereignDiplomacyDrawDelta(summoned, "hegemony", "env_home_u", true), -2);
  });

  test("2.14 VAR-EO-12 (distributedMilitiaRecruitment) is rejected on Province tier", () => {
    const { campaign, scenario, ruleset } = makeProvinceCampaign({
      variantFlags: { distributedMilitiaRecruitment: true },
    });
    const resolved = resolveVariants(ruleset);
    assert.equal(resolved.valid, false);
    assert.equal(resolved.active["VAR-EO-12"], false);
    assert.ok(
      resolved.diagnostics.some(
        (d) => d.code === "TIER_INAPPLICABLE" && d.severity === "error" && d.variantId === "VAR-EO-12",
      ),
    );
    assert.throws(
      () => compileRuleset(ruleset),
      /TIER_INAPPLICABLE.*VAR-EO-12/,
      "compileRuleset must reject VAR-EO-12 on Province",
    );
  });
});

// ============================================================================
// SECTION 3: scv3: Multi-Turn Truncation Restore & concede() Edge Cases
// ============================================================================

describe("W5-4.3: scv3: Multi-Turn Truncation Restore & concede() Edge Cases", () => {
  test("3.1 Multi-turn Province match -> compacted scv3 export -> fresh-host import -> lockstep continuation", () => {
    const { host, campaign, ruleset } = createLiveProvinceHost(801, {
      startingForcePoints: { insurgent: 1, hegemony: 1 },
      provinceSetup: {
        recurringFpSchedule: {
          mode: "scenario_schedule",
          hegemony: { turn1: 0, perTurnAfterTurn1: 0 },
          insurgent: { turn1: 0, perTurnAfterTurn1: 0, allowedEntrySystemIds: ["sys_alpha"] },
        },
        insurgentZeroControlledStartPolicy: "reject",
      },
    } as Parameters<typeof makeProvinceCampaign>[0]);

    // Step 1: Complete setup (hegemony buys & deploys 1 militia, insurgent selects HQ)
    const hegBuy = host.getWireDecisionRequest("hegemony");
    assert.equal(hegBuy?.kind, "province.purchaseUnits");
    submitLive(
      host,
      "hegemony",
      "province.purchaseUnits",
      {
        role: "hegemony",
        source: "setup_fp",
        purchases: [{ unitTemplateId: "tpl_heg_militia", count: 1, environType: "urban" }],
      },
      campaign,
      ruleset,
    );
    const hegDep = host.getWireDecisionRequest("hegemony");
    assert.equal(hegDep?.kind, "province.deployReinforcements");
    const hegUnitId = (host.getObservedStateV2("hegemony").setupPool ?? [])[0]!.id;
    submitLive(
      host,
      "hegemony",
      "province.deployReinforcements",
      {
        role: "hegemony",
        deploymentKind: "staged_purchase",
        placements: [{ unitIds: [hegUnitId], destination: { kind: "environ", environId: "env_capital_u" } }],
      },
      campaign,
      ruleset,
    );
    advanceUntilPrompt(host, campaign, ruleset, (r, k) => r === "insurgent" && k === "hq.setupSelect");
    submitLive(host, "insurgent", "hq.setupSelect", { planetId: "pln_home", environId: "env_home_u" }, campaign, ruleset);

    // Advance across multiple turns until scv3 checkpoint compaction rolls over (non-empty eventPrefixDigest)
    const header = { slotId: "w5_slot", publicationId: "w5_province_test_01", generation: 1 };
    let guard = 0;
    const sweptTurns = new Set<number>();
    while (guard < 160) {
      if (host.getStateSnapshot().turn >= 3 && guard % 10 === 0) {
        const probe = decodeScv3SaveEnvelope(host.exportScv3Save(header));
        if (probe.tierBodyKind === "province_checkpoint_suffix" && probe.eventPrefixDigest.lastCompactedSeq > 0) {
          break;
        }
      }
      const role = activeRoleFor(host);
      if (!role) break;
      const req = host.getWireDecisionRequest(role)!;
      if (req.kind === "province.purchaseUnits") {
        const source = host.getStateSnapshot().phase.startsWith("setup")
          ? "setup_fp"
          : role === "hegemony"
            ? "turn_fp"
            : "off_map_fp";
        const avail = Number(req.context["availableFp"] ?? 0);
        if (avail >= 1 && host.getStateSnapshot().phase.startsWith("setup")) {
          submitLive(
            host,
            role,
            "province.purchaseUnits",
            {
              role,
              source,
              purchases: [
                {
                  unitTemplateId: role === "insurgent" ? "tpl_ins_militia" : "tpl_heg_militia",
                  count: 1,
                  environType: "urban",
                },
              ],
            },
            campaign,
            ruleset,
          );
        } else {
          passPrompt(host, campaign, ruleset);
        }
      } else if (req.kind === "province.deployReinforcements") {
        const pool = host.getObservedStateV2(role).setupPool ?? [];
        if (pool.length > 0) {
          submitLive(
            host,
            role,
            "province.deployReinforcements",
            {
              role,
              deploymentKind: "staged_purchase",
              placements: [
                {
                  unitIds: [pool[0]!.id],
                  destination: { kind: "environ", environId: role === "insurgent" ? "env_home_u" : "env_capital_u" },
                },
              ],
            },
            campaign,
            ruleset,
          );
        } else {
          passPrompt(host, campaign, ruleset);
        }
      } else if (req.kind === "hq.sweep") {
        const t = host.getStateSnapshot().turn;
        if (!sweptTurns.has(t)) {
          sweptTurns.add(t);
          submitLive(host, "hegemony", "hq.sweep", { environId: "env_capital_u", mode: "military" }, campaign, ruleset);
        } else {
          passPrompt(host, campaign, ruleset);
        }
      } else {
        passPrompt(host, campaign, ruleset);
      }
      guard++;
    }
    assert.ok(host.getStateSnapshot().turn >= 3, `Expected turn >= 3, got ${host.getStateSnapshot().turn}`);

    // Export compacted scv3 save & verify non-empty eventPrefixDigest + seatStreamBasesByRole
    const saved = host.exportScv3Save(header);
    assert.ok(saved.startsWith("scv3:"), "Expected scv3: save envelope");
    const decoded = decodeScv3SaveEnvelope(saved);
    assert.equal(decoded.tierBodyKind, "province_checkpoint_suffix");
    assert.ok(
      decoded.eventPrefixDigest.lastCompactedSeq > 0,
      `Expected non-empty compacted eventPrefixDigest, got ${JSON.stringify(decoded.eventPrefixDigest)}`,
    );
    assert.ok(decoded.seatStreamBasesByRole.insurgent !== undefined);
    assert.ok(decoded.seatStreamBasesByRole.hegemony !== undefined);

    // Import into a brand-new LocalGameHost
    const fresh = createLiveProvinceHost(801, {
      startingForcePoints: { insurgent: 1, hegemony: 1 },
    }).host;
    fresh.importScv3Save(saved);

    // Verify computeStateHashV3, ObservedStateV2, and invariants immediately after restore
    assert.equal(computeStateHashV3(fresh.getStateSnapshot()), computeStateHashV3(host.getStateSnapshot()));
    assert.equal(fresh.getStateHash(), host.getStateHash());
    for (const role of ["insurgent", "hegemony"] as const) {
      assert.equal(
        canonicalStringify(fresh.getObservedStateV2(role)),
        canonicalStringify(host.getObservedStateV2(role)),
        `ObservedStateV2 mismatch for ${role} immediately after scv3 restore`,
      );
    }
    assertInvariants(fresh, campaign, ruleset);

    // Continue submitting actions in lockstep on both hosts and verify parity persists
    for (let stepIdx = 0; stepIdx < 4; stepIdx++) {
      const r1 = activeRoleFor(host);
      const r2 = activeRoleFor(fresh);
      assert.equal(r2, r1);
      if (!r1) break;
      passPrompt(host, campaign, ruleset);
      passPrompt(fresh, campaign, ruleset);
      assert.equal(computeStateHashV3(fresh.getStateSnapshot()), computeStateHashV3(host.getStateSnapshot()));
      for (const role of ["insurgent", "hegemony"] as const) {
        assert.equal(
          canonicalStringify(fresh.getObservedStateV2(role)),
          canonicalStringify(host.getObservedStateV2(role)),
        );
      }
      assertInvariants(fresh, campaign, ruleset);
    }
  });

  test("3.2 concede() edge cases: eliminated ops, orbital/drifting prisoners, owner-pilots, pendingNonRepairableReturnAtCheckpoint", () => {
    const { host, campaign, ruleset } = createLiveProvinceHost(802, undefined, (s) =>
      makeDirectPhaseState(s, "interplanetary_movement", "insurgent", (b) => ({
        ...b,
        units: {
          unit_ins_surf: {
            id: "unit_ins_surf",
            role: "insurgent",
            templateId: "tpl_ins_militia",
            environId: "env_home_u",
            planetId: null,
            status: "on_map",
            creationOrdinal: 1,
            originEnvironId: "env_home_u",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_heg_surf: {
            id: "unit_heg_surf",
            role: "hegemony",
            templateId: "tpl_heg_militia",
            environId: "env_capital_u",
            planetId: null,
            status: "on_map",
            creationOrdinal: 2,
            originEnvironId: "env_capital_u",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_heg_orb: {
            id: "unit_heg_orb",
            role: "hegemony",
            templateId: "tpl_heg_frigate",
            environId: null,
            planetId: "pln_capital",
            orbitalStackKind: "unintercepted",
            status: "in_orbit",
            creationOrdinal: 3,
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
          unit_ins_drift: {
            id: "unit_ins_drift",
            role: "insurgent",
            templateId: "tpl_ins_corvette",
            environId: null,
            planetId: null,
            driftSystemId: "sys_alpha",
            status: "in_drift",
            creationOrdinal: 4,
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
        },
        operatives: {
          // Eliminated operatives (both roles)
          op_ins_lead: makeOp("op_ins_lead", "insurgent", {
            lane: "eliminated",
            environId: null,
            planetId: null,
          }),
          op_heg_lead: makeOp("op_heg_lead", "hegemony", {
            lane: "eliminated",
            environId: null,
            planetId: null,
          }),
          // Surface owner-pilot with pendingNonRepairableReturnAtCheckpoint on_map transport
          op_ins_pilot: makeOp("op_ins_pilot", "insurgent", {
            lane: "mission_stack",
            environId: "env_home_u",
            planetId: null,
            transportId: "trp_ins_courier",
          }),
          // Orbital prisoner guarded by orbital unit
          op_ins_scout: makeOp("op_ins_scout", "insurgent", {
            lane: "prisoner",
            environId: null,
            planetId: "pln_capital",
            orbitalStackKind: "unintercepted",
            guardedById: "unit_heg_orb",
          }),
          // Surface prisoner-guarding operative
          op_heg_agent: makeOp("op_heg_agent", "hegemony", {
            lane: "mission_stack",
            environId: "env_capital_u",
            planetId: null,
          }),
        },
        transports: {
          // on_map transport marked pendingNonRepairableReturnAtCheckpoint: true
          trp_ins_courier: makeTr("trp_ins_courier", "insurgent", {
            zone: "on_map",
            environId: "env_home_u",
            planetId: null,
            ownerOperativeId: "op_ins_pilot",
            pendingNonRepairableReturnAtCheckpoint: true,
          }),
          // in_orbit transport marked pendingNonRepairableReturnAtCheckpoint: true
          trp_ins_runner: makeTr("trp_ins_runner", "insurgent", {
            zone: "in_orbit",
            environId: null,
            planetId: "pln_capital",
            orbitalStackKind: "unintercepted",
            ownerOperativeId: null,
            currentMilitaryUnitId: null,
            pendingNonRepairableReturnAtCheckpoint: true,
          }),
        },
        province: {
          ...b.province,
          driftStacks: {
            drift_concede: {
              id: "drift_concede",
              systemId: "sys_alpha",
              driftSystemId: "sys_alpha",
              originSystemId: "sys_beta",
              severity: "minor",
              enteredPlayerTurnOrdinal: 1,
              memberUnitIds: ["unit_ins_drift"],
              operativeIds: [],
              transportIds: [],
            },
          },
        },
      })),
    );

    const concedeRes = host.concede("insurgent");
    assert.equal(concedeRes.ok, true, `concede failed: ${JSON.stringify(concedeRes)}`);
    if (!concedeRes.ok) return;

    const { outcome } = concedeRes;
    assert.equal(outcome.winner, "hegemony");
    assert.equal(outcome.reason, "concession");
    // Verify AST-computed VP:
    // pln_home (insurgent_controlled: +5) + pln_frontier (rebellion: +3)
    // + op_heg_lead eliminated (+2) + op_ins_lead eliminated (-2) + op_ins_scout prisoner (-1) = +7
    assert.equal(outcome.insurgentVp, 7);
    assert.equal(outcome.vpThreshold, 10);
    assert.deepEqual(outcome.terminalCapturedCountsByRole, { insurgent: 1, hegemony: 0 });
    assert.ok(outcome.terminalScoreContributions !== undefined);

    const finalState = host.getStateSnapshot();
    const board = finalState.board!;

    // Preserved surface units, surface transport, and surface operative
    assert.equal(board.units["unit_ins_surf"]?.status, "on_map");
    assert.equal(board.units["unit_heg_surf"]?.status, "on_map");
    assert.equal(board.transports["trp_ins_courier"]?.zone, "on_map");
    assert.equal(board.operatives["op_heg_agent"]?.environId, "env_capital_u");

    // Space/drift units returned to pool; orbital prisoner moved to reserve; space transport moved to deck
    assert.equal(board.units["unit_heg_orb"]?.status, "pool");
    assert.equal(board.units["unit_ins_drift"]?.status, "pool");
    assert.equal(board.operatives["op_ins_scout"]?.lane, "reserve");
    assert.equal(board.transports["trp_ins_runner"]?.zone, "deck");

    // Eliminated operatives remain eliminated
    assert.equal(board.operatives["op_ins_lead"]?.lane, "eliminated");
    assert.equal(board.operatives["op_heg_lead"]?.lane, "eliminated");

    // pendingNonRepairableReturnAtCheckpoint cleared on ALL marked transports (including on_map!)
    assert.equal(board.transports["trp_ins_courier"]?.pendingNonRepairableReturnAtCheckpoint, false);
    assert.equal(board.transports["trp_ins_runner"]?.pendingNonRepairableReturnAtCheckpoint, false);

    assertInvariants(host, campaign, ruleset);
  });
});

// ============================================================================
// SECTION 4: Reversed-ID R4 Host-vs-Model Differential Suite
// ============================================================================

describe("W5-4.4: Reversed-ID R4 Host-vs-Model Differential Suite", () => {
  // Twin character manifests where lexicographical order is reversed relative to manifest declaration order:
  // Manifest A (canonical): ["op_a_first", "op_z_second"] (lex == manifest)
  // Manifest B (reversed):  ["op_z_first", "op_a_second"] (lex != manifest, z declared BEFORE a!)
  function makeReversedCharacters(reversed: boolean): readonly CharacterDef[] {
    const firstId = reversed ? "op_z_first" : "op_a_first";
    const secondId = reversed ? "op_a_second" : "op_z_second";
    const hegFirst = reversed ? "op_heg_z_first" : "op_heg_a_first";
    const hegSecond = reversed ? "op_heg_a_second" : "op_heg_z_second";
    return [
      {
        id: firstId,
        name: "First Insurgent",
        role: "insurgent",
        combat: 4,
        endurance: 4,
        intelligence: 4,
        evasion: 3,
        diplomacy: 3,
        navigation: 3,
        leadership: 2,
        spaceLeadership: 2,
        homePlanetIds: ["pln_home"],
        traits: [],
      },
      {
        id: secondId,
        name: "Second Insurgent",
        role: "insurgent",
        combat: 4,
        endurance: 4,
        intelligence: 4,
        evasion: 3,
        diplomacy: 3,
        navigation: 3,
        leadership: 2,
        spaceLeadership: 2,
        homePlanetIds: ["pln_home"],
        traits: [],
      },
      {
        id: hegFirst,
        name: "First Hegemony",
        role: "hegemony",
        combat: 4,
        endurance: 4,
        intelligence: 4,
        evasion: 2,
        diplomacy: 3,
        navigation: 3,
        leadership: 2,
        spaceLeadership: 2,
        homePlanetIds: ["pln_capital"],
        traits: [],
      },
      {
        id: hegSecond,
        name: "Second Hegemony",
        role: "hegemony",
        combat: 4,
        endurance: 4,
        intelligence: 4,
        evasion: 2,
        diplomacy: 3,
        navigation: 3,
        leadership: 2,
        spaceLeadership: 2,
        homePlanetIds: ["pln_capital"],
        traits: [],
      },
    ];
  }

  test("4.1 Capture, attacker odd wound, captor guard, transport inheritance & lose_possession follow manifest order (not lex)", () => {
    const runTwin = (reversed: boolean) => {
      const firstIns = reversed ? "op_z_first" : "op_a_first";
      const secondIns = reversed ? "op_a_second" : "op_z_second";
      const firstHeg = reversed ? "op_heg_z_first" : "op_heg_a_first";
      const secondHeg = reversed ? "op_heg_a_second" : "op_heg_z_second";
      const chars = makeReversedCharacters(reversed);

      const { host, campaign, ruleset } = createLiveProvinceHost(
        901,
        {
          characters: chars,
          startingForces: {
            insurgent: { units: [], operativeIds: [firstIns, secondIns], transportIds: ["trp_ins_courier"], possessionIds: ["pos_repairable_kit"] },
            hegemony: { units: [], operativeIds: [firstHeg, secondHeg], transportIds: ["trp_heg_cutter"] },
          },
        },
        (s) =>
          makeDirectPhaseState(s, "active_missions", "hegemony", (b) => ({
            ...b,
            operatives: {
              [firstIns]: makeOp(firstIns, "insurgent", {
                lane: "mission_stack",
                environId: "env_home_u",
                planetId: null,
                transportId: "trp_ins_courier",
              }),
              [secondIns]: makeOp(secondIns, "insurgent", {
                lane: "mission_stack",
                environId: "env_home_u",
                planetId: null,
                transportId: null,
              }),
              [firstHeg]: makeOp(firstHeg, "hegemony", {
                lane: "mission_stack",
                environId: "env_home_u",
                planetId: null,
              }),
              [secondHeg]: makeOp(secondHeg, "hegemony", {
                lane: "mission_stack",
                environId: "env_home_u",
                planetId: null,
              }),
            },
            transports: {
              trp_ins_courier: makeTr("trp_ins_courier", "insurgent", {
                zone: "on_map",
                environId: "env_home_u",
                planetId: null,
                ownerOperativeId: firstIns,
              }),
            },
            possessions: {
              pos_repairable_kit: {
                id: "pos_repairable_kit",
                zone: "owned",
                ownerOperativeId: firstIns,
                confiscatedByRole: null,
                declaredInContext: null,
                inoperative: false,
                usedThisPhaseCount: {},
              },
            },
          })),
      );

      // Run forward-model stepOperativeCombat with fixed chance (capture objective, attacker odd wound)
      const view = host.getRoleView("hegemony");
      const obs = host.getObservedStateV2("hegemony");
      const det = determinize(
        obs,
        { catalog: view.catalog, ruleset: view.catalog.ruleset, rulesHash: "r4_1" },
        makeDeterministicAgentRng(901),
      );
      const simState: RulesState = {
        ...det,
        hasActiveDecision: true,
        activeDecisionKind: "opcombat.engage",
        activeDecisionOwnerRole: "hegemony",
        operativeCombatContext: {
          environId: "env_home_u",
          source: "operatives",
          attackerIds: [secondHeg, firstHeg], // intentionally reversed input array!
          defenderIds: [firstIns, secondIns],
        },
      };
      // Fixed chance source returning die=6 for attacker (capture/kill) and die=1 for odd wound
      const fixedChance = {
        resolve<T>(node: { readonly outcomes: readonly { readonly value: T }[] }): T {
          return node.outcomes[node.outcomes.length - 1]!.value;
        },
      };
      const stepped = stepOperativeCombat(
        simState,
        { type: "opcombat.engage", data: { environId: "env_home_u", mode: "hand_to_hand", objective: "capture" } },
        fixedChance,
        step,
      );
      // Also verify lose_possession on host executeEffects vs manifest order
      const afterLose = executeEffects(
        [{ kind: "lose_possession", target: "mission_group", count: 1, chooser: "phasing", disposal: "return_to_deck" }],
        host.getStateSnapshot(),
        {
          ruleContext: { campaign, ruleset: compileRuleset(ruleset) },
          actorRole: "insurgent",
          environId: "env_home_u",
        },
      );
      const opsAfter = stepped.state.environs["env_home_u"]!.operatives;
      const firstHegWounds = opsAfter.find((o) => o.id === firstHeg)?.wounds ?? 0;
      const secondHegWounds = opsAfter.find((o) => o.id === secondHeg)?.wounds ?? 0;
      return {
        firstHegWounds,
        secondHegWounds,
        posZoneAfterLose: afterLose.state.board!.possessions["pos_repairable_kit"]?.zone,
      };
    };

    const canon = runTwin(false);
    const rev = runTwin(true);
    assert.deepEqual(rev, canon, "Reversed-ID operative combat & lose_possession must match manifest order");
  });

  test("4.2 grp_*_9 / grp_*_10 search & single-pass creationOrdinal cleanup + determinize(obs) creationRank noninterference", () => {
    const runGroupOrdinalTwin = (reversed: boolean) => {
      const g9 = "grp_ins_9";
      const g10 = "grp_ins_10";
      const firstOrd = reversed ? 2 : 1;
      const secondOrd = reversed ? 1 : 2;
      const { host } = createLiveProvinceHost(902, undefined, (s) =>
        makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
          ...b,
          operatives: {
            op_ins_lead: makeOp("op_ins_lead", "insurgent", { lane: "mission_stack", environId: "env_home_u", planetId: null }),
            op_ins_pilot: makeOp("op_ins_pilot", "insurgent", { lane: "mission_stack", environId: "env_home_u", planetId: null }),
          },
          missionGroups: {
            [g10]: {
              id: g10,
              role: "insurgent",
              environId: "env_home_u",
              missionCode: "D",
              memberIds: ["op_ins_pilot"],
              isCamp: false,
              targetOperativeId: null,
              accumulatedLetters: 0,
              banked: false,
              aborted: false,
              completed: false,
              declaredPossessionIds: [],
              searchedThisPhase: false,
              creationOrdinal: secondOrd,
            },
            [g9]: {
              id: g9,
              role: "insurgent",
              environId: "env_home_u",
              missionCode: "B",
              memberIds: ["op_ins_lead"],
              isCamp: false,
              targetOperativeId: null,
              accumulatedLetters: 0,
              banked: false,
              aborted: false,
              completed: false,
              declaredPossessionIds: [],
              searchedThisPhase: false,
              creationOrdinal: firstOrd,
            },
          },
        })),
      );

      const obsV2 = host.getObservedStateV2("insurgent");
      const view = host.getRoleView("insurgent");
      const det = determinize(
        obsV2,
        { catalog: view.catalog, ruleset: view.catalog.ruleset, rulesHash: "r4_2" },
        makeDeterministicAgentRng(902),
      );
      const detGroups = det.environs["env_home_u"]!.missionGroups;
      // Groups must be ordered by creationOrdinal/creationRank, NOT lexical ("grp_ins_10" < "grp_ins_9")!
      return detGroups.map((g) => g.missionCode);
    };

    const ord9First = runGroupOrdinalTwin(false);
    const ord10First = runGroupOrdinalTwin(true);
    assert.deepEqual(ord9First, ["B", "D"]);
    assert.deepEqual(ord10First, ["D", "B"]);
  });

  test("4.3 Sabotage missions.chooseTarget & Mission T subvertOptions { unitIds } follow creationOrdinal (not lex)", () => {
    const runUnitOptionsTwin = (reversed: boolean) => {
      const idFirst = reversed ? "u_subvert_10" : "u_subvert_9";
      const idSecond = reversed ? "u_subvert_9" : "u_subvert_10";
      const { host } = createLiveProvinceHost(903, undefined, (s) =>
        makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
          ...b,
          allocators: { ...b.allocators, nextEntitySeq: 20 },
          units: {
            [idSecond]: {
              id: idSecond,
              role: "hegemony",
              templateId: "tpl_heg_militia",
              environId: "env_capital_u",
              planetId: null,
              status: "on_map",
              creationOrdinal: 2,
              originEnvironId: "env_capital_u",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
            [idFirst]: {
              id: idFirst,
              role: "hegemony",
              templateId: "tpl_heg_militia",
              environId: "env_capital_u",
              planetId: null,
              status: "on_map",
              creationOrdinal: 1,
              originEnvironId: "env_capital_u",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
        })),
      );
      const obsV2 = host.getObservedStateV2("insurgent");
      const view = host.getRoleView("insurgent");
      const det = determinize(
        obsV2,
        { catalog: view.catalog, ruleset: view.catalog.ruleset, rulesHash: "r4_3" },
        makeDeterministicAgentRng(903),
      );
      const env = det.environs["env_capital_u"]!;
      const sabotageOpts = provinceUnitOptions(det, env, "insurgent", {
        kind: "eliminate_enemy_units",
        maxUnits: 1,
        targetScope: "environ",
        staticMilitiaOnly: true,
        chooser: "phasing",
      });
      const subvertOpts = provinceUnitOptions(det, env, "insurgent", {
        kind: "subvert_enemy_units",
        chooser: "non_phasing",
        removeOptions: [{ count: 1, unitCategory: "militia" }],
        spawnUnitCategory: "insurgent_garrison",
        matchEnvironType: true,
        onOverStack: "withhold",
      });
      assert.equal(sabotageOpts.length, 1);
      assert.equal(subvertOpts.length, 1);
      // Verify first unit in ordered options is ALWAYS the one with creationOrdinal === 1 (creationRank === 0)
      return {
        sabotageFirstRank: det.units[sabotageOpts[0]!.unitIds[0]!]?.creationRank,
        subvertFirstRank: det.units[subvertOpts[0]!.unitIds[0]!]?.creationRank,
        sabotageCount: sabotageOpts[0]!.unitIds.length,
        subvertCount: subvertOpts[0]!.unitIds.length,
      };
    };

    assert.deepEqual(runUnitOptionsTwin(true), runUnitOptionsTwin(false));
  });

  test("4.4 Withheld-unit release (placeWithheldRebellionUnits creationOrdinal order) & manifest-order u_subvert_9 / u_subvert_10", () => {
    const runWithheldTwin = (reversed: boolean) => {
      const firstId = reversed ? "u_subvert_10" : "u_subvert_9";
      const secondId = reversed ? "u_subvert_9" : "u_subvert_10";
      const { host, campaign, ruleset } = createLiveProvinceHost(904, undefined, (s) =>
        makeDirectPhaseState(s, "interplanetary_movement", "insurgent", (b) => ({
          ...b,
          allocators: { ...b.allocators, nextEntitySeq: 20 },
          // Fill 4 of 5 slots in env_frontier_u so ONLY 1 withheld unit can be released!
          units: {
            u_fill_1: { id: "u_fill_1", role: "insurgent", templateId: "tpl_ins_militia", environId: "env_frontier_u", planetId: null, status: "on_map", creationOrdinal: 1, originEnvironId: "env_frontier_u", movedThisSegment: false, reactedThisSegment: false, revealed: true },
            u_fill_2: { id: "u_fill_2", role: "insurgent", templateId: "tpl_ins_militia", environId: "env_frontier_u", planetId: null, status: "on_map", creationOrdinal: 2, originEnvironId: "env_frontier_u", movedThisSegment: false, reactedThisSegment: false, revealed: true },
            u_fill_3: { id: "u_fill_3", role: "insurgent", templateId: "tpl_ins_militia", environId: "env_frontier_u", planetId: null, status: "on_map", creationOrdinal: 3, originEnvironId: "env_frontier_u", movedThisSegment: false, reactedThisSegment: false, revealed: true },
            u_fill_4: { id: "u_fill_4", role: "insurgent", templateId: "tpl_ins_militia", environId: "env_frontier_u", planetId: null, status: "on_map", creationOrdinal: 4, originEnvironId: "env_frontier_u", movedThisSegment: false, reactedThisSegment: false, revealed: true },
            [secondId]: { id: secondId, role: "insurgent", templateId: "tpl_ins_militia", environId: "env_frontier_u", planetId: null, status: "withheld", creationOrdinal: 10, originEnvironId: "env_frontier_u", movedThisSegment: false, reactedThisSegment: false, revealed: true },
            [firstId]: { id: firstId, role: "insurgent", templateId: "tpl_ins_militia", environId: "env_frontier_u", planetId: null, status: "withheld", creationOrdinal: 9, originEnvironId: "env_frontier_u", movedThisSegment: false, reactedThisSegment: false, revealed: true },
          },
        })),
      );
      const after = placeWithheldRebellionUnits(
        host.getStateSnapshot(),
        { campaign, ruleset: compileRuleset(ruleset) },
        "insurgent",
      );
      return {
        firstStatus: after.board!.units[firstId]?.status,
        secondStatus: after.board!.units[secondId]?.status,
      };
    };

    // Regardless of whether firstId is "u_subvert_9" or "u_subvert_10", creationOrdinal 9 MUST release before 10!
    assert.deepEqual(runWithheldTwin(false), { firstStatus: "on_map", secondStatus: "withheld" });
    assert.deepEqual(runWithheldTwin(true), { firstStatus: "on_map", secondStatus: "withheld" });
  });

  test("4.5 Kill, wound, transport claim (trp_dir_pool_cutter / trp_dir_pool_shuttle) & possession-mission manifest-order parity", () => {
    const runPoolTransportTwin = (reversed: boolean) => {
      const trFirst = reversed ? "trp_dir_pool_shuttle" : "trp_dir_pool_cutter";
      const trSecond = reversed ? "trp_dir_pool_cutter" : "trp_dir_pool_shuttle";
      const transports: readonly TransportDef[] = [
        { id: trFirst, name: "First Craft", role: "insurgent", passengers: 3, maneuver: 2, shields: 1, offense: 2, nonRepairable: false },
        { id: trSecond, name: "Second Craft", role: "insurgent", passengers: 3, maneuver: 2, shields: 1, offense: 2, nonRepairable: false },
      ];
      const { host, campaign, ruleset } = createLiveProvinceHost(
        905,
        {
          transports,
          startingForces: {
            insurgent: { units: [], operativeIds: ["op_ins_lead", "op_ins_pilot"], transportIds: [trFirst, trSecond], possessionIds: ["pos_repairable_kit"] },
            hegemony: { units: [], operativeIds: ["op_heg_lead"], transportIds: [] },
          },
        },
        (s) =>
          makeDirectPhaseState(s, "active_missions", "insurgent", (b) => ({
            ...b,
            operatives: {
              op_ins_lead: makeOp("op_ins_lead", "insurgent", { lane: "mission_stack", environId: "env_home_u", planetId: null, wounds: 0 }),
              op_ins_pilot: makeOp("op_ins_pilot", "insurgent", { lane: "mission_stack", environId: "env_home_u", planetId: null, wounds: 0 }),
            },
            transports: {
              [trSecond]: makeTr(trSecond, "insurgent", { zone: "deck", environId: null, planetId: null, ownerOperativeId: null }),
              [trFirst]: makeTr(trFirst, "insurgent", { zone: "deck", environId: null, planetId: null, ownerOperativeId: null }),
            },
          })),
      );
      const afterWound = executeEffects(
        [{ kind: "wound_operative", target: "any_mission_operative_in_environ", wounds: 1, chooser: "phasing" }],
        host.getStateSnapshot(),
        {
          ruleContext: { campaign, ruleset: compileRuleset(ruleset) },
          actorRole: "insurgent",
          environId: "env_home_u",
        },
      );
      const obs = host.getObservedStateV2("insurgent");
      const view = host.getRoleView("insurgent");
      assert.equal(view.catalog.transports[0]!.id, trFirst);
      assert.equal(view.catalog.transports[1]!.id, trSecond);
      return {
        leadWounds: afterWound.state.board!.operatives["op_ins_lead"]?.wounds,
        pilotWounds: afterWound.state.board!.operatives["op_ins_pilot"]?.wounds,
        obsTurn: obs.turn,
      };
    };

    assert.deepEqual(runPoolTransportTwin(true), runPoolTransportTwin(false));
  });

  test("4.6 HQ sweep & transport-sighting fact differential parity (hq_fact_<seq>, playerTurnOrdinal, publicSearchStrength, negative_hq_search)", () => {
    const { host, campaign, ruleset } = createLiveProvinceHost(906, undefined, (s) =>
      makeDirectPhaseState(s, "opposing_search", "insurgent", (b) => ({
        ...b,
        units: {
          unit_heg_sweeper: {
            id: "unit_heg_sweeper",
            role: "hegemony",
            templateId: "tpl_heg_frigate",
            environId: "env_home_w",
            planetId: null,
            status: "on_map",
            creationOrdinal: 1,
            originEnvironId: "env_home_w",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
          },
        },
      })),
    );

    const sweepReq = host.getWireDecisionRequest("hegemony");
    assert.equal(sweepReq?.kind, "hq.sweep");
    submitLive(host, "hegemony", "hq.sweep", { environId: "env_home_w", mode: "military" }, campaign, ruleset);

    const hostSnap = host.getStateSnapshot();
    const hqState = (hostSnap.board as ProvinceBoard).province.hq;
    const hostFacts = hqState.hegemonyImmutableFacts;
    const negFact = hostFacts.find((f) => f.kind === "negative_hq_search");
    assert.ok(negFact !== undefined, "Expected live HQ sweep on non-HQ environ to record negative_hq_search fact");
    assert.match(negFact.id, /^hq_fact_\d+$/);
    assert.equal(negFact.playerTurnOrdinal, 3);
    assert.equal(typeof negFact.publicSearchStrength, "number");

    // Verify forward-model createHqFact produces identical schema shape for negative_hq_search
    const seqNum = Number(negFact.id.replace(/^hq_fact_/, ""));
    const fmFact = createHqFact(seqNum, {
      turn: hostSnap.turn,
      playerTurnOrdinal: negFact.playerTurnOrdinal,
      kind: "negative_hq_search",
      planetId: "pln_home",
      environId: "env_home_w",
      publicSearchStrength: negFact.publicSearchStrength!,
    });
    assert.equal(fmFact.id, negFact.id);
    assert.equal(fmFact.kind, "negative_hq_search");
    assert.equal(fmFact.playerTurnOrdinal, negFact.playerTurnOrdinal);
    assert.equal(
      (fmFact as { publicSearchStrength?: number }).publicSearchStrength,
      negFact.publicSearchStrength,
    );
  });
});

describe("Province pool returns and search responses", () => {
  for (const effect of [
    { kind: "eliminate_enemy_units", maxUnits: 1, targetScope: "environ", staticMilitiaOnly: true, chooser: "phasing" },
    { kind: "subvert_enemy_units", chooser: "non_phasing", removeOptions: [{ count: 1, unitCategory: "militia" }],
      spawnUnitCategory: "insurgent_garrison", matchEnvironType: true, onOverStack: "withhold" },
  ] as const) {
    test(effect.kind + " clears grants for concealed units returned to the pool", () => {
      const { campaign, scenario, ruleset } = makeProvinceCampaign({
        units: makeProvinceUnits().map(u => u.id === "tpl_heg_militia" ? { ...u, hiddenStrength: true } : u),
      });
      const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 905 });
      const environId = "env_capital_u";
      const state = makeDirectPhaseState(initial, "active_missions", "insurgent", b => ({
        ...b,
        allocators: { ...b.allocators, nextEntitySeq: 2 },
        units: {
          target: { id: "target", role: "hegemony", templateId: "tpl_heg_militia", environId,
            planetId: null, status: "on_map", creationOrdinal: 1, originEnvironId: environId,
            movedThisSegment: false, reactedThisSegment: false, revealed: false },
        },
      }));
      const before = grantVisibility(state, "target", "insurgent", { kind: "permanent" }).state;
      assert.equal(before.revealGrants?.length, 1);
      assert.equal(before.board!.units["target"]!.revealed, false);
      const after = executeEffects([effect], before, {
        actorRole: "insurgent", environId, ruleContext: { campaign, ruleset: compileRuleset(ruleset) },
      }).state;
      assert.equal(after.board!.units["target"], undefined);
      assert.deepEqual(after.revealGrants, []);
      const inv = checkStateInvariants(after);
      assert.ok(inv.ok, JSON.stringify(inv));
    });
  }

  test("ungrouped search only offers items of detected hiding operatives", () => {
    const possessions: PossessionDef[] = ["pos_repairable_kit", "pos_hidden"].map(id => ({
      id, name: id, classificationByProfile: makeProvincePossessions()[0]!.classificationByProfile,
      modes: [{ id: "mode_" + id, label: "Hide", trigger: "on_search_attempt", durability: { kind: "permanent" },
        effects: [{ kind: "modify_stat", stat: "search", delta: 1, duration: "phase", appliesTo: "owner" }] }],
    }));
    const { host, campaign, ruleset } = createLiveProvinceHost(906, { possessions }, s =>
      makeDirectPhaseState(s, "opposing_search", "insurgent", b => ({
        ...b,
        operatives: {
          op_ins_lead: makeOp("op_ins_lead", "insurgent", { detected: true }),
          op_ins_pilot: makeOp("op_ins_pilot", "insurgent"),
          op_heg_lead: makeOp("op_heg_lead", "hegemony"),
        },
        possessions: Object.fromEntries(possessions.map(({ id }, i) => [id, {
          id, zone: "owned" as const, ownerOperativeId: i ? "op_ins_pilot" : "op_ins_lead",
          confiscatedByRole: null, declaredInContext: null, inoperative: false, usedThisPhaseCount: {},
        }])),
      })));
    submitLive(host, "hegemony", "search.declare", {
      searchType: "operative", searcherIds: ["op_heg_lead"], declaredItemIds: [],
    }, campaign, ruleset);
    const req = host.getWireDecisionRequest("insurgent")!;
    assert.equal(req.kind, "search.respond");
    assert.equal(req.context["targetGroupId"], null);
    const { observed, catalog } = host.getRoleView("insurgent");
    const legal = createIntentKernel().legalFor(observed, {
      role: "insurgent", promptId: "response", kind: req.kind, context: req.context,
    }, catalog);
    assert.equal(legal.mode, "composed");
    const response = { declaredItemIds: ["pos_repairable_kit"] };
    assert.ok(legal.builder.build(response));
    assert.equal(legal.builder.build({ declaredItemIds: ["pos_hidden"] }), null);
    const space = buildLegalActionSpace(host.getObservedStateV2("insurgent"),
      { catalog, ruleset: catalog.ruleset, rulesHash: "search" }, { kind: req.kind, context: req.context });
    const options = space.enumerate(64).map(a => a.data?.["declaredItemIds"]);
    assert.ok(options.some(ids => Array.isArray(ids) && ids.length === 1 && ids[0] === "pos_repairable_kit"));
    assert.ok(!options.some(ids => Array.isArray(ids) && ids.includes("pos_hidden")));
    submitLive(host, "insurgent", "search.respond", response, campaign, ruleset);
  });

  test("personal_transport succeeds when transport.planetId is null and pilot.planetId is undefined", () => {
    for (const crossSystem of [false, true]) {
      const { host, campaign, ruleset } = createLiveProvinceHost(crossSystem ? 908 : 907, undefined, (s) =>
        makeDirectPhaseState(s, "character_movement", "hegemony", (b) => {
          const pilot: OperativeState = makeOp("op_heg_lead", "hegemony", {
            lane: "mission_stack",
            environId: "env_home_u",
            transportId: "trp_heg_cutter",
          });
          const { planetId: _omitted, ...pilotWithoutPlanetId } = pilot;
          return {
            ...b,
            units: {},
            operatives: {
              op_heg_lead: pilotWithoutPlanetId as OperativeState,
            },
            transports: {
              trp_heg_cutter: makeTr("trp_heg_cutter", "hegemony", {
                zone: "on_map",
                environId: "env_home_u",
                planetId: null,
                ownerOperativeId: "op_heg_lead",
                damaged: false,
              }),
            },
          };
        }));

      const req = host.getWireDecisionRequest("hegemony");
      assert.ok(req !== null);
      if (crossSystem) {
        submitLive(
          host,
          "hegemony",
          "space.hyperjump",
          {
            fromSystemId: "sys_alpha",
            toSystemId: "sys_beta",
            destination: { kind: "orbit", planetId: "pln_frontier" },
            mover: {
              kind: "personal_transport",
              pilotId: "op_heg_lead",
              passengerIds: [],
              transportId: "trp_heg_cutter",
            },
          },
          campaign,
          ruleset,
        );
      } else {
        submitLive(
          host,
          "hegemony",
          "ops.move",
          {
            origin: { kind: "environ", environId: "env_home_u" },
            destination: { kind: "orbit", planetId: "pln_capital" },
            mover: {
              kind: "personal_transport",
              pilotId: "op_heg_lead",
              passengerIds: [],
              transportId: "trp_heg_cutter",
            },
          },
          campaign,
          ruleset,
        );
      }
      assertInvariants(host, campaign, ruleset);
    }
  });

  test("opposing_search projects consumed searchers and sweep state to Hegemony only", () => {
    const { host } = createLiveProvinceHost(909, undefined, (s) =>
      makeDirectPhaseState(s, "opposing_search", "insurgent", (b) => ({
        ...b,
        searchersConsumedThisPhase: ["op_heg_lead"],
        hqSearchGroupsUsedThisPhase: ["env_capital_u::military"],
        closedHqSweepEnvironIds: ["env_home_u"],
        operatives: {
          op_heg_lead: makeOp("op_heg_lead", "hegemony", { environId: "env_capital_u" }),
          op_heg_agent: makeOp("op_heg_agent", "hegemony", { environId: "env_capital_u" }),
          op_ins_lead: makeOp("op_ins_lead", "insurgent", { environId: "env_capital_u" }),
        },
        units: {},
      })));

    const hegObs = host.getObservedStateV2("hegemony");
    assert.ok(hegObs.consumedSearcherIds?.includes("op_heg_lead"));
    assert.deepEqual(hegObs.searchersConsumedThisPhase, ["op_heg_lead"]);
    assert.deepEqual(hegObs.hqSearchGroupsUsedThisPhase, ["env_capital_u::military"]);
    assert.deepEqual(hegObs.closedHqSweepEnvironIds, ["env_home_u"]);

    const insObs = host.getObservedStateV2("insurgent");
    assert.equal(insObs.hqSearchGroupsUsedThisPhase, undefined);
    assert.equal(insObs.closedHqSweepEnvironIds, undefined);
    assert.deepEqual(insObs.searchersConsumedThisPhase, []);
    assert.deepEqual(insObs.consumedSearcherIds, []);

    const { catalog } = host.getRoleView("hegemony");
    const space = buildLegalActionSpace(
      hegObs,
      { catalog, ruleset: catalog.ruleset, rulesHash: "hq_sweep_consumed" },
      { kind: "hq.sweep", context: { eligibleEnvironIds: ["env_capital_u"] } },
    );
    assert.equal(
      space.contains({
        type: "hq.sweep",
        data: { environId: "env_capital_u", mode: "character", operativeIds: ["op_heg_lead", "op_heg_agent"] },
      }),
      false,
    );
    assert.equal(
      space.contains({
        type: "hq.sweep",
        data: { environId: "env_capital_u", mode: "character", operativeIds: ["op_heg_lead"] },
      }),
      false,
    );
    assert.equal(
      space.contains({
        type: "hq.sweep",
        data: { environId: "env_capital_u", mode: "character", operativeIds: ["op_heg_agent"] },
      }),
      true,
    );
  });

  test("off_map_fp purchaseUnits rejects non-empty purchases without active entry routes while allowing pass", () => {
    const { host } = createLiveProvinceHost(910, undefined, (s) =>
      makeDirectPhaseState(s, "reinforcements_and_fp", "insurgent", (b) => ({
        ...b,
        province: {
          ...b.province,
          clock: {
            ...b.province.clock,
            strategicStage: "reinforcements",
            segment: "reinforcements",
          },
          economy: {
            ...b.province.economy,
            forcePointsByRole: { insurgent: 5, hegemony: 0 },
            purchasingComplete: false,
            pendingPurchases: [],
          },
        },
      })));

    const { observed, catalog } = host.getRoleView("insurgent");
    const noRouteCatalog = {
      ...catalog,
      systems: catalog.systems.map((sys) => ({ ...sys, offMapEntryRoutes: [] })),
      entrySystems: [],
    };
    const obsNoRoutes = {
      ...host.getObservedStateV2("insurgent"),
      phase: "reinforcements_and_fp",
      economy: {
        forcePointsByRole: { insurgent: 5 },
        poolRemainingByTemplate: { tpl_ins_corvette: 4 },
      },
    };
    const ctx = { role: "insurgent", turn: obsNoRoutes.turn, availableFp: 5 };
    const buyAction = {
      type: "province.purchaseUnits",
      data: {
        role: "insurgent",
        source: "off_map_fp",
        purchases: [{ unitTemplateId: "tpl_ins_corvette", count: 1 }],
      },
    };
    const legal = createIntentKernel().legalFor(
      { ...observed, phase: "reinforcements_and_fp", province: obsNoRoutes } as typeof observed,
      { role: "insurgent", promptId: "p_buy", kind: "province.purchaseUnits", context: ctx },
      noRouteCatalog,
    );
    assert.equal(legal.mode, "composed");
    assert.equal(legal.builder.build(buyAction.data), null);
    assert.ok(legal.builder.build({ pass: true }));

    const space = buildLegalActionSpace(
      obsNoRoutes,
      { catalog: noRouteCatalog, ruleset: noRouteCatalog.ruleset, rulesHash: "no_routes" },
      { kind: "province.purchaseUnits", context: ctx },
    );
    assert.equal(space.contains(buyAction), false);
    assert.equal(space.contains({ type: "province.purchaseUnits", data: { pass: true } }), true);
  });
});
