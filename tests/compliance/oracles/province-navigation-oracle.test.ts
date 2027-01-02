import assert from "node:assert/strict";
import test, { after } from "node:test";
import {
  computeMilitaryHyperjumpProfile,
  lookupHyperjumpCell,
  resolveHyperjumpRoll,
  type HyperjumpCell,
  type HyperjumpUnit,
} from "../../../engine/rules/queries/tables/hyperjump.js";
import { createOracleEvidenceCollector } from "./oracle-evidence-recorder.js";
import type { CampaignPack, ScenarioDef, StarSystemDef } from "../../../engine/core/campaign.js";
import type { GameAction } from "../../../engine/core/actions.js";
import type { GameState, UnitState, OperativeState } from "../../../engine/core/state.js";
import { runScheduler } from "../../../engine/core/scheduler/runner.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import { rollDieRouted } from "../../../engine/core/rng-adapter.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { compileRuleset } from "../../../engine/rules/compile.js";
import { composeProvinceKernel } from "../../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../../engine/rules/province/session.js";
import type { ProvinceBoard } from "../../../engine/rules/province/types.js";
import { previewHyperjump } from "../../../engine/rules/queries/province-queries.js";

const SUITE_ID = "province-navigation-oracle.test.ts";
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
 * Independent Hyperjump 10-band specification oracle (zero shared production math).
 * Bands on adjusted die a = (D - N) + d6:
 *   <= 1 : "1"  (minor_drift)
 *   2..4 : "-"  (arrived)
 *   5    : "1"  (minor_drift)
 *   6    : "-"  (arrived)
 *   7    : "2"  (deep_drift)
 *   8    : "1"  (minor_drift)
 *   9    : "2"  (deep_drift)
 *   10   : "1D" (minor_drift + 1D loss)
 *   11   : "2D" (deep_drift + 2D loss)
 *   >=12 : "2E" (deep_drift + 2E loss)
 */
function independentHyperjumpBand(adjustedDie: bigint): HyperjumpCell {
  if (adjustedDie <= 1n) return "1";
  if (adjustedDie <= 4n) return "-";
  if (adjustedDie === 5n) return "1";
  if (adjustedDie === 6n) return "-";
  if (adjustedDie === 7n) return "2";
  if (adjustedDie === 8n) return "1";
  if (adjustedDie === 9n) return "2";
  if (adjustedDie === 10n) return "1D";
  if (adjustedDie === 11n) return "2D";
  return "2E";
}

function pad3(n: number): string {
  return String(n).padStart(3, "0");
}

test("T2-ORC-NAV-001..060: 10 navigation deficits x 6 die faces match independent 10-band Hyperjump oracle", () => {
  let index = 1;
  for (let deficit = 0; deficit <= 9; deficit += 1) {
    for (let die = 1; die <= 6; die += 1) {
      const caseId = `T2-ORC-NAV-${pad3(index++)}`;
      runCase(caseId, () => {
        const nav = 2;
        const difficulty = nav + deficit;
        const adjusted = BigInt(deficit) + BigInt(die);
        const expectedCell = independentHyperjumpBand(adjusted);

        const resolved = resolveHyperjumpRoll(difficulty, nav, die);
        assert.equal(resolved.consumesRng, true);
        assert.equal(resolved.cell, expectedCell);
        assert.equal(lookupHyperjumpCell(adjusted), expectedCell);
      });
    }
  }
});

test("T2-ORC-NAV-061..072: boundary, stacking, specialist, concealed nav-2, and BigInt overflow-boundary cases", () => {
  // T2-ORC-NAV-061: N > D automatic safe arrival (0 RNG)
  runCase("T2-ORC-NAV-061", () => {
    const res = resolveHyperjumpRoll(3, 4);
    assert.deepEqual(res, { cell: "-", consumesRng: false });
    const resWithDie = resolveHyperjumpRoll(3, 5, 1);
    assert.deepEqual(resWithDie, { cell: "-", consumesRng: false });
  });

  // T2-ORC-NAV-062: N === D boundary (deficit 0, die 1 -> "1" minor drift)
  runCase("T2-ORC-NAV-062", () => {
    const res = resolveHyperjumpRoll(4, 4, 1);
    assert.deepEqual(res, { cell: "1", consumesRng: true });
  });

  // T2-ORC-NAV-063: D = 4, 5, 6 and lower/upper saturation
  runCase("T2-ORC-NAV-063", () => {
    assert.equal(resolveHyperjumpRoll(4, 3, 4).cell, "1"); // adj 5
    assert.equal(resolveHyperjumpRoll(5, 3, 4).cell, "-"); // adj 6
    assert.equal(resolveHyperjumpRoll(6, 3, 4).cell, "2"); // adj 7
    assert.equal(lookupHyperjumpCell(-5n), "1");
    assert.equal(lookupHyperjumpCell(0n), "1");
    assert.equal(lookupHyperjumpCell(1n), "1");
    assert.equal(lookupHyperjumpCell(12n), "2E");
    assert.equal(lookupHyperjumpCell(999n), "2E");
  });

  // T2-ORC-NAV-064: Unled stacking limit L = 3
  runCase("T2-ORC-NAV-064", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 4 },
      { spaceCombat: 3 },
      { spaceCombat: 5 },
      { spaceCombat: 4 },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 3);
    assert.equal(profile.stackPenalty, 1);
    assert.equal(profile.effectiveNavigation, 2n);
    assert.equal(profile.allSpecialists, false);
  });

  // T2-ORC-NAV-065: Space-leader stacking limit L = 4
  runCase("T2-ORC-NAV-065", () => {
    const fourUnits: HyperjumpUnit[] = [
      { spaceCombat: 3 },
      { spaceCombat: 4 },
      { spaceCombat: 4 },
      { spaceCombat: 5 },
    ];
    const p4 = computeMilitaryHyperjumpProfile(fourUnits, true, false);
    assert.equal(p4.stackPenalty, 0);
    assert.equal(p4.effectiveNavigation, 3n);

    const sixUnits: HyperjumpUnit[] = [...fourUnits, { spaceCombat: 4 }, { spaceCombat: 4 }];
    const p6 = computeMilitaryHyperjumpProfile(sixUnits, true, false);
    assert.equal(p6.stackPenalty, 2);
    assert.equal(p6.effectiveNavigation, 1n);
  });

  // T2-ORC-NAV-066: Unclamped negative effectiveNavigation
  runCase("T2-ORC-NAV-066", () => {
    const units: HyperjumpUnit[] = Array.from({ length: 6 }, () => ({ spaceCombat: 1 }));
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 1);
    assert.equal(profile.stackPenalty, 3);
    assert.equal(profile.effectiveNavigation, -2n);
  });

  // T2-ORC-NAV-067: All-specialist stack k = 1
  runCase("T2-ORC-NAV-067", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.allSpecialists, true);
    assert.equal(profile.baseNav, 5);
    assert.equal(profile.stackPenalty, 0);
    assert.equal(profile.effectiveNavigation, 5n);
    assert.equal(profile.lossD, 1);
    assert.equal(profile.lossE, 1);
  });

  // T2-ORC-NAV-068: All-specialist stack k = 2 at D = 11, die = 6 -> 2E, lossE = 1
  runCase("T2-ORC-NAV-068", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.allSpecialists, true);
    assert.equal(profile.effectiveNavigation, 5n);
    assert.equal(profile.stackPenalty, 0);
    assert.equal(profile.lossD, 1);
    assert.equal(profile.lossE, 1);
    const roll = resolveHyperjumpRoll(11, profile.effectiveNavigation, 6);
    assert.deepEqual(roll, { cell: "2E", consumesRng: true });
  });

  // T2-ORC-NAV-069: All-specialist stack k = 3 (lossE = 2) and k = 4 (stackPenalty = 0)
  runCase("T2-ORC-NAV-069", () => {
    const k3: HyperjumpUnit[] = Array.from({ length: 3 }, () => ({
      spaceCombat: 1,
      navigationRating: 5,
      unitClass: "specialist_ambush",
    }));
    const p3 = computeMilitaryHyperjumpProfile(k3, false, false);
    assert.equal(p3.stackPenalty, 0);
    assert.equal(p3.lossE, 2);

    const k4: HyperjumpUnit[] = [...k3, { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" }];
    const p4 = computeMilitaryHyperjumpProfile(k4, false, false);
    assert.equal(p4.stackPenalty, 0);
    assert.equal(p4.effectiveNavigation, 5n);
    assert.equal(p4.lossE, 2);
  });

  // T2-ORC-NAV-070: Concealed Nav-2 overrides baseNav = 2 for both ordinary and all-specialist stacks
  runCase("T2-ORC-NAV-070", () => {
    const ordinary: HyperjumpUnit[] = [
      { spaceCombat: 5 },
      { spaceCombat: 5 },
      { spaceCombat: 5 },
      { spaceCombat: 5 },
    ];
    const pOrd = computeMilitaryHyperjumpProfile(ordinary, false, true);
    assert.equal(pOrd.baseNav, 2);
    assert.equal(pOrd.stackPenalty, 1);
    assert.equal(pOrd.effectiveNavigation, 1n);

    const specialists: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
    ];
    const pSpec = computeMilitaryHyperjumpProfile(specialists, false, true);
    assert.equal(pSpec.baseNav, 2);
    assert.equal(pSpec.stackPenalty, 0);
    assert.equal(pSpec.effectiveNavigation, 2n);
  });

  // T2-ORC-NAV-071: Mixed stack filtering and error guards
  runCase("T2-ORC-NAV-071", () => {
    const mixed: HyperjumpUnit[] = [
      { spaceCombat: 4 },
      { spaceCombat: 3 },
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 0, status: "loaded_cargo" },
      { spaceCombat: 2, mobile: false },
      { spaceCombat: 2, spaceCapable: false },
    ];
    const profile = computeMilitaryHyperjumpProfile(mixed, false, false);
    assert.equal(profile.allSpecialists, false);
    assert.equal(profile.eligibleLossUnits.length, 2);
    assert.equal(profile.baseNav, 3);
    assert.equal(profile.stackPenalty, 0);

    assert.throws(() => computeMilitaryHyperjumpProfile([], false, false), RangeError);
    assert.throws(
      () => computeMilitaryHyperjumpProfile([{ spaceCombat: 1, unitClass: "specialist_ambush" }], false, false),
      RangeError,
    );
  });

  // T2-ORC-NAV-072: BigInt overflow-boundary precision
  runCase("T2-ORC-NAV-072", () => {
    const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
    const difficulty = maxSafe + 2n;
    const nav = maxSafe;
    // Exact deficit = 2n, die = 3 -> adjusted = 5n -> "1" (minor_drift).
    const res = resolveHyperjumpRoll(difficulty, nav, 3);
    assert.deepEqual(res, { cell: "1", consumesRng: true });
    assert.equal(lookupHyperjumpCell(difficulty - nav + 3n), "1");
  });
});

test("T2-ORC-NAV-073..080: invalid die, casualty scaling, BigInt scale, off-map difficulty, and distribution sum", () => {
  // T2-ORC-NAV-073: Invalid die rejection
  runCase("T2-ORC-NAV-073", () => {
    assert.throws(() => resolveHyperjumpRoll(3, 3, 0), RangeError);
    assert.throws(() => resolveHyperjumpRoll(3, 3, 7), RangeError);
    assert.throws(() => resolveHyperjumpRoll(3, 3, 2.5), RangeError);
    assert.throws(() => resolveHyperjumpRoll(3, 3), RangeError);
  });

  // T2-ORC-NAV-074: Ordinary stack lossD and lossE = ceil(n / 2) across n = 1..7
  runCase("T2-ORC-NAV-074", () => {
    const expectedLossE = [1, 1, 2, 2, 3, 3, 4];
    for (let n = 1; n <= 7; n += 1) {
      const units: HyperjumpUnit[] = Array.from({ length: n }, () => ({ spaceCombat: 3 }));
      const profile = computeMilitaryHyperjumpProfile(units, false, false);
      assert.equal(profile.lossD, 1);
      assert.equal(profile.lossE, expectedLossE[n - 1]);
    }
  });

  // T2-ORC-NAV-075: Large BigInt negative deficit precision (2^60 scale)
  runCase("T2-ORC-NAV-075", () => {
    const base = 1n << 60n;
    const res = resolveHyperjumpRoll(base, base - 5n, 6);
    assert.deepEqual(res, { cell: "2D", consumesRng: true });
  });

  // T2-ORC-NAV-076: Large BigInt automatic arrival (2^60 scale)
  runCase("T2-ORC-NAV-076", () => {
    const base = 1n << 60n;
    const res = resolveHyperjumpRoll(base, base + 1n);
    assert.deepEqual(res, { cell: "-", consumesRng: false });
  });

  // T2-ORC-NAV-077: Heterogeneous specialist navigationRating uses minimum
  runCase("T2-ORC-NAV-077", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 1, navigationRating: 5, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 3, unitClass: "specialist_ambush" },
      { spaceCombat: 1, navigationRating: 6, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 3);
    assert.equal(profile.effectiveNavigation, 3n);
  });

  // T2-ORC-NAV-078: Mixed ordinary + specialist uses minimum ordinary spaceCombat
  runCase("T2-ORC-NAV-078", () => {
    const units: HyperjumpUnit[] = [
      { spaceCombat: 5 },
      { spaceCombat: 2 },
      { spaceCombat: 1, navigationRating: 6, unitClass: "specialist_ambush" },
    ];
    const profile = computeMilitaryHyperjumpProfile(units, false, false);
    assert.equal(profile.baseNav, 2);
    assert.equal(profile.effectiveNavigation, 2n);
  });

  // T2-ORC-NAV-079: Off-map entry positive difficulty composition
  runCase("T2-ORC-NAV-079", () => {
    // Same-system off-map entry: entryJumpDistance = 2, internal = 0, hazard = 0 -> D = 2 >= 1
    const sameSystemD = 2n;
    assert.deepEqual(resolveHyperjumpRoll(sameSystemD, 3n), { cell: "-", consumesRng: false });
    assert.deepEqual(resolveHyperjumpRoll(sameSystemD, 2n, 1), { cell: "1", consumesRng: true });
    // Onward entry: entryJumpDistance = 2, internal = 3, entryHazard = 1 -> D = 6
    const onwardD = 2n + 3n + 1n;
    assert.deepEqual(resolveHyperjumpRoll(onwardD, 2n, 6), { cell: "1D", consumesRng: true });
  });

  // T2-ORC-NAV-080: 6-face outcome distribution sums to 6/6 (1.0) across deficits 0..9
  runCase("T2-ORC-NAV-080", () => {
    for (let deficit = 0; deficit <= 9; deficit += 1) {
      const counts = new Map<HyperjumpCell, number>();
      for (let die = 1; die <= 6; die += 1) {
        const { cell } = resolveHyperjumpRoll(deficit + 2, 2, die);
        counts.set(cell, (counts.get(cell) ?? 0) + 1);
      }
      const totalFaces = [...counts.values()].reduce((acc, n) => acc + n, 0);
      assert.equal(totalFaces, 6);
    }
  });
});

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const base = loaded.value;
const role = "hegemony";
const destination = { kind: "orbit", planetId: "p_end" } as const;
const personal = { kind: "personal_transport", transportId: "craft", pilotId: "pilot", passengerIds: ["guest"] };
const escorts = { escortOperativeIds: ["pilot"], escortTransportIds: ["craft"] };
const movementDie = (state: GameState) => rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "movement" });

function system(id: string, ...edges: [string, number, number?][]): StarSystemDef {
  const template = base.galaxy.systems[0]!;
  const planet = template.planets[0]!;
  return { ...template, id, planets: [{ ...planet, id: "p_" + id, forcePointValue: 1,
    environs: [{ ...planet.environs[0]!, id: "e_" + id }] }],
    spaceRoutes: edges.map(([toSystemId, jumpDistance, hazardModifier = 0]) =>
      ({ toSystemId, jumpDistance, hazardModifier })) };
}

interface Setup {
  ids?: string[];
  nav?: number;
  personal?: boolean;
  inbound?: boolean;
  retain?: boolean;
  entry?: "start" | "end";
  hazard?: number;
  systems?: StarSystemDef[];
}

// Start at the movement boundary with a seeded movement-domain 3. No action,
// random draw, projection, or continuation is replaced in the kernel.
function fixture(distance: number, options: Setup = {}) {
  const { ids = options.personal ? [] : ["a"], nav = 2, entry } = options;
  const systems = options.systems ?? [
    { ...system("start", ["end", entry ? 1 : distance]), offMapEntryRoutes: [
      { routeId: "gate", externalSystemId: "outside", entrySystemId: "start",
        entryJumpDistance: distance, entryHazardModifier: options.hazard ?? 0 },
    ] }, system("end"),
  ];
  const source = base.scenarios[0]!;
  const empty = { units: [], operativeIds: [], transportIds: [], possessionIds: [] };
  const scenario: ScenarioDef = { ...source, id: "navigation", activeSystemIds: systems.map(s => s.id),
    ruleset: { ...source.ruleset, tier: "province", hqMode: "relocatable_extension",
      variantFlags: { ...source.ruleset.variantFlags, persistInspectedMobileVisibility: !!options.retain } },
    startingForces: { insurgent: empty, hegemony: empty }, reinforcements: [],
    planetOverrides: { p_end: { controlState: "insurgent_controlled", pdbStatus: "down" },
      p_start: { controlState: "hegemony_controlled", pdbStatus: "down" } },
    provinceSetup: { recurringFpSchedule: { mode: "controlled_planet_fp_sum" }, insurgentZeroControlledStartPolicy: "reject" } };
  const line = { id: "line", name: "Line", role, category: "line", mobile: true, spaceCombat: nav,
    spaceCapable: true, environCombat: 1, forcePointCost: 1, hiddenStrength: true, availableTiers: ["province"] } as const;
  const campaign: CampaignPack = { ...base, scenarios: [scenario], galaxy: { ...base.galaxy, systems, populationHomeworlds: {} },
    units: [line, { ...line, id: "special", spaceCombat: 0, unitClass: "specialist_ambush", navigationRating: nav }],
    characters: ["pilot", "guest"].map(id => ({ ...base.characters[0]!, id, role, navigation: nav, traits: [] })),
    possessions: { ...base.possessions, transports: [{ ...base.possessions.transports[0]!, id: "craft",
      passengers: 2, hyperjumpNavBonus: 0 }] } };
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 37 });
  const phase = options.personal ? "character_movement" : "interplanetary_movement";
  const location = { role, planetId: options.inbound ? null : "p_start", environId: null,
    movedThisSegment: false, orbitalStackKind: options.inbound ? null : "unintercepted" } as const;
  const units: Record<string, UnitState> = {};
  ids.forEach((id, creationOrdinal) => {
    units[id] = { ...location, id, creationOrdinal, templateId: id.startsWith("k") ? "special" : "line",
      revealed: false, reactedThisSegment: false, originEnvironId: null, status: entry ? "off_map_reserve" : "in_orbit",
      ...(entry && { planetId: null, orbitalStackKind: null }) };
  });
  const operatives: Record<string, OperativeState> = {};
  for (const id of ["pilot", "guest"]) operatives[id] = { ...location, id, lane: options.inbound ? "in_transit" : "mission_stack", detected: true,
    wounds: 0, guardedById: null, activeModifiers: [], disabledThisPhase: false, actedThisTurn: false,
    currentMilitaryUnitId: null, transportId: options.personal && id === "pilot" ? "craft" : null };
  const p = initial.board.province;
  const board: ProvinceBoard = { ...initial.board, activeTurnPhase: phase, units, operatives,
    transports: { craft: { ...location, id: "craft", zone: options.inbound ? "in_transit" : "in_orbit", damaged: false,
      ownerOperativeId: options.personal ? "pilot" : null } },
    province: { ...p, clock: { ...p.clock, strategicStage: "player_turn", segment: "hegemony_turn",
      gameTurn: 1, turnSlot: 2, activeRole: role, phase, playerTurnOrdinal: 2 },
      orbits: { ...p.orbits, p_start: { interceptionStack: null, pdbTemporarilySuppressed: false,
        uninterceptedIdsByRole: { hegemony: entry ? [] : ids, insurgent: [] } } },
      pendingOffMapEntryByRole: options.inbound ? { hegemony: { operativeIds: ["pilot", "guest"],
        transportIds: ["craft"], committedPersonalEntryOrders: [personal] } } : {},
      economy: { ...p.economy, pendingPurchases: entry ? [{ id: "batch", role, source: "off_map_fp", unitIds: ids,
        committedEntryOrders: [{ unitIds: ids, entryRouteId: "gate", entrySystemId: "start", targetSystemId: entry,
          targetPlanetId: "p_" + entry, destination: { kind: "orbit", planetId: "p_" + entry } }] }] : [] } } };
  const state: GameState = { ...initial, board, phase, activeTurnRole: role,
    frameStack: [{ kind: entry ? "province_offmap_entry" : "province_interplanetary_move", frameId: "province_move_1" }] };
  const start = (snapshot = state) => {
    const host = new LocalGameHost(snapshot, { kernel });
    assert.deepEqual(host.bootstrap(), { ok: true });
    return host;
  };
  return { start, state, systems, kernel };
}

function live(n: number, description: string, check: () => void) {
  const id = "T2-ORC-NAV-" + pad3(n);
  test(id + " " + description, () => runCase(id, check));
}

function submit(host: LocalGameHost, kind: GameAction["kind"], payload: GameAction["payload"], valid = true) {
  const request = host.getWireDecisionRequest(role);
  assert.ok(request);
  const hash = host.getStateHash();
  const result = host.submitSessionDecision(role, { decisionToken: request.decisionToken, action: { kind, payload } });
  assert.equal(result.ok, valid, kind + " " + JSON.stringify(result));
  if (!valid) assert.equal(host.getStateHash(), hash);
}

function jump(host: LocalGameHost, unitIds = ["a"], extra = {}, waypointSystemIds: string[] = [], valid = true) {
  submit(host, "space.hyperjump", { fromSystemId: "start", toSystemId: "end", destination, waypointSystemIds,
    mover: { kind: "military_stack", unitIds, ...extra } }, valid);
}

function resolved(host: LocalGameHost) {
  const event = host.getStateSnapshot().events?.findLast(e => e.kind === "space.hyperjump_resolved");
  assert.ok(event, "Expected a resolved jump, transport zone: " + boardOf(host).transports["craft"]?.zone);
  return event.payload;
}

live(81, "superior navigation arrives without a draw", () => {
  const { start, state } = fixture(1);
  const host = start();
  jump(host);
  const unit = host.getStateSnapshot().board!.units["a"]!;
  assert.deepEqual([unit.status, unit.planetId], ["in_orbit", "p_end"]);
  assert.equal(resolved(host)["die"], null);
  assert.deepEqual(host.getStateSnapshot().rng, state.rng);
});

function boardOf(host: LocalGameHost) {
  return host.getStateSnapshot().board as ProvinceBoard;
}

function drift(host: LocalGameHost, severity: "minor" | "deep", ids: string[], target = "end") {
  const board = boardOf(host);
  const stacks = Object.values(board.province.driftStacks!);
  assert.equal(stacks.length, 1);
  const stack = stacks[0]!;
  assert.deepEqual([stack.severity, stack.driftSystemId, stack.memberUnitIds], [severity, target, ids]);
  for (const id of ids) {
    const u = board.units[id]!;
    assert.deepEqual([u.status, u.driftSystemId, u.planetId], ["in_drift", target, null]);
  }
  return stack;
}

function lose(host: LocalGameHost, selectedUnitIds: string[]) {
  const prompt = host.getWireDecisionRequest(role)!;
  assert.equal(prompt.kind, "space.allocateLosses");
  assert.equal(prompt.context["lossCeiling"], selectedUnitIds.length);
  submit(host, "space.allocateLosses", { source: prompt.context["lossSource"], selectedUnitIds });
}

live(82, "minor drift at the destination", () => {
  const host = fixture(4).start();
  jump(host);
  assert.equal(resolved(host)["cell"], "1");
  assert.equal(drift(host, "minor", ["a"]).originSystemId, "start");
});

live(83, "deep drift with and without casualties", () => {
  for (const [distance, cell, removed] of [[6, "2", 0], [10, "2D", 1], [11, "2E", 2]] as const) {
    for (const ids of [["a", "b", "c"], ["k1", "k2", "k3"]]) {
      const host = fixture(distance, { ids }).start();
      jump(host, ids);
      assert.equal(resolved(host)["cell"], cell);
      if (removed) lose(host, ids.slice(0, removed));
      drift(host, "deep", ids.slice(removed));
      assert.deepEqual(Object.keys(boardOf(host).units), ids.slice(removed));
    }
  }
});

// Advance only the clock and movement flags. The phase driver must discover
// eligible stacks on its own, including the damaged-ship exception.
function nextMovement(host: LocalGameHost, start: ReturnType<typeof fixture>["start"]) {
  const b = boardOf(host);
  const reset = <T extends { movedThisSegment: boolean }>(entities: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(entities).map(([id, item]) => [id, { ...item, movedThisSegment: false }]));
  const board: ProvinceBoard = { ...b, units: reset(b.units), transports: reset(b.transports), operatives: reset(b.operatives),
    province: { ...b.province, concealedNav2DeclaredThisSegment: null,
      clock: { ...b.province.clock, playerTurnOrdinal: 4, gameTurn: 2 } } };
  return start({ ...host.getStateSnapshot(), board, turn: 2, frameStack: [], activeDecisionWindow: null, pendingDecisions: [] });
}

live(84, "next movement requires whole-stack recovery", () => {
  for (const distance of [4, 6]) {
    const ids = ["a", "b"];
    const { start } = fixture(distance, { ids });
    const host = start();
    jump(host, ids);
    assert.equal(host.getWireDecisionRequest(role)!.kind, "space.move");
    const next = nextMovement(host, start);
    assert.equal(next.getWireDecisionRequest(role)!.kind, "space.recoverDrift");
    const rng = next.getStateSnapshot().rng;
    submit(next, "space.recoverDrift", { pass: true }, false);
    const recovery = (unitIds: string[]) => ({ mover: { kind: "military_stack", unitIds }, targetSystemId: "end", destination });
    submit(next, "space.recoverDrift", recovery(["a"]), false);
    submit(next, "space.recoverDrift", recovery(ids));
    assert.deepEqual(boardOf(next).province.driftStacks, {});
    for (const id of ids) assert.equal(boardOf(next).units[id]!.planetId, "p_end");
    assert.deepEqual(next.getStateSnapshot().rng, distance === 4 ? rng : movementDie(host.getStateSnapshot()).next);
  }
});

live(85, "specialists cannot carry either escort type", () => {
  const ids = ["k1", "k2"];
  const host = fixture(1, { ids }).start();
  jump(host, ids, { escortOperativeIds: ["pilot"] }, [], false);
  jump(host, ids, { escortTransportIds: ["craft"] }, [], false);
  jump(host, ids);
  assert.equal(boardOf(host).units["k1"]!.planetId, "p_end");
});

live(86, "mixed fleet reattaches or loses its escorts", () => {
  for (const ids of [["a", "b", "k"], ["a", "k"]]) {
    const host = fixture(9, { ids }).start();
    jump(host, ids, escorts);
    assert.equal(resolved(host)["cell"], "1D");
    lose(host, ["a"]);
    const b = boardOf(host);
    const pilot = b.operatives["pilot"]!, ship = b.transports["craft"]!;
    assert.equal(b.units["a"], undefined);
    if (ids.includes("b")) {
      const stack = drift(host, "minor", ["b", "k"]);
      assert.deepEqual([stack.operativeIds, stack.transportIds], [["pilot"], ["craft"]]);
      assert.deepEqual([pilot.currentMilitaryUnitId, ship.currentMilitaryUnitId], ["b", "b"]);
    } else {
      assert.deepEqual(b.units, {});
      assert.deepEqual(b.province.driftStacks, {});
      assert.deepEqual([pilot.lane, ship.zone], ["eliminated", "removed"]);
    }
  }
});

function fly(host: LocalGameHost) {
  submit(host, "space.hyperjump", { mover: personal, fromSystemId: "start", toSystemId: "end", destination });
}

function inboundFlight(distance: number) {
  const { start } = fixture(distance, { personal: true, inbound: true });
  const host = start();
  submit(host, "space.hyperjump", { mover: { ...personal, entryRouteId: "gate" },
    fromSystemId: "outside", toSystemId: "start", destination: { kind: "orbit", planetId: "p_start" } });
  return { host, start };
}

live(87, "personal damage and destruction", () => {
  const bands = [[9, "1D"], [10, "2D"], [11, "2E"]] as const;
  for (const [distance, cell] of bands) {
    const { host } = inboundFlight(distance);
    checkDamage(host, cell, "start");
  }
  for (const [distance, cell] of bands) {
    const host = fixture(distance, { personal: true }).start();
    fly(host);
    checkDamage(host, cell, "end");
  }

  function checkDamage(host: LocalGameHost, cell: HyperjumpCell, target: string) {
    assert.equal(resolved(host)["cell"], cell);
    const b = boardOf(host);
    const ship = b.transports["craft"]!;
    assert.equal(ship.damaged, true);
    assert.equal(ship.zone, cell === "2E" ? "removed" : "in_drift");
    for (const id of ["pilot", "guest"])
      assert.equal(b.operatives[id]!.lane, cell === "2E" ? "eliminated" : "mission_stack");
    if (cell === "2E") assert.deepEqual(b.province.driftStacks, {});
    else assert.equal(drift(host, cell === "1D" ? "minor" : "deep", [], target).transportId, "craft");
  }
});

// Bootstrap checkpoints compact history. Inspect the same kernel's entry
// event before compaction and compare the resulting board and RNG to the host.
function offMap(distance: number, entry: "start" | "end", nav: number, hazard = 0) {
  const { start, state, kernel } = fixture(distance, { entry, nav, hazard });
  const result = runScheduler(state, kernel);
  assert.ok(result.ok);
  const host = start();
  assert.deepEqual(boardOf(host), result.state.board);
  assert.deepEqual(host.getStateSnapshot().rng, result.state.rng);
  const event = result.state.events?.find(e => e.kind === "space.hyperjump_resolved");
  assert.ok(event);
  return { host, state, event: event.payload };
}

live(88, "same-system and onward entry pay the external leg", () => {
  for (const entry of ["start", "end"] as const) {
    for (const [nav, cell, die] of [[5, "-", null], [3, "-", 3], [2, "1", 3]] as const) {
      const { host, state, event } = offMap(entry === "start" ? 4 : 3, entry, nav);
      assert.deepEqual([event["difficulty"], event["cell"], event["die"]], ["4", cell, die]);
      assert.deepEqual(event["path"], entry === "start" ? ["outside", "start"] : ["outside", "start", "end"]);
      assert.deepEqual(host.getStateSnapshot().rng, die ? movementDie(state).next : state.rng);
      assert.deepEqual(boardOf(host).province.economy.pendingPurchases, []);
      const u = boardOf(host).units["a"]!;
      assert.equal(u.movedThisSegment, true);
      if (cell === "-") assert.deepEqual([u.status, u.planetId], ["in_orbit", "p_" + entry]);
      else drift(host, "minor", ["a"], entry);
    }
  }
});

live(89, "hyperjump clears pilot and passenger detection", () => {
  const inbound = inboundFlight(4).host;
  for (const id of ["pilot", "guest"]) assert.equal(boardOf(inbound).operatives[id]!.detected, false);
  const host = fixture(1, { personal: true }).start();
  for (const id of ["pilot", "guest"]) assert.equal(boardOf(host).operatives[id]!.detected, true);
  fly(host);
  assert.deepEqual(["pilot", "guest"].map(id => boardOf(host).operatives[id]!.detected), [false, false]);
  assert.equal(resolved(host)["cell"], "-");
  for (const id of ["pilot", "guest"]) {
    const op = boardOf(host).operatives[id]!;
    assert.deepEqual(op.planetId, "p_end");
  }
});

function reveals(host: LocalGameHost) {
  return host.getStateSnapshot().events!.filter(e => e.kind === "military.hyperjump_strength_revealed");
}

live(90, "occurrence-time reveal and variant retention", () => {
  for (const retain of [false, true]) {
    const auto = fixture(1, { retain }).start();
    jump(auto);
    const events = reveals(auto);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.visibility, "insurgent");
    assert.deepEqual(events[0]!.payload, { unitId: "a", spaceCombat: 2 });
    assert.equal(boardOf(auto).units["a"]!.revealed, false);
    assert.deepEqual(auto.getStateSnapshot().revealGrants!.map(g => g.expiry.kind), retain ? ["permanent"] : []);

    const host = fixture(9, { retain, ids: ["a", "b"] }).start();
    jump(host, ["a", "b"]);
    const grants = () => host.getStateSnapshot().revealGrants!.filter(g => g.targetEntityId === "b");
    assert.deepEqual(grants().map(g => [g.viewerRole, g.expiry.kind]), [["insurgent", "end_of_hyperjump"]]);
    lose(host, ["a"]);
    assert.deepEqual(grants().map(g => g.expiry.kind), retain ? ["permanent"] : []);
    assert.equal(reveals(host).length, 2);
  }
});

live(91, "concealed navigation stays locked across jumps", () => {
  const host = fixture(1, { ids: ["a", "b"], nav: 5 }).start();
  jump(host, ["a"], { useConcealedNav2: true });
  assert.equal(boardOf(host).province.concealedNav2DeclaredThisSegment, true);
  jump(host, ["b"], { useConcealedNav2: false }, [], false);
  jump(host, ["b"]);
  assert.equal(boardOf(host).province.concealedNav2DeclaredThisSegment, true);
  const jumps = host.getStateSnapshot().events!.filter(e => e.kind === "space.hyperjump_resolved");
  assert.deepEqual(jumps.map(e => e.payload["navigation"]), ["2", "2"]);
  assert.deepEqual(reveals(host), []);
  assert.deepEqual(host.getStateSnapshot().revealGrants, []);
  submit(host, "space.move", { pass: true });
  assert.equal(boardOf(host).province.concealedNav2DeclaredThisSegment, null);
});

live(92, "damaged personal ships remain stranded", () => {
  for (const distance of [4, 9, 10]) {
    const { host, start } = inboundFlight(distance);
    const next = nextMovement(host, start);
    const damaged = distance !== 4;
    assert.equal(boardOf(next).transports["craft"]!.damaged, damaged);
    assert.equal(next.getWireDecisionRequest(role)!.kind, damaged ? "ops.move" : "space.recoverDrift");
    if (damaged) {
      submit(next, "space.recoverDrift", { mover: personal, targetSystemId: "start",
        destination: { kind: "orbit", planetId: "p_start" } }, false);
      submit(next, "space.hyperjump", { mover: personal, fromSystemId: "start", toSystemId: "end", destination }, false);
      assert.equal(boardOf(next).transports["craft"]!.zone, "in_drift");
    }
  }
});

function checkPath(systems: StarSystemDef[], via: string[], path: string[], difficulty: number) {
  const { start } = fixture(difficulty, { systems });
  const host = start();
  jump(host, ["a"], {}, via);
  const event = resolved(host);
  assert.deepEqual(event["path"], path);
  assert.equal(event["difficulty"], String(difficulty));
  return { host, start };
}

live(93, "direct route versus equal alternate", () => {
  const systems = [system("start", ["end", 2], ["via", 1], ["long", 2]),
    system("via", ["end", 1]), system("long", ["end", 1]), system("end")];
  checkPath(systems, [], ["start", "end"], 2);
  checkPath(systems, ["via"], ["start", "via", "end"], 2);
  jump(fixture(2, { systems }).start(), ["a"], {}, ["long"], false);
});

const hazardTie = [system("start", ["clear", 2], ["risk", 1, 2]),
  system("clear", ["end", 2]), system("risk", ["end", 1]), system("end")];

live(94, "hazard offsets shorter distance", () => {
  checkPath(hazardTie, [], ["start", "clear", "end"], 4);
  const { host } = checkPath(hazardTie, ["risk"], ["start", "risk", "end"], 4);
  drift(host, "minor", ["a"]);
});

live(95, "multi-hop ties use declaration order unless constrained", () => {
  const systems = [system("start", ["a", 1], ["z", 1]), system("z", ["join", 1]),
    system("a", ["join", 1]), system("join", ["end", 1]), system("end")];
  checkPath(systems, [], ["start", "z", "join", "end"], 3);
  checkPath(systems, ["a", "join"], ["start", "a", "join", "end"], 3);
  jump(fixture(3, { systems }).start(), ["a"], {}, ["join", "a"], false);
});

function replayFrom(start: ReturnType<typeof fixture>["start"], host: LocalGameHost) {
  const replay = start();
  const records = host.getActionLog();
  assert.ok(records.length);
  for (const record of records) assert.ok(replay.replayRecordedAction(record).ok);
  assert.equal(replay.getStateHash(), host.getStateHash());
  assert.deepEqual(resolved(replay), resolved(host));
  return replay;
}

live(96, "previewed waypoint legs match commit and replay", () => {
  // The query accepts endpoints. Compose leg paths and compare the total to
  // the unconstrained shortest route before committing the alternate.
  const preview = (fromSystemId: string, toSystemId: string) => {
    const result = previewHyperjump({ systems: hazardTie, fromSystemId, toSystemId, stackNavigationRatings: [2] });
    assert.equal(result.kind, "exact");
    return result.value;
  };
  const first = preview("start", "risk"), second = preview("risk", "end");
  const total = first.totalDifficulty + second.totalDifficulty;
  assert.equal(total, 4);
  assert.equal(total, preview("start", "end").totalDifficulty);
  const path = [...first.path, ...second.path.slice(1)];
  assert.deepEqual(path, ["start", "risk", "end"]);
  const { host, start } = checkPath(hazardTie, ["risk"], path, total);
  assert.equal(resolved(host)["cell"], "1");
  drift(replayFrom(start, host), "minor", ["a"]);
});

live(97, "non-strict external difficulty retains the low bit", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const { host, state, event } = offMap(max, "start", max, 2);
  assert.deepEqual([event["difficulty"], event["navigation"], event["die"], event["cell"]],
    [String(BigInt(max) + 2n), String(max), 3, "1"]);
  assert.deepEqual(host.getStateSnapshot().rng, movementDie(state).next);
  drift(host, "minor", ["a"], "start");
});

live(98, "save a concealed jump suspended at casualty allocation", () => {
  const systems = [system("start", ["mid", 6], ["end", 10]), system("mid"), system("end")];
  const { start } = fixture(10, { ids: ["b", "c", "d"], nav: 5, systems });
  const host = start();
  submit(host, "space.hyperjump", { fromSystemId: "start", toSystemId: "mid",
    destination: { kind: "orbit", planetId: "p_mid" },
    mover: { kind: "military_stack", unitIds: ["b"], useConcealedNav2: true } });
  drift(host, "deep", ["b"], "mid");
  jump(host, ["c", "d"]);
  assert.equal(host.getWireDecisionRequest(role)!.kind, "space.allocateLosses");
  assert.equal(resolved(host)["cell"], "2D");
  const save = host.exportScv3Save({ slotId: "nav", publicationId: "nav_interrupt_01", generation: 1 });
  assert.match(save, /^scv3:/);
  const restored = start();
  restored.importScv3Save(save);
  assert.equal(restored.getStateHash(), host.getStateHash());
  const replay = replayFrom(start, host);
  for (const copy of [host, restored, replay]) {
    assert.equal(boardOf(copy).province.concealedNav2DeclaredThisSegment, true);
    drift(copy, "deep", ["b"], "mid");
    assert.equal(copy.getWireDecisionRequest(role)!.kind, "space.allocateLosses");
  }
  for (const copy of [host, restored, replay]) {
    const rng = copy.getStateSnapshot().rng;
    lose(copy, ["c"]);
    assert.deepEqual(copy.getStateSnapshot().rng, rng);
    assert.deepEqual(Object.values(boardOf(copy).province.driftStacks!).map(d => d.memberUnitIds), [["b"], ["d"]]);
    assert.equal(copy.getStateHash(), host.getStateHash());
  }
  replayFrom(start, host);
});
