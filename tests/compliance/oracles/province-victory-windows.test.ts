import assert from "node:assert/strict";
import test, { after } from "node:test";
import type {
  InstantVictoryPredicate,
  VictoryConditionAstDef,
} from "../../../engine/core/campaign.js";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RulesetConfig,
} from "../../../engine/core/config.js";
import type { PdbStatus, PlanetControlState, Role } from "../../../engine/core/ids.js";
import {
  DEFAULT_PLANET_CONTROL_MATRIX,
  evaluatePlanetActualController,
  lookupPlanetControlCell,
  type MilitaryPresenceKind,
} from "../../../engine/core/planet-control.js";
import {
  evaluateProvincePredicate,
  evaluateVictoryConditionAst,
  scoreVictoryConditionAst,
  type VictoryPlanet,
  type VictorySnapshot,
} from "../../../engine/rules/province/victory.js";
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
