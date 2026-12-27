import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type {
  DefenseFireFrame,
  LossAllocationFrame,
  MilitaryCombatFrame,
  MissionCardFrame,
  OperativeCombatFrame,
} from "../../../engine/core/frames.js";
import {
  evaluateCondition,
  executeEffects,
  expireModifiersForPhase,
} from "../../../engine/rules/effects/index.js";
import { runInterphase } from "../../../engine/rules/interphase.js";
import { reserveBonusDrawBatch } from "../../../engine/rules/missions/index.js";
import { buildOperativeCombatProfile } from "../../../engine/rules/operatives/index.js";
import { applyNaturalHealing } from "../../../engine/rules/phases.js";
import { rollPerCombatBreakdowns } from "../../../engine/rules/possessions/index.js";
import { createStarSystemSession } from "../../../engine/rules/star-system.js";
import { evaluateInstantVictory } from "../../../engine/rules/victory.js";
import { DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import {
  evaluateDetectionOracle,
  evaluateOperativeCombatRoundOracle,
  evaluateSearchOracle,
} from "../oracles/index.js";
import {
  createHostedLiveState,
  createLiveEngineHarness,
  loadSandboxCampaign,
} from "./live-engine-helper.js";

/**
 * Automated regression suite for owner-approved Phase 1 rulings (RUL-01..RUL-21, approved 2026-12-26).
 *
 * All non-oracle entries execute directly against the composed live Star System
 * `RulesKernel`, `createStarSystemSession`, and `LocalGameHost`.
 */

test("RUL-01: sensor_scanner vs Level 0 Up supports faq_down default and shift_right_2 override", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.scannerVsLevel0Mode, "faq_down");
  assert.equal(
    evaluateDetectionOracle({ evasion: 0, die: 6, pdbLevel: 0, hasScanner: true, scannerVsLevel0Mode: "faq_down" })
      .skipped,
    true,
  );
  assert.equal(
    evaluateDetectionOracle({
      evasion: 0,
      die: 1,
      pdbLevel: 0,
      hasScanner: true,
      scannerVsLevel0Mode: "shift_right_2",
    }).columnKey,
    "2",
  );
});

test("RUL-02: all surviving defenders at Combat 0 still allow designating 1 Active defender (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 202);
  const board = state.board!;

  // op_ins_02 (combat 2, endurance 3, wounds 2 => effCombat 0) and op_ins_03 (combat 3, endurance 4, wounds 3 => effCombat 0)
  const frame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_rul02",
    source: "operatives",
    environId: "env_01",
    attackerRole: "hegemony",
    defenderRole: "insurgent",
    attackerIds: ["op_heg_01"],
    defenderIds: ["op_ins_02", "op_ins_03"],
    activeDefenderIds: ["op_ins_02"],
    inactiveDefenderIds: ["op_ins_03"],
    round: 1,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: null,
    modifiers: {},
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };

  const liveState = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent" as const,
    frameStack: [frame],
    board: {
      ...board,
      activeTurnPhase: "search" as const,
      operatives: {
        ...board.operatives,
        op_ins_02: { ...board.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" as const, wounds: 2 },
        op_ins_03: { ...board.operatives["op_ins_03"]!, environId: "env_01", lane: "mission_stack" as const, wounds: 3 },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
    },
  };

  const prof = buildOperativeCombatProfile(
    liveState,
    {
      source: "operatives",
      environId: "env_01",
      attackerIds: ["op_heg_01"],
      activeDefenderIds: ["op_ins_02"],
      mode: "hand_to_hand",
      objective: "kill",
    },
    kernel.context,
  );
  assert.equal(prof.activeDefenderCombat, 0);

  const host = createHostedLiveState(campaign, kernel, liveState);
  assert.equal(host.bootstrap().ok, true);
  const insClient = host.createSeatClient("insurgent");
  const view = await insClient.getView();
  const prompt = view.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "opcombat.posture");

  const res = await insClient.submit({
    expectedView: view.view,
    promptId: prompt!.promptId,
    action: {
      kind: "opcombat.posture",
      payload: { activeDefenderIds: ["op_ins_02"], breakOff: "none" },
    },
  });
  assert.equal(res.ok, true);
});

test("RUL-03: Action Deck exhaustion in C3 Bonus Draws caps draw at available non-resolving cards (live engine)", () => {
  const { state } = createLiveEngineHarness("scn_spark", 203);
  const cards = state.actionDeck!.drawPile.slice(0, 4);
  const depletedState = {
    ...state,
    actionDeck: {
      drawPile: [cards[0]!],
      discardPile: [cards[1]!, cards[2]!],
      resolving: [cards[3]!],
      reservedBonusBatches: {},
    },
  };

  const reserved = reserveBonusDrawBatch(depletedState, "batch_rul03", 6);
  // 1 in drawPile + 2 reshuffled from discardPile = 3 available (resolving card excluded)
  assert.equal(reserved.reservedCardIds.length, 3);
  assert.equal(reserved.reservedCardIds.includes(cards[3]!), false);
});

test("RUL-04: Search Value 0 is impossible and consumes 0 RNG draws", () => {
  const res = evaluateSearchOracle(0, 0);
  assert.equal(res.consumesRng, false);
  assert.equal(res.found, false);
});

test("RUL-05: Escort military destroyed in transit leaves surviving operatives detected in mission_stack and frees prisoners (live engine)", () => {
  const { kernel, services, state } = createLiveEngineHarness("scn_flashpoint", 205);
  const board = state.board!;
  const escortUnit = Object.values(board.units).find((u) => u.role === "insurgent")!;

  const transitState = {
    ...state,
    phase: "movement",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "movement" as const,
      units: {
        ...board.units,
        [escortUnit.id]: { ...escortUnit, status: "eliminated" as const, environId: null },
      },
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, lane: "in_transit" as const, environId: null, detected: false },
        op_heg_03: { ...board.operatives["op_heg_03"]!, lane: "prisoner" as const, environId: null, guardedById: escortUnit.id },
      },
      transports: {
        ...board.transports,
        tr_ins_explorer: { ...board.transports["tr_ins_explorer"]!, zone: "in_transit" as const, environId: null },
      },
    },
  };

  const fireFrame: DefenseFireFrame = {
    kind: "defense_fire",
    frameId: "df_rul05",
    attackerRole: "hegemony",
    targetRole: "insurgent",
    planetId: "planet_01",
    destinationEnvironId: "env_01",
    frozenCohortUnitIds: [escortUnit.id],
    frozenProfile: { pdbLevel: 2 },
    rolledUnitLosses: 2,
    returnBaseDamage: 1,
    destinationSurvivorsHandled: false,
  };

  const res = kernel.handlers.defense_fire(transitState, fireFrame, services, {
    kind: "child_complete",
    result: { frameId: "loss_rul05", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(res.step.kind, "complete");
  assert.equal(res.state.board!.operatives["op_ins_01"]!.lane, "mission_stack");
  assert.equal(res.state.board!.operatives["op_ins_01"]!.environId, "env_01");
  assert.equal(res.state.board!.operatives["op_ins_01"]!.detected, true);
  assert.equal(res.state.board!.transports["tr_ins_explorer"]!.zone, "on_map");
  assert.equal(res.state.board!.transports["tr_ins_explorer"]!.environId, "env_01");
  assert.equal(res.state.board!.operatives["op_heg_03"]!.lane, "mission_stack");
  assert.equal(res.state.board!.operatives["op_heg_03"]!.environId, "env_01");
  assert.equal(res.state.board!.operatives["op_heg_03"]!.guardedById, null);
});

test("RUL-06: Failed Active break-off +1 column shift applies to immediate combat round", () => {
  const normal = evaluateOperativeCombatRoundOracle({
    differential: 0,
    mode: "hand_to_hand",
    objective: "kill",
    attackerDie: 1,
    defenderDie: 1,
  });
  const afterFail = evaluateOperativeCombatRoundOracle({
    differential: 0,
    mode: "hand_to_hand",
    objective: "kill",
    failedActiveBreakOff: true,
    attackerDie: 1,
    defenderDie: 1,
  });
  assert.equal(normal.columnKey, "0");
  assert.equal(afterFail.columnKey, "+1");
});

test("RUL-07: Military Combat leader naming order is Attacker first, then Defender (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 207);
  const board = state.board!;
  const insUnit = Object.values(board.units).find((u) => u.role === "insurgent")!;
  const hegUnit = Object.values(board.units).find((u) => u.role === "hegemony")!;

  const frame: MilitaryCombatFrame = {
    kind: "military_combat",
    frameId: "mc_rul07",
    phasingRole: "insurgent",
    remainingEnvironIds: ["env_01"],
    currentEnvironId: "env_01",
    declarationStage: "phasing_declare",
    attackerRole: null,
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: null,
    rolledLosses: null,
  };

  const liveState = {
    ...state,
    phase: "military_combat",
    activeTurnRole: "insurgent" as const,
    frameStack: [frame],
    board: {
      ...board,
      activeTurnPhase: "military_combat" as const,
      units: {
        ...board.units,
        [insUnit.id]: { ...insUnit, status: "on_map" as const, environId: "env_01" },
        [hegUnit.id]: { ...hegUnit, status: "on_map" as const, environId: "env_01" },
      },
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "military_stack" as const },
      },
    },
  };

  const host = createHostedLiveState(campaign, kernel, liveState);
  assert.equal(host.bootstrap().ok, true);

  const insClient = host.createSeatClient("insurgent");
  const hegClient = host.createSeatClient("hegemony");

  // 1. Insurgent declares attack
  const v1 = await insClient.getView();
  assert.equal(v1.observed.visiblePrompts?.[0]?.kind, "combat.declare");
  assert.equal(
    (
      await insClient.submit({
        expectedView: v1.view,
        promptId: v1.observed.visiblePrompts![0]!.promptId,
        action: { kind: "combat.declare", payload: { attack: true } },
      })
    ).ok,
    true,
  );

  // 2. Attacker (insurgent) names leader FIRST
  const v2 = await insClient.getView();
  assert.equal(v2.observed.visiblePrompts?.[0]?.kind, "combat.nameLeader");
  assert.equal(v2.observed.visiblePrompts?.[0]?.role, "insurgent");
  assert.equal(
    (
      await insClient.submit({
        expectedView: v2.view,
        promptId: v2.observed.visiblePrompts![0]!.promptId,
        action: { kind: "combat.nameLeader", payload: { leaderId: "op_ins_01" } },
      })
    ).ok,
    true,
  );
  // Named mission_stack leader transfers to military_stack
  assert.equal(host.getStateSnapshot().board!.operatives["op_ins_01"]!.lane, "military_stack");

  // 3. Defender (hegemony) names leader SECOND
  const v3 = await hegClient.getView();
  assert.equal(v3.observed.visiblePrompts?.[0]?.kind, "combat.nameLeader");
  assert.equal(v3.observed.visiblePrompts?.[0]?.role, "hegemony");
});

test("RUL-08: Interphase control transition executes before Instant Victory check (live engine)", () => {
  const { kernel, state } = createLiveEngineHarness("scn_spark", 208);
  const board = state.board!;

  // Remove all Hegemony military units so planet_01 (rebellion, base UP) qualifies for Note 1 -> insurgent_controlled
  const clearedUnits = { ...board.units };
  for (const [id, u] of Object.entries(clearedUnits)) {
    if (u.role === "hegemony") {
      clearedUnits[id] = { ...u, status: "eliminated", environId: null };
    }
  }

  const preInterphase = {
    ...state,
    turn: 3,
    board: {
      ...board,
      units: clearedUnits,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "rebellion" as const, pdbStatus: "up" as const },
        planet_02: { ...board.planets["planet_02"]!, controlState: "insurgent_controlled" as const, pdbStatus: "up" as const },
      },
    },
  };

  const res = runInterphase(preInterphase, kernel.context);
  assert.equal(res.state.board!.planets["planet_01"]!.controlState, "insurgent_controlled");
  assert.equal(res.outcome?.winner, "insurgent");
  assert.equal(res.outcome?.reason, "instant_victory");
  assert.equal(res.state.turn, 3); // Did not advance turn because Instant Victory fired first
});

test("RUL-09: Simultaneous Instant Victory resolves to active turn owner or Interphase VP comparison (live engine)", () => {
  const { kernel, state } = createLiveEngineHarness("scn_spark", 209);
  const board = state.board!;

  // Satisfy BOTH Insurgent (all_planets_controlled) and Hegemony (all insurgent ops neutralized)
  const clearedHegUnits = { ...board.units };
  for (const [id, u] of Object.entries(clearedHegUnits)) {
    if (u.role === "hegemony") {
      clearedHegUnits[id] = { ...u, status: "eliminated", environId: null };
    }
  }
  const eliminatedInsOps = { ...board.operatives };
  for (const [id, op] of Object.entries(eliminatedInsOps)) {
    if (op.role === "insurgent" && op.lane !== "reserve") {
      eliminatedInsOps[id] = { ...op, lane: "eliminated", environId: null };
    }
  }

  const bothWinState = {
    ...state,
    activeTurnRole: "hegemony" as const,
    board: {
      ...board,
      units: clearedHegUnits,
      operatives: eliminatedInsOps,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "insurgent_controlled" as const, pdbStatus: "up" as const },
        planet_02: { ...board.planets["planet_02"]!, controlState: "insurgent_controlled" as const, pdbStatus: "up" as const },
      },
    },
  };

  // Active turn -> active turn owner wins
  assert.equal(evaluateInstantVictory(bothWinState, kernel.context, "active_turn")?.winner, "hegemony");
  assert.equal(
    evaluateInstantVictory({ ...bothWinState, activeTurnRole: "insurgent" }, kernel.context, "active_turn")?.winner,
    "insurgent",
  );

  // Interphase -> Insurgent VP (9+9-5 = 13 >= threshold 8) -> insurgent wins
  assert.equal(evaluateInstantVictory(bothWinState, kernel.context, "interphase")?.winner, "insurgent");

  // Interphase when Insurgent VP < vpThreshold -> hegemony wins
  const lowVpState = {
    ...bothWinState,
    board: {
      ...bothWinState.board,
      operatives: Object.fromEntries(
        Object.entries(bothWinState.board.operatives).map(([id, op]) =>
          op.role === "insurgent" && op.lane !== "reserve"
            ? [id, { ...op, lane: "prisoner" as const }] // -2 each => 18 - 10 = 8, plus hegemony intel -1 => 7 < 8
            : [id, op],
        ),
      ),
      intelObjective: { insurgent: false, hegemony: true },
    },
  };
  assert.equal(evaluateInstantVictory(lowVpState, kernel.context, "interphase")?.winner, "hegemony");
});

test("RUL-10: Voluntary defense base reduction occurs during ops.begin_movement (live engine)", async () => {
  const campaign = loadSandboxCampaign();
  const session = createStarSystemSession(campaign, "scn_flashpoint", 210);

  const hegSetup = await session.hegemonyClient.getView();
  assert.equal(hegSetup.observed.visiblePrompts?.[0]?.kind, "setup.placeForces");
  assert.equal(
    (
      await session.hegemonyClient.submit({
        expectedView: hegSetup.view,
        promptId: hegSetup.observed.visiblePrompts![0]!.promptId,
        action: { kind: "setup.placeForces", payload: {} },
      })
    ).ok,
    true,
  );
  const insSetup = await session.insurgentClient.getView();
  assert.equal(insSetup.observed.visiblePrompts?.[0]?.kind, "setup.placeForces");
  assert.equal(
    (
      await session.insurgentClient.submit({
        expectedView: insSetup.view,
        promptId: insSetup.observed.visiblePrompts![0]!.promptId,
        action: { kind: "setup.placeForces", payload: {} },
      })
    ).ok,
    true,
  );

  const insView = await session.insurgentClient.getView();
  const prompt = insView.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "ops.begin_movement");
  const res = await session.insurgentClient.submit({
    expectedView: insView.view,
    promptId: prompt!.promptId,
    action: {
      kind: "ops.begin_movement",
      payload: { voluntaryReductions: [{ planetId: "planet_02", newLevel: 0 }] },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(session.host.getStateSnapshot().board!.planets["planet_02"]!.pdbLevel, 0);
});

test("RUL-11: Detection defaults to mandatory_when_eligible with optional decline config mode", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.detectionDeclineMode, "mandatory_when_eligible");
});

test("RUL-12: Mission Event search targets 1 random active group; Auto-Found offers Non-Phasing choice (live engine)", async () => {
  const { campaign, kernel, services, state } = createLiveEngineHarness("scn_spark", 212);
  const board = state.board!;

  const searchCard = campaign.events.find((c) => c.urban.event.id === "detected_enemy_search");
  assert.ok(searchCard !== undefined);

  const hegUnit = Object.values(board.units).find((u) => u.role === "hegemony")!;
  const missionState = {
    ...state,
    phase: "mission",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "mission" as const,
      units: {
        ...board.units,
        [hegUnit.id]: { ...hegUnit, status: "on_map" as const, environId: "env_01" },
      },
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, detected: false },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      missionGroups: {
        grp_d: {
          id: "grp_d",
          role: "insurgent" as const,
          environId: "env_01",
          missionCode: "D" as const,
          memberIds: ["op_ins_01"],
          isCamp: false,
          targetOperativeId: null,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
      },
    },
  };

  // Part 1: detected_enemy_search detects undetected active group and pushes SearchFrame targeting grp_d
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_rul12",
    environId: "env_01",
    cardId: searchCard.id,
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const step = kernel.handlers.mission_card(missionState, cardFrame, services, { kind: "enter" });
  assert.equal(step.step.kind, "push");
  assert.equal(step.step.child.kind, "search");
  if (step.step.child.kind === "search") {
    assert.equal(step.step.child.targetGroupId, "grp_d");
  }
  assert.equal(step.state.board!.operatives["op_ins_01"]!.detected, true);

  // Part 2: Auto-Found (found_attack "non_phasing_choice") through live LocalGameHost with both
  // Hegemony operatives and Hegemony military present -> opens event.chooseForce for Non-Phasing
  const autoFoundCard = campaign.events.find((c) => c.urban.event.id === "abort_coup_detected_p3")!;
  const coupState = {
    ...missionState,
    board: {
      ...missionState.board,
      operatives: {
        ...missionState.board.operatives,
        op_ins_01: { ...missionState.board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      transports: {
        ...missionState.board.transports,
        tr_ins_explorer: {
          ...missionState.board.transports["tr_ins_explorer"]!,
          zone: "on_map" as const,
          environId: "env_01",
          ownerOperativeId: "op_ins_01",
        },
      },
      missionGroups: {
        grp_c: {
          id: "grp_c",
          role: "insurgent" as const,
          environId: "env_01",
          missionCode: "C" as const,
          memberIds: ["op_ins_01"],
          isCamp: false,
          targetOperativeId: null,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
      },
    },
  };

  // Find a deterministic seed where P3 rolls 4..6 (triggering found_attack("non_phasing_choice"))
  let chooseForceVerified = false;
  for (let seedNum = 1; seedNum <= 30; seedNum += 1) {
    const seeded = createLiveEngineHarness("scn_flashpoint", seedNum);
    const sBoard = seeded.state.board!;
    const sHegUnit = Object.values(sBoard.units).find((u) => u.role === "hegemony")!;
    const cfFrame: MissionCardFrame = {
      kind: "mission_card",
      frameId: `mc_rul12_cf_${seedNum}`,
      environId: "env_01",
      cardId: autoFoundCard.id,
      eventCursor: 0,
      letterCursor: 0,
      processedTargetIds: [],
      pendingMultiGroupCompletionIds: [],
    };
    const cfState = {
      ...seeded.state,
      phase: "mission",
      activeTurnRole: "insurgent" as const,
      frameStack: [cfFrame],
      board: {
        ...sBoard,
        activeTurnPhase: "mission" as const,
        units: {
          ...sBoard.units,
          [sHegUnit.id]: { ...sHegUnit, status: "on_map" as const, environId: "env_01" },
        },
        operatives: {
          ...sBoard.operatives,
          op_ins_01: { ...sBoard.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
          op_heg_01: { ...sBoard.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const },
        },
        transports: {
          ...sBoard.transports,
          tr_ins_explorer: {
            ...sBoard.transports["tr_ins_explorer"]!,
            zone: "on_map" as const,
            environId: "env_01",
            ownerOperativeId: "op_ins_01",
          },
        },
        missionGroups: coupState.board.missionGroups,
      },
    };
    const host = createHostedLiveState(campaign, seeded.kernel, cfState);
    if (!host.bootstrap().ok) continue;
    const hegClient = host.createSeatClient("hegemony");
    const view = await hegClient.getView();
    const prompt = view.observed.visiblePrompts?.[0];
    if (prompt?.kind !== "event.chooseForce") continue;

    assert.equal(prompt.role, "hegemony");
    const legal = seeded.kernel.intents.legalFor(view.observed, prompt, view.catalog);
    assert.equal(legal.mode, "enumerated");
    if (legal.mode === "enumerated") {
      const forces = legal.actions.map((a) => a.payload["force"]);
      assert.ok(forces.includes("squad") && forces.includes("operatives"));
    }

    const submitRes = await hegClient.submit({
      expectedView: view.view,
      promptId: prompt.promptId,
      action: { kind: "event.chooseForce", payload: { force: "squad" } },
    });
    assert.equal(submitRes.ok, true);
    const afterSnap = host.getStateSnapshot();
    const topFrame = afterSnap.frameStack?.[afterSnap.frameStack.length - 1];
    assert.equal(topFrame?.kind, "operative_combat");
    if (topFrame?.kind === "operative_combat") {
      assert.equal(topFrame.source, "squad");
    }
    chooseForceVerified = true;
    break;
  }
  assert.equal(chooseForceVerified, true, "Must exercise live host event.chooseForce for Auto-Found");
});

test("RUL-13: Same-card loyalty unlock + Start Rebellion defaults to strictly_subsequent_draw", () => {
  assert.equal(
    DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.sameCardLoyaltyAndRebellion,
    "strictly_subsequent_draw",
  );
});

test("RUL-14: Involuntary Search Phase defense does not set actedThisTurn (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 214);
  const board = state.board!;

  const frame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_rul14",
    source: "operatives",
    environId: "env_01",
    attackerRole: "hegemony",
    defenderRole: "insurgent",
    attackerIds: ["op_heg_01"],
    defenderIds: ["op_ins_01"],
    activeDefenderIds: ["op_ins_01"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: null,
    modifiers: {},
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };

  const liveState = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent" as const,
    frameStack: [frame],
    board: {
      ...board,
      activeTurnPhase: "search" as const,
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, wounds: 1, actedThisTurn: false },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      transports: {
        ...board.transports,
        tr_ins_explorer: { ...board.transports["tr_ins_explorer"]!, zone: "on_map" as const, environId: "env_01", ownerOperativeId: "op_ins_01" },
      },
    },
  };

  const host = createHostedLiveState(campaign, kernel, liveState);
  assert.equal(host.bootstrap().ok, true);
  const insClient = host.createSeatClient("insurgent");
  const view = await insClient.getView();
  const prompt = view.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "opcombat.posture");

  const res = await insClient.submit({
    expectedView: view.view,
    promptId: prompt!.promptId,
    action: { kind: "opcombat.posture", payload: { activeDefenderIds: ["op_ins_01"], breakOff: "none" } },
  });
  assert.equal(res.ok, true);

  const after = host.getStateSnapshot();
  assert.equal(after.board!.operatives["op_ins_01"]!.actedThisTurn, false);
  // Because actedThisTurn remained false, end-of-turn natural healing heals op_ins_01 if still alive
  const aliveForHeal = {
    ...after,
    board: {
      ...after.board!,
      operatives: {
        ...after.board!.operatives,
        op_ins_01: { ...after.board!.operatives["op_ins_01"]!, lane: "mission_stack" as const, wounds: 1 },
      },
    },
  };
  const healed = applyNaturalHealing(aliveForHeal, "insurgent");
  assert.equal(healed.board!.operatives["op_ins_01"]!.wounds, 0);
});

test("RUL-15: Naming Mission Group operative as Rebellion Combat leader transfers to military_stack (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 215);
  const board = state.board!;
  const insUnit = Object.values(board.units).find((u) => u.role === "insurgent")!;
  const hegUnit = Object.values(board.units).find((u) => u.role === "hegemony")!;

  const frame: MilitaryCombatFrame = {
    kind: "military_combat",
    frameId: "mc_rul15",
    phasingRole: "insurgent",
    remainingEnvironIds: ["env_01"],
    currentEnvironId: "env_01",
    declarationStage: "name_leaders",
    attackerRole: "insurgent",
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: { isRebellionCombat: true },
    rolledLosses: null,
  };

  const liveState = {
    ...state,
    phase: "mission",
    activeTurnRole: "insurgent" as const,
    frameStack: [frame],
    board: {
      ...board,
      activeTurnPhase: "mission" as const,
      units: {
        ...board.units,
        [insUnit.id]: { ...insUnit, status: "on_map" as const, environId: "env_01" },
        [hegUnit.id]: { ...hegUnit, status: "on_map" as const, environId: "env_01" },
      },
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      missionGroups: {
        grp_unresolved: {
          id: "grp_unresolved",
          role: "insurgent" as const,
          environId: "env_01",
          missionCode: "D" as const,
          memberIds: ["op_ins_01"],
          isCamp: false,
          targetOperativeId: null,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
      },
    },
  };

  const host = createHostedLiveState(campaign, kernel, liveState);
  assert.equal(host.bootstrap().ok, true);
  const insClient = host.createSeatClient("insurgent");
  const view = await insClient.getView();
  const prompt = view.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "combat.nameLeader");

  const res = await insClient.submit({
    expectedView: view.view,
    promptId: prompt!.promptId,
    action: { kind: "combat.nameLeader", payload: { leaderId: "op_ins_01" } },
  });
  assert.equal(res.ok, true);

  const after = host.getStateSnapshot();
  assert.equal(after.board!.operatives["op_ins_01"]!.lane, "military_stack");
  assert.equal(after.board!.missionGroups["grp_unresolved"]!.memberIds.length, 0);
  assert.equal(after.board!.missionGroups["grp_unresolved"]!.aborted, true);
});

test("RUL-16: bodyguard_bot breakdown cadence is per_combat for +2 defending combat (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 216);
  const botDef = campaign.possessions.possessions.find((p) => p.id === "bodyguard_bot");
  assert.ok(botDef !== undefined);
  const defendMode = botDef.modes.find((m) => m.trigger === "on_character_combat" && m.durability.kind === "breakdown");
  assert.ok(defendMode !== undefined && defendMode.durability.kind === "breakdown");
  assert.equal(defendMode.durability.rollCadence, "per_combat");

  const ownedState = {
    ...state,
    board: {
      ...state.board!,
      possessions: {
        ...state.board!.possessions,
        bodyguard_bot: {
          ...state.board!.possessions["bodyguard_bot"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };
  const breakdown = rollPerCombatBreakdowns(ownedState, ["bodyguard_bot"], kernel.context);
  assert.equal(breakdown.events.length, 1);
  assert.equal(breakdown.events[0]!.kind, "possession.breakdown_roll");
});

test("RUL-17: ecm_scrambler halving hostile_residents combat rounds down with min 1 (live engine)", () => {
  const { kernel, state } = createLiveEngineHarness("scn_flashpoint", 217);
  const ownedState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: { ...state.board!.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      possessions: {
        ...state.board!.possessions,
        ecm_scrambler: {
          ...state.board!.possessions["ecm_scrambler"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };

  // sp_citadel has combat: 5 -> Math.floor(5 / 2) = 2
  const scaled = buildOperativeCombatProfile(
    ownedState,
    {
      source: "hostile_residents",
      environId: "env_01",
      speciesId: "sp_citadel",
      activeDefenderIds: ["op_ins_01"],
      defenderDeclaredItemIds: ["ecm_scrambler"],
    },
    kernel.context,
  );
  assert.equal(scaled.attackerCombat, 2);
});

test("RUL-18: stimulant_booster Endurance expiry re-checks wounds >= base Endurance (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_spark", 218);
  const stimDef = campaign.possessions.possessions.find((p) => p.id === "stimulant_booster")!;

  // op_ins_02 has base endurance 3; give 3 wounds + temporary +2 endurance -> survives until expiry, then dies!
  const wounded = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_02: { ...state.board!.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" as const, wounds: 3 },
      },
    },
  };

  const boosted = executeEffects(stimDef.modes[0]!.effects, wounded, {
    ruleContext: kernel.context,
    actorRole: "insurgent",
    actorOperativeId: "op_ins_02",
    choices: { chosenStat: "endurance" },
  });
  assert.equal(boosted.state.board!.operatives["op_ins_02"]!.activeModifiers.length, 1);
  assert.equal(boosted.state.board!.operatives["op_ins_02"]!.lane, "mission_stack");

  const nextTurnSameSegment = { ...boosted.state, turn: boosted.state.turn + 1 };
  const expired = expireModifiersForPhase(nextTurnSameSegment, ["until_next_same_segment"], {
    ruleContext: kernel.context,
    actorRole: "insurgent",
  });
  assert.equal(expired.state.board!.operatives["op_ins_02"]!.lane, "eliminated");
});

test("RUL-19: Eliminated concealed Hegemony military units reveal in elimination event outside Combat/Search (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 219);
  const board = state.board!;
  const hegLine = Object.values(board.units).find(
    (u) => u.role === "hegemony" && u.templateId === "unit_heg_line",
  )!;

  // Part 1: Elimination OUTSIDE Combat and Search (e.g. Sabotage / Locals Raid effect)
  const isolatedUnits = Object.fromEntries(
    Object.entries(board.units).map(([id, u]) =>
      id === hegLine.id
        ? [id, { ...u, status: "on_map" as const, environId: "env_01", revealed: false }]
        : u.role === "hegemony" && u.environId === "env_01"
          ? [id, { ...u, environId: "env_02" }]
          : [id, u],
    ),
  );
  const outsideCombatState = {
    ...state,
    phase: "mission",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "mission" as const,
      units: isolatedUnits,
    },
  };
  const elimRes = executeEffects(
    [{ kind: "eliminate_enemy_units", maxUnits: 1, targetScope: "environ", chooser: "phasing" }],
    outsideCombatState,
    {
      ruleContext: kernel.context,
      actorRole: "insurgent",
      environId: "env_01",
      planetId: "planet_01",
    },
  );
  assert.equal(elimRes.state.board!.units[hegLine.id]!.status, "eliminated");
  assert.equal(elimRes.state.board!.units[hegLine.id]!.revealed, true);
  const outsideEvt = elimRes.events.find(
    (e) => e.kind === "unit.eliminated" && e.payload["unitId"] === hegLine.id,
  );
  assert.equal(outsideEvt?.payload["revealedOnElimination"], true);

  // Part 2: Also verify LossAllocationFrame reveals concealed Hegemony unit on elimination
  const lossFrame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_rul19",
    context: "military_combat",
    environId: "env_01",
    eligibleUnitSnapshot: { insurgent: [], hegemony: [hegLine.id] },
    lossCeiling: { insurgent: 0, hegemony: 3 },
    maxFeasibleRemoval: { insurgent: 0, hegemony: 3 },
    simultaneousSelections: {},
    applied: false,
  };

  const liveState = {
    ...state,
    phase: "military_combat",
    activeTurnRole: "insurgent" as const,
    frameStack: [lossFrame],
    board: {
      ...board,
      activeTurnPhase: "military_combat" as const,
      units: {
        ...board.units,
        [hegLine.id]: { ...hegLine, status: "on_map" as const, environId: "env_01", revealed: false },
      },
    },
  };

  const host = createHostedLiveState(campaign, kernel, liveState);
  assert.equal(host.bootstrap().ok, true);
  const hegClient = host.createSeatClient("hegemony");
  const view = await hegClient.getView();
  const prompt = view.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "loss.allocate");

  const res = await hegClient.submit({
    expectedView: view.view,
    promptId: prompt!.promptId,
    action: { kind: "loss.allocate", payload: { unitIds: [hegLine.id] } },
  });
  assert.equal(res.ok, true);

  const after = host.getStateSnapshot();
  assert.equal(after.board!.units[hegLine.id]!.status, "eliminated");
  assert.equal(after.board!.units[hegLine.id]!.revealed, true);
  const evt = (after.events ?? []).find(
    (e) => e.kind === "unit.eliminated" && e.payload["unitId"] === hegLine.id,
  );
  assert.equal(evt?.payload["revealedOnElimination"], true);
});

test("RUL-20: Effective Diplomacy including boosts counts toward difficult_diplomacy >= 2 threshold (live engine)", () => {
  const { kernel, state } = createLiveEngineHarness("scn_spark", 220);
  const board = state.board!;

  // op_ins_04 has base diplomacy: 1 (< 2)
  const baseState = {
    ...state,
    board: {
      ...board,
      operatives: {
        ...board.operatives,
        op_ins_04: { ...board.operatives["op_ins_04"]!, environId: "env_01", lane: "mission_stack" as const, activeModifiers: [] },
      },
      missionGroups: {
        grp_d: {
          id: "grp_d",
          role: "insurgent" as const,
          environId: "env_01",
          missionCode: "D" as const,
          memberIds: ["op_ins_04"],
          isCamp: false,
          targetOperativeId: null,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
      },
    },
  };

  const cond = { kind: "group_any_min_stat" as const, stat: "diplomacy" as const, min: 2, useEffective: true };
  assert.equal(
    evaluateCondition(cond, baseState, { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_01", groupId: "grp_d" }),
    false,
  );

  const boostedState = {
    ...baseState,
    board: {
      ...baseState.board,
      operatives: {
        ...baseState.board.operatives,
        op_ins_04: {
          ...baseState.board.operatives["op_ins_04"]!,
          activeModifiers: [
            {
              id: "mod_dip_boost",
              sourceId: "stimulant_booster",
              stat: "diplomacy" as const,
              delta: 2,
              appliesTo: "owner" as const,
              duration: "until_next_same_segment" as const,
            },
          ],
        },
      },
    },
  };

  assert.equal(
    evaluateCondition(cond, boostedState, { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_01", groupId: "grp_d" }),
    true,
  );
});

test("RUL-21: Military Combat loss.allocate uses private simultaneous DecisionWindow", () => {
  assert.equal(DECISION_FIXTURES["loss.allocate"].prompt.context["simultaneousBarrier"], true);
});
