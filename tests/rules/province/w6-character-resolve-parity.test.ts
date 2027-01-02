import assert from "node:assert/strict";
import test from "node:test";
import type { ObservedState, VisiblePrompt } from "../../../engine/core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { determinize } from "../../../engine/rules/forward-model/determinize.js";
import { buildLegalActionSpace } from "../../../engine/rules/forward-model/legal-space.js";
import { step } from "../../../engine/rules/forward-model/step.js";
import type { AgentRng, ObservedStateV2, PublicRules } from "../../../engine/rules/forward-model/types.js";
import { listBoardingCandidates } from "../../../engine/rules/legal/boarding.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import { evaluateObservedCondition } from "../../../engine/rules/legal/mission-prerequisites.js";
import { checkRawCatalogCharacterLookups } from "../../../scripts/check-boundaries.js";

test("rules have no raw character lookups", () => {
  assert.deepEqual(checkRawCatalogCharacterLookups(process.cwd()).filter(v => v.file.startsWith("engine/rules/")), []);
});

const rng: AgentRng = { nextInt: () => 0, nextU32: () => 0, nextFloat: () => 0, fork: () => rng };
const role = "insurgent";
const ruleset = { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, tier: "province", hqMode: "disabled" };
const definition = { id: "tpl_1", role, name: "Pilot", navigation: 3, leadership: 2, spaceLeadership: 1,
  combat: 4, endurance: 5, diplomacy: 1, intelligence: 2 };
const condition = { kind: "actor_min_stat", stat: "combat", min: 4 } as const;

function outcomes(substitute: boolean) {
  const id = substitute ? "sub_tpl_1" : definition.id;
  const op = { id, role, lane: "mission_stack", environId: "e", wounds: 0, disabledThisPhase: false,
    actedThisTurn: false, detected: false, transportId: "ship", ownedPossessionIds: [], possessionCount: 0,
    guardedById: null, ...(substitute && { characterDefId: definition.id, isSubstitute: true }) };
  const area = { id: "e", planetId: "p", size: 4, environType: "urban", military: [], operatives: [op],
    missionGroups: [], hasInsurgentCamp: false, reactionStatus: "available" };
  const planet = { id: "p", actualController: role, controlState: "insurgent_controlled", loyalty: -1,
    pdbLevel: 1, pdbStatus: "down", environs: [area] };
  const rules = { ruleset, catalog: { ruleset, units: [], factions: [], possessions: [],
    systems: [{ id: "s", planets: [planet], spaceRoutes: [{ toSystemId: "t", jumpDistance: 1 }] },
      { id: "t", planets: [{ id: "q", environs: [] }] }],
    characters: substitute ? [] : [definition], substituteTemplates: substitute ? [definition] : [],
    transports: [{ id: "ship", passengers: 2, maneuver: 1 }],
    missions: [{ code: "D", role, availableTiers: ["province"], assignPrerequisites: [condition] }] }
  } as unknown as PublicRules;
  const { catalog } = rules;
  const obs = { viewerRole: role, activeTurnRole: role, tier: "province", phase: "active_missions", turn: 1,
    turnSlot: 1, playerTurnOrdinal: 1, obsSeq: 1, deckSummary: null, waitingOn: [], hasActiveDecision: false, terminalOutcome: null, planets: [planet],
    hq: { mode: "disabled", immutableFacts: [] }, orbits: {}, driftStacks: [], sovereigns: [],
    intelObjective: { insurgent: false, hegemony: false } } as unknown as ObservedStateV2;
  const view = obs as unknown as ObservedState;
  const prompt = (kind: VisiblePrompt["kind"]): VisiblePrompt => ({ kind, role, promptId: "choice", context: { environId: "e" } });
  const kernel = createIntentKernel();
  const jump = { fromSystemId: "s", toSystemId: "t", destination: { kind: "orbit", planetId: "q" },
    mover: { kind: "personal_transport", pilotId: id, transportId: "ship", passengerIds: [] } };
  const assignment = { environId: "e", missionCode: "D", memberIds: [id] } as const;
  const p = view.planets![0]!;
  const sim = determinize(obs, rules, {}, rng);
  const next = step(sim, { type: "space.nameLeader", data: { leaderId: id } },
    { resolve() { throw Error("unexpected roll"); } }).state;
  return {
    boarding: listBoardingCandidates(view, catalog, prompt("ops.move"), id).map(c => [c.name, c.seats]),
    leader: kernel.validateIntent(view, prompt("combat.nameLeader"),
      { kind: "combat.nameLeader", payload: { leaderId: id } }, catalog).valid,
    mission: evaluateObservedCondition(condition, view, catalog, p, p.environs[0]!, { ...assignment, role, isCamp: false }),
    flight: kernel.validateIntent(view, prompt("space.hyperjump"), { kind: "space.hyperjump", payload: jump }, catalog).valid,
    simulatedFlight: buildLegalActionSpace(obs, rules, prompt("space.hyperjump")).contains({ type: "space.hyperjump", data: jump }),
    simulatedMission: buildLegalActionSpace(obs, rules, prompt("missions.assign")).contains({
      type: "missions.assign", data: { assignments: [assignment] } }),
    navigation: sim.pilotNavigationById[id], leadership: sim.operativeStatsById?.[id]?.leadership,
    combat: sim.operativeStatsById?.[id]?.combat, spaceLeadership: next.leaderContext?.["attackerLeadership"],
  };
}

test("Province substitutes and named operatives have identical legal and simulated capabilities", () => {
  const named = outcomes(false);
  assert.deepEqual(named, { boarding: [["Pilot", 1]], leader: true, mission: true, flight: true,
    simulatedFlight: true, simulatedMission: true, navigation: 3, leadership: 2, combat: 4, spaceLeadership: 1 });
  assert.deepEqual(outcomes(true), named);
});
