import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { CampaignPack, PossessionMode, ScenarioDef } from "../../../engine/core/campaign.js";
import type { RuleTableMap } from "../../../engine/core/config.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { rollDieRouted } from "../../../engine/core/rng-adapter.js";
import { createRngV2 } from "../../../engine/core/rng-v2.js";
import type { GameState, OperativeState, UnitState } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { reactionFrameHandler } from "../../../engine/rules/movement/reaction.js";
import { handleProvinceInterplanetaryMoveFrame as move } from "../../../engine/rules/province/hyperjump.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import {
  handleProvinceTransitInterruptFrame as cross, type ProvinceFlightFrame,
} from "../../../engine/rules/province/orbital-detection.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import { previewDetectionOdds } from "../../../engine/rules/queries/index.js";
import { createSyntheticPublicCatalog } from "../../fixtures/observed/index.js";
import type { PdbLevel } from "../../../engine/core/ids.js";
import {
  buildDetectionProfile,
  DETECTION_COLUMNS,
  lookupDetectionCell,
  orbitalDetectionModifiers,
  resolveDetectionRoll,
  type DetectionOutcomeCode,
  type ScannerMode,
} from "../../../engine/rules/queries/tables/detection.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";

const SUITE_ID = "province-detection-oracle.test.ts";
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

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

/**
 * Independently authored 48-cell Detection Table (8 columns x 6 die faces).
 * Columns: 0, 1, 2, 3, 4, 5-6, 7-8, 9+.
 * Includes ERR-01/ERR-02 corrected "*" at (Evasion 1, Die 1) => "D*".
 */
const INDEPENDENT_BASE_GRID: readonly (readonly string[])[] = [
  ["Dd", "D*", "U", "U", "U", "U", "U", "U"],
  ["Dd", "D*", "D*", "D", "U", "U", "U", "U"],
  ["Dd", "Dd", "D*", "D*", "D", "U", "U", "U"],
  ["E*", "Dd", "Dd", "D*", "D*", "D", "U", "U"],
  ["E*", "Dd", "Dd", "Dd", "D*", "D*", "D", "U"],
  ["E*", "E*", "E*", "Dd", "Dd", "D*", "D*", "D"],
];

interface IndependentRowSpec {
  readonly rowId: string;
  readonly levels: readonly PdbLevel[];
  readonly up: boolean;
  readonly scanner: boolean;
  readonly expected: (
    mode: ScannerMode,
    strength: number,
  ) => {
    readonly eligible: boolean;
    readonly minimumStrength: number;
    readonly effectiveLevel: PdbLevel;
    readonly shift: number;
    readonly downgradesDdAndE: boolean;
  };
}

/**
 * Independently authored 10-row orbital detection posture/scanner matrix (DET-ROW-01..10).
 */
const INDEPENDENT_ORBITAL_ROWS: readonly IndependentRowSpec[] = [
  {
    rowId: "DET-ROW-01",
    levels: [2],
    up: true,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 2,
      shift: -2 - Math.floor(s / 3),
      downgradesDdAndE: false,
    }),
  },
  {
    rowId: "DET-ROW-02",
    levels: [2],
    up: true,
    scanner: true,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 1,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: false,
    }),
  },
  {
    rowId: "DET-ROW-03",
    levels: [1],
    up: true,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 1,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: false,
    }),
  },
  {
    rowId: "DET-ROW-04",
    levels: [1],
    up: true,
    scanner: true,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 0,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-05",
    levels: [0],
    up: true,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: true,
      minimumStrength: 0,
      effectiveLevel: 0,
      shift: 0 - Math.floor(s / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-06",
    levels: [0],
    up: true,
    scanner: true,
    expected: (mode, s) =>
      mode === "faq_down"
        ? {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          }
        : {
            eligible: true,
            minimumStrength: 0,
            effectiveLevel: 0,
            shift: 2 - Math.floor(s / 3),
            downgradesDdAndE: true,
          },
  },
  {
    rowId: "DET-ROW-07",
    levels: [0],
    up: false,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: s >= 5,
      minimumStrength: 5,
      effectiveLevel: 0,
      shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-08",
    levels: [0],
    up: false,
    scanner: true,
    expected: (mode, s) =>
      mode === "faq_down"
        ? {
            eligible: s >= 10,
            minimumStrength: 10,
            effectiveLevel: 0,
            shift: 0 - Math.floor(Math.max(0, s - 10) / 3),
            downgradesDdAndE: true,
          }
        : {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 2 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          },
  },
  {
    rowId: "DET-ROW-09",
    levels: [1, 2],
    up: false,
    scanner: false,
    expected: (_mode, s) => ({
      eligible: s >= 5,
      minimumStrength: 5,
      effectiveLevel: 0,
      shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
      downgradesDdAndE: true,
    }),
  },
  {
    rowId: "DET-ROW-10",
    levels: [1, 2],
    up: false,
    scanner: true,
    expected: (mode, s) =>
      mode === "faq_down"
        ? {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 0 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          }
        : {
            eligible: s >= 5,
            minimumStrength: 5,
            effectiveLevel: 0,
            shift: 2 - Math.floor(Math.max(0, s - 5) / 3),
            downgradesDdAndE: true,
          },
  },
];

const ORBITAL_STRENGTH_BOUNDARIES = [0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13] as const;
const SCANNER_MODES: readonly ScannerMode[] = ["faq_down", "shift_right_2"];

test("T2-ORC-DET-001..048: all 48 base Detection Table cells match independent oracle", () => {
  let index = 1;
  for (let colIdx = 0; colIdx < DETECTION_COLUMNS.length; colIdx += 1) {
    for (let die = 1; die <= 6; die += 1) {
      const caseId = `T2-ORC-DET-${pad3(index++)}`;
      runCase(caseId, () => {
        const token = INDEPENDENT_BASE_GRID[die - 1]![colIdx]!;
        const expectedStar = token.endsWith("*");
        const expectedOutcome = (expectedStar ? token.slice(0, -1) : token) as DetectionOutcomeCode;

        const actual = lookupDetectionCell(colIdx, die);
        assert.equal(actual.outcome, expectedOutcome);
        assert.equal(actual.specialAttack, expectedStar);
      });
    }
  }
});

test("T2-ORC-DET-049..268: 11 orbital strengths x 10 physical rows (DET-ROW-01..10) x 2 policy modes", () => {
  let index = 49;
  for (const row of INDEPENDENT_ORBITAL_ROWS) {
    for (const mode of SCANNER_MODES) {
      for (const strength of ORBITAL_STRENGTH_BOUNDARIES) {
        const caseId = `T2-ORC-DET-${pad3(index++)}`;
        runCase(caseId, () => {
          const expected = row.expected(mode, strength);

          for (const level of row.levels) {
            const actual = orbitalDetectionModifiers(level, row.up, row.scanner, mode, strength);
            assert.equal(actual.eligible, expected.eligible, `${row.rowId} L${level} ${mode} S=${strength} eligible`);
            assert.equal(
              actual.minimumStrength,
              expected.minimumStrength,
              `${row.rowId} L${level} ${mode} S=${strength} minimumStrength`,
            );
            assert.equal(
              actual.effectiveLevel,
              expected.effectiveLevel,
              `${row.rowId} L${level} ${mode} S=${strength} effectiveLevel`,
            );
            assert.equal(actual.shift, expected.shift, `${row.rowId} L${level} ${mode} S=${strength} shift`);

            // Verify level0Downgrade parity via resolveDetectionRoll on (col 0, die 6) where raw cell is "E*".
            const profile = buildDetectionProfile(
              {
                maneuver: 0,
                pilotNavigation: 1,
                baseLevel: actual.effectiveLevel,
                alreadyDetected: false,
                extraColumnShift: -2,
              },
              mode,
            );
            const resolved = resolveDetectionRoll(profile, 6);
            assert.equal(resolved.rawCell?.outcome, "E");
            assert.equal(resolved.outcome, expected.downgradesDdAndE ? "D" : "E");
          }
        });
      }
    }
  }
});

function live(id: number, title: string, fn: () => void) {
  const caseId = `T2-ORC-DET-${id}`;
  test(`${caseId} ${title}`, () => runCase(caseId, fn));
}

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const sandbox = loaded.value;
const system = sandbox.galaxy.systems[0]!;
const template = system.planets[0]!;
const planets = ["origin", "target", "home"].map(id => ({
  ...template, id, forcePointValue: 1, isProvincialCapital: id === "target",
  environs: [{ ...template.environs[0]!, id: id + "_site", isHqEligible: true }],
}));
const crew = ["pilot", "guest"];
const enter = { kind: "enter" } as const;
const scan: PossessionMode = {
  id: "scan", label: "Scan", trigger: "on_detection_check", durability: { kind: "permanent" },
  effects: [{ kind: "modify_pdb_level", delta: -1, owner: "opponent", effectiveOnly: true }],
};
const breakdown: PossessionMode = {
  id: "wear", label: "Wear", trigger: "passive", effects: [],
  durability: { kind: "breakdown", rollCadence: "per_use", failOn: [1, 2, 3, 4, 5, 6],
    effectStillApplies: true, returnToDeck: true },
};

// Select real seeds by first detection face. Other domains, including deck setup, are independent.
const seeds = new Map<number, number>();
for (let seed = 1; seed <= 200 && seeds.size < 6; seed++) {
  const die = rollDieRouted(createRngV2(seed), 6, { legacyStream: "dice", v3Domain: "detection" });
  seeds.set(die.value, seed);
}
assert.equal(seeds.size, 6);

interface Options {
  level?: PdbLevel;
  down?: boolean;
  scanner?: boolean;
  mode?: ScannerMode;
  fragile?: boolean;
  optional?: boolean;
  detected?: boolean;
  damaged?: boolean;
  variant?: boolean;
  maneuver?: number;
  navigation?: number;
  uncapped?: boolean;
  fleet?: number[];
  excluded?: "interceptor" | "specialist" | "cargo";
  overrides?: RuleTableMap;
  orbit?: boolean;
  reaction?: boolean;
}

function fixture(o: Options = {}, die = 1) {
  const source = sandbox.scenarios[0]!;
  const scenario: ScenarioDef = {
    ...source, id: "crossing", activeSystemIds: [system.id], reinforcements: [],
    provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
      insurgentZeroControlledStartPolicy: "reject" },
    ruleset: { ...source.ruleset, tier: "province", hqMode: "relocatable_extension",
      corrections: { ...source.ruleset.corrections, scannerVsLevel0Mode: o.mode ?? "faq_down",
        detectionDeclineMode: o.optional ? "optional_decline_clears_on_departure" : "mandatory_when_eligible" },
      variantFlags: { ...source.ruleset.variantFlags, shipOffenseInDefensiveEncounters: !!o.variant },
      tableOverrides: o.overrides ?? {} },
    startingForces: { insurgent: { units: [], operativeIds: crew, transportIds: ["craft"], possessionIds: [] },
      hegemony: { units: [], operativeIds: [], transportIds: [] } },
    planetOverrides: {
      home: { controlState: "insurgent_controlled" },
      origin: { controlState: "hegemony_controlled", pdbLevel: o.level ?? 1, pdbStatus: o.down ? "down" : "up" },
      target: { controlState: "hegemony_controlled", pdbLevel: 1, pdbStatus: "up" },
    },
  };
  const strengths = [...o.fleet ?? []];
  if (o.excluded) strengths.push(9);
  const units: Record<string, UnitState> = {};
  const campaign: CampaignPack = {
    ...sandbox, scenarios: [scenario],
    galaxy: { ...sandbox.galaxy, systems: [{ ...system, planets }], populationHomeworlds: {} },
    characters: crew.map(id => ({ ...sandbox.characters[0]!, id, role: "insurgent", traits: [],
      navigation: id === "pilot" ? o.navigation ?? 2 : 0 })),
    possessions: {
      transports: [{ ...sandbox.possessions.transports[0]!, id: "craft", passengers: 3,
        maneuver: o.maneuver ?? 2, ignorePilotNavCap: !!o.uncapped, shields: 2, offense: 2 }],
      possessions: [{ ...sandbox.possessions.possessions[0]!, id: "sensor", nonRepairable: false,
        modes: o.fragile ? [scan, breakdown] : [scan] }],
    },
    units: strengths.map((spaceCombat, i) => {
      const id = "ship_" + i;
      const excluded = i === strengths.length - 1 ? o.excluded : undefined;
      units[id] = { id, role: "hegemony", templateId: id, planetId: "origin", creationOrdinal: i + 1,
        status: excluded === "cargo" ? "loaded_cargo" : "in_orbit",
        ...(excluded === "cargo" && { carrierUnitId: "ship_0" }),
        orbitalStackKind: excluded === "interceptor" ? "interception" : "unintercepted",
        environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true };
      return { id, name: id, role: "hegemony", category: "line", mobile: true, spaceCapable: true,
        ...(excluded === "specialist" && { unitClass: "specialist_ambush" as const }),
        spaceCombat, environCombat: 1, forcePointCost: 1, hiddenStrength: false, availableTiers: ["province"] };
    }),
  };
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: seeds.get(die)! });
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const frame: ProvinceFlightFrame = {
    kind: "province_transit_interrupt", frameId: "province_interrupt_1", role: "insurgent",
    planetId: "origin", leg: "departure", transportId: "craft", pilotId: "pilot", survivorIds: crew,
    accumulatedDamage: Number(!!o.damaged), declaredItemIds: o.scanner ? ["sensor"] : [], frozenEscortedPrisonerIds: [],
  };
  const location = { role: "insurgent", environId: null, planetId: o.orbit ? "origin" : null,
    orbitalStackKind: o.orbit ? "unintercepted" : null, movedThisSegment: false, currentMilitaryUnitId: null } as const;
  const operatives: Record<string, OperativeState> = {};
  for (const id of crew) operatives[id] = { ...location, id, lane: o.orbit ? "mission_stack" : "in_transit",
    wounds: 0, detected: !!o.detected, actedThisTurn: false, disabledThisPhase: false, guardedById: null,
    transportId: id === "pilot" ? "craft" : null, activeModifiers: [] };
  const phase = o.reaction ? "enemy_reaction" : "character_movement";
  const activeRole = o.reaction ? "hegemony" : "insurgent";
  const province = initial.board.province;
  const state: GameState = { ...initial, phase, activeTurnRole: activeRole, frameStack: [frame],
    board: { ...initial.board, activeTurnPhase: phase, units, operatives,
      province: { ...province, clock: { ...province.clock, phase, activeRole, strategicStage: "player_turn",
        segment: "movement", playerTurnOrdinal: 1, gameTurn: 1, turnSlot: 1 } },
      transports: { craft: { ...location, id: "craft", ownerOperativeId: "pilot", damaged: !!o.damaged,
        nonRepairable: false, zone: o.orbit ? "in_orbit" : "in_transit" } },
      possessions: o.scanner ? { sensor: { id: "sensor", ownerOperativeId: "pilot", zone: "owned",
        confiscatedByRole: null, declaredInContext: null, usedThisPhaseCount: {} } } : {},
    } };
  return { state, kernel, frame, campaign, scenario };
}

type Crossing = ReturnType<typeof cross>;
function start(o: Options, die = 1) {
  const { state, frame, kernel } = fixture(o, die);
  return cross(state, frame, kernel, enter);
}
function completed(r: Crossing) {
  assert.equal(r.step.kind, "complete");
  assert.equal(r.step.result.status, "completed");
  return r.step.result.payload;
}
function waiting(r: Crossing, kind: string) {
  assert.equal(r.step.kind, "await");
  assert.equal(r.step.decision.mode, "single");
  assert.equal(r.step.decision.prompt.kind, kind);
  assert.equal(r.step.frame.kind, "province_transit_interrupt");
  return { frame: r.step.frame, decision: r.step.decision };
}
function draws(s: GameState) {
  assert.equal(s.rng.algorithm, createRngV2(1).algorithm);
  return s.rng.streams.detection.draws;
}
function checkCrew(s: GameState, detected: boolean) {
  for (const id of crew) assert.equal(s.board!.operatives[id]!.detected, detected);
}
function destroyed(s: GameState) {
  assert.equal(s.board!.transports["craft"]!.zone, "removed");
  for (const id of crew) assert.equal(s.board!.operatives[id]!.lane, "eliminated");
}
function event(s: GameState) {
  const e = s.events?.find(e => e.kind === "detection.resolved");
  assert.ok(e);
  return e.payload;
}
function column(o: Options, expected: string) {
  const prompt = waiting(start({ ...o, optional: true }), "base.detect").decision;
  assert.equal(prompt.mode, "single");
  assert.equal(prompt.prompt.context["finalColumnKey"], expected);
}
function answer(o: Options, attempt: boolean, die = 1) {
  const { state, frame, kernel } = fixture({ ...o, optional: true }, die);
  const first = cross(state, frame, kernel, enter);
  const pending = waiting(first, "base.detect");
  assert.equal(draws(first.state), 0);
  if (o.scanner) assert.deepEqual(first.state.board!.possessions["sensor"]!.usedThisPhaseCount, {});
  return cross(first.state, pending.frame, kernel, { kind: "action", role: "hegemony",
    action: { kind: "base.detect", payload: { attempt } } });
}

live(269, "prior detection stacks with the orbital shift", () => {
  column({ fleet: [3] }, "3");
  column({ fleet: [3], detected: true }, "2");
});
live(270, "uncapped maneuver seven plus navigation two reaches nine", () => {
  column({ maneuver: 7 }, "5-6");
  column({ maneuver: 7, uncapped: true }, "9+");
});
live(271, "navigation zero cannot fly even without the cap", () => {
  const invalid = start({ navigation: 0, uncapped: true });
  assert.equal(invalid.step.kind, "complete");
  assert.equal(invalid.step.result.status, "cancelled");
  assert.equal(invalid.step.result.payload["reason"], "invalid_flight");
  assert.equal(draws(invalid.state), 0);
  assert.equal(completed(start({ navigation: 1 }))["outcome"], "U");
});
live(272, "uncontested departure clears the crew without rolling", () => {
  const r = start({ detected: true, down: true });
  assert.equal(completed(r)["skipped"], true);
  assert.equal(draws(r.state), 0);
  checkCrew(r.state, false);
});
live(273, "rolled U clears the crew", () => {
  const r = start({ detected: true });
  assert.equal(completed(r)["outcome"], "U");
  assert.equal(draws(r.state), 1);
  checkCrew(r.state, false);
});
live(274, "a star needs at least one eligible orbital point", () => {
  const empty = completed(start({}, 4));
  assert.equal(empty["outcome"], "D");
  assert.equal(empty["specialAttack"], false);
  waiting(start({ fleet: [1] }, 4), "space.fleetDetachAttack");
});
live(275, "direct elimination supersedes the star at both operational levels", () => {
  for (const level of [1, 2] as const) {
    const r = start({ level, maneuver: 1, navigation: 1, fleet: [1] }, 6);
    const p = completed(r);
    assert.equal(p["outcome"], "E");
    assert.equal(p["specialAttack"], false);
    destroyed(r.state);
  }
});
live(276, "level zero downgrades elimination but retains the star", () => {
  const r = start({ level: 0, maneuver: 1, navigation: 1, fleet: [1] }, 6);
  waiting(r, "space.fleetDetachAttack");
  assert.equal(event(r.state)["outcome"], "D");
  checkCrew(r.state, true);
});
live(277, "successive damage destroys the craft and crew", () => {
  // The first hit marks the crew detected, moving the arrival roll from column four to three.
  const { state, frame, kernel } = fixture({ overrides: { detection: fixedColumn("3", "Dd") } }, 6);
  const first = cross(state, frame, kernel, enter);
  assert.equal(completed(first)["outcome"], "Dd");
  assert.equal(first.state.board!.transports["craft"]!.damaged, true);
  checkCrew(first.state, true);
  const next = { ...frame, leg: "arrival", planetId: "target", accumulatedDamage: 1 } as const;
  const second = cross(first.state, next, kernel, enter);
  assert.equal(completed(second)["accumulatedDamage"], 2);
  assert.equal(completed(second)["outcome"], "E");
  destroyed(second.state);
});

function attack(o: Options = {}, withdrawRequested = false) {
  const { state, frame, kernel } = fixture({ fleet: [1, 2], ...o }, 4);
  const first = cross(state, frame, kernel, enter);
  const pending = waiting(first, "space.fleetDetachAttack");
  const r = cross(first.state, pending.frame, kernel, { kind: "action", role: "insurgent",
    action: { kind: "space.fleetDetachAttack", payload: { withdrawRequested } } });
  assert.deepEqual(r.state.board!.units, state.board!.units);
  const p = completed(r);
  assert.equal(p["fleetLosses"], 0);
  return { state: r.state, p };
}

live(278, "strongest ship minus shields gives differential zero", () => {
  assert.equal(attack().p["column"], 4);
  assert.equal(attack({ fleet: [2, 1] }).p["column"], 4);
});
live(279, "intact piloted craft adds offense to shields under VAR-EO-07", () => {
  assert.equal(attack({ variant: true }).p["column"], 2);
});
live(280, "damaged craft loses the defensive offense bonus", () => {
  assert.equal(attack({ variant: true, damaged: true }).p["column"], 4);
});
live(281, "failed active withdrawal shifts one column for a single round", () => {
  for (const success of [true, false]) {
    const { p, state } = attack({ overrides: { operativeBreakOff: { "active:0": success ? 6 : 0, "inactive:0": 6 } } }, true);
    assert.equal(p["withdrew"], success);
    assert.equal(draws(state), success ? 2 : 3);
    if (!success) {
      assert.equal(p["column"], 5);
      assert.equal(p["roundsResolved"], 1);
    }
  }
});
function excludedShip(excluded: NonNullable<Options["excluded"]>) {
  const o = { down: true, excluded };
  const r = start({ ...o, fleet: [4] });
  assert.equal(completed(r)["skipped"], true);
  assert.equal(draws(r.state), 0);
  column({ ...o, fleet: [5] }, "4");
}
live(282, "interception stacks cannot supply detection strength", () => excludedShip("interceptor"));
live(283, "specialists and cargo cannot supply detection strength", () => {
  excludedShip("specialist");
  excludedShip("cargo");
});
live(284, "eligible mandatory check rolls immediately", () => {
  const r = start({ fleet: [5], down: true }, 3);
  assert.equal(completed(r)["outcome"], "D");
  assert.equal(draws(r.state), 1);
  checkCrew(r.state, true);
});
live(285, "declining departure clears the crew and spends no item use", () => {
  const r = answer({ detected: true, scanner: true, fragile: true }, false);
  assert.equal(completed(r)["declined"], true);
  assert.equal(draws(r.state), 0);
  assert.deepEqual(r.state.board!.possessions["sensor"]!.usedThisPhaseCount, {});
  checkCrew(r.state, false);
});
live(286, "accepted and mandatory rolls agree across all ten postures", () => {
  for (const row of INDEPENDENT_ORBITAL_ROWS) {
    const o = { level: row.levels[0]!, down: !row.up, scanner: row.scanner, fleet: [10] };
    const mandatory = start(o, 3);
    const accepted = answer(o, true, 3);
    assert.deepEqual(event(accepted.state), event(mandatory.state));
    assert.deepEqual(accepted.state.rng, mandatory.state.rng);
    assert.deepEqual(accepted.state.board!.operatives, mandatory.state.board!.operatives);
    assert.equal(accepted.step.kind, mandatory.step.kind);
  }
});
live(287, "contested interplanetary movement rolls on both legs", () => {
  const { state, kernel } = fixture({ orbit: true, scanner: true });
  const parent = { kind: "province_interplanetary_move", frameId: "province_move_1" } as const;
  let result = move({ ...state, frameStack: [parent] }, parent, kernel, {
    kind: "action", role: "insurgent", action: { kind: "ops.move", payload: {
      transportId: "craft", pilotId: "pilot", passengerIds: ["guest"], declaredItemIds: ["sensor"],
      destination: { kind: "orbit", planetId: "target" },
    } },
  });
  for (const leg of ["departure", "arrival"]) {
    assert.equal(result.step.kind, "push");
    const { parent: suspended, child } = result.step;
    assert.equal(child.kind, "province_transit_interrupt");
    assert.equal(suspended.kind, parent.kind);
    const r = cross(result.state, child, kernel, enter);
    assert.equal(r.step.kind, "complete");
    assert.equal(r.step.result.status, "completed", JSON.stringify(r.step.result.payload));
    assert.equal(r.state.events?.filter(e => e.kind === "detection.resolved").at(-1)?.payload["leg"], leg);
    result = move(r.state, suspended, kernel, { kind: "child_complete", result: r.step.result });
  }
  assert.equal(draws(result.state), 2);
  assert.deepEqual(result.state.board!.possessions["sensor"]!.usedThisPhaseCount, { scan: 2 });
  assert.equal(result.state.board!.transports["craft"]!.planetId, "target");
});

function fixedColumn(key: string, cell: string) {
  return Object.fromEntries([1, 2, 3, 4, 5, 6].map(die => [`${key}:${die}`, cell]));
}

// Count actual frame outcomes over six distinct first rolls. A skipped check is certain U.
function compareOdds(o: Options) {
  const { state, kernel, campaign, frame, scenario } = fixture(o);
  const view = new LocalGameHost(state, { kernel }).getObservedState("insurgent");
  const catalog = { ...createSyntheticPublicCatalog(), ruleset: scenario.ruleset,
    systems: campaign.galaxy.systems, units: campaign.units, characters: campaign.characters, ...campaign.possessions };
  const preview = previewDetectionOdds(view, catalog, frame);
  assert.equal(preview.kind, "exact");
  const counts = { U: 0, D: 0, Dd: 0, E: 0 };
  for (let die = 1; die <= 6; die++) {
    const r = start(o, die);
    if (!draws(r.state)) {
      assert.equal(completed(r)["skipped"], true);
      counts.U++;
    } else {
      const e = event(r.state);
      assert.equal(e["die"], die);
      const outcome = e["outcome"];
      assert.ok(outcome === "U" || outcome === "D" || outcome === "Dd" || outcome === "E");
      counts[outcome]++;
    }
  }
  const mismatches: string[] = [];
  for (const key of ["U", "D", "Dd", "E"] as const) {
    const { numerator, denominator } = preview.value.outcomes[key];
    if (numerator * 6 !== counts[key] * denominator)
      mismatches.push(`${key} preview ${numerator}/${denominator}, live ${counts[key]}/6`);
  }
  return mismatches;
}
live(288, "preview matches all six live faces across postures and scanner policies", () => {
  const mismatches: string[] = [];
  for (const row of INDEPENDENT_ORBITAL_ROWS) for (const level of row.levels) for (const mode of SCANNER_MODES) {
    for (const strength of [0, 5, 10]) {
      const differences = compareOdds({ level, down: !row.up, scanner: row.scanner,
        mode, fleet: strength ? [strength] : [] });
      if (differences.length) mismatches.push(`${row.rowId} L${level} ${mode} S=${strength} ${differences.join(", ")}`);
    }
  }
  assert.equal(mismatches.length, 0, mismatches.length + " posture mismatches\n" + mismatches.slice(0, 6).join("\n"));
});

function threshold(o: Options, minimum: number, key: string) {
  if (minimum) {
    const below = start({ ...o, fleet: [minimum - 1] });
    assert.equal(completed(below)["skipped"], true);
    assert.equal(draws(below.state), 0);
    if (o.scanner) assert.deepEqual(below.state.board!.possessions["sensor"]!.usedThisPhaseCount, {});
  }
  const eligible = { ...o, fleet: minimum ? [minimum] : [] };
  column(eligible, key);
  const r = start(eligible);
  assert.equal(draws(r.state), 1);
  if (o.scanner) assert.deepEqual(r.state.board!.possessions["sensor"]!.usedThisPhaseCount, { scan: 1 });
}
const low = { level: 0, scanner: true } as const;
live(289, "scanner neutralizes level zero up below five", () => threshold(low, 5, "4"));
live(290, "alternate scanner policy grants two columns even at zero strength", () => {
  threshold({ ...low, mode: "shift_right_2" }, 0, "7-8");
});
live(291, "double suppression needs ten and first shifts at thirteen", () => {
  const o = { ...low, down: true };
  threshold(o, 10, "4");
  column({ ...o, fleet: [12] }, "4");
  column({ ...o, fleet: [13] }, "3");
});
live(292, "alternate scanner policy at level zero down needs five", () => {
  threshold({ ...low, down: true, mode: "shift_right_2" }, 5, "7-8");
});
function exceptional(o: Options, downgraded: boolean) {
  for (const [maneuver, navigation, raw] of [[2, 2, "Dd"], [1, 1, "E"]] as const) {
    const r = start({ ...o, maneuver, navigation }, 6);
    assert.equal(event(r.state)["outcome"], downgraded ? "D" : raw);
    if (downgraded) assert.equal(r.state.board!.transports["craft"]!.damaged, false);
    else if (raw === "E") destroyed(r.state);
    else assert.equal(r.state.board!.transports["craft"]!.damaged, true);
  }
}
live(293, "scanner removes the level two shift but keeps exceptional outcomes", () => {
  const o = { level: 2, scanner: true } as const;
  column(o, "4");
  exceptional(o, false);
  const r = answer({ ...o, fragile: true, fleet: [1] }, true, 4);
  waiting(r, "space.fleetDetachAttack");
  const item = r.state.board!.possessions["sensor"]!;
  assert.deepEqual(item.usedThisPhaseCount, { scan: 1, wear: 1 });
  assert.equal(Reflect.get(item, "inoperative"), true);
  assert.equal(item.zone, "owned");
});
live(294, "scanner downgrades both exceptional results at level one", () => {
  exceptional({ level: 1, scanner: true }, true);
});
live(295, "down bases need five and downgrade damage and elimination", () => {
  for (const level of [1, 2] as const) {
    threshold({ level, down: true }, 5, "4");
    exceptional({ level, down: true, fleet: [5] }, true);
  }
});
live(296, "alternate scanner policy grants two columns at down levels one and two", () => {
  for (const level of [1, 2] as const)
    threshold({ level, down: true, scanner: true, mode: "shift_right_2" }, 5, "7-8");
});
live(297, "a single overridden cell changes the live roll and preview", () => {
  const o = { overrides: { detection: { "4:1": "Dd" } } };
  assert.equal(completed(start(o))["outcome"], "Dd");
  assert.deepEqual(compareOdds(o), []);
});
live(298, "zero, one, and multiple detachment wounds resolve against hull damage", () => {
  for (const wounds of [0, 1, 2, 3]) for (const damaged of [false, true]) {
    const { state, p } = attack({ damaged, overrides: { operativeCrt: fixedColumn("0", "2/" + wounds) } });
    assert.equal(p["wounds"], wounds);
    if (wounds + Number(damaged) >= 2) destroyed(state);
    else {
      assert.equal(state.board!.transports["craft"]!.damaged, damaged || wounds === 1);
      assert.equal(state.board!.transports["craft"]!.zone, "in_transit");
      checkCrew(state, true);
    }
  }
});
live(299, "orbital reaction respects the strength threshold and clears on U", () => {
  const flags: boolean[] = [];
  for (const [down, strength, rolled] of [[true, 4, false], [true, 5, true], [false, 1, true]] as const) {
    const { state, kernel } = fixture({ reaction: true, orbit: true, detected: true, down, fleet: [strength] });
    const board = state.board!;
    const ground: UnitState = { ...board.units["ship_0"]!, id: "ground", status: "on_map",
      environId: "origin_site", planetId: null, orbitalStackKind: null, creationOrdinal: 2 };
    const first = reactionFrameHandler({ ...state, board: { ...board, units: { ...board.units, ground } } }, {
      kind: "reaction", frameId: "reaction_1", reactingRole: "insurgent", eligibleDestinationIds: ["origin_site"],
      consumedDestinationIds: [], currentDestinationId: null, usedMoverIds: [], reactionAllowed: false,
    }, kernel, enter);
    assert.equal(first.step.kind, "await");
    assert.equal(first.step.frame.kind, "reaction");
    const r = reactionFrameHandler(first.state, first.step.frame, kernel, {
      kind: "action", role: "insurgent", action: { kind: "reaction.move", payload: {
        destinationEnvironId: "origin_site", operativeId: "pilot", passengerIds: ["guest"],
        transportId: "craft", targetLane: "mission_stack",
      } },
    });
    assert.equal(r.step.kind, "complete");
    assert.equal(draws(r.state), Number(rolled));
    if (rolled) {
      assert.equal(r.state.events?.find(e => e.kind === "detection.orbital_resolved")?.payload["outcome"], "U");
      for (const id of crew) flags.push(r.state.board!.operatives[id]!.detected);
    }
    for (const id of crew) assert.equal(r.state.board!.operatives[id]!.environId, "origin_site");
  }
  assert.deepEqual(flags, [false, false, false, false], "U clears both riders at down and up bases");
});
live(300, "interrupted detection survives save, import and recorded action replay", () => {
  const { state, kernel } = fixture({ optional: true, fleet: [1], scanner: true, fragile: true }, 4);
  const open = () => {
    const host = new LocalGameHost(state, { kernel });
    assert.deepEqual(host.bootstrap(), { ok: true });
    return host;
  };
  const original = open();
  const prompt = original.getWireDecisionRequest("hegemony")!;
  assert.equal(prompt.kind, "base.detect");
  const save = original.exportScv3Save({ slotId: "flight", publicationId: "detection_flight_before", generation: 1 });
  const restored = open();
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), original.getStateHash());
  const result = original.submitSessionDecision("hegemony", { decisionToken: prompt.decisionToken,
    action: { kind: "base.detect", payload: { attempt: true } } });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(original.getWireDecisionRequest("insurgent")?.kind, "space.fleetDetachAttack");
  const record = original.getActionLog().at(-1)!;
  assert.deepEqual(restored.replayRecordedAction(record), { ok: true });
  const resumed = open();
  resumed.importScv3Save(original.exportScv3Save({ slotId: "flight", publicationId: "detection_flight_after", generation: 2 }));
  for (const host of [restored, resumed]) {
    assert.equal(host.getStateHash(), original.getStateHash());
    const snapshot = host.getStateSnapshot();
    assert.deepEqual(snapshot.rng, original.getStateSnapshot().rng);
    assert.equal(draws(snapshot), 1);
    checkCrew(snapshot, true);
    assert.deepEqual(snapshot.board!.possessions["sensor"]!.usedThisPhaseCount, { scan: 1, wear: 1 });
    assert.equal(host.getWireDecisionRequest("insurgent")?.kind, "space.fleetDetachAttack");
  }
});
