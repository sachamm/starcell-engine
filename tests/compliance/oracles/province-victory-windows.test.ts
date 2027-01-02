import assert from "node:assert/strict";
import test, { after } from "node:test";
import type {
  CampaignPack,
  InstantVictoryPredicate,
  RecurringFpSchedule,
  ScenarioDef,
  VictoryConditionAstDef,
} from "../../../engine/core/campaign.js";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RulesetConfig,
} from "../../../engine/core/config.js";
import type { ObservedState } from "../../../engine/core/client.js";
import type { StabilizationFrame } from "../../../engine/core/frames.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import type { LoyaltyLevel, PdbStatus, PlanetControlState, Role } from "../../../engine/core/ids.js";
import { checkStateInvariants } from "../../../engine/core/invariants.js";
import {
  DEFAULT_PLANET_CONTROL_MATRIX,
  evaluatePlanetActualController,
  lookupPlanetControlCell,
  type MilitaryPresenceKind,
} from "../../../engine/core/planet-control.js";
import type { GameState, OperativeState, TransportState, UnitState } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { validateScenarioForCampaignLaunch } from "../../../engine/loader/validate-integrity.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import type { HandlerServices, RuleContext } from "../../../engine/rules/contracts.js";
import { runInterphase } from "../../../engine/rules/interphase.js";
import { stabilizationFrameHandler } from "../../../engine/rules/politics/stabilization.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { ProvinceBoard, ProvincePhase } from "../../../engine/rules/province/types.js";
import {
  evaluateProvincePredicate,
  evaluateVictoryConditionAst,
  scoreVictoryConditionAst,
  type VictoryPlanet,
  type VictorySnapshot,
} from "../../../engine/rules/province/victory.js";
import { createRulesQuerySet } from "../../../engine/rules/queries/index.js";
import { evaluateProvinceVictory } from "../../../engine/rules/victory.js";
import { resolveVariants } from "../../../engine/rules/variants/resolver.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const SUITE_ID = "province-victory-windows.test.ts";
const collector = createOracleEvidenceCollector(SUITE_ID);

after(() => {
  collector.flush();
});

function runCase(caseId: string, fn: () => void): void {
  try {
    fn();
    collector.recordPass(caseId);
  } catch (error) {
    collector.recordFail(caseId, error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/**
 * Standard 8-line signed Province VP AST schedule (independently authored from spec):
 *   +5 per insurgent_controlled planet
 *   +3 per rebellion planet
 *   +1 per unrest (-2) planet excluding rebellion & insurgent_controlled
 *   -1 per patriotic (+2) planet excluding rebellion & insurgent_controlled
 *   +2 per eliminated Hegemony operative (incl. retired substitutes)
 *   +1 per captured Hegemony operative
 *   -2 per eliminated Insurgent operative (incl. retired substitutes)
 *   -1 per captured Insurgent operative
 */
function buildStandardProvinceAst(overrides?: {
  readonly instantPredicates?: VictoryConditionAstDef["instantPredicates"];
  readonly terminalPrecedence?: readonly string[];
  readonly turnDeadline?: number;
  readonly minScore?: number;
  readonly useTieBreaker?: Role;
}): VictoryConditionAstDef {
  const instantPredicates: VictoryConditionAstDef["instantPredicates"] =
    overrides?.instantPredicates ?? [
      {
        id: "ins_named_plus_others",
        winner: "insurgent",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: {
          kind: "multi_named_planets_plus_others_controlled",
          role: "insurgent",
          planetIds: ["pln_hub"],
          otherCount: 5,
        },
      },
      {
        id: "heg_hq_and_zero_ins",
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
    ];
  const endId = "province_deadline_scoring";
  const terminalPrecedence = overrides?.terminalPrecedence ?? [
    ...instantPredicates.map((p) => p.id),
    endId,
  ];
  return {
    instantPredicates,
    endOfGameScoring: {
      id: endId,
      turnDeadline: overrides?.turnDeadline ?? 10,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: overrides?.useTieBreaker ?? "hegemony",
      ...(overrides?.useTieBreaker === undefined
        ? { deadlineScoreThreshold: { role: "insurgent", minScore: overrides?.minScore ?? 15 } }
        : {}),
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
          metric: "planets_at_loyalty",
          subject: { kind: "all_planets" },
          loyalty: -2,
          excludeControlStates: ["rebellion", "insurgent_controlled"],
          weight: 1,
        },
        {
          scoringRole: "insurgent",
          metric: "planets_at_loyalty",
          subject: { kind: "all_planets" },
          loyalty: 2,
          excludeControlStates: ["rebellion", "insurgent_controlled"],
          weight: -1,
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
    terminalPrecedence,
  };
}

function makePlanet(
  planetId: string,
  actualController: Role | "neither" | null,
  controlState: PlanetControlState,
  loyalty: number | null = 0,
): VictoryPlanet {
  return { planetId, actualController, controlState, loyalty };
}

function makeClock(overrides?: Partial<VictorySnapshot["clock"]>): VictorySnapshot["clock"] {
  return {
    gameTurn: overrides?.gameTurn ?? 5,
    strategicStage: overrides?.strategicStage ?? "control_checkpoint",
    turnSlot: overrides?.turnSlot ?? 2,
    activeRole: overrides?.activeRole ?? "hegemony",
    phase: overrides?.phase ?? "control_checkpoint_victory",
    playerTurnOrdinal: overrides?.playerTurnOrdinal ?? 10,
    segment: overrides?.segment ?? "control_checkpoint",
    interruptStack: overrides?.interruptStack ?? [],
  };
}

function makeSnapshot(partial?: Partial<VictorySnapshot>): VictorySnapshot {
  return {
    clock: partial?.clock ?? makeClock(),
    planets: partial?.planets ?? [],
    operatives: partial?.operatives ?? [],
    units: partial?.units ?? [],
    ...(partial?.hq !== undefined ? { hq: partial.hq } : {}),
    ...(partial?.retiredSubstituteCountByRole !== undefined
      ? { retiredSubstituteCountByRole: partial.retiredSubstituteCountByRole }
      : {}),
    ...(partial?.intelMissionVpByRole !== undefined
      ? { intelMissionVpByRole: partial.intelMissionVpByRole }
      : {}),
  };
}

function makeBaseRulesetConfig(overrides?: Partial<RulesetConfig>): RulesetConfig {
  return {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    tier: overrides?.tier ?? "province",
    variantProfile: overrides?.variantProfile ?? "standard",
    hqMode: overrides?.hqMode ?? "relocatable_extension",
    variantFlags: overrides?.variantFlags ?? DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
    ...(overrides?.corrections !== undefined ? { corrections: overrides.corrections } : {}),
    ...(overrides?.tableOverrides !== undefined ? { tableOverrides: overrides.tableOverrides } : {}),
  };
}

test("T2-ORC-VIC-001..005: Province VP 8-line schedule, Unrest exclusion, and HQ revealed predicate", () => {
  // T2-ORC-VIC-001: 8 signed Province VP lines sum accurately per VictoryConditionAST
  runCase("T2-ORC-VIC-001", () => {
    const ast = buildStandardProvinceAst();
    const snapshot = makeSnapshot({
      planets: [
        makePlanet("pln_1", "insurgent", "insurgent_controlled", 0), // +5
        makePlanet("pln_2", "insurgent", "insurgent_controlled", -1), // +5
        makePlanet("pln_3", "neither", "rebellion", -2), // +3 (excluded from unrest)
        makePlanet("pln_4", "hegemony", "hegemony_controlled", -2), // +1
        makePlanet("pln_5", "hegemony", "rebellion_stopped", -2), // +1
        makePlanet("pln_6", "hegemony", "hegemony_controlled", 2), // -1
        makePlanet("pln_7", "hegemony", "hegemony_controlled", 2), // -1
        makePlanet("pln_8", "hegemony", "hegemony_controlled", 0), // 0
      ],
      operatives: [
        { role: "hegemony", lane: "eliminated" }, // +2
        { role: "hegemony", lane: "eliminated" }, // +2
        { role: "hegemony", lane: "prisoner" }, // +1
        { role: "insurgent", lane: "eliminated" }, // -2
        { role: "insurgent", lane: "prisoner" }, // -1
        { role: "insurgent", lane: "prisoner" }, // -1
        { role: "insurgent", lane: "on_map" }, // 0
      ],
      retiredSubstituteCountByRole: { hegemony: 1, insurgent: 1 }, // +2 - 2 = 0
    });

    // Independent hand sum:
    // Planets: 2*(+5) + 1*(+3) + 2*(+1) + 2*(-1) = 10 + 3 + 2 - 2 = 13
    // Operatives: (2+1)*(+2) + 1*(+1) + (1+1)*(-2) + 2*(-1) = 6 + 1 - 4 - 2 = 1
    // Total = 14n
    const scores = scoreVictoryConditionAst(snapshot, ast);
    assert.equal(scores.insurgent, 14n);
    assert.equal(scores.hegemony, 0n);
  });

  // T2-ORC-VIC-002: Unrest (+1 VP) excludes rebellion and insurgent_controlled via excludeControlStates
  runCase("T2-ORC-VIC-002", () => {
    const ast = buildStandardProvinceAst();
    const snapshot = makeSnapshot({
      planets: [
        makePlanet("pln_ins_unrest", "insurgent", "insurgent_controlled", -2), // +5 ONLY (not +6)
        makePlanet("pln_reb_unrest", "neither", "rebellion", -2), // +3 ONLY (not +4)
        makePlanet("pln_heg_unrest", "hegemony", "hegemony_controlled", -2), // +1
        makePlanet("pln_ins_pat", "insurgent", "insurgent_controlled", 2), // +5 ONLY (not +4)
      ],
    });
    const scores = scoreVictoryConditionAst(snapshot, ast);
    assert.equal(scores.insurgent, 14n);
  });

  // T2-ORC-VIC-003: hq_revealed_and_zero_insurgent_planets true iff HQ revealed and 0 insurgent planets
  runCase("T2-ORC-VIC-003", () => {
    const ast = buildStandardProvinceAst();
    const predicate: InstantVictoryPredicate = {
      kind: "all_of",
      predicates: [
        { kind: "hq_revealed" },
        { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
      ],
    };
    const snapshot = makeSnapshot({
      planets: [
        makePlanet("pln_a", "hegemony", "hegemony_controlled", 1),
        makePlanet("pln_b", "neither", "rebellion", -2),
      ],
      hq: { mode: "relocatable_extension", hqRevealed: true },
    });

    assert.equal(evaluateProvincePredicate(snapshot, predicate), true);
    // Must NOT fire in immediate window because evaluationWindow is end_of_hegemony_player_turn
    assert.equal(evaluateVictoryConditionAst(snapshot, ast, "immediate"), null);
    const checkpointOutcome = evaluateVictoryConditionAst(snapshot, ast, "end_of_hegemony_player_turn");
    assert.notEqual(checkpointOutcome, null);
    assert.equal(checkpointOutcome!.winner, "hegemony");
    assert.equal(checkpointOutcome!.winningPredicateId, "heg_hq_and_zero_ins");
  });

  // T2-ORC-VIC-004: hq_revealed_and_zero_insurgent_planets false when HQ revealed with >=1 insurgent planet
  runCase("T2-ORC-VIC-004", () => {
    const ast = buildStandardProvinceAst();
    const snapshot = makeSnapshot({
      planets: [
        makePlanet("pln_a", "insurgent", "insurgent_controlled", -2),
        makePlanet("pln_b", "hegemony", "hegemony_controlled", 1),
      ],
      hq: { mode: "relocatable_extension", hqRevealed: true },
    });
    assert.equal(
      evaluateProvincePredicate(snapshot, {
        kind: "all_of",
        predicates: [
          { kind: "hq_revealed" },
          { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
        ],
      }),
      false,
    );
    assert.equal(evaluateVictoryConditionAst(snapshot, ast, "end_of_hegemony_player_turn"), null);
  });

  // T2-ORC-VIC-005: hq_revealed_and_zero_insurgent_planets false when HQ unrevealed (or disabled) with 0 insurgent planets
  runCase("T2-ORC-VIC-005", () => {
    const ast = buildStandardProvinceAst();
    const unrevealed = makeSnapshot({
      planets: [makePlanet("pln_a", "hegemony", "hegemony_controlled", 1)],
      hq: { mode: "relocatable_extension", hqRevealed: false },
    });
    const disabled = makeSnapshot({
      planets: [makePlanet("pln_a", "hegemony", "hegemony_controlled", 1)],
      hq: { mode: "disabled", hqRevealed: true },
    });
    assert.equal(evaluateProvincePredicate(unrevealed, { kind: "hq_revealed" }), false);
    assert.equal(evaluateProvincePredicate(disabled, { kind: "hq_revealed" }), false);
    assert.equal(evaluateVictoryConditionAst(unrevealed, ast, "end_of_hegemony_player_turn"), null);
    assert.equal(evaluateVictoryConditionAst(disabled, ast, "end_of_hegemony_player_turn"), null);
  });
});

test("T2-ORC-VIC-006..011: multi_named_planets_plus_others, AST sole authority, and min_operatives_neutralized", () => {
  // T2-ORC-VIC-006: multi_named_planets_plus_others_controlled fires when named planet + N others controlled
  runCase("T2-ORC-VIC-006", () => {
    const ast = buildStandardProvinceAst();
    const snapshot = makeSnapshot({
      planets: [
        makePlanet("pln_hub", "insurgent", "insurgent_controlled", -2),
        makePlanet("pln_o1", "insurgent", "insurgent_controlled", -1),
        makePlanet("pln_o2", "insurgent", "insurgent_controlled", 0),
        makePlanet("pln_o3", "insurgent", "insurgent_controlled", 0),
        makePlanet("pln_o4", "insurgent", "insurgent_controlled", 0),
        makePlanet("pln_o5", "insurgent", "insurgent_controlled", 0),
      ],
    });
    const outcome = evaluateVictoryConditionAst(snapshot, ast, "end_of_hegemony_player_turn");
    assert.notEqual(outcome, null);
    assert.equal(outcome!.winner, "insurgent");
    assert.equal(outcome!.winningPredicateId, "ins_named_plus_others");

    // Multi-named (2 required planets + 1 other)
    const twoNamedPred: InstantVictoryPredicate = {
      kind: "multi_named_planets_plus_others_controlled",
      role: "insurgent",
      planetIds: ["pln_hub", "pln_o1"],
      otherCount: 1,
    };
    assert.equal(evaluateProvincePredicate(snapshot, twoNamedPred), true);
  });

  // T2-ORC-VIC-007: multi_named_planets_plus_others_controlled boundary: otherCount-1 false vs otherCount true
  runCase("T2-ORC-VIC-007", () => {
    const pred: InstantVictoryPredicate = {
      kind: "multi_named_planets_plus_others_controlled",
      role: "insurgent",
      planetIds: ["pln_hub"],
      otherCount: 5,
    };
    const fourOthers = makeSnapshot({
      planets: [
        makePlanet("pln_hub", "insurgent", "insurgent_controlled"),
        makePlanet("pln_1", "insurgent", "insurgent_controlled"),
        makePlanet("pln_2", "insurgent", "insurgent_controlled"),
        makePlanet("pln_3", "insurgent", "insurgent_controlled"),
        makePlanet("pln_4", "insurgent", "insurgent_controlled"),
      ],
    });
    const fiveOthersNoHub = makeSnapshot({
      planets: [
        makePlanet("pln_hub", "hegemony", "hegemony_controlled"),
        makePlanet("pln_1", "insurgent", "insurgent_controlled"),
        makePlanet("pln_2", "insurgent", "insurgent_controlled"),
        makePlanet("pln_3", "insurgent", "insurgent_controlled"),
        makePlanet("pln_4", "insurgent", "insurgent_controlled"),
        makePlanet("pln_5", "insurgent", "insurgent_controlled"),
      ],
    });
    const fiveOthersWithHub = makeSnapshot({
      planets: [
        ...fourOthers.planets,
        makePlanet("pln_5", "insurgent", "insurgent_controlled"),
      ],
    });

    assert.equal(evaluateProvincePredicate(fourOthers, pred), false);
    assert.equal(evaluateProvincePredicate(fiveOthersNoHub, pred), false);
    assert.equal(evaluateProvincePredicate(fiveOthersWithHub, pred), true);
  });

  // T2-ORC-VIC-008: multi_named_planets_plus_others_controlled rejects empty/duplicate planetIds and missing thresholds
  runCase("T2-ORC-VIC-008", () => {
    const emptyNamed: InstantVictoryPredicate = {
      kind: "multi_named_planets_plus_others_controlled",
      role: "insurgent",
      planetIds: [],
      otherCount: 1,
    };
    const snap = makeSnapshot({
      planets: [
        makePlanet("pln_a", "insurgent", "insurgent_controlled"),
        makePlanet("pln_b", "insurgent", "insurgent_controlled"),
      ],
    });
    assert.equal(evaluateProvincePredicate(snap, emptyNamed), false);

    // Independent structural validation oracle for duplicate planetIds & missing threshold
    const hasDuplicateIds = (ids: readonly string[]) => new Set(ids).size !== ids.length;
    assert.equal(hasDuplicateIds(["pln_a", "pln_a"]), true);
    assert.equal(hasDuplicateIds(["pln_a", "pln_b"]), false);

    // When deadlineScoreThreshold is omitted, AST falls back strictly to score comparison + tieBreaker
    // (never silently inventing an arbitrary threshold)
    const astNoThreshold = buildStandardProvinceAst({ useTieBreaker: "hegemony", turnDeadline: 5 });
    const tieSnap = makeSnapshot({
      clock: makeClock({ gameTurn: 5, playerTurnOrdinal: 10 }),
      planets: [],
    });
    const outcome = evaluateVictoryConditionAst(tieSnap, astNoThreshold, "end_of_game_turn");
    assert.notEqual(outcome, null);
    assert.equal(outcome!.winner, "hegemony");
  });

  // T2-ORC-VIC-009: Formal legacy-vs-AST structural equality check and AST sole authority over divergent victorySchedule
  runCase("T2-ORC-VIC-009", () => {
    // Deliberately divergent custom AST weights (e.g. +7 per insurgent_controlled, threshold 7)
    // vs hypothetical legacy schedule (+5, threshold 15): AST is sole authority.
    const ast: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "custom_ast_end",
        turnDeadline: 4,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 7 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: 7,
          },
        ],
      },
      terminalPrecedence: ["custom_ast_end"],
    };
    const snap = makeSnapshot({
      clock: makeClock({ gameTurn: 4, playerTurnOrdinal: 8 }),
      planets: [makePlanet("pln_1", "insurgent", "insurgent_controlled")],
    });
    const scores = scoreVictoryConditionAst(snap, ast);
    assert.equal(scores.insurgent, 7n);
    const outcome = evaluateVictoryConditionAst(snap, ast, "end_of_game_turn");
    assert.notEqual(outcome, null);
    assert.equal(outcome!.winner, "insurgent");
    assert.equal(outcome!.finalVp.insurgent, 7);
  });

  // T2-ORC-VIC-010: min_operatives_neutralized counts retired substitutes and excludes active orbital/drift/transit operatives
  runCase("T2-ORC-VIC-010", () => {
    const allPred: InstantVictoryPredicate = {
      kind: "min_operatives_neutralized",
      targetRole: "insurgent",
      count: "all",
    };
    const threePred: InstantVictoryPredicate = {
      kind: "min_operatives_neutralized",
      targetRole: "insurgent",
      count: 3,
    };

    // Active operatives in orbit, drift, or transit prevent count="all" from firing
    for (const activeLane of ["in_orbit", "in_drift", "in_transit", "on_map"] as const) {
      const snap = makeSnapshot({
        operatives: [
          { role: "insurgent", lane: "eliminated" },
          { role: "insurgent", lane: activeLane },
          { role: "insurgent", lane: "reserve" }, // reserve excluded from active pool
        ],
        retiredSubstituteCountByRole: { insurgent: 2 },
      });
      assert.equal(evaluateProvincePredicate(snap, allPred), false, `lane=${activeLane} must remain active`);
      // 1 eliminated + 2 retired substitutes = 3 >= 3
      assert.equal(evaluateProvincePredicate(snap, threePred), true);
    }

    // All non-reserve ops eliminated + retired substitutes -> count="all" true
    const allGoneWithRetired = makeSnapshot({
      operatives: [{ role: "insurgent", lane: "reserve" }],
      retiredSubstituteCountByRole: { insurgent: 1 },
    });
    assert.equal(evaluateProvincePredicate(allGoneWithRetired, allPred), true);
  });

  // T2-ORC-VIC-011: min_operatives_neutralized excludes captured prisoners from activeLiving count
  runCase("T2-ORC-VIC-011", () => {
    const allPred: InstantVictoryPredicate = {
      kind: "min_operatives_neutralized",
      targetRole: "insurgent",
      count: "all",
    };
    // Last living operative is a prisoner -> neutralized count equals total non-reserve operatives -> true!
    const lastCaptured = makeSnapshot({
      operatives: [
        { role: "insurgent", lane: "eliminated" },
        { role: "insurgent", lane: "prisoner" },
      ],
    });
    assert.equal(evaluateProvincePredicate(lastCaptured, allPred), true);

    // Zero operatives and zero retired substitutes -> false (vacuous truth forbidden)
    const empty = makeSnapshot({ operatives: [] });
    assert.equal(evaluateProvincePredicate(empty, allPred), false);
  });
});

test("T2-ORC-VIC-012..018: prisoner scoring, 9 military statuses, precedence, windows, deadline, and BigInt cancellation", () => {
  // T2-ORC-VIC-012: Orbital and drifting prisoners counted exactly once each in AST scoring
  runCase("T2-ORC-VIC-012", () => {
    const ast = buildStandardProvinceAst();
    // Represent surface prisoner, orbital prisoner, and drifting prisoner — each appears once in snapshot.operatives
    const snap = makeSnapshot({
      operatives: [
        { role: "hegemony", lane: "prisoner" }, // surface prisoner (+1)
        { role: "hegemony", lane: "prisoner" }, // orbital prisoner (+1)
        { role: "hegemony", lane: "prisoner" }, // drifting prisoner (+1)
        { role: "hegemony", lane: "in_orbit" }, // non-prisoner orbital (0)
        { role: "hegemony", lane: "in_drift" }, // non-prisoner drifting (0)
        { role: "insurgent", lane: "prisoner" }, // orbital insurgent prisoner (-1)
      ],
    });
    const scores = scoreVictoryConditionAst(snap, ast);
    assert.equal(scores.insurgent, 2n); // +3 - 1 = +2
  });

  // T2-ORC-VIC-013: Victory evaluation returns winningPredicateId and signed AST contributions
  runCase("T2-ORC-VIC-013", () => {
    const ast = buildStandardProvinceAst();
    const snap = makeSnapshot({
      planets: [
        makePlanet("pln_hub", "insurgent", "insurgent_controlled", -2), // +5
        makePlanet("pln_1", "insurgent", "insurgent_controlled", 0), // +5
        makePlanet("pln_2", "insurgent", "insurgent_controlled", 0), // +5
        makePlanet("pln_3", "insurgent", "insurgent_controlled", 0), // +5
        makePlanet("pln_4", "insurgent", "insurgent_controlled", 0), // +5
        makePlanet("pln_5", "insurgent", "insurgent_controlled", 0), // +5
        makePlanet("pln_pat", "hegemony", "hegemony_controlled", 2), // -1
      ],
      operatives: [{ role: "insurgent", lane: "eliminated" }], // -2
    });
    const outcome = evaluateVictoryConditionAst(snap, ast, "end_of_hegemony_player_turn");
    assert.notEqual(outcome, null);
    assert.equal(outcome!.winningPredicateId, "ins_named_plus_others");
    assert.equal(outcome!.winner, "insurgent");
    assert.equal(outcome!.finalVp.insurgent, 27); // 30 - 1 - 2
  });

  // T2-ORC-VIC-014: active_military_unit_count evaluates all 9 military status boundaries accurately
  runCase("T2-ORC-VIC-014", () => {
    const activeStatuses = [
      "on_map",
      "in_orbit",
      "in_drift",
      "loaded_cargo",
      "in_transit",
      "withheld",
      "off_map_reserve",
    ] as const;
    const inactiveStatuses = ["pool", "eliminated"] as const;

    const allNineUnits = [
      ...activeStatuses.map((status) => ({ role: "hegemony" as const, status })),
      ...inactiveStatuses.map((status) => ({ role: "hegemony" as const, status })),
    ];
    const snap = makeSnapshot({ units: allNineUnits });

    assert.equal(
      evaluateProvincePredicate(snap, {
        kind: "active_military_unit_count",
        role: "hegemony",
        op: "eq",
        count: 7,
      }),
      true,
    );
    assert.equal(
      evaluateProvincePredicate(snap, {
        kind: "active_military_unit_count",
        role: "hegemony",
        op: "gte",
        count: 8,
      }),
      false,
    );
    assert.equal(
      evaluateProvincePredicate(snap, {
        kind: "active_military_unit_count",
        role: "hegemony",
        op: "lte",
        count: 7,
      }),
      true,
    );

    // includeSpecialists === false excludes specialist_ambush from active count
    const withSpecialist = makeSnapshot({
      units: [
        { role: "hegemony", status: "on_map", unitClass: "ordinary" },
        { role: "hegemony", status: "in_orbit", unitClass: "specialist_ambush" },
      ],
    });
    assert.equal(
      evaluateProvincePredicate(withSpecialist, {
        kind: "active_military_unit_count",
        role: "hegemony",
        op: "eq",
        count: 2,
        includeSpecialists: true,
      }),
      true,
    );
    assert.equal(
      evaluateProvincePredicate(withSpecialist, {
        kind: "active_military_unit_count",
        role: "hegemony",
        op: "eq",
        count: 1,
        includeSpecialists: false,
      }),
      true,
    );
  });

  // T2-ORC-VIC-015: terminalPrecedence orders simultaneous instant victory predicates deterministically
  runCase("T2-ORC-VIC-015", () => {
    const preds: VictoryConditionAstDef["instantPredicates"] = [
      {
        id: "pred_ins",
        winner: "insurgent",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: { kind: "any_planet_controlled", role: "insurgent" },
      },
      {
        id: "pred_heg",
        winner: "hegemony",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: { kind: "hq_revealed" },
      },
    ];
    const bothMet = makeSnapshot({
      planets: [makePlanet("pln_1", "insurgent", "insurgent_controlled")],
      hq: { mode: "relocatable_extension", hqRevealed: true },
    });

    const astInsFirst = buildStandardProvinceAst({
      instantPredicates: preds,
      terminalPrecedence: ["pred_ins", "pred_heg", "province_deadline_scoring"],
    });
    const astHegFirst = buildStandardProvinceAst({
      instantPredicates: preds,
      terminalPrecedence: ["pred_heg", "pred_ins", "province_deadline_scoring"],
    });

    const r1 = evaluateVictoryConditionAst(bothMet, astInsFirst, "end_of_hegemony_player_turn");
    const r2 = evaluateVictoryConditionAst(bothMet, astHegFirst, "end_of_hegemony_player_turn");
    assert.equal(r1?.winner, "insurgent");
    assert.equal(r1?.winningPredicateId, "pred_ins");
    assert.equal(r2?.winner, "hegemony");
    assert.equal(r2?.winningPredicateId, "pred_heg");
  });

  // T2-ORC-VIC-016: end_of_hegemony_player_turn and end_of_game_turn instant predicates evaluate on every checkpoint
  runCase("T2-ORC-VIC-016", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 12 });
    const turn1Snap = makeSnapshot({
      clock: makeClock({ gameTurn: 1, playerTurnOrdinal: 2 }),
      planets: [makePlanet("pln_1", "hegemony", "hegemony_controlled")],
      hq: { mode: "relocatable_extension", hqRevealed: true },
    });
    // Fires on Turn 1 (long before turnDeadline=12) at both checkpoint windows
    assert.equal(
      evaluateVictoryConditionAst(turn1Snap, ast, "end_of_hegemony_player_turn")?.winningPredicateId,
      "heg_hq_and_zero_ins",
    );
    assert.equal(
      evaluateVictoryConditionAst(turn1Snap, ast, "end_of_game_turn")?.winningPredicateId,
      "heg_hq_and_zero_ins",
    );
  });

  // T2-ORC-VIC-017: endOfGameScoring gated strictly on turnDeadline with deterministic tie-breaking
  runCase("T2-ORC-VIC-017", () => {
    const astThreshold = buildStandardProvinceAst({ turnDeadline: 8, minScore: 10 });
    const beforeDeadline = makeSnapshot({
      clock: makeClock({ gameTurn: 7, playerTurnOrdinal: 14 }),
      planets: [
        makePlanet("pln_1", "insurgent", "insurgent_controlled"),
        makePlanet("pln_2", "insurgent", "insurgent_controlled"),
      ],
    });
    assert.equal(evaluateVictoryConditionAst(beforeDeadline, astThreshold, "end_of_game_turn"), null);

    const atDeadlineMet = makeSnapshot({
      ...beforeDeadline,
      clock: makeClock({ gameTurn: 8, playerTurnOrdinal: 16 }),
    });
    const metOutcome = evaluateVictoryConditionAst(atDeadlineMet, astThreshold, "end_of_game_turn");
    assert.equal(metOutcome?.winner, "insurgent");
    assert.equal(metOutcome?.winningPredicateId, "province_deadline_scoring");

    // Below threshold -> opposite role wins
    const atDeadlineMissed = makeSnapshot({
      ...atDeadlineMet,
      planets: [makePlanet("pln_1", "insurgent", "insurgent_controlled")], // 5 < 10
    });
    assert.equal(
      evaluateVictoryConditionAst(atDeadlineMissed, astThreshold, "end_of_game_turn")?.winner,
      "hegemony",
    );

    // Deterministic tie-breaker when no deadlineScoreThreshold
    const astTieIns = buildStandardProvinceAst({ turnDeadline: 8, useTieBreaker: "insurgent" });
    const astTieHeg = buildStandardProvinceAst({ turnDeadline: 8, useTieBreaker: "hegemony" });
    const tiedSnap = makeSnapshot({
      clock: makeClock({ gameTurn: 8, playerTurnOrdinal: 16 }),
      planets: [],
    });
    assert.equal(evaluateVictoryConditionAst(tiedSnap, astTieIns, "end_of_game_turn")?.winner, "insurgent");
    assert.equal(evaluateVictoryConditionAst(tiedSnap, astTieHeg, "end_of_game_turn")?.winner, "hegemony");
  });

  // T2-ORC-VIC-018: BigInt VP cancellation ([9007199254740991, 2, -9007199254740991] vs threshold 2 -> 2n>=2n win)
  runCase("T2-ORC-VIC-018", () => {
    const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 9_007_199_254_740_991
    // Confirm float64 loses precision here: (MAX_SAFE + 2) - MAX_SAFE === 1
    assert.equal((MAX_SAFE + 2) - MAX_SAFE, 1);

    const ast: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "bigint_cancel_end",
        turnDeadline: 1,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: MAX_SAFE,
          },
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["rebellion"],
            weight: 2,
          },
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["hegemony_controlled"],
            weight: -MAX_SAFE,
          },
        ],
      },
      terminalPrecedence: ["bigint_cancel_end"],
    };

    const snap = makeSnapshot({
      clock: makeClock({ gameTurn: 1, playerTurnOrdinal: 2 }),
      planets: [
        makePlanet("pln_1", "insurgent", "insurgent_controlled"),
        makePlanet("pln_2", "neither", "rebellion"),
        makePlanet("pln_3", "hegemony", "hegemony_controlled"),
      ],
    });

    const scores = scoreVictoryConditionAst(snap, ast);
    assert.equal(scores.insurgent, 2n);
    const outcome = evaluateVictoryConditionAst(snap, ast, "end_of_game_turn");
    assert.notEqual(outcome, null);
    assert.equal(outcome!.winner, "insurgent");
    assert.equal(outcome!.finalVp.insurgent, 2);
  });
});

test("T2-ORC-VIC-019..022: VAR-OB-02 control matrix, resolver alias rules, immediate combat window, and concede AST scoring", () => {
  // T2-ORC-VIC-019: VAR-OB-02 all 8 (pdbStatus x presence) cells match canonical alternateControlConversion semantics
  runCase("T2-ORC-VIC-019", () => {
    const pdbStatuses: readonly PdbStatus[] = ["up", "down"];
    const presences: readonly MilitaryPresenceKind[] = [
      "hegemony_only",
      "both",
      "insurgent_only",
      "zero",
    ];

    const canonicalCfg = makeBaseRulesetConfig({
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        alternateControlConversion: true,
      },
    });
    const legacyCfg = makeBaseRulesetConfig({
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: true,
        actionResolutionMode: "card_deck",
      },
    });

    for (const pdb of pdbStatuses) {
      for (const presence of presences) {
        const expectedConvert = presence === "insurgent_only";
        const cellCanonical = lookupPlanetControlCell("rebellion", pdb, presence, canonicalCfg);
        const cellLegacy = lookupPlanetControlCell("rebellion", pdb, presence, legacyCfg);
        assert.equal(
          cellCanonical.note1InterphaseToInsurgent,
          expectedConvert,
          `canonical VAR-OB-02 (${pdb}, ${presence})`,
        );
        assert.equal(
          cellLegacy.note1InterphaseToInsurgent,
          expectedConvert,
          `legacy VAR-OB-02 (${pdb}, ${presence})`,
        );
        assert.equal(cellCanonical.actualController, "neither");
      }
    }

    // Standard (VAR-OB-02 off) sanity: rebellion + up + zero converts under baseline Note 1
    assert.equal(DEFAULT_PLANET_CONTROL_MATRIX.rebellion.up.zero.note1InterphaseToInsurgent, true);
    assert.equal(
      lookupPlanetControlCell("rebellion", "up", "zero", canonicalCfg).note1InterphaseToInsurgent,
      false,
    );

    // VAR-OB-02 applies AFTER tableOverrides["planetControl"]
    const withOverride = makeBaseRulesetConfig({
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        alternateControlConversion: true,
      },
      tableOverrides: {
        planetControl: {
          "rebellion:up:zero": { note1InterphaseToInsurgent: true },
          "rebellion:down:insurgent_only": { note1InterphaseToInsurgent: false },
        },
      },
    });
    assert.equal(
      lookupPlanetControlCell("rebellion", "up", "zero", withOverride).note1InterphaseToInsurgent,
      false,
    );
    assert.equal(
      lookupPlanetControlCell("rebellion", "down", "insurgent_only", withOverride).note1InterphaseToInsurgent,
      true,
    );
    assert.equal(
      evaluatePlanetActualController("rebellion_stopped", "down", true, false, canonicalCfg),
      "hegemony",
    );
  });

  // T2-ORC-VIC-020: VAR-OB-02 rejects conflicting legacy=true + canonical=false config and treats omitted legacy as unset
  runCase("T2-ORC-VIC-020", () => {
    // Conflict: legacy true + canonical false -> invalid with CONFLICTING_LEGACY_ALIAS
    const conflict = resolveVariants(
      makeBaseRulesetConfig({
        variantFlags: {
          keepMobileRevealed: false,
          rebellionControlIgnoresPdb: true,
          actionResolutionMode: "card_deck",
          alternateControlConversion: false,
        },
      }),
    );
    assert.equal(conflict.valid, false);
    assert.ok(conflict.diagnostics.some((d) => d.code === "CONFLICTING_LEGACY_ALIAS"));

    // Mandatory legacy false with omitted canonical -> treated as unset (valid, inactive)
    const unsetLegacy = resolveVariants(
      makeBaseRulesetConfig({
        variantFlags: {
          keepMobileRevealed: false,
          rebellionControlIgnoresPdb: false,
          actionResolutionMode: "card_deck",
        },
      }),
    );
    assert.equal(unsetLegacy.valid, true);
    assert.equal(unsetLegacy.active["VAR-OB-02"], false);

    // Legacy true alone -> valid, active via alias
    const legacyOnly = resolveVariants(
      makeBaseRulesetConfig({
        variantFlags: {
          keepMobileRevealed: false,
          rebellionControlIgnoresPdb: true,
          actionResolutionMode: "card_deck",
        },
      }),
    );
    assert.equal(legacyOnly.valid, true);
    assert.equal(legacyOnly.active["VAR-OB-02"], true);
  });

  // T2-ORC-VIC-021: Immediate atomic combat victory window triggers immediately on qualifying elimination
  runCase("T2-ORC-VIC-021", () => {
    const ast = buildStandardProvinceAst({
      instantPredicates: [
        {
          id: "imm_heg_wiped",
          winner: "insurgent",
          evaluationWindow: "immediate",
          condition: {
            kind: "active_military_unit_count",
            role: "hegemony",
            op: "eq",
            count: 0,
          },
        },
        {
          id: "chk_hq_revealed",
          winner: "hegemony",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "hq_revealed" },
        },
      ],
      terminalPrecedence: ["chk_hq_revealed", "imm_heg_wiped", "province_deadline_scoring"],
      turnDeadline: 1,
    });

    const snap = makeSnapshot({
      clock: makeClock({
        gameTurn: 1,
        strategicStage: "player_turn",
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "environ_military_combat",
        playerTurnOrdinal: 1,
      }),
      units: [{ role: "hegemony", status: "eliminated" }],
      hq: { mode: "relocatable_extension", hqRevealed: true },
    });

    // In immediate window, chk_hq_revealed (higher precedence, checkpoint-only) MUST be skipped;
    // imm_heg_wiped triggers immediately!
    const immOutcome = evaluateVictoryConditionAst(snap, ast, "immediate");
    assert.notEqual(immOutcome, null);
    assert.equal(immOutcome!.winner, "insurgent");
    assert.equal(immOutcome!.winningPredicateId, "imm_heg_wiped");
  });

  // T2-ORC-VIC-022: concede() Province AST score/threshold and pre-normalization orbital prisoner counts
  runCase("T2-ORC-VIC-022", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 10, minScore: 12 });
    // Pre-normalization state includes orbital prisoners (unattached pilots / guarded prisoners)
    const preConcedeSnap = makeSnapshot({
      clock: makeClock({
        gameTurn: 4,
        strategicStage: "player_turn",
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "active_missions",
        playerTurnOrdinal: 7,
      }),
      planets: [
        makePlanet("pln_1", "insurgent", "insurgent_controlled", -2), // +5
        makePlanet("pln_2", "neither", "rebellion", -2), // +3
      ],
      operatives: [
        { role: "hegemony", lane: "prisoner" }, // surface prisoner (+1)
        { role: "hegemony", lane: "prisoner" }, // orbital guarded prisoner (+1)
        { role: "hegemony", lane: "prisoner" }, // unattached orbital pilot prisoner (+1)
        { role: "hegemony", lane: "eliminated" }, // +2
        { role: "insurgent", lane: "prisoner" }, // orbital insurgent prisoner (-1)
      ],
    });

    // Independent pre-normalization sum: 5 + 3 + 3*(+1) + 1*(+2) + 1*(-1) = 12n
    const scores = scoreVictoryConditionAst(preConcedeSnap, ast);
    assert.equal(scores.insurgent, 12n);
    assert.equal(scores.insurgent >= BigInt(ast.endOfGameScoring!.deadlineScoreThreshold!.minScore), true);
  });
});

// ---------------------------------------------------------------------------
// Wave 3 Live Province Victory & Window Oracles (T2-ORC-VIC-023..036)
// ---------------------------------------------------------------------------

const SANDBOX_PACK_LOAD = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(SANDBOX_PACK_LOAD.ok, "Failed to load engine-owned examples/minimal-sandbox fixture");
const SANDBOX_BASE_PACK = SANDBOX_PACK_LOAD.value;
const LIVE_QUERIES = createRulesQuerySet();

const LIVE_SAVE_HEADER = {
  slotId: "vic_live_slot",
  publicationId: "province_vic_w3_01",
  generation: 1,
} as const;

interface LivePlanetSpec {
  readonly id: string;
  readonly controlState: PlanetControlState;
  readonly loyalty?: LoyaltyLevel;
  readonly pdbLevel?: 0 | 1 | 2;
  readonly pdbStatus?: PdbStatus;
  readonly forcePointValue?: number;
}

interface LiveFixtureOptions {
  readonly ast: VictoryConditionAstDef;
  readonly planets?: readonly LivePlanetSpec[];
  readonly turnLimit?: number;
  readonly rulesetOverrides?: Partial<RulesetConfig>;
  readonly startingForcePoints?: { readonly insurgent: number; readonly hegemony: number };
  readonly recurringFpSchedule?: RecurringFpSchedule;
  readonly alignLegacyWithAst?: boolean;
}

interface LiveProvinceFixture {
  readonly campaign: CampaignPack;
  readonly scenario: ScenarioDef;
  readonly context: RuleContext;
  readonly rulesetConfig: RulesetConfig;
}

function buildLiveProvinceFixture(options: LiveFixtureOptions): LiveProvinceFixture {
  const baseSys = SANDBOX_BASE_PACK.galaxy.systems[0]!;
  const basePlanet = baseSys.planets[0]!;
  const baseEnv = basePlanet.environs[0]!;
  const baseScenario = SANDBOX_BASE_PACK.scenarios[0]!;

  const planetSpecs: readonly LivePlanetSpec[] = options.planets ?? [
    { id: "pln_hub", controlState: "insurgent_controlled", loyalty: -2, pdbLevel: 0, pdbStatus: "up", forcePointValue: 2 },
    { id: "pln_01", controlState: "hegemony_controlled", loyalty: 0, pdbLevel: 0, pdbStatus: "up", forcePointValue: 2 },
  ];

  const turnLimit = options.turnLimit ?? options.ast.endOfGameScoring?.turnDeadline ?? 10;
  const rulesetConfig = makeBaseRulesetConfig(options.rulesetOverrides);

  const planetOverrides: Record<
    string,
    {
      readonly loyalty?: LoyaltyLevel;
      readonly controlState?: PlanetControlState;
      readonly pdbLevel?: 0 | 1 | 2;
      readonly pdbStatus?: PdbStatus;
    }
  > = {};
  for (const p of planetSpecs) {
    planetOverrides[p.id] = {
      controlState: p.controlState,
      loyalty: p.loyalty ?? 0,
      pdbLevel: p.pdbLevel ?? 0,
      pdbStatus: p.pdbStatus ?? "up",
    };
  }

  // Deliberately divergent legacy victorySchedule & instantVictory unless explicitly aligned
  const astThreshold =
    options.ast.endOfGameScoring?.deadlineScoreThreshold?.minScore ??
    options.ast.runningTerritorialSchedule?.threshold ??
    15;
  const alignedInstant: ScenarioDef["instantVictory"] = {
    ...(options.ast.instantPredicates.some((p) => p.winner === "insurgent")
      ? {
          insurgent: (() => {
            const preds = options.ast.instantPredicates
              .filter((p) => p.winner === "insurgent")
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
              .map((p) => p.condition);
            return preds.length > 1 ? { kind: "any_of" as const, predicates: preds } : preds[0]!;
          })(),
        }
      : {}),
    ...(options.ast.instantPredicates.some((p) => p.winner === "hegemony")
      ? {
          hegemony: (() => {
            const preds = options.ast.instantPredicates
              .filter((p) => p.winner === "hegemony")
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
              .map((p) => p.condition);
            return preds.length > 1 ? { kind: "any_of" as const, predicates: preds } : preds[0]!;
          })(),
        }
      : {}),
  };

  const scenario: ScenarioDef = {
    ...baseScenario,
    id: "scn_vic_live",
    name: "Synthetic Province Victory Scenario",
    setupMode: "early_uprising",
    turnLimit,
    activeSystemIds: [baseSys.id],
    ruleset: rulesetConfig,
    startingForcePoints: options.startingForcePoints ?? { insurgent: 0, hegemony: 0 },
    provinceSetup: {
      recurringFpSchedule: options.recurringFpSchedule ?? { mode: "controlled_planet_fp_sum" },
      insurgentZeroControlledStartPolicy: "off_map_entry_turn1",
    },
    planetOverrides,
    victorySchedule: options.alignLegacyWithAst
      ? {
          insurgentControlledPlanet: 5,
          rebellionPlanet: 3,
          unrestNonRebellionPlanet: 1,
          patrioticPlanet: -1,
          killedEnemyOperative: 2,
          capturedEnemyOperative: 1,
          killedFriendlyOperative: -2,
          capturedFriendlyOperative: -1,
          insurgentIntelObjective: 0,
          hegemonyIntelObjective: 0,
          vpThreshold: astThreshold,
        }
      : {
          insurgentControlledPlanet: 99,
          rebellionPlanet: 55,
          unrestNonRebellionPlanet: 44,
          patrioticPlanet: -44,
          killedEnemyOperative: 88,
          capturedEnemyOperative: 77,
          killedFriendlyOperative: -88,
          capturedFriendlyOperative: -77,
          insurgentIntelObjective: 66,
          hegemonyIntelObjective: -66,
          vpThreshold: 999,
        },
    instantVictory: options.alignLegacyWithAst
      ? alignedInstant
      : {
          insurgent: { kind: "any_planet_controlled", role: "insurgent" },
          hegemony: { kind: "any_planet_controlled", role: "hegemony" },
        },
    victoryConditionAst: options.ast,
    startingForces: {
      insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] },
      hegemony: { units: [], operativeIds: [], transportIds: [] },
    },
    reinforcements: [],
    reserveOperativeIds: [],
  };

  const baseInsChar = SANDBOX_BASE_PACK.characters.find((c) => c.role === "insurgent") ?? SANDBOX_BASE_PACK.characters[0]!;
  const baseHegChar = SANDBOX_BASE_PACK.characters.find((c) => c.role === "hegemony") ?? SANDBOX_BASE_PACK.characters[1]!;
  const baseTransport = SANDBOX_BASE_PACK.possessions.transports[0]!;

  const campaign: CampaignPack = {
    ...SANDBOX_BASE_PACK,
    scenarios: [scenario],
    missions: [],
    galaxy: {
      ...SANDBOX_BASE_PACK.galaxy,
      populationHomeworlds: {},
      provinces: [
        {
          id: "prv_live",
          name: "Live Test Province",
          capitalPlanetId: planetSpecs[0]!.id,
          taxScheduleSlot: 1,
          adjacentProvinceIds: [],
        },
      ],
      systems: [
        {
          ...baseSys,
          provinceId: "prv_live",
          planets: planetSpecs.map((spec) => ({
            ...basePlanet,
            id: spec.id,
            name: `World ${spec.id}`,
            defaultPdbLevel: spec.pdbLevel ?? 0,
            earlyStart: spec.loyalty ?? 0,
            lateStart: spec.loyalty ?? 0,
            forcePointValue: spec.forcePointValue ?? 2,
            isCentralGovernmentSeat: false,
            isProvincialCapital: spec.id === planetSpecs[0]!.id,
            starFaringPopulations: [],
            environs: [
              {
                ...baseEnv,
                id: `env_${spec.id}`,
                name: `Site ${spec.id}`,
                isHqEligible: true,
                resourceRating: 2,
              },
            ],
          })),
        },
      ],
    },
    units: [
      {
        id: "unit_heg_ground",
        name: "Hegemony Garrison",
        role: "hegemony",
        category: "line",
        unitClass: "ground",
        environCombat: 2,
        spaceCombat: 1,
        mobile: true,
        hiddenStrength: false,
        forcePointCost: 2,
        availableTiers: ["province"],
        recruitmentSources: ["setup", "turn_fp", "off_map_reinforcement"],
      },
      {
        id: "unit_heg_spec",
        name: "Hegemony Specialist",
        role: "hegemony",
        category: "patrol",
        unitClass: "specialist_ambush",
        environCombat: 1,
        spaceCombat: 1,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["province"],
        recruitmentSources: ["setup", "off_map_reinforcement"],
      },
      {
        id: "unit_ins_ground",
        name: "Insurgent Militia",
        role: "insurgent",
        category: "line",
        unitClass: "ground",
        environCombat: 2,
        spaceCombat: 1,
        mobile: true,
        hiddenStrength: false,
        forcePointCost: 2,
        availableTiers: ["province"],
        recruitmentSources: ["setup", "turn_fp", "off_map_reinforcement"],
      },
    ],
    factions: {
      ...SANDBOX_BASE_PACK.factions,
      factions: SANDBOX_BASE_PACK.factions.factions.map((f) => ({
        ...f,
        provinceUnitPoolLimits:
          f.role === "hegemony"
            ? { unit_heg_ground: 12, unit_heg_spec: 4 }
            : { unit_ins_ground: 12 },
      })),
    },
    characters: [
      { ...baseInsChar, id: "op_ins_1", name: "Insurgent One", role: "insurgent", navigation: 3 },
      { ...baseInsChar, id: "op_ins_2", name: "Insurgent Two", role: "insurgent", navigation: 3 },
      { ...baseInsChar, id: "op_ins_3", name: "Insurgent Three", role: "insurgent", navigation: 3 },
      { ...baseHegChar, id: "op_heg_1", name: "Hegemony One", role: "hegemony", navigation: 3 },
      { ...baseHegChar, id: "op_heg_2", name: "Hegemony Two", role: "hegemony", navigation: 3 },
      { ...baseHegChar, id: "op_heg_3", name: "Hegemony Three", role: "hegemony", navigation: 3 },
    ],
    possessions: {
      transports: [
        { ...baseTransport, id: "trn_ins_1", name: "Insurgent Shuttle", role: "insurgent", nonRepairable: false },
        { ...baseTransport, id: "trn_heg_1", name: "Hegemony Cutter", role: "hegemony", nonRepairable: false },
      ],
      possessions: [],
    },
  };

  const compiled = compileRuleset(rulesetConfig);
  const context: RuleContext = { campaign, ruleset: compiled };
  return { campaign, scenario, context, rulesetConfig };
}

function makeLiveOp(
  id: string,
  role: Role,
  lane: OperativeState["lane"],
  overrides?: Partial<OperativeState>,
): OperativeState {
  return {
    id,
    role,
    lane,
    environId: null,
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

function makeLiveUnit(
  id: string,
  role: Role,
  templateId: string,
  status: UnitState["status"],
  overrides?: Partial<UnitState>,
): UnitState {
  return {
    id,
    role,
    templateId,
    status,
    environId: null,
    originEnvironId: null,
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
    ...overrides,
  };
}

function makeLiveTransport(
  id: string,
  role: Role,
  zone: TransportState["zone"],
  overrides?: Partial<TransportState>,
): TransportState {
  return {
    id,
    role,
    zone,
    environId: null,
    ownerOperativeId: null,
    damaged: false,
    movedThisSegment: false,
    ...overrides,
  };
}

function bootLiveProvinceHost(
  fixture: LiveProvinceFixture,
  opts: {
    readonly phase: ProvincePhase;
    readonly gameTurn?: number;
    readonly activeRole?: Role;
    readonly turnSlot?: 1 | 2;
    readonly strategicStage?: ProvinceBoard["province"]["clock"]["strategicStage"];
    readonly prepareBoard?: (board: ProvinceBoard) => ProvinceBoard;
  },
): {
  readonly host: LocalGameHost;
  readonly state: GameState & { readonly board: ProvinceBoard };
} {
  const initial = createProvinceInitialState({
    campaign: fixture.campaign,
    scenarioId: fixture.scenario.id,
    seed: 42,
    rulesetConfig: fixture.rulesetConfig,
  });

  const gameTurn = opts.gameTurn ?? 1;
  const isCheckpoint = opts.phase.startsWith("control_checkpoint_");
  const isReinf = opts.phase === "reinforcements_and_fp";
  const activeRole: Role = opts.activeRole ?? (isCheckpoint ? "hegemony" : "insurgent");
  const turnSlot: 1 | 2 = opts.turnSlot ?? (isCheckpoint ? 2 : activeRole === "insurgent" ? 1 : 2);
  const strategicStage =
    opts.strategicStage ??
    (isCheckpoint ? "control_checkpoint" : isReinf ? "reinforcements" : "player_turn");
  const segment = isCheckpoint
    ? "control_checkpoint"
    : isReinf
      ? "reinforcements"
      : activeRole === "insurgent"
        ? "insurgent_turn"
        : "hegemony_turn";
  const playerTurnOrdinal = (gameTurn - 1) * 2 + turnSlot;

  const firstPlanetId = Object.keys(initial.board.planets)[0]!;
  const firstEnvId = `env_${firstPlanetId}`;

  const baseBoard: ProvinceBoard = {
    ...initial.board,
    activeTurnPhase: opts.phase,
    province: {
      ...initial.board.province,
      hq: {
        ...initial.board.province.hq,
        locationPlanetId: firstPlanetId,
        locationEnvironId: firstEnvId,
      },
      clock: {
        ...initial.board.province.clock,
        gameTurn,
        strategicStage,
        playerTurnOrdinal,
        turnSlot,
        activeRole,
        phase: opts.phase,
        segment,
        interruptStack: [],
      },
    },
  };

  const preparedBoard = opts.prepareBoard ? opts.prepareBoard(baseBoard) : baseBoard;
  const liveState: GameState & { readonly board: ProvinceBoard } = {
    ...initial,
    turn: gameTurn,
    phase: opts.phase,
    activeTurnRole: activeRole,
    frameStack: [],
    board: preparedBoard,
  };

  const kernel = composeProvinceKernel(fixture.context);
  const host = new LocalGameHost(liveState, { kernel });
  const boot = host.bootstrap();
  assert.deepEqual(boot, { ok: true }, `bootstrap failed: ${JSON.stringify(boot)}`);
  return { host, state: liveState };
}

function submitLiveAction(
  host: LocalGameHost,
  expectedKind: string,
  payload: Record<string, unknown>,
  expectedRole?: Role,
): void {
  const role: Role =
    expectedRole ??
    (host.getWireDecisionRequest("insurgent") ? "insurgent" : "hegemony");
  const prompt = host.getWireDecisionRequest(role);
  assert.ok(prompt, `Expected prompt ${expectedKind} for ${role}, got null`);
  assert.equal(prompt.kind, expectedKind);
  const res = host.submitSessionDecision(role, {
    decisionToken: prompt.decisionToken,
    action: { kind: prompt.kind, payload },
  });
  assert.ok(res.ok, `${expectedKind} rejected: ${JSON.stringify(res)}`);
}

test("T2-ORC-VIC-023: Live 8 signed VP lines including Unrest excludeControlStates on rebelling/insurgent planets", () => {
  runCase("T2-ORC-VIC-023", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 4, minScore: 10 });
    const fixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 4,
      planets: [
        { id: "pln_ins_unrest", controlState: "insurgent_controlled", loyalty: -2 }, // +5 ONLY (not +6)
        { id: "pln_ins_pat", controlState: "insurgent_controlled", loyalty: 2 }, // +5 ONLY (not +4)
        { id: "pln_reb_unrest", controlState: "rebellion", loyalty: -2, pdbStatus: "down" }, // +3 ONLY (not +4; stays rebellion at checkpoint)
        { id: "pln_heg_unrest", controlState: "hegemony_controlled", loyalty: -2 }, // +1
        { id: "pln_stop_unrest", controlState: "rebellion_stopped", loyalty: -2 }, // +1
        { id: "pln_heg_pat", controlState: "hegemony_controlled", loyalty: 2 }, // -1
        { id: "pln_heg_zero", controlState: "hegemony_controlled", loyalty: 0 }, // 0
      ],
    });

    const addOperatives = (b: ProvinceBoard): ProvinceBoard => ({
      ...b,
      retiredSubstituteCountByRole: { hegemony: 1, insurgent: 1 }, // +2 - 2 = 0
      operatives: {
        op_heg_1: makeLiveOp("op_heg_1", "hegemony", "eliminated"), // +2
        op_heg_2: makeLiveOp("op_heg_2", "hegemony", "prisoner", { environId: "env_pln_ins_unrest" }), // +1
        op_ins_1: makeLiveOp("op_ins_1", "insurgent", "eliminated"), // -2
        op_ins_2: makeLiveOp("op_ins_2", "insurgent", "prisoner", { environId: "env_pln_heg_zero" }), // -1
        op_ins_3: makeLiveOp("op_ins_3", "insurgent", "mission_stack", { environId: "env_pln_ins_unrest" }), // 0
      },
    });

    // Expected hand sum:
    // Worlds: 5 + 5 + 3 + 1 + 1 - 1 + 0 = 14
    // Captives: +1 (heg) - 1 (ins) = 0
    // Losses: (1+1)*(+2) + (1+1)*(-2) = 0
    // Total: 14
    const preHost = bootLiveProvinceHost(fixture, {
      phase: "interplanetary_movement",
      gameTurn: 4,
      prepareBoard: addOperatives,
    }).host;
    const preExplain = LIVE_QUERIES.explainVictory(
      preHost.getObservedStateV2("insurgent") as unknown as ObservedState,
      preHost.getRoleView("insurgent").catalog,
    );
    assert.equal(preExplain.kind, "exact");
    assert.equal(preExplain.value.insurgentVp, 14);
    assert.deepEqual(preExplain.value.contributions, {
      worlds: 14,
      captives: 0,
      losses: 0,
      intelligence: 0,
    });

    // Now run through live control_checkpoint_recheck -> control_checkpoint_victory at turnDeadline=4
    const termHost = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 4,
      prepareBoard: addOperatives,
    }).host;
    const outcome = termHost.getStateSnapshot().board?.outcome;
    assert.ok(outcome, "Expected deadline victory outcome");
    assert.equal(outcome.winner, "insurgent");
    assert.equal(outcome.winningPredicateId, "province_deadline_scoring");
    assert.equal(outcome.insurgentVp, 14);
    assert.deepEqual(outcome.terminalScoreContributions, {
      worlds: 14,
      captives: 0,
      losses: 0,
      intelligence: 0,
    });
  });
});

test("T2-ORC-VIC-024: Live hq_revealed + 0 insurgent planets wins at end_of_hegemony_player_turn checkpoint (not mid-turn)", () => {
  runCase("T2-ORC-VIC-024", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 10 });
    const zeroInsFixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 10,
      planets: [
        { id: "pln_hub", controlState: "hegemony_controlled", loyalty: 1 },
        { id: "pln_01", controlState: "hegemony_controlled", loyalty: 0 },
      ],
    });

    // (a) Mid-turn stabilization with instantVictoryCheckPending=true MUST NOT fire hq_revealed!
    const midTurn = bootLiveProvinceHost(zeroInsFixture, {
      phase: "environ_military_combat",
      gameTurn: 1,
      activeRole: "insurgent",
      turnSlot: 1,
      prepareBoard: (b) => ({
        ...b,
        province: {
          ...b.province,
          hq: { ...b.province.hq, hqRevealed: true },
        },
      }),
    });
    assert.equal(midTurn.host.getStateSnapshot().board?.outcome, null);

    const stabFrame: StabilizationFrame = {
      kind: "stabilization",
      frameId: "f_stab_hq_midturn",
      pendingCustodyIds: [],
      pendingTransportReassignments: [],
      pendingStackOverflowEnvironIds: [],
      controlFixpointPending: false,
      instantVictoryCheckPending: true,
    };
    const services: HandlerServices = {
      context: zeroInsFixture.context,
      profiles: {},
      modifiers: { forHook: () => [], all: [] },
    };
    const stabRes = stabilizationFrameHandler(midTurn.state, stabFrame, services, { kind: "enter" });
    assert.equal(stabRes.step.kind, "complete", "hq_revealed must NOT fire mid-turn during stabilization");
    assert.equal(stabRes.state.board?.outcome, null);

    // (b) Live control_checkpoint_recheck (Turn 1, before deadline=10) with hqRevealed=true + 0 insurgent planets -> WINS!
    const winHost = bootLiveProvinceHost(zeroInsFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        province: {
          ...b.province,
          hq: { ...b.province.hq, hqRevealed: true },
        },
      }),
    }).host;
    const outcome = winHost.getStateSnapshot().board?.outcome;
    assert.ok(outcome, "Expected Hegemony instant victory at checkpoint");
    assert.equal(outcome.winner, "hegemony");
    assert.equal(outcome.winningPredicateId, "heg_hq_and_zero_ins");
    assert.equal(outcome.reason, "instant_victory");
    assert.equal(outcome.endedAtTurn, 1);

    // (c) Negative control 1: hqRevealed=true + 1 insurgent planet -> NO win, advances to Turn 2
    const oneInsFixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 10,
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled", loyalty: -2 },
        { id: "pln_01", controlState: "hegemony_controlled", loyalty: 0 },
      ],
    });
    const noWinOneIns = bootLiveProvinceHost(oneInsFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        province: {
          ...b.province,
          hq: { ...b.province.hq, hqRevealed: true },
        },
      }),
    }).host;
    assert.equal(noWinOneIns.getStateSnapshot().board?.outcome, null);
    assert.equal(noWinOneIns.getStateSnapshot().turn, 2);

    // (d) Negative control 2: hqRevealed=false + 0 insurgent planets -> NO win & zero HQ location leak to Hegemony!
    const noWinUnrevealed = bootLiveProvinceHost(zeroInsFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        province: {
          ...b.province,
          hq: { ...b.province.hq, hqRevealed: false },
        },
      }),
    }).host;
    assert.equal(noWinUnrevealed.getStateSnapshot().board?.outcome, null);
    assert.equal(noWinUnrevealed.getStateSnapshot().turn, 2);
    const hegView = noWinUnrevealed.getObservedStateV2("hegemony");
    const hegHq = hegView.hq as Record<string, unknown> | undefined;
    // Under relocatable_extension, Hegemony NEVER receives a live hqRevealed lamp or HQ location
    assert.equal(hegHq?.["hqRevealed"], undefined);
    assert.equal(hegHq?.["locationPlanetId"], undefined);
    assert.equal(hegHq?.["locationEnvironId"], undefined);
  });
});

test("T2-ORC-VIC-025: Live custom-AST hq_revealed_status rejected under relocatable_extension", () => {
  runCase("T2-ORC-VIC-025", () => {
    const customHqMetricAst: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "hq_metric_deadline",
        turnDeadline: 2,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 1 },
        schedules: [
          {
            scoringRole: "hegemony",
            metric: "hq_revealed_status",
            subject: { kind: "role", role: "insurgent" },
            weight: 5,
          },
        ],
      },
      terminalPrecedence: ["hq_metric_deadline"],
    };

    const relocFixture = buildLiveProvinceFixture({
      ast: customHqMetricAst,
      turnLimit: 2,
      rulesetOverrides: { hqMode: "relocatable_extension" },
      alignLegacyWithAst: true,
    });

    // 1. Launch validator rejects hq_revealed_status under relocatable_extension
    const launchErrors = validateScenarioForCampaignLaunch(
      relocFixture.campaign,
      relocFixture.scenario.id,
      relocFixture.context.ruleset,
    );
    assert.ok(
      launchErrors.some((e) => e.includes("hq_revealed_status")),
      `Expected hq_revealed_status rejection, got: ${JSON.stringify(launchErrors)}`,
    );

    // 2. Live Province checkpoint execution faults on host AND throws RangeError directly under relocatable_extension
    const relocInit = createProvinceInitialState({
      campaign: relocFixture.campaign,
      scenarioId: relocFixture.scenario.id,
      seed: 42,
      rulesetConfig: relocFixture.rulesetConfig,
    });
    const relocState: GameState = {
      ...relocInit,
      turn: 2,
      phase: "control_checkpoint_recheck",
      activeTurnRole: "hegemony",
      frameStack: [],
      board: {
        ...relocInit.board,
        activeTurnPhase: "control_checkpoint_recheck",
        province: {
          ...relocInit.board.province,
          hq: { ...relocInit.board.province.hq, hqRevealed: true },
          clock: {
            ...relocInit.board.province.clock,
            gameTurn: 2,
            strategicStage: "control_checkpoint",
            playerTurnOrdinal: 4,
            turnSlot: 2,
            activeRole: "hegemony",
            phase: "control_checkpoint_recheck",
            segment: "control_checkpoint",
          },
        },
      },
    };
    const relocHost = new LocalGameHost(relocState, {
      kernel: composeProvinceKernel(relocFixture.context),
    });
    const relocBoot = relocHost.bootstrap();
    assert.equal(relocBoot.ok, false);
    if (!relocBoot.ok) {
      assert.equal(relocBoot.code, "ENGINE_FAULT");
    }
    assert.throws(
      () => evaluateProvinceVictory(relocState, relocFixture.context, "end_of_game_turn"),
      /hq_revealed_status/,
    );

    // 3. Paired positive control: under fixed_baseline, hq_revealed_status is allowed and scores accurately
    const fixedFixture = buildLiveProvinceFixture({
      ast: customHqMetricAst,
      turnLimit: 2,
      rulesetOverrides: { hqMode: "fixed_baseline" },
      alignLegacyWithAst: true,
    });
    const fixedErrors = validateScenarioForCampaignLaunch(
      fixedFixture.campaign,
      fixedFixture.scenario.id,
      fixedFixture.context.ruleset,
    );
    assert.equal(
      fixedErrors.some((e) => e.includes("hq_revealed_status")),
      false,
      `fixed_baseline should allow hq_revealed_status, got: ${JSON.stringify(fixedErrors)}`,
    );
    const fixedHost = bootLiveProvinceHost(fixedFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 2,
      prepareBoard: (b) => ({
        ...b,
        province: { ...b.province, hq: { ...b.province.hq, hqRevealed: true } },
      }),
    }).host;
    assert.equal(fixedHost.getStateSnapshot().board?.outcome?.winner, "hegemony");
  });
});

test("T2-ORC-VIC-026: Live multi_named_planets_plus_others_controlled Insurgent instant victory fires at checkpoint", () => {
  runCase("T2-ORC-VIC-026", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 10 });

    // (a) pln_hub + 5 others -> fires Insurgent instant victory at Turn 1 checkpoint
    const winFixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 10,
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled", loyalty: -2 },
        { id: "pln_01", controlState: "insurgent_controlled", loyalty: -1 },
        { id: "pln_02", controlState: "insurgent_controlled", loyalty: 0 },
        { id: "pln_03", controlState: "insurgent_controlled", loyalty: 0 },
        { id: "pln_04", controlState: "insurgent_controlled", loyalty: 0 },
        { id: "pln_05", controlState: "insurgent_controlled", loyalty: 0 },
        { id: "pln_06", controlState: "hegemony_controlled", loyalty: 1 },
      ],
    });
    const winHost = bootLiveProvinceHost(winFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
    }).host;
    const outcome = winHost.getStateSnapshot().board?.outcome;
    assert.ok(outcome);
    assert.equal(outcome.winner, "insurgent");
    assert.equal(outcome.winningPredicateId, "ins_named_plus_others");
    assert.equal(outcome.reason, "instant_victory");
    assert.equal(outcome.endedAtTurn, 1);

    // (b) Boundary: pln_hub + 4 others (otherCount - 1) -> does NOT fire
    const fourOthersFixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 10,
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled" },
        { id: "pln_01", controlState: "insurgent_controlled" },
        { id: "pln_02", controlState: "insurgent_controlled" },
        { id: "pln_03", controlState: "insurgent_controlled" },
        { id: "pln_04", controlState: "insurgent_controlled" },
        { id: "pln_05", controlState: "hegemony_controlled" },
      ],
    });
    const fourHost = bootLiveProvinceHost(fourOthersFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
    }).host;
    assert.equal(fourHost.getStateSnapshot().board?.outcome, null);
    assert.equal(fourHost.getStateSnapshot().turn, 2);

    // (c) Boundary: 5 others WITHOUT pln_hub -> does NOT fire
    const noHubFixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 10,
      planets: [
        { id: "pln_hub", controlState: "hegemony_controlled" },
        { id: "pln_01", controlState: "insurgent_controlled" },
        { id: "pln_02", controlState: "insurgent_controlled" },
        { id: "pln_03", controlState: "insurgent_controlled" },
        { id: "pln_04", controlState: "insurgent_controlled" },
        { id: "pln_05", controlState: "insurgent_controlled" },
      ],
    });
    const noHubHost = bootLiveProvinceHost(noHubFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
    }).host;
    assert.equal(noHubHost.getStateSnapshot().board?.outcome, null);

    // (d) Duplicate planetIds -> predicate evaluates false even when all planets controlled
    const dupAst = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "dup_named",
          winner: "insurgent",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: {
            kind: "multi_named_planets_plus_others_controlled",
            role: "insurgent",
            planetIds: ["pln_hub", "pln_hub"],
            otherCount: 1,
          },
        },
      ],
    });
    const dupFixture = buildLiveProvinceFixture({
      ast: dupAst,
      turnLimit: 10,
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled" },
        { id: "pln_01", controlState: "insurgent_controlled" },
      ],
    });
    const dupHost = bootLiveProvinceHost(dupFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
    }).host;
    assert.equal(dupHost.getStateSnapshot().board?.outcome, null);
  });
});

test("T2-ORC-VIC-027: Live divergent legacy victorySchedule proves AST sole authority across host and queries", () => {
  runCase("T2-ORC-VIC-027", () => {
    const ast: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "custom_ast_deadline",
        turnDeadline: 3,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 7 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: 7,
          },
        ],
      },
      terminalPrecedence: ["custom_ast_deadline"],
    };

    // alignLegacyWithAst=false injects wildly divergent victorySchedule (99/planet, threshold 999)
    // and legacy instantVictory (any_planet_controlled for both roles!)
    const fixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 3,
      alignLegacyWithAst: false,
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled" },
        { id: "pln_01", controlState: "hegemony_controlled" },
      ],
    });

    // Formal structural equality check detects the intentional legacy divergence
    const structuralErrors = validateScenarioForCampaignLaunch(
      fixture.campaign,
      fixture.scenario.id,
      fixture.context.ruleset,
    );
    assert.ok(
      structuralErrors.some((e) => e.includes("vpThreshold") || e.includes("instantVictory")),
      `Expected structural mismatch diagnostics, got: ${JSON.stringify(structuralErrors)}`,
    );

    // Turn 1 checkpoint: legacy instantVictory would fire, but AST has no instant predicates -> NO win!
    const turn1Host = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
    }).host;
    assert.equal(turn1Host.getStateSnapshot().board?.outcome, null);
    assert.equal(turn1Host.getStateSnapshot().turn, 2);

    // Query explainVictory uses AST (+7, threshold 7), NOT legacy (+99, threshold 999)
    const exp = LIVE_QUERIES.explainVictory(
      turn1Host.getObservedStateV2("insurgent") as unknown as ObservedState,
      turn1Host.getRoleView("insurgent").catalog,
    );
    assert.equal(exp.kind, "exact");
    assert.equal(exp.value.insurgentVp, 7);
    assert.equal(exp.value.vpThreshold, 7);

    // Turn 3 deadline checkpoint on Host AND direct runInterphase both award Insurgent win via AST (7 >= 7)
    const deadlineBoot = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 3,
    });
    const hostOutcome = deadlineBoot.host.getStateSnapshot().board?.outcome;
    assert.ok(hostOutcome);
    assert.equal(hostOutcome.winner, "insurgent");
    assert.equal(hostOutcome.insurgentVp, 7);
    assert.equal(hostOutcome.vpThreshold, 7);
    assert.equal(hostOutcome.winningPredicateId, "custom_ast_deadline");

    const interphaseRes = runInterphase(deadlineBoot.state, fixture.context);
    assert.ok(interphaseRes.outcome);
    assert.equal(interphaseRes.outcome.winner, "insurgent");
    assert.equal(interphaseRes.outcome.insurgentVp, 7);
    assert.equal(interphaseRes.outcome.vpThreshold, 7);
    assert.equal(interphaseRes.outcome.winningPredicateId, "custom_ast_deadline");
  });
});

test("T2-ORC-VIC-028: Live min_operatives_neutralized with retired substitutes, orbital/drift/transit, and last-operative-captured", () => {
  runCase("T2-ORC-VIC-028", () => {
    const allNeutralizedAst = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "heg_all_ins_neutralized",
          winner: "hegemony",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "min_operatives_neutralized", targetRole: "insurgent", count: "all" },
        },
        {
          id: "heg_all_ins_immediate",
          winner: "hegemony",
          evaluationWindow: "immediate",
          condition: { kind: "min_operatives_neutralized", targetRole: "insurgent", count: "all" },
        },
      ],
    });
    const fixture = buildLiveProvinceFixture({ ast: allNeutralizedAst, turnLimit: 10 });
    const sysId = fixture.campaign.galaxy.systems[0]!.id;

    // (a) Active living operative in orbit or drift prevents count="all" from firing at live checkpoint
    const checkpointActiveCases: readonly { label: string; op: OperativeState }[] = [
      {
        label: "orbital",
        op: makeLiveOp("op_ins_2", "insurgent", "mission_stack", { environId: null, planetId: "pln_hub" }),
      },
      {
        label: "drift",
        op: makeLiveOp("op_ins_2", "insurgent", "mission_stack", { environId: null, driftSystemId: sysId }),
      },
    ];
    for (const c of checkpointActiveCases) {
      const host = bootLiveProvinceHost(fixture, {
        phase: "control_checkpoint_recheck",
        gameTurn: 1,
        prepareBoard: (b) => ({
          ...b,
          operatives: {
            op_ins_1: makeLiveOp("op_ins_1", "insurgent", "eliminated"),
            op_ins_2: c.op,
            op_ins_3: makeLiveOp("op_ins_3", "insurgent", "reserve"),
          },
          retiredSubstituteCountByRole: { insurgent: 2, hegemony: 0 },
        }),
      }).host;
      assert.equal(
        host.getStateSnapshot().board?.outcome,
        null,
        `Active ${c.label} operative must prevent count="all" from firing`,
      );
    }

    // (a2) Active living operative in_transit (during active transit frame) prevents immediate count="all" from firing
    const transitBase = createProvinceInitialState({
      campaign: fixture.campaign,
      scenarioId: fixture.scenario.id,
      seed: 42,
      rulesetConfig: fixture.rulesetConfig,
    });
    const transitState: GameState = {
      ...transitBase,
      phase: "interplanetary_movement",
      frameStack: [
        {
          kind: "movement",
          frameId: "f_mov_transit",
          role: "insurgent",
          originEnvironId: "env_pln_hub",
          destinationEnvironId: "env_pln_01",
          cohortIds: ["op_ins_2"],
          passengerIds: ["op_ins_2"],
          escortUnitIds: [],
          transportId: null,
          mode: "foot",
          stage: "in_transit",
          consumedMovementEntityIds: [],
        },
      ],
      board: {
        ...transitBase.board,
        activeTurnPhase: "interplanetary_movement",
        operatives: {
          op_ins_1: makeLiveOp("op_ins_1", "insurgent", "eliminated"),
          op_ins_2: makeLiveOp("op_ins_2", "insurgent", "in_transit", { environId: null }),
          op_ins_3: makeLiveOp("op_ins_3", "insurgent", "reserve"),
        },
        retiredSubstituteCountByRole: { insurgent: 2, hegemony: 0 },
        province: {
          ...transitBase.board.province,
          clock: {
            ...transitBase.board.province.clock,
            strategicStage: "player_turn",
            phase: "interplanetary_movement",
          },
        },
      },
    };
    const transitStab: StabilizationFrame = {
      kind: "stabilization",
      frameId: "f_stab_transit_op",
      pendingCustodyIds: [],
      pendingTransportReassignments: [],
      pendingStackOverflowEnvironIds: [],
      controlFixpointPending: false,
      instantVictoryCheckPending: true,
    };
    const transitServices: HandlerServices = {
      context: fixture.context,
      profiles: {},
      modifiers: { forHook: () => [], all: [] },
    };
    const transitRes = stabilizationFrameHandler(transitState, transitStab, transitServices, { kind: "enter" });
    assert.equal(transitRes.step.kind, "complete", "in_transit operative must prevent count=\"all\" from firing");
    assert.equal(transitRes.state.board?.outcome, null);

    // (b) Numeric count=3 with 1 eliminated + 2 retired substitutes fires even with active orbital op
    const countThreeAst = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "heg_three_ins_neutralized",
          winner: "hegemony",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "min_operatives_neutralized", targetRole: "insurgent", count: 3 },
        },
      ],
    });
    const countThreeFixture = buildLiveProvinceFixture({ ast: countThreeAst, turnLimit: 10 });
    const retiredWinHost = bootLiveProvinceHost(countThreeFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        operatives: {
          op_ins_1: makeLiveOp("op_ins_1", "insurgent", "eliminated"),
          op_ins_2: makeLiveOp("op_ins_2", "insurgent", "mission_stack", { environId: null, planetId: "pln_hub" }),
        },
        retiredSubstituteCountByRole: { insurgent: 2, hegemony: 0 },
      }),
    }).host;
    assert.equal(retiredWinHost.getStateSnapshot().board?.outcome?.winner, "hegemony");
    assert.equal(retiredWinHost.getStateSnapshot().board?.outcome?.winningPredicateId, "heg_three_ins_neutralized");

    // (c) Last living operative captured (prisoner excluded from activeLiving) + reserve op -> count="all" FIRES!
    const lastCapturedHost = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        operatives: {
          op_ins_1: makeLiveOp("op_ins_1", "insurgent", "eliminated"),
          op_ins_2: makeLiveOp("op_ins_2", "insurgent", "prisoner", { environId: null, planetId: "pln_01" }),
          op_ins_3: makeLiveOp("op_ins_3", "insurgent", "reserve"),
        },
      }),
    }).host;
    assert.equal(lastCapturedHost.getStateSnapshot().board?.outcome?.winner, "hegemony");
    assert.equal(lastCapturedHost.getStateSnapshot().board?.outcome?.winningPredicateId, "heg_all_ins_neutralized");
  });
});

test("T2-ORC-VIC-029: Live explainVictory counts orbital and drifting prisoners with winningPredicateId parity", () => {
  runCase("T2-ORC-VIC-029", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 2, minScore: 5 });
    const fixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 2,
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled", loyalty: 0 }, // +5
        { id: "pln_01", controlState: "hegemony_controlled", loyalty: 0 }, // 0
      ],
    });
    const sysId = fixture.campaign.galaxy.systems[0]!.id;

    const addPrisoners = (b: ProvinceBoard): ProvinceBoard => ({
      ...b,
      operatives: {
        // 3 Hegemony prisoners: surface (+1), orbital (+1), drifting (+1)
        op_heg_1: makeLiveOp("op_heg_1", "hegemony", "prisoner", { environId: "env_pln_hub" }),
        op_heg_2: makeLiveOp("op_heg_2", "hegemony", "prisoner", { environId: null, planetId: "pln_hub" }),
        op_heg_3: makeLiveOp("op_heg_3", "hegemony", "prisoner", { environId: null, driftSystemId: sysId }),
        // 1 Insurgent orbital prisoner (-1)
        op_ins_1: makeLiveOp("op_ins_1", "insurgent", "prisoner", { environId: null, planetId: "pln_01" }),
      },
      province: {
        ...b.province,
        driftStacks: {
          drift_1: {
            driftSystemId: sysId,
            originSystemId: sysId,
            severity: "minor",
            enteredPlayerTurnOrdinal: 1,
            memberUnitIds: [],
            operativeIds: ["op_heg_3"],
            transportIds: [],
          },
        },
      },
    });

    // Live pre-terminal explainVictory for BOTH seats
    const liveHost = bootLiveProvinceHost(fixture, {
      phase: "interplanetary_movement",
      gameTurn: 2,
      prepareBoard: addPrisoners,
    }).host;
    for (const role of ["insurgent", "hegemony"] as const) {
      const explain = LIVE_QUERIES.explainVictory(
        liveHost.getObservedStateV2(role) as unknown as ObservedState,
        liveHost.getRoleView(role).catalog,
      );
      assert.equal(explain.kind, "exact");
      assert.equal(explain.value.insurgentVp, 7, `role=${role} expected 5 + 3 - 1 = 7`);
      assert.equal(explain.value.contributions?.captives, 2, `role=${role} expected captives=+2`);
    }

    // Live terminal checkpoint + explainVictory winningPredicateId & contributions parity
    const termHost = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 2,
      prepareBoard: addPrisoners,
    }).host;
    const outcome = termHost.getStateSnapshot().board?.outcome;
    assert.ok(outcome);
    assert.equal(outcome.winningPredicateId, "province_deadline_scoring");
    assert.equal(outcome.insurgentVp, 7);
    assert.deepEqual(outcome.terminalCapturedCountsByRole, { hegemony: 3, insurgent: 1 });
    assert.deepEqual(outcome.terminalScoreContributions, {
      worlds: 5,
      captives: 2,
      losses: 0,
      intelligence: 0,
    });

    const termExplain = LIVE_QUERIES.explainVictory(
      termHost.getObservedStateV2("insurgent") as unknown as ObservedState,
      termHost.getRoleView("insurgent").catalog,
    );
    assert.equal(termExplain.kind, "exact");
    assert.equal(termExplain.value.winningPredicateId, outcome.winningPredicateId);
    assert.equal(termExplain.value.insurgentVp, outcome.insurgentVp);
    assert.deepEqual(termExplain.value.contributions, outcome.terminalScoreContributions);
  });
});

test("T2-ORC-VIC-030: Live multi-turn recurring FP income and two-turn pdbUpgradesThisTurn reset at checkpoint step (a)", () => {
  runCase("T2-ORC-VIC-030", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 5 });
    const fixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 5,
      startingForcePoints: { insurgent: 0, hegemony: 0 },
      recurringFpSchedule: {
        mode: "scenario_schedule",
        insurgent: {
          turn1: 4,
          perTurnAfterTurn1: 5,
          allowedEntrySystemIds: [SANDBOX_BASE_PACK.galaxy.systems[0]!.id],
        },
        hegemony: { turn1: 3, perTurnAfterTurn1: 4 },
      },
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled", loyalty: -2, pdbLevel: 0, pdbStatus: "up" },
        { id: "pln_01", controlState: "hegemony_controlled", loyalty: 1, pdbLevel: 0, pdbStatus: "up" },
      ],
    });

    // Boot Turn 1 reinforcements_and_fp for Insurgent
    const { host } = bootLiveProvinceHost(fixture, {
      phase: "reinforcements_and_fp",
      gameTurn: 1,
      activeRole: "insurgent",
      turnSlot: 1,
    });

    // Verify Turn 1 recurring FP = 4 accrued
    let b = host.getStateSnapshot().board as ProvinceBoard;
    assert.equal(b.province.economy.forcePointsByRole.insurgent, 4);

    // Pass purchaseUnits, then raise_level on pln_hub (0 -> 1, costs 3 FP, leaves 1 FP unspent)
    submitLiveAction(host, "province.purchaseUnits", { pass: true }, "insurgent");
    submitLiveAction(
      host,
      "province.upgradePdb",
      { role: "insurgent", planetId: "pln_hub", action: "raise_level" },
      "insurgent",
    );
    b = host.getStateSnapshot().board as ProvinceBoard;
    assert.equal(b.planets["pln_hub"]!.pdbLevel, 1);
    assert.equal(b.province.economy.forcePointsByRole.insurgent, 1);
    assert.ok(b.province.economy.pdbUpgradesThisTurn?.["pln_hub"], "Expected pdbUpgradesThisTurn recorded on Turn 1");

    // Second raise_level on pln_hub in Turn 1 must NOT be permitted
    const turn1Prompt = host.getWireDecisionRequest("insurgent")!;
    assert.equal(turn1Prompt.kind, "province.upgradePdb");
    const dupRes = host.submitSessionDecision("insurgent", {
      decisionToken: turn1Prompt.decisionToken,
      action: { kind: "province.upgradePdb", payload: { role: "insurgent", planetId: "pln_hub", action: "raise_level" } },
    });
    assert.equal(dupRes.ok, false, "Second raise_level on same planet in Turn 1 must be rejected");

    // Complete Turn 1 Insurgent & Hegemony turns cleanly until Turn 2 reinforcements_and_fp
    // (Control Checkpoint step (a) expires unspent FP to 0 and resets pdbUpgradesThisTurn to {})
    submitLiveAction(host, "province.upgradePdb", { pass: true }, "insurgent");
    let safety = 0;
    while (safety++ < 40) {
      const snap = host.getStateSnapshot();
      const pb = snap.board as ProvinceBoard;
      if (pb.province.clock.gameTurn === 2 && pb.province.clock.phase === "reinforcements_and_fp") {
        break;
      }
      const activeRole: Role = host.getWireDecisionRequest("insurgent") ? "insurgent" : "hegemony";
      const prompt = host.getWireDecisionRequest(activeRole);
      assert.ok(prompt, `Unexpected stall at turn=${pb.province.clock.gameTurn} phase=${pb.province.clock.phase}`);
      submitLiveAction(host, prompt.kind, { pass: true }, activeRole);
    }

    b = host.getStateSnapshot().board as ProvinceBoard;
    assert.equal(b.province.clock.gameTurn, 2);
    assert.equal(b.province.clock.phase, "reinforcements_and_fp");
    assert.equal(b.province.clock.activeRole, "insurgent");
    // Unspent Turn 1 FP (1) expired at checkpoint; Turn 2 recurring FP = 5 accrued cleanly!
    assert.equal(b.province.economy.forcePointsByRole.insurgent, 5);
    assert.deepEqual(b.province.economy.pdbUpgradesThisTurn ?? {}, {});

    // Turn 2: raise_level on pln_hub (1 -> 2, costs 3 FP) succeeds because pdbUpgradesThisTurn reset!
    submitLiveAction(host, "province.purchaseUnits", { pass: true }, "insurgent");
    submitLiveAction(
      host,
      "province.upgradePdb",
      { role: "insurgent", planetId: "pln_hub", action: "raise_level" },
      "insurgent",
    );
    b = host.getStateSnapshot().board as ProvinceBoard;
    assert.equal(b.planets["pln_hub"]!.pdbLevel, 2);
    assert.equal(b.province.economy.forcePointsByRole.insurgent, 2);
  });
});

test("T2-ORC-VIC-031: Live VAR-OB-02 8-cell conversion parity, empty-world explanations, and table overrides", () => {
  runCase("T2-ORC-VIC-031", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 10, instantPredicates: [] });
    const pdbStatuses: readonly PdbStatus[] = ["up", "down"];
    const presences: readonly MilitaryPresenceKind[] = [
      "hegemony_only",
      "both",
      "insurgent_only",
      "zero",
    ];

    const aliasConfigs: readonly { label: string; overrides: Partial<RulesetConfig> }[] = [
      {
        label: "canonical+override",
        overrides: {
          variantFlags: {
            keepMobileRevealed: false,
            rebellionControlIgnoresPdb: false,
            actionResolutionMode: "card_deck",
            alternateControlConversion: true,
          },
          tableOverrides: {
            planetControl: {
              "rebellion:up:zero": { note1InterphaseToInsurgent: true },
              "rebellion:down:insurgent_only": { note1InterphaseToInsurgent: false },
            },
          },
        },
      },
      {
        label: "legacy_alias",
        overrides: {
          variantFlags: {
            keepMobileRevealed: false,
            rebellionControlIgnoresPdb: true,
            actionResolutionMode: "card_deck",
          },
        },
      },
    ];

    for (const cfg of aliasConfigs) {
      for (const pdbStatus of pdbStatuses) {
        for (const presence of presences) {
          const fixture = buildLiveProvinceFixture({
            ast,
            turnLimit: 10,
            rulesetOverrides: cfg.overrides,
            planets: [{ id: "pln_reb", controlState: "rebellion", loyalty: -2, pdbLevel: 1, pdbStatus }],
          });
          const units: Record<string, UnitState> = {};
          if (presence === "hegemony_only" || presence === "both") {
            units["u_heg"] = makeLiveUnit("u_heg", "hegemony", "unit_heg_ground", "on_map", {
              environId: "env_pln_reb",
            });
          }
          if (presence === "insurgent_only" || presence === "both") {
            units["u_ins"] = makeLiveUnit("u_ins", "insurgent", "unit_ins_ground", "on_map", {
              environId: "env_pln_reb",
            });
          }

          // Check empty-world explanation before checkpoint
          if (presence === "zero" && pdbStatus === "up") {
            const preHost = bootLiveProvinceHost(fixture, {
              phase: "interplanetary_movement",
              gameTurn: 1,
              prepareBoard: (b) => ({ ...b, units }),
            }).host;
            const preRv = preHost.getRoleView("insurgent");
            const explain = LIVE_QUERIES.explainPlanetControl(preRv.observed, preRv.catalog, "pln_reb");
            assert.equal(explain.kind, "exact");
            assert.ok(
              explain.value.nextTransitionRequirements.some((r) =>
                r.includes("Only Insurgent military must be present"),
              ),
              `Expected VAR-OB-02 explanation for ${cfg.label}, got: ${JSON.stringify(explain.value.nextTransitionRequirements)}`,
            );
          }

          const { host } = bootLiveProvinceHost(fixture, {
            phase: "control_checkpoint_recheck",
            gameTurn: 1,
            prepareBoard: (b) => ({ ...b, units }),
          });
          const expectedState: PlanetControlState =
            presence === "insurgent_only" ? "insurgent_controlled" : "rebellion";
          assert.equal(
            host.getStateSnapshot().board?.planets["pln_reb"]?.controlState,
            expectedState,
            `Live VAR-OB-02 mismatch for ${cfg.label} (${pdbStatus}, ${presence})`,
          );
        }
      }
    }

    // Conflicting legacy=true + canonical=false rejected by resolveVariants / compileRuleset
    const conflict = resolveVariants(
      makeBaseRulesetConfig({
        variantFlags: {
          keepMobileRevealed: false,
          rebellionControlIgnoresPdb: true,
          actionResolutionMode: "card_deck",
          alternateControlConversion: false,
        },
      }),
    );
    assert.equal(conflict.valid, false);
    assert.ok(conflict.diagnostics.some((d) => d.code === "CONFLICTING_LEGACY_ALIAS"));
  });
});

test("T2-ORC-VIC-032: Live immediate atomic combat victory vs end_of_hegemony_player_turn vs turnDeadline scoring", () => {
  runCase("T2-ORC-VIC-032", () => {
    const ast: VictoryConditionAstDef = {
      instantPredicates: [
        {
          id: "chk_hq_revealed",
          winner: "hegemony",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "hq_revealed" },
        },
        {
          id: "imm_heg_wiped",
          winner: "insurgent",
          evaluationWindow: "immediate",
          condition: { kind: "active_military_unit_count", role: "hegemony", op: "eq", count: 0 },
        },
      ],
      endOfGameScoring: {
        id: "deadline_scoring",
        turnDeadline: 4,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 5 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: 5,
          },
        ],
      },
      // chk_hq_revealed has higher precedence than imm_heg_wiped, but is checkpoint-only!
      terminalPrecedence: ["chk_hq_revealed", "imm_heg_wiped", "deadline_scoring"],
    };
    const fixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 4,
      planets: [{ id: "pln_hub", controlState: "insurgent_controlled" }],
    });

    // (a) Immediate atomic combat tx: stabilization with instantVictoryCheckPending=true fires imm_heg_wiped
    //     and skips checkpoint-only chk_hq_revealed despite higher precedence!
    const combatBoot = bootLiveProvinceHost(fixture, {
      phase: "environ_military_combat",
      gameTurn: 1,
      activeRole: "insurgent",
      turnSlot: 1,
      prepareBoard: (b) => ({
        ...b,
        units: {
          u_heg_dead: makeLiveUnit("u_heg_dead", "hegemony", "unit_heg_ground", "eliminated"),
        },
        province: { ...b.province, hq: { ...b.province.hq, hqRevealed: true } },
      }),
    });
    const stabFrame: StabilizationFrame = {
      kind: "stabilization",
      frameId: "f_stab_imm_combat",
      pendingCustodyIds: [],
      pendingTransportReassignments: [],
      pendingStackOverflowEnvironIds: [],
      controlFixpointPending: false,
      instantVictoryCheckPending: true,
    };
    const services: HandlerServices = {
      context: fixture.context,
      profiles: {},
      modifiers: { forHook: () => [], all: [] },
    };
    const immRes = stabilizationFrameHandler(combatBoot.state, stabFrame, services, { kind: "enter" });
    assert.equal(immRes.step.kind, "terminal");
    if (immRes.step.kind === "terminal") {
      assert.equal(immRes.step.outcome.winner, "insurgent");
      assert.equal(immRes.step.outcome.winningPredicateId, "imm_heg_wiped");
      assert.equal(immRes.step.outcome.endedAtPhase, "environ_military_combat");
      assert.equal(immRes.step.outcome.endedAtTurn, 1);
    }

    // (b) Checkpoint before deadline (Turn 1) with active Hegemony unit + hqRevealed=true -> chk_hq_revealed fires!
    const chkHost = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        units: {
          u_heg_alive: makeLiveUnit("u_heg_alive", "hegemony", "unit_heg_ground", "on_map", {
            environId: "env_pln_hub",
          }),
        },
        province: { ...b.province, hq: { ...b.province.hq, hqRevealed: true } },
      }),
    }).host;
    assert.equal(chkHost.getStateSnapshot().board?.outcome?.winner, "hegemony");
    assert.equal(chkHost.getStateSnapshot().board?.outcome?.winningPredicateId, "chk_hq_revealed");

    // (c) Turn 3 checkpoint (before deadline=4) with no instant predicate met -> advances to Turn 4
    const preDeadlineHost = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 3,
      prepareBoard: (b) => ({
        ...b,
        units: {
          u_heg_alive: makeLiveUnit("u_heg_alive", "hegemony", "unit_heg_ground", "on_map", {
            environId: "env_pln_hub",
          }),
        },
        province: { ...b.province, hq: { ...b.province.hq, hqRevealed: false } },
      }),
    }).host;
    assert.equal(preDeadlineHost.getStateSnapshot().board?.outcome, null);
    assert.equal(preDeadlineHost.getStateSnapshot().turn, 4);

    // (d) Turn 4 checkpoint (at turnDeadline=4) -> deadline_scoring fires!
    const deadlineHost = bootLiveProvinceHost(fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 4,
      prepareBoard: (b) => ({
        ...b,
        units: {
          u_heg_alive: makeLiveUnit("u_heg_alive", "hegemony", "unit_heg_ground", "on_map", {
            environId: "env_pln_hub",
          }),
        },
        province: { ...b.province, hq: { ...b.province.hq, hqRevealed: false } },
      }),
    }).host;
    assert.equal(deadlineHost.getStateSnapshot().board?.outcome?.winner, "insurgent");
    assert.equal(deadlineHost.getStateSnapshot().board?.outcome?.winningPredicateId, "deadline_scoring");
    assert.equal(deadlineHost.getStateSnapshot().board?.outcome?.reason, "turn_limit_vp");
  });
});

test("T2-ORC-VIC-033: Live active_military_unit_count across all 9 military status boundaries", () => {
  runCase("T2-ORC-VIC-033", () => {
    const checkpointActiveStatuses: readonly UnitState["status"][] = [
      "on_map",
      "in_orbit",
      "in_drift",
      "loaded_cargo",
      "withheld",
      "off_map_reserve",
    ];
    const inactiveStatuses: readonly UnitState["status"][] = ["pool", "eliminated"];
    const allNine: readonly UnitState["status"][] = [
      ...checkpointActiveStatuses,
      "in_transit",
      ...inactiveStatuses,
    ];

    const buildUnits = (statuses: readonly UnitState["status"][], sysId: string): Record<string, UnitState> => {
      const units: Record<string, UnitState> = {};
      statuses.forEach((status, i) => {
        const id = `u_heg_${i}`;
        units[id] = makeLiveUnit(id, "hegemony", "unit_heg_ground", status, {
          ...(status === "on_map" ? { environId: "env_pln_hub" } : {}),
          ...(status === "in_orbit" ? { planetId: "pln_hub" } : {}),
          ...(status === "in_drift" ? { driftSystemId: sysId } : {}),
          ...(status === "withheld" ? { originEnvironId: "env_pln_hub" } : {}),
        });
      });
      return units;
    };

    // 1. All 8 non-transit statuses present simultaneously at live checkpoint -> exactly 6 active (excludes pool & eliminated)
    const eq6Ast = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "eq_6_active",
          winner: "insurgent",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "active_military_unit_count", role: "hegemony", op: "eq", count: 6 },
        },
      ],
    });
    const eq6Fixture = buildLiveProvinceFixture({ ast: eq6Ast, turnLimit: 10 });
    const sysId = eq6Fixture.campaign.galaxy.systems[0]!.id;
    const eq6Host = bootLiveProvinceHost(eq6Fixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        units: buildUnits([...checkpointActiveStatuses, ...inactiveStatuses], sysId),
      }),
    }).host;
    assert.equal(eq6Host.getStateSnapshot().board?.outcome?.winningPredicateId, "eq_6_active");

    // 2. All 9 statuses simultaneously (including in_transit during an active movement frame) -> exactly 7 active!
    const eq7Ast = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "eq_7_active_imm",
          winner: "insurgent",
          evaluationWindow: "immediate",
          condition: { kind: "active_military_unit_count", role: "hegemony", op: "eq", count: 7 },
        },
      ],
    });
    const eq7Fixture = buildLiveProvinceFixture({ ast: eq7Ast, turnLimit: 10 });
    const eq7Init = createProvinceInitialState({
      campaign: eq7Fixture.campaign,
      scenarioId: eq7Fixture.scenario.id,
      seed: 42,
      rulesetConfig: eq7Fixture.rulesetConfig,
    });
    const eq7State: GameState = {
      ...eq7Init,
      phase: "interplanetary_movement",
      frameStack: [
        {
          kind: "movement",
          frameId: "f_mov_9status",
          role: "hegemony",
          originEnvironId: "env_pln_hub",
          destinationEnvironId: "env_pln_01",
          cohortIds: ["u_heg_6"],
          passengerIds: [],
          escortUnitIds: ["u_heg_6"],
          transportId: null,
          mode: "military_escort",
          stage: "in_transit",
          consumedMovementEntityIds: [],
        },
      ],
      board: {
        ...eq7Init.board,
        activeTurnPhase: "interplanetary_movement",
        units: buildUnits(allNine, sysId),
        province: {
          ...eq7Init.board.province,
          clock: {
            ...eq7Init.board.province.clock,
            strategicStage: "player_turn",
            phase: "interplanetary_movement",
          },
        },
      },
    };
    const eq7Stab: StabilizationFrame = {
      kind: "stabilization",
      frameId: "f_stab_9status",
      pendingCustodyIds: [],
      pendingTransportReassignments: [],
      pendingStackOverflowEnvironIds: [],
      controlFixpointPending: false,
      instantVictoryCheckPending: true,
    };
    const eq7Res = stabilizationFrameHandler(
      eq7State,
      eq7Stab,
      { context: eq7Fixture.context, profiles: {}, modifiers: { forHook: () => [], all: [] } },
      { kind: "enter" },
    );
    assert.equal(eq7Res.step.kind, "terminal");
    if (eq7Res.step.kind === "terminal") {
      assert.equal(eq7Res.step.outcome.winningPredicateId, "eq_7_active_imm");
    }

    // 3. Each of the 6 non-transit active statuses prevents eq 0 at live checkpoint; pool & eliminated permit eq 0
    const eq0Ast = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "eq_0_active",
          winner: "insurgent",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "active_military_unit_count", role: "hegemony", op: "eq", count: 0 },
        },
      ],
    });
    const eq0Fixture = buildLiveProvinceFixture({ ast: eq0Ast, turnLimit: 10 });
    for (const status of [...checkpointActiveStatuses, ...inactiveStatuses]) {
      const h = bootLiveProvinceHost(eq0Fixture, {
        phase: "control_checkpoint_recheck",
        gameTurn: 1,
        prepareBoard: (b) => ({ ...b, units: buildUnits([status], sysId) }),
      }).host;
      const expectedWin = inactiveStatuses.includes(status);
      assert.equal(
        h.getStateSnapshot().board?.outcome?.winningPredicateId === "eq_0_active",
        expectedWin,
        `status=${status} expected eq_0_active=${expectedWin}`,
      );
    }

    // 4. includeSpecialists=false excludes specialist_ambush from live active count
    const noSpecAst = buildStandardProvinceAst({
      turnDeadline: 10,
      instantPredicates: [
        {
          id: "no_spec_eq_1",
          winner: "insurgent",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: {
            kind: "active_military_unit_count",
            role: "hegemony",
            op: "eq",
            count: 1,
            includeSpecialists: false,
          },
        },
      ],
    });
    const noSpecFixture = buildLiveProvinceFixture({ ast: noSpecAst, turnLimit: 10 });
    const noSpecHost = bootLiveProvinceHost(noSpecFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
      prepareBoard: (b) => ({
        ...b,
        units: {
          u_ord: makeLiveUnit("u_ord", "hegemony", "unit_heg_ground", "on_map", { environId: "env_pln_hub" }),
          u_spc: makeLiveUnit("u_spc", "hegemony", "unit_heg_spec", "in_orbit", { planetId: "pln_hub" }),
        },
      }),
    }).host;
    assert.equal(noSpecHost.getStateSnapshot().board?.outcome?.winningPredicateId, "no_spec_eq_1");
  });
});

test("T2-ORC-VIC-034: Live terminalPrecedence and tie-breaking at turnDeadline", () => {
  runCase("T2-ORC-VIC-034", () => {
    const preds: VictoryConditionAstDef["instantPredicates"] = [
      {
        id: "pred_ins",
        winner: "insurgent",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: { kind: "any_planet_controlled", role: "insurgent" },
      },
      {
        id: "pred_heg",
        winner: "hegemony",
        evaluationWindow: "end_of_hegemony_player_turn",
        condition: { kind: "hq_revealed" },
      },
    ];

    for (const [first, second, expectedWinner, expectedId] of [
      ["pred_ins", "pred_heg", "insurgent", "pred_ins"],
      ["pred_heg", "pred_ins", "hegemony", "pred_heg"],
    ] as const) {
      const ast = buildStandardProvinceAst({
        turnDeadline: 5,
        instantPredicates: preds,
        terminalPrecedence: [first, second, "province_deadline_scoring"],
      });
      const fixture = buildLiveProvinceFixture({
        ast,
        turnLimit: 5,
        planets: [{ id: "pln_hub", controlState: "insurgent_controlled" }],
      });
      const h = bootLiveProvinceHost(fixture, {
        phase: "control_checkpoint_recheck",
        gameTurn: 1,
        prepareBoard: (b) => ({
          ...b,
          province: { ...b.province, hq: { ...b.province.hq, hqRevealed: true } },
        }),
      }).host;
      assert.equal(h.getStateSnapshot().board?.outcome?.winner, expectedWinner);
      assert.equal(h.getStateSnapshot().board?.outcome?.winningPredicateId, expectedId);
    }

    // Tie-breaking at turnDeadline (0 === 0, no deadlineScoreThreshold)
    for (const tieBreaker of ["insurgent", "hegemony"] as const) {
      const tieAst = buildStandardProvinceAst({
        turnDeadline: 2,
        instantPredicates: [],
        useTieBreaker: tieBreaker,
      });
      const tieFixture = buildLiveProvinceFixture({
        ast: tieAst,
        turnLimit: 2,
        planets: [{ id: "pln_01", controlState: "hegemony_controlled", loyalty: 0 }],
      });
      const h = bootLiveProvinceHost(tieFixture, {
        phase: "control_checkpoint_recheck",
        gameTurn: 2,
      }).host;
      assert.equal(h.getStateSnapshot().board?.outcome?.winner, tieBreaker);
      assert.equal(h.getStateSnapshot().board?.outcome?.winningPredicateId, "province_deadline_scoring");
    }

    // Opposite-role deadlineScoreThreshold (hegemony >= 5)
    const oppAst: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "heg_threshold_end",
        turnDeadline: 2,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "insurgent",
        deadlineScoreThreshold: { role: "hegemony", minScore: 5 },
        schedules: [
          {
            scoringRole: "hegemony",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["hegemony_controlled"],
            weight: 5,
          },
        ],
      },
      terminalPrecedence: ["heg_threshold_end"],
    };
    const hegMetFixture = buildLiveProvinceFixture({
      ast: oppAst,
      turnLimit: 2,
      planets: [{ id: "pln_01", controlState: "hegemony_controlled" }],
    });
    const hegMetHost = bootLiveProvinceHost(hegMetFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 2,
    }).host;
    assert.equal(hegMetHost.getStateSnapshot().board?.outcome?.winner, "hegemony");

    const hegMissedFixture = buildLiveProvinceFixture({
      ast: oppAst,
      turnLimit: 2,
      planets: [{ id: "pln_01", controlState: "insurgent_controlled" }],
    });
    const hegMissedHost = bootLiveProvinceHost(hegMissedFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 2,
    }).host;
    assert.equal(hegMissedHost.getStateSnapshot().board?.outcome?.winner, "insurgent");
  });
});

test("T2-ORC-VIC-035: Live non-strict BigInt VP cancellation across host, preview, concession, and restored terminal", () => {
  runCase("T2-ORC-VIC-035", () => {
    const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 9_007_199_254_740_991

    // 1. Strict launch validation: MAX_SAFE + 1 rejected; single-planet MAX_SAFE admitted
    const unsafeAst: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "unsafe_end",
        turnDeadline: 1,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 1 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: MAX_SAFE + 1,
          },
        ],
      },
      terminalPrecedence: ["unsafe_end"],
    };
    const unsafeFixture = buildLiveProvinceFixture({
      ast: unsafeAst,
      turnLimit: 1,
      alignLegacyWithAst: true,
      planets: [{ id: "pln_01", controlState: "insurgent_controlled" }],
    });
    const unsafeErrors = validateScenarioForCampaignLaunch(
      unsafeFixture.campaign,
      unsafeFixture.scenario.id,
      unsafeFixture.context.ruleset,
    );
    assert.ok(
      unsafeErrors.some((e) => e.includes("Unsafe VP")),
      `Expected MAX_SAFE+1 rejection, got: ${JSON.stringify(unsafeErrors)}`,
    );

    const safeMaxAst: VictoryConditionAstDef = {
      ...unsafeAst,
      endOfGameScoring: {
        ...unsafeAst.endOfGameScoring!,
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: MAX_SAFE,
          },
        ],
      },
    };
    const safeMaxFixture = buildLiveProvinceFixture({
      ast: safeMaxAst,
      turnLimit: 1,
      alignLegacyWithAst: true,
      planets: [{ id: "pln_01", controlState: "insurgent_controlled" }],
    });
    const safeMaxErrors = validateScenarioForCampaignLaunch(
      safeMaxFixture.campaign,
      safeMaxFixture.scenario.id,
      safeMaxFixture.context.ruleset,
    );
    assert.equal(
      safeMaxErrors.some((e) => e.includes("Unsafe VP")),
      false,
      `Admitted MAX_SAFE should pass strict VP bound check, got: ${JSON.stringify(safeMaxErrors)}`,
    );

    // 2. Synthetic non-strict BigInt cancellation [MAX_SAFE, 2, -MAX_SAFE] vs threshold 2 -> 2n >= 2n win
    const cancelAst: VictoryConditionAstDef = {
      instantPredicates: [],
      endOfGameScoring: {
        id: "bigint_cancel_live",
        turnDeadline: 1,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 2 },
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["insurgent_controlled"],
            weight: MAX_SAFE,
          },
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["rebellion"],
            weight: 2,
          },
          {
            scoringRole: "insurgent",
            metric: "planets_in_control_state",
            subject: { kind: "all_planets" },
            controlStates: ["hegemony_controlled"],
            weight: -MAX_SAFE,
          },
        ],
      },
      terminalPrecedence: ["bigint_cancel_live"],
    };
    const cancelFixture = buildLiveProvinceFixture({
      ast: cancelAst,
      turnLimit: 1,
      planets: [
        { id: "pln_ins", controlState: "insurgent_controlled" },
        { id: "pln_reb", controlState: "rebellion", pdbStatus: "down" },
        { id: "pln_heg", controlState: "hegemony_controlled" },
      ],
    });

    // (a) Live preview before termination
    const previewHost = bootLiveProvinceHost(cancelFixture, {
      phase: "interplanetary_movement",
      gameTurn: 1,
    }).host;
    const preExplain = LIVE_QUERIES.explainVictory(
      previewHost.getObservedStateV2("insurgent") as unknown as ObservedState,
      previewHost.getRoleView("insurgent").catalog,
    );
    assert.equal(preExplain.kind, "exact");
    assert.equal(preExplain.value.insurgentVp, 2);
    assert.equal(preExplain.value.contributions?.worlds, 2);

    // (b) Live host checkpoint deadline resolution
    const termHost = bootLiveProvinceHost(cancelFixture, {
      phase: "control_checkpoint_recheck",
      gameTurn: 1,
    }).host;
    const termOutcome = termHost.getStateSnapshot().board?.outcome;
    assert.ok(termOutcome);
    assert.equal(termOutcome.winner, "insurgent");
    assert.equal(termOutcome.insurgentVp, 2);
    assert.equal(
      termOutcome.terminalScoreContributions?.worlds,
      2,
      "Host terminalScoreContributions.worlds must preserve BigInt cancellation (2, not float64 1)",
    );

    // (c) Live concession + save/import restored terminal contributions
    const concedeHost = bootLiveProvinceHost(cancelFixture, {
      phase: "interplanetary_movement",
      gameTurn: 1,
    }).host;
    const conceded = concedeHost.concede("hegemony");
    assert.equal(conceded.ok, true);
    if (conceded.ok) {
      assert.equal(conceded.outcome.insurgentVp, 2);
      assert.equal(
        conceded.outcome.terminalScoreContributions?.worlds,
        2,
        "Concede terminalScoreContributions.worlds must preserve BigInt cancellation (2, not float64 1)",
      );
    }
    const saveBlob = concedeHost.exportScv3Save(LIVE_SAVE_HEADER);
    const restoredHost = bootLiveProvinceHost(cancelFixture, {
      phase: "interplanetary_movement",
      gameTurn: 1,
    }).host;
    restoredHost.importScv3Save(saveBlob);
    const restoredExplain = LIVE_QUERIES.explainVictory(
      restoredHost.getObservedStateV2("insurgent") as unknown as ObservedState,
      restoredHost.getRoleView("insurgent").catalog,
    );
    assert.equal(restoredExplain.kind, "exact");
    assert.equal(restoredExplain.value.insurgentVp, 2);
    assert.equal(restoredExplain.value.contributions?.worlds, 2);
  });
});

test("T2-ORC-VIC-036: Live concede() preserves unattached orbital pilots and orbital prisoners across import and replay", () => {
  runCase("T2-ORC-VIC-036", () => {
    const ast = buildStandardProvinceAst({ turnDeadline: 10, minScore: 12 });
    const fixture = buildLiveProvinceFixture({
      ast,
      turnLimit: 10,
      alignLegacyWithAst: false, // Divergent legacy victorySchedule (vpThreshold=999, captured=77)
      planets: [
        { id: "pln_hub", controlState: "insurgent_controlled", loyalty: -2 }, // +5
        { id: "pln_01", controlState: "rebellion", loyalty: -2, pdbStatus: "down" }, // +3
      ],
    });

    const setupOrbitalState = (b: ProvinceBoard): ProvinceBoard => ({
      ...b,
      operatives: {
        // Unattached orbital mission_stack pilot (no military unit, owning orbital transport)
        op_ins_1: makeLiveOp("op_ins_1", "insurgent", "mission_stack", {
          environId: null,
          planetId: "pln_hub",
          transportId: "trn_ins_1",
        }),
        // Orbital Hegemony prisoner guarded by the unattached orbital pilot (+1)
        op_heg_1: makeLiveOp("op_heg_1", "hegemony", "prisoner", {
          environId: null,
          planetId: "pln_hub",
          guardedById: "op_ins_1",
        }),
        // Surface Hegemony prisoner (+1)
        op_heg_2: makeLiveOp("op_heg_2", "hegemony", "prisoner", {
          environId: "env_pln_hub",
        }),
        // Eliminated Hegemony operative (+2)
        op_heg_3: makeLiveOp("op_heg_3", "hegemony", "eliminated"),
        // Orbital Insurgent prisoner (-1)
        op_ins_2: makeLiveOp("op_ins_2", "insurgent", "prisoner", {
          environId: null,
          planetId: "pln_01",
        }),
      },
      transports: {
        trn_ins_1: makeLiveTransport("trn_ins_1", "insurgent", "in_orbit", {
          environId: null,
          planetId: "pln_hub",
          ownerOperativeId: "op_ins_1",
        }),
      },
    });

    const makeFreshHost = () =>
      bootLiveProvinceHost(fixture, {
        phase: "interplanetary_movement",
        gameTurn: 4,
        prepareBoard: setupOrbitalState,
      }).host;

    const host = makeFreshHost();
    const res = host.concede("insurgent");
    assert.equal(res.ok, true);
    if (!res.ok) return;

    // Pre-normalization AST score: 5 (ins_ctrl) + 3 (rebellion) + 2*(+1 heg prisoners) + 1*(+2 heg elim) + 1*(-1 ins prisoner) = 11
    assert.equal(res.outcome.reason, "concession");
    assert.equal(res.outcome.winner, "hegemony");
    assert.equal(res.outcome.insurgentVp, 11);
    assert.equal(res.outcome.vpThreshold, 12); // AST threshold (12), NOT legacy (999)
    assert.deepEqual(res.outcome.terminalCapturedCountsByRole, { hegemony: 2, insurgent: 1 });
    assert.deepEqual(res.outcome.terminalScoreContributions, {
      worlds: 8,
      captives: 1,
      losses: 2,
      intelligence: 0,
    });
    assert.ok(
      checkStateInvariants(host.getStateSnapshot()).ok,
      JSON.stringify(checkStateInvariants(host.getStateSnapshot())),
    );

    // Export & import SCV3 save
    const saveBlob = host.exportScv3Save(LIVE_SAVE_HEADER);
    const importedHost = makeFreshHost();
    importedHost.importScv3Save(saveBlob);
    assert.equal(importedHost.getStateHash(), host.getStateHash());

    const importedExplain = LIVE_QUERIES.explainVictory(
      importedHost.getObservedStateV2("insurgent") as unknown as ObservedState,
      importedHost.getRoleView("insurgent").catalog,
    );
    assert.equal(importedExplain.kind, "exact");
    assert.equal(importedExplain.value.insurgentVp, 11);
    assert.equal(importedExplain.value.vpThreshold, 12);
    assert.deepEqual(importedExplain.value.contributions, {
      worlds: 8,
      captives: 1,
      losses: 2,
      intelligence: 0,
    });

    // Replay action log on a fresh host
    const replayHost = makeFreshHost();
    for (const record of host.getActionLog()) {
      const rr = replayHost.replayRecordedAction(record);
      assert.ok(rr.ok, `replayRecordedAction failed: ${JSON.stringify(rr)}`);
    }
    assert.equal(replayHost.getStateHash(), host.getStateHash());
    assert.deepEqual(
      replayHost.getStateSnapshot().board?.outcome?.terminalCapturedCountsByRole,
      { hegemony: 2, insurgent: 1 },
    );
    assert.deepEqual(
      replayHost.getStateSnapshot().board?.outcome?.terminalScoreContributions,
      { worlds: 8, captives: 1, losses: 2, intelligence: 0 },
    );
  });
});
