import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalStringify } from "../../../engine/core/canonical.js";
import {
  advanceGalacticSubPhase,
  applyGalacticAction,
  applyLocalUprisingMilitia,
  buildGalacticPrompt,
  computeGalacticTerritorialVp,
  DEFAULT_LEVEL2_PDB_UPKEEP_COST,
  executeGalacticEventEffects,
  executePlanetarySecretEffects,
  finishInsurgentPlayerTurn,
  finishResourceAdministrationStage,
  type GalacticState,
  isOperativeExcludedByQuestioning,
  isPlanetEligibleForHegemonyPdbUpkeep,
  resolveGalacticEventStage,
  runHegemonyCheckpoint,
  selectFixedBaselineHq,
  validateGalacticAction,
  validateOperativeAvailableForMission,
} from "../../../engine/rules/galactic/index.js";
import { completeResourceAdministration, createGalacticTestState } from "./test-fixture.js";

describe("Milestone 2B — Galactic Setup, 4-Player-Turn FSM & Economy", () => {
  it("runs the 5-stage Galactic Setup sequence and advances into Turn 1 Galactic Event", () => {
    let state = createGalacticTestState();
    assert.equal(buildGalacticPrompt(state, "p1")?.kind, "galactic.setupPlaceSecrets");

    // Stage 1: Place planetary secrets
    state = applyGalacticAction(state, {
      kind: "galactic.setupPlaceSecrets",
      placements: [
        { planetId: "p_18", secretId: "sec_trap" },
        { planetId: "p_19", secretId: "sec_cache" },
      ],
    }).state;
    assert.equal(state.setupStage, "setup_arrange_assignments");
    assert.equal(buildGalacticPrompt(state, "p2")?.kind, "galactic.setupArrangeAssignments");

    // Stage 2: Hegemony privately arranges all 14 Strategic Assignment cards
    const cardIds = Object.keys(state.strategicAssignments.catalog);
    state = applyGalacticAction(state, {
      kind: "galactic.setupArrangeAssignments",
      orderedCardIds: [...cardIds].reverse(),
    }).state;
    assert.equal(state.setupStage, "setup_select_hq");

    // Stage 3: Insurgent secret HQ selection strictly before opposing deployment
    state = selectFixedBaselineHq(state, "env_p_05").state;
    assert.equal(state.hq.locationPlanetId, "p_05");
    assert.equal(state.hq.revealed, false);
    assert.equal(state.setupStage, "setup_deploy_hegemony");

    // Over-allocation during setup deployment is rejected (dreadnought pool is 2)
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.setupDeploy",
        role: "hegemony",
        unitPlacements: [
          { unitTemplateId: "heg_dreadnought", planetId: "p_01", environId: "env_p_01" },
          { unitTemplateId: "heg_dreadnought", planetId: "p_01", environId: "env_p_01" },
          { unitTemplateId: "heg_dreadnought", planetId: "p_01", environId: "env_p_01" },
        ],
        operativePlacements: [],
      }).valid,
      false,
    );

    // Stage 4: Hegemony deployment
    state = applyGalacticAction(state, {
      kind: "galactic.setupDeploy",
      role: "hegemony",
      unitPlacements: [{ unitTemplateId: "heg_elite", planetId: "p_01", environId: "env_p_01" }],
      operativePlacements: [{ operativeId: "op_heg_1", planetId: "p_01", environId: "env_p_01" }],
    }).state;
    assert.equal(state.setupStage, "setup_deploy_insurgent");

    // Stage 5: Insurgent deployment -> enters Stage 1 Galactic Event
    state = applyGalacticAction(state, {
      kind: "galactic.setupDeploy",
      role: "insurgent",
      unitPlacements: [{ unitTemplateId: "ins_urban_cell", planetId: "p_05", environId: "env_p_05" }],
      operativePlacements: [{ operativeId: "op_ins_1", planetId: "p_05", environId: "env_p_05" }],
    }).state;
    assert.equal(state.setupStage, "complete");
    assert.equal(state.stage, "galactic_event");
  });

  it("executes 9-stage 4-Player-Turn FSM, non-recycling Galactic Event PresentationBeats, and strict PT2/PT4 checkpoint sub-step ordering", () => {
    let state = createGalacticTestState({ stage: "galactic_event", setupStage: "complete", turn: 1 });
    state = {
      ...state,
      hq: { ...state.hq, cooldownRemainingPlayerTurns: 4 },
    };

    // Turn 1 Stage 1: Immediate Galactic Event (non-blocking PresentationBeat)
    const ev1 = resolveGalacticEventStage(state);
    state = ev1.state;
    assert.equal(ev1.beats.length, 1);
    assert.equal(ev1.beats[0]?.kind, "galactic.event_disclosed");
    assert.equal(ev1.beats[0]?.detail["blockingDecision"], false);
    assert.equal(state.galacticEvents.resolvedEventIds.includes("ge_immediate"), true);
    assert.equal(state.galacticEvents.activeEvents.length, 0);
    // Turn 1 skips taxation and goes straight to upkeep
    assert.equal(state.resourceAdminSubStage, "upkeep");

    // Pay upkeep & advance to Strategic Assignment -> PT1
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    assert.equal(state.stage, "strategic_assignment");

    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    assert.equal(state.stage, "pt1_insurgent");
    assert.equal(state.turnSlot, 1);
    assert.equal(state.playerTurnOrdinal, 1);

    // PT1 -> PT2 (cooldown 4 -> 3)
    state = finishInsurgentPlayerTurn(state).state;
    assert.equal(state.stage, "pt2_hegemony");
    assert.equal(state.turnSlot, 2);
    assert.equal(state.playerTurnOrdinal, 2);
    assert.equal(state.hq.cooldownRemainingPlayerTurns, 3);

    // PT2 Mid-Turn Checkpoint -> PT3 (cooldown 3 -> 2)
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.stage, "pt3_insurgent");
    assert.equal(state.turnSlot, 3);
    assert.equal(state.playerTurnOrdinal, 3);
    assert.equal(state.hq.cooldownRemainingPlayerTurns, 2);
    assert.deepEqual(state.checkpointLog[0]?.subSteps, [
      "relocation_recheck",
      "control_and_cleanup",
      "victory_evaluation",
      "cooldown_decrement",
    ]);

    // PT3 -> PT4 (cooldown 2 -> 1)
    state = finishInsurgentPlayerTurn(state).state;
    assert.equal(state.stage, "pt4_hegemony");
    assert.equal(state.turnSlot, 4);
    assert.equal(state.playerTurnOrdinal, 4);
    assert.equal(state.hq.cooldownRemainingPlayerTurns, 1);

    // PT4 End-of-Turn Checkpoint -> Turn 2 Stage 1 (cooldown 1 -> 0)
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.turn, 2);
    assert.equal(state.stage, "galactic_event");
    assert.equal(state.turnSlot, 1);
    assert.equal(state.playerTurnOrdinal, 5);
    assert.equal(state.hq.cooldownRemainingPlayerTurns, 0);
    assert.deepEqual(state.checkpointLog[1]?.subSteps, [
      "relocation_recheck",
      "control_and_cleanup",
      "victory_evaluation",
      "cooldown_decrement",
    ]);

    // Turn 2 draws `until_game_turn_end` event; Turn 3 draws `permanent` event; verify expiry vs persistence
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_turn"), true);
    // Mandatory taxation cannot be bypassed on Turn 2
    assert.equal(
      validateGalacticAction(state, { kind: "galactic.payUpkeep", paidUnitIds: [], paidPdbPlanetIds: [] }).valid,
      false,
    );
    state = applyGalacticAction(state, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_1",
      ratesByPlanetId: {},
    }).state;
    state = applyGalacticAction(state, { kind: "galactic.payUpkeep", paidUnitIds: [], paidPdbPlanetIds: [] }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    // Still active after PT2 mid-turn checkpoint
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_turn"), true);
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    // Expired at PT4 end-of-turn checkpoint (non-recycling)
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_turn"), false);
    assert.equal(state.galacticEvents.resolvedEventIds.includes("ge_turn"), true);

    // Turn 3 draws `permanent` event which persists across PT4
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_perm"), true);
    state = applyGalacticAction(state, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_2",
      ratesByPlanetId: {},
    }).state;
    state = applyGalacticAction(state, { kind: "galactic.payUpkeep", paidUnitIds: [], paidPdbPlanetIds: [] }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_perm"), true);
  });

  it("enforces taxation Turn 1 exclusion, province schedule, single-collection limit, ceil(50%) reduced rounding, loyalty shifts, capital-loss & Central-Seat lockouts, and 99 cap", () => {
    const turn1 = createGalacticTestState({ turn: 1, stage: "resource_administration" });
    const t1Val = validateGalacticAction(turn1, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_1",
      ratesByPlanetId: {},
    });
    assert.equal(t1Val.valid, false);

    // Turn 2 schedules slot 1 (prov_1): attempting unscheduled prov_2 is rejected
    const turn2 = createGalacticTestState({ turn: 2, stage: "resource_administration" });
    assert.equal(
      validateGalacticAction(turn2, {
        kind: "galactic.declareTaxation",
        provinceId: "prov_2",
        ratesByPlanetId: {},
      }).valid,
      false,
    );

    // Turn 3 schedules slot 2 (prov_2: planets p_09..p_15, odd taxValue 5, even taxValue 4)
    let state = createGalacticTestState({
      turn: 3,
      stage: "resource_administration",
      hegemonyResources: 90,
    });
    state = applyGalacticAction(state, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_2",
      ratesByPlanetId: {
        p_09: "full", // tax 5, loyalty 0 -> -1
        p_10: "reduced", // ceil(4/2)=2, loyalty 0 -> 0
        p_11: "reduced", // ceil(5/2)=3, loyalty 0 -> 0
        p_12: "waived", // tax 0, loyalty 0 -> +1
        p_13: "waived", // tax 0, loyalty 0 -> +1
        p_14: "waived",
        p_15: "waived",
      },
    }).state;
    // Raw tax = 5 + 2 + 3 = 10; 90 + 10 = 100 -> capped at 99!
    assert.equal(state.resources.hegemony, 99);
    assert.equal(state.planets["p_09"]?.loyalty, -1);
    assert.equal(state.planets["p_10"]?.loyalty, 0);
    assert.equal(state.planets["p_11"]?.loyalty, 0);
    assert.equal(state.planets["p_12"]?.loyalty, 1);

    // Repeated taxation in the same turn is rejected
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.declareTaxation",
        provinceId: "prov_2",
        ratesByPlanetId: {},
      }).valid,
      false,
    );

    // Provincial Capital loss locks taxation AND PDB posture changes in that province
    const capLostBase = createGalacticTestState({ turn: 3, stage: "resource_administration" });
    const capLost: typeof capLostBase = {
      ...capLostBase,
      planets: {
        ...capLostBase.planets,
        p_02: { ...capLostBase.planets["p_02"]!, actualController: "insurgent" },
      },
    };
    assert.equal(
      validateGalacticAction(capLost, {
        kind: "galactic.declareTaxation",
        provinceId: "prov_2",
        ratesByPlanetId: {},
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(capLost, {
        kind: "galactic.adjustPdbPosture",
        role: "hegemony",
        adjustments: [{ planetId: "p_09", action: "set_down" }],
      }).valid,
      false,
    );

    // Central Government Seat loss reduces taxation to 0 across ALL provinces
    const seatLost = createGalacticTestState({
      turn: 3,
      stage: "resource_administration",
      hegemonyResources: 10,
    });
    const seatLostState: typeof seatLost = {
      ...seatLost,
      planets: {
        ...seatLost.planets,
        p_01: { ...seatLost.planets["p_01"]!, actualController: "insurgent" },
      },
    };
    const resSeatLost = applyGalacticAction(seatLostState, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_2",
      ratesByPlanetId: { p_09: "full", p_11: "reduced" },
    }).state;
    assert.equal(resSeatLost.resources.hegemony, 10);
  });

  it("enforces compulsory upkeep before purchases, elite veteran downgrade -> pool-empty removal, L2->L1 PDB drop, and Insurgent urban/wild recruitmentCategory", () => {
    let state = createGalacticTestState({
      turn: 2,
      stage: "resource_administration",
      hegemonyResources: 0,
      insurgentResources: 195,
    });
    // Place 2 Hegemony elites on map and set veteran pool to 1
    state = {
      ...state,
      unitPool: { ...state.unitPool, heg_vet: 1 },
      units: {
        u_e1: {
          id: "u_e1",
          templateId: "heg_elite",
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_01",
          environId: "env_p_01",
          status: "on_map",
          revealed: true,
        },
        u_e2: {
          id: "u_e2",
          templateId: "heg_elite",
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_01",
          environId: "env_p_01",
          status: "on_map",
          revealed: true,
        },
        u_ins: {
          id: "u_ins",
          templateId: "ins_urban_cell",
          role: "insurgent",
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map",
          revealed: false,
        },
      },
    };

    // Purchase before upkeep is rejected for Hegemony
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.purchaseUnits",
        role: "hegemony",
        purchases: [],
      }).valid,
      false,
    );

    // Pay 0 upkeep (advance taxation sub-stage first): u_e1 downgrades to heg_vet (pool 1->0), u_e2 removed permanently (pool empty),
    // L2 PDB on p_01 drops to L1, Insurgent unit is exempt from upkeep.
    state = { ...state, resourceAdminSubStage: "upkeep" };
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: [],
    }).state;
    assert.equal(state.units["u_e1"]?.templateId, "heg_vet");
    assert.equal(state.units["u_e1"]?.status, "on_map");
    assert.equal(state.units["u_e2"]?.status, "eliminated");
    assert.equal(state.planets["p_01"]?.pdbLevel, 1);
    assert.equal(state.units["u_ins"]?.status, "on_map");

    // Insurgent urban/wild restriction applies strictly to purchased unit's recruitmentCategory
    // (deploying an urban unit into a wild environ is ALLOWED if declared urban, but rejected if declared wild)
    const insPurchaseState = {
      ...state,
      purchaseCompletedByRole: { hegemony: true, insurgent: false },
    };
    const wildDeployWrongCategory = validateGalacticAction(insPurchaseState, {
      kind: "galactic.purchaseUnits",
      role: "insurgent",
      purchases: [
        {
          unitTemplateId: "ins_urban_cell",
          planetId: "p_06", // env_p_06 is wild terrain
          environId: "env_p_06",
          recruitmentCategoryDeclared: "wild",
        },
      ],
    });
    assert.equal(wildDeployWrongCategory.valid, false);

    const wildDeployMatchingCategory = validateGalacticAction(insPurchaseState, {
      kind: "galactic.purchaseUnits",
      role: "insurgent",
      purchases: [
        {
          unitTemplateId: "ins_urban_cell",
          planetId: "p_06", // wild terrain, but unit recruitmentCategory is urban
          environId: "env_p_06",
          recruitmentCategoryDeclared: "urban",
        },
      ],
    });
    assert.equal(wildDeployMatchingCategory.valid, true);

    // Incompatible recruitment source (uprising-only militia) rejected on Resource Track purchase
    assert.equal(
      validateGalacticAction(insPurchaseState, {
        kind: "galactic.purchaseUnits",
        role: "insurgent",
        purchases: [{ unitTemplateId: "ins_militia", planetId: "p_05", environId: "env_p_05" }],
      }).valid,
      false,
    );

    // Local uprising militia rejects non-uprising / Hegemony templates
    assert.throws(() =>
      applyLocalUprisingMilitia(state, {
        planetId: "p_05",
        environId: "env_p_05",
        militiaTemplateId: "heg_elite",
        militiaCount: 1,
        galacticResourceCredit: 5,
      }),
    );

    // PDB posture rejects opposing-controlled planet, duplicate batch entries, and understated cost
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [{ planetId: "p_01", action: "set_down" }],
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "hegemony",
        adjustments: [
          { planetId: "p_05", action: "upgrade_level" },
          { planetId: "p_05", action: "upgrade_level" },
        ],
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "hegemony",
        adjustments: [{ planetId: "p_05", action: "upgrade_level", resourceCost: 0 }],
      }).valid,
      false,
    );

    // Local uprising militia credits Galactic resources capped at 199, respecting secret exemptions
    const afterUprising = applyLocalUprisingMilitia(state, {
      planetId: "p_05",
      environId: "env_p_05",
      militiaTemplateId: "ins_militia",
      militiaCount: 2,
      galacticResourceCredit: 20,
    }).state;
    assert.equal(afterUprising.resources.insurgent, 199);

    // Secret with rebellionResourceExempt: true blocks Galactic resource credit while still spawning militia
    const withExemptSecret: typeof state = {
      ...state,
      resources: { ...state.resources, insurgent: 10 },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_trap",
          secretType: "trap",
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: true,
          rebellionResourceExempt: true,
          oneShot: true,
          consumed: false,
        },
      },
    };
    const afterExemptUprising = applyLocalUprisingMilitia(withExemptSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      militiaTemplateId: "ins_militia",
      militiaCount: 1,
      galacticResourceCredit: 15,
    }).state;
    assert.equal(afterExemptUprising.resources.insurgent, 10);
  });

  it("rejects galactic.payUpkeep outside the resource_administration upkeep sub-stage and after upkeep is already completed", () => {
    // 1. Rejected during setup stage
    const setupState = createGalacticTestState({ stage: "setup", setupStage: "setup_place_secrets" });
    assert.equal(
      validateGalacticAction(setupState, {
        kind: "galactic.payUpkeep",
        paidUnitIds: [],
        paidPdbPlanetIds: [],
      }).valid,
      false,
    );

    // 2. Rejected during player turns (PT1 / PT2)
    const pt1State = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    assert.equal(
      validateGalacticAction(pt1State, {
        kind: "galactic.payUpkeep",
        paidUnitIds: [],
        paidPdbPlanetIds: [],
      }).valid,
      false,
    );

    // 3. Accepted once during resource_administration upkeep sub-stage, then rejected in purchase sub-stage
    let adminState = createGalacticTestState({
      turn: 1,
      stage: "resource_administration",
      setupStage: "complete",
    });
    adminState = { ...adminState, resourceAdminSubStage: "upkeep", upkeepCompletedThisTurn: false };
    adminState = applyGalacticAction(adminState, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01"],
    }).state;
    assert.equal(adminState.upkeepCompletedThisTurn, true);
    assert.equal(adminState.resourceAdminSubStage, "purchase");

    const duplicateUpkeep = validateGalacticAction(adminState, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: [],
    });
    assert.equal(duplicateUpkeep.valid, false);
    assert.throws(() =>
      applyGalacticAction(adminState, {
        kind: "galactic.payUpkeep",
        paidUnitIds: [],
        paidPdbPlanetIds: [],
      }),
    );
  });

  it("executes immediate Galactic Event effects before resolution and wires until_game_turn_end / permanent effects to target phases", () => {
    let state = createGalacticTestState({ stage: "galactic_event", setupStage: "complete", turn: 1 });
    state = {
      ...state,
      galacticEvents: {
        catalog: {
          ge_imm_loyalty: {
            id: "ge_imm_loyalty",
            name: "Galactic Unrest Wave",
            targetPhase: "galactic_event",
            visibility: "public",
            duration: "immediate",
            effects: [
              {
                kind: "shift_loyalty",
                delta: 1,
                direction: "toward_insurgent",
                allowTriggerRebellion: false,
              },
            ],
          },
          ge_turn_reveal: {
            id: "ge_turn_reveal",
            name: "Sensor Sweep",
            targetPhase: "movement",
            visibility: "public",
            duration: "until_game_turn_end",
            effects: [{ kind: "reveal_enemy_military", scope: "planet", duration: "turn" }],
          },
          ge_perm_loyalty: {
            id: "ge_perm_loyalty",
            name: "Chronic Discontent",
            targetPhase: "resource_administration",
            visibility: "public",
            duration: "permanent",
            effects: [
              {
                kind: "shift_loyalty",
                delta: 1,
                direction: "toward_hegemony",
                allowTriggerRebellion: false,
              },
            ],
          },
        },
        drawPile: ["ge_imm_loyalty", "ge_turn_reveal", "ge_perm_loyalty"],
        activeEvents: [],
        resolvedEventIds: [],
      },
      units: {
        u_heg_hidden: {
          id: "u_heg_hidden",
          templateId: "heg_vet",
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map",
          revealed: false,
        },
      },
    };

    // Turn 1: Immediate event executes shift_loyalty (-1) before being marked resolved
    const t1Ev = resolveGalacticEventStage(state);
    state = t1Ev.state;
    assert.equal(state.galacticEvents.resolvedEventIds.includes("ge_imm_loyalty"), true);
    assert.equal(state.planets["p_05"]?.loyalty, -1);
    assert.deepEqual(t1Ev.beats[0]?.detail["appliedEffectKinds"], ["shift_loyalty"]);

    // Advance Turn 1 -> Turn 2 (pay upkeep for u_heg_hidden so it remains on_map)
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: ["u_heg_hidden"],
      paidPdbPlanetIds: [],
    }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.turn, 2);

    // Turn 2: Draw `until_game_turn_end` event targeting `movement` — does NOT fire yet during resource_administration
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.units["u_heg_hidden"]?.revealed, false);

    // Entering PT1 (`movement`) triggers the active event and reveals enemy military
    state = applyGalacticAction(state, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_1",
      ratesByPlanetId: {},
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: ["u_heg_hidden"],
      paidPdbPlanetIds: [],
    }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    assert.equal(state.units["u_heg_hidden"]?.revealed, true);

    // Advance through PT2..PT4 so `ge_turn_reveal` expires AND turn-duration reveal reverts to false automatically
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.units["u_heg_hidden"]?.revealed, true);
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.turn, 3);
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_turn_reveal"), false);
    assert.equal(state.units["u_heg_hidden"]?.revealed, false);
    assert.equal(state.units["u_heg_hidden"]?.revealedUntilTurnEnd, false);

    // Turn 3 draws `permanent` event targeting `resource_administration` -> fires immediately on entering resource_administration
    const loyaltyBeforeTurn3 = state.planets["p_10"]!.loyalty;
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.galacticEvents.activeEvents.some((e) => e.eventId === "ge_perm_loyalty"), true);
    assert.equal(state.planets["p_10"]?.loyalty, loyaltyBeforeTurn3 + 1);

    // Advance through Turn 3 -> Turn 4 and verify `permanent` event fires again on Turn 4's resource_administration
    state = applyGalacticAction(state, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_2",
      ratesByPlanetId: {},
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: ["u_heg_hidden"],
      paidPdbPlanetIds: [],
    }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    // Expired `ge_turn_reveal` did NOT re-reveal `u_heg_hidden`
    assert.equal(state.units["u_heg_hidden"]?.revealed, false);
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.turn, 4);

    const loyaltyBeforeTurn4 = state.planets["p_10"]!.loyalty;
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.planets["p_10"]?.loyalty, loyaltyBeforeTurn4 + 1);
  });

  it("rejects Hegemony-occupied HQ relocation destinations at checkpoint and sets Tier 3 interruption cooldown before decrement", () => {
    const base = createGalacticTestState({
      hqMode: "relocatable_extension",
      stage: "pt2_hegemony",
      setupStage: "complete",
    });

    // Occupied destination environ (Hegemony military unit present) -> rejected, origin retained,
    // cooldown reset to default Tier 3 interruption cooldown (4) before checkpoint's -1 decrement (= 3).
    const occupiedState = {
      ...base,
      hq: {
        ...base.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        inTransitDestinationPlanetId: "p_06",
        inTransitDestinationEnvironId: "env_p_06",
        cooldownRemainingPlayerTurns: 8,
      },
      units: {
        u_heg_occ: {
          id: "u_heg_occ",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_06",
          environId: "env_p_06",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const afterOccupied = runHegemonyCheckpoint(occupiedState).state;
    assert.equal(afterOccupied.hq.locationPlanetId, "p_05");
    assert.equal(afterOccupied.hq.locationEnvironId, "env_p_05");
    assert.equal(afterOccupied.hq.inTransitDestinationPlanetId, null);
    assert.equal(afterOccupied.hq.inTransitDestinationEnvironId, null);
    assert.equal(afterOccupied.hq.cooldownRemainingPlayerTurns, 3);

    // Custom `hqRelocationInterruptionCooldownPlayerTurns` override (6 -> 5 after checkpoint decrement)
    const customOverrideState = {
      ...occupiedState,
      ruleset: {
        ...occupiedState.ruleset,
        hqRelocationInterruptionCooldownPlayerTurns: 6,
      },
    };
    const afterCustomOverride = runHegemonyCheckpoint(customOverrideState).state;
    assert.equal(afterCustomOverride.hq.locationPlanetId, "p_05");
    assert.equal(afterCustomOverride.hq.cooldownRemainingPlayerTurns, 5);

    // Unoccupied eligible destination completes relocation cleanly
    const unoccupiedState = {
      ...occupiedState,
      units: {},
    };
    const afterUnoccupied = runHegemonyCheckpoint(unoccupiedState, {
      relocationArrivalDetected: false,
    }).state;
    assert.equal(afterUnoccupied.hq.locationPlanetId, "p_06");
    assert.equal(afterUnoccupied.hq.locationEnvironId, "env_p_06");
    assert.equal(afterUnoccupied.hq.inTransitDestinationPlanetId, null);
    assert.equal(afterUnoccupied.hq.cooldownRemainingPlayerTurns, 7);
  });

  it("expires phase-duration operative disabling from Galactic Events while preserving permanent disables", () => {
    let state = createGalacticTestState({ stage: "galactic_event", setupStage: "complete", turn: 1 });
    state = {
      ...state,
      operatives: {
        ...state.operatives,
        op_ins_perm: {
          id: "op_ins_perm",
          role: "insurgent",
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack",
          wounds: 0,
          maxEndurance: 3,
          intelligence: 2,
          navigation: 2,
          spaceLeadership: 1,
          detected: false,
          disabled: true,
          guardedByOperativeId: null,
          questioningPrisonerId: null,
          disturbedThisTurn: false,
          suspendedQuestioningHealingPending: false,
        },
      },
      galacticEvents: {
        ...state.galacticEvents,
        catalog: {
          ...state.galacticEvents.catalog,
          ge_disable_phase: {
            id: "ge_disable_phase",
            name: "Counter-Intelligence Jam",
            targetPhase: "resource_administration",
            visibility: "public",
            duration: "until_game_turn_end",
            effects: [
              {
                kind: "disable_enemy_operative",
                targetFilter: { detected: false, samePlanet: true },
                duration: "phase",
                soleCombatantRule: "victor_choice_capture_or_kill",
              },
            ],
          },
        },
        drawPile: ["ge_disable_phase"],
      },
    };

    // Entering Turn 1 resource_administration fires `disable_enemy_operative` on op_ins_1
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.operatives["op_ins_1"]?.disabled, true);
    assert.equal(state.operatives["op_ins_1"]?.disabledUntilPhaseEnd, true);
    assert.equal(validateOperativeAvailableForMission(state, "op_ins_1", "insurgent").valid, false);
    assert.equal(state.operatives["op_ins_perm"]?.disabled, true);

    // Exiting resource_administration expires phase-duration disable on op_ins_1; permanent disable stays
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    assert.equal(state.operatives["op_ins_1"]?.disabled, false);
    assert.equal(state.operatives["op_ins_1"]?.disabledUntilPhaseEnd, false);
    assert.equal(validateOperativeAvailableForMission(state, "op_ins_1", "insurgent").valid, true);
    assert.equal(state.operatives["op_ins_perm"]?.disabled, true);

    // Advance through Turn 1 -> Turn 2 after event expires; op_ins_1 remains enabled and op_ins_perm remains disabled
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    state = finishInsurgentPlayerTurn(state).state;
    state = runHegemonyCheckpoint(state).state;
    assert.equal(state.turn, 2);
    assert.equal(state.galacticEvents.activeEvents.length, 0);
    assert.equal(state.operatives["op_ins_1"]?.disabled, false);
    assert.equal(validateOperativeAvailableForMission(state, "op_ins_1", "insurgent").valid, true);
    assert.equal(state.operatives["op_ins_perm"]?.disabled, true);
  });

  it("clears interrogator questioning references when free_prisoners releases an actively questioned prisoner", () => {
    let state: GalacticState = {
      ...createGalacticTestState({ stage: "pt2_hegemony", setupStage: "complete", turn: 1 }),
      activeRole: "hegemony",
      subPhase: "missions",
    };
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
      mode: "start",
    }).state;
    assert.equal(state.operatives["op_heg_1"]?.questioningPrisonerId, "op_ins_prisoner");
    assert.equal(isOperativeExcludedByQuestioning(state, "op_heg_1"), true);
    assert.equal(isOperativeExcludedByQuestioning(state, "op_ins_prisoner"), true);

    state = {
      ...state,
      activeRole: "insurgent",
      operatives: {
        ...state.operatives,
        op_heg_prisoner_a: {
          ...state.operatives["op_ins_prisoner"]!,
          id: "op_heg_prisoner_a",
          role: "hegemony",
          lane: "prisoner",
          guardedByOperativeId: null,
        },
      },
    };

    const freeSecret = {
      id: "sec_free_friendly",
      name: "Detention Breakout",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "free_prisoners" as const, maxCount: 1, scope: "environ" as const }],
    };

    state = executePlanetarySecretEffects(state, freeSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "insurgent",
    }).state;
    // Friendly prisoner released; lexicographically earlier enemy prisoner stays captive
    assert.equal(state.operatives["op_ins_prisoner"]?.lane, "mission_stack");
    assert.equal(state.operatives["op_ins_prisoner"]?.guardedByOperativeId, null);
    assert.equal(state.operatives["op_heg_prisoner_a"]?.lane, "prisoner");
    assert.equal(state.operatives["op_heg_1"]?.questioningPrisonerId, null);
    assert.equal(isOperativeExcludedByQuestioning(state, "op_heg_1"), false);
    assert.equal(isOperativeExcludedByQuestioning(state, "op_ins_prisoner"), false);
    assert.equal(validateOperativeAvailableForMission(state, "op_heg_1", "hegemony").valid, true);
    assert.equal(validateOperativeAvailableForMission(state, "op_ins_prisoner", "insurgent").valid, true);
  });

  it("evaluates immediate victory right after Galactic Event resolution", () => {
    const base = createGalacticTestState({
      turn: 2,
      stage: "galactic_event",
      setupStage: "complete",
    });
    const state = {
      ...base,
      activeRole: "insurgent" as const,
      hq: {
        ...base.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        revealed: true,
      },
      planets: {
        ...base.planets,
        p_05: {
          ...base.planets["p_05"]!,
          controlState: "insurgent_controlled" as const,
          actualController: "insurgent" as const,
          pdbLevel: 1 as const,
          pdbStatus: "up" as const,
        },
      },
      units: {
        u_heg_only: {
          id: "u_heg_only",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
      galacticEvents: {
        ...base.galacticEvents,
        catalog: {
          ...base.galacticEvents.catalog,
          ge_pdb_drop: {
            id: "ge_pdb_drop",
            name: "Grid Blackout",
            targetPhase: "galactic_event",
            visibility: "public" as const,
            duration: "immediate" as const,
            effects: [{ kind: "set_pdb_status" as const, owner: "opponent" as const, status: "down" as const }],
          },
        },
        drawPile: ["ge_pdb_drop"],
      },
    };

    const res = resolveGalacticEventStage(state).state;
    assert.equal(res.planets["p_05"]?.pdbStatus, "down");
    assert.equal(res.planets["p_05"]?.actualController, "neither");
    assert.equal(res.stage, "game_over");
    assert.equal(res.outcome?.winner, "hegemony");
    assert.equal(res.outcome?.reason, "instant_exposed_hq_zero_planets");
  });

  it("blocks Insurgent purchases and PDB adjustments before compulsory upkeep and uses prototype-safe force-pool counters", () => {
    // 1. On Turn 1 entering resource_administration (sub-stage = upkeep, upkeepCompletedThisTurn = false),
    // both Insurgent purchases (even empty) and PDB posture adjustments are rejected without advancing sub-stage.
    let state = createGalacticTestState({ stage: "galactic_event", setupStage: "complete", turn: 1 });
    state = resolveGalacticEventStage(state).state;
    assert.equal(state.resourceAdminSubStage, "upkeep");
    assert.equal(state.upkeepCompletedThisTurn, false);

    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.purchaseUnits",
        role: "insurgent",
        purchases: [],
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [],
      }).valid,
      false,
    );
    assert.equal(state.resourceAdminSubStage, "upkeep");

    // Compulsory upkeep still succeeds and allows exiting Resource Administration cleanly
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;
    assert.equal(state.upkeepCompletedThisTurn, true);
    assert.equal(state.resourceAdminSubStage, "purchase");
    state = finishResourceAdministrationStage(completeResourceAdministration(state)).state;
    assert.equal(state.stage, "strategic_assignment");

    // 2. Prototype-safe force-pool validation rejects template ID "constructor" with pool 0
    // in both validatePurchaseUnits and validateSetupDeploy (never decrementing pool to -1).
    const ctorTemplate = {
      id: "constructor",
      role: "hegemony" as const,
      resourceCost: 1,
      upkeepCost: 0,
      unpaidUpkeepBehavior: "remove" as const,
      recruitmentCategory: "any" as const,
      recruitmentSources: ["resource_track" as const],
      atrocityCapabilities: [],
      environCombat: 1,
      spaceCombat: 0,
      mobile: false,
    };
    const purchaseCtorState = {
      ...createGalacticTestState({ stage: "resource_administration", setupStage: "complete", turn: 1 }),
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "purchase" as const,
      unitTemplates: {
        ...createGalacticTestState().unitTemplates,
        constructor: ctorTemplate,
      },
      unitPool: {
        ...createGalacticTestState().unitPool,
        constructor: 0,
      },
    };
    assert.equal(
      validateGalacticAction(purchaseCtorState, {
        kind: "galactic.purchaseUnits",
        role: "hegemony",
        purchases: [{ unitTemplateId: "constructor", planetId: "p_01", environId: "env_p_01" }],
      }).valid,
      false,
    );
    assert.equal(purchaseCtorState.unitPool["constructor"], 0);

    const setupCtorState = {
      ...createGalacticTestState({ stage: "setup", setupStage: "setup_deploy_hegemony" }),
      unitTemplates: {
        ...createGalacticTestState().unitTemplates,
        constructor: ctorTemplate,
      },
      unitPool: {
        ...createGalacticTestState().unitPool,
        constructor: 0,
      },
    };
    assert.equal(
      validateGalacticAction(setupCtorState, {
        kind: "galactic.setupDeploy",
        role: "hegemony",
        unitPlacements: [{ unitTemplateId: "constructor", planetId: "p_01", environId: "env_p_01" }],
        operativePlacements: [],
      }).valid,
      false,
    );

    // 3. Independent reveal grants (revealedUntilTurnEnd undefined/false) survive PT4 end-of-turn cleanup
    const indepRevealState = {
      ...createGalacticTestState({ stage: "pt4_hegemony", setupStage: "complete", turn: 1 }),
      units: {
        u_indep: {
          id: "u_indep",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_turn: {
          id: "u_turn",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_06",
          environId: "env_p_06",
          status: "on_map" as const,
          revealed: true,
          revealedUntilTurnEnd: true,
        },
      },
    };
    const afterPt4Cleanup = runHegemonyCheckpoint(indepRevealState).state;
    assert.equal(afterPt4Cleanup.units["u_indep"]?.revealed, true);
    assert.equal(afterPt4Cleanup.units["u_turn"]?.revealed, false);
  });

  it("requires both roles to finish purchases and PDB posture before advancing Resource Administration sub-stages", () => {
    let state = createGalacticTestState({ stage: "galactic_event", setupStage: "complete", turn: 1 });
    state = resolveGalacticEventStage(state).state;
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;

    // Purchase sub-stage prompts Hegemony first; completing Hegemony stays in `purchase` and prompts Insurgent
    assert.equal(buildGalacticPrompt(state, "p-buy-1")?.role, "hegemony");
    state = applyGalacticAction(state, {
      kind: "galactic.purchaseUnits",
      role: "hegemony",
      purchases: [],
    }).state;
    assert.equal(state.resourceAdminSubStage, "purchase");
    assert.equal(buildGalacticPrompt(state, "p-buy-2")?.role, "insurgent");
    // Duplicate Hegemony purchase is rejected
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.purchaseUnits",
        role: "hegemony",
        purchases: [],
      }).valid,
      false,
    );

    // Completing Insurgent advances sub-stage to `pdb_posture` and prompts Hegemony
    state = applyGalacticAction(state, {
      kind: "galactic.purchaseUnits",
      role: "insurgent",
      purchases: [],
    }).state;
    assert.equal(state.resourceAdminSubStage, "pdb_posture");
    assert.equal(buildGalacticPrompt(state, "p-pdb-1")?.role, "hegemony");

    // Completing Hegemony PDB stays in `pdb_posture` and prompts Insurgent; duplicate Hegemony rejected
    state = applyGalacticAction(state, {
      kind: "galactic.adjustPdbPosture",
      role: "hegemony",
      adjustments: [],
    }).state;
    assert.equal(state.resourceAdminSubStage, "pdb_posture");
    assert.equal(buildGalacticPrompt(state, "p-pdb-2")?.role, "insurgent");
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "hegemony",
        adjustments: [],
      }).valid,
      false,
    );

    // Completing Insurgent advances sub-stage to `done`
    state = applyGalacticAction(state, {
      kind: "galactic.adjustPdbPosture",
      role: "insurgent",
      adjustments: [],
    }).state;
    assert.equal(state.resourceAdminSubStage, "done");
  });

  it("converts eligible rebellion planets via Control Matrix Note 1 before evaluating checkpoint victory", () => {
    let state = createGalacticTestState({
      turn: 5,
      turnLimit: 20,
      stage: "pt2_hegemony",
      setupStage: "complete",
    });

    // Build 25 VP of insurgent_controlled planets:
    // p_01 (5) + p_02 (4) + p_03 (4) + p_04 (3) + p_05..p_13 (9 * 1 = 9) = 25 VP
    // Plus p_14 (1 VP standard planet) in `rebellion` with PDB up & zero Hegemony military (actualController: "neither")
    const planets = { ...state.planets };
    for (let i = 1; i <= 13; i += 1) {
      const pid = `p_${String(i).padStart(2, "0")}`;
      planets[pid] = {
        ...planets[pid]!,
        controlState: "insurgent_controlled",
        actualController: "insurgent",
      };
    }
    planets["p_14"] = {
      ...planets["p_14"]!,
      controlState: "rebellion",
      pdbStatus: "up",
      actualController: "neither",
    };
    state = { ...state, planets };
    assert.equal(computeGalacticTerritorialVp(state, "insurgent"), 25);

    // Checkpoint converts p_14 -> insurgent_controlled / insurgent (Note 1) BEFORE victory check -> 26 VP Insurgent win
    const checked = runHegemonyCheckpoint(state).state;
    assert.equal(checked.planets["p_14"]?.controlState, "insurgent_controlled");
    assert.equal(checked.planets["p_14"]?.actualController, "insurgent");
    assert.equal(checked.stage, "game_over");
    assert.equal(checked.outcome?.winner, "insurgent");
    assert.equal(checked.outcome?.reason, "insurgent_territorial_threshold");
    assert.equal(checked.outcome?.insurgentTerritorialVp, 26);
  });

  it("samples choose_one with chooser: random across all feasible options and advances RNG state", () => {
    const randomEvent = {
      id: "ge_random_branch",
      name: "Volatile Signal",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "random" as const,
          onNoneFeasible: "skip" as const,
          options: [
            {
              id: "opt_up",
              effects: [
                {
                  kind: "shift_loyalty" as const,
                  delta: 1,
                  direction: "toward_hegemony" as const,
                  allowTriggerRebellion: false,
                },
              ],
            },
            {
              id: "opt_down",
              effects: [
                {
                  kind: "shift_loyalty" as const,
                  delta: 1,
                  direction: "toward_insurgent" as const,
                  allowTriggerRebellion: false,
                },
              ],
            },
          ],
        },
      ],
    };

    const observedDeltas = new Set<number>();
    let rngAdvanced = false;
    for (let seed = 1; seed <= 40; seed += 1) {
      const s = createGalacticTestState({ seed, stage: "galactic_event", setupStage: "complete" });
      const res = executeGalacticEventEffects(s, randomEvent);
      observedDeltas.add(res.state.planets["p_05"]!.loyalty - s.planets["p_05"]!.loyalty);
      if (JSON.stringify(res.state.rng) !== JSON.stringify(s.rng)) {
        rngAdvanced = true;
      }
    }
    assert.equal(rngAdvanced, true);
    assert.equal(observedDeltas.has(1), true);
    assert.equal(observedDeltas.has(-1), true);
  });

  it("recomputes actualController immediately on PDB posture change and triggers exposed-HQ instant defeat", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "resource_administration",
      setupStage: "complete",
    });
    const state = {
      ...base,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "pdb_posture" as const,
      pdbPostureCompletedByRole: { hegemony: true, insurgent: false },
      hq: {
        ...base.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        revealed: true,
      },
      planets: {
        ...base.planets,
        p_05: {
          ...base.planets["p_05"]!,
          controlState: "insurgent_controlled" as const,
          actualController: "insurgent" as const,
          pdbLevel: 1 as const,
          pdbStatus: "up" as const,
        },
      },
      units: {
        u_heg_only: {
          id: "u_heg_only",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };

    const res = applyGalacticAction(state, {
      kind: "galactic.adjustPdbPosture",
      role: "insurgent",
      adjustments: [{ planetId: "p_05", action: "set_down" }],
    }).state;
    assert.equal(res.planets["p_05"]?.pdbStatus, "down");
    assert.equal(res.planets["p_05"]?.actualController, "neither");
    assert.equal(res.stage, "game_over");
    assert.equal(res.outcome?.winner, "hegemony");
    assert.equal(res.outcome?.reason, "instant_exposed_hq_zero_planets");
  });

  it("recomputes actualController immediately after Galactic setup deployments", () => {
    const base = createGalacticTestState({ stage: "setup", setupStage: "setup_deploy_insurgent" });
    const state = {
      ...base,
      planets: {
        ...base.planets,
        p_05: {
          ...base.planets["p_05"]!,
          controlState: "hegemony_controlled" as const,
          actualController: "hegemony" as const,
          pdbStatus: "down" as const,
        },
      },
    };
    const afterDeploy = applyGalacticAction(state, {
      kind: "galactic.setupDeploy",
      role: "insurgent",
      unitPlacements: [{ unitTemplateId: "ins_urban_cell", planetId: "p_05", environId: "env_p_05" }],
      operativePlacements: [],
    }).state;
    assert.equal(afterDeploy.planets["p_05"]?.actualController, "neither");
  });

  it("downgrades unpaid elites in canonical unit ID order when replacement pool is limited", () => {
    const base = createGalacticTestState({
      turn: 1,
      stage: "resource_administration",
      setupStage: "complete",
      hegemonyResources: 0,
    });
    const zElite = {
      id: "z_elite",
      templateId: "heg_elite",
      role: "hegemony" as const,
      provinceId: "prov_1",
      planetId: "p_01",
      environId: "env_p_01",
      status: "on_map" as const,
      revealed: true,
    };
    const aElite = { ...zElite, id: "a_elite" };
    const rawState = {
      ...base,
      resourceAdminSubStage: "upkeep" as const,
      unitPool: { ...base.unitPool, heg_vet: 1 },
      units: { z_elite: zElite, a_elite: aElite },
    };
    const roundTripped = JSON.parse(canonicalStringify(rawState));
    const payNothing = {
      kind: "galactic.payUpkeep" as const,
      paidUnitIds: [],
      paidPdbPlanetIds: [],
    };
    const rawRes = applyGalacticAction(rawState, payNothing).state;
    const rtRes = applyGalacticAction(roundTripped, payNothing).state;
    assert.equal(rawRes.units["a_elite"]?.templateId, "heg_vet");
    assert.equal(rawRes.units["a_elite"]?.status, "on_map");
    assert.equal(rawRes.units["z_elite"]?.status, "eliminated");
    assert.equal(rtRes.units["a_elite"]?.templateId, "heg_vet");
    assert.equal(rtRes.units["a_elite"]?.status, "on_map");
    assert.equal(rtRes.units["z_elite"]?.status, "eliminated");
  });

  it("supports player-chosen choose_one Galactic Events and resolves 2x4 HQ relocation disclosure at default checkpoint completion", () => {
    const choiceImmediateEvent = {
      id: "ge_player_choice_imm",
      name: "Assembly Mandate",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            {
              id: "opt_first",
              effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }],
            },
            {
              id: "opt_second",
              effects: [{ kind: "set_loyalty" as const, level: -1 as const, allowTriggerRebellion: false as const }],
            },
          ],
        },
      ],
    };
    const choiceActiveEvent = {
      ...choiceImmediateEvent,
      id: "ge_player_choice_turn",
      targetPhase: "movement",
      duration: "until_game_turn_end" as const,
    };

    const eventBase = createGalacticTestState({
      turn: 2,
      stage: "galactic_event",
      setupStage: "complete",
    });
    const eventState = {
      ...eventBase,
      galacticEvents: {
        ...eventBase.galacticEvents,
        catalog: {
          ...eventBase.galacticEvents.catalog,
          ge_player_choice_imm: choiceImmediateEvent,
          ge_player_choice_turn: choiceActiveEvent,
        },
        drawPile: ["ge_player_choice_imm", "ge_player_choice_turn"],
      },
    };
    assert.throws(() => resolveGalacticEventStage(eventState));
    const afterImmediate = resolveGalacticEventStage(eventState, {
      chosenOptionIdByEventId: { ge_player_choice_imm: "opt_second" },
    }).state;
    assert.equal(afterImmediate.stage, "resource_administration");
    assert.equal(afterImmediate.planets["p_05"]?.loyalty, -1);

    // Phase-targeted active event uses chosenOptionIdByEventId on revealAssignment & finishInsurgentPlayerTurn
    const activeChoiceState = {
      ...afterImmediate,
      stage: "strategic_assignment" as const,
      planets: {
        ...afterImmediate.planets,
        p_05: { ...afterImmediate.planets["p_05"]!, loyalty: 0 as const },
      },
      galacticEvents: {
        ...afterImmediate.galacticEvents,
        activeEvents: [
          {
            eventId: "ge_player_choice_turn",
            name: "Assembly Mandate",
            duration: "until_game_turn_end" as const,
            drawnOnTurn: 2,
            targetPhase: "movement",
          },
        ],
      },
    };
    assert.equal(
      validateGalacticAction(activeChoiceState, { kind: "galactic.revealAssignment" }).valid,
      false,
    );
    const afterReveal = applyGalacticAction(activeChoiceState, {
      kind: "galactic.revealAssignment",
      chosenOptionIdByEventId: { ge_player_choice_turn: "opt_second" },
    }).state;
    assert.equal(afterReveal.planets["p_05"]?.loyalty, -1);

    // 2. Default runHegemonyCheckpoint HQ relocation 2x4 disclosure matrix
    const relocBase = createGalacticTestState({
      turn: 3,
      stage: "pt2_hegemony",
      setupStage: "complete",
      hqMode: "relocatable_extension",
    });
    const inTransitRevealed = {
      ...relocBase,
      hq: {
        ...relocBase.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        inTransitDestinationPlanetId: "p_06",
        inTransitDestinationEnvironId: "env_p_06",
        revealed: true,
        relocationDepartureDetected: false,
      },
    };

    // Previously revealed + neither detected -> silent clear BEFORE victory eval (no instant defeat!)
    const undetectedRes = runHegemonyCheckpoint(inTransitRevealed, {
      relocationArrivalDetected: false,
    });
    assert.equal(undetectedRes.state.hq.locationEnvironId, "env_p_06");
    assert.equal(undetectedRes.state.hq.revealed, false);
    assert.equal(undetectedRes.state.outcome, null);
    assert.equal(
      undetectedRes.beats.some((b) => b.kind === "hq.relocation_confirmed"),
      false,
    );

    // Previously revealed + arrival detected -> stays revealed -> triggers instant_exposed_hq_zero_planets defeat
    const arrivalDetectedRes = runHegemonyCheckpoint(inTransitRevealed, {
      relocationArrivalDetected: true,
    });
    assert.equal(arrivalDetectedRes.state.hq.locationEnvironId, "env_p_06");
    assert.equal(arrivalDetectedRes.state.hq.revealed, true);
    assert.equal(arrivalDetectedRes.state.outcome?.reason, "instant_exposed_hq_zero_planets");
    assert.equal(
      arrivalDetectedRes.beats.some((b) => b.kind === "hq.relocation_confirmed"),
      true,
    );

    // Previously revealed + departure detected -> stays revealed
    const depDetectedRes = runHegemonyCheckpoint(
      {
        ...inTransitRevealed,
        hq: { ...inTransitRevealed.hq, relocationDepartureDetected: true },
      },
      { relocationArrivalDetected: false },
    );
    assert.equal(depDetectedRes.state.hq.revealed, true);
    assert.equal(depDetectedRes.state.outcome?.reason, "instant_exposed_hq_zero_planets");

    // Previously unrevealed + arrival detected -> generic planet-level sighting only; remains unrevealed
    const unrevealedArrivalRes = runHegemonyCheckpoint(
      {
        ...inTransitRevealed,
        hq: { ...inTransitRevealed.hq, revealed: false },
      },
      { relocationArrivalDetected: true },
    );
    assert.equal(unrevealedArrivalRes.state.hq.revealed, false);
    assert.equal(unrevealedArrivalRes.state.outcome, null);
    const arrivalSighting = unrevealedArrivalRes.beats.find(
      (b) => b.kind === "detected_transport_arrival",
    );
    assert.ok(arrivalSighting !== undefined);
    assert.equal(arrivalSighting.detail["planetId"], "p_06");
    assert.equal("environId" in arrivalSighting.detail, false);
    assert.equal(
      unrevealedArrivalRes.beats.some((b) => b.kind === "hq.relocation_confirmed"),
      false,
    );

    // Previously unrevealed + no arrival detection -> silent
    const unrevealedSilentRes = runHegemonyCheckpoint(
      {
        ...inTransitRevealed,
        hq: { ...inTransitRevealed.hq, revealed: false },
      },
      { relocationArrivalDetected: false },
    );
    assert.equal(unrevealedSilentRes.state.hq.revealed, false);
    assert.equal(
      unrevealedSilentRes.beats.some((b) => b.kind === "detected_transport_arrival"),
      false,
    );
  });

  it("resolves Galactic Events with multiple sibling non-random choose_one nodes via chosenOptionIdByEventId array", () => {
    const multiEvent = {
      id: "ge_multi_choice",
      name: "Twin Directives",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            { id: "a1", effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }] },
            { id: "a2", effects: [{ kind: "set_loyalty" as const, level: -1 as const, allowTriggerRebellion: false as const }] },
          ],
        },
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            { id: "b1", effects: [] },
            { id: "b2", effects: [{ kind: "record_popular_surge" as const }] },
          ],
        },
      ],
    };
    const base = createGalacticTestState({
      turn: 2,
      stage: "galactic_event",
      setupStage: "complete",
    });
    const state = {
      ...base,
      galacticEvents: {
        ...base.galacticEvents,
        catalog: { ...base.galacticEvents.catalog, ge_multi_choice: multiEvent },
        drawPile: ["ge_multi_choice"],
      },
    };
    assert.throws(() =>
      resolveGalacticEventStage(state, { chosenOptionIdByEventId: { ge_multi_choice: "a2" } }),
    );
    const resolved = resolveGalacticEventStage(state, {
      chosenOptionIdByEventId: { ge_multi_choice: ["a2", "b2"] },
    }).state;
    assert.equal(resolved.planets["p_05"]?.loyalty, -1);
    assert.equal(resolved.planets["p_05"]?.popularSurgeEnvironId, "env_p_05");
  });

  it("validates and resolves sequential execution-point choose_one and unit casualties for active PT1 Galactic Events via revealAssignment", () => {
    const dynamicEvent = {
      id: "ge_dynamic_choice_and_casualty",
      name: "Escalation Decree",
      targetPhase: "pt1_insurgent",
      visibility: "public" as const,
      duration: "until_game_turn_end" as const,
      effects: [
        {
          kind: "set_loyalty" as const,
          level: 1 as const,
          allowTriggerRebellion: false as const,
        },
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            {
              id: "opt_l0",
              feasibleWhen: { kind: "planet_loyalty_in" as const, levels: [0 as const] },
              effects: [],
            },
            {
              id: "opt_l1a",
              feasibleWhen: { kind: "planet_loyalty_in" as const, levels: [1 as const] },
              effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }],
            },
            {
              id: "opt_l1b",
              feasibleWhen: { kind: "planet_loyalty_in" as const, levels: [1 as const] },
              effects: [{ kind: "set_loyalty" as const, level: -1 as const, allowTriggerRebellion: false as const }],
            },
          ],
        },
        {
          kind: "eliminate_enemy_units" as const,
          maxUnits: 1,
          targetScope: "planet" as const,
          chooser: "non_phasing" as const,
        },
      ],
    };
    const base = createGalacticTestState({
      turn: 2,
      stage: "strategic_assignment",
      setupStage: "complete",
    });
    const state = {
      ...base,
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, loyalty: 0 as const, controlState: "hegemony_controlled" as const },
      },
      units: {
        u_heg_a: {
          id: "u_heg_a",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_heg_b: {
          id: "u_heg_b",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
      galacticEvents: {
        ...base.galacticEvents,
        catalog: {
          ...base.galacticEvents.catalog,
          ge_dynamic_choice_and_casualty: dynamicEvent,
        },
        activeEvents: [
          {
            eventId: "ge_dynamic_choice_and_casualty",
            name: dynamicEvent.name,
            duration: dynamicEvent.duration,
            drawnOnTurn: 2,
            targetPhase: dynamicEvent.targetPhase,
          },
        ],
      },
    };

    // Stale loyalty-0 choice rejected; missing casualty selection rejected
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealAssignment",
        chosenOptionIdByEventId: { ge_dynamic_choice_and_casualty: "opt_l0" },
        chosenUnitIdsByEventId: { ge_dynamic_choice_and_casualty: ["u_heg_b"] },
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealAssignment",
        chosenOptionIdByEventId: { ge_dynamic_choice_and_casualty: "opt_l1b" },
      }).valid,
      false,
    );

    // Valid execution-point option + explicit non-phasing casualty selection succeed
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealAssignment",
        chosenOptionIdByEventId: { ge_dynamic_choice_and_casualty: "opt_l1b" },
        chosenUnitIdsByEventId: { ge_dynamic_choice_and_casualty: ["u_heg_b"] },
      }).valid,
      true,
    );
    const revealed = applyGalacticAction(state, {
      kind: "galactic.revealAssignment",
      chosenOptionIdByEventId: { ge_dynamic_choice_and_casualty: "opt_l1b" },
      chosenUnitIdsByEventId: { ge_dynamic_choice_and_casualty: ["u_heg_b"] },
    }).state;
    assert.equal(revealed.planets["p_05"]?.loyalty, -1);
    assert.equal(revealed.units["u_heg_a"]?.status, "on_map");
    assert.equal(revealed.units["u_heg_b"]?.status, "eliminated");

    // Also verify resolveGalacticEventStage accepts chosenUnitIdsByEventId for immediate events
    // (Stage 1 resolves with activeRole "hegemony", so enemy units are Insurgent.)
    const immCasualtyEvent = {
      ...dynamicEvent,
      id: "ge_imm_casualty",
      targetPhase: "galactic_event",
      duration: "immediate" as const,
      effects: [dynamicEvent.effects[2]!],
    };
    const immState = {
      ...state,
      stage: "galactic_event" as const,
      units: {
        u_ins_a: {
          id: "u_ins_a",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_ins_b: {
          id: "u_ins_b",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
      galacticEvents: {
        ...state.galacticEvents,
        catalog: { ...state.galacticEvents.catalog, ge_imm_casualty: immCasualtyEvent },
        activeEvents: [],
        drawPile: ["ge_imm_casualty"],
      },
    };
    assert.throws(() => resolveGalacticEventStage(immState));
    const immResolved = resolveGalacticEventStage(immState, {
      chosenUnitIdsByEventId: { ge_imm_casualty: ["u_ins_b"] },
    }).state;
    assert.equal(immResolved.units["u_ins_a"]?.status, "on_map");
    assert.equal(immResolved.units["u_ins_b"]?.status, "eliminated");
  });

  it("enforces Hegemony-first acting-role order during purchase and PDB posture sub-stages", () => {
    let state = createGalacticTestState({ stage: "galactic_event", setupStage: "complete", turn: 1 });
    state = resolveGalacticEventStage(state).state;
    state = applyGalacticAction(state, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;
    assert.equal(state.resourceAdminSubStage, "purchase");
    assert.equal(buildGalacticPrompt(state, "p-order-buy")?.role, "hegemony");

    // Insurgent cannot purchase before Hegemony
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.purchaseUnits",
        role: "insurgent",
        purchases: [],
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(state, {
        kind: "galactic.purchaseUnits",
        role: "insurgent",
        purchases: [],
      }),
    );

    // Hegemony completes first, then Insurgent advances to pdb_posture
    state = applyGalacticAction(state, {
      kind: "galactic.purchaseUnits",
      role: "hegemony",
      purchases: [],
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.purchaseUnits",
      role: "insurgent",
      purchases: [],
    }).state;
    assert.equal(state.resourceAdminSubStage, "pdb_posture");
    assert.equal(buildGalacticPrompt(state, "p-order-pdb")?.role, "hegemony");

    // Insurgent cannot adjust PDB posture before Hegemony
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [],
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(state, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [],
      }),
    );

    state = applyGalacticAction(state, {
      kind: "galactic.adjustPdbPosture",
      role: "hegemony",
      adjustments: [],
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.adjustPdbPosture",
      role: "insurgent",
      adjustments: [],
    }).state;
    assert.equal(state.resourceAdminSubStage, "done");
  });

  it("applies movement-targeted Galactic Events at most once per Player Turn stage", () => {
    const moveShiftEvent = {
      id: "ge_move_shift",
      name: "Transit Disruption",
      targetPhase: "movement",
      visibility: "public" as const,
      duration: "until_game_turn_end" as const,
      effects: [
        {
          kind: "shift_loyalty" as const,
          delta: 1,
          direction: "toward_insurgent" as const,
          allowTriggerRebellion: false,
        },
      ],
    };
    const base = createGalacticTestState({
      turn: 2,
      stage: "strategic_assignment",
      setupStage: "complete",
    });
    const activeState = {
      ...base,
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, loyalty: 0 as const },
      },
      galacticEvents: {
        ...base.galacticEvents,
        catalog: { ...base.galacticEvents.catalog, ge_move_shift: moveShiftEvent },
        activeEvents: [
          {
            eventId: "ge_move_shift",
            name: "Transit Disruption",
            duration: "until_game_turn_end" as const,
            drawnOnTurn: 2,
            targetPhase: "movement",
          },
        ],
      },
    };

    // Entering PT1 shifts loyalty 0 -> -1 once; advancing subPhase to "movement" must not double-fire
    let s = applyGalacticAction(activeState, { kind: "galactic.revealAssignment" }).state;
    assert.equal(s.planets["p_05"]?.loyalty, -1);
    s = advanceGalacticSubPhase(s, "movement").state;
    assert.equal(s.planets["p_05"]?.loyalty, -1);

    // Entering PT2 shifts once more (-1 -> -2); advancing PT2 subPhase to "movement" must not double-fire
    s = {
      ...s,
      planets: {
        ...s.planets,
        p_05: { ...s.planets["p_05"]!, loyalty: 0 as const },
      },
    };
    s = finishInsurgentPlayerTurn(s).state;
    assert.equal(s.stage, "pt2_hegemony");
    assert.equal(s.planets["p_05"]?.loyalty, -1);
    s = advanceGalacticSubPhase(s, "movement").state;
    assert.equal(s.planets["p_05"]?.loyalty, -1);
  });

  it("dispatches non-immediate active Galactic Events targeting galactic_event on draw turn and subsequent turns", () => {
    const base = createGalacticTestState({
      turn: 1,
      stage: "galactic_event",
      setupStage: "complete",
    });
    const permEvent = {
      id: "ge_stage1_perm",
      name: "Permanent Unrest Broadcast",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "permanent" as const,
      effects: [
        {
          kind: "shift_loyalty" as const,
          delta: 1,
          direction: "toward_insurgent" as const,
          allowTriggerRebellion: false,
        },
      ],
    };
    const turnEvent = {
      id: "ge_stage1_turn",
      name: "Temporary Signal Boost",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "until_game_turn_end" as const,
      effects: [
        {
          kind: "shift_loyalty" as const,
          delta: 1,
          direction: "toward_insurgent" as const,
          allowTriggerRebellion: false,
        },
      ],
    };
    let s: typeof base = {
      ...base,
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, loyalty: 2 as const },
      },
      galacticEvents: {
        ...base.galacticEvents,
        catalog: {
          ...base.galacticEvents.catalog,
          ge_stage1_perm: permEvent,
          ge_stage1_turn: turnEvent,
        },
        drawPile: ["ge_stage1_perm", "ge_stage1_turn"],
      },
    };

    // Turn 1: Permanent event targeting galactic_event fires once during Stage 1 (2 -> 1), not twice in resource_administration
    s = resolveGalacticEventStage(s).state;
    assert.equal(s.stage, "resource_administration");
    assert.equal(s.planets["p_05"]?.loyalty, 1);
    assert.equal(s.galacticEvents.activeEvents.some((e) => e.eventId === "ge_stage1_perm"), true);

    // Advance Turn 1 -> Turn 2
    s = applyGalacticAction(s, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;
    s = finishResourceAdministrationStage(completeResourceAdministration(s)).state;
    s = applyGalacticAction(s, { kind: "galactic.revealAssignment" }).state;
    s = finishInsurgentPlayerTurn(s).state;
    s = runHegemonyCheckpoint(s).state;
    s = finishInsurgentPlayerTurn(s).state;
    s = runHegemonyCheckpoint(s).state;
    assert.equal(s.turn, 2);

    // Turn 2: Draws until_game_turn_end event targeting galactic_event; BOTH permanent + until_game_turn_end fire once (1 -> -1)
    s = resolveGalacticEventStage(s).state;
    assert.equal(s.planets["p_05"]?.loyalty, -1);

    // Reset p_05 loyalty to 2 and advance Turn 2 -> Turn 3 (ge_stage1_turn expires at PT4)
    s = {
      ...s,
      planets: {
        ...s.planets,
        p_05: { ...s.planets["p_05"]!, loyalty: 2 as const },
      },
    };
    s = applyGalacticAction(s, {
      kind: "galactic.declareTaxation",
      provinceId: "prov_1",
      ratesByPlanetId: {},
    }).state;
    s = applyGalacticAction(s, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_01", "p_02", "p_03"],
    }).state;
    s = finishResourceAdministrationStage(completeResourceAdministration(s)).state;
    s = applyGalacticAction(s, { kind: "galactic.revealAssignment" }).state;
    s = finishInsurgentPlayerTurn(s).state;
    s = runHegemonyCheckpoint(s).state;
    s = finishInsurgentPlayerTurn(s).state;
    s = runHegemonyCheckpoint(s).state;
    assert.equal(s.turn, 3);
    assert.equal(s.galacticEvents.activeEvents.some((e) => e.eventId === "ge_stage1_turn"), false);
    assert.equal(s.galacticEvents.activeEvents.some((e) => e.eventId === "ge_stage1_perm"), true);

    // Turn 3: Only retained permanent event fires once (2 -> 1)
    s = resolveGalacticEventStage(s).state;
    assert.equal(s.planets["p_05"]?.loyalty, 1);
  });

  it("enforces destination stacking limits on unit purchases and setup deployments", () => {
    const base = createGalacticTestState({
      turn: 2,
      stage: "resource_administration",
      setupStage: "complete",
      hegemonyResources: 50,
    });
    const purchaseState = {
      ...base,
      activeRole: "hegemony" as const,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "purchase" as const,
      purchaseCompletedByRole: { hegemony: false, insurgent: false },
    };

    // Purchasing 3 heg_vet into empty size-2 env_p_05 is rejected without charging resources
    assert.equal(
      validateGalacticAction(purchaseState, {
        kind: "galactic.purchaseUnits",
        role: "hegemony",
        purchases: [
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
        ],
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(purchaseState, {
        kind: "galactic.purchaseUnits",
        role: "hegemony",
        purchases: [
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
        ],
      }),
    );
    assert.equal(purchaseState.resources.hegemony, 50);

    // Purchasing 1 heg_vet into full size-2 env_p_05 is rejected
    const fullState = {
      ...purchaseState,
      units: {
        u_h1: {
          id: "u_h1",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_h2: {
          id: "u_h2",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    assert.equal(
      validateGalacticAction(fullState, {
        kind: "galactic.purchaseUnits",
        role: "hegemony",
        purchases: [{ unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" }],
      }).valid,
      false,
    );

    // Purchasing 1 heg_vet into size-2 env_p_05 with 1 existing occupant succeeds
    const oneOccState = {
      ...purchaseState,
      units: { u_h1: fullState.units.u_h1 },
    };
    const bought = applyGalacticAction(oneOccState, {
      kind: "galactic.purchaseUnits",
      role: "hegemony",
      purchases: [{ unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" }],
    }).state;
    assert.equal(
      Object.values(bought.units).filter((u) => u.status === "on_map" && u.environId === "env_p_05")
        .length,
      2,
    );

    // setupDeploy rejects placing 3 units into size-2 env_p_05
    const setupState = createGalacticTestState({
      stage: "setup",
      setupStage: "setup_deploy_hegemony",
    });
    assert.equal(
      validateGalacticAction(setupState, {
        kind: "galactic.setupDeploy",
        role: "hegemony",
        unitPlacements: [
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
          { unitTemplateId: "heg_vet", planetId: "p_05", environId: "env_p_05" },
        ],
        operativePlacements: [],
      }).valid,
      false,
    );
  });

  it("establishes Level 2 PDB upkeep obligation on upgrade so upgraded bases cannot bypass compulsory maintenance", () => {
    // 1. Exact Codex repro: upgrading p_05 (pdbLevel: 1, pdbUpkeepCost: 0) via adjustPdbPosture
    const base = {
      ...createGalacticTestState({
        turn: 1,
        stage: "resource_administration",
        setupStage: "complete",
        hegemonyResources: 20,
      }),
      activeRole: "hegemony" as const,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "pdb_posture" as const,
      pdbPostureCompletedByRole: { hegemony: false, insurgent: false },
    };
    const upgraded = applyGalacticAction(base, {
      kind: "galactic.adjustPdbPosture",
      role: "hegemony",
      adjustments: [{ planetId: "p_05", action: "upgrade_level" }],
    }).state;
    assert.equal(upgraded.planets["p_05"]?.pdbLevel, 2);
    assert.equal(upgraded.planets["p_05"]?.pdbUpkeepCost, DEFAULT_LEVEL2_PDB_UPKEEP_COST);
    assert.equal(isPlanetEligibleForHegemonyPdbUpkeep(upgraded.planets["p_05"]!), true);

    // Next turn compulsory upkeep: skipping payment downgrades p_05 back to Level 1
    const nextUpkeepState = {
      ...upgraded,
      turn: 2,
      stage: "resource_administration" as const,
      resourceAdminSubStage: "upkeep" as const,
      upkeepCompletedThisTurn: false,
    };
    const unpaidRes = applyGalacticAction(nextUpkeepState, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: [],
    });
    assert.equal(unpaidRes.state.planets["p_05"]?.pdbLevel, 1);
    assert.deepEqual(unpaidRes.beats[0]?.detail["droppedPdbPlanetIds"], ["p_01", "p_02", "p_03", "p_05"]);

    // Paying upkeep for p_05 deducts DEFAULT_LEVEL2_PDB_UPKEEP_COST (2) and keeps Level 2
    const resourcesBefore = nextUpkeepState.resources.hegemony;
    const paidRes = applyGalacticAction(nextUpkeepState, {
      kind: "galactic.payUpkeep",
      paidUnitIds: [],
      paidPdbPlanetIds: ["p_05"],
    });
    assert.equal(paidRes.state.planets["p_05"]?.pdbLevel, 2);
    assert.equal(
      paidRes.state.resources.hegemony,
      resourcesBefore - DEFAULT_LEVEL2_PDB_UPKEEP_COST,
    );

    // 2. Permanent modify_pdb_level upgrade sets default upkeep when 0, preserves custom positive upkeep
    const customUpkeepState = {
      ...base,
      planets: {
        ...base.planets,
        p_06: {
          ...base.planets["p_06"]!,
          pdbLevel: 1 as const,
          pdbUpkeepCost: 3,
        },
      },
    };
    const upgradeEvent = (planetId: string) => ({
      id: `ge_pdb_${planetId}`,
      name: "Fortification Drive",
      targetPhase: "galactic_event" as const,
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "modify_pdb_level" as const,
          owner: "actor" as const,
          delta: 1,
        },
      ],
    });
    const afterDefaultUpgrade = executeGalacticEventEffects(
      customUpkeepState,
      upgradeEvent("p_05"),
      { planetId: "p_05", actorRole: "hegemony" },
    ).state;
    assert.equal(afterDefaultUpgrade.planets["p_05"]?.pdbLevel, 2);
    assert.equal(afterDefaultUpgrade.planets["p_05"]?.pdbUpkeepCost, DEFAULT_LEVEL2_PDB_UPKEEP_COST);

    const afterCustomUpgrade = executeGalacticEventEffects(
      customUpkeepState,
      upgradeEvent("p_06"),
      { planetId: "p_06", actorRole: "hegemony" },
    ).state;
    assert.equal(afterCustomUpgrade.planets["p_06"]?.pdbLevel, 2);
    assert.equal(afterCustomUpgrade.planets["p_06"]?.pdbUpkeepCost, 3);
  });

  it("forwards chosenPossessionIdsByEventId through Galactic Event FSM entry points", () => {
    const loseOneEvent = (id: string, targetPhase: string, duration: "immediate" | "until_game_turn_end") => ({
      id,
      name: "Asset Seizure",
      targetPhase,
      visibility: "public" as const,
      duration,
      effects: [
        {
          kind: "lose_possession" as const,
          target: "mission_group" as const,
          count: 1,
          chooser: "phasing" as const,
          disposal: "return_to_deck" as const,
        },
      ],
    });
    const base = createGalacticTestState({
      turn: 2,
      stage: "galactic_event",
      setupStage: "complete",
    });
    const withPossessions = {
      ...base,
      activeRole: "hegemony" as const,
      possessions: {
        pos_01: { id: "pos_01", zone: "owned" as const, ownerOperativeId: "op_heg_1" },
        pos_02: { id: "pos_02", zone: "owned" as const, ownerOperativeId: "op_heg_1" },
        pos_03: { id: "pos_03", zone: "deck" as const, ownerOperativeId: null },
      },
      galacticEvents: {
        ...base.galacticEvents,
        catalog: {
          ...base.galacticEvents.catalog,
          ge_lose_imm: loseOneEvent("ge_lose_imm", "galactic_event", "immediate"),
          ge_lose_pt1: loseOneEvent("ge_lose_pt1", "pt1_insurgent", "until_game_turn_end"),
          ge_lose_chk: loseOneEvent("ge_lose_chk", "mid_turn_checkpoint", "until_game_turn_end"),
        },
        drawPile: ["ge_lose_imm"],
      },
    };

    // Exact Codex repro (5067598268): missing possession selection throws; supplying it resolves cleanly
    assert.throws(() => resolveGalacticEventStage(withPossessions));
    const afterEvent = resolveGalacticEventStage(withPossessions, {
      chosenPossessionIdsByEventId: { ge_lose_imm: ["pos_02"] },
    }).state;
    assert.equal(afterEvent.possessions!["pos_02"]?.zone, "deck");
    assert.equal(afterEvent.possessions!["pos_01"]?.zone, "owned");

    // revealAssignment validates & forwards chosenPossessionIdsByEventId for active PT1 events
    const assignState = {
      ...withPossessions,
      stage: "strategic_assignment" as const,
      activeRole: "hegemony" as const,
      possessions: {
        pos_01: { id: "pos_01", zone: "owned" as const, ownerOperativeId: "op_ins_1" },
        pos_02: { id: "pos_02", zone: "owned" as const, ownerOperativeId: "op_ins_1" },
      },
      galacticEvents: {
        ...withPossessions.galacticEvents,
        drawPile: [],
        activeEvents: [
          {
            eventId: "ge_lose_pt1",
            name: "Asset Seizure",
            duration: "until_game_turn_end" as const,
            drawnOnTurn: 2,
            targetPhase: "pt1_insurgent",
          },
        ],
      },
    };
    assert.equal(
      validateGalacticAction(assignState, { kind: "galactic.revealAssignment" }).valid,
      false,
    );
    const afterReveal = applyGalacticAction(assignState, {
      kind: "galactic.revealAssignment",
      chosenPossessionIdsByEventId: { ge_lose_pt1: ["pos_01"] },
    }).state;
    assert.equal(afterReveal.possessions!["pos_01"]?.zone, "deck");
    assert.equal(afterReveal.possessions!["pos_02"]?.zone, "owned");

    // runHegemonyCheckpoint forwards chosenPossessionIdsByEventId
    const chkState = {
      ...withPossessions,
      stage: "pt2_hegemony" as const,
      activeRole: "hegemony" as const,
      galacticEvents: {
        ...withPossessions.galacticEvents,
        drawPile: [],
        activeEvents: [
          {
            eventId: "ge_lose_chk",
            name: "Asset Seizure",
            duration: "until_game_turn_end" as const,
            drawnOnTurn: 2,
            targetPhase: "mid_turn_checkpoint",
          },
        ],
      },
    };
    assert.throws(() => runHegemonyCheckpoint(chkState));
    const afterChk = runHegemonyCheckpoint(chkState, {
      chosenPossessionIdsByEventId: { ge_lose_chk: ["pos_02"] },
    }).state;
    assert.equal(afterChk.possessions!["pos_02"]?.zone, "deck");
    assert.equal(afterChk.possessions!["pos_01"]?.zone, "owned");
  });

  it("allows Note 2 odd-turn PDB restore_down on rebellious planets without Hegemony military", () => {
    const base = {
      ...createGalacticTestState({
        turn: 3,
        stage: "resource_administration",
        setupStage: "complete",
      }),
      activeRole: "insurgent" as const,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "pdb_posture" as const,
      pdbPostureCompletedByRole: { hegemony: true, insurgent: false },
    };
    const rebState = {
      ...base,
      planets: {
        ...base.planets,
        p_18: {
          ...base.planets["p_18"]!,
          controlState: "rebellion" as const,
          pdbStatus: "down" as const,
          actualController: "neither" as const,
        },
      },
    };

    // Exact Codex repro (5067598276): odd turn + rebellion + down + zero Hegemony military allows restore_down
    assert.equal(
      validateGalacticAction(rebState, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [{ planetId: "p_18", action: "restore_down" }],
      }).valid,
      true,
    );
    const restored = applyGalacticAction(rebState, {
      kind: "galactic.adjustPdbPosture",
      role: "insurgent",
      adjustments: [{ planetId: "p_18", action: "restore_down" }],
    }).state;
    assert.equal(restored.planets["p_18"]?.pdbStatus, "up");
    const afterCheckpoint = runHegemonyCheckpoint({ ...restored, stage: "pt2_hegemony" }).state;
    assert.equal(afterCheckpoint.planets["p_18"]?.controlState, "insurgent_controlled");

    // Rejected on even turn
    assert.equal(
      validateGalacticAction(
        { ...rebState, turn: 2 },
        {
          kind: "galactic.adjustPdbPosture",
          role: "insurgent",
          adjustments: [{ planetId: "p_18", action: "restore_down" }],
        },
      ).valid,
      false,
    );

    // Rejected when Hegemony military is present on p_18
    const occupiedState = {
      ...rebState,
      units: {
        u_heg_occ: {
          id: "u_heg_occ",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    assert.equal(
      validateGalacticAction(occupiedState, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [{ planetId: "p_18", action: "restore_down" }],
      }).valid,
      false,
    );

    // Rejected for upgrade_level or set_down on the rebellious planet (Note 2 applies strictly to restore_down)
    assert.equal(
      validateGalacticAction(rebState, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [{ planetId: "p_18", action: "upgrade_level" }],
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(rebState, {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [{ planetId: "p_18", action: "set_down" }],
      }).valid,
      false,
    );
  });
});
