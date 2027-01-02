import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import {
  ProvinceHeuristicAgentV2,
  resolveProvinceAiProfileConfig,
  createCandidateLegalActionSpace,
  createDecisionContext,
  createWorkerAiRuntime,
  handleAiWorkerMessage,
} from "../../../engine/ai/index.js";
import { type GameAction } from "../../../engine/core/actions.js";
import {
  type CampaignPack,
  type ScenarioDef,
  type UnitTemplateDef,
  type InstantVictoryPredicate,
  type VictoryConditionAstDef,
  type CreatureDef,
  type Effect,
} from "../../../engine/core/campaign.js";
import { type PublicCatalog } from "../../../engine/core/catalog.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../../engine/core/config.js";
import { type DecisionWindow } from "../../../engine/core/decisions.js";
import {
  EphemeralHandleTable,
  formatStationaryInterceptScopeRawId,
  resolveAliasedActionFields,
} from "../../../engine/core/ephemeral-handles.js";
import { type DomainEvent, type RevealGrant } from "../../../engine/core/events.js";
import { type OperativeCombatFrame, type ResolutionFrame, type SearchFrame } from "../../../engine/core/frames.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { type Role } from "../../../engine/core/ids.js";
import { checkStateInvariants } from "../../../engine/core/invariants.js";
import {
  foldObservations,
  createObservationDeltaEvent,
  MAX_DISCLOSED_POSSESSIONS_PER_ROLE,
  reduceDisclosedPossessionsFromEvents,
  type ObservedStateV2,
  type ObservedHqTransitViewV2,
} from "../../../engine/core/observation.js";
import { evaluateObservedCondition } from "../../../engine/core/observed-conditions.js";
import { projectPrompts } from "../../../engine/core/projection/prompts.js";
import { projectProvinceSlice } from "../../../engine/core/projection/province.js";
import { decodeScv3SaveEnvelope } from "../../../engine/core/replay.js";
import { createRngForTier, rollDieRouted } from "../../../engine/core/rng-adapter.js";
import { createRngV2, type SeededRngV2State } from "../../../engine/core/rng-v2.js";
import { type GameState, type StarSystemBoardState, type UnitState } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { type HandlerServices } from "../../../engine/rules/contracts.js";
import { allocatePrivateEntityId, allocatePrivateFrameId } from "../../../engine/rules/effects/helpers.js";
import { executeEffects } from "../../../engine/rules/effects/interpreter.js";
import { EnumeratingChanceSource } from "../../../engine/rules/forward-model/chance.js";
import { determinize, projectSimStateForSide } from "../../../engine/rules/forward-model/determinize.js";
import { buildLegalActionSpace } from "../../../engine/rules/forward-model/legal-space.js";
import { applyMissionEffects } from "../../../engine/rules/forward-model/mission-event.js";
import { stepOperativeCombat } from "../../../engine/rules/forward-model/operative-combat.js";
import {
  evaluateForwardModelInstantVictory,
  evaluateForwardModelVictory,
  step,
} from "../../../engine/rules/forward-model/step.js";
import {
  type AgentRng,
  type BeliefParticle,
  type PublicRules,
  type ChanceSource,
  type RulesState,
  type RulesUnitState,
  type RulesEnvironState,
  type RulesProvinceState,
} from "../../../engine/rules/forward-model/types.js";
import {
  handleProvinceHqTransitFrame as run,
  sampleRoutedHqExclusions,
  createInitialHqState,
} from "../../../engine/rules/hq/index.js";
import { handleOperativeCombatFrame } from "../../../engine/rules/operatives/combat.js";
import { appendDomainEvent, expireRevealGrants } from "../../../engine/rules/politics/state-helpers.js";
import { createInitialProvinceClock } from "../../../engine/rules/province/fsm.js";
import { handleProvinceInterplanetaryMoveFrame as move } from "../../../engine/rules/province/hyperjump.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { classifyOrbitalLanding, resolveOrbitalLandingBlockade } from "../../../engine/rules/province/landings.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { handleProvinceOrbitalInterceptFrame } from "../../../engine/rules/province/space-combat.js";
import { type ProvinceBoard } from "../../../engine/rules/province/types.js";
import { createHqFact } from "../../../engine/rules/queries/hq-facts.js";
import {
  previewMissionSummary,
  previewSearchOdds,
  previewOperativeCombatRound,
} from "../../../engine/rules/queries/index.js";
import { previewHyperjump, resolveCreatureMaxGroupStat } from "../../../engine/rules/queries/province-queries.js";
import { DETECTION_COLUMNS } from "../../../engine/rules/queries/tables/detection.js";
import { HIDING_ROWS, SEARCH_COLUMNS } from "../../../engine/rules/queries/tables/search.js";
import { lookupOperativeCrtCell } from "../../../engine/rules/tables/operative-crt.js";
import { createMockIntentKernel, createMockRuleContext } from "../../fixtures/mock-kernels/index.js";
import { createWs3aTestHarness } from "../../rules/politics/test-fixture.js";
import { createOracleEvidenceCollector, REPO_ROOT } from "./oracle-evidence-recorder.js";

const collector = createOracleEvidenceCollector("province-live-noninterference.test.ts");
after(() => {
  collector.flush();
});
const manifest = JSON.parse(readFileSync(REPO_ROOT + "/tests/compliance/oracles/oracle-manifest.json", "utf8")) as {
  cases: { caseId: string; expectedAssertion: string; suiteId: string }[];
};
function oracle(number: number, run: () => void | Promise<void>) {
  const id = "T2-ORC-NI-" + String(number).padStart(3, "0");
  const entry = manifest.cases.find((c) => c.caseId === id && c.suiteId === collector.suiteId);
  assert.ok(entry);
  test(id + " " + entry.expectedAssertion, async () => {
    try {
      await run();
      collector.recordPass(id);
    } catch (error) {
      collector.recordFail(id, String(error));
      throw error;
    }
  });
}

const roles = ["insurgent", "hegemony"] as const;
const header = { slotId: "slot", publicationId: "province_test_01", generation: 1 };
const rng: AgentRng = { nextInt: () => 0, nextU32: () => 0, nextFloat: () => 0, fork: () => rng };
function publicRules(host: LocalGameHost, role: Role): PublicRules {
  const catalog = host.getRoleView(role).catalog;
  return { catalog, ruleset: catalog.ruleset, rulesHash: "province" };
}
function observe(host: LocalGameHost, role: Role) {
  return [host.getRoleView(role).observed, host.getObservedStateV2(role), host.getObservationBatch(role, 0)];
}
function submit(host: LocalGameHost, payload: Record<string, unknown> = {}, role: Role = "insurgent") {
  const prompt = host.getWireDecisionRequest(role)!;
  const result = host.submitSessionDecision(role, {
    decisionToken: prompt.decisionToken,
    action: { kind: prompt.kind, payload },
  });
  assert.ok(result.ok, prompt.kind + " " + JSON.stringify(result));
}
async function verifyFold(host: LocalGameHost, role: Role) {
  const window = await host.createSeatClient(role).getRetainedPlaybackWindow!();
  assert.equal(window.baseObservation.obsSeq, window.replayFloorObsSeq);
  assert.deepEqual(foldObservations(window.baseObservation, window.v2Deltas), host.getObservedStateV2(role));
  return window;
}
const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const base = loaded.value;
const system = base.galaxy.systems[0]!;
const planet = system.planets[0]!;
const planets = ["home", "capital", "frontier"].map((id) => ({
  ...planet,
  id,
  forcePointValue: 2,
  isProvincialCapital: id === "capital",
  environs: [
    { ...planet.environs[0]!, id: id + "_e", isHqEligible: true },
    { ...planet.environs[0]!, id: id + "_b", isHqEligible: true },
  ],
}));

function fixture() {
  const source = base.scenarios[0]!;
  const scenario: ScenarioDef = {
    ...source,
    id: "province_test",
    activeSystemIds: [system.id],
    ruleset: {
      ...source.ruleset,
      tier: "province",
      hqMode: "relocatable_extension",
      allowStationaryOrbitalInterception: true,
      variantFlags: { ...source.ruleset.variantFlags, alternateControlConversion: false },
    },
    startingForcePoints: { insurgent: 7, hegemony: 9 },
    provinceSetup: {
      recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
      insurgentZeroControlledStartPolicy: "reject",
    },
    planetOverrides: {
      home: { controlState: "insurgent_controlled" },
      frontier: { controlState: "rebellion", pdbStatus: "up" },
      capital: { controlState: "hegemony_controlled" },
    },
    startingForces: {
      insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] },
      hegemony: { units: [], operativeIds: [], transportIds: [] },
    },
    reinforcements: [],
    turnLimit: 10,
    victoryConditionAst: {
      terminalPrecedence: ["deadline"],
      instantPredicates: [],
      endOfGameScoring: {
        id: "deadline",
        evaluationWindow: "end_of_game_turn",
        turnDeadline: 10,
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            weight: 1,
            controlStates: ["insurgent_controlled"],
            subject: { kind: "all_planets" },
          },
        ],
      },
    },
  };
  const campaign: CampaignPack = {
    ...base,
    scenarios: [scenario],
    units: [],
    characters: [],
    missions: base.missions.map((m) => ({ ...m, availableTiers: ["province"] })),
    galaxy: { ...base.galaxy, populationHomeworlds: {}, systems: [{ ...system, planets }] },
  };
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 27 });
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  return { initial, kernel, campaign };
}

function privateCounters() {
  const { nextPrivateFrameSeqByRole, nextPrivateEntitySeqByRole } = fixture().initial.board.allocators;
  assert.ok(nextPrivateFrameSeqByRole && nextPrivateEntitySeqByRole);
  return { nextPrivateFrameSeqByRole, nextPrivateEntitySeqByRole };
}
function live() {
  const { initial, kernel } = fixture();
  const host = new LocalGameHost(initial, { kernel });
  assert.deepEqual(host.bootstrap(), { ok: true });
  return host;
}
function twins() {
  return ["home_e", "home_b"].map((environId) => {
    const host = live();
    assert.equal(host.getWireDecisionRequest("insurgent")?.kind, "hq.setupSelect");
    assert.equal(host.getWireDecisionRequest("hegemony"), null);
    submit(host, { planetId: "home", environId });
    return host;
  }) as [LocalGameHost, LocalGameHost];
}
function advance(host: LocalGameHost) {
  const role = roles.find((r) => host.getWireDecisionRequest(r));
  assert.ok(role, host.getStateSnapshot().phase);
  submit(host, { pass: true }, role);
}
oracle(1, () => {
  const [a, b] = twins();
  assert.notDeepEqual(a.getObservedStateV2("insurgent").hq, b.getObservedStateV2("insurgent").hq);
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(observe(a, "hegemony"), observe(b, "hegemony"));
    if (a.getWireDecisionRequest("hegemony")) return;
    advance(a);
    advance(b);
  }
  assert.fail("No opposing turn");
});
oracle(76, async () => {
  const [a, b] = twins();
  const turns = new Set<number>();
  for (let i = 0; i < 500; i++) {
    for (const host of [a, b]) {
      const state = host.getStateSnapshot();
      const check = checkStateInvariants(state);
      assert.ok(check.ok, JSON.stringify(check));
      turns.add(state.turn);
    }
    assert.deepEqual(observe(a, "hegemony"), observe(b, "hegemony"));
    if (a.getStateSnapshot().board!.outcome) break;
    advance(a);
    advance(b);
  }
  assert.equal(turns.size, 10);
  for (const host of [a, b]) {
    assert.equal(host.getStateSnapshot().board!.outcome?.winningPredicateId, "deadline");
    for (const role of roles) await verifyFold(host, role);
  }
});
function checkAllocation(role: Role) {
  const { initial, kernel } = fixture();
  const other = role === "insurgent" ? "hegemony" : "insurgent";
  let changed = allocatePrivateFrameId(initial, role).state;
  for (const kind of (role === "insurgent" ? ["hq"] : ["mod", "reveal", "reinf"]) as ("hq" | "mod" | "reveal" | "reinf")[])
    changed = allocatePrivateEntityId(changed, role, kind).state;
  assert.notDeepEqual(initial.board.allocators, changed.board!.allocators);
  assert.equal(allocatePrivateFrameId(changed, other).id, allocatePrivateFrameId(initial, other).id);
  assert.equal(allocatePrivateEntityId(changed, other, "mod").id, allocatePrivateEntityId(initial, other, "mod").id);
  assert.deepEqual(
    observe(new LocalGameHost(changed, { kernel }), other),
    observe(new LocalGameHost(initial, { kernel }), other),
  );
}
oracle(25, () => checkAllocation("hegemony"));
oracle(69, () => {
  const [host] = twins();
  for (const role of roles) assert.equal(host.getPostMatchDisclosure(role), null);
  assert.ok(host.concede("hegemony").ok);
  for (const role of roles) {
    const disclosure = host.getPostMatchDisclosure(role);
    assert.equal(disclosure?.authorized, true);
    assert.equal(disclosure.secretBaseLocationId, "home_e");
    assert.equal(disclosure.outcome.winner, "insurgent");
  }
});
oracle(70, () => {
  const [a, b] = twins();
  for (const host of [a, b]) {
    assert.equal(host.getPostMatchDisclosure("hegemony"), null);
    assert.ok(host.concede("insurgent").ok);
    assert.equal(host.getPostMatchDisclosure("hegemony")?.outcome.winner, "hegemony");
  }
  assert.deepEqual(observe(a, "hegemony"), observe(b, "hegemony"));
});

// Forward model visibility and reconstruction.
{
  const ruleset = { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "province", hqMode: "relocatable_extension" } as const;
  const ship = {
    id: "ship",
    role: "hegemony",
    mobile: true,
    spaceCombat: 2,
    environCombat: 1,
    forcePointCost: 1,
    hiddenStrength: true,
    availableTiers: ["province"],
  };
  const rules = {
    ruleset,
    rulesHash: "rules",
    catalog: {
      ruleset,
      units: [
        ship,
        { ...ship, id: "open", provinceOverrides: { hiddenStrength: false } },
        { ...ship, id: "empty" },
        { ...ship, id: "other", availableTiers: ["galactic"] },
        { ...ship, id: "cargo", mobile: false, spaceCombat: 0, hiddenStrength: false },
      ],
      factions: [
        { role: "hegemony", unitPoolLimits: { ship: 6, open: 3, empty: 1, cargo: 2 }, provinceUnitPoolLimits: { empty: 0 } },
        { role: "insurgent", resourceCap: 4, unitPoolLimits: {} },
      ],
      provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" } },
      systems: [
        {
          id: "system",
          planets: ["a", "b", "c"].map((id) => ({
            id,
            forcePointValue: 8,
            environs: [{ id: "e" + id, size: 8, environType: "urban" }],
          })),
        },
      ],
      characters: [],
      substituteTemplates: [
        { id: "substitute", role: "insurgent", intelligence: 3, navigation: 5, combat: 2, endurance: 4, diplomacy: 1 },
      ],
      transports: [],
      possessions: [{ id: "item" }],
    },
  } as unknown as PublicRules;

  const owner = {
    role: "insurgent",
    mode: "relocatable_extension",
    destroyed: false,
    locationPlanetId: "a",
    locationEnvironId: "ea",
    hqRevealed: false,
    inTransitDestinationPlanetId: null,
    inTransitDetail: null,
    cooldownRemainingPlayerTurns: 0,
    privateBalance: 3,
    immutableFacts: [],
    excludedPlanetIds: [],
    nextFactSeq: 9,
  } as const;
  const base: ObservedStateV2 = {
    viewerRole: "insurgent",
    activeTurnRole: "insurgent",
    turn: 3,
    turnSlot: 1,
    playerTurnOrdinal: 5,
    phase: "active_missions",
    turnLimit: 8,
    tier: "province",
    campaignId: "campaign",
    scenarioId: "scenario",
    obsSeq: 23,
    intelObjective: { insurgent: false, hegemony: false },
    hq: owner,
    hasActiveDecision: false,
    waitingOn: [],
    terminalOutcome: null,
    deckSummary: null,
    orbits: {},
    driftStacks: [],
    sovereigns: [],
    economy: {
      forcePointsByRole: { insurgent: 3, hegemony: 1 },
      poolRemainingByTemplate: { open: 3 },
      purchasedCaps: { insurgent: { elite: 1 } },
    },
    planets: ["a", "b", "c"].map((id) => ({
      id,
      actualController: "insurgent",
      controlState: "insurgent_controlled",
      loyalty: 1,
      coupMarker: false,
      pdbLevel: 1,
      pdbStatus: "up",
      popularSurgeEnvironId: null,
      environs: [
        {
          id: "e" + id,
          planetId: id,
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "available",
        },
      ],
    })),
    retiredSubstituteCountByRole: { insurgent: 1, hegemony: 0 },
    eliminatedOperativesByRole: { insurgent: 1, hegemony: 0 },
    withheldUnits: [],
    searchContinuation: null,
    operativeCombatContinuation: null,
    missionSelectionContinuation: { stage: "resolving", selectedEnvironId: "ea" },
    itemRespondOptOutsByRole: { insurgent: ["item"] },
    inoperativePossessionIds: [],
    disclosedPossessionsByRole: { insurgent: [], hegemony: [] },
    pendingOffMapRoster: { insurgent: { operativeIds: ["reserve"], transportIds: [] } },
    pendingOffMapEntryByRole: { insurgent: { operativeIds: [], transportIds: ["transport"] } },
    publicEliminatedUnitCountsByTemplate: { insurgent: {}, hegemony: {} },
    publicScheduledReinforcementsDeliveredByTemplate: { insurgent: {}, hegemony: {} },
  };
  function roundTrip(obs: ObservedStateV2, particle: BeliefParticle = {}) {
    const sim = determinize(obs, rules, particle, rng);
    assert.deepEqual(projectSimStateForSide(sim, obs.viewerRole, rules), obs);
    return sim;
  }
  const fact = createHqFact(2, {
    kind: "negative_hq_search",
    planetId: "a",
    environId: "ea",
    turn: 3,
    playerTurnOrdinal: 5,
    publicSearchStrength: 2,
  });
  const publicHq = {
    role: "hegemony",
    mode: "relocatable_extension",
    destroyed: false,
    hqExists: true,
    excludedPlanetIds: ["b"],
    immutableFacts: [fact, createHqFact(5, { kind: "planet_excluded", turn: 3, playerTurnOrdinal: 5, planetId: "a" })],
    nextFactSeq: 19,
  } as const;
  const opposing: ObservedStateV2 = {
    ...base,
    viewerRole: "hegemony",
    hq: publicHq,
    economy: { forcePointsByRole: { hegemony: 3 }, poolRemainingByTemplate: {} },
    itemRespondOptOutsByRole: { hegemony: [] },
  };
  for (const key of ["pendingOffMapRoster", "pendingOffMapEntryByRole", "missionSelectionContinuation"])
    Reflect.deleteProperty(opposing, key);

  oracle(51, () => {
    const sim = roundTrip(base, { hqLocationPlanetId: "b", hqRevealed: true });
    assert.equal(sim.hq.locationPlanetId, "a");
    assert.equal(sim.province?.nextFactSeq, 9);
    assert.equal(sim.province?.clock.playerTurnOrdinal, 5);
    const enemy = projectSimStateForSide(sim, "hegemony", rules);
    assert.equal(enemy.economy?.forcePointsByRole.insurgent, undefined);
    assert.equal(enemy.pendingOffMapRoster, undefined);
    assert.equal(enemy.missionSelectionContinuation, undefined);
    assert.ok(!("hqRevealed" in enemy.hq));
  });
  oracle(52, () => {
    const detail: ObservedHqTransitViewV2 = {
      originPlanetId: "a",
      originEnvironId: "ea",
      destinationPlanetId: "b",
      destinationEnvironId: "eb",
      pilotId: "pilot",
      transportId: "courier",
      initiationPlayerTurnOrdinal: 5,
      attemptBreakOffOnArrival: true,
      departureDetected: true,
      courierAlreadyDetected: true,
      courierNav: 2,
      courierEvasion: 3,
      courierDamagedOnDeparture: true,
      interruptedPendingCheckpoint: true,
      previouslyRevealed: false,
    };
    const sim = roundTrip({ ...base, hq: { ...owner, inTransitDetail: detail, inTransitDestinationPlanetId: "b" } });
    assert.equal(sim.hq.inTransitCourierPilotId, "pilot");
    assert.equal(sim.hq.inTransitCourierTransportId, "courier");
    assert.equal(sim.hq.inTransitDestinationEnvironId, "eb");
    assert.equal(sim.hq.interruptedPendingCheckpoint, true);
    assert.ok(!JSON.stringify(projectSimStateForSide(sim, "hegemony", rules)).includes("courier"));
  });
  oracle(53, () => {
    const sim = roundTrip({ ...base, hq: { ...owner, hqRevealed: true, immutableFacts: [fact] } });
    assert.equal(sim.hq.hqRevealed, true);
    assert.deepEqual(projectSimStateForSide(sim, "hegemony", rules).hq, {
      ...publicHq,
      immutableFacts: [fact],
      excludedPlanetIds: [],
      nextFactSeq: 9,
    });
  });
  oracle(54, () => {
    const sim = roundTrip(opposing, { hqLocationEnvironId: "ea", hqLocationPlanetId: "a" });
    assert.equal(sim.hq.locationEnvironId, "ec");
    assert.equal(sim.hq.nextFactSeq, 19);
    const flight = roundTrip(
      { ...opposing, hq: { ...publicHq, excludedPlanetIds: [] } },
      {
        hqLocationEnvironId: "ec",
        hqInTransitDestinationEnvironId: "eb",
        hqInTransitCourierPilotId: "pilot",
        hqInTransitCourierTransportId: "courier",
        hqDepartureDetected: true,
        hqAttemptBreakOffOnArrival: true,
      },
    );
    assert.equal(flight.hq.inTransitCourierTransportId, "courier");
    assert.equal(flight.hq.inTransitDestinationPlanetId, "b");
    assert.equal(flight.hq.departureDetected, true);
  });
  const env = base.planets[0]!.environs[0]!;
  const op = {
    id: "vh_sub_substitute_2",
    characterDefId: "substitute",
    isSubstitute: true,
    role: "insurgent",
    lane: "mission_stack",
    environId: "ea",
    wounds: 0,
    actedThisTurn: false,
    detected: true,
    disabledThisPhase: false,
    guardedById: null,
    transportId: null,
    ownedPossessionIds: ["item"],
    possessionCount: 1,
    possessionModeUsesThisPhase: { item: { mode: 1 } },
    statModifiers: [],
  } as const;
  const group = {
    id: "g",
    role: "insurgent",
    missionCode: "P",
    memberIds: [op.id],
    isCamp: false,
    targetOperativeId: "target",
    declaredPossessionIds: ["item"],
    aborted: false,
    accumulatedLetters: 0,
    creationRank: 0,
    environId: "ea",
  } as const;
  const hidden = {
    kind: "concealed_stack",
    handle: "stack",
    firstObservedSeq: 3,
    count: 1,
    role: "hegemony",
    environId: "ea",
    hasAttachedMilitaryUnits: true,
  } as const;
  const unit = {
    kind: "revealed_unit",
    role: "hegemony",
    unitId: "u",
    templateId: "ship",
    creationRank: 0,
    environCombat: 1,
    mobile: true,
    spaceCombat: 2,
    status: "on_map",
    revealedThroughCombatScopeId: "combat",
    revealedThroughSearchScopeId: "search",
    revealedThroughHyperjumpTransitId: "jump",
  } as const;
  const box = { planetId: "a", military: [], transports: [], operatives: [], missionGroups: [] };
  function surface(patch: Partial<typeof env>) {
    return [{ ...base.planets[0]!, environs: [{ ...env, ...patch }] }, ...base.planets.slice(1)];
  }

  oracle(3, () => {
    const cargo = {
      kind: "revealed_unit",
      unitId: "load",
      templateId: "cargo",
      role: "hegemony",
      mobile: false,
      environCombat: 1,
      status: "loaded_cargo",
      creationRank: 0,
    } as const;
    const view: ObservedStateV2 = {
      ...base,
      planets: surface({ military: [unit, hidden] }),
      orbits: {
        a: {
          ...box,
          military: [
            cargo,
            {
              ...hidden,
              handle: "orbit",
              environId: "a",
              cargoGroups: [{ carrierHandle: "carrier", cargoUnitIds: ["load"] }],
            },
          ],
        },
      },
      driftStacks: [
        {
          id: "d",
          systemId: "system",
          role: "hegemony",
          driftState: "minor_drift",
          military: [{ ...hidden, handle: "drift" }],
          operatives: [],
        },
      ],
      withheldUnits: [{ unitId: "w", role: "hegemony", templateId: "ship", originEnvironId: null, creationRank: 0 }],
    };
    const sim = roundTrip(view, { concealedUnits: { "ea::hegemony": ["open"], orbit: ["empty"], drift: ["other"] } });
    assert.equal(sim.province?.unitPoolRemaining?.["ship"], 1);
    assert.equal(sim.withheldRebels?.[0]?.creationOrdinal, 0);
    assert.equal(sim.units["u"]?.revealed, false);
    assert.equal(sim.units[sim.units["load"]!.carrierUnitId!]!.templateId, "ship");
    assert.throws(
      () => determinize({ ...view, planets: surface({ military: [{ ...hidden, count: 7 }] }) }, rules, {}, rng),
      /INFEASIBLE_OBSERVATION/,
    );
    verifyCargo(false);
  });
  oracle(34, () => {
    const sim = roundTrip({
      ...base,
      planets: surface({ operatives: [op], missionGroups: [group] }),
      orbits: { a: { ...box, operatives: [op], missionGroups: [group] } },
      driftStacks: [
        { id: "d", systemId: "system", driftState: "minor_drift", role: "insurgent", military: [], operatives: [op] },
      ],
      hasActiveDecision: true,
      activeDecisionKind: "missions.chooseTarget",
      activeDecisionOrdinal: 3,
      transit: {
        planetId: "a",
        destinationEnvironId: "ea",
        cohortCount: 0,
        moverRole: "insurgent",
        detection: { leg: "arrival", pilotId: op.id, transportId: "t", damaged: false },
        units: [],
        passengers: [op],
      },
    });
    assert.equal(sim.pilotNavigationById[op.id], 5);
    assert.equal(sim.operativeStatsById?.[op.id]?.combat, 2);
    for (const holder of [sim.environs["ea"]!, sim.province!.orbits["a"]!, sim.province!.driftStacks[0]!]) {
      Object.assign(holder.operatives[0]!, { creationOrdinal: 51, inoperativePossessionIds: ["item"], secret: true });
    }
    Object.assign(sim.transit!.passengers[0]!, { creationOrdinal: 51, secret: true });
    const own = projectSimStateForSide(sim, "insurgent", rules);
    assert.doesNotMatch(JSON.stringify(own), /creationOrdinal|secret/);
    const enemy = projectSimStateForSide({ ...sim, activeDecisionOwnerRole: "hegemony" }, "hegemony", rules);
    assert.doesNotMatch(
      JSON.stringify(enemy),
      /creationOrdinal|secret|possessionModeUsesThisPhase|statModifiers|targetOperativeId|declaredPossessionIds/,
    );
    for (const projected of [
      enemy.planets[0]!.environs[0]!.operatives[0],
      enemy.orbits!["a"]!.operatives[0],
      enemy.driftStacks![0]!.operatives[0],
      enemy.transit!.passengers![0],
    ]) {
      assert.equal(projected!.ownedPossessionIds, null);
      assert.equal(projected!.possessionCount, null);
      assert.ok(!("inoperativePossessionIds" in projected!));
      assert.ok(!("creationRank" in projected!));
    }
  });
  oracle(32, () => {
    const state = missions().host.getStateSnapshot();
    for (const kind of ["missions.chooseTarget", "event.chooseOption"] as const)
      for (const continuationStage of ["event", "ordinary_outcome", "bank_outcome", "bonus_outcome", "cleanup_outcome"]) {
        const project = (groupId: string) =>
          projectPrompts(
            {
              ...state,
              activeDecisionWindow: {
                mode: "single",
                prompt: {
                  role: "hegemony",
                  kind,
                  promptId: "prm_1",
                  context: {
                    groupId,
                    missionCode: "P",
                    memberIds: ["strong"],
                    isCamp: false,
                    accumulatedLetters: 1,
                    remainingGroupIds: [groupId],
                    eventId: groupId,
                    cardId: groupId,
                    continuationStage,
                    environId: "home_e",
                    targetKind: "unit",
                    eligibleTargetIds: ["unit_1"],
                    options: [],
                  },
                },
              },
            },
            "hegemony",
          ).visiblePrompts[0]!.context;
        const context = project("grp_1");
        assert.equal(context["environId"], "home_e");
        assert.deepEqual(context, project("grp_2"));
        for (const key of [
          "groupId",
          "missionCode",
          "memberIds",
          "isCamp",
          "accumulatedLetters",
          "remainingGroupIds",
          "eventId",
          "cardId",
        ])
          assert.ok(!(key in context), kind + " " + continuationStage + " " + key);
      }
    for (const continuationStage of [
      "event",
      "ordinary_outcome",
      "bank_outcome",
      "bonus_outcome",
      "cleanup_outcome",
      "failure",
      "abort",
      "mission_card",
      "mission_group_resolution",
      "bonus_draw_batch",
      "mission_cleanup",
    ]) {
      const optionContext = { continuationStage, targetKind: "unit", eligibleTargetIds: ["unit"] };
      const sim = roundTrip({
        ...opposing,
        activeDecisionKind: "missions.chooseTarget",
        activeDecisionOrdinal: 2,
        hasActiveDecision: true,
        optionContext,
      });
      const projected = projectSimStateForSide(
        { ...sim, optionContext: { ...optionContext, groupId: "private", missionCode: "P", eventId: "private", family: 2 } },
        "hegemony",
        rules,
      );
      assert.deepEqual(projected.optionContext, optionContext);
    }
  });
  oracle(66, () => {
    const characters = [{ id: "ordinary", role: "insurgent", navigation: 1 }];
    const catalog = { ...rules.catalog, characters } as unknown as PublicRules["catalog"];
    const sim = determinize(
      {
        ...base,
        planets: surface({ missionGroups: [group], military: [unit] }),
        withheldUnits: [{ unitId: "w", templateId: "ship", role: "hegemony", creationRank: 0, originEnvironId: "ea" }],
      },
      { ...rules, catalog },
      rng,
    );
    assert.equal(sim.reserveOperatives?.[0]?.id, "ordinary");
    Object.assign(sim.environs["ea"]!.missionGroups[0]!, { creationOrdinal: 50, creationRank: 6 });
    Object.assign(sim.units["u"]!, { creationOrdinal: 10, creationRank: 4 });
    Object.assign(sim.withheldRebels![0]!, { creationOrdinal: 30 });
    const projected = projectSimStateForSide(sim, "insurgent", rules);
    assert.deepEqual(projected.planets[0]!.environs[0]!.missionGroups, [group]);
    assert.deepEqual(projected.planets[0]!.environs[0]!.military, [unit]);
    assert.equal(projected.withheldUnits![0]!.creationRank, 0);
    assert.doesNotMatch(JSON.stringify(projected), /creationOrdinal/);
  });

  oracle(55, () => {
    const forbidden = new Set(["board", "rng", "secretBase", "actionLog", "frameStack", "revealGrants", "allocators"]);
    const observation = new Proxy(opposing, {
      get(target, key) {
        assert.ok(!forbidden.has(String(key)), String(key));
        return Reflect.get(target, key);
      },
    });
    const simulated = determinize(observation, rules, {}, rng);
    assert.deepEqual(projectSimStateForSide(simulated, "hegemony", rules), opposing);
  });

  oracle(68, () => {
    const cargoGroups = [{ carrierHandle: "vh_c_1", cargoUnitIds: ["load"] }];
    const transit = {
      moverRole: "hegemony",
      planetId: "a",
      destinationEnvironId: "ea",
      cohortCount: 1,
      cargoGroups,
      loadedCargoUnits: [
        {
          kind: "revealed_unit",
          unitId: "load",
          templateId: "cargo",
          role: "hegemony",
          mobile: false,
          environCombat: 1,
          status: "loaded_cargo",
          creationRank: 0,
        },
      ],
    } as const;
    const sim = roundTrip({ ...base, transit });
    assert.equal(sim.transit!.units.length, 1);
    const enemy = projectSimStateForSide(sim, "insurgent", rules).transit!;
    assert.equal(enemy.units, undefined);
    assert.deepEqual(enemy.cargoGroups, cargoGroups);
    assert.doesNotMatch(JSON.stringify(enemy), /"ship"|creationOrdinal/);
    verifyCargo(true);
  });
  oracle(65, () => {
    const sim = roundTrip(base);
    const other = projectSimStateForSide(sim, "hegemony", rules);
    assert.equal(other.retiredSubstituteCountByRole?.insurgent, 1);
    assert.equal(other.eliminatedOperativesByRole?.insurgent, 1);
    assert.doesNotMatch(JSON.stringify(other), /"substitute"|vh_sub_/);
  });
}

// Forward transitions, including the full status and custody matrices.
{
  const noRoll: ChanceSource = {
    resolve() {
      throw Error("unexpected chance node");
    },
  };
  const actor: RulesEnvironState["operatives"][number] = {
    id: "a",
    role: "insurgent",
    lane: "mission_stack",
    environId: "e",
    disabledThisPhase: false,
    detected: false,
    actedThisTurn: false,
    wounds: 0,
    ownedPossessionIds: [],
    guardedById: null,
    transportId: null,
    possessionCount: 0,
  };
  const env: RulesEnvironState = {
    id: "e",
    planetId: "p",
    operatives: [actor],
    missionGroups: [],
    unitIds: [],
    hasInsurgentCamp: false,
    size: 2,
    environType: "urban",
    reactionStatus: "available",
  };
  const province: RulesProvinceState = {
    clock: {
      turnSlot: 1,
      playerTurnOrdinal: 1,
      phase: "active_missions",
      segment: "missions",
      activeRole: "insurgent",
      strategicStage: "player_turn",
    },
    orbits: {},
    driftStacks: [],
    sovereigns: [],
  };
  const group: RulesEnvironState["missionGroups"][number] = {
    role: "insurgent",
    id: "g",
    environId: "e",
    missionCode: "E",
    accumulatedLetters: 1,
    memberIds: ["a"],
    isCamp: false,
    aborted: false,
  };
  const unit: RulesUnitState = {
    id: "u",
    role: "insurgent",
    templateId: "t",
    environId: "e",
    environCombat: 1,
    status: "on_map",
    mobile: true,
    spaceCombat: 2,
    revealed: true,
  };
  const orbit = { planetId: "p", military: [], operatives: [actor], transports: [], missionGroups: [] };
  function model(patch: Partial<RulesState> = {}): RulesState {
    return {
      campaignId: "c",
      scenarioId: "s",
      tier: "province",
      province,
      turn: 1,
      turnLimit: 5,
      obsSeq: 1,
      phase: "active_missions",
      activeTurnRole: "insurgent",
      activeDecisionOwnerRole: "insurgent",
      viewerRole: "insurgent",
      hasActiveDecision: true,
      activeDecisionKind: "missions.chooseEnviron",
      terminalOutcome: null,
      deck: null,
      galactic: null,
      variantFlags: DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      waitingOn: [],
      pilotNavigationById: {},
      transportStatsById: {},
      economy: { forcePointsByRole: { insurgent: 5, hegemony: 3 }, resourcesByRole: { insurgent: 0, hegemony: 0 } },
      planetOrder: ["p"],
      planets: {
        p: {
          id: "p",
          environIds: ["e"],
          loyalty: 0,
          actualController: "hegemony",
          controlState: "hegemony_controlled",
          pdbStatus: "down",
          pdbLevel: 1,
          coupMarker: false,
          popularSurgeEnvironId: null,
        },
      },
      environs: { e: env },
      units: {},
      intelObjective: { insurgent: false, hegemony: false },
      missionDefsByKey: {
        "insurgent:E": {
          minLetters: 1,
          maxLetters: 2,
          multiLetterBehavior: "immediate_single",
          outcomesByLetterCount: { "1": [{ kind: "set_pdb_status", status: "up" }] },
        },
      },
      hq: {
        mode: "relocatable_extension",
        exists: true,
        hqRevealed: false,
        destroyed: false,
        locationPlanetId: "p",
        locationEnvironId: "e",
        immutableFacts: [],
        cooldownRemainingPlayerTurns: 0,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        excludedPlanetIds: [],
        insurgentPrivateBalance: 5,
        unobservedRelocationDebits: 0,
      },
      victorySchedule: { vpThreshold: -100 },
      ...patch,
    } as RulesState;
  }

  function instant(condition: InstantVictoryPredicate): VictoryConditionAstDef {
    return {
      instantPredicates: [{ id: "win", condition, winner: "hegemony", evaluationWindow: "immediate" }],
      terminalPrecedence: ["win"],
    };
  }

  registerJumps(model);
  oracle(44, () => {
    const initial = model({
      environs: { e: env, z: { ...env, id: "z", operatives: [{ ...actor, id: "b", environId: "z" }] } },
      province: { ...province, missionSelectionContinuation: { stage: "choose_environ", remainingEnvironIds: ["e", "z"] } },
    });
    const chosen = step(initial, { type: "missions.chooseEnviron", data: { environId: "e" } }, noRoll).state;
    assert.equal(chosen.activeDecisionKind, "missions.assign");
    const assigned = step(
      chosen,
      { type: "missions.assign", data: { assignments: [{ missionCode: "E", memberIds: ["a"] }] } },
      noRoll,
    ).state;
    assert.equal(assigned.province?.missionSelectionContinuation?.stage, "resolving");
    const result = step(
      { ...assigned, environs: { ...assigned.environs, e: { ...env, missionGroups: [group] } } },
      { type: "missions.drawOrStop", data: { decision: "stop" } },
      noRoll,
    ).state;
    assert.equal(result.planets["p"]?.loyalty, 1);
    assert.equal(result.planets["p"]?.pdbStatus, "down");
    assert.equal(initial.planets["p"]?.loyalty, 0);
    assert.deepEqual(result.province?.missionSelectionContinuation?.completedEnvironIds, ["e"]);
    assert.equal(result.province?.missionSelectionContinuation?.selectedEnvironId, null);
    assert.deepEqual(result.province?.missionSelectionContinuation?.eligibleEnvironIds, ["z"]);
    assert.equal(result.activeDecisionKind, "missions.chooseEnviron");
  });
  oracle(45, () => {
    for (const drift of [false, true])
      for (const mandatory of [false, true]) {
        const ops = [
          { ...actor, environId: null },
          { ...actor, id: "b", role: "hegemony" as const, environId: null, lane: "prisoner" as const, guardedById: "old" },
        ];
        const data = { prisonerId: "b", guardId: "a" };
        const original = model({
          phase: "character_movement",
          environs: {},
          prisonerContext: { prisonerId: "b", prisonerIds: ["b"], eligibleGuardIds: ["a"] },
          province: {
            ...province,
            orbits: drift ? {} : { p: { ...orbit, operatives: ops } },
            driftStacks: drift
              ? [{ id: "d", systemId: "s", role: "insurgent", military: [], driftState: "minor_drift", operatives: ops }]
              : [],
          },
        });
        const action = mandatory
          ? { type: "custody.assignGuard" as const, data }
          : { type: "ops.prisoners" as const, data: { assignments: [data] } };
        const next = step(original, action, noRoll).state.province!;
        assert.equal((drift ? next.driftStacks[0] : next.orbits["p"])?.operatives[1]?.guardedById, "a");
        assert.equal(ops[1]?.guardedById, "old");
        assert.equal(
          step(original, { type: "ops.prisoners", data: { assignments: [{ ...data, guardId: "missing" }] } }, noRoll).state,
          original,
        );
      }
  });
  oracle(48, () => {
    const victoryConditionAst: VictoryConditionAstDef = {
      terminalPrecedence: ["score"],
      instantPredicates: [],
      endOfGameScoring: {
        id: "score",
        turnDeadline: 1,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [Number.MAX_SAFE_INTEGER, 1, 1, -Number.MAX_SAFE_INTEGER].map((weight) => ({
          subject: { kind: "all_planets" },
          metric: "planets_at_loyalty",
          scoringRole: "insurgent",
          loyalty: 0,
          weight,
        })),
      },
    };
    const state = model({
      victoryConditionAst,
      instantVictory: { insurgent: { kind: "any_planet_controlled", role: "hegemony" } },
    });
    assert.equal(evaluateForwardModelInstantVictory(state, "active_turn"), null);
    const outcome = evaluateForwardModelVictory(state);
    assert.equal(outcome.winner, "insurgent");
    assert.equal(outcome.winningPredicateId, "score");
    assert.deepEqual(outcome.finalVp, { insurgent: 2, hegemony: 0 });
    assert.equal(
      evaluateForwardModelVictory({
        ...state,
        victoryConditionAst: {
          ...victoryConditionAst,
          endOfGameScoring: { ...victoryConditionAst.endOfGameScoring!, schedules: [] },
        },
      }).winner,
      "hegemony",
    );
  });
  oracle(49, () => {
    const prisoner = { ...actor, environId: null, lane: "prisoner" as const };
    const state = model({
      environs: {},
      province: {
        ...province,
        retiredSubstituteCountByRole: { insurgent: 1, hegemony: 0 },
        orbits: { p: { ...orbit, operatives: [prisoner] } },
        driftStacks: [
          {
            id: "d",
            systemId: "s",
            role: "insurgent",
            military: [],
            driftState: "deep_drift",
            operatives: [{ ...prisoner, id: "b" }],
          },
        ],
      },
      transit: {
        planetId: "p",
        destinationEnvironId: "e",
        units: [],
        passengers: [prisoner, { ...actor, id: "c", lane: "in_transit" }],
      },
    });
    for (const count of [3, 4, "all"] as const) {
      const victoryConditionAst = instant({ kind: "min_operatives_neutralized", targetRole: "insurgent", count });
      assert.equal(!!evaluateForwardModelInstantVictory({ ...state, victoryConditionAst }, "active_turn"), count === 3);
      assert.equal(
        !!evaluateForwardModelInstantVictory({ ...state, victoryConditionAst, transit: null }, "active_turn"),
        count !== 4,
      );
    }
  });
  oracle(50, () => {
    for (const status of [
      "on_map",
      "in_orbit",
      "in_drift",
      "in_transit",
      "loaded_cargo",
      "off_map_reserve",
      "withheld",
      "pool",
      "eliminated",
    ]) {
      const victoryConditionAst = instant({
        kind: "active_military_unit_count",
        role: "insurgent",
        op: "eq",
        count: 1,
        includeSpecialists: false,
      });
      const u = { ...unit, status };
      const state = model({
        victoryConditionAst,
        units: { u },
        ...(status === "withheld" && { withheldRebels: [u] }),
        ...(status === "in_transit" && {
          transit: { planetId: "p", destinationEnvironId: "e", units: [u], passengers: [] },
        }),
      });
      assert.equal(!!evaluateForwardModelInstantVictory(state, "active_turn"), status !== "pool" && status !== "eliminated");
      assert.equal(
        evaluateForwardModelInstantVictory(
          model({ victoryConditionAst, units: { u: { ...u, unitClass: "specialist_ambush" } } }),
          "active_turn",
        ),
        null,
      );
    }
  });
}

// A repeatable decision window isolates host checkpoint and replay behavior.
{
  const frame = { kind: "province_interplanetary_move", frameId: "phase_prompt_hub" } as const;
  const phase = "interplanetary_movement";
  const clock = { ...createInitialProvinceClock(), strategicStage: "player_turn", phase, activeRole: "insurgent" } as const;
  const scenario = base.scenarios[0]!;
  const mock = createMockRuleContext();
  const ruleset = { ...mock.ruleset, config: { ...mock.ruleset.config, tier: "province" } } as const;
  const kernel = composeProvinceKernel({
    ruleset,
    campaign: {
      ...mock.campaign,
      units: [
        {
          id: "hidden",
          name: "Hidden",
          category: "line",
          role: "hegemony",
          hiddenStrength: true,
          spaceCombat: 3,
          environCombat: 2,
          mobile: true,
          availableTiers: ["province"],
          forcePointCost: 2,
        },
      ],
      scenarios: [
        {
          ...scenario,
          victoryConditionAst: {
            instantPredicates: [],
            terminalPrecedence: ["score"],
            endOfGameScoring: {
              id: "score",
              turnDeadline: 9,
              evaluationWindow: "end_of_game_turn",
              tieBreaker: "insurgent",
              deadlineScoreThreshold: { role: "insurgent", minScore: 19 },
              schedules: [
                {
                  scoringRole: "insurgent",
                  metric: "operatives_captured",
                  weight: 4,
                  subject: { kind: "all_role_operatives", role: "hegemony" },
                },
              ],
            },
          },
        },
      ],
    },
  });

  function windowAt(n: number, simultaneous: boolean): DecisionWindow {
    if (simultaneous)
      return {
        mode: "simultaneous",
        barrierId: "pair_" + n,
        prompts: [
          { role: "insurgent", kind: "loss.allocate", promptId: "left_" + n, context: {} },
          { role: "hegemony", kind: "loss.allocate", promptId: "right_" + n, context: {} },
        ],
      };
    return {
      mode: "single",
      prompt: {
        role: "insurgent",
        kind: "ops.reorganize",
        promptId: "ask_" + n,
        context: { frameId: frame.frameId, availableKinds: ["ops.reorganize", "ops.prisoners"] },
      },
    };
  }

  function makeHost(overrides: Partial<StarSystemBoardState> = {}, pairAfter = Infinity) {
    const board: StarSystemBoardState = {
      activeTurnPhase: phase,
      province: { clock },
      turnLimit: 9,
      planets: {},
      environs: {},
      units: {},
      operatives: {},
      possessions: {},
      transports: {},
      missionGroups: {},
      intelObjective: { insurgent: false, hegemony: false },
      startingOperativeCountByRole: { insurgent: 0, hegemony: 0 },
      queuedReinforcements: [],
      oncePerGameCreaturesUsed: [],
      itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
      outcome: null,
      allocators: {
        nextEntitySeq: 20,
        nextEventSeq: 1,
        nextFrameSeq: 2,
        nextPromptSeq: 2,
        nextGrantSeq: 3,
        ...privateCounters(),
      },
      ...overrides,
    };
    const state: GameState = {
      campaignId: mock.campaign.manifest.id,
      scenarioId: scenario.id,
      revision: 0,
      turn: 1,
      phase,
      activeTurnRole: "insurgent",
      rng: createRngForTier("province", 23),
      pendingDecisions: [],
      secretBase: { locationId: null, revealed: false },
      actionLog: [],
      viewRevisions: { insurgent: 0, hegemony: 0 },
      actionDeck: { drawPile: ["card"], discardPile: [], resolving: [], reservedBonusBatches: {} },
      frameStack: [frame],
      activeDecisionWindow: null,
      events: [],
      board,
    };
    const host = new LocalGameHost(state, {
      kernel: {
        ...kernel,
        intents: createMockIntentKernel(),
        phaseDriver: {
          advance(s, _services, input) {
            const data = input?.kind === "action" ? input.action.payload : {};

            if (data["history"]) {
              s = appendDomainEvent(s, {
                kind: "private.note",
                visibility: "insurgent",
                actorRole: "insurgent",
                payload: { note: "private_item" },
              });
              s = appendDomainEvent(s, {
                kind: "public.note",
                visibility: "public",
                actorRole: "insurgent",
                payload: { entries: Array.from({ length: 96 }, () => "x".repeat(60)) },
              });
            }
            if (data["allocate"]) {
              s = allocatePrivateFrameId(allocatePrivateEntityId(s, "insurgent", "mod").state, "insurgent").state;
            }
            if (data["reveal"])
              s = {
                ...s,
                revealGrants: [
                  {
                    id: "grant_1",
                    targetEntityId: "unit_1",
                    viewerRole: "insurgent",
                    expiry: { kind: "end_of_search", searchId: "search_1" },
                  },
                  {
                    id: "grant_2",
                    targetEntityId: "unit_1",
                    viewerRole: "insurgent",
                    expiry: { kind: "end_of_combat", combatId: "combat_1" },
                  },
                ],
              };
            if (data["expire"])
              s = expireRevealGrants(
                s,
                _services.context.campaign,
                _services.context.ruleset.config,
                data["expire"] === "search"
                  ? { kind: "end_of_search", searchId: "search_1" }
                  : { kind: "end_of_combat", combatId: "combat_1" },
              );
            const next = s.revision + (input ? 1 : 0);
            const nextPhase = data["pass"] ? (s.phase === phase ? "character_movement" : phase) : s.board!.activeTurnPhase;
            const turn = s.turn + (data["turn"] ? 1 : 0);
            const province = s.board!.province!;
            return {
              state: {
                ...s,
                turn,
                phase: nextPhase,
                board: {
                  ...s.board!,
                  activeTurnPhase: nextPhase,
                  province: { ...province, clock: { ...province.clock, gameTurn: turn, phase: nextPhase as typeof phase } },
                },
              },
              step: { kind: "await", frame, decision: windowAt(next, next >= pairAfter) },
            };
          },
        },
      },
    });
    assert.ok(checkStateInvariants(state).ok, JSON.stringify(checkStateInvariants(state)));
    assert.deepEqual(host.bootstrap(), { ok: true });
    return host;
  }
  function checkpoint(host: LocalGameHost) {
    const cp = decodeScv3SaveEnvelope(host.exportScv3Save(header));
    assert.equal(cp.tierBodyKind, "province_checkpoint_suffix");
    return cp;
  }

  const surface: Partial<StarSystemBoardState> = {
    planets: {
      p: {
        id: "p",
        controlState: "hegemony_controlled",
        loyalty: 1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["e"],
      },
    },
    environs: {
      e: {
        id: "e",
        planetId: "p",
        hasInsurgentCamp: false,
        campUsableTurn: null,
        reactionEligible: false,
        reactionUsed: false,
        missionPhaseFlags: {
          blockEnemySearch: false,
          blockCreatures: false,
          blockBonusDraws: false,
          extraBonusDraws: 0,
          usedFirstIgnoreEventTagsByGroup: {},
        },
      },
    },
  };
  const unit: UnitState = {
    id: "unit_1",
    templateId: "ship",
    role: "insurgent",
    environId: "e",
    status: "on_map",
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
  };

  oracle(37, () => {
    const board = { ...surface, units: { unit_1: unit } };
    const host = makeHost(board);
    const view = host.getRoleView("insurgent");
    const entry = view.observed.planets![0]!.environs[0]!.military[0]!;
    assert.equal(entry.kind, "revealed_unit");
    assert.match(entry.unitId, /^vh_u_/);
    const request = host.getWireDecisionRequest("insurgent")!;
    for (const unitId of ["unit_1", "vh_u_999", "vh_g_1"]) {
      assert.equal(
        host.submitSessionDecision("insurgent", {
          decisionToken: request.decisionToken,
          action: { kind: request.kind, payload: { unitId } },
        }).ok,
        false,
      );
    }
    submit(host, { unitId: entry.unitId });
    const record = host.getActionLog()[0]!;
    assert.equal(record.gameAction!.payload["unitId"], "unit_1");
    const fresh = makeHost(board);
    assert.ok(fresh.replayRecordedAction(record).ok);
    assert.equal(fresh.getStateHash(), host.getStateHash());
  });

  oracle(72, async () => {
    const host = makeHost();
    const seat = host.createSeatClient("insurgent");
    const ids = () => {
      const s = host.getStateSnapshot();
      return [allocatePrivateEntityId(s, "insurgent", "mod").id, allocatePrivateFrameId(s, "insurgent").id];
    };
    const first = ids();
    submit(host, { allocate: true });
    const next = ids();
    assert.notDeepEqual(first, next);
    assert.ok((await seat.undo((await seat.getView()).view)).ok);
    assert.deepEqual(ids(), next);
    submit(host, { allocate: true });
    assert.ok(ids().every((id) => ![...first, ...next].includes(id)));
  });
  for (const [id, orbital, first] of [
    [9, true, "search"],
    [22, false, "search"],
    [23, false, "combat"],
  ] as const) {
    oracle(id, () => {
      const hidden: UnitState = {
        ...unit,
        role: "hegemony",
        templateId: "hidden",
        revealed: false,
        ...(orbital
          ? ({ status: "in_orbit", planetId: "p", environId: null, orbitalStackKind: "unintercepted" } as const)
          : {}),
      };
      const host = makeHost({ ...surface, units: { unit_1: hidden } });
      function contact() {
        const obs = host.getObservedStateV2("insurgent");
        return (orbital ? obs.orbits!["p"]! : obs.planets[0]!.environs[0]!).military[0]!;
      }
      const before = contact();
      assert.equal(before.kind, "concealed_stack");
      submit(host, { reveal: true });
      const visible = contact();
      assert.equal(visible.kind, "revealed_unit");
      assert.match(visible.revealedThroughCombatScopeId!, /^vh_t_/);
      assert.match(visible.revealedThroughSearchScopeId!, /^vh_t_/);
      if (id === 23) {
        const config = ruleset.config;
        const keep = expireRevealGrants(
          host.getStateSnapshot(),
          kernel.context.campaign,
          { ...config, variantFlags: { ...config.variantFlags, keepMobileRevealed: true } },
          { kind: "end_of_combat", combatId: "combat_1" },
        );
        assert.equal(keep.revealGrants?.length, 2);
      }
      submit(host, { expire: first });
      const overlap = contact();
      assert.equal(overlap.kind, "revealed_unit");
      assert.equal(
        first === "search" ? overlap.revealedThroughSearchScopeId : overlap.revealedThroughCombatScopeId,
        undefined,
      );
      assert.equal(host.getStateSnapshot().revealGrants?.length, 1);
      if (id === 22) {
        host.importScv3Save(host.exportScv3Save(header));
        assert.deepEqual(contact(), overlap);
      }
      submit(host, { expire: first === "search" ? "combat" : "search" });
      const after = contact();
      assert.equal(after.kind, "concealed_stack");
      assert.notEqual(after.handle, before.handle);
      assert.equal(host.getStateSnapshot().board!.units["unit_1"]!.revealed, false);
    });
  }
  oracle(39, async () => {
    const board = { ...surface, units: { unit_1: unit } };
    const a = makeHost(board),
      b = makeHost(board);
    for (let i = 0; i < 65; i++) submit(a);
    assert.equal(checkpoint(a).recentActionSuffix.length, 1);
    b.importScv3Save(a.exportScv3Save(header));
    assert.equal(a.getStateHash(), b.getStateHash());
    for (const role of roles) {
      assert.deepEqual(a.getObservedStateV2(role), b.getObservedStateV2(role));
      await verifyFold(b, role);
    }
  });
  oracle(40, async () => {
    const byteHost = makeHost();
    for (let i = 0; i < 96; i++) submit(byteHost, { history: true });
    for (const role of roles) {
      const retained = await verifyFold(byteHost, role);
      assert.ok(retained.replayFloorObsSeq > 0 && retained.replayFloorObsSeq < 512);
      assert.equal(JSON.stringify(retained).includes("private_item"), role === "insurgent");
    }
    const host = makeHost({ itemRespondOptOutsByRole: { insurgent: ["private_item"], hegemony: [] } });
    for (let i = 0; i < 515; i++) submit(host);
    const window = await verifyFold(host, "insurgent");
    assert.equal(window.replayFloorObsSeq, 512);
    assert.ok(window.v2Deltas.length <= 512);
    assert.doesNotMatch(JSON.stringify(await verifyFold(host, "hegemony")), /private_item/);
  });
  oracle(41, async () => {
    const host = makeHost({ itemRespondOptOutsByRole: { insurgent: [], hegemony: ["private_item"] } });
    const stale = host.getObservedStateV2("insurgent");
    for (let i = 0; i < 513; i++) submit(host);
    assert.equal((await verifyFold(host, "insurgent")).replayFloorObsSeq, 512);
    const batch = host.getObservationBatch("insurgent", 0);
    assert.equal(batch.events[0]?.kind, "resync_snapshot");
    assert.doesNotMatch(JSON.stringify(batch), /private_item/);
    assert.deepEqual(batch.snapshot, host.getObservedStateV2("insurgent"));
    assert.deepEqual(foldObservations(stale, batch.events), batch.snapshot);
    await verifyFold(host, "insurgent");
  });
  oracle(42, async () => {
    const host = makeHost({ itemRespondOptOutsByRole: { insurgent: ["private_item"], hegemony: [] } });
    const seat = host.createSeatClient("insurgent");
    submit(host, { pass: true });
    const before = await seat.getView();
    assert.ok((await seat.rewindPhase!(before.view)).ok);
    assert.equal(host.getStateSnapshot().phase, phase);
    assert.equal((await seat.rewindPhase!(before.view)).ok, false);
    for (const role of roles) await verifyFold(host, role);
    assert.doesNotMatch(JSON.stringify(observe(host, "hegemony")), /private_item/);
  });
  oracle(43, () => {
    const host = makeHost();
    const before = observe(host, "hegemony"),
      hash = host.getStateHash();
    assert.ok(host.focusHubTab("insurgent", "ops.prisoners"));
    assert.equal(host.getWireDecisionRequest("insurgent")?.kind, "ops.prisoners");
    assert.deepEqual(observe(host, "hegemony"), before);
    assert.equal(host.getStateHash(), hash);
  });
  oracle(71, async () => {
    for (const first of roles) {
      const host = makeHost({}, 511);
      for (let i = 0; i < 511; i++) submit(host);
      submit(host, {}, first);
      const other = first === "insurgent" ? "hegemony" : "insurgent";
      const fresh = makeHost({}, 511);
      fresh.importScv3Save(host.exportScv3Save(header));
      assert.equal(fresh.getWireDecisionRequest(first), null);
      for (const h of [fresh, host]) {
        submit(h, {}, other);
        for (const role of roles) await verifyFold(h, role);
      }
      assert.equal(fresh.getStateHash(), host.getStateHash());
    }
  });
  oracle(74, () => {
    const host = makeHost({}, 0);
    const save = host.exportScv3Save(header);
    for (let i = 0; i < 3; i++) {
      const stale = roles.map((role) => host.getWireDecisionRequest(role)!);
      host.importScv3Save(save);
      roles.forEach((role, index) => {
        const old = stale[index]!;
        assert.notEqual(host.getWireDecisionRequest(role)!.decisionToken, old.decisionToken);
        assert.equal(
          host.submitSessionDecision(role, { decisionToken: old.decisionToken, action: { kind: old.kind, payload: {} } }).ok,
          false,
        );
      });
    }
  });
  oracle(75, async () => {
    const counts = {
      publicScheduledReinforcementsDeliveredByTemplate: { insurgent: { line: 2 }, hegemony: {} },
      publicEliminatedUnitCountsByTemplate: { insurgent: {}, hegemony: { guard: 1 } },
    };
    const host = makeHost(counts);
    for (let i = 0; i < 513; i++) submit(host);
    assert.equal((await verifyFold(host, "insurgent")).replayFloorObsSeq, 512);
    const fresh = makeHost(counts);
    fresh.importScv3Save(host.exportScv3Save(header));
    for (const role of roles) {
      const obs = fresh.getObservedStateV2(role);
      assert.deepEqual(
        obs.publicScheduledReinforcementsDeliveredByTemplate,
        counts.publicScheduledReinforcementsDeliveredByTemplate,
      );
      assert.deepEqual(obs.publicEliminatedUnitCountsByTemplate, counts.publicEliminatedUnitCountsByTemplate);
      await verifyFold(fresh, role);
    }
  });
}

// Projection fixtures with hidden units and both seats present.
{
  const PROVINCE_RULESET: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "province",
    hqMode: "relocatable_extension",
  };

  const TIER1_RULESET: RulesetConfig = {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: "star_system",
    hqMode: "disabled",
  };

  const UNIT_TEMPLATES: readonly UnitTemplateDef[] = [
    {
      id: "tpl_heg_militia",
      name: "Sector Militia",
      role: "hegemony",
      category: "militia",
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
      hiddenStrength: false,
      forcePointCost: 1,
      availableTiers: ["star_system", "province"],
    },
    {
      id: "tpl_heg_line",
      name: "Line Regiment",
      role: "hegemony",
      category: "line",
      environCombat: 3,
      spaceCombat: 2,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 3,
      availableTiers: ["star_system", "province"],
    },
    {
      id: "tpl_ins_cell",
      name: "Civic Cell",
      role: "insurgent",
      category: "insurgent_garrison",
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
      hiddenStrength: true,
      forcePointCost: 1,
      availableTiers: ["star_system", "province"],
    },
  ];

  function makeCatalog(ruleset: RulesetConfig): PublicCatalog {
    return {
      factions: roles.map((role) => ({ role, unitPoolLimits: { tpl_heg_line: 6, tpl_ins_cell: 8, tpl_heg_militia: 10 } })),
      campaignId: "cmp_w4_test",
      scenarioId: "scn_w4_test",
      ruleset,
      systems: [
        {
          id: "sys_01",
          name: "Alpha System",
          planets: [
            {
              id: "pln_01",
              name: "Alpha Prime",
              systemId: "sys_01",
              environs: [
                {
                  id: "env_01",
                  planetId: "pln_01",
                  name: "Core City",
                  environType: "urban",
                  size: 3,
                  coupRating: 2,
                  hidingCapacity: 2,
                  searchModifier: 0,
                  actionSection: "urban",
                },
                {
                  id: "env_02",
                  planetId: "pln_01",
                  name: "Outer Wilds",
                  environType: "wild",
                  size: 2,
                  coupRating: null,
                  hidingCapacity: 3,
                  searchModifier: -1,
                  actionSection: "wild",
                },
              ],
            },
          ],
        },
      ],
      characters: [
        {
          id: "op_ins_1",
          name: "Insurgent Alpha",
          role: "insurgent",
          combat: 3,
          endurance: 4,
          intelligence: 3,
          diplomacy: 2,
          navigation: 2,
          leadership: 1,
          hiding: 3,
          evasion: 2,
        },
        {
          id: "op_ins_2",
          name: "Insurgent Beta",
          role: "insurgent",
          combat: 2,
          endurance: 3,
          intelligence: 4,
          diplomacy: 1,
          navigation: 1,
          leadership: 0,
          hiding: 2,
          evasion: 1,
        },
        {
          id: "op_heg_1",
          name: "Hegemony Alpha",
          role: "hegemony",
          combat: 3,
          endurance: 4,
          intelligence: 3,
          diplomacy: 2,
          navigation: 2,
          leadership: 1,
          hiding: 2,
          evasion: 2,
        },
      ],
      units: [...UNIT_TEMPLATES],
      possessions: [
        {
          id: "pos_alpha",
          name: "Alpha Kit",
          nonRepairable: false,
          modes: [],
          classificationByProfile: {
            faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
            as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
          },
        },
        {
          id: "pos_beta",
          name: "Beta Kit",
          nonRepairable: true,
          modes: [],
          classificationByProfile: {
            faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
            as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
          },
        },
        {
          id: "pos_gamma",
          name: "Gamma Kit",
          nonRepairable: false,
          modes: [],
          classificationByProfile: {
            faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
            as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
          },
        },
      ],
      transports: [
        {
          id: "trp_01",
          name: "Courier Skiff",
          role: "insurgent",
          passengerCapacity: 2,
          offense: 1,
          shields: 2,
          evasion: 2,
          navigation: 3,
          reusableReplacementPool: false,
        },
      ],
      missions: [
        {
          id: "mis_p",
          code: "P",
          name: "Gain Possession",
          allowedForCamp: false,
          allowedRoles: ["insurgent", "hegemony"],
          minLetters: 1,
          maxLetters: 2,
        },
        {
          id: "mis_i",
          code: "I",
          name: "Gather Intel",
          allowedForCamp: true,
          allowedRoles: ["insurgent", "hegemony"],
          minLetters: 1,
          maxLetters: 2,
        },
      ],
    } as unknown as PublicCatalog;
  }

  function makeBaseBoard(options: {
    readonly isProvince: boolean;
    readonly overrides?: Partial<StarSystemBoardState>;
    readonly provinceOverrides?: Partial<NonNullable<StarSystemBoardState["province"]>>;
  }): StarSystemBoardState {
    const base: StarSystemBoardState = {
      activeTurnPhase: options.isProvince ? "interplanetary_movement" : "movement",
      turnLimit: 6,
      planets: {
        pln_01: {
          id: "pln_01",
          controlState: "hegemony_controlled",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 1,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environIds: ["env_01", "env_02"],
        },
      },
      environs: {
        env_01: {
          id: "env_01",
          planetId: "pln_01",
          hasInsurgentCamp: false,
          campUsableTurn: null,
          reactionEligible: false,
          reactionUsed: false,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            usedFirstIgnoreEventTagsByGroup: {},
          },
        },
        env_02: {
          id: "env_02",
          planetId: "pln_01",
          hasInsurgentCamp: false,
          campUsableTurn: null,
          reactionEligible: false,
          reactionUsed: false,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            usedFirstIgnoreEventTagsByGroup: {},
          },
        },
      },
      units: {
        unit_1: {
          id: "unit_1",
          templateId: "tpl_heg_line",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: "env_01",
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
          creationOrdinal: 1,
        },
      },
      operatives: {
        op_ins_1: {
          id: "op_ins_1",
          role: "insurgent",
          environId: "env_01",
          lane: "mission_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
        op_ins_2: {
          id: "op_ins_2",
          role: "insurgent",
          environId: "env_01",
          lane: "mission_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
        op_heg_1: {
          id: "op_heg_1",
          role: "hegemony",
          environId: "env_01",
          lane: "mission_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
      },
      possessions: {
        pos_gamma: {
          id: "pos_gamma",
          zone: "owned",
          ownerOperativeId: "op_ins_1",
          confiscatedByRole: null,
          usedThisPhaseCount: {},
          declaredInContext: null,
        },
        pos_alpha: {
          id: "pos_alpha",
          zone: "owned",
          ownerOperativeId: "op_ins_1",
          confiscatedByRole: null,
          usedThisPhaseCount: {},
          declaredInContext: null,
        },
        pos_beta: {
          id: "pos_beta",
          zone: "owned",
          ownerOperativeId: "op_heg_1",
          confiscatedByRole: null,
          usedThisPhaseCount: {},
          declaredInContext: null,
        },
      },
      transports: {
        trp_01: {
          id: "trp_01",
          role: "insurgent",
          zone: "on_map",
          environId: "env_01",
          ownerOperativeId: "op_ins_1",
          damaged: false,
          movedThisSegment: false,
        },
      },
      missionGroups: {},
      intelObjective: { insurgent: false, hegemony: false },
      startingOperativeCountByRole: { insurgent: 2, hegemony: 1 },
      queuedReinforcements: [],
      oncePerGameCreaturesUsed: [],
      itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
      outcome: null,
      allocators: {
        nextPromptSeq: 1,
        nextEventSeq: 1,
        nextFrameSeq: 1,
        nextGrantSeq: 1,
        nextEntitySeq: 10,
      },
      ...(options.isProvince
        ? {
            province: {
              hq: {
                mode: "relocatable_extension",
                locationEnvironId: "env_02",
                locationPlanetId: "pln_01",
                destroyed: false,
                hqRevealed: false,
                inTransit: null,
                cooldownRemainingPlayerTurns: 0,
                insurgentPrivateBalance: 7,
                excludedPlanetIds: ["pln_01"],
                hegemonyImmutableFacts: [
                  {
                    id: "fact_1",
                    kind: "sweep_negative",
                    turn: 1,
                    playerTurnOrdinal: 1,
                    planetId: "pln_01",
                    environId: "env_01",
                    text: "No base detected.",
                  },
                ],
                nextFactSeq: 2,
              },
              economy: {
                forcePointsByRole: { insurgent: 7, hegemony: 12 },
                poolRemainingByTemplate: {
                  tpl_heg_militia: 10,
                  tpl_heg_line: 6,
                  tpl_ins_cell: 8,
                },
                pendingPurchases: [],
                dueReinforcements: [],
                deferredReinforcements: [],
              },
              orbits: {},
              driftStacks: {},
              sovereigns: {},
              pendingDominoQueue: [],
              pendingOffMapEntryByRole: {},
              openFleetBattleFoughtPlanetIds: [],
              resolvingMissionEnvironId: null,
              clock: {
                gameTurn: 1,
                strategicStage: "player_turn",
                playerTurnOrdinal: 1,
                turnSlot: 1,
                activeRole: "insurgent",
                phase: "interplanetary_movement",
                segment: "interplanetary_movement",
                interruptStack: [],
              },
              ...options.provinceOverrides,
            },
          }
        : {}),
      ...options.overrides,
    };
    return base;
  }

  function makeHostState(options: {
    readonly isProvince: boolean;
    readonly boardOverrides?: Partial<StarSystemBoardState>;
    readonly provinceOverrides?: Partial<NonNullable<StarSystemBoardState["province"]>>;
    readonly revealGrants?: readonly RevealGrant[];
    readonly frameStack?: readonly ResolutionFrame[];
    readonly events?: readonly DomainEvent[];
    readonly activeDecisionWindow?: GameState["activeDecisionWindow"];
  }): GameState {
    return {
      campaignId: "cmp_w4_test",
      scenarioId: "scn_w4_test",
      revision: 0,
      turn: 1,
      phase: options.isProvince ? "active_operations" : "operations",
      activeTurnRole: "insurgent",
      rng: createRngForTier(options.isProvince ? "province" : "star_system", "a".repeat(options.isProvince ? 64 : 32)),
      pendingDecisions: [],
      secretBase: { locationId: "env_02", revealed: false },
      actionLog: [],
      board: makeBaseBoard({
        isProvince: options.isProvince,
        ...(options.boardOverrides ? { overrides: options.boardOverrides } : {}),
        ...(options.provinceOverrides ? { provinceOverrides: options.provinceOverrides } : {}),
      }),
      ...(options.revealGrants ? { revealGrants: options.revealGrants } : {}),
      ...(options.frameStack ? { frameStack: options.frameStack } : {}),
      ...(options.events ? { events: options.events } : {}),
      ...(options.activeDecisionWindow !== undefined ? { activeDecisionWindow: options.activeDecisionWindow } : {}),
    };
  }

  function createHost(state: GameState, isProvince: boolean): LocalGameHost {
    const ruleset = isProvince ? PROVINCE_RULESET : TIER1_RULESET;
    return new LocalGameHost(state, {
      catalog: makeCatalog(ruleset),
    });
  }
  oracle(67, () => {
    const stateA = makeHostState({
      isProvince: true,
      boardOverrides: {
        pendingOffMapRoster: {
          insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
          hegemony: { operativeIds: [], transportIds: [] },
        },
      },
      provinceOverrides: {
        pendingOffMapEntryByRole: {
          insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
        },
      },
    });
    const stateB = makeHostState({
      isProvince: true,
      boardOverrides: {
        pendingOffMapRoster: {
          insurgent: { operativeIds: ["op_ins_1", "op_ins_2"], transportIds: ["trp_01"] },
          hegemony: { operativeIds: [], transportIds: [] },
        },
      },
      provinceOverrides: {
        pendingOffMapEntryByRole: {
          insurgent: { operativeIds: ["op_ins_1", "op_ins_2"], transportIds: ["trp_01"] },
        },
      },
    });

    const hostA = createHost(stateA, true);
    const hostB = createHost(stateB, true);

    const insObs = hostA.getObservedStateV2("insurgent");
    assert.deepEqual(insObs.pendingOffMapRoster, {
      insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
    });
    assert.deepEqual(insObs.pendingOffMapEntryByRole, {
      insurgent: { operativeIds: ["op_ins_1"], transportIds: ["trp_01"] },
    });

    // Paired-world noninterference: Hegemony never observes Insurgent's off-map roster or pending entry.
    const hegObsA = hostA.getObservedStateV2("hegemony");
    const hegObsB = hostB.getObservedStateV2("hegemony");
    assert.equal(hegObsA.pendingOffMapRoster, undefined);
    assert.equal(hegObsA.pendingOffMapEntryByRole, undefined);
    assert.deepEqual(hegObsA, hegObsB);

    // Delta folding cleanly removes pendingOffMapRoster & pendingOffMapEntryByRole when cleared.
    const { pendingOffMapRoster: _omitRoster, pendingOffMapEntryByRole: _omitEntry, ...clearedBase } = insObs;
    const clearedObs: ObservedStateV2 = { ...clearedBase, obsSeq: 1 };
    const delta = createObservationDeltaEvent(insObs, clearedObs, 1);
    const folded = foldObservations(insObs, [delta]);
    assert.equal(folded.pendingOffMapRoster, undefined);
    assert.equal(folded.pendingOffMapEntryByRole, undefined);

    // Tier 1 omits both fields completely.
    const tier1Host = createHost(makeHostState({ isProvince: false }), false);
    assert.equal(tier1Host.getObservedStateV2("insurgent").pendingOffMapRoster, undefined);
    assert.equal(tier1Host.getObservedStateV2("insurgent").pendingOffMapEntryByRole, undefined);
  });
  oracle(36, () => {
    const state = makeHostState({
      isProvince: true,
      boardOverrides: {
        possessions: {
          // Intentionally inserted in reverse catalog order (pos_gamma before pos_alpha).
          pos_gamma: {
            id: "pos_gamma",
            zone: "owned",
            ownerOperativeId: "op_ins_1",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
            inoperative: true,
          } as StarSystemBoardState["possessions"][string],
          pos_alpha: {
            id: "pos_alpha",
            zone: "owned",
            ownerOperativeId: "op_ins_1",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
            inoperative: true,
          } as StarSystemBoardState["possessions"][string],
          pos_beta: {
            id: "pos_beta",
            zone: "owned",
            ownerOperativeId: "op_heg_1",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
            inoperative: true,
          } as StarSystemBoardState["possessions"][string],
        },
        itemRespondOptOutsByRole: {
          insurgent: ["event:ev_1", "mission:hegemony_I", "combat:round_gt_1"],
          hegemony: ["combat:round_gt_1"],
        },
      },
    });
    const host = createHost(state, true);
    const insObs = host.getObservedStateV2("insurgent");
    const hegObs = host.getObservedStateV2("hegemony");

    // Sorted by catalog ordinal: pos_alpha (0) before pos_gamma (2), excluding opponent's pos_beta.
    assert.deepEqual(insObs.inoperativePossessionIds, ["pos_alpha", "pos_gamma"]);
    assert.deepEqual(hegObs.inoperativePossessionIds, ["pos_beta"]);

    // Complete owner-only opt-outs (strictly [viewerRole], never opponent key).
    assert.deepEqual(insObs.itemRespondOptOutsByRole, {
      insurgent: ["event:ev_1", "mission:hegemony_I", "combat:round_gt_1"],
    });
    assert.deepEqual(hegObs.itemRespondOptOutsByRole, {
      hegemony: ["combat:round_gt_1"],
    });
    assert.equal("hegemony" in (insObs.itemRespondOptOutsByRole ?? {}), false);
    assert.equal("insurgent" in (hegObs.itemRespondOptOutsByRole ?? {}), false);

    // Tier 1 omits both Province-only V2 fields.
    const tier1Host = createHost(makeHostState({ isProvince: false }), false);
    assert.equal(tier1Host.getObservedStateV2("insurgent").inoperativePossessionIds, undefined);
    assert.equal(tier1Host.getObservedStateV2("insurgent").itemRespondOptOutsByRole, undefined);
  });
  oracle(35, () => {
    let history: ReturnType<typeof reduceDisclosedPossessionsFromEvents> = [];
    for (const [kind, disposition, inoperative] of [
      ["acquired", "held", false],
      ["breakdown_roll", "held", true],
      ["repaired", "held", false],
      ["confiscated", "confiscated", false],
      ["returned_from_confiscation", "held", false],
      ["expended", "removed", false],
      ["lost", "removed", false],
      ["returned_to_deck", undefined, undefined],
    ] as const) {
      history = reduceDisclosedPossessionsFromEvents(
        [
          {
            kind: "possession." + kind,
            data: {
              possessionId: "pos_alpha",
              operativeId: "op_ins_1",
              brokeDown: true,
              returnedPossessionIds: ["pos_alpha"],
            },
          },
        ],
        {},
        history,
      );
      assert.equal(history[0]?.disposition, disposition, kind);
      assert.equal(history[0]?.inoperative, inoperative, kind);
    }
    const events: DomainEvent[] = [
      // Private to insurgent (must NOT appear in hegemony's disclosedPossessionsByRole!)
      {
        id: "evt_1",
        seq: 1,
        turn: 1,
        phase: "active_missions",
        kind: "possession.acquired",
        actorRole: "insurgent",
        visibility: "insurgent",
        payload: { possessionId: "pos_alpha", operativeId: "op_ins_1" },
      },
      // Public repairable breakdown -> inoperative: true
      {
        id: "evt_2",
        seq: 2,
        turn: 1,
        phase: "active_missions",
        kind: "possession.breakdown_roll",
        actorRole: "insurgent",
        visibility: "public",
        payload: { possessionId: "pos_gamma", operativeId: "op_ins_1", brokeDown: true },
      },
      // Public capture & confiscation -> confiscated
      {
        id: "evt_3",
        seq: 3,
        turn: 1,
        phase: "active_missions",
        kind: "operative.captured",
        actorRole: "hegemony",
        visibility: "public",
        payload: {
          operativeId: "op_ins_1",
          captorId: "op_heg_1",
          captorRole: "hegemony",
          confiscatedPossessionIds: ["pos_gamma"],
        },
      },
      // Public capture negation -> returns to held
      {
        id: "evt_4",
        seq: 4,
        turn: 1,
        phase: "active_missions",
        kind: "possession.capture_negated",
        actorRole: "hegemony",
        visibility: "public",
        payload: { operativeId: "op_ins_1", returnedPossessionIds: ["pos_gamma"] },
      },
      // Public single-use expended -> removed
      {
        id: "evt_5",
        seq: 5,
        turn: 1,
        phase: "active_missions",
        kind: "possession.expended",
        actorRole: "hegemony",
        visibility: "public",
        payload: { possessionId: "pos_beta", operativeId: "op_heg_1" },
      },
    ];

    const stateA = makeHostState({ isProvince: true, events });
    // Paired world: mutate hidden board.possessions directly WITHOUT adding any viewer-visible event!
    const stateB = makeHostState({
      isProvince: true,
      events,
      boardOverrides: {
        possessions: {
          pos_gamma: {
            id: "pos_gamma",
            zone: "deck",
            ownerOperativeId: null,
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
          pos_alpha: {
            id: "pos_alpha",
            zone: "removed",
            ownerOperativeId: null,
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
          pos_beta: {
            id: "pos_beta",
            zone: "owned",
            ownerOperativeId: "op_heg_1",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
        },
      },
    });

    const hostA = createHost(stateA, true);
    const hostB = createHost(stateB, true);

    const hegA = hostA.getObservedStateV2("hegemony").disclosedPossessionsByRole;
    const hegB = hostB.getObservedStateV2("hegemony").disclosedPossessionsByRole;
    // Event-only isolation: hidden board.possessions mutations NEVER affect disclosedPossessionsByRole!
    assert.deepEqual(hegA, hegB);
    // Opponent's slot is always empty; hegemony did NOT see insurgent's private possession.acquired for pos_alpha!
    assert.deepEqual(hegA?.insurgent, []);
    assert.equal(
      hegA?.hegemony.some((e) => e.possessionId === "pos_alpha"),
      false,
    );
    assert.deepEqual(hegA?.hegemony, [
      { possessionId: "pos_beta", disposition: "removed", lastKnownOwnerOrCaptorId: "op_heg_1", inoperative: false },
      { possessionId: "pos_gamma", disposition: "held", lastKnownOwnerOrCaptorId: "op_ins_1", inoperative: true },
    ]);

    // Deck-return removes entry cleanly & cap <= 64 is enforced.
    const capEvents = Array.from({ length: 70 }, (_, idx) => ({
      kind: "possession.acquired",
      data: { possessionId: `pos_${idx}`, operativeId: "op_ins_1" },
    }));
    const capped = reduceDisclosedPossessionsFromEvents([
      ...capEvents,
      { kind: "possession.returned_to_deck", data: { possessionId: "pos_69" } },
    ]);
    assert.ok(capped.length <= MAX_DISCLOSED_POSSESSIONS_PER_ROLE);
    assert.equal(
      capped.some((e) => e.possessionId === "pos_69"),
      false,
    );
  });
  oracle(7, () => {
    const preWindowUnit: UnitState = {
      id: "unit_1",
      templateId: "tpl_heg_line",
      role: "hegemony",
      environId: "env_01",
      status: "on_map",
      originEnvironId: "env_01",
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
      creationOrdinal: 1,
    };
    const boughtMilitia: UnitState = {
      id: "unit_2",
      templateId: "tpl_heg_militia",
      role: "hegemony",
      environId: null,
      status: "off_map_reserve",
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
      creationOrdinal: 2,
    };

    // World A: Hegemony in concealed purchase window having bought 0 units (pool militia = 10).
    const stateWindowZero = makeHostState({
      isProvince: true,
      boardOverrides: { units: { unit_1: preWindowUnit } },
      provinceOverrides: {
        economy: {
          forcePointsByRole: { insurgent: 7, hegemony: 12 },
          poolRemainingByTemplate: { tpl_heg_militia: 10, tpl_heg_line: 6, tpl_ins_cell: 8 },
          pendingPurchases: [],
          dueReinforcements: [],
          deferredReinforcements: [],
        },
        clock: {
          gameTurn: 1,
          strategicStage: "reinforcements",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
          interruptStack: [],
        },
      },
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "prompt_p1",
          role: "hegemony",
          kind: "province.purchaseUnits",
          context: { role: "hegemony", availableFp: 12, turn: 1 },
        },
      },
    });

    // World B: Hegemony in concealed purchase window having bought 1 militia (live pool militia = 9, pendingPurchases has unit_2).
    const stateWindowBought = makeHostState({
      isProvince: true,
      boardOverrides: { units: { unit_1: preWindowUnit, unit_2: boughtMilitia } },
      provinceOverrides: {
        economy: {
          forcePointsByRole: { insurgent: 7, hegemony: 11 },
          poolRemainingByTemplate: { tpl_heg_militia: 9, tpl_heg_line: 5, tpl_ins_cell: 8 },
          pendingPurchases: [{ id: "batch_1", role: "hegemony", source: "off_map_fp", unitIds: ["unit_2"] }],
          dueReinforcements: [],
          deferredReinforcements: [],
        },
        clock: {
          gameTurn: 1,
          strategicStage: "reinforcements",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
          interruptStack: [],
        },
      },
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "prompt_p1",
          role: "hegemony",
          kind: "province.purchaseUnits",
          context: { role: "hegemony", availableFp: 11, turn: 1 },
        },
      },
    });

    const insA = createHost(stateWindowZero, true).getObservedStateV2("insurgent");
    const insB = createHost(stateWindowBought, true).getObservedStateV2("insurgent");

    // Concealed window freezes opposing hiddenStrength:false militia pool at 10 AND redacts hiddenStrength:true line pool!
    assert.equal(insA.economy?.poolRemainingByTemplate["tpl_heg_militia"], 10);
    assert.equal(insB.economy?.poolRemainingByTemplate["tpl_heg_militia"], 10);
    assert.equal("tpl_heg_line" in (insA.economy?.poolRemainingByTemplate ?? {}), false);
    assert.equal("tpl_heg_line" in (insB.economy?.poolRemainingByTemplate ?? {}), false);
    assert.deepEqual(insA.economy, insB.economy);

    // After window publication (pendingPurchases cleared, purchase prompt closed):
    // Insurgent sees updated militia pool (9) AND public Hegemony FP (11), while hiddenStrength:true line stays redacted!
    const statePublished = makeHostState({
      isProvince: true,
      boardOverrides: {
        units: { unit_1: preWindowUnit, unit_2: { ...boughtMilitia, status: "on_map", environId: "env_01" } },
      },
      provinceOverrides: {
        economy: {
          forcePointsByRole: { insurgent: 7, hegemony: 11 },
          poolRemainingByTemplate: { tpl_heg_militia: 9, tpl_heg_line: 5, tpl_ins_cell: 8 },
          pendingPurchases: [],
          dueReinforcements: [],
          deferredReinforcements: [],
        },
      },
    });
    const pubHost = createHost(statePublished, true);
    const insPub = pubHost.getObservedStateV2("insurgent");
    const hegPub = pubHost.getObservedStateV2("hegemony");

    assert.equal(insPub.economy?.poolRemainingByTemplate["tpl_heg_militia"], 9);
    assert.equal("tpl_heg_line" in (insPub.economy?.poolRemainingByTemplate ?? {}), false);
    assert.equal(insPub.economy?.forcePointsByRole.hegemony, 11);
    assert.equal(insPub.economy?.forcePointsByRole.insurgent, 7);

    // Under relocatable_extension, Hegemony sees own FP (11) and NEVER Insurgent FP!
    assert.equal(hegPub.economy?.forcePointsByRole.hegemony, 11);
    assert.equal("insurgent" in (hegPub.economy?.forcePointsByRole ?? {}), false);
    // Direct projectProvinceSlice also enforces the same FP redaction rule.
    const directHeg = projectProvinceSlice(statePublished.board!, "hegemony", {
      unitTemplatesById: new Map(UNIT_TEMPLATES.map((t) => [t.id, t] as const)),
    });
    const directIns = projectProvinceSlice(statePublished.board!, "insurgent", {
      unitTemplatesById: new Map(UNIT_TEMPLATES.map((t) => [t.id, t] as const)),
    });
    assert.deepEqual(directHeg?.economy.forcePointsByRole, { hegemony: 11 });
    assert.deepEqual(directIns?.economy.forcePointsByRole, { insurgent: 7, hegemony: 11 });
  });
  function continuations() {
    const searchFrame: SearchFrame = {
      kind: "search",
      frameId: "search_5",
      searchingRole: "hegemony",
      targetEnvironId: "env_01",
      targetGroupId: "grp_1",
      remainingSearchTypes: ["operative"],
      chosenOrder: ["military"],
      detachedOperativeIds: [],
      revealedMilitaryGrantIds: ["grant_1"],
      consumedSearcherIds: [],
      returnStage: "post_combat",
    };
    const combatFrame: OperativeCombatFrame = {
      kind: "operative_combat",
      frameId: "opcombat_9",
      source: "squad",
      environId: "env_01",
      attackerRole: "hegemony",
      defenderRole: "insurgent",
      attackerIds: ["unit_1"],
      defenderIds: ["op_ins_1", "op_ins_2"],
      activeDefenderIds: ["op_ins_1"],
      inactiveDefenderIds: ["op_ins_2"],
      round: 2,
      weaponMode: "firefight",
      objective: "capture",
      posture: null,
      modifiers: {
        resolvedSquadProfile: { combat: 6, endurance: 4 },
        confiscatedByCaptive: { op_ins_1: ["pos_alpha"] },
      },
      rolls: null,
      pendingWoundAllocations: {},
      combatCaptiveIds: ["op_ins_1"],
      consecutiveNonProgressRounds: 1,
      frozenParticipantBonuses: [
        {
          side: "defender",
          participantId: "op_ins_1",
          attackStatDelta: 2,
          enduranceDelta: 1,
          groupStatDelta: 0,
          expiresAfterRound: 2,
        },
      ],
      returnStage: "posture",
    };

    const grants: RevealGrant[] = [
      {
        id: "grant_1",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_search", searchId: "search_5" },
      },
    ];

    const activeState = makeHostState({
      isProvince: true,
      revealGrants: grants,
      frameStack: [searchFrame, combatFrame],
      boardOverrides: {
        activeTurnPhase: "mission",
        possessions: {
          pos_alpha: {
            id: "pos_alpha",
            zone: "confiscated",
            ownerOperativeId: null,
            confiscatedByRole: "hegemony",
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
        },
        ...({
          completedMissionEnvironIds: ["env_02"],
          selectedMissionEnvironId: "env_01",
          missionAssignRetryCount: 1,
        } as Record<string, unknown>),
      },
      provinceOverrides: {
        resolvingMissionEnvironId: null,
        clock: {
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "insurgent",
          phase: "active_missions",
          segment: "active_missions",
          interruptStack: [],
        },
      },
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "prompt_1",
          role: "insurgent",
          kind: "missions.assign",
          context: {
            environId: "env_01",
            planetId: "pln_01",
            eligibleEnvironIds: ["env_01"],
            eligibleOperativeIds: ["op_ins_1"],
            usableCampEnvironIds: [],
            eligibleMissionCodes: ["I", "P"],
            eligibleCampMissionCodes: [],
            excludedMissionCodes: [],
            possessionDeckNonEmpty: true,
          },
        },
      },
    });

    const host = createHost(activeState, true);
    const insObs = host.getObservedStateV2("insurgent");
    const hegObs = host.getObservedStateV2("hegemony");
    const exitedHost = createHost(makeHostState({ isProvince: true, frameStack: [] }), true);
    const exitedIns = exitedHost.getObservedStateV2("insurgent");
    const exitDelta = createObservationDeltaEvent(insObs, { ...exitedIns, obsSeq: 1 }, 1);
    const folded = foldObservations(insObs, [exitDelta]);
    return { insObs, hegObs, exitedIns, folded };
  }

  for (const [id, key] of [
    [58, "searchContinuation"],
    [59, "operativeCombatContinuation"],
    [60, "missionSelectionContinuation"],
  ] as const) {
    oracle(id, () => {
      const { insObs, exitedIns, folded } = continuations();
      assert.ok(insObs[key]);
      assert.equal(exitedIns[key], null);
      assert.equal(folded[key], null);
    });
  }
  function strengthWorld(templateId: string) {
    const state = makeHostState({ isProvince: true });
    const board = state.board!;
    const catalog = makeCatalog(PROVINCE_RULESET);
    return new LocalGameHost(
      { ...state, board: { ...board, units: { unit_1: { ...board.units["unit_1"]!, templateId } } } },
      {
        catalog: {
          ...catalog,
          units: [...catalog.units, { ...UNIT_TEMPLATES[1]!, id: "heavy", spaceCombat: 6, environCombat: 5 }],
        },
      },
    );
  }

  oracle(57, async () => {
    assert.deepEqual(
      await choices(strengthWorld("heavy"), "insurgent"),
      await choices(strengthWorld("tpl_heg_line"), "insurgent"),
    );
  });
  oracle(63, () => {
    const host = strengthWorld("heavy");
    const { observed, catalog } = host.getRoleView("insurgent");
    const search = Object.fromEntries(
      HIDING_ROWS.flatMap((r) => SEARCH_COLUMNS.map((c) => [r + ":" + c, c === "4-6" ? "Found" : c === "2-3" ? "-" : 3])),
    );
    const units = [
      ...catalog.units,
      { ...UNIT_TEMPLATES[1]!, id: "light", environCombat: 1 },
      { ...UNIT_TEMPLATES[1]!, id: "max", environCombat: 8 },
    ];
    const preview = previewSearchOdds(
      observed,
      { ...catalog, units, ruleset: { ...catalog.ruleset, tableOverrides: { search } } },
      { environId: "env_01", searchType: "military", searcherIds: [] },
    );
    assert.equal(preview.kind, "bounded");
    assert.equal(preview.lower.foundProbability.numerator, 0);
    assert.equal(preview.upper.foundProbability.numerator, preview.upper.foundProbability.denominator);
  });
  oracle(2, () => {
    const a = strengthWorld("tpl_heg_line"),
      b = strengthWorld("heavy");
    assert.notDeepEqual(a.getObservedStateV2("hegemony"), b.getObservedStateV2("hegemony"));
    assert.deepEqual(observe(a, "insurgent"), observe(b, "insurgent"));
  });
  function economy(insurgent: number, hegemony: number) {
    const state = makeHostState({ isProvince: true });
    const province = state.board!.province!;
    return createHost(
      makeHostState({
        isProvince: true,
        provinceOverrides: {
          economy: { ...province.economy!, forcePointsByRole: { insurgent, hegemony } },
          hq: { ...province.hq!, insurgentPrivateBalance: insurgent },
        },
      }),
      true,
    );
  }
  oracle(61, () => {
    const a = economy(3, 8),
      b = economy(9, 8);
    assert.notDeepEqual(a.getObservedStateV2("insurgent"), b.getObservedStateV2("insurgent"));
    assert.deepEqual(observe(a, "hegemony"), observe(b, "hegemony"));
    assert.equal(a.getObservedStateV2("hegemony").economy?.forcePointsByRole.insurgent, undefined);
  });
  oracle(62, () => {
    const { initial, kernel } = fixture();
    const before = initial.board.province.economy.forcePointsByRole.hegemony;
    const result = executeEffects(
      [{ kind: "adjust_resource", currency: "force_points", target: "hegemony", delta: 2 }],
      initial,
      { actorRole: "insurgent", ruleContext: kernel.context },
    );
    const event = result.state.events!.at(-1)!;
    assert.equal(event.kind, "resource.public_adjustment");
    assert.equal(event.visibility, "public");
    assert.deepEqual(event.payload, { role: "hegemony", currency: "force_points", delta: 2 });
    const adjusted = new LocalGameHost(result.state, { kernel });
    for (const role of roles)
      assert.equal(adjusted.getObservedStateV2(role).economy?.forcePointsByRole.hegemony, before + 2);
    for (const role of roles)
      for (const fp of [1, 7, 12])
        assert.equal(economy(3, fp).getObservedStateV2(role).economy?.forcePointsByRole.hegemony, fp);
  });
  function hqViews() {
    const inTransit = {
      originEnvironId: "env_02",
      originPlanetId: "pln_01",
      destinationEnvironId: "env_01",
      destinationPlanetId: "pln_01",
      pilotId: "op_ins_1",
      transportId: "trp_01",
      initiationTurn: 1,
      initiationPlayerTurnOrdinal: 1,
      departureDetected: false,
      previouslyRevealed: false,
      courierDamagedOnDeparture: false,
      courierAlreadyDetected: false,
      courierEvasion: 2,
      courierNav: 3,
      courierTransportOffense: 1,
      courierTransportShields: 2,
      attemptBreakOffOnDeparture: true,
      attemptBreakOffOnArrival: false,
    };

    const stateQuiet = makeHostState({ isProvince: true });
    const stateInTransit = makeHostState({
      isProvince: true,
      provinceOverrides: {
        hq: {
          mode: "relocatable_extension",
          locationEnvironId: "env_02",
          locationPlanetId: "pln_01",
          destroyed: false,
          hqRevealed: false,
          inTransit,
          cooldownRemainingPlayerTurns: 4,
          insurgentPrivateBalance: 5,
          excludedPlanetIds: ["pln_01"],
          hegemonyImmutableFacts: [
            {
              id: "fact_1",
              kind: "sweep_negative",
              turn: 1,
              playerTurnOrdinal: 1,
              planetId: "pln_01",
              environId: "env_01",
              text: "No base detected.",
            },
          ],
          nextFactSeq: 2,
        },
      },
    });

    const hostQuiet = createHost(stateQuiet, true);
    const hostTransit = createHost(stateInTransit, true);

    const insHq = hostTransit.getObservedStateV2("insurgent").hq;
    const hegHqQuiet = hostQuiet.getObservedStateV2("hegemony").hq;
    const hegHqTransit = hostTransit.getObservedStateV2("hegemony").hq;
    return { insHq, hegHqQuiet, hegHqTransit };
  }

  oracle(27, () => {
    const { insHq, hegHqTransit, hegHqQuiet } = hqViews();
    assert.equal(insHq.mode, "relocatable_extension");
    assert.equal(insHq.role, "insurgent");
    assert.equal(insHq.inTransitDetail?.attemptBreakOffOnDeparture, true);
    assert.ok(!("inTransitDetail" in hegHqTransit));
    assert.deepEqual(hegHqQuiet, hegHqTransit);
  });
  oracle(28, () => {
    const { insHq, hegHqTransit } = hqViews();
    assert.equal(insHq.mode, "relocatable_extension");
    assert.equal(hegHqTransit.mode, "relocatable_extension");
    assert.equal(insHq.nextFactSeq, 2);
    assert.equal(insHq.immutableFacts?.length, 1);
    assert.deepEqual(insHq.excludedPlanetIds, ["pln_01"]);
    for (const key of ["nextFactSeq", "immutableFacts", "excludedPlanetIds"] as const)
      assert.deepEqual(insHq[key], hegHqTransit[key]);
  });
  oracle(21, () => {
    const grantsA: RevealGrant[] = [
      {
        id: "grant_1",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_hyperjump", transitId: "transit_1" },
      },
      {
        id: "grant_2",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_search", searchId: "search_1" },
      },
      {
        id: "grant_3",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_combat", combatId: "combat_1" },
      },
    ];
    const grantsB: RevealGrant[] = [
      {
        id: "grant_1",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_hyperjump", transitId: "transit_99" },
      },
      {
        id: "grant_2",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_search", searchId: "search_88" },
      },
      {
        id: "grant_3",
        viewerRole: "insurgent",
        targetEntityId: "unit_1",
        expiry: { kind: "end_of_combat", combatId: "combat_77" },
      },
    ];

    const hostA = createHost(makeHostState({ isProvince: true, revealGrants: grantsA }), true);
    const hostB = createHost(makeHostState({ isProvince: true, revealGrants: grantsB }), true);

    const obsA = hostA.getObservedStateV2("insurgent");
    const obsB = hostB.getObservedStateV2("insurgent");
    const unitA = obsA.planets[0]!.environs[0]!.military[0]!;
    const unitB = obsB.planets[0]!.environs[0]!.military[0]!;

    assert.equal(unitA.kind, "revealed_unit");
    assert.equal(unitB.kind, "revealed_unit");
    assert.match(unitA.revealedThroughHyperjumpTransitId ?? "", /^vh_t_[0-9]+$/);
    assert.match(unitA.revealedThroughSearchScopeId ?? "", /^vh_t_[0-9]+$/);
    assert.match(unitA.revealedThroughCombatScopeId ?? "", /^vh_t_[0-9]+$/);
    // Paired-world noninterference: different raw global scope counters produce identical viewer aliases.
    assert.deepEqual(unitA, unitB);

    const rules = publicRules(hostA, "insurgent");
    const sim = determinize(obsA, rules, {}, rng);
    const back = projectSimStateForSide(sim, "insurgent", rules).planets[0]!.environs[0]!.military[0]!;
    assert.equal(back.kind, "revealed_unit");
    assert.equal(back.revealedThroughHyperjumpTransitId, unitA.revealedThroughHyperjumpTransitId);
    assert.equal(sim.units[unitA.unitId]?.revealed, false);
  });
}

// Covert courier and independent random streams.
{
  const pilotId = "op_ins_pilot",
    transportId = "tr_ins_sloop",
    origin = "env_01_wild",
    target = "env_02_urban";
  const agent = "op_heg_cmd",
    item = "pos_scanner";
  const frame = { kind: "province_hq_transit", frameId: "transit" } as const;
  const enter = { kind: "enter" } as const;
  const boardOf = (s: GameState) => s.board as ProvinceBoard;
  const hqOf = (s: GameState) => boardOf(s).province.hq;
  const counters = (s: GameState) => (s.rng as SeededRngV2State).hqSubCounters!;
  const change = (s: GameState, patch: Partial<ProvinceBoard>): GameState => ({ ...s, board: { ...boardOf(s), ...patch } });
  function phase(s: GameState, phase: "opposing_search" | "control_checkpoint_recheck") {
    const province = boardOf(s).province;
    return change(s, {
      activeTurnPhase: phase,
      province: {
        ...province,
        clock: {
          ...province.clock,
          phase,
          ...(phase === "control_checkpoint_recheck" && { playerTurnOrdinal: 2, activeRole: "hegemony" }),
        },
      },
    });
  }
  function fixture(detection = "U", search: string | number = "Found", nonRepairable = false) {
    const h = createWs3aTestHarness();
    const b = h.state.board!;
    const operatives = { ...b.operatives };
    for (const id of [pilotId, agent, "op_heg_elite"])
      operatives[id] = {
        ...operatives[id]!,
        lane: "mission_stack",
        environId: origin,
        detected: false,
        transportId: id === pilotId ? transportId : null,
      };
    const hq = {
      ...createInitialHqState({ tier: "province", mode: "relocatable_extension" }),
      locationEnvironId: origin,
      locationPlanetId: "planet_01",
    };
    const board = {
      ...b,
      activeTurnPhase: "hq_transit_init",
      units: {},
      operatives,
      possessions: {
        [item]: {
          id: item,
          zone: "owned",
          ownerOperativeId: agent,
          usedThisPhaseCount: {},
          declaredInContext: null,
          confiscatedByRole: null,
        },
      },
      transports: {
        [transportId]: {
          ...b.transports[transportId]!,
          zone: "on_map",
          ownerOperativeId: pilotId,
          environId: origin,
          nonRepairable,
          damaged: false,
        },
      },
      province: {
        hq,
        hqMode: hq.mode,
        economy: { forcePointsByRole: { insurgent: 3, hegemony: 2 } },
        clock: { phase: "hq_transit_init", gameTurn: 1, playerTurnOrdinal: 1, activeRole: "insurgent", turnSlot: 1 },
      },
    } as unknown as ProvinceBoard;
    const state: GameState = { ...h.state, rng: createRngV2(73), board };
    const cells = (cols: readonly string[], value: string) =>
      Object.fromEntries(cols.flatMap((c) => [1, 2, 3, 4, 5, 6].map((d) => [c + ":" + d, value])));
    const services: HandlerServices = {
      ...h.services,
      context: {
        campaign: {
          ...h.campaign,
          units: h.campaign.units.map((u) => (u.id === "u_heg_patrol" ? { ...u, unitClass: "specialist_ambush" } : u)),
          possessions: {
            ...h.campaign.possessions,
            transports: h.campaign.possessions.transports.map((t) => ({ ...t, shields: 2 })),
            possessions: h.campaign.possessions.possessions.map((p) => ({
              ...p,
              modes: [
                {
                  id: "track",
                  label: "Track",
                  trigger: "on_search_attempt",
                  when: { kind: "environ_type_in", types: ["wild"] },
                  durability: { kind: "single_use", returnToDeck: false },
                  effects: [{ kind: "modify_stat", stat: "search", delta: 1, appliesTo: "owner", duration: "passive" }],
                },
              ],
            })),
          },
        },
        ruleset: {
          ...h.ruleset,
          config: {
            ...h.ruleset.config,
            tier: "province",
            tableOverrides: {
              detection: cells(DETECTION_COLUMNS, detection),
              operativeBreakOff: { "active:0": 6 },
              operativeCrt: cells(["0"], "0/2"),
              search: Object.fromEntries(
                HIDING_ROWS.flatMap((row) => SEARCH_COLUMNS.map((col) => [row + ":" + col, search])),
              ),
            },
          },
        },
      },
    };
    const unit: UnitState = {
      ...b.units["unit_hegemony_1"]!,
      id: "force",
      status: "on_map",
      role: "hegemony",
      templateId: "u_heg_line",
      environId: origin,
      creationOrdinal: 1,
    };
    return { state, services, unit };
  }

  function begin(s: GameState, services: HandlerServices, withdraw = false, destination = target) {
    const prompt = run(s, frame, services, enter);
    assert.equal(prompt.step.kind, "await");
    const result = run(prompt.state, frame, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "hq.initiateRelocation",
        payload: {
          relocate: true,
          destinationPlanetId: "planet_02",
          destinationEnvironId: destination,
          pilotId,
          transportId,
          attemptBreakOffOnDeparture: withdraw,
          attemptBreakOffOnArrival: withdraw,
        },
      },
    });
    assert.equal(result.step.kind, "complete");
    return result.state;
  }
  function arrive(s: GameState, services: HandlerServices) {
    const result = run(phase(s, "control_checkpoint_recheck"), frame, services, enter);
    assert.equal(result.step.kind, "complete");
    return result.state;
  }
  function search(s: GameState, services: HandlerServices, payload: Record<string, unknown>) {
    return run(phase(s, "opposing_search"), frame, services, {
      kind: "action",
      role: "hegemony",
      action: { kind: "hq.sweep", payload },
    });
  }
  const character = { mode: "character", operativeIds: [agent], environId: origin };

  oracle(26, () => {
    const { state, services } = fixture("U", 3);
    const results = [state, begin(state, services)].map((s) => {
      const next = search(s, services, character).state;
      assert.equal(counters(next).sweep, 1);
      const sampled = sampleRoutedHqExclusions(hqOf(next), next.rng, ["a", "b", "c"], {
        currentTurn: 1,
        currentPlayerTurnOrdinal: 1,
      });
      assert.equal((sampled.rng as SeededRngV2State).hqSubCounters!.exclusions, 2);
      return sampled.state.hegemonyImmutableFacts;
    });
    assert.deepEqual(results[0], results[1]);
  });

  function enemy(s: GameState, services: HandlerServices) {
    const kernel = composeProvinceKernel(services.context);
    return observe(new LocalGameHost(s, { kernel }), "hegemony");
  }
  oracle(24, () => {
    checkAllocation("insurgent");
    const { state, services } = fixture();
    const counters = privateCounters();
    const prepared = change(state, { allocators: { ...state.board!.allocators, ...counters } });
    const allocated = allocatePrivateEntityId(allocatePrivateFrameId(prepared, "insurgent").state, "insurgent", "hq").state;
    const departed = begin(allocated, services);
    assert.ok(hqOf(departed).inTransit);
    assert.deepEqual(enemy(departed, services), enemy(state, services));
  });
  oracle(29, () => {
    const { state, services } = fixture();
    const pending = begin(state, services);
    assert.ok(hqOf(pending).inTransit);
    assert.deepEqual(enemy(pending, services), enemy(state, services));
  });
  oracle(30, () => {
    const { state, services, unit } = fixture();
    const block = (s: GameState) => change(s, { units: { force: { ...unit, environId: target } } });
    const pending = begin(state, services);
    const end = arrive(block(pending), services);
    assert.equal(hqOf(end).locationEnvironId, origin);
    assert.equal(hqOf(end).inTransit, null);
    assert.equal(counters(end).courier, 1);
    assert.deepEqual(enemy(end, services), enemy(arrive(block(state), services), services));
  });
  oracle(31, () => {
    const { state, services } = fixture();
    const arrivals = [target, "env_02_spec"].map((destination) => {
      const end = arrive(begin(state, services, false, destination), services);
      assert.equal(hqOf(end).locationEnvironId, destination);
      assert.equal(counters(end).courier, 2);
      return enemy(end, services);
    });
    assert.deepEqual(arrivals[0], arrivals[1]);
  });
}

// Movement grants.
function registerJumps(model: (patch: Partial<RulesState>) => RulesState) {
  const role = "hegemony";
  const frame = { kind: "province_interplanetary_move", frameId: "province_move_1" } as const;

  const destination = { kind: "orbit", planetId: "p2" };
  const action = (kind: GameAction["kind"], payload: GameAction["payload"]) =>
    ({ kind: "action", role, action: { kind, payload } }) as const;
  const jump = (unitIds: string[], extra = {}) =>
    action("space.hyperjump", {
      mover: { kind: "military_stack", unitIds, ...extra },
      fromSystemId: "s1",
      toSystemId: "s2",
      destination,
    });

  function fixture(
    distance = 1,
    navigation = 4,
    options: {
      ids?: string[];
      die?: number;
      personal?: boolean;
      retain?: boolean;
      hazard?: number;
      entry?: string;
    } = {},
  ) {
    const ids = options.ids ?? ["a"];
    const route = {
      routeId: "in",
      externalSystemId: "outside",
      entrySystemId: "s1",
      entryJumpDistance: distance,
      entryHazardModifier: options.hazard ?? 0,
    };
    const system = (id: string, planetId: string) => ({ id, planets: [{ id: planetId }] });
    const services = {
      context: {
        campaign: {
          scenarios: [],
          galaxy: {
            systems: [
              {
                ...system("s1", "p1"),
                planets: [{ id: "p1" }, { id: "local" }],
                offMapEntryRoutes: [route],
                spaceRoutes: [
                  {
                    toSystemId: "s2",
                    jumpDistance: options.entry ? 1 : distance,
                    hazardModifier: options.entry ? 0 : (options.hazard ?? 0),
                  },
                ],
              },
              system("s2", "p2"),
            ],
          },
          units: [
            { id: "line", mobile: true, spaceCombat: navigation, spaceCapable: true, environCombat: 1 },
            {
              id: "special",
              mobile: true,
              spaceCombat: 0,
              spaceCapable: true,
              unitClass: "specialist_ambush",
              navigationRating: navigation,
            },
            { id: "ground", mobile: false, spaceCombat: 0, environCombat: 1 },
          ],
          characters: [{ id: "pilot", navigation }],
          possessions: {
            transports: [{ id: "ship", passengers: 2 }],
            possessions: [
              {
                id: "item",
                modes: ["on_detection_check", "on_activated_use"].map((trigger) => ({
                  id: trigger,
                  trigger,
                  effects: [],
                  durability: { kind: "permanent" },
                })),
              },
            ],
          },
        },
        ruleset: { config: { variantFlags: { persistInspectedMobileVisibility: options.retain }, corrections: {} } },
      },
    } as unknown as HandlerServices;
    let rng = createRngForTier("province", 1);
    for (
      let seed = 2;
      options.die && rollDieRouted(rng, 6, { legacyStream: "dice", v3Domain: "movement" }).value !== options.die;
      seed++
    ) {
      assert.ok(seed < 1000);
      rng = createRngForTier("province", seed);
    }
    const loc = {
      role,
      planetId: options.entry ? null : "p1",
      environId: null,
      movedThisSegment: false,
      orbitalStackKind: "unintercepted",
    };
    const order = {
      unitIds: ids,
      entryRouteId: "in",
      entrySystemId: "s1",
      targetSystemId: options.entry,
      destination: { kind: "orbit", planetId: options.entry === "s1" ? "p1" : "p2" },
    };
    const state = {
      rng,
      turn: 1,
      phase: "interplanetary_movement",
      board: {
        allocators: { nextGrantSeq: 1, nextFrameSeq: 2, nextEntitySeq: 1, nextEventSeq: 1, nextPromptSeq: 1 },
        units: Object.fromEntries(
          ids.map((id, i) => [
            id,
            {
              ...loc,
              id,
              templateId: id.startsWith("k") ? "special" : "line",
              creationOrdinal: i,
              revealed: false,
              status: options.entry ? "off_map_reserve" : "in_orbit",
            },
          ]),
        ),
        operatives: Object.fromEntries(
          ["pilot", "guest"].map((id) => [
            id,
            {
              ...loc,
              id,
              lane: "mission_stack",
              detected: true,
              currentMilitaryUnitId: null,
              transportId: options.personal ? "ship" : null,
            },
          ]),
        ),
        transports: { ship: { ...loc, id: "ship", zone: "in_orbit", damaged: false } },
        missionGroups: {},
        possessions: { item: { id: "item", ownerOperativeId: "guest", zone: "owned", usedThisPhaseCount: {} } },
        province: {
          clock: {
            activeRole: role,
            playerTurnOrdinal: 1,
            phase: options.personal ? "character_movement" : "interplanetary_movement",
          },
          driftStacks: {},
          driftRecoveryEligibleStackIds: [],
          economy: { pendingPurchases: options.entry ? [{ role, unitIds: ids, committedEntryOrders: [order] }] : [] },
        },
      },
    } as unknown as GameState;
    return { state, services };
  }

  oracle(10, () => {
    for (const ids of [
      ["k1", "k2"],
      ["k1", "k2", "k3"],
    ]) {
      const { state, services } = fixture(1, 3, { ids });
      const systems = services.context.campaign.galaxy.systems;
      const preview = previewHyperjump({
        systems,
        fromSystemId: "s1",
        toSystemId: "s2",
        stackNavigationRatings: ids.map(() => 3),
      });
      assert.equal(preview.kind, "exact");
      assert.equal(preview.value.effectiveNavigation, 3);
      assert.equal(preview.value.arrivalProbability.numerator, preview.value.arrivalProbability.denominator);
      for (const extra of [{ escortOperativeIds: ["pilot"] }, { escortTransportIds: ["ship"] }])
        assert.equal(move(state, frame, services, jump(ids, extra)).step.kind, "fault");
      const result = move(state, frame, services, jump(ids));
      const units = Object.fromEntries(
        ids.map((id) => [
          id,
          {
            id,
            templateId: "special",
            role: "hegemony" as const,
            unitClass: "specialist_ambush" as const,
            status: "in_orbit",
            mobile: true,
            spaceCombat: 0,
            environCombat: 1,
            environId: "",
            planetId: "p1",
            revealed: false,
          },
        ]),
      );
      const sim = model({
        units,
        encounterSystems: systems,
        unitTemplates: services.context.campaign.units,
        activeDecisionKind: "space.hyperjump",
        activeTurnRole: role,
        activeDecisionOwnerRole: role,
        viewerRole: role,
        phase: "interplanetary_movement",
      });
      const next = step(
        sim,
        { type: "space.hyperjump", data: jump(ids).action.payload },
        {
          resolve() {
            throw Error("Automatic jump consumed chance");
          },
        },
      ).state;
      for (const id of ids) {
        assert.equal(result.state.board!.units[id]!.planetId, "p2");
        assert.equal(next.units[id]?.planetId, "p2");
      }
    }
  });
  oracle(8, () => {
    for (const retain of [false, true]) {
      const { state, services } = fixture(1, 4, { retain });
      const result = move(
        {
          ...state,
          revealGrants: [
            { id: "grant_0", viewerRole: "insurgent", targetEntityId: "a", expiry: { kind: "end_of_turn", turn: 1 } },
          ],
        },
        frame,
        services,
        jump(["a"]),
      );
      assert.equal(result.state.rng, state.rng);
      assert.equal(result.state.board!.units["a"]!.planetId, "p2");
      assert.equal(result.state.board!.units["a"]!.revealed, false);
      assert.equal(result.state.events![0]!.kind, "military.hyperjump_strength_revealed");
      assert.equal(result.state.events![0]!.payload["spaceCombat"], 4);
      assert.deepEqual(
        result.state.revealGrants!.map((g) => g.expiry.kind),
        retain ? ["end_of_turn", "permanent"] : ["end_of_turn"],
      );
    }
  });
}

function missions(deck = true, role: Role = "insurgent", grouped = false, rejected = false) {
  const { campaign: source } = fixture();
  const scenario = source.scenarios[0]!;
  const members = ["weak", "strong", "other"];
  const campaign: CampaignPack = {
    ...source,
    characters: members.map((id) => ({
      ...base.characters[0]!,
      id,
      role,
      intelligence: id === "strong" ? 4 : 1,
      traits: [],
    })),
    missions: ["P", "I"].map((code) => ({
      ...base.missions.find((m) => m.code === code)!,
      role: code === "P" ? "insurgent" : role,
      locationScope: "environ",
      availableTiers: ["province"],
      assignPrerequisites:
        code === "P" ? [{ kind: "possession_deck_nonempty" }, { kind: "actor_min_stat", stat: "intelligence", min: 3 }] : [],
    })),
  };
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 27 });
  const phase = "active_missions";
  const board = initial.board;
  const province = board.province;
  const operatives = Object.fromEntries(
    members
      .filter((id) => grouped || id !== "weak")
      .map((id) => [
        id,
        {
          id,
          role,
          lane: "mission_stack",
          environId: id === "other" ? "home_b" : "home_e",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        } as const,
      ]),
  );
  const state: GameState = {
    ...initial,
    phase,
    activeTurnRole: role,
    frameStack: [],
    board: {
      ...board,
      operatives,
      activeTurnPhase: phase,
      possessions: deck
        ? Object.fromEntries(
            campaign.possessions.possessions.map(({ id }) => [
              id,
              {
                id,
                zone: "deck" as const,
                ownerOperativeId: null,
                confiscatedByRole: null,
                usedThisPhaseCount: {},
                declaredInContext: null,
              },
            ]),
          )
        : {},
      ...(rejected && { rejectedMissionCodesByEnviron: { home_e: ["P" as const] } }),
      province: {
        ...province,
        hq: { ...province.hq, locationPlanetId: "home", locationEnvironId: "home_e" },
        clock: {
          ...province.clock,
          phase,
          strategicStage: "player_turn",
          activeRole: role,
          segment: role === "insurgent" ? "insurgent_turn" : "hegemony_turn",
          turnSlot: role === "insurgent" ? 1 : 2,
          playerTurnOrdinal: role === "insurgent" ? 1 : 2,
        },
      },
    },
  };
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const host = new LocalGameHost(state, { kernel });
  assert.deepEqual(host.bootstrap(), { ok: true });
  const wire = () => host.getWireDecisionRequest(role)!;
  assert.equal(wire()?.kind, "missions.chooseEnviron");
  const choose = (environId = "home_e") => {
    submit(host, { environId }, role);
    assert.equal(wire()?.kind, "missions.assign");
    assert.equal(wire().context["environId"], environId);
  };
  const obs = () => host.getObservedStateV2(role);
  const rules = publicRules(host, role);
  const space = () => buildLegalActionSpace(obs(), rules);
  const sim = () => determinize(obs(), rules, {}, rng);
  const legal = (payload: Record<string, unknown>) => {
    const view = host.getRoleView(role).observed;
    const prompt = view.visiblePrompts![0]!;
    return kernel.intents.validateIntent(view, prompt, { kind: prompt.kind, payload }, rules.catalog).valid;
  };
  return { host, wire, obs, choose, rules, space, sim, legal, campaign, kernel };
}
function assignment(missionCode = "P", memberIds = ["strong"], environId = "home_e") {
  return { assignments: [{ missionCode, memberIds, environId }] };
}
oracle(11, () => {
  const worlds = [false, true].map((deck) => {
    const m = missions(deck, "hegemony");
    m.choose();
    assert.equal("possessionDeckNonEmpty" in m.wire().context, false);
    const before = observe(m.host, "hegemony");
    const { decisionToken, ...request } = m.wire();
    m.host.importScv3Save(m.host.exportScv3Save(header));
    assert.notEqual(m.wire().decisionToken, decisionToken);
    assert.deepEqual(m.obs(), before[1]);
    return [before, request, m.host.getRoleView("hegemony").observed];
  });
  assert.deepEqual(worlds[0], worlds[1]);
});
function checkPlan(m: ReturnType<typeof missions>, data: ReturnType<typeof assignment>, expected: boolean) {
  const model = m.space().contains({ type: "missions.assign", data });
  assert.deepEqual({ legal: m.legal(data), model }, { legal: expected, model: expected }, JSON.stringify(m.wire().context));
}
oracle(12, () => {
  const m = missions();
  m.choose();
  checkPlan(m, assignment(), true);
  submit(m.host, assignment());
});
oracle(13, () => {
  const m = missions();
  m.choose();
  const data = assignment("I", ["other"], "home_b");
  checkPlan(m, data, false);
  const before = m.host.getStateHash();
  assert.equal(
    m.host.submitSessionDecision("insurgent", {
      decisionToken: m.wire().decisionToken,
      action: { kind: "missions.assign", payload: data },
    }).ok,
    false,
  );
  assert.equal(m.host.getStateHash(), before);
});
oracle(14, () => {
  const m = missions(false);
  m.choose();
  checkPlan(m, assignment(), false);
  checkPlan(m, assignment("I"), true);
});
oracle(15, () => {
  for (const id of ["home_e", "home_b"]) {
    const m = missions();
    m.choose(id);
    checkPlan(m, assignment("P", [id === "home_e" ? "strong" : "other"], id), id === "home_e");
  }
});
function assertNext(m: ReturnType<typeof missions>) {
  assert.equal(m.wire()?.kind, "missions.assign");
  assert.equal(m.wire().context["environId"], "home_b");
  const selection = m.sim().province?.missionSelectionContinuation;
  assert.equal(selection?.selectedEnvironId, "home_b");
  assert.ok(selection.completedEnvironIds?.includes("home_e"));
  checkPlan(m, assignment("I", ["other"], "home_b"), true);
  checkPlan(m, assignment("I"), false);
}
oracle(16, () => {
  const m = missions();
  m.choose();
  submit(m.host, assignment("I"));
  assert.equal(m.wire()?.kind, "missions.drawOrStop");
  for (let i = 0; i < 6 && m.wire()?.kind === "missions.drawOrStop"; i++)
    submit(m.host, { decision: m.wire().context["canStopEarly"] ? "stop" : "draw" });
  assertNext(m);
});
oracle(17, () => {
  const m = missions();
  m.choose();
  submit(m.host, { pass: true });
  assertNext(m);
});
oracle(18, () => {
  const m = missions(true, "insurgent", false, true);
  m.choose();
  assert.deepEqual(m.wire().context["excludedMissionCodes"], ["P"]);
  checkPlan(m, assignment(), false);
  checkPlan(m, assignment("I"), true);
  const space = buildLegalActionSpace(
    {
      ...m.obs(),
      activeDecisionKind: "missions.chooseEnviron",
      missionSelectionContinuation: {
        stage: "resolve_existing",
        remainingEnvironIds: ["home_b"],
      },
    },
    m.rules,
  );
  assert.ok(space.contains({ type: "missions.chooseEnviron", data: { environId: "home_b" } }));
  assert.ok(!space.contains({ type: "missions.chooseEnviron", data: { environId: "home_e" } }));
  assert.ok(!space.contains({ type: "missions.chooseEnviron", data: { pass: true } }));
  const sim = m.sim();
  const selected = "home_b";
  const area = sim.environs[selected]!;
  const existing: RulesState = {
    ...sim,
    activeDecisionKind: "missions.chooseEnviron",
    province: {
      ...sim.province!,
      missionSelectionContinuation: { stage: "resolve_existing", remainingEnvironIds: [selected] },
    },
    environs: {
      ...sim.environs,
      [selected]: {
        ...area,
        missionGroups: [
          {
            id: "g",
            role: "insurgent",
            missionCode: "I",
            memberIds: ["other"],
            environId: selected,
            isCamp: false,
            accumulatedLetters: 0,
            aborted: false,
          },
        ],
      },
    },
  };
  const result = step(
    existing,
    { type: "missions.chooseEnviron", data: { environId: selected } },
    EnumeratingChanceSource.withFixedChoices([]),
  ).state;
  assert.equal(result.activeDecisionKind, "missions.drawOrStop");
  assert.equal(result.missionDraw?.environId, selected);
});
oracle(19, () => {
  const m = missions(true, "insurgent", true);
  m.choose();
  const sim = m.sim();
  assert.equal(sim.operativeStatsById?.["strong"]?.intelligence, 4);
  assert.equal(sim.operativeStatsById?.["weak"]?.intelligence, 1);
  const preview = previewMissionSummary(m.host.getRoleView("insurgent").observed, m.rules.catalog, {
    missionCode: "P",
    environId: "home_e",
    memberIds: ["strong"],
  });
  assert.equal(preview.kind, "exact");
  checkPlan(m, assignment("P", ["weak"]), false);
  checkPlan(m, assignment(), true);
  submit(m.host, assignment());
});
oracle(20, () => {
  const m = missions();
  const view = m.host.getObservedStateV2("hegemony");
  assert.equal(view.missionSelectionContinuation, undefined);
  for (const kind of ["actor_min_stat", "group_any_min_stat", "enemy_leader_with_military"] as const) {
    const condition =
      kind === "enemy_leader_with_military"
        ? { kind, scope: "environ" as const }
        : kind === "actor_min_stat"
          ? { kind, stat: "intelligence" as const, min: 3 }
          : { kind, stat: "intelligence" as const, min: 3, useEffective: true };
    assert.equal(evaluateObservedCondition(condition, { role: view.viewerRole }), "unknown");
  }
});
oracle(33, () => {
  const m = missions();
  m.choose();
  submit(m.host, assignment("I"));
  const owner = m.obs(),
    other = m.host.getObservedStateV2("hegemony");
  assert.ok(owner.missionDraw);
  assert.ok(owner.missionSelectionContinuation);
  assert.equal(other.missionSelectionContinuation, undefined);
  const { environId, drawCount, drawLimit } = owner.missionDraw;
  assert.deepEqual(other.missionDraw, { environId, drawCount, drawLimit });
  assert.deepEqual(other.missionEventHistory, []);
});

function blockade(role: Role, intercepted: boolean) {
  const mover = {
    role,
    status: "in_orbit",
    orbitalStackKind: "unintercepted",
    template: { mobile: true, environCombat: 3 },
  };
  const units = ["left", "right"].map((id) => ({ ...mover, id }));
  const orders = ["right", "left"];
  const results = (["ground", "specialist_ambush"] as const).map((unitClass) => {
    const forces = [
      ...units,
      {
        ...mover,
        id: "enemy",
        role: roles.find((r) => r !== role)!,
        orbitalStackKind: intercepted ? "interception" : "unintercepted",
        template: { ...mover.template, unitClass },
      },
    ];
    if (intercepted) assert.equal(classifyOrbitalLanding(forces, role, false).publicEnemyBlockCandidateCount, 0);
    const { availableBlockers, ...visible } = classifyOrbitalLanding(forces, role, intercepted);
    assert.equal(visible.requiresPriorityOrder, true);
    assert.equal(visible.publicEnemyBlockCandidateCount, 1);
    const input = {
      planetId: "home",
      targetEnvironId: "home_e",
      landingUnitIds: visible.eligibleMovingOrbitalUnits,
      opposingOrbitalBlockerCount: availableBlockers,
    };
    assert.equal(resolveOrbitalLandingBlockade({ ...input, landingPriorityOrder: ["left"] }).ok, false);
    const result = resolveOrbitalLandingBlockade({ ...input, landingPriorityOrder: orders });
    assert.ok(result.ok);
    assert.deepEqual(result.landedUnitIds, unitClass === "ground" ? ["right"] : orders);
    return visible;
  });
  assert.deepEqual(results[0], results[1]);
}
oracle(4, () => blockade("insurgent", false));
oracle(5, () => blockade("hegemony", false));
oracle(6, () => {
  for (const role of roles) blockade(role, true);
});

oracle(64, () => {
  const options = { tier: "province", role: "insurgent" } as const;
  const defender = {
    id: "strong",
    wounds: 0,
    statModifiers: [],
    characterDef: {
      ...base.characters[0]!,
      intelligence: 4,
      traits: [
        {
          id: "conditional",
          label: "Conditional",
          trigger: "passive",
          boostable: false,
          when: { kind: "possession_deck_nonempty" },
          effects: [{ kind: "modify_stat", stat: "intelligence", delta: 2, appliesTo: "owner", duration: "passive" }],
        },
      ],
    },
  } as const;
  const m = missions();
  const { observed, catalog } = m.host.getRoleView("insurgent");
  const round = previewOperativeCombatRound(
    observed,
    {
      ...catalog,
      characters: catalog.characters.map((c) => (c.id === "strong" ? { ...defender.characterDef, id: c.id, combat: 2 } : c)),
      creatures: [
        {
          id: "c",
          name: "Creature",
          combat: 8,
          endurance: 9,
          attackStat: "combat",
          combatMode: "hand_to_hand",
          strengthReducedByGroupStat: "intelligence",
          breakOff: "normal",
        },
      ],
    },
    {
      environId: "home_e",
      activeDefenderIds: ["strong"],
      source: "creature",
      creatureId: "c",
      mode: "hand_to_hand",
      objective: "kill",
      round: 1,
    },
  );
  assert.equal(round.kind, "bounded");
  assert.notEqual(round.lower.breakdown.finalColumnOrTarget, round.upper.breakdown.finalColumnOrTarget);
  const estimate = resolveCreatureMaxGroupStat("intelligence", [defender], options);
  assert.deepEqual(estimate, { exact: false, minStat: 4, maxStat: 6, reason: "hidden_trait_condition" });
  for (const possessionDeckNonempty of [false, true])
    assert.deepEqual(
      resolveCreatureMaxGroupStat("intelligence", [defender], { ...options, conditionContext: { possessionDeckNonempty } }),
      { exact: true, maxStat: possessionDeckNonempty ? 6 : 4 },
    );
});
oracle(73, async () => {
  const [host] = twins();
  for (const role of roles) {
    const obs = host.getObservedStateV2(role);
    const runtime = createWorkerAiRuntime();
    const init = {
      type: "init",
      requestId: "init",
      agentKind: "aggressive_random_v2",
      agentSeed: "seed",
      profile: resolveProvinceAiProfileConfig("standard", "balanced"),
      publicRules: publicRules(host, role),
      roleSetup: { role, campaignId: obs.campaignId, scenarioId: obs.scenarioId, initialObserved: obs },
    } as const;
    const copy = JSON.parse(JSON.stringify(init)) as typeof init;
    assert.deepEqual(copy.roleSetup.initialObserved, obs);
    assert.equal((await handleAiWorkerMessage(runtime, copy)).type, "ok");
    const batch = host.getObservationBatch(role, 0);
    const wire = JSON.parse(JSON.stringify(batch)) as typeof batch;
    assert.deepEqual(wire.snapshot, obs);
    assert.equal((await handleAiWorkerMessage(runtime, { type: "observe", requestId: "next", batch: wire })).type, "ok");
  }
});
async function choices(host: LocalGameHost, role: Role) {
  const observed = host.getObservedStateV2(role);
  const profile = resolveProvinceAiProfileConfig("standard", "balanced");
  const rules = publicRules(host, role);
  const kind = role === "hegemony" ? "hq.sweep" : "missions.chooseEnviron";
  const legalActions = createCandidateLegalActionSpace([
    { type: kind, data: { pass: true } },
    ...observed.planets.flatMap((p) =>
      p.environs.map((e) => ({
        type: kind,
        data: { environId: e.id, ...(role === "hegemony" ? { mode: "military" } : {}) },
      })),
    ),
  ]);
  const actions = [];
  for (let i = 0; i < 8; i++) {
    const agentSeed = "paired_" + i;
    const agent = new ProvinceHeuristicAgentV2({ role, agentSeed, difficulty: "standard", personality: "balanced" });
    agent.init(
      rules,
      { role, campaignId: observed.campaignId, scenarioId: observed.scenarioId, initialObserved: observed },
      profile,
    );
    const result = await agent.decide(
      { promptOrdinal: 1, kind, context: {}, legalActions, observed, deadlinePhase: observed.phase },
      createDecisionContext(agentSeed, observed.obsSeq, 1, profile.budget),
    );
    assert.ok(legalActions.contains(result.action));
    actions.push(result.action);
  }
  return actions;
}
oracle(56, async () => {
  const [a, b] = twins();
  assert.deepEqual(await choices(a, "hegemony"), await choices(b, "hegemony"));
});

oracle(38, () => {
  const { initial, campaign, kernel } = fixture();
  const units = roles.map(
    (role, i) =>
      ({
        role,
        id: "unit_" + (i + 1),
        templateId: "fleet_" + i,
        status: "in_orbit",
        planetId: "home",
        orbitalStackKind: "unintercepted",
        environId: null,
        originEnvironId: null,
        creationOrdinal: i + 1,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
      }) as const,
  );
  const services = {
    ...createWs3aTestHarness().services,
    context: {
      ...kernel.context,
      campaign: {
        ...campaign,
        units: units.map(
          (u) =>
            ({
              id: u.templateId,
              role: u.role,
              name: "Fleet",
              category: "line",
              unitClass: "space",
              hiddenStrength: true,
              mobile: true,
              spaceCombat: 3,
              environCombat: 1,
              canInterceptInOrbit: true,
              forcePointCost: 1,
              availableTiers: ["province"],
            }) as const,
        ),
      },
    },
  };
  const state = { ...initial, board: { ...initial.board, units: Object.fromEntries(units.map((u) => [u.id, u])) } };
  const offer = handleProvinceOrbitalInterceptFrame(
    state,
    { kind: "province_orbital_intercept", frameId: "frame_1" },
    services,
    { kind: "enter" },
  );
  assert.ok(
    offer.step.kind === "await" &&
      offer.step.decision.mode === "single" &&
      offer.step.frame.kind === "province_orbital_intercept",
  );
  const { prompt } = offer.step.decision;
  const frame = offer.step.frame;
  assert.equal(prompt.kind, "space.interceptStationary");
  const table = new EphemeralHandleTable(prompt.role);
  const scope = String(prompt.context["targetStackId"]);
  const targetStackId = table.toAlias("scope", scope);
  const action = resolveAliasedActionFields(
    table,
    { targetStackId, planetId: "home", interceptorUnitIds: prompt.context["eligibleUnitIds"] },
    [{ path: "targetStackId", expectedKinds: "scope" }],
  );
  assert.ok(action.ok);
  const dispatch = (payload: Record<string, unknown>) =>
    handleProvinceOrbitalInterceptFrame(offer.state, frame, services, {
      kind: "action",
      role: prompt.role,
      action: { kind: prompt.kind, payload },
    });
  assert.equal(dispatch(action.aliasedAction).step.kind, "fault");
  const committed = dispatch(action.canonicalAction);
  assert.equal(committed.step.kind, "continue");
  for (const u of units) assert.equal(committed.state.board!.units[u.id]?.orbitalStackKind, "interception");
  for (const role of roles) {
    const table = new EphemeralHandleTable(role);
    const raw = formatStationaryInterceptScopeRawId(1, role === "insurgent" ? 1 : 0, 0);
    const alias = table.toAlias("scope", raw);
    const resolve = (targetStackId: string) =>
      resolveAliasedActionFields(table, { kind: "space.interceptStationary", payload: { targetStackId } }, [
        { path: "payload.targetStackId", expectedKinds: "scope" },
      ]);
    const result = resolve(alias);
    assert.ok(result.ok);
    assert.equal(result.aliasedAction.payload.targetStackId, alias);
    assert.equal(result.canonicalAction.payload.targetStackId, raw);
    for (const invalid of [raw, "vh_t_999", table.toAlias("unit", "unit_1")]) assert.equal(resolve(invalid).ok, false);
  }
});

{
  const fixed = EnumeratingChanceSource.withFixedChoices;
  const neverRoll: ChanceSource = {
    resolve() {
      throw Error("unexpected roll");
    },
  };
  const flags = DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags;
  const creature: CreatureDef = {
    id: "c",
    name: "C",
    combat: 2,
    endurance: 50,
    attackStat: "combat",
    combatMode: "hand_to_hand",
    breakOff: "normal",
  };
  const op: RulesEnvironState["operatives"][number] = {
    id: "op",
    role: "insurgent",
    environId: "e",
    lane: "mission_stack",
    wounds: 0,
    detected: false,
    actedThisTurn: false,
    disabledThisPhase: false,
    ownedPossessionIds: ["item"],
    possessionCount: 1,
    transportId: null,
    guardedById: null,
  };
  const group: RulesEnvironState["missionGroups"][number] = {
    id: "g",
    role: op.role,
    environId: "e",
    missionCode: "E",
    isCamp: false,
    accumulatedLetters: 1,
    aborted: false,
    memberIds: ["op"],
  };
  const env: RulesEnvironState = {
    id: "e",
    planetId: "p",
    unitIds: [],
    operatives: [op],
    missionGroups: [group],
    hasInsurgentCamp: false,
    reactionStatus: "available",
    environType: "urban",
    size: 4,
  };
  const planet: RulesState["planets"][string] = {
    id: "p",
    environIds: ["e"],
    loyalty: 0,
    actualController: "hegemony",
    controlState: "hegemony_controlled",
    pdbStatus: "down",
    pdbLevel: 1,
    coupMarker: false,
    popularSurgeEnvironId: null,
  };
  const province: NonNullable<RulesState["province"]> = {
    clock: {
      turnSlot: 1,
      playerTurnOrdinal: 1,
      strategicStage: "player_turn",
      phase: "active_missions",
      segment: "missions",
      activeRole: op.role,
    },
    orbits: {},
    sovereigns: [],
    driftStacks: [],
    itemRespondOptOutsByRole: { insurgent: ["combat:round_gt_1"] },
  };
  const ctx = { source: "creature", creatureId: "c", environId: "e", defenderIds: ["op"], round: 1, groupId: "g" };
  const stats = { combat: 2, intelligence: 2, endurance: 50 };
  function model(patch: Partial<RulesState> = {}): RulesState {
    return {
      tier: "province",
      activeTurnRole: op.role,
      viewerRole: op.role,
      activeDecisionOwnerRole: op.role,
      turn: 1,
      phase: "active_missions",
      obsSeq: 1,
      province,
      variantFlags: flags,
      operativeStatsById: { op: stats },
      operativeCombatContext: ctx,
      creatures: [creature],
      units: {},
      environs: { e: env },
      planets: { p: planet },
      ...patch,
    } as RulesState;
  }
  function fight(state: RulesState, chance: ChanceSource = fixed([]), data = {}) {
    return stepOperativeCombat(state, { type: "opcombat.posture", data }, chance, step).state;
  }
  function effects(state: RulesState, list: Effect[], chance: ChanceSource = neverRoll) {
    return applyMissionEffects(state, state.environs["e"]!, group, list, chance, [], step);
  }
  function unit(id: string, creationOrdinal: number, templateId = "m"): RulesUnitState {
    return {
      id,
      templateId,
      creationOrdinal,
      role: "hegemony",
      environId: "e",
      mobile: false,
      revealed: true,
      environCombat: 1,
    };
  }
  function forces() {
    const base: UnitTemplateDef = {
      id: "m",
      name: "Unit",
      role: "hegemony",
      category: "militia",
      hiddenStrength: false,
      forcePointCost: 1,
      availableTiers: ["province"],
      mobile: false,
      environCombat: 1,
      spaceCombat: 0,
    };
    const units = [unit("a", 3), unit("z", 1), unit("b", 2), unit("line", 4, "l")];
    return model({
      units: Object.fromEntries(units.map((u) => [u.id, u])),
      environs: { e: { ...env, unitIds: units.map((u) => u.id) } },
      province: { ...province, unitPoolRemaining: { m: 0, l: 0, g: 1 } },
      unitTemplates: [
        base,
        { ...base, id: "l", category: "line" },
        {
          ...base,
          id: "g",
          role: "insurgent",
          category: "insurgent_garrison",
          unitClass: "garrison",
          recruitmentSources: ["local_rebellion"],
        },
      ],
    });
  }
  oracle(46, () => {
    const effect: Effect = { kind: "found_attack", attackers: "squad" };
    const base = forces();
    const state = { ...base, variantFlags: { ...flags, unitDependentSquadGeneration: true } };
    const paths = new EnumeratingChanceSource().enumerateBranches((chance) => effects(state, [effect], chance));
    assert.deepEqual(
      paths.map((p) => p.result.operativeCombatContext?.["attackerIds"]),
      [["z"], ["b"], ["a"], ["line"]],
    );

    for (const path of paths) {
      const state = missions().host.getStateSnapshot();
      const prompt = projectPrompts(
        {
          ...state,
          activeDecisionWindow: {
            mode: "single",
            prompt: {
              promptId: "prm_1",
              role: "insurgent",
              kind: "opcombat.engage",
              context: { ...path.result.operativeCombatContext, source: "squad" },
            },
          },
        },
        "insurgent",
      ).visiblePrompts[0]!;
      assert.equal(prompt.context["source"], "squad");
      assert.ok(!("attackerIds" in prompt.context));
    }
    const empty = effects(
      {
        ...state,
        operativeCombatContext: null,
        units: Object.fromEntries(Object.values(state.units).map((u) => [u.id, { ...u, unitClass: "specialist_ambush" }])),
      },
      [effect],
    );
    assert.equal(empty.operativeCombatContext, null);
  });

  oracle(47, () => {
    const m = missions();
    const { observed, catalog } = m.host.getRoleView("insurgent");
    const characters = m.campaign.characters.map((c) => ({ ...c, combat: 2, endurance: 50 }));
    for (const attackDicePerRound of [1, 2] as const)
      for (const defendersCanFightBack of [false, true])
        for (const self of [false, true]) {
          const def = { ...creature, attackDicePerRound, defendersCanFightBack, ...(self && { selfWoundColumn: 0 }) };
          const state = model({ creatures: [def] });
          const paths = new EnumeratingChanceSource().enumerateBranches((chance) => {
            const result = fight(state, chance);
            return [result.environs["e"]!.operatives[0]!.wounds, Number(result.operativeCombatContext?.["creatureWounds"])];
          });
          const dice = attackDicePerRound + Number(defendersCanFightBack) + Number(self);
          assert.equal(paths.length, 6 ** dice);
          for (const { choices, result, probability } of paths) {
            const cell = (i: number, column = 4) => lookupOperativeCrtCell(column, choices[i]! + 1);
            assert.deepEqual(result, [
              cell(0).defenderWounds + (attackDicePerRound === 2 ? cell(1).defenderWounds : 0),
              (defendersCanFightBack ? cell(attackDicePerRound).attackerWounds : 0) +
                (self ? cell(dice - 1, 0).attackerWounds : 0),
            ]);
            assert.ok(Math.abs(probability * paths.length - 1) < 1e-12);
          }
          const preview = previewOperativeCombatRound(
            observed,
            { ...catalog, characters, creatures: [def] },
            {
              environId: "home_e",
              activeDefenderIds: ["strong"],
              source: "creature",
              creatureId: "c",
              mode: "hand_to_hand",
              objective: "kill",
              round: 1,
            },
          );
          assert.equal(preview.kind, "exact");
          const range = (i: number) => {
            const values = paths.map((p) => p.result[i]!);
            return [Math.min(...values), Math.max(...values)];
          };
          assert.deepEqual(preview.value.defenderWoundRange, range(0));
          assert.deepEqual(preview.value.attackerWoundRange, range(1));
          const harness = createWs3aTestHarness();
          const services = {
            ...harness.services,
            context: {
              ...m.kernel.context,
              campaign: { ...m.campaign, characters, galaxy: { ...m.campaign.galaxy, creatures: [def] } },
            },
          };
          const original = m.host.getStateSnapshot();
          const actual = handleOperativeCombatFrame(
            original,
            {
              kind: "operative_combat",
              frameId: "oc_1",
              source: "creature",
              environId: "home_e",
              attackerRole: null,
              defenderRole: "insurgent",
              attackerIds: [],
              defenderIds: ["strong"],
              activeDefenderIds: ["strong"],
              inactiveDefenderIds: [],
              round: 1,
              weaponMode: "hand_to_hand",
              objective: "kill",
              posture: { breakOffAttempt: "none" },
              modifiers: { creatureId: "c" },
              rolls: null,
              pendingWoundAllocations: {},
              combatCaptiveIds: [],
              returnStage: "resolve_round",
            },
            services,
            { kind: "enter" },
          );
          let random = original.rng;
          const faces = Array.from({ length: dice }, () => {
            const roll = rollDieRouted(random, 6, { legacyStream: "dice", v3Domain: "combat" });
            random = roll.next;
            return roll.value - 1;
          });
          assert.deepEqual(actual.state.rng, random);
          const expected = paths.find((p) => p.choices.every((v, i) => v === faces[i]))!.result;
          assert.equal(actual.state.board!.operatives["strong"]!.wounds, expected[0]);
          assert.ok(actual.step.kind === "continue" && actual.step.frame.kind === "operative_combat");
          assert.equal(actual.step.frame.modifiers["creatureWounds"], expected[1]);
        }
  });
}

function verifyCargo(transit: boolean) {
  const results = roles.map((role) => {
    const viewer = roles.find((r) => r !== role)!;
    const { initial, kernel } = fixture();
    const carrier: UnitState = {
      id: "unit_1",
      role,
      templateId: "carrier",
      environId: null,
      planetId: transit ? null : "home",
      status: transit ? "in_transit" : "in_orbit",
      originEnvironId: null,
      movedThisSegment: false,
      reactedThisSegment: false,
      revealed: false,
      creationOrdinal: 1,
    };
    const load: UnitState = {
      ...carrier,
      id: "unit_2",
      templateId: "cargo",
      status: "loaded_cargo",
      carrierUnitId: carrier.id,
      creationOrdinal: 2,
      planetId: null,
    };
    const state: GameState = {
      ...initial,
      board: {
        ...initial.board,
        units: { unit_1: carrier, unit_2: load },
        allocators: { ...initial.board.allocators, nextEntitySeq: 3 },
        province: { ...initial.board.province, cargoByCarrier: { unit_1: ["unit_2"] } },
      },
      ...(transit && {
        frameStack: [
          {
            kind: "defense_fire",
            frameId: "fire_1",
            attackerRole: viewer,
            targetRole: role,
            planetId: "home",
            destinationEnvironId: "home_e",
            frozenCohortUnitIds: ["unit_1"],
            frozenProfile: {},
            rolledUnitLosses: null,
            returnBaseDamage: null,
            destinationSurvivorsHandled: false,
          },
        ],
        activeDecisionWindow: {
          mode: "single",
          prompt: { kind: "base.fire", promptId: "prm_1", role: viewer, context: { planetId: "home" } },
        },
      }),
    };
    const template = {
      name: "Unit",
      role,
      category: "line",
      environCombat: 1,
      forcePointCost: 1,
      availableTiers: ["province"],
    } as const;
    const catalog = publicRules(new LocalGameHost(initial, { kernel }), viewer).catalog;
    const host = new LocalGameHost(state, {
      catalog: {
        ...catalog,
        units: [
          { ...template, id: "carrier", spaceCombat: 2, spaceCapable: true, transportCapacity: 1, mobile: true, hiddenStrength: true },
          { ...template, id: "cargo", spaceCombat: 0, mobile: false, hiddenStrength: false },
        ],
      },
    });
    const obs = host.getObservedStateV2(viewer);
    if (transit) {
      assert.equal(obs.transit?.cohortCount, 1);
      assert.ok(!obs.transit.units?.length);
      return obs.transit.cargoGroups;
    }
    const stack = obs.orbits!["home"]!.military.find((u) => u.kind === "concealed_stack")!;
    const visibleLoad = obs.orbits!["home"]!.military.find((u) => u.kind === "revealed_unit");
    assert.equal(visibleLoad?.templateId, "cargo");
    assert.equal(visibleLoad.status, "loaded_cargo");
    assert.equal(stack.count, 1);
    assert.match(stack.handle, /^vh_s_/);
    assert.deepEqual(host.getObservedStateV2(viewer).orbits, obs.orbits);
    return stack.cargoGroups;
  });
  for (const groups of results) {
    assert.equal(groups?.length, 1, "A concealed carrier must expose its visible cargo group");
    assert.match(groups[0]!.carrierHandle, /^vh_c_/);
    assert.equal(groups[0]!.cargoUnitIds.length, 1);
    assert.match(groups[0]!.cargoUnitIds[0]!, /^vh_u_/);
  }
  assert.deepEqual(results[0], results[1]);
}
