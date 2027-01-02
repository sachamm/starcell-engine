import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, EnvironDef, PossessionDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import type { RulesetConfig } from "../../../engine/core/config.js";
import type {
  LossAllocationFrame,
  MilitaryCombatFrame,
  ProvinceLandingBlockadeFrame,
  ProvinceOffMapEntryFrame,
  ProvinceTransitInterruptFrame,
  RebellionSpawnFrame,
  SearchFrame,
} from "../../../engine/core/frames.js";
import { createRngV2 } from "../../../engine/core/rng-v2.js";
import type { GameState, PossessionState, UnitState } from "../../../engine/core/state.js";
import {
  lossAllocationFrameHandler,
  militaryCombatFrameHandler,
} from "../../../engine/rules/military/index.js";
import { buildSearchProfile, handleSearchFrame } from "../../../engine/rules/operatives/search.js";
import {
  computeRebellionEnvironFp,
  rebellionSpawnFrameHandler,
} from "../../../engine/rules/politics/rebellion-spawn.js";
import {
  detectionPossessionModifier,
  missionBonusPossessionModifier,
  operativeCombatPossessionModifier,
  searchPossessionModifier,
} from "../../../engine/rules/possessions/modifiers.js";
import { handleProvinceOffmapEntryFrame } from "../../../engine/rules/province/hyperjump.js";
import { handleProvinceLandingBlockadeFrame } from "../../../engine/rules/province/landings.js";
import {
  handleProvinceTransitInterruptFrame,
  type ProvinceRakingFrame,
} from "../../../engine/rules/province/orbital-detection.js";
import type { ProvinceEconomyState } from "../../../engine/rules/province/types.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

function makeProvincePoolEconomy(
  pool: Readonly<Record<string, number>>,
  extra: Partial<ProvinceEconomyState> = {},
): ProvinceEconomyState {
  return {
    forcePointsByRole: { insurgent: 10, hegemony: 10 },
    poolRemainingByTemplate: { ...pool },
    unitPoolRemaining: { ...pool },
    pendingOffMapReinforcements: [],
    pdbUpgradesThisTurn: {},
    ...extra,
  };
}

function makeUnit(
  id: string,
  templateId: string,
  role: "insurgent" | "hegemony",
  overrides: Partial<UnitState> = {},
): UnitState {
  return {
    id,
    templateId,
    role,
    environId: null,
    originEnvironId: null,
    status: "on_map",
    movedThisSegment: false,
    reactedThisSegment: false,
    revealed: true,
    creationOrdinal: 1,
    ...overrides,
  };
}

function makeW2Harness(options?: {
  readonly extraUnits?: readonly UnitTemplateDef[];
  readonly extraEnvirons?: readonly EnvironDef[];
  readonly extraPossessions?: readonly PossessionDef[];
  readonly pool?: Readonly<Record<string, number>>;
  readonly economyExtra?: Partial<ProvinceEconomyState>;
  readonly tableOverrides?: RulesetConfig["tableOverrides"];
  readonly tier?: "province" | "star_system";
}) {
  const base = createWs3aTestHarness("scn_test_early", 77);
  const tier = options?.tier ?? "province";
  const extraUnits: UnitTemplateDef[] = [
    {
      id: "unit_ins_civic_cell",
      name: "Civic Cell",
      role: "insurgent",
      category: "insurgent_garrison",
      unitClass: "garrison",
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
      hiddenStrength: true,
      forcePointCost: 1,
      availableTiers: ["star_system", "province"],
      provinceOverrides: {
        purchasableEnvironTypes: ["urban", "subterranean"],
        recruitmentSources: ["setup", "local_rebellion", "off_map_reinforcement"],
      },
    },
    {
      id: "unit_ins_frontier_rangers",
      name: "Frontier Rangers",
      role: "insurgent",
      category: "insurgent_mobile",
      unitClass: "detachment",
      environCombat: 2,
      spaceCombat: 1,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 3,
      availableTiers: ["star_system", "province"],
      provinceOverrides: {
        purchasableEnvironTypes: ["wild", "liquid", "air"],
        recruitmentSources: ["setup", "local_rebellion", "off_map_reinforcement"],
      },
    },
    {
      id: "unit_ins_raider_corvette",
      name: "Raider Corvette",
      role: "insurgent",
      category: "insurgent_mobile",
      unitClass: "detachment",
      environCombat: 2,
      spaceCombat: 3,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 5,
      availableTiers: ["star_system", "province"],
      provinceOverrides: {
        purchasableEnvironTypes: ["urban"],
        recruitmentSources: ["setup", "local_rebellion", "off_map_reinforcement"],
        spaceCapable: true,
        transportCapacity: 1,
      },
    },
    {
      id: "unit_ins_elite_guard",
      name: "Elite Guard",
      role: "insurgent",
      category: "elite",
      unitClass: "elite",
      environCombat: 5,
      spaceCombat: 4,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 8,
      availableTiers: ["province"],
      provinceOverrides: {
        purchasableEnvironTypes: ["urban"],
        recruitmentSources: ["setup", "local_rebellion", "off_map_reinforcement"],
      },
    },
    {
      id: "tpl_heg_ord",
      name: "Line Troopers",
      role: "hegemony",
      category: "line",
      unitClass: "ground",
      environCombat: 3,
      spaceCombat: 2,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 4,
      availableTiers: ["star_system", "province"],
      provinceOverrides: {
        spaceCapable: true,
        transportCapacity: 1,
      },
    },
    {
      id: "tpl_heg_spec",
      name: "Ambush Patrol",
      role: "hegemony",
      category: "patrol",
      unitClass: "specialist_ambush",
      environCombat: 1,
      spaceCombat: 1,
      mobile: true,
      hiddenStrength: true,
      forcePointCost: 6,
      availableTiers: ["star_system", "province"],
      provinceOverrides: {
        navigationRating: 2,
        spaceCapable: true,
      },
    },
    ...(options?.extraUnits ?? []),
  ];

  const extraEnvirons = options?.extraEnvirons ?? [];
  const campaign: CampaignPack = {
    ...base.campaign,
    galaxy: {
      ...base.campaign.galaxy,
      systems: base.campaign.galaxy.systems.map((sys) => ({
        ...sys,
        offMapEntryRoutes: [
          {
            routeId: "route_alpha",
            externalSystemId: "sys_ext",
            entrySystemId: sys.id,
            entryJumpDistance: 1,
            role: "insurgent",
          },
        ],
        planets: sys.planets.map((p) =>
          p.id === "planet_01"
            ? {
                ...p,
                environs: extraEnvirons.length > 0 ? [...extraEnvirons] : [...p.environs],
              }
            : p,
        ),
      })),
    },
    units: [...base.campaign.units, ...extraUnits],
    possessions: {
      ...base.campaign.possessions,
      possessions: [
        ...base.campaign.possessions.possessions,
        ...(options?.extraPossessions ?? []),
      ],
    },
  };

  const config: RulesetConfig = {
    ...base.services.context.ruleset.config,
    tier,
    ...(options?.tableOverrides !== undefined ? { tableOverrides: options.tableOverrides } : {}),
  };

  const services = {
    ...base.services,
    context: {
      ...base.services.context,
      campaign,
      ruleset: {
        ...base.services.context.ruleset,
        config,
      },
    },
  };

  const board = base.state.board!;
  const environs = { ...board.environs };
  const planetEnvironIds =
    extraEnvirons.length > 0
      ? extraEnvirons.map((e) => e.id)
      : board.planets["planet_01"]!.environIds;
  const templateEnv = board.environs["env_01_urban"]!;
  for (const e of extraEnvirons) {
    environs[e.id] = {
      ...templateEnv,
      id: e.id,
      planetId: "planet_01",
      hasInsurgentCamp: false,
      campUsableTurn: null,
    };
  }

  const economy = makeProvincePoolEconomy(
    options?.pool ?? {
      unit_ins_civic_cell: 3,
      unit_ins_frontier_rangers: 2,
      unit_ins_raider_corvette: 2,
      unit_ins_elite_guard: 1,
      tpl_heg_ord: 4,
      tpl_heg_spec: 2,
    },
    options?.economyExtra,
  );

  const state: GameState = {
    ...base.state,
    rng: createRngV2(77),
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: {
          ...board.planets["planet_01"]!,
          environIds: planetEnvironIds,
        },
      },
      environs,
      ...(tier === "province"
        ? {
            province: {
              clock: {
                gameTurn: 1,
                strategicStage: "player_turn",
                playerTurnOrdinal: 1,
                turnSlot: 1,
                activeRole: "insurgent",
                phase: "environ_military_combat",
                segment: "environ_military_combat",
                interruptStack: [],
              },
              economy,
              orbits: {
                planet_01: {
                  uninterceptedIdsByRole: { insurgent: [], hegemony: [] },
                  interceptionStack: null,
                  pdbTemporarilySuppressed: false,
                },
              },
              driftStacks: {},
              driftRecoveryEligibleStackIds: [],
              cargoByCarrier: {},
              sovereigns: {},
            },
          }
        : {}),
    },
  };

  return { state, services, campaign, config };
}

function constantCrt(columns: readonly string[], cell: string): RulesetConfig["tableOverrides"] {
  const militaryCrt: Record<string, string> = {};
  for (const col of columns) {
    for (let die = 1; die <= 6; die += 1) {
      militaryCrt[`${col}:${die}`] = cell;
    }
  }
  return { militaryCrt };
}

test("loss-allocation returns eliminated ordinary + auto-eliminated specialist_ambush counters (+1 each) to Province pool", () => {
  const { state, services } = makeW2Harness({
    pool: { tpl_heg_ord: 2, tpl_heg_spec: 1, unit_ins_civic_cell: 3 },
  });
  const board = state.board!;
  const combatState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ins_1: makeUnit("u_ins_1", "unit_ins_civic_cell", "insurgent", { environId: "env_01_urban", creationOrdinal: 1 }),
        u_heg_ord: makeUnit("u_heg_ord", "tpl_heg_ord", "hegemony", { environId: "env_01_urban", creationOrdinal: 2 }),
        u_heg_spec: makeUnit("u_heg_spec", "tpl_heg_spec", "hegemony", { environId: "env_01_urban", creationOrdinal: 3 }),
      },
    },
  };

  const frame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_pool_1",
    context: "military_combat",
    environId: "env_01_urban",
    eligibleUnitSnapshot: { insurgent: ["u_ins_1"], hegemony: ["u_heg_ord"] },
    lossCeiling: { insurgent: 0, hegemony: 3 },
    maxFeasibleRemoval: { insurgent: 0, hegemony: 3 },
    simultaneousSelections: {},
    applied: false,
  };

  const res = lossAllocationFrameHandler(combatState, frame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "loss.allocate", payload: { unitIds: ["u_heg_ord"] } },
  });
  assert.equal(res.step.kind, "complete");
  const nextBoard = res.state.board!;
  assert.equal(nextBoard.units["u_heg_ord"], undefined);
  assert.equal(nextBoard.units["u_heg_spec"], undefined);
  const eco = nextBoard.province!.economy as ProvinceEconomyState;
  assert.equal(eco.poolRemainingByTemplate["tpl_heg_ord"], 3);
  assert.equal(eco.unitPoolRemaining?.["tpl_heg_ord"], 3);
  assert.equal(eco.poolRemainingByTemplate["tpl_heg_spec"], 2);
  assert.equal(eco.unitPoolRemaining?.["tpl_heg_spec"], 2);
  assert.equal(nextBoard.publicEliminatedUnitCountsByTemplate?.hegemony["tpl_heg_ord"], 1);
  assert.equal(nextBoard.publicEliminatedUnitCountsByTemplate?.hegemony["tpl_heg_spec"], 1);
});

test("military-combat post_elimination auto-eliminates surviving specialist_ambush and returns +1 to Province pool", () => {
  const { state, services } = makeW2Harness({
    pool: { tpl_heg_spec: 1 },
  });
  const board = state.board!;
  const postState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ins_1: makeUnit("u_ins_1", "unit_ins_civic_cell", "insurgent", { environId: "env_01_urban", creationOrdinal: 1 }),
        u_heg_spec: makeUnit("u_heg_spec", "tpl_heg_spec", "hegemony", { environId: "env_01_urban", creationOrdinal: 2 }),
      },
    },
  };

  const frame: MilitaryCombatFrame = {
    kind: "military_combat",
    frameId: "mc_pool_1",
    phasingRole: "insurgent",
    remainingEnvironIds: [],
    currentEnvironId: "env_01_urban",
    declarationStage: "post_elimination",
    attackerRole: "insurgent",
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: {
      hadOrdinaryByRole: { insurgent: true, hegemony: true },
      frozenAttachedSovereignsByRole: { insurgent: [], hegemony: [] },
    },
    rolledLosses: { attacker: 0, defender: 3 },
  };

  const res = militaryCombatFrameHandler(postState, frame, services, {
    kind: "child_complete",
    result: { frameId: "loss_1", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(res.step.kind, "continue");
  const nextBoard = res.state.board!;
  assert.equal(nextBoard.units["u_heg_spec"], undefined);
  const eco = nextBoard.province!.economy as ProvinceEconomyState;
  assert.equal(eco.poolRemainingByTemplate["tpl_heg_spec"], 2);
  assert.equal(eco.unitPoolRemaining?.["tpl_heg_spec"], 2);
});

test("orbital-detection raking fire returns eliminated carrier + loaded cargo counters (+1 each) to Province pool", () => {
  const { state, services } = makeW2Harness({
    pool: { unit_ins_raider_corvette: 1, unit_ins_civic_cell: 2 },
    tableOverrides: constantCrt(["4-1"], "0/3"),
  });
  const board = state.board!;
  const rakeState: GameState = {
    ...state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled", pdbLevel: 2, pdbStatus: "up" },
      },
      units: {
        u_carrier: makeUnit("u_carrier", "unit_ins_raider_corvette", "insurgent", {
          status: "in_orbit",
          planetId: "planet_01",
          orbitalStackKind: "unintercepted",
          creationOrdinal: 1,
        }),
        u_cargo: makeUnit("u_cargo", "unit_ins_civic_cell", "insurgent", {
          status: "loaded_cargo",
          carrierUnitId: "u_carrier",
          planetId: "planet_01",
          environAffinity: "urban",
          creationOrdinal: 2,
        }),
      },
      province: {
        ...board.province!,
        orbits: {
          planet_01: {
            uninterceptedIdsByRole: { insurgent: ["u_carrier"], hegemony: [] },
            interceptionStack: null,
            pdbTemporarilySuppressed: false,
          },
        },
        cargoByCarrier: { u_carrier: ["u_cargo"] },
      },
    },
  };

  const frame: ProvinceRakingFrame = {
    kind: "province_transit_interrupt",
    frameId: "rake_pool_1",
    role: "insurgent",
    planetId: "planet_01",
    targetUnitIds: ["u_carrier"],
  };

  const enterRes = handleProvinceTransitInterruptFrame(rakeState, frame, services, { kind: "enter" });
  assert.equal(enterRes.step.kind, "await");
  const fireRes = handleProvinceTransitInterruptFrame(enterRes.state, enterRes.step.frame as ProvinceTransitInterruptFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "space.rakeFire", payload: { fire: true } },
  });
  assert.equal(fireRes.step.kind, "await");
  const allocRes = handleProvinceTransitInterruptFrame(fireRes.state, fireRes.step.frame as ProvinceTransitInterruptFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "space.allocateLosses", payload: { selectedUnitIds: ["u_carrier"] } },
  });
  assert.equal(allocRes.step.kind, "complete");
  const nextBoard = allocRes.state.board!;
  assert.equal(nextBoard.units["u_carrier"], undefined);
  assert.equal(nextBoard.units["u_cargo"], undefined);
  const eco = nextBoard.province!.economy as ProvinceEconomyState;
  assert.equal(eco.poolRemainingByTemplate["unit_ins_raider_corvette"], 2);
  assert.equal(eco.unitPoolRemaining?.["unit_ins_raider_corvette"], 2);
  assert.equal(eco.poolRemainingByTemplate["unit_ins_civic_cell"], 3);
  assert.equal(eco.unitPoolRemaining?.["unit_ins_civic_cell"], 3);
});

test("landings raking fire returns eliminated landing carrier + loaded cargo counters (+1 each) to Province pool", () => {
  const { state, services } = makeW2Harness({
    pool: { unit_ins_raider_corvette: 1, unit_ins_civic_cell: 2 },
    tableOverrides: constantCrt(["4-1"], "0/3"),
  });
  const board = state.board!;
  const landState: GameState = {
    ...state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled", pdbLevel: 2, pdbStatus: "up" },
      },
      units: {
        u_ship_1: makeUnit("u_ship_1", "unit_ins_raider_corvette", "insurgent", {
          status: "in_orbit",
          planetId: "planet_01",
          orbitalStackKind: "unintercepted",
          creationOrdinal: 1,
        }),
        u_ship_2: makeUnit("u_ship_2", "unit_ins_raider_corvette", "insurgent", {
          status: "in_orbit",
          planetId: "planet_01",
          orbitalStackKind: "unintercepted",
          creationOrdinal: 2,
        }),
        u_cargo_1: makeUnit("u_cargo_1", "unit_ins_civic_cell", "insurgent", {
          status: "loaded_cargo",
          carrierUnitId: "u_ship_1",
          planetId: "planet_01",
          environAffinity: "urban",
          creationOrdinal: 3,
        }),
      },
      province: {
        ...board.province!,
        orbits: {
          planet_01: {
            uninterceptedIdsByRole: { insurgent: ["u_ship_1", "u_ship_2"], hegemony: [] },
            interceptionStack: null,
            pdbTemporarilySuppressed: false,
          },
        },
        cargoByCarrier: { u_ship_1: ["u_cargo_1"] },
      },
    },
  };

  const frame: ProvinceLandingBlockadeFrame = {
    kind: "province_landing_blockade",
    frameId: "land_pool_1",
  };

  const enterRes = handleProvinceLandingBlockadeFrame(landState, frame, services, { kind: "enter" });
  assert.equal(enterRes.step.kind, "await");
  const moveRes = handleProvinceLandingBlockadeFrame(enterRes.state, enterRes.step.frame as ProvinceLandingBlockadeFrame, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "landing.surfaceMove",
      payload: {
        planetId: "planet_01",
        origin: { kind: "orbit", planetId: "planet_01" },
        targetEnvironId: "env_01_urban",
        landingUnitIds: ["u_ship_1", "u_ship_2"],
      },
    },
  });
  assert.equal(moveRes.step.kind, "await");
  assert.equal(moveRes.step.decision.mode, "single");
  assert.equal(moveRes.step.decision.prompt.kind, "space.rakeFire");

  const rakeRes = handleProvinceLandingBlockadeFrame(moveRes.state, moveRes.step.frame as ProvinceLandingBlockadeFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "space.rakeFire", payload: { fire: true } },
  });
  assert.equal(rakeRes.step.kind, "await");
  assert.equal(rakeRes.step.decision.mode, "single");
  assert.equal(rakeRes.step.decision.prompt.kind, "space.allocateLosses");

  const lossRes = handleProvinceLandingBlockadeFrame(rakeRes.state, rakeRes.step.frame as ProvinceLandingBlockadeFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "space.allocateLosses", payload: { selectedUnitIds: ["u_ship_1"] } },
  });
  assert.equal(lossRes.step.kind, "await");
  const nextBoard = lossRes.state.board!;
  assert.equal(nextBoard.units["u_ship_1"], undefined);
  assert.equal(nextBoard.units["u_cargo_1"], undefined);
  assert.equal(nextBoard.units["u_ship_2"]?.status, "on_map");
  const eco = nextBoard.province!.economy as ProvinceEconomyState;
  assert.equal(eco.poolRemainingByTemplate["unit_ins_raider_corvette"], 2);
  assert.equal(eco.unitPoolRemaining?.["unit_ins_raider_corvette"], 2);
  assert.equal(eco.poolRemainingByTemplate["unit_ins_civic_cell"], 3);
  assert.equal(eco.unitPoolRemaining?.["unit_ins_civic_cell"], 3);
});

test("hyperjump off-map entry calls recordProvinceEntryDeparture and returns eliminated units (+cargo) to Province pool", () => {
  const { state, services } = makeW2Harness({
    pool: { unit_ins_raider_corvette: 1, unit_ins_civic_cell: 2 },
    economyExtra: {
      scheduledReserveUnitIds: ["u_entry_ship", "u_entry_cargo"],
      pendingPurchases: [
        {
          id: "batch_1",
          role: "insurgent",
          source: "off_map_fp",
          unitIds: ["u_entry_ship", "u_entry_cargo"],
          committedEntryOrders: [
            {
              unitIds: ["u_entry_ship"],
              cargoAssignments: [{ carrierUnitId: "u_entry_ship", groundUnitId: "u_entry_cargo" }],
              entryRouteId: "route_alpha",
              entrySystemId: "sys_alpha",
              targetSystemId: "sys_alpha",
              targetPlanetId: "planet_01",
              destination: { kind: "orbit", planetId: "planet_01" },
            },
          ],
        },
      ],
    },
  });
  const board = state.board!;
  // Make route jump difficulty high (entryJumpDistance 4 vs nav 3 -> roll required, force 2D/2E loss by setting nav 1 & diff 4 -> die 6 => 2E)
  const hardCampaign: CampaignPack = {
    ...services.context.campaign,
    galaxy: {
      ...services.context.campaign.galaxy,
      systems: services.context.campaign.galaxy.systems.map((sys) => ({
        ...sys,
        offMapEntryRoutes: [
          {
            routeId: "route_alpha",
            externalSystemId: "sys_ext",
            entrySystemId: sys.id,
            entryJumpDistance: 5,
            role: "insurgent",
          },
        ],
      })),
    },
  };
  const hardServices = {
    ...services,
    context: { ...services.context, campaign: hardCampaign },
  };

  // Find a seed that produces a loss roll (1D/2D/2E) on difficulty 5 vs nav 3 (deficit +2: die 5 => 2D, die 6 => 2E)
  let seedWithLoss = 1;
  for (let s = 1; s <= 200; s += 1) {
    const probeState: GameState = {
      ...state,
      rng: createRngV2(s),
      board: {
        ...board,
        units: {
          u_entry_ship: makeUnit("u_entry_ship", "unit_ins_raider_corvette", "insurgent", {
            status: "off_map_reserve",
            creationOrdinal: 1,
          }),
          u_entry_cargo: makeUnit("u_entry_cargo", "unit_ins_civic_cell", "insurgent", {
            status: "off_map_reserve",
            environAffinity: "urban",
            creationOrdinal: 2,
          }),
        },
        province: {
          ...board.province!,
          clock: {
            ...board.province!.clock,
            phase: "interplanetary_movement",
            segment: "interplanetary_movement",
          },
        },
      },
    };
    const frame: ProvinceOffMapEntryFrame = { kind: "province_offmap_entry", frameId: "offmap_1" };
    const r = handleProvinceOffmapEntryFrame(probeState, frame, hardServices, { kind: "enter" });
    if (r.step.kind === "await" && r.step.decision.mode === "single" && r.step.decision.prompt.kind === "space.allocateLosses") {
      seedWithLoss = s;
      // Verify recordProvinceEntryDeparture already cleared scheduledReserveUnitIds & recorded public delivery!
      const depBoard = r.state.board!;
      const depEco = depBoard.province!.economy as ProvinceEconomyState;
      assert.deepEqual(depEco.scheduledReserveUnitIds, []);
      assert.equal(depBoard.publicScheduledReinforcementsDeliveredByTemplate?.insurgent["unit_ins_raider_corvette"], 1);
      assert.equal(depBoard.publicScheduledReinforcementsDeliveredByTemplate?.insurgent["unit_ins_civic_cell"], 1);

      const lossRes = handleProvinceOffmapEntryFrame(r.state, r.step.frame as ProvinceOffMapEntryFrame, hardServices, {
        kind: "action",
        role: "insurgent",
        action: { kind: "space.allocateLosses", payload: { selectedUnitIds: ["u_entry_ship"] } },
      });
      assert.equal(lossRes.step.kind, "continue");
      const postBoard = lossRes.state.board!;
      assert.equal(postBoard.units["u_entry_ship"], undefined);
      assert.equal(postBoard.units["u_entry_cargo"], undefined);
      const postEco = postBoard.province!.economy as ProvinceEconomyState;
      assert.equal(postEco.poolRemainingByTemplate["unit_ins_raider_corvette"], 2);
      assert.equal(postEco.unitPoolRemaining?.["unit_ins_raider_corvette"], 2);
      assert.equal(postEco.poolRemainingByTemplate["unit_ins_civic_cell"], 3);
      assert.equal(postEco.unitPoolRemaining?.["unit_ins_civic_cell"], 3);
      break;
    }
  }
  assert.ok(seedWithLoss >= 1);
});

test("rebellion-spawn enforces pool conservation, exhausted-pool rejection, stacking withholding, no-elite, multi-terrain/starred, popular_surge, and manifest order", () => {
  const customEnvirons: EnvironDef[] = [
    {
      id: "env_z_sub",
      name: "Subterranean Vault",
      environType: "subterranean",
      actionSection: "special",
      size: 1,
      resourceRating: 2,
      coupRating: 1,
      creatureId: null,
      speciesTags: [],
    },
    {
      id: "env_m_liquid",
      name: "Pelagic Basin",
      environType: "liquid",
      actionSection: "wild",
      size: 2,
      resourceRating: 3,
      coupRating: 1,
      creatureId: null,
      speciesTags: [],
    },
    {
      id: "env_a_urban_star",
      name: "Starred Spires",
      environType: "urban",
      actionSection: "urban",
      size: 2,
      resourceRating: 5,
      resourceStarred: true,
      coupRating: 2,
      creatureId: null,
      speciesTags: [],
    },
    {
      id: "env_b_urban_plain",
      name: "Plain Quarter",
      environType: "urban",
      actionSection: "urban",
      size: 2,
      resourceRating: 5,
      resourceStarred: false,
      coupRating: 1,
      creatureId: null,
      speciesTags: [],
    },
  ];

  const { state, services } = makeW2Harness({
    extraEnvirons: customEnvirons,
    pool: {
      unit_ins_civic_cell: 2,
      unit_ins_frontier_rangers: 1,
      unit_ins_raider_corvette: 1,
      unit_ins_elite_guard: 1,
    },
  });

  // 1. popular_surge doubling on rebellion start vs undoubled restore on rebellion_stopped restart
  const startState: GameState = {
    ...state,
    board: {
      ...state.board!,
      planets: {
        ...state.board!.planets,
        planet_01: {
          ...state.board!.planets["planet_01"]!,
          controlState: "hegemony_controlled",
          popularSurgeEnvironId: "env_z_sub",
        },
      },
    },
  };
  const startFp = computeRebellionEnvironFp(startState, services.context, "planet_01");
  assert.equal(startFp["env_z_sub"], 4); // 2 * 2 doubled
  assert.equal(startFp["env_m_liquid"], 3); // 1x

  const stoppedWithSurge: GameState = {
    ...startState,
    board: {
      ...startState.board!,
      planets: {
        ...startState.board!.planets,
        planet_01: {
          ...startState.board!.planets["planet_01"]!,
          controlState: "rebellion_stopped",
          popularSurgeEnvironId: "env_z_sub",
        },
      },
    },
  };
  const restartFp = computeRebellionEnvironFp(stoppedWithSurge, services.context, "planet_01");
  assert.equal(restartFp["env_z_sub"], 2); // undoubled 1x restore!
  assert.equal(restartFp["env_m_liquid"], 3);

  const stoppedNoSurge: GameState = {
    ...stoppedWithSurge,
    board: {
      ...stoppedWithSurge.board!,
      planets: {
        ...stoppedWithSurge.board!.planets,
        planet_01: {
          ...stoppedWithSurge.board!.planets["planet_01"]!,
          popularSurgeEnvironId: null,
        },
      },
    },
  };
  const noSurgeFp = computeRebellionEnvironFp(stoppedNoSurge, services.context, "planet_01");
  assert.equal(noSurgeFp["env_z_sub"], 0);
  assert.equal(noSurgeFp["env_a_urban_star"], 0);

  // 2. Enter RebellionSpawnFrame with scrambled input order -> must prompt in manifest order (env_z_sub first, NOT env_a_urban_star!)
  const rebFrame: RebellionSpawnFrame = {
    kind: "rebellion_spawn",
    frameId: "reb_1",
    planetId: "planet_01",
    remainingPlacementEnvironIds: ["env_b_urban_plain", "env_a_urban_star", "env_m_liquid", "env_z_sub"],
    withheldUnitIds: [],
    placedCombatEnvironIds: [],
  };
  const enterRes = rebellionSpawnFrameHandler(startState, rebFrame, services, { kind: "enter" });
  assert.equal(enterRes.step.kind, "await");
  assert.equal(enterRes.step.decision.mode, "single");
  assert.equal(enterRes.step.decision.prompt.context["environId"], "env_z_sub");

  // 3. Reject purchase exceeding physical pool (3 civic cells requested, only 2 in pool) without inflating pool
  const overPool = rebellionSpawnFrameHandler(enterRes.state, enterRes.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "rebellion.purchase",
      payload: { unitTemplateIds: ["unit_ins_civic_cell", "unit_ins_civic_cell", "unit_ins_civic_cell"] },
    },
  });
  assert.equal(overPool.step.kind, "fault");
  assert.equal((overPool.state.board!.province!.economy as ProvinceEconomyState).poolRemainingByTemplate["unit_ins_civic_cell"], 2);

  // 4. Buy 2 civic cells in size-1 subterranean env_z_sub -> 1 on_map, 1 withheld, pool drops 2 -> 0
  const subBuy = rebellionSpawnFrameHandler(enterRes.state, enterRes.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "rebellion.purchase",
      payload: { unitTemplateIds: ["unit_ins_civic_cell", "unit_ins_civic_cell"] },
    },
  });
  assert.equal(subBuy.step.kind, "await");
  const subEco = subBuy.state.board!.province!.economy as ProvinceEconomyState;
  assert.equal(subEco.poolRemainingByTemplate["unit_ins_civic_cell"], 0);
  assert.equal(subEco.unitPoolRemaining?.["unit_ins_civic_cell"], 0);
  const subUnits = Object.values(subBuy.state.board!.units).filter((u) => u.templateId === "unit_ins_civic_cell");
  assert.equal(subUnits.filter((u) => u.status === "on_map").length, 1);
  assert.equal(subUnits.filter((u) => u.status === "withheld").length, 1);
  assert.equal(subUnits.every((u) => u.environAffinity === "subterranean"), true);

  // 5. Next prompt must be env_m_liquid (manifest order); purchase unit_ins_frontier_rangers on liquid
  assert.equal(subBuy.step.decision.mode, "single");
  assert.equal(subBuy.step.decision.prompt.context["environId"], "env_m_liquid");
  const liquidBuy = rebellionSpawnFrameHandler(subBuy.state, subBuy.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { unitTemplateIds: ["unit_ins_frontier_rangers"] } },
  });
  assert.equal(liquidBuy.step.kind, "await");
  assert.equal((liquidBuy.state.board!.province!.economy as ProvinceEconomyState).poolRemainingByTemplate["unit_ins_frontier_rangers"], 0);

  // 6. Next prompt is env_a_urban_star (resourceStarred: true):
  //    - Reject elite unit_ins_elite_guard (no-elite!)
  //    - Accept unit_ins_raider_corvette on starred urban
  assert.equal(liquidBuy.step.decision.mode, "single");
  assert.equal(liquidBuy.step.decision.prompt.context["environId"], "env_a_urban_star");
  const eliteReject = rebellionSpawnFrameHandler(liquidBuy.state, liquidBuy.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { unitTemplateIds: ["unit_ins_elite_guard"] } },
  });
  assert.equal(eliteReject.step.kind, "fault");

  const starBuy = rebellionSpawnFrameHandler(liquidBuy.state, liquidBuy.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { unitTemplateIds: ["unit_ins_raider_corvette"] } },
  });
  assert.equal(starBuy.step.kind, "await");
  assert.equal((starBuy.state.board!.province!.economy as ProvinceEconomyState).poolRemainingByTemplate["unit_ins_raider_corvette"], 0);

  // 7. Next prompt is env_b_urban_plain (resourceStarred: false):
  //    - Reject starred-only unit_ins_raider_corvette (even if pool were restored)
  //    - Reject exhausted unit_ins_civic_cell (pool === 0)
  //    - Cleanly pass with [] without inflating pool
  assert.equal(starBuy.step.decision.mode, "single");
  assert.equal(starBuy.step.decision.prompt.context["environId"], "env_b_urban_plain");
  const restoredForStarCheck: GameState = {
    ...starBuy.state,
    board: {
      ...starBuy.state.board!,
      province: {
        ...starBuy.state.board!.province!,
        economy: makeProvincePoolEconomy({
          unit_ins_civic_cell: 0,
          unit_ins_frontier_rangers: 0,
          unit_ins_raider_corvette: 1,
          unit_ins_elite_guard: 1,
        }),
      },
    },
  };
  const unstarredReject = rebellionSpawnFrameHandler(restoredForStarCheck, starBuy.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { unitTemplateIds: ["unit_ins_raider_corvette"] } },
  });
  assert.equal(unstarredReject.step.kind, "fault");

  const exhaustedReject = rebellionSpawnFrameHandler(restoredForStarCheck, starBuy.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { unitTemplateIds: ["unit_ins_civic_cell"] } },
  });
  assert.equal(exhaustedReject.step.kind, "fault");

  const cleanPass = rebellionSpawnFrameHandler(restoredForStarCheck, starBuy.step.frame as RebellionSpawnFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "rebellion.purchase", payload: { unitTemplateIds: [] } },
  });
  assert.equal(cleanPass.step.kind, "complete");
  assert.equal((cleanPass.state.board!.province!.economy as ProvinceEconomyState).poolRemainingByTemplate["unit_ins_civic_cell"], 0);
});

test("possessions/modifiers gates passive modifiers through isOperableOwnedPossession on Province (0 when inoperative, full when repaired)", () => {
  const basePosDef = createWs3aTestHarness().campaign.possessions.possessions[0]!;
  const testItem: PossessionDef = {
    ...basePosDef,
    id: "pos_test_multi",
    name: "Multi-Sensor Rig",
    modes: [
      {
        id: "mode_passive",
        label: "Passive Suite",
        trigger: "passive",
        durability: { kind: "permanent" },
        effects: [
          { kind: "modify_pdb_level", delta: -1, owner: "opponent", effectiveOnly: true },
          { kind: "modify_stat", stat: "hiding", delta: 2, appliesTo: "owner", duration: "passive" },
          { kind: "modify_stat", stat: "combat", delta: 2, appliesTo: "owner", duration: "passive" },
          { kind: "modify_bonus_draws", delta: 1, target: "mission_group" },
        ],
      },
    ],
  };

  const { state, services } = makeW2Harness({ extraPossessions: [testItem] });
  const board = state.board!;
  const opId = Object.keys(board.operatives)[0]!;

  const brokenState: GameState = {
    ...state,
    board: {
      ...board,
      possessions: {
        ...board.possessions,
        pos_test_multi: {
          id: "pos_test_multi",
          zone: "owned",
          ownerOperativeId: opId,
          confiscatedByRole: null,
          declaredInContext: null,
          usedThisPhaseCount: {},
          inoperative: true,
        } as PossessionState,
      },
    },
  };

  const params = { declaredItemIds: ["pos_test_multi"], searcherKind: "military", combatSide: "attacker", combatMode: "firefight" };
  assert.equal(detectionPossessionModifier.evaluate(brokenState, params, services.context)["effectivePdbDelta"], 0);
  assert.equal(searchPossessionModifier.evaluate(brokenState, params, services.context)["hidingDelta"], 0);
  assert.equal(operativeCombatPossessionModifier.evaluate(brokenState, params, services.context)["combatBonus"], 0);
  assert.equal(missionBonusPossessionModifier.evaluate(brokenState, params, services.context)["bonusDrawsDelta"], 0);

  const repairedState: GameState = {
    ...brokenState,
    board: {
      ...brokenState.board!,
      possessions: {
        ...brokenState.board!.possessions,
        pos_test_multi: {
          ...brokenState.board!.possessions["pos_test_multi"]!,
          inoperative: false,
        } as PossessionState,
      },
    },
  };

  assert.equal(detectionPossessionModifier.evaluate(repairedState, params, services.context)["effectivePdbDelta"], -1);
  assert.equal(searchPossessionModifier.evaluate(repairedState, params, services.context)["hidingDelta"], 2);
  assert.equal(operativeCombatPossessionModifier.evaluate(repairedState, params, services.context)["combatBonus"], 2);
  assert.equal(missionBonusPossessionModifier.evaluate(repairedState, params, services.context)["bonusDrawsDelta"], 1);
});

test("operatives/search applies Province specialist_ambush military-search strength (0 mixed, k*1 all-specialist) and keeps Tier 1 unchanged", () => {
  const { state, services } = makeW2Harness();
  const board = state.board!;

  // Mixed stack on Province: ordinary (3) + specialist (1) => searchValue 3
  const mixedProvince: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ord: makeUnit("u_ord", "tpl_heg_ord", "hegemony", { environId: "env_01_urban", creationOrdinal: 1 }),
        u_spec: makeUnit("u_spec", "tpl_heg_spec", "hegemony", { environId: "env_01_urban", creationOrdinal: 2 }),
      },
    },
  };
  const mixedProf = buildSearchProfile(
    mixedProvince,
    { environId: "env_01_urban", searchType: "military", searchingRole: "hegemony" },
    services.context,
  );
  assert.equal(mixedProf.searchValue, 3);

  // All-specialist stack on Province: k = 2 specialists (1 each) => searchValue 2
  const allSpecProvince: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_spec_1: makeUnit("u_spec_1", "tpl_heg_spec", "hegemony", { environId: "env_01_urban", creationOrdinal: 1 }),
        u_spec_2: makeUnit("u_spec_2", "tpl_heg_spec", "hegemony", { environId: "env_01_urban", creationOrdinal: 2 }),
      },
    },
  };
  const allSpecProf = buildSearchProfile(
    allSpecProvince,
    { environId: "env_01_urban", searchType: "military", searchingRole: "hegemony" },
    services.context,
  );
  assert.equal(allSpecProf.searchValue, 2);

  // Tier 1 (board.province === undefined) sums raw template environCombat without Province specialist exclusion
  const tier1 = makeW2Harness({ tier: "star_system" });
  const mixedTier1: GameState = {
    ...tier1.state,
    board: {
      ...tier1.state.board!,
      units: {
        u_ord: makeUnit("u_ord", "tpl_heg_ord", "hegemony", { environId: "env_01_urban", creationOrdinal: 1 }),
        u_spec: makeUnit("u_spec", "tpl_heg_spec", "hegemony", { environId: "env_01_urban", creationOrdinal: 2 }),
      },
    },
  };
  const tier1Prof = buildSearchProfile(
    mixedTier1,
    { environId: "env_01_urban", searchType: "military", searchingRole: "hegemony" },
    tier1.services.context,
  );
  assert.equal(tier1Prof.searchValue, 4);

  // Province search.respond rejects inoperative items
  const hidingOpId = Object.values(board.operatives).find((o) => o.role === "insurgent")!.id;
  const searchState: GameState = {
    ...allSpecProvince,
    phase: "opposing_search",
    activeTurnRole: "insurgent",
    board: {
      ...allSpecProvince.board!,
      operatives: {
        ...allSpecProvince.board!.operatives,
        [hidingOpId]: {
          ...allSpecProvince.board!.operatives[hidingOpId]!,
          environId: "env_01_urban",
          lane: "mission_stack",
          detected: true,
        },
      },
      possessions: {
        ...allSpecProvince.board!.possessions,
        pos_broken_cloak: {
          id: "pos_broken_cloak",
          zone: "owned",
          ownerOperativeId: hidingOpId,
          confiscatedByRole: null,
          declaredInContext: null,
          usedThisPhaseCount: {},
          inoperative: true,
        } as PossessionState,
      },
    },
  };
  const searchFrame: SearchFrame = {
    kind: "search",
    frameId: "src_1",
    targetEnvironId: "env_01_urban",
    targetGroupId: null,
    searchingRole: "hegemony",
    remainingSearchTypes: ["military"],
    chosenOrder: ["military"],
    detachedOperativeIds: [],
    revealedMilitaryGrantIds: [],
    consumedSearcherIds: [],
    activeSearcherIds: [],
    activeLeaderId: null,
    returnStage: "run_search",
  };
  const badResp = handleSearchFrame(searchState, searchFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "search.respond", payload: { declaredItemIds: ["pos_broken_cloak"] } },
  });
  assert.equal(badResp.step.kind, "fault");
});
