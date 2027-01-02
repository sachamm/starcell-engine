import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, ScenarioDef, UnitTemplateDef, VictoryConditionAstDef } from "../../../engine/core/campaign.js";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../engine/core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import type { ObservedStateV2 } from "../../../engine/core/observation.js";
import { runScheduler } from "../../../engine/core/scheduler/runner.js";
import type { GameState } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import type { FrameStepInput, HandlerServices } from "../../../engine/rules/contracts.js";
import { buildLegalActionSpace } from "../../../engine/rules/forward-model/legal-space.js";
import type { AgentRng, PublicRules } from "../../../engine/rules/forward-model/types.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import {
  expireProvinceTreasury,
  handleProvinceTurnEconomyFrame,
  recordProvinceUnitElimination,
} from "../../../engine/rules/province/economy.js";
import { checkStateInvariants } from "../../../engine/core/invariants.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import {
  checkImmediateProvinceVictory,
  handleProvinceControlCheckpointFrame,
} from "../../../engine/rules/province/phase-driver.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { handleProvinceSetupStageFrame } from "../../../engine/rules/province/setup-frame.js";
import { handleProvinceSpaceCombatFrame } from "../../../engine/rules/province/space-combat.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { MILITARY_CRT_COLUMNS } from "../../../engine/rules/tables/military-crt.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const baseCampaign = loaded.value;

const multiAffinityCarrier: UnitTemplateDef = {
  id: "carrier_tpl",
  name: "Multi-Affinity Carrier",
  role: "insurgent",
  category: "line",
  unitClass: "space",
  mobile: true,
  spaceCapable: true,
  spaceCombat: 2,
  environCombat: 2,
  forcePointCost: 4,
  transportCapacity: 1,
  hiddenStrength: false,
  availableTiers: ["province"],
  provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] },
};

const multiAffinityCargo: UnitTemplateDef = {
  id: "cargo_tpl",
  name: "Multi-Affinity Cargo",
  role: "insurgent",
  category: "line",
  unitClass: "ground",
  mobile: false,
  spaceCapable: false,
  spaceCombat: 0,
  environCombat: 1,
  forcePointCost: 1,
  hiddenStrength: true,
  availableTiers: ["province"],
  provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] },
};

const hegemonyCruiser: UnitTemplateDef = {
  id: "heg_cruiser",
  name: "Hegemony Cruiser",
  role: "hegemony",
  category: "line",
  unitClass: "space",
  mobile: true,
  spaceCapable: true,
  spaceCombat: 4,
  environCombat: 2,
  forcePointCost: 4,
  transportCapacity: 1,
  hiddenStrength: false,
  availableTiers: ["province"],
};

const hegemonyGround: UnitTemplateDef = {
  id: "heg_ground",
  name: "Hegemony Ground",
  role: "hegemony",
  category: "line",
  unitClass: "ground",
  mobile: false,
  spaceCapable: false,
  spaceCombat: 0,
  environCombat: 1,
  forcePointCost: 1,
  hiddenStrength: true,
  availableTiers: ["province"],
  provinceOverrides: { purchasableEnvironTypes: ["urban", "wild"] },
};

const allLethalCrt = Object.fromEntries(
  MILITARY_CRT_COLUMNS.flatMap((col) =>
    [1, 2, 3, 4, 5, 6].map((die) => [`${col}:${die}`, "0/2"]),
  ),
);

function buildCombatCampaign(ast?: VictoryConditionAstDef) {
  const sys = baseCampaign.galaxy.systems[0]!;
  const planet = sys.planets[0]!;
  const env = planet.environs[0]!;
  const planets = [
    {
      ...planet,
      id: "pln_alpha",
      isProvincialCapital: true,
      isCentralGovernmentSeat: true,
      defaultPdbLevel: 0 as const,
      forcePointValue: 2,
      environs: [
        { ...env, id: "env_alpha_urban", environType: "urban" as const, size: 2, isHqEligible: true },
        { ...env, id: "env_alpha_wild", environType: "wild" as const, size: 2, isHqEligible: true },
      ],
    },
  ];
  const ruleset = {
    ...defaults,
    tier: "province" as const,
    hqMode: "fixed_baseline" as const,
    tableOverrides: { militaryCrt: allLethalCrt },
  };
  const scenario: ScenarioDef = {
    ...baseCampaign.scenarios[0]!,
    id: "pre_review_combat_scenario",
    ruleset,
    activeSystemIds: ["sys_alpha"],
    turnLimit: 6,
    setupMode: "early_uprising",
    startingForcePoints: { hegemony: 0, insurgent: 0 },
    provinceSetup: {
      recurringFpSchedule: {
        mode: "scenario_schedule",
        hegemony: { turn1: 4, perTurnAfterTurn1: 4 },
        insurgent: { turn1: 4, preBurstPerTurn: 2, perTurnAfterBurst: 2, allowedEntrySystemIds: ["sys_alpha"] },
      },
      insurgentZeroControlledStartPolicy: "off_map_entry_turn1",
    },
    planetOverrides: { pln_alpha: { controlState: "hegemony_controlled" } },
    startingForces: {
      hegemony: { operativeIds: [], transportIds: [], units: [] },
      insurgent: { operativeIds: [], transportIds: [], possessionIds: [], units: [] },
    },
    reinforcements: [],
    ...(ast ? { victoryConditionAst: ast } : {}),
  };
  const campaign: CampaignPack = {
    ...baseCampaign,
    scenarios: [scenario],
    characters: [],
    galaxy: {
      ...baseCampaign.galaxy,
      populationHomeworlds: {},
      systems: [{ ...sys, id: "sys_alpha", planets }],
    },
    units: [multiAffinityCarrier, multiAffinityCargo, hegemonyCruiser, hegemonyGround],
    factions: {
      ...baseCampaign.factions,
      factions: baseCampaign.factions.factions.map((f) => ({
        ...f,
        provinceUnitPoolLimits: {
          carrier_tpl: 2,
          cargo_tpl: 2,
          heg_cruiser: 2,
          heg_ground: 4,
        },
      })),
    },
  };
  return { campaign, scenario, ruleset };
}

test("P1-7: space combat carrier + cargo casualty accounting syncs pools & public counters with zero double-count after checkpoint pruning", () => {
  const { campaign, scenario, ruleset } = buildCombatCampaign();
  const compiled = compileRuleset(ruleset);
  const services: HandlerServices = {
    context: { campaign, ruleset: compiled },
    profiles: {},
    modifiers: { all: [], forHook: () => [] },
  };
  const baseState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 7 });
  const baseBoard = baseState.board as ProvinceBoard;

  const boardWithFleet: ProvinceBoard = {
    ...baseBoard,
    units: {
      u_heg_1: {
        id: "u_heg_1",
        creationOrdinal: 1,
        role: "hegemony",
        templateId: "heg_cruiser",
        status: "in_orbit",
        planetId: "pln_alpha",
        environId: null,
        originEnvironId: null,
        orbitalStackKind: "unintercepted",
        revealed: true,
        movedThisSegment: false,
        reactedThisSegment: false,
      },
      u_ins_carrier: {
        id: "u_ins_carrier",
        creationOrdinal: 2,
        role: "insurgent",
        templateId: "carrier_tpl",
        status: "in_orbit",
        planetId: "pln_alpha",
        environId: null,
        originEnvironId: null,
        orbitalStackKind: "unintercepted",
        environAffinity: "urban",
        revealed: true,
        movedThisSegment: false,
        reactedThisSegment: false,
      },
      u_ins_cargo: {
        id: "u_ins_cargo",
        creationOrdinal: 3,
        role: "insurgent",
        templateId: "cargo_tpl",
        status: "loaded_cargo",
        planetId: "pln_alpha",
        environId: null,
        originEnvironId: null,
        carrierUnitId: "u_ins_carrier",
        orbitalStackKind: "unintercepted",
        environAffinity: "wild",
        revealed: false,
        movedThisSegment: false,
        reactedThisSegment: false,
      },
    },
    province: {
      ...baseBoard.province,
      clock: {
        ...baseBoard.province.clock,
        gameTurn: 1,
        strategicStage: "player_turn",
        playerTurnOrdinal: 2,
        turnSlot: 2,
        activeRole: "hegemony",
        phase: "space_combat",
        segment: "hegemony_turn",
      },
      economy: {
        ...baseBoard.province.economy,
        poolRemainingByTemplate: {
          carrier_tpl: 1,
          cargo_tpl: 1,
          heg_cruiser: 1,
          heg_ground: 4,
        },
        unitPoolRemaining: {
          carrier_tpl: 1,
          cargo_tpl: 1,
          heg_cruiser: 1,
          heg_ground: 4,
        },
      },
      orbits: {
        pln_alpha: {
          uninterceptedIdsByRole: { hegemony: ["u_heg_1"], insurgent: ["u_ins_carrier"] },
          interceptionStack: null,
          pdbTemporarilySuppressed: false,
        },
      },
      cargoByCarrier: { u_ins_carrier: ["u_ins_cargo"] },
    },
  };

  let state: GameState = {
    ...baseState,
    turn: 1,
    activeTurnRole: "hegemony",
    phase: "space_combat",
    board: boardWithFleet,
  };

  // Drive space combat frame through declaration -> assault pass -> simultaneous loss allocation.
  let frame: { kind: "province_space_combat"; frameId: string } = {
    kind: "province_space_combat",
    frameId: "sc_1",
  };
  let input: FrameStepInput = { kind: "enter" };
  let out = handleProvinceSpaceCombatFrame(state, frame, services, input);
  for (let i = 0; i < 20 && out.step.kind === "continue"; i++) {
    out = handleProvinceSpaceCombatFrame(out.state, out.step.frame as typeof frame, services, { kind: "enter" });
  }
  assert.equal(out.step.kind, "await");
  assert.equal(out.step.decision.mode, "single");
  assert.equal(out.step.decision.prompt.kind, "space.declareBattle");

  // Declare open_fleet battle.
  out = handleProvinceSpaceCombatFrame(out.state, out.step.frame as typeof frame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "space.declareBattle", payload: { planetId: "pln_alpha", targetKind: "open_fleet" } },
  });
  for (let i = 0; i < 20 && out.step.kind === "continue"; i++) {
    out = handleProvinceSpaceCombatFrame(out.state, out.step.frame as typeof frame, services, { kind: "enter" });
  }
  // Decline determined assault if prompted.
  if (out.step.kind === "await" && out.step.decision.mode === "single" && out.step.decision.prompt.kind === "landing.determinedAssault") {
    out = handleProvinceSpaceCombatFrame(out.state, out.step.frame as typeof frame, services, {
      kind: "action",
      role: "hegemony",
      action: { kind: "landing.determinedAssault", payload: { pass: true } },
    });
    for (let i = 0; i < 20 && out.step.kind === "continue"; i++) {
      out = handleProvinceSpaceCombatFrame(out.state, out.step.frame as typeof frame, services, { kind: "enter" });
    }
  }
  assert.equal(out.step.kind, "await");
  assert.equal(out.step.decision.mode, "simultaneous");
  const lossSource = out.step.decision.prompts[0]!.context["lossSource"];

  // Insurgent allocates the carrier (destroying loaded cargo too); Hegemony takes 0 losses.
  out = handleProvinceSpaceCombatFrame(out.state, out.step.frame as typeof frame, services, {
    kind: "simultaneous",
    actions: {
      hegemony: { kind: "space.allocateLosses", payload: { source: lossSource, selectedUnitIds: [] } },
      insurgent: { kind: "space.allocateLosses", payload: { source: lossSource, selectedUnitIds: ["u_ins_carrier"] } },
    },
  });
  assert.notEqual(out.step.kind, "fault");

  const afterCombatBoard = out.state.board as ProvinceBoard;
  // Both carrier and cargo remain marked "eliminated" until checkpoint pruning.
  assert.equal(afterCombatBoard.units["u_ins_carrier"]?.status, "eliminated");
  assert.equal(afterCombatBoard.units["u_ins_cargo"]?.status, "eliminated");
  // Force pool and synced unitPoolRemaining both incremented by +1 for carrier and cargo.
  assert.equal(afterCombatBoard.province.economy.poolRemainingByTemplate["carrier_tpl"], 2);
  assert.equal(afterCombatBoard.province.economy.poolRemainingByTemplate["cargo_tpl"], 2);
  assert.equal(afterCombatBoard.province.economy.unitPoolRemaining?.["carrier_tpl"], 2);
  assert.equal(afterCombatBoard.province.economy.unitPoolRemaining?.["cargo_tpl"], 2);
  // Both public elimination counters updated.
  assert.equal(afterCombatBoard.publicEliminatedUnitCountsByTemplate?.insurgent["carrier_tpl"], 1);
  assert.equal(afterCombatBoard.publicEliminatedUnitCountsByTemplate?.insurgent["cargo_tpl"], 1);
  assert.equal(afterCombatBoard.publicEliminatedUnitCountsByAffinity?.insurgent["carrier_tpl"]?.urban, 1);
  assert.equal(afterCombatBoard.publicEliminatedUnitCountsByAffinity?.insurgent["cargo_tpl"]?.wild, 1);

  // Calling recordProvinceUnitElimination again on already-eliminated units is a no-op.
  const idempotentBoard = recordProvinceUnitElimination(
    afterCombatBoard,
    afterCombatBoard.units["u_ins_carrier"]!,
    campaign,
  );
  assert.equal(idempotentBoard.province.economy.poolRemainingByTemplate["carrier_tpl"], 2);
  assert.equal(idempotentBoard.publicEliminatedUnitCountsByTemplate?.insurgent["carrier_tpl"], 1);

  // Run checkpoint cleanup to prune eliminated records and verify zero double-counting.
  const checkpointState: GameState = {
    ...out.state,
    phase: "control_checkpoint_cleanup",
    board: {
      ...afterCombatBoard,
      province: {
        ...afterCombatBoard.province,
        clock: {
          ...afterCombatBoard.province.clock,
          strategicStage: "control_checkpoint",
          phase: "control_checkpoint_cleanup",
        },
      },
    },
  };
  const prunedOut = handleProvinceControlCheckpointFrame(
    checkpointState,
    { kind: "province_control_checkpoint", frameId: "cp_1" },
    services,
    { kind: "enter" },
  );
  assert.notEqual(prunedOut.step.kind, "fault");
  const prunedBoard = prunedOut.state.board as ProvinceBoard;
  assert.equal(prunedBoard.units["u_ins_carrier"], undefined);
  assert.equal(prunedBoard.units["u_ins_cargo"], undefined);
  assert.equal(prunedBoard.province.economy.poolRemainingByTemplate["carrier_tpl"], 2);
  assert.equal(prunedBoard.province.economy.poolRemainingByTemplate["cargo_tpl"], 2);
  assert.equal(prunedBoard.province.economy.unitPoolRemaining?.["carrier_tpl"], 2);
  assert.equal(prunedBoard.province.economy.unitPoolRemaining?.["cargo_tpl"], 2);
  assert.equal(prunedBoard.publicEliminatedUnitCountsByTemplate?.insurgent["carrier_tpl"], 1);
  assert.equal(prunedBoard.publicEliminatedUnitCountsByTemplate?.insurgent["cargo_tpl"], 1);
  assert.equal(prunedBoard.publicEliminatedUnitCountsByAffinity?.insurgent["carrier_tpl"]?.urban, 1);
  assert.equal(prunedBoard.publicEliminatedUnitCountsByAffinity?.insurgent["cargo_tpl"]?.wild, 1);
});

test("P1-8: immediate military-count AST victory triggers mid-turn on space casualty while HQ predicate remains checkpoint-only", () => {
  const ast: VictoryConditionAstDef = {
    instantPredicates: [
      {
        id: "heg_hq_revealed_checkpoint_only",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "hq_revealed" },
      },
      {
        id: "heg_zero_ins_units",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "active_military_unit_count", role: "insurgent", op: "eq", count: 0 },
      },
    ],
    terminalPrecedence: ["heg_hq_revealed_checkpoint_only", "heg_zero_ins_units"],
  };
  const { campaign, scenario, ruleset } = buildCombatCampaign(ast);
  const compiled = compileRuleset(ruleset);
  const kernel = composeProvinceKernel({ campaign, ruleset: compiled });

  const baseState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 11 });
  const baseBoard = baseState.board as ProvinceBoard;
  const initialState: GameState = {
    ...baseState,
    turn: 1,
    activeTurnRole: "hegemony",
    phase: "space_combat",
    frameStack: [],
    board: {
      ...baseBoard,
      units: {
        u_heg_1: {
          id: "u_heg_1",
          creationOrdinal: 1,
          role: "hegemony",
          templateId: "heg_cruiser",
          status: "in_orbit",
          planetId: "pln_alpha",
          environId: null,
          originEnvironId: null,
          orbitalStackKind: "unintercepted",
          revealed: true,
          movedThisSegment: false,
          reactedThisSegment: false,
        },
        u_ins_last: {
          id: "u_ins_last",
          creationOrdinal: 2,
          role: "insurgent",
          templateId: "carrier_tpl",
          status: "in_orbit",
          planetId: "pln_alpha",
          environId: null,
          originEnvironId: null,
          orbitalStackKind: "unintercepted",
          revealed: true,
          movedThisSegment: false,
          reactedThisSegment: false,
        },
      },
      province: {
        ...baseBoard.province,
        hq: { ...baseBoard.province.hq, hqRevealed: true },
        clock: {
          ...baseBoard.province.clock,
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 2,
          turnSlot: 2,
          activeRole: "hegemony",
          phase: "space_combat",
          segment: "hegemony_turn",
        },
        orbits: {
          pln_alpha: {
            uninterceptedIdsByRole: { hegemony: ["u_heg_1"], insurgent: ["u_ins_last"] },
            interceptionStack: null,
            pdbTemporarilySuppressed: false,
          },
        },
      },
    },
  };

  // Even though hqRevealed is true, HQ-based predicates must NOT trigger mid-turn.
  let run = runScheduler(initialState, kernel);
  assert.equal(run.ok, true);
  assert.equal(run.outcome, null);
  assert.equal(run.state.activeDecisionWindow?.mode, "single");
  assert.equal(run.state.activeDecisionWindow.prompt.kind, "space.declareBattle");

  // Declare open_fleet battle.
  run = runScheduler(run.state, kernel, {
    kind: "action",
    role: "hegemony",
    action: { kind: "space.declareBattle", payload: { planetId: "pln_alpha", targetKind: "open_fleet" } },
  });
  assert.equal(run.ok, true);
  assert.equal(run.outcome, null);

  // Decline determined assault if prompted.
  if (
    run.state.activeDecisionWindow?.mode === "single" &&
    run.state.activeDecisionWindow.prompt.kind === "landing.determinedAssault"
  ) {
    run = runScheduler(run.state, kernel, {
      kind: "action",
      role: "hegemony",
      action: { kind: "landing.determinedAssault", payload: { pass: true } },
    });
    assert.equal(run.ok, true);
    assert.equal(run.outcome, null);
  }

  assert.equal(run.state.activeDecisionWindow?.mode, "simultaneous");
  const lossSource = run.state.activeDecisionWindow.prompts[0]!.context["lossSource"];

  // Eliminating the last Insurgent unit immediately terminates the game mid-turn!
  run = runScheduler(run.state, kernel, {
    kind: "simultaneous",
    actions: {
      hegemony: { kind: "space.allocateLosses", payload: { source: lossSource, selectedUnitIds: [] } },
      insurgent: { kind: "space.allocateLosses", payload: { source: lossSource, selectedUnitIds: ["u_ins_last"] } },
    },
  });
  assert.equal(run.ok, true);
  assert.notEqual(run.outcome, null);
  assert.equal(run.outcome!.winner, "hegemony");
  assert.equal(run.outcome!.winningPredicateId, "heg_zero_ins_units");
  assert.equal(run.state.phase, "game_over");
  assert.equal(run.state.frameStack?.length ?? 0, 0);
  assert.equal(run.state.activeDecisionWindow, null);
  assert.equal(run.state.pendingDecisions.length, 0);
  const terminalBoard = run.state.board as ProvinceBoard;
  assert.equal(terminalBoard.outcome?.winningPredicateId, "heg_zero_ins_units");
  assert.equal(terminalBoard.province.clock.phase, "game_over");
  assert.equal(terminalBoard.province.clock.strategicStage, "game_over");
});

test("P2-9: province.deployReinforcements emits and enforces deploymentKind & instanceId across fixed-starter, purchase, and scheduled batches", () => {
  const sys = baseCampaign.galaxy.systems[0]!;
  const planet = sys.planets[0]!;
  const env = planet.environs[0]!;
  const planets = [
    {
      ...planet,
      id: "capital",
      isProvincialCapital: true,
      isCentralGovernmentSeat: true,
      defaultPdbLevel: 0 as const,
      forcePointValue: 2,
      environs: [{ ...env, id: "capital_u", environType: "urban" as const, size: 4, isHqEligible: true }],
    },
  ];
  const ruleset = { ...defaults, tier: "province" as const, hqMode: "disabled" as const };
  const scenario: ScenarioDef = {
    ...baseCampaign.scenarios[0]!,
    id: "p2_9_scenario",
    ruleset,
    activeSystemIds: ["sys"],
    turnLimit: 6,
    setupMode: "early_uprising",
    startingForcePoints: { hegemony: 4, insurgent: 0 },
    provinceSetup: {
      recurringFpSchedule: {
        mode: "scenario_schedule",
        hegemony: { turn1: 4, perTurnAfterTurn1: 4 },
        insurgent: { turn1: 0, preBurstPerTurn: 0, perTurnAfterBurst: 0, allowedEntrySystemIds: ["sys"] },
      },
      insurgentZeroControlledStartPolicy: "off_map_entry_turn1",
    },
    planetOverrides: { capital: { controlState: "hegemony_controlled" } },
    startingForces: {
      hegemony: {
        operativeIds: [],
        transportIds: [],
        units: [{ unitTemplateId: "heg_ground", count: 1, environType: "urban" }],
      },
      insurgent: { operativeIds: [], transportIds: [], possessionIds: [], units: [] },
    },
    reinforcements: [
      {
        id: "heg_sched_1",
        role: "hegemony",
        unitTemplateId: "heg_ground",
        count: 1,
        environType: "urban",
        trigger: { kind: "on_turns", turns: [2] },
      },
    ],
  };
  const campaign: CampaignPack = {
    ...baseCampaign,
    scenarios: [scenario],
    galaxy: { ...baseCampaign.galaxy, populationHomeworlds: {}, systems: [{ ...sys, id: "sys", planets }] },
    units: [hegemonyGround, multiAffinityCarrier],
    factions: {
      ...baseCampaign.factions,
      factions: baseCampaign.factions.factions.map((f) => ({
        ...f,
        provinceUnitPoolLimits: { heg_ground: 4, carrier_tpl: 2 },
      })),
    },
  };
  const services: HandlerServices = {
    context: { campaign, ruleset: compileRuleset(ruleset) },
    profiles: {},
    modifiers: { all: [], forHook: () => [] },
  };

  // 1. Setup fixed-starter batch prompt includes deploymentKind="staged_purchase" & instanceId.
  const init = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 19 });
  const setupStep1 = handleProvinceSetupStageFrame(
    init,
    { kind: "province_setup_stage", frameId: "s1" },
    services,
    { kind: "enter" },
  );
  assert.equal(setupStep1.step.kind, "await");
  assert.equal(setupStep1.step.decision.mode, "single");
  const fixedPrompt = setupStep1.step.decision.prompt;
  assert.equal(fixedPrompt.kind, "province.deployReinforcements");
  assert.equal(fixedPrompt.context["deploymentKind"], "staged_purchase");
  assert.equal(typeof fixedPrompt.context["instanceId"], "string");
  assert.equal(fixedPrompt.context["isFixedStartingBatch"], true);

  // Deploy fixed starter batch, then purchase a unit and verify purchase prompt also includes deploymentKind & instanceId.
  const fixedUnitId = Object.keys(setupStep1.state.board!.units)[0]!;
  assert.equal(setupStep1.step.frame.kind, "province_setup_stage");
  const setupStep2 = handleProvinceSetupStageFrame(
    setupStep1.state,
    setupStep1.step.frame,
    services,
    {
      kind: "action",
      role: "hegemony",
      action: {
        kind: "province.deployReinforcements",
        payload: {
          role: "hegemony",
          deploymentKind: "staged_purchase",
          instanceId: fixedPrompt.context["instanceId"],
          placements: [{ unitIds: [fixedUnitId], destination: { kind: "environ", environId: "capital_u" } }],
        },
      },
    },
  );
  assert.equal(setupStep2.step.kind, "await");
  assert.equal(setupStep2.step.decision.mode, "single");
  assert.equal(setupStep2.step.decision.prompt.kind, "province.purchaseUnits");

  assert.equal(setupStep2.step.frame.kind, "province_setup_stage");
  const setupStep3 = handleProvinceSetupStageFrame(
    setupStep2.state,
    setupStep2.step.frame,
    services,
    {
      kind: "action",
      role: "hegemony",
      action: {
        kind: "province.purchaseUnits",
        payload: {
          role: "hegemony",
          source: "setup_fp",
          purchases: [{ unitTemplateId: "heg_ground", count: 1, environType: "urban" }],
        },
      },
    },
  );
  assert.equal(setupStep3.step.kind, "await");
  assert.equal(setupStep3.step.decision.mode, "single");
  const purchasePrompt = setupStep3.step.decision.prompt;
  assert.equal(purchasePrompt.kind, "province.deployReinforcements");
  assert.equal(purchasePrompt.context["deploymentKind"], "staged_purchase");
  assert.equal(typeof purchasePrompt.context["instanceId"], "string");

  // 2. Turn 2 scheduled reinforcement emits deploymentKind="scheduled_reinforcement" & instanceId="heg_sched_1_t2".
  const b2 = expireProvinceTreasury(setupStep2.state.board as ProvinceBoard);
  const turn2State: GameState = {
    ...setupStep2.state,
    turn: 2,
    activeTurnRole: "hegemony",
    phase: "reinforcements_and_fp",
    board: {
      ...b2,
      province: {
        ...b2.province,
        clock: {
          ...b2.province.clock,
          gameTurn: 2,
          strategicStage: "reinforcements",
          playerTurnOrdinal: 4,
          turnSlot: 2,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
        },
      },
    },
  };
  const turnStep = handleProvinceTurnEconomyFrame(
    turn2State,
    { kind: "province_turn_economy", frameId: "e2" },
    services,
    { kind: "enter" },
  );
  assert.equal(turnStep.step.kind, "await");
  assert.equal(turnStep.step.decision.mode, "single");
  const schedPrompt = turnStep.step.decision.prompt;
  assert.equal(schedPrompt.kind, "province.deployReinforcements");
  assert.equal(schedPrompt.context["deploymentKind"], "scheduled_reinforcement");
  assert.equal(schedPrompt.context["instanceId"], "heg_sched_1_t2");

  // 3. Intent kernel validation enforces deploymentKind and instanceId parity.
  const intentKernel = createIntentKernel();
  const baseCatalog = createSyntheticPublicCatalog();
  const sys0 = baseCatalog.systems[0]!;
  const pln0 = sys0.planets[0]!;
  const env0 = pln0.environs[0]!;
  const catalog: PublicCatalog = {
    ...baseCatalog,
    ruleset: { ...baseCatalog.ruleset, tier: "province", hqMode: "disabled" },
    systems: [{
      ...sys0,
      planets: [{ ...pln0, isProvincialCapital: true, environs: [{ ...env0, environType: "urban", size: 4 }] }],
    }],
    units: [hegemonyGround],
  };
  const seat = DECISION_FIXTURES["ops.move"].observed;
  const obsPlanet = seat.planets![0]!;
  const view: ObservedState = {
    ...seat,
    viewerRole: "hegemony",
    phase: "setup_purchase_deploy",
    planets: [{
      ...obsPlanet,
      actualController: "hegemony",
      controlState: "hegemony_controlled",
      environs: [{ ...obsPlanet.environs[0]!, military: [] }],
    }],
    province: {
      setupPool: [{ id: "u_staged_1", templateId: "heg_ground", environAffinity: "urban" }],
    },
  } as unknown as ObservedState;

  const checkIntent = (ctx: Record<string, unknown>, payload: Record<string, unknown>, expected: boolean) => {
    const prompt: VisiblePrompt = {
      kind: "province.deployReinforcements",
      role: "hegemony",
      promptId: "p_check",
      context: ctx,
    };
    const res = intentKernel.validateIntent(
      view,
      prompt,
      { kind: "province.deployReinforcements", payload },
      catalog,
    );
    assert.equal(res.valid, expected, `Expected ${expected} for ${JSON.stringify(payload)} under ${JSON.stringify(ctx)}`);
  };

  const singlePlacement = [{ unitIds: ["u_staged_1"], destination: { kind: "environ", environId: env0.id } }];

  // Matching fixed-starter / staged_purchase with matching or omitted instanceId -> ACCEPTED
  checkIntent(
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "batch_fixed_1", isFixedStartingBatch: true, queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "batch_fixed_1", placements: singlePlacement },
    true,
  );
  checkIntent(
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "batch_fixed_1", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", placements: singlePlacement },
    true,
  );
  // Mismatched deploymentKind -> REJECTED
  checkIntent(
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "batch_fixed_1", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "scheduled_reinforcement", instanceId: "batch_fixed_1", placements: singlePlacement },
    false,
  );
  // Mismatched instanceId -> REJECTED
  checkIntent(
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "batch_fixed_1", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "batch_wrong_99", placements: singlePlacement },
    false,
  );
  // Scheduled reinforcement matching vs mismatched
  checkIntent(
    { role: "hegemony", deploymentKind: "scheduled_reinforcement", instanceId: "heg_sched_1_t2", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "scheduled_reinforcement", instanceId: "heg_sched_1_t2", placements: singlePlacement },
    true,
  );
  checkIntent(
    { role: "hegemony", deploymentKind: "scheduled_reinforcement", instanceId: "heg_sched_1_t2", queuedReinforcementCount: 1 },
    { role: "hegemony", deploymentKind: "staged_purchase", instanceId: "heg_sched_1_t2", placements: singlePlacement },
    false,
  );
});

test("P2-10: forward-model enumerates feasible two-unit split-destination deployments when units require distinct destinations", () => {
  const baseCatalog = createSyntheticPublicCatalog();
  const sys0 = baseCatalog.systems[0]!;
  const pln0 = sys0.planets[0]!;
  const envTemplate = pln0.environs[0]!;
  const envUrbanId = "env_split_urban";
  const envWildId = "env_split_wild";
  const catalog: PublicCatalog = {
    ...baseCatalog,
    ruleset: {
      ...baseCatalog.ruleset,
      tier: "province",
      hqMode: "disabled",
      purchaseDeploymentMode: "surface_only",
    },
    systems: [{
      ...sys0,
      planets: [{
        ...pln0,
        isProvincialCapital: true,
        environs: [
          { ...envTemplate, id: envUrbanId, environType: "urban", size: 2, isHqEligible: true },
          { ...envTemplate, id: envWildId, environType: "wild", size: 2, isHqEligible: true },
        ],
      }],
    }],
    units: [hegemonyGround],
  };

  const rules: PublicRules = {
    rulesHash: "test_split_rules_hash",
    ruleset: catalog.ruleset,
    catalog,
  };

  const obs: ObservedStateV2 = {
    schemaVersion: 2,
    tier: "province",
    viewerRole: "hegemony",
    turn: 1,
    activeTurnRole: "hegemony",
    phase: "setup_purchase_deploy",
    terminalOutcome: null,
    planets: [{
      id: pln0.id,
      controlState: "hegemony_controlled",
      actualController: "hegemony",
      loyalty: 0,
      pdbLevel: 0,
      pdbStatus: "up",
      coupMarker: false,
      environs: [
        {
          id: envUrbanId,
          planetId: pln0.id,
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
        },
        {
          id: envWildId,
          planetId: pln0.id,
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
        },
      ],
    }],
    setupPool: [
      { id: "u_urban_only", templateId: "heg_ground", environAffinity: "urban" },
      { id: "u_wild_only", templateId: "heg_ground", environAffinity: "wild" },
    ],
  } as unknown as ObservedStateV2;

  const promptContext = {
    role: "hegemony",
    deploymentKind: "staged_purchase",
    instanceId: "batch_split_2",
    queuedReinforcementCount: 2,
  };
  const space = buildLegalActionSpace(obs, rules, {
    kind: "province.deployReinforcements",
    context: promptContext,
  });

  const actions = space.enumerate();
  assert.ok(actions.length > 0, "Expected non-empty action space for mandatory split-destination deployment");

  const intentKernel = createIntentKernel();
  const prompt: VisiblePrompt = {
    kind: "province.deployReinforcements",
    role: "hegemony",
    promptId: "split_prompt",
    context: promptContext,
  };
  const view = { ...obs, turnContext: { activeTurnRole: obs.activeTurnRole } } as unknown as ObservedState;

  for (const action of actions) {
    assert.equal(action.type, "province.deployReinforcements");
    assert.equal(action.data?.["deploymentKind"], "staged_purchase");
    assert.equal(action.data?.["instanceId"], "batch_split_2");
    assert.equal(space.contains(action), true);
    const check = intentKernel.validateIntent(
      view,
      prompt,
      { kind: "province.deployReinforcements", payload: action.data ?? {} },
      catalog,
    );
    assert.equal(check.valid, true, `Enumerated split action must pass intent validation: ${JSON.stringify(action.data)}`);
  }

  // Verify the exact split placement (u_urban_only -> env_split_urban, u_wild_only -> env_split_wild) is present.
  const hasExpectedSplit = actions.some((a) => {
    const placements = a.data?.["placements"] as readonly { unitIds: string[]; destination: { kind: string; environId?: string } }[];
    if (!Array.isArray(placements) || placements.length !== 2) return false;
    const urbanP = placements.find((p) => p.destination.environId === envUrbanId);
    const wildP = placements.find((p) => p.destination.environId === envWildId);
    return (
      urbanP?.unitIds.length === 1 && urbanP.unitIds[0] === "u_urban_only" &&
      wildP?.unitIds.length === 1 && wildP.unitIds[0] === "u_wild_only"
    );
  });
  assert.equal(hasExpectedSplit, true, "Expected split placement mapping each unit to its affinity-matched environ");

  // Verify deterministic sampling also succeeds.
  let seed = 42;
  const rng: AgentRng = {
    nextU32() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; },
    nextInt(maxExclusive: number) { return this.nextU32() % maxExclusive; },
    nextFloat() { return this.nextU32() / 0x100000000; },
    fork() { return rng; },
  };
  const sampled = space.sample(rng);
  assert.equal(space.contains(sampled), true);
});

test("P1-8b: checkImmediateProvinceVictory drains stranded mission actionDeck cards and passes invariants", () => {
  const ast: VictoryConditionAstDef = {
    instantPredicates: [
      {
        id: "heg_zero_ins_units",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "active_military_unit_count", role: "insurgent", op: "eq", count: 0 },
      },
    ],
    terminalPrecedence: ["heg_zero_ins_units"],
  };
  const { campaign, scenario, ruleset } = buildCombatCampaign(ast);
  const compiled = compileRuleset(ruleset);
  const baseState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 19 });
  const baseBoard = baseState.board as ProvinceBoard;
  const deck = baseState.actionDeck!;
  const resolvingCard = deck.drawPile[0]!;
  const bonusCard = deck.drawPile[1]!;
  const remainingDraw = deck.drawPile.slice(2);
  const envId = Object.keys(baseBoard.environs)[0]!;
  const stateWithMissionDeck: GameState = {
    ...baseState,
    turn: 2,
    activeTurnRole: "hegemony",
    phase: "active_missions",
    actionDeck: {
      drawPile: remainingDraw,
      discardPile: deck.discardPile,
      resolving: [resolvingCard],
      reservedBonusBatches: { batch_1: [bonusCard] },
    },
    frameStack: [
      {
        kind: "mission_environ",
        frameId: "mission_env_1",
        phasingRole: "hegemony",
        environId: envId,
        remainingGroupIds: [],
        drawLimit: 2,
        drawCount: 1,
        stopReason: null,
        bonusEligible: true,
        seenEventIds: [],
        resolvedConflictGroups: [],
      },
    ],
    board: {
      ...baseBoard,
      activeTurnPhase: "active_missions",
      units: Object.fromEntries(
        Object.entries(baseBoard.units).filter(([, u]) => u.role !== "insurgent"),
      ),
      province: {
        ...baseBoard.province,
        clock: {
          ...baseBoard.province.clock,
          gameTurn: 2,
          strategicStage: "player_turn",
          turnSlot: 2,
          activeRole: "hegemony",
          phase: "active_missions",
          segment: "hegemony_turn",
          interruptStack: [],
        },
      },
    },
  };

  const res = checkImmediateProvinceVictory(stateWithMissionDeck, { campaign, ruleset: compiled });
  assert.ok(res !== null, "Expected immediate victory to trigger");
  assert.equal(res.step.kind, "terminal");
  assert.equal(res.state.frameStack?.length ?? 0, 0);
  assert.deepEqual(res.state.actionDeck?.resolving, []);
  assert.deepEqual(res.state.actionDeck?.reservedBonusBatches, {});
  assert.ok(res.state.actionDeck?.discardPile.includes(resolvingCard));
  assert.ok(res.state.actionDeck?.discardPile.includes(bonusCard));

  const inv = checkStateInvariants(res.state, {
    expectedDeckMultiset: [
      ...deck.drawPile,
      ...deck.discardPile,
      ...deck.resolving,
      ...Object.values(deck.reservedBonusBatches).flat(),
    ],
  });
  assert.equal(inv.ok, true, `Expected clean invariants after immediate victory, got: ${JSON.stringify(inv.ok ? [] : inv.violations)}`);
});

test("P2-1: unpooled templates do not create synthetic pool entries on elimination or immediate victory cleanup", () => {
  const ast: VictoryConditionAstDef = {
    instantPredicates: [
      {
        id: "heg_zero_ins_units",
        winner: "hegemony",
        evaluationWindow: "immediate",
        condition: { kind: "active_military_unit_count", role: "insurgent", op: "eq", count: 0 },
      },
    ],
    terminalPrecedence: ["heg_zero_ins_units"],
  };
  const { campaign, scenario, ruleset } = buildCombatCampaign(ast);
  const compiled = compileRuleset(ruleset);
  const baseState = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 23 });
  const baseBoard = baseState.board as ProvinceBoard;
  const planetId = Object.keys(baseBoard.planets)[0]!;
  const envId = Object.keys(baseBoard.environs)[0]!;
  const unpooledTemplateId = "tpl_unpooled_fixed_test";

  const existingPool = baseBoard.province.economy.poolRemainingByTemplate;
  assert.equal(Object.hasOwn(existingPool, unpooledTemplateId), false);

  const unpooledUnit = {
    id: "unit_heg_unpooled_1",
    role: "hegemony" as const,
    templateId: unpooledTemplateId,
    creationOrdinal: 901,
    status: "in_orbit" as const,
    planetId,
    environId: null,
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
  };
  const boardWithUnpooled: ProvinceBoard = {
    ...baseBoard,
    units: {
      ...baseBoard.units,
      [unpooledUnit.id]: unpooledUnit,
    },
  };

  const afterElim = recordProvinceUnitElimination(boardWithUnpooled, unpooledUnit, campaign);
  assert.equal(afterElim.units[unpooledUnit.id]?.status, "eliminated");
  assert.equal(afterElim.publicEliminatedUnitCountsByTemplate?.hegemony[unpooledTemplateId], 1);
  assert.equal(Object.hasOwn(afterElim.province.economy.poolRemainingByTemplate, unpooledTemplateId), false);
  assert.ok(afterElim.province.economy.unitPoolRemaining !== undefined);
  assert.equal(Object.hasOwn(afterElim.province.economy.unitPoolRemaining, unpooledTemplateId), false);

  const unpooledTransitUnit = {
    id: "unit_heg_unpooled_transit",
    role: "hegemony" as const,
    templateId: unpooledTemplateId,
    creationOrdinal: 902,
    status: "in_transit" as const,
    planetId: null,
    environId: envId,
    originEnvironId: envId,
    movedThisSegment: true,
    reactedThisSegment: false,
    revealed: true,
  };
  const stateWithTransit: GameState = {
    ...baseState,
    turn: 2,
    activeTurnRole: "hegemony",
    phase: "active_missions",
    frameStack: [],
    board: {
      ...baseBoard,
      activeTurnPhase: "active_missions",
      units: {
        ...Object.fromEntries(
          Object.entries(baseBoard.units).filter(([, u]) => u.role !== "insurgent"),
        ),
        [unpooledTransitUnit.id]: unpooledTransitUnit,
      },
      province: {
        ...baseBoard.province,
        clock: {
          ...baseBoard.province.clock,
          gameTurn: 2,
          strategicStage: "player_turn",
          turnSlot: 2,
          activeRole: "hegemony",
          phase: "active_missions",
          segment: "hegemony_turn",
          interruptStack: [],
        },
      },
    },
  };

  const victoryRes = checkImmediateProvinceVictory(stateWithTransit, { campaign, ruleset: compiled });
  assert.ok(victoryRes !== null, "Expected immediate victory to trigger");
  assert.equal(victoryRes.step.kind, "terminal");
  const vBoard = victoryRes.state.board as ProvinceBoard;
  assert.equal(vBoard.units[unpooledTransitUnit.id]?.status, "pool");
  assert.equal(Object.hasOwn(vBoard.province.economy.poolRemainingByTemplate, unpooledTemplateId), false);
  assert.ok(vBoard.province.economy.unitPoolRemaining !== undefined);
  assert.equal(Object.hasOwn(vBoard.province.economy.unitPoolRemaining, unpooledTemplateId), false);
});
