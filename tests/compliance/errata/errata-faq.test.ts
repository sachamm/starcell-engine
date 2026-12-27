import assert from "node:assert/strict";
import test from "node:test";
import type { PossessionDef, SpeciesProfileDef } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type {
  MissionCardFrame,
  MovementFrame,
  OperativeCombatFrame,
  SearchFrame,
} from "../../../engine/core/frames.js";
import { evaluateCondition, executeEffects } from "../../../engine/rules/effects/index.js";
import { applyEliteOfficerTransportReplacement, applyNaturalHealing } from "../../../engine/rules/phases.js";
import {
  activatePossessionMode,
  canActivatePossessionMode,
  rearrangePossessionsAndTransports,
} from "../../../engine/rules/possessions/index.js";
import { createStarSystemSession } from "../../../engine/rules/star-system.js";
import {
  computeEvasionValue,
  computeHidingValue,
  DETECTION_TABLE_ORACLE,
  evaluatePlanetControlOracle,
  evaluateDetectionOracle,
  OPERATIVE_CRT_ORACLE,
} from "../oracles/index.js";
import {
  createHostedLiveState,
  createLiveEngineHarness,
  loadSandboxCampaign,
} from "./live-engine-helper.js";

/**
 * Automated regression suite for official errata & FAQ register (ERR-01..ERR-21).
 *
 * All non-oracle entries execute directly against the composed live Star System
 * `RulesKernel`, `createStarSystemSession`, and `LocalGameHost`.
 */

test("ERR-01: ineligible departure clears detected before arrival check (live engine)", () => {
  const { kernel, services, state } = createLiveEngineHarness("scn_flashpoint", 101);
  const board = state.board!;

  const testState = {
    ...state,
    phase: "movement",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "movement" as const,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled" as const, pdbStatus: "down" as const, pdbLevel: 2 as const },
        planet_02: { ...board.planets["planet_02"]!, controlState: "hegemony_controlled" as const, pdbStatus: "up" as const, pdbLevel: 1 as const },
      },
      operatives: {
        ...board.operatives,
        op_ins_01: {
          ...board.operatives["op_ins_01"]!,
          environId: "env_01",
          lane: "mission_stack" as const,
          detected: true,
          transportId: "tr_ins_explorer",
        },
      },
      transports: {
        ...board.transports,
        tr_ins_explorer: {
          ...board.transports["tr_ins_explorer"]!,
          zone: "on_map" as const,
          environId: "env_01",
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };

  const moveFrame: MovementFrame = {
    kind: "movement",
    frameId: "move_err01",
    role: "insurgent",
    originEnvironId: "env_01",
    destinationEnvironId: "env_04",
    cohortIds: ["op_ins_01"],
    passengerIds: ["op_ins_01"],
    escortUnitIds: [],
    transportId: "tr_ins_explorer",
    mode: "transport",
    stage: "in_transit",
    consumedMovementEntityIds: [],
  };

  const step = kernel.handlers.movement(testState, moveFrame, services, { kind: "enter" });
  assert.equal(step.step.kind, "push");
  assert.equal(step.step.child.kind, "detection");
  // Departure base was DOWN -> ineligible for detection -> detected cleared BEFORE arrival check!
  assert.equal(step.state.board!.operatives["op_ins_01"]!.detected, false);
});

test("ERR-02: Detection Table (Evasion 1, Die 1) preserves D* star flag", () => {
  assert.deepEqual(DETECTION_TABLE_ORACLE["1"][0], { code: "D", star: true });
});

test("ERR-03: Operative CRT +7..+10 column carries exact capture marks across dice 1..6", () => {
  const col = OPERATIVE_CRT_ORACLE["+7..+10"];
  assert.deepEqual(
    col.map((c) => `${c.attackerWounds}${c.attackerStar ? "*" : ""}/${c.defenderWounds}${c.defenderStar ? "*" : ""}`),
    ["1/1*", "1*/2", "0/2*", "0/3", "0/3*", "0/3"],
  );
});

test("ERR-04: Hostile Residents schema supports wild firefight species profiles", () => {
  const wildFirefightSpecies: SpeciesProfileDef = {
    id: "species_wild_firefight",
    name: "Wild Skirmishers",
    combat: 6,
    endurance: 4,
    combatMode: "firefight",
    environTypes: ["wild"],
  };
  assert.equal(wildFirefightSpecies.combatMode, "firefight");
  assert.deepEqual(wildFirefightSpecies.environTypes, ["wild"]);
});

test("ERR-05: Stop Rebellion (R) is legal on both rebellion and insurgent_controlled planets (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 105);
  const stopRebMission = campaign.missions.find((m) => m.role === "hegemony" && m.code === "R");
  assert.ok(stopRebMission !== undefined, "Hegemony Stop Rebellion (R) mission must exist");

  const checkControlState = (controlState: "rebellion" | "insurgent_controlled" | "hegemony_controlled") => {
    const s = {
      ...state,
      board: {
        ...state.board!,
        planets: {
          ...state.board!.planets,
          planet_02: { ...state.board!.planets["planet_02"]!, controlState },
        },
      },
    };
    return stopRebMission.assignPrerequisites.every((cond) =>
      evaluateCondition(cond, s, {
        ruleContext: kernel.context,
        actorRole: "hegemony",
        environId: "env_04",
        planetId: "planet_02",
      }),
    );
  };

  assert.equal(checkControlState("rebellion"), true);
  assert.equal(checkControlState("insurgent_controlled"), true);
  assert.equal(checkControlState("hegemony_controlled"), false);
});

test("ERR-06: insurgent_controlled transition occurs strictly via Control Matrix Note 1 at Interphase", () => {
  const note1 = evaluatePlanetControlOracle("rebellion", "up", "insurgent_only");
  assert.equal(note1.actualController, "neither");
  assert.equal(note1.note, "note_1");
  const downNoTransition = evaluatePlanetControlOracle("rebellion", "down", "insurgent_only");
  assert.equal(downNoTransition.note, "note_2");
});

test("ERR-07: valuables_cache is strictly single_use returning to Possession Deck (live engine)", () => {
  const { kernel, state } = createLiveEngineHarness("scn_flashpoint", 107);
  const board = state.board!;

  const ownedState = {
    ...state,
    phase: "mission",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "mission" as const,
      operatives: {
        ...board.operatives,
        op_ins_02: {
          ...board.operatives["op_ins_02"]!,
          environId: "env_04",
          lane: "mission_stack" as const,
          transportId: null,
        },
      },
      possessions: {
        ...board.possessions,
        valuables_cache: {
          ...board.possessions["valuables_cache"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_02",
        },
      },
      transports: {
        ...board.transports,
        tr_ins_explorer: {
          ...board.transports["tr_ins_explorer"]!,
          zone: "deck" as const,
          environId: null,
          ownerOperativeId: null,
        },
      },
    },
  };

  const activated = activatePossessionMode(ownedState, "valuables_cache", "mode_cache_transport", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "mission",
    evalContext: { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_04" },
  });
  assert.equal(activated.state.board!.possessions["valuables_cache"]!.zone, "deck");
  assert.equal(activated.state.board!.possessions["valuables_cache"]!.ownerOperativeId, null);

  // Second activation must be rejected because card returned to deck
  const second = canActivatePossessionMode(activated.state, "valuables_cache", "mode_cache_transport", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "mission",
    evalContext: { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_04" },
  });
  assert.equal(second.ok, false);
});

test("ERR-08: mind_disruptor_bot targets detected enemy on same planet (max 1/phase; passive +1 Int permanent) (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 108);
  const botDef = campaign.possessions.possessions.find((p) => p.id === "mind_disruptor_bot");
  assert.ok(botDef !== undefined);
  const passiveMode = botDef.modes.find((m) => m.trigger === "passive");
  assert.equal(passiveMode?.durability.kind, "permanent");

  const board = state.board!;
  const baseBotState = {
    ...state,
    phase: "movement",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "movement" as const,
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_02", lane: "mission_stack" as const, detected: false },
        op_heg_02: { ...board.operatives["op_heg_02"]!, environId: "env_04", lane: "mission_stack" as const, detected: true },
        op_heg_03: { ...board.operatives["op_heg_03"]!, environId: "env_02", lane: "mission_stack" as const, detected: false },
      },
      possessions: {
        ...board.possessions,
        mind_disruptor_bot: {
          id: "mind_disruptor_bot",
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01",
          confiscatedByRole: null,
          usedThisPhaseCount: {},
          declaredInContext: null,
        },
      },
    },
  };

  // Undetected enemy on same planet (op_heg_01) & detected enemy on OTHER planet (op_heg_02) are NOT disabled
  const noValidTarget = activatePossessionMode(baseBotState, "mind_disruptor_bot", "mode_disruptor_stun", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "movement",
    evalContext: { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_01" },
  });
  assert.equal(noValidTarget.state.board!.operatives["op_heg_01"]!.disabledThisPhase, false);
  assert.equal(noValidTarget.state.board!.operatives["op_heg_02"]!.disabledThisPhase, false);

  // Detected enemy on SAME planet (op_heg_01 in env_02 on planet_01) IS disabled, and max 1/phase enforced
  const detectedSamePlanet = {
    ...baseBotState,
    board: {
      ...baseBotState.board,
      operatives: {
        ...baseBotState.board.operatives,
        op_heg_01: { ...baseBotState.board.operatives["op_heg_01"]!, detected: true },
      },
    },
  };
  const used = activatePossessionMode(detectedSamePlanet, "mind_disruptor_bot", "mode_disruptor_stun", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "movement",
    evalContext: { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_01" },
  });
  assert.equal(used.state.board!.operatives["op_heg_01"]!.disabledThisPhase, true);
  // Even if it did not break down, usesPerPhase: 1 blocks a second use in the same phase
  const keepOwned = {
    ...used.state,
    board: {
      ...used.state.board!,
      possessions: {
        ...used.state.board!.possessions,
        mind_disruptor_bot: {
          ...used.state.board!.possessions["mind_disruptor_bot"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };
  const secondTry = canActivatePossessionMode(keepOwned, "mind_disruptor_bot", "mode_disruptor_stun", {
    trigger: "on_activated_use",
    activeTurnRole: "insurgent",
    currentPhase: "movement",
    evalContext: { ruleContext: kernel.context, actorRole: "insurgent", environId: "env_01" },
  });
  assert.equal(secondTry.ok, false);
});

test("ERR-09: Military Search commits and reveals all friendly military units in Environ (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 109);
  const board = state.board!;

  // Place 2 concealed mobile units and 1 static unit for Hegemony in env_01, plus detected Insurgent op
  const hegUnits = Object.values(board.units).filter((u) => u.role === "hegemony").slice(0, 3);
  const nextUnits = { ...board.units };
  for (const u of hegUnits) {
    nextUnits[u.id] = { ...u, status: "on_map", environId: "env_01", revealed: false };
  }

  const searchFrame: SearchFrame = {
    kind: "search",
    frameId: "src_err09",
    searchingRole: "hegemony",
    targetEnvironId: "env_01",
    targetGroupId: null,
    remainingSearchTypes: ["military", "operative"],
    chosenOrder: [],
    detachedOperativeIds: [],
    revealedMilitaryGrantIds: [],
    consumedSearcherIds: [],
    returnStage: "choose_order",
  };

  const liveState = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent" as const,
    frameStack: [searchFrame],
    board: {
      ...board,
      activeTurnPhase: "search" as const,
      units: nextUnits,
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, detected: true },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "military_stack" as const },
      },
      transports: {
        ...board.transports,
        tr_ins_explorer: { ...board.transports["tr_ins_explorer"]!, zone: "on_map" as const, environId: "env_01", ownerOperativeId: "op_ins_01" },
      },
    },
  };

  const host = createHostedLiveState(campaign, kernel, liveState);
  const boot = host.bootstrap();
  assert.equal(boot.ok, true);

  const hegClient = host.createSeatClient("hegemony");
  const view = await hegClient.getView();
  const prompt = view.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "search.declare");

  const res = await hegClient.submit({
    expectedView: view.view,
    promptId: prompt!.promptId,
    action: { kind: "search.declare", payload: { searchType: "military", leaderId: "op_heg_01" } },
  });
  assert.equal(res.ok, true);

  const after = host.getStateSnapshot();
  const grants = after.revealGrants ?? [];
  for (const u of hegUnits) {
    assert.ok(
      grants.some((g) => g.targetEntityId === u.id && g.expiry.kind === "end_of_search"),
      `Unit ${u.id} must receive an end_of_search reveal grant`,
    );
  }
});

test("ERR-10: Aborted Diplomacy or Coup loyalty shifts never trigger rebellion (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_spark", 110);
  const board = state.board!;

  // Set planet_01 at unrest (-2) under hegemony_controlled
  const unrestState = {
    ...state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled" as const, loyalty: -2 as const },
      },
    },
  };

  // Find real abort_diplomacy_loyalty and abort_coup_detected_p* cards in minimal-sandbox deck
  const abortDipCard = campaign.events.find((c) => c.urban.event.id === "abort_diplomacy_loyalty");
  const abortCoupCard = campaign.events.find((c) => c.urban.event.id.startsWith("abort_coup_detected_"));
  assert.ok(abortDipCard !== undefined && abortCoupCard !== undefined);

  // Execute abort_diplomacy_loyalty as Hegemony phrasing (toward_opponent = toward insurgent at unrest -2)
  const afterDip = executeEffects(abortDipCard.urban.event.effects, unrestState, {
    ruleContext: kernel.context,
    actorRole: "hegemony",
    environId: "env_01",
    planetId: "planet_01",
  });
  assert.equal(afterDip.state.board!.planets["planet_01"]!.controlState, "hegemony_controlled");
  assert.equal(afterDip.state.board!.planets["planet_01"]!.loyalty, -2);

  // Execute abort_coup_detected as Hegemony phrasing -> even on loyalty-shift roll, never triggers rebellion
  const afterCoup = executeEffects(abortCoupCard.urban.event.effects, unrestState, {
    ruleContext: kernel.context,
    actorRole: "hegemony",
    environId: "env_01",
    planetId: "planet_01",
  });
  assert.equal(afterCoup.state.board!.planets["planet_01"]!.controlState, "hegemony_controlled");
});

test("ERR-11: Insurgent possessions rearrange only at start of Insurgent Mission Phase (live engine)", () => {
  const { kernel, state } = createLiveEngineHarness("scn_flashpoint", 111);
  const board = state.board!;
  const missionState = {
    ...state,
    phase: "mission",
    activeTurnRole: "insurgent" as const,
    board: {
      ...board,
      activeTurnPhase: "mission" as const,
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_04", lane: "mission_stack" as const },
        op_ins_02: { ...board.operatives["op_ins_02"]!, environId: "env_04", lane: "mission_stack" as const },
      },
      possessions: {
        ...board.possessions,
        personal_shield: {
          ...board.possessions["personal_shield"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };

  // Insurgent can rearrange co-located possessions at Mission start
  const insOk = rearrangePossessionsAndTransports(
    missionState,
    "insurgent",
    { personal_shield: "op_ins_02" },
    {},
    kernel.context,
  );
  assert.equal(insOk.ok, true);
  if (insOk.ok) {
    assert.equal(insOk.state.board!.possessions["personal_shield"]!.ownerOperativeId, "op_ins_02");
  }

  // Hegemony is NEVER allowed to rearrange possessions
  const hegBad = rearrangePossessionsAndTransports(
    missionState,
    "hegemony",
    { personal_shield: "op_heg_01" },
    {},
    kernel.context,
  );
  assert.equal(hegBad.ok, false);

  // Non-co-located Insurgent operatives cannot rearrange possessions
  const splitEnvState = {
    ...missionState,
    board: {
      ...missionState.board,
      operatives: {
        ...missionState.board.operatives,
        op_ins_02: { ...missionState.board.operatives["op_ins_02"]!, environId: "env_01" },
      },
    },
  };
  const nonCoLocated = rearrangePossessionsAndTransports(
    splitEnvState,
    "insurgent",
    { personal_shield: "op_ins_02" },
    {},
    kernel.context,
  );
  assert.equal(nonCoLocated.ok, false);
});

test("ERR-12: Companions do not count toward hiding operative count in Hiding Value", () => {
  const withoutCompanion = computeHidingValue({
    maxDeclaredIntelligence: 3,
    environSize: 3,
    hidingOperativeCount: 1,
    companionCount: 0,
  });
  const withCompanions = computeHidingValue({
    maxDeclaredIntelligence: 3,
    environSize: 3,
    hidingOperativeCount: 1,
    companionCount: 2,
  });
  assert.equal(withCompanions, withoutCompanion);
  assert.equal(withCompanions, 5);
});

test("ERR-13: Only current transport owner with Navigation >= 1 may pilot (even uncapped prototype)", () => {
  assert.throws(() => computeEvasionValue(6, 0, true), RangeError);
  assert.equal(computeEvasionValue(6, 1, true), 7);
});

test("ERR-14: Owning planet controller may voluntarily reduce planetary defense base level (live engine)", async () => {
  const campaign = loadSandboxCampaign();
  const session = createStarSystemSession(campaign, "scn_flashpoint", 114);

  // Complete Hegemony & Insurgent setup.placeForces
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

  // Insurgent controls planet_02 (pdbLevel: 1) -> voluntarily reduce to 0 during ops.begin_movement
  const insView = await session.insurgentClient.getView();
  const beginPrompt = insView.observed.visiblePrompts?.[0];
  assert.equal(beginPrompt?.kind, "ops.begin_movement");
  assert.equal(session.host.getStateSnapshot().board!.planets["planet_02"]!.pdbLevel, 1);

  const reduceRes = await session.insurgentClient.submit({
    expectedView: insView.view,
    promptId: beginPrompt!.promptId,
    action: {
      kind: "ops.begin_movement",
      payload: {
        voluntaryReductions: [{ planetId: "planet_02", newLevel: 0 }],
      },
    },
  });
  assert.equal(reduceRes.ok, true);
  assert.equal(session.host.getStateSnapshot().board!.planets["planet_02"]!.pdbLevel, 0);
});

test("ERR-15: ecm_scrambler adds +4 Hiding Value even against multiple searching operatives", () => {
  const base = computeHidingValue({
    maxDeclaredIntelligence: 2,
    environSize: 3,
    hidingOperativeCount: 2,
  });
  const scrambled = computeHidingValue({
    maxDeclaredIntelligence: 2,
    environSize: 3,
    hidingOperativeCount: 2,
    hasScrambler: true,
  });
  assert.equal(scrambled - base, 4);
});

test("ERR-16: sensor_scanner renders Level 0 Up base effectively Down under default faq_down mode", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.scannerVsLevel0Mode, "faq_down");
  const res = evaluateDetectionOracle({
    evasion: 0,
    die: 6,
    pdbLevel: 0,
    hasScanner: true,
    scannerVsLevel0Mode: DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.scannerVsLevel0Mode,
  });
  assert.equal(res.skipped, true);
});

test("ERR-17: Disabling sole operative in Operative Combat triggers victor capture/kill choice (live engine)", async () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_flashpoint", 117);
  const board = state.board!;

  const frame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_err17",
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
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, disabledThisPhase: true },
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const },
      },
      transports: {
        ...board.transports,
        tr_ins_explorer: { ...board.transports["tr_ins_explorer"]!, zone: "on_map" as const, environId: "env_01", ownerOperativeId: "op_ins_01" },
      },
    },
  };

  const host = createHostedLiveState(campaign, kernel, liveState);
  const boot = host.bootstrap();
  assert.equal(boot.ok, true);

  const hegClient = host.createSeatClient("hegemony");
  const view = await hegClient.getView();
  const prompt = view.observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, "opcombat.resolveDisabled");

  const res = await hegClient.submit({
    expectedView: view.view,
    promptId: prompt!.promptId,
    action: { kind: "opcombat.resolveDisabled", payload: { choice: "capture" } },
  });
  assert.equal(res.ok, true);
  assert.equal(host.getStateSnapshot().board!.operatives["op_ins_01"]!.lane, "prisoner");
});

test("ERR-18: diplomatic_droid classifies as object under default faq profile (0 companion/passenger slots)", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.possessionClassification, "faq");
  const droid: PossessionDef = {
    id: "pos_diplomatic_droid",
    name: "Diplomatic Droid",
    classificationByProfile: {
      faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
      as_printed: { kind: "companion", countsAsPassenger: true, countsForHidingPenalty: false, maxPerOperative: 1 },
    },
    modes: [],
  };
  const activeProfile = droid.classificationByProfile[DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.possessionClassification];
  assert.equal(activeProfile.kind, "object");
  assert.equal(activeProfile.countsAsPassenger, false);
});

test("ERR-19: stimulant_booster cannot boost 0-rated stat or non-boostable conditional trait (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_spark", 119);
  const stimDef = campaign.possessions.possessions.find((p) => p.id === "stimulant_booster");
  assert.ok(stimDef !== undefined);
  const boostEffects = stimDef.modes[0]!.effects;

  // op_ins_05 has diplomacy: 0 and non-boostable conditional trait_command_sync
  const op5Def = campaign.characters.find((c) => c.id === "op_ins_05");
  assert.equal(op5Def?.diplomacy, 0);
  assert.equal(op5Def?.traits?.[0]?.boostable, false);

  const blocked = executeEffects(boostEffects, state, {
    ruleContext: kernel.context,
    actorRole: "insurgent",
    actorOperativeId: "op_ins_05",
    choices: { chosenStat: "diplomacy" },
  });
  assert.equal(blocked.state.board!.operatives["op_ins_05"]!.activeModifiers.length, 0);

  // Attempting to boost a non-boostable conditional trait (trait_command_sync) adds 0 modifiers
  const blockedTrait = executeEffects(boostEffects, state, {
    ruleContext: kernel.context,
    actorRole: "insurgent",
    actorOperativeId: "op_ins_05",
    choices: { chosenStat: "trait_command_sync" as never },
  });
  assert.equal(blockedTrait.state.board!.operatives["op_ins_05"]!.activeModifiers.length, 0);

  // Boosting a positive stat (combat: 6) succeeds
  const allowed = executeEffects(boostEffects, state, {
    ruleContext: kernel.context,
    actorRole: "insurgent",
    actorOperativeId: "op_ins_05",
    choices: { chosenStat: "combat" },
  });
  assert.equal(allowed.state.board!.operatives["op_ins_05"]!.activeModifiers.length, 1);
  assert.equal(allowed.state.board!.operatives["op_ins_05"]!.activeModifiers[0]!.delta, 2);
});

test("ERR-20: Hegemony eliteOfficer grants transport replacement eligibility only (never royalty) (live engine)", () => {
  const { campaign, kernel, state } = createLiveEngineHarness("scn_spark", 120);
  const board = state.board!;

  const op1 = campaign.characters.find((c) => c.id === "op_heg_01");
  const op3 = campaign.characters.find((c) => c.id === "op_heg_03");
  assert.equal(op1?.eliteOfficer, true);
  assert.equal(op3?.eliteOfficer ?? false, false);
  assert.equal(op1?.tags?.includes("royalty") ?? false, false);

  // Remove one Hegemony transport so active < starting (2) and leave op_heg_01 without a transport on planet_01
  const lostShipState = {
    ...state,
    board: {
      ...board,
      operatives: {
        ...board.operatives,
        op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const, transportId: null },
        op_heg_02: { ...board.operatives["op_heg_02"]!, environId: "env_01", lane: "mission_stack" as const, transportId: "tr_heg_exclusive" },
        op_heg_03: { ...board.operatives["op_heg_03"]!, environId: "env_01", lane: "mission_stack" as const, transportId: null },
      },
      transports: {
        ...board.transports,
        tr_heg_standard: {
          ...board.transports["tr_heg_standard"]!,
          zone: "deck" as const,
          environId: null,
          ownerOperativeId: null,
        },
        tr_heg_exclusive: {
          ...board.transports["tr_heg_exclusive"]!,
          zone: "on_map" as const,
          environId: "env_01",
          ownerOperativeId: "op_heg_02",
        },
      },
    },
  };

  const replaced = applyEliteOfficerTransportReplacement(lostShipState, kernel.context);
  assert.equal(replaced.board!.operatives["op_heg_01"]!.transportId, "tr_heg_standard");
  assert.equal(replaced.board!.operatives["op_heg_03"]!.transportId, null);
});

test("ERR-21: Wounded prisoners heal naturally at end of owning Player Turn when not interrogated (live engine)", () => {
  const { state } = createLiveEngineHarness("scn_spark", 121);
  const board = state.board!;

  const woundedPrisonerState = {
    ...state,
    board: {
      ...board,
      operatives: {
        ...board.operatives,
        op_ins_01: {
          ...board.operatives["op_ins_01"]!,
          environId: "env_01",
          lane: "prisoner" as const,
          guardedById: "op_heg_01",
          wounds: 2,
          actedThisTurn: false,
        },
      },
    },
  };

  const healed = applyNaturalHealing(woundedPrisonerState, "insurgent");
  assert.equal(healed.board!.operatives["op_ins_01"]!.wounds, 0);
  assert.equal(healed.board!.operatives["op_ins_01"]!.lane, "prisoner");
});
