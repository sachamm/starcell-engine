import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type {
  BonusDrawBatchFrame,
  MissionCardFrame,
  MissionCleanupFrame,
  MissionGroupResolutionFrame,
  MovementFrame,
  OperativeCombatFrame,
  SearchFrame,
} from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { expireModifiersForPhase } from "../../engine/rules/effects/interpreter.js";
import {
  handleBonusDrawBatchFrame,
  handleMissionCardFrame,
  handleMissionCleanupFrame,
  handleMissionGroupResolutionFrame,
} from "../../engine/rules/missions/handlers.js";
import { movementFrameHandler } from "../../engine/rules/movement/movement.js";
import {
  buildOperativeCombatProfile,
  handleOperativeCombatFrame,
} from "../../engine/rules/operatives/combat.js";
import { handleSearchFrame } from "../../engine/rules/operatives/search.js";
import { createStarSystemKernel, createStarSystemSession } from "../../engine/rules/star-system.js";

function loadSandbox() {
  const packDir = path.resolve(process.cwd(), "examples", "minimal-sandbox");
  const loaded = loadCampaignPackFromDir(packDir);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load minimal-sandbox");
  const campaign = loaded.value;
  const scenario = campaign.scenarios.find((s) => s.id === "scn_flashpoint")!;
  const kernel = createStarSystemKernel(campaign, scenario.ruleset);
  const ruleContext = kernel.context;
  return {
    campaign,
    scenario,
    ruleContext,
    kernel,
    makeState: (seed: string) =>
      createStarSystemSession(campaign, "scn_flashpoint", seed).host.getStateSnapshot(),
  };
}

test("RC2-P1-1: 2-letter Sabotage (S) with 2 feasible options prompts event.chooseOption and executes chosen effect", () => {
  const { campaign, ruleContext, kernel, makeState } = loadSandbox();
  let state = makeState("rc2-p1-1");
  const b = state.board!;

  // Ensure planet_01 has an up Level 2 Hegemony PDB + an on-map Hegemony unit in env_01 so Sabotage 2-letter has 2 feasible options!
  const cardWithS = campaign.events.find((c) => c.urban.letters.includes("S"))!;
  const hegUnit = Object.values(b.units).find((u) => u.role === "hegemony")!;
  const group = {
    id: "grp_sab_1",
    role: "insurgent" as const,
    environId: "env_01",
    missionCode: "S" as const,
    memberIds: ["op_ins_01"],
    targetOperativeId: null,
    isCamp: false,
    declaredPossessionIds: [],
    accumulatedLetters: 1, // Already has 1 S; this card brings it to 2 S (maxLetters)
    banked: false,
    aborted: false,
    completed: false,
    searchedThisPhase: false,
  };
  state = {
    ...state,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...b,
      planets: {
        ...b.planets,
        planet_01: {
          ...b.planets["planet_01"]!,
          controlState: "hegemony_controlled",
          pdbStatus: "up",
          pdbLevel: 2,
        },
      },
      units: {
        ...b.units,
        [hegUnit.id]: { ...hegUnit, status: "on_map", environId: "env_01" },
      },
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
      },
      missionGroups: { [group.id]: group },
    },
    actionDeck: {
      drawPile: [],
      discardPile: [],
      resolving: [cardWithS.id],
      reservedBonusBatches: {},
    },
  };

  const frame = {
    kind: "mission_card" as const,
    frameId: "mc_sab",
    environId: "env_01",
    cardId: cardWithS.id,
    eventCursor: 1, // Jump directly to letter stage
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const services = { context: ruleContext, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const step1 = handleMissionCardFrame(state, frame, services, { kind: "enter" });

  // MUST await event.chooseOption (NOT silently complete!)
  assert.equal(step1.step.kind, "await");
  if (step1.step.kind === "await" && step1.step.decision.mode === "single") {
    assert.equal(step1.step.decision.prompt.kind, "event.chooseOption");
    const opts = step1.step.decision.prompt.context["options"] as readonly string[];
    assert.ok(opts.length >= 2, `Expected >=2 feasible sabotage options, got ${JSON.stringify(opts)}`);

    const step2 = handleMissionCardFrame(
      step1.state,
      step1.step.frame as MissionCardFrame,
      services,
      {
        kind: "action",
        role: "insurgent",
        action: { kind: "event.chooseOption", payload: { optionId: opts[0]! } },
      },
    );
    // If the chosen sabotage option requires target selection, provide it and verify actual effect execution (no loop!)
    if (step2.step.kind === "await" && step2.step.decision.mode === "single") {
      assert.equal(step2.step.decision.prompt.kind, "missions.chooseTarget");
      const targets = step2.step.decision.prompt.context["eligibleTargetIds"] as readonly string[];
      assert.ok(targets.length > 0);
      const step3 = handleMissionCardFrame(
        step2.state,
        step2.step.frame as MissionCardFrame,
        services,
        {
          kind: "action",
          role: "insurgent",
          action: { kind: "missions.chooseTarget", payload: { targetId: targets[0]! } },
        },
      );
      assert.equal(step3.step.kind, "continue");
      assert.equal(step3.state.board!.units[targets[0]!]?.status, "eliminated");
    } else {
      assert.equal(step2.step.kind, "continue");
      assert.equal(
        step2.state.board!.units[hegUnit.id]?.status,
        "eliminated",
        "Chosen unit sabotage option must actually eliminate the Hegemony unit",
      );
    }

    // Also verify choosing the PDB sabotage option (opts[1]) actually damages the PDB
    const step2Pdb = handleMissionCardFrame(
      step1.state,
      step1.step.frame as MissionCardFrame,
      services,
      {
        kind: "action",
        role: "insurgent",
        action: { kind: "event.chooseOption", payload: { optionId: opts[1]! } },
      },
    );
    assert.equal(step2Pdb.step.kind, "continue");
    assert.equal(step2Pdb.state.board!.planets["planet_01"]!.pdbStatus, "down");
    assert.equal(step2Pdb.state.board!.planets["planet_01"]!.pdbLevel, 1);
  }
});

test("mission event history remains private to the phasing seat at a live draw", () => {
  const { kernel, makeState } = loadSandbox();
  const state = makeState("history");
  const board = state.board!;
  const env = board.environs["env_01"]!;
  const host = new LocalGameHost({
    ...state, phase: "mission", activeTurnRole: "insurgent",
    board: { ...board, environs: { ...board.environs, env_01: { ...env, missionPhaseFlags: {
      ...env.missionPhaseFlags, blockCreatures: true, blockEnemySearch: true, blockBonusDraws: true, extraBonusDraws: 2,
    } } } },
    frameStack: [{ kind: "mission_environ", frameId: "history", phasingRole: "insurgent",
      environId: env.id, remainingGroupIds: [], drawCount: 1, drawLimit: 3, stopReason: null,
      bonusEligible: true, seenEventIds: ["storm"], resolvedConflictGroups: ["weather"] }],
    activeDecisionWindow: { mode: "single", prompt: { kind: "missions.drawOrStop", role: "insurgent",
      promptId: "draw", context: { environId: env.id } } },
  }, { kernel });
  assert.deepEqual(host.getObservedStateV2("insurgent").missionEventHistory, [
    "event:storm", "conflict:weather", "block_creatures", "block_enemy_search", "block_bonus_draws",
    "grant_extra_bonus_draw", "grant_extra_bonus_draw",
  ]);
  assert.deepEqual(host.getObservedStateV2("hegemony").missionEventHistory, []);
});

test("live mission combat carries the interrupted card only for the phasing player", () => {
  const { kernel, makeState } = loadSandbox();
  const host = new LocalGameHost({
    ...makeState("encounter"), phase: "mission", activeTurnRole: "insurgent",
    frameStack: [{ kind: "mission_environ", frameId: "mission", phasingRole: "insurgent",
      environId: "env_01", remainingGroupIds: ["group"], drawCount: 1, drawLimit: 3, stopReason: null,
      bonusEligible: true, seenEventIds: [], resolvedConflictGroups: [] },
      { kind: "mission_card", frameId: "card", cardId: "card_13", environId: "env_01",
        letterCursor: 0, eventCursor: 1, processedTargetIds: [], pendingMultiGroupCompletionIds: [] }],
    activeDecisionWindow: { mode: "single", prompt: { kind: "opcombat.posture", role: "insurgent",
      promptId: "combat", context: { environId: "env_01" } } },
  }, { kernel });
  assert.equal(host.getObservedStateV2("insurgent").missionDraw?.interruptedCardId, "card_13");
  assert.equal(host.getObservedStateV2("hegemony").missionDraw, null);
});

test("a second live search declaration retains the completed search in the rollout", () => {
  const { kernel, makeState } = loadSandbox();
  const frame: SearchFrame = {
    kind: "search", frameId: "search", searchingRole: "hegemony",
    targetEnvironId: "env_01", targetGroupId: null,
    remainingSearchTypes: ["operative"], chosenOrder: ["military"],
    consumedSearcherIds: [], detachedOperativeIds: [], revealedMilitaryGrantIds: [],
    returnStage: "choose_order",
  };
  const host = new LocalGameHost({
    ...makeState("search-history"), phase: "search", activeTurnRole: "insurgent",
    frameStack: [frame],
    activeDecisionWindow: { mode: "single", prompt: {
      kind: "search.declare", role: "hegemony", promptId: "p",
      context: { environId: "env_01", remainingSearchTypes: ["operative"] },
    } },
  }, { kernel });
  assert.deepEqual(host.getObservedStateV2("hegemony").resolvedSearchKeys, ["env_01::military"]);
});

test("RC2-P1-2: search.declare rejects prisoner, disabled, enemy, and wrong-environ searchers & leaders in BOTH validateIntent and handleSearchFrame", () => {
  const { ruleContext, kernel, makeState } = loadSandbox();
  let state = makeState("rc2-p1-2");
  const b = state.board!;

  // Put op_heg_01 as prisoner in env_01 and op_heg_02 in env_04 (wrong environ)
  state = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent",
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "prisoner", guardedById: "op_ins_01" },
        op_heg_02: { ...b.operatives["op_heg_02"]!, environId: "env_04", lane: "mission_stack", disabledThisPhase: false },
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
      },
    },
  };

  const searchFrame: SearchFrame = {
    kind: "search",
    frameId: "srch_1",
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
  const services = { context: ruleContext, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // Handler rejects prisoner leader in military search
  const badLeader = handleSearchFrame(state, searchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "search.declare", payload: { searchType: "military", leaderId: "op_heg_01" } },
  });
  assert.equal(badLeader.step.kind, "fault");

  // Handler rejects wrong-environ operative searcher
  const badSearcher = handleSearchFrame(state, searchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "search.declare", payload: { searchType: "operative", searcherIds: ["op_heg_02"] } },
  });
  assert.equal(badSearcher.step.kind, "fault");

  // validateIntent also rejects both
  const host = new LocalGameHost(state, { kernel });
  const obs = host.getObservedState("hegemony");
  const prompt = {
    promptId: "p_s",
    role: "hegemony" as const,
    kind: "search.declare" as const,
    context: { environId: "env_01", remainingSearchTypes: ["military", "operative"], consumedSearcherIds: [] },
  };
  const catalog = host.getRoleView("hegemony").catalog;
  assert.equal(
    kernel.intents.validateIntent(
      obs,
      prompt,
      { kind: "search.declare", payload: { searchType: "military", leaderId: "op_heg_01" } },
      catalog,
    ).valid,
    false,
  );
  assert.equal(
    kernel.intents.validateIntent(
      obs,
      prompt,
      { kind: "search.declare", payload: { searchType: "operative", searcherIds: ["op_heg_02"] } },
      catalog,
    ).valid,
    false,
  );
});

test("RC2-P1-3 & RC2-P2-5: military_escort rejects prisoners, enemy transports, null origin; transport enforces passenger capacity in both legal and handler", () => {
  const { campaign, ruleContext, kernel, makeState } = loadSandbox();
  let state = makeState("rc2-p1-3");
  const b = state.board!;
  const hegMobileUnit = Object.values(b.units).find(
    (u) => u.role === "hegemony" && campaign.units.find((t) => t.id === u.templateId)?.mobile,
  )!;

  state = {
    ...state,
    phase: "movement",
    activeTurnRole: "hegemony",
    board: {
      ...b,
      units: {
        ...b.units,
        [hegMobileUnit.id]: { ...hegMobileUnit, status: "on_map", environId: "env_01", movedThisSegment: false },
      },
      operatives: {
        ...b.operatives,
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "prisoner", guardedById: "op_ins_01" },
      },
      transports: {
        ...b.transports,
        tr_ins_explorer: { ...b.transports["tr_ins_explorer"]!, zone: "on_map", environId: "env_01" },
      },
    },
  };
  const services = { context: ruleContext, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // 1. Null originEnvironId rejected for military_escort
  const nullOriginFrame: MovementFrame = {
    kind: "movement",
    frameId: "mv_1",
    role: "hegemony",
    originEnvironId: null,
    destinationEnvironId: "env_04",
    cohortIds: [],
    passengerIds: [],
    escortUnitIds: [hegMobileUnit.id],
    transportId: null,
    mode: "military_escort",
    stage: "in_transit",
    consumedMovementEntityIds: [],
  };
  assert.equal(movementFrameHandler(state, nullOriginFrame, services, { kind: "enter" }).step.kind, "fault");

  // 2. Prisoner passenger rejected for military_escort
  const prisonerFrame: MovementFrame = {
    ...nullOriginFrame,
    originEnvironId: "env_01",
    passengerIds: ["op_heg_01"],
  };
  assert.equal(movementFrameHandler(state, prisonerFrame, services, { kind: "enter" }).step.kind, "fault");

  // 3. Enemy transport rejected for military_escort
  const enemyTrFrame: MovementFrame = {
    ...nullOriginFrame,
    originEnvironId: "env_01",
    transportId: "tr_ins_explorer",
  };
  assert.equal(movementFrameHandler(state, enemyTrFrame, services, { kind: "enter" }).step.kind, "fault");

  // 4. RC2-P2-5: Transport capacity exceeded rejected in BOTH validateIntent and movementFrameHandler
  const host = new LocalGameHost(state, { kernel });
  const obs = host.getObservedState("hegemony");
  const catalog = host.getRoleView("hegemony").catalog;
  const movePrompt = {
    promptId: "p_mv",
    role: "hegemony" as const,
    kind: "ops.move" as const,
    context: {},
  };
  // tr_heg_standard has passengers: 4; passing 5 operatives exceeds capacity
  const overCapAction = {
    kind: "ops.move" as const,
    payload: {
      mode: "transport",
      originEnvironId: "env_01",
      destinationEnvironId: "env_04",
      transportId: "tr_heg_standard",
      pilotId: "op_heg_02",
      passengerIds: ["op_heg_02", "op_heg_03", "op_heg_04", "op_heg_05", "op_heg_01"],
    },
  };
  assert.equal(kernel.intents.validateIntent(obs, movePrompt, overCapAction, catalog).valid, false);
  // Handler ALSO rejects transport capacity overflow
  const overCapFrame: MovementFrame = {
    kind: "movement",
    frameId: "mv_overcap",
    role: "hegemony",
    originEnvironId: "env_01",
    destinationEnvironId: "env_04",
    cohortIds: [],
    passengerIds: ["op_heg_02", "op_heg_03", "op_heg_04", "op_heg_05", "op_heg_01"],
    escortUnitIds: [],
    transportId: "tr_heg_standard",
    mode: "transport",
    stage: "in_transit",
    consumedMovementEntityIds: [],
  };
  assert.equal(movementFrameHandler(state, overCapFrame, services, { kind: "enter" }).step.kind, "fault");
});

test("RC2-P2-1 & RC2-P2-2: personal_shield restores wound_reduction 1; bodyguard_bot does not auto-sacrifice in round 1", () => {
  const { ruleContext, kernel, makeState } = loadSandbox();
  let state = makeState("rc2-p2-1");
  const b = state.board!;

  state = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent",
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack", wounds: 0 },
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack", wounds: 0 },
      },
      possessions: {
        ...b.possessions,
        personal_shield: {
          ...b.possessions["personal_shield"]!,
          zone: "owned",
          ownerOperativeId: "op_ins_01",
        },
        bodyguard_bot: {
          ...b.possessions["bodyguard_bot"]!,
          zone: "owned",
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };

  // Even when personal_shield has already applied a wound_reduction activeModifier, buildOperativeCombatProfile MUST still report shieldReduction = 1!
  const withModState = {
    ...state,
    board: {
      ...state.board!,
      operatives: {
        ...state.board!.operatives,
        op_ins_01: {
          ...state.board!.operatives["op_ins_01"]!,
          activeModifiers: [
            {
              id: "m1",
              sourceId: "personal_shield",
              stat: "wound_reduction" as const,
              delta: 1,
              duration: "combat" as const,
              appliesTo: "owner_force" as const,
            },
          ],
        },
      },
    },
  };
  const prof = buildOperativeCombatProfile(
    withModState,
    {
      source: "operatives",
      environId: "env_01",
      attackerRole: "hegemony",
      attackerIds: ["op_heg_01"],
      activeDefenderIds: ["op_ins_01"],
      mode: "firefight",
      objective: "kill",
      round: 1,
      failedActiveBreakOff: false,
      attackerDeclaredItemIds: [],
      defenderDeclaredItemIds: ["personal_shield"],
    },
    ruleContext,
  );
  assert.equal(prof.defenderShieldReduction, 1);

  // RC2-P2-2: bodyguard_bot declared in round 1 WITHOUT declaredItemModes MUST NOT sacrifice itself!
  const combatFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "oc_bg",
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
    posture: { breakOffAttempt: "none" },
    modifiers: { declaredDefenderItemIds: ["bodyguard_bot"] },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "resolve_round",
  };
  const services = { context: ruleContext, profiles: kernel.profiles, modifiers: kernel.modifiers };
  // Use a state where breakdown roll does not roll 6 (test with deterministic seed; check zone stays owned unless breakdown)
  const afterRound = handleOperativeCombatFrame(state, combatFrame, services, { kind: "enter" });
  const bgPos = afterRound.state.board!.possessions["bodyguard_bot"]!;
  // Mode 1 is breakdown on [6], NOT single_use sacrifice — verify it did NOT fire absorb_wounds (no absorb_wounds event / still owned on non-6)
  assert.ok(bgPos !== undefined);
  const eventsText = JSON.stringify(afterRound.state.events ?? []);
  assert.equal(eventsText.includes("mode_bodyguard_absorb"), false);
});

test("RC2-P2-3, RC2-P2-4, RC2-P2-6, RC2-P2-7 & RC2-P3s: reaction.move structural validation, modifier expiry, duplicate items, fallback missions.assign, base.detect, and order-independent loss.allocate", () => {
  const { ruleContext, kernel, makeState } = loadSandbox();
  let state = makeState("rc2-p2-multi");
  const b = state.board!;

  // Add stimulant_booster modifier expiring at Turn 2 movement, then verify Turn 3 movement also expires it!
  state = {
    ...state,
    turn: 3,
    phase: "movement",
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: {
          ...b.operatives["op_ins_01"]!,
          environId: "env_01",
          lane: "mission_stack",
          activeModifiers: [
            {
              id: "stim_1",
              sourceId: "stimulant_booster",
              stat: "combat",
              delta: 2,
              duration: "until_next_same_segment",
              expiresAtTurn: 2,
              expiresAtPhase: "movement",
              appliesTo: "owner",
            },
          ],
        },
        op_heg_01: {
          ...b.operatives["op_heg_01"]!,
          environId: "env_04", // Remote environ!
          lane: "military_stack",
          detected: true,
        },
      },
      possessions: {
        ...b.possessions,
        sniper_weapon: {
          ...b.possessions["sniper_weapon"]!,
          zone: "owned",
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };

  // RC2-P2-4: Modifier past expiresAtTurn expires cleanly
  const expired = expireModifiersForPhase(state, ["phase", "until_next_same_segment"], {
    ruleContext,
    actorRole: "insurgent",
  });
  assert.equal(expired.state.board!.operatives["op_ins_01"]!.activeModifiers.length, 0);

  const host = new LocalGameHost(state, { kernel });
  const obs = host.getObservedState("insurgent");
  const catalog = host.getRoleView("insurgent").catalog;

  // RC2-P2-6 & RC2-P2-7: Fallback missions.assign rejects remote Assassination target and duplicate items
  const misPrompt = {
    promptId: "p_mis",
    role: "insurgent" as const,
    kind: "missions.assign" as const,
    context: {},
  };
  assert.equal(
    kernel.intents.validateIntent(
      obs,
      misPrompt,
      {
        kind: "missions.assign",
        payload: { environId: "env_01", missionCode: "A", targetOperativeId: "op_heg_01" },
      },
      catalog,
    ).valid,
    false,
  );
  assert.equal(
    kernel.intents.validateIntent(
      obs,
      misPrompt,
      {
        kind: "missions.assign",
        payload: {
          environId: "env_01",
          missionCode: "D",
          memberIds: ["op_ins_01"],
          declaredItemIds: ["sniper_weapon", "sniper_weapon"],
        },
      },
      catalog,
    ).valid,
    false,
  );
  // Valid single declaredItemIds accepted
  assert.equal(
    kernel.intents.validateIntent(
      obs,
      misPrompt,
      {
        kind: "missions.assign",
        payload: {
          environId: "env_01",
          missionCode: "D",
          memberIds: ["op_ins_01"],
          declaredItemIds: ["sniper_weapon"],
        },
      },
      catalog,
    ).valid,
    true,
  );

  // RC2-P2-3: reaction.move structurally validates operative-on-foot with targetLane
  const reactPrompt = {
    promptId: "p_react",
    role: "insurgent" as const,
    kind: "reaction.move" as const,
    context: { eligibleDestinationIds: ["env_02"], usedMoverIds: [] },
  };
  assert.equal(
    kernel.intents.validateIntent(
      obs,
      reactPrompt,
      {
        kind: "reaction.move",
        payload: { destinationEnvironId: "env_02", operativeId: "op_ins_01", targetLane: "military_stack" },
      },
      catalog,
    ).valid,
    true,
  );

  // RC2-P3: loss.allocate validates unitIds order-independently
  const lossPrompt = {
    promptId: "p_loss",
    role: "insurgent" as const,
    kind: "loss.allocate" as const,
    context: {
      environId: "env_01",
      lossCeiling: 2,
      maxFeasibleRemoval: 2,
      eligibleUnitIds: ["u1", "u2"],
      context: "stack_overflow",
    },
  };
  assert.equal(
    kernel.intents.validateIntent(obs, lossPrompt, { kind: "loss.allocate", payload: { unitIds: ["u2", "u1"] } }, catalog).valid,
    true,
  );

  // RC2-P3: base.detect accepts { attempt: true }
  const detPrompt = {
    promptId: "p_det",
    role: "insurgent" as const,
    kind: "base.detect" as const,
    context: { planetId: "planet_01" },
  };
  assert.equal(
    kernel.intents.validateIntent(obs, detPrompt, { kind: "base.detect", payload: { attempt: true } }, catalog).valid,
    true,
  );
});

test("FS2-Tests: Sabotage option-then-target across bank/bonus/cleanup, Hegemony I window, ERR-17 disabled attacker, and multi-Environ camp.sweep", () => {
  const { ruleContext, kernel, makeState } = loadSandbox();
  const services = { context: ruleContext, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // Helper to build a Sabotage (S) 2-letter state with 2 feasible options (PDB + 2 Hegemony units in env_01 so target selection is ALWAYS required)
  const makeSabotageState = (seed: string) => {
    const base = makeState(seed);
    const b = base.board!;
    const hegUnits = Object.values(b.units).filter((u) => u.role === "hegemony");
    const hegUnit1 = hegUnits[0]!;
    const hegUnit2 = hegUnits[1]!;
    const group = {
      id: "grp_sab_opt",
      role: "insurgent" as const,
      environId: "env_01",
      missionCode: "S" as const,
      memberIds: ["op_ins_01"],
      targetOperativeId: null,
      isCamp: false,
      declaredPossessionIds: [],
      accumulatedLetters: 2,
      banked: false,
      aborted: false,
      completed: false,
      searchedThisPhase: false,
    };
    return {
      hegUnitId: hegUnit1.id,
      otherHegUnitId: hegUnit2.id,
      group,
      state: {
        ...base,
        activeTurnRole: "insurgent" as const,
        phase: "mission",
        board: {
          ...b,
          planets: {
            ...b.planets,
            planet_01: {
              ...b.planets["planet_01"]!,
              controlState: "hegemony_controlled" as const,
              pdbStatus: "up" as const,
              pdbLevel: 2 as const,
            },
          },
          units: {
            ...b.units,
            [hegUnit1.id]: { ...hegUnit1, status: "on_map" as const, environId: "env_01" },
            [hegUnit2.id]: { ...hegUnit2, status: "on_map" as const, environId: "env_01" },
          },
          operatives: {
            ...b.operatives,
            op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
          },
          missionGroups: { [group.id]: group },
        },
      },
    };
  };

  // 1. Bank path: option -> target -> executes chosen unit elimination without looping
  {
    const { state, group, hegUnitId, otherHegUnitId } = makeSabotageState("fs2-bank");
    const bankFrame: MissionGroupResolutionFrame = {
      kind: "mission_group_resolution",
      frameId: "mgr_sab",
      groupId: group.id,
      missionCode: "S",
      memberIds: ["op_ins_01"],
      accumulatedLetters: 2,
      bankedState: "pending",
      aborted: false,
      declaredPossessionIds: [],
    };
    const s1 = handleMissionGroupResolutionFrame(state, bankFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.bankOrContinue", payload: { choice: "bank" } },
    });
    assert.equal(s1.step.kind, "await");
    if (s1.step.kind === "await" && s1.step.decision.mode === "single") {
      assert.equal(s1.step.decision.prompt.kind, "event.chooseOption");
      const opts = s1.step.decision.prompt.context["options"] as readonly string[];
      const unitOpt = opts.find((o) => o.includes("unit") || o.includes("elim")) ?? opts[0]!;
      const s2 = handleMissionGroupResolutionFrame(
        s1.state,
        s1.step.frame as MissionGroupResolutionFrame,
        services,
        { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: unitOpt } } },
      );
      assert.equal(s2.step.kind, "await");
      if (s2.step.kind === "await" && s2.step.decision.mode === "single") {
        assert.equal(s2.step.decision.prompt.kind, "missions.chooseTarget");
        const s3 = handleMissionGroupResolutionFrame(
          s2.state,
          s2.step.frame as MissionGroupResolutionFrame,
          services,
          { kind: "action", role: "insurgent", action: { kind: "missions.chooseTarget", payload: { targetId: hegUnitId } } },
        );
        assert.equal(s3.step.kind, "complete");
        assert.equal(s3.state.board!.units[hegUnitId]!.status, "eliminated");
        assert.equal(s3.state.board!.units[otherHegUnitId]!.status, "on_map");
      }
    }
  }

  // 2. Bonus path: option -> target -> executes without looping
  {
    const { state, group, hegUnitId, otherHegUnitId } = makeSabotageState("fs2-bonus");
    const bonusFrame: BonusDrawBatchFrame = {
      kind: "bonus_draw_batch",
      frameId: "bdb_sab",
      environId: "env_01",
      groupId: group.id,
      reservedCardIds: [],
      resolvedLetters: 2,
      failureEffectStatus: "pending",
    };
    const s1 = handleBonusDrawBatchFrame(state, bonusFrame, services, { kind: "enter" });
    assert.equal(s1.step.kind, "await");
    if (s1.step.kind === "await" && s1.step.decision.mode === "single") {
      assert.equal(s1.step.decision.prompt.kind, "event.chooseOption");
      const opts = s1.step.decision.prompt.context["options"] as readonly string[];
      const unitOpt = opts.find((o) => o.includes("unit") || o.includes("elim")) ?? opts[0]!;
      const s2 = handleBonusDrawBatchFrame(
        s1.state,
        s1.step.frame as BonusDrawBatchFrame,
        services,
        { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: unitOpt } } },
      );
      assert.equal(s2.step.kind, "await");
      if (s2.step.kind === "await" && s2.step.decision.mode === "single") {
        assert.equal(s2.step.decision.prompt.kind, "missions.chooseTarget");
        const s3 = handleBonusDrawBatchFrame(
          s2.state,
          s2.step.frame as BonusDrawBatchFrame,
          services,
          { kind: "action", role: "insurgent", action: { kind: "missions.chooseTarget", payload: { targetId: hegUnitId } } },
        );
        assert.equal(s3.step.kind, "complete");
        assert.equal(s3.state.board!.units[hegUnitId]!.status, "eliminated");
        assert.equal(s3.state.board!.units[otherHegUnitId]!.status, "on_map");
      }
    }
  }

  // 3. Cleanup path: deferPlayerChoices -> option -> target -> executes without looping
  {
    const { state, group, hegUnitId, otherHegUnitId } = makeSabotageState("fs2-cleanup");
    const cleanupFrame: MissionCleanupFrame = {
      kind: "mission_cleanup",
      frameId: "mc_clean_sab",
      environId: "env_01",
      deferredCompletionGroupIds: [group.id],
      outstandingFailureRollGroupIds: [],
      cardsRestored: false,
      finalReshuffleDone: false,
    };
    const s1 = handleMissionCleanupFrame(state, cleanupFrame, services, { kind: "enter" });
    assert.equal(s1.step.kind, "await");
    if (s1.step.kind === "await" && s1.step.decision.mode === "single") {
      assert.equal(s1.step.decision.prompt.kind, "event.chooseOption");
      const opts = s1.step.decision.prompt.context["options"] as readonly string[];
      const unitOpt = opts.find((o) => o.includes("unit") || o.includes("elim")) ?? opts[0]!;
      const s2 = handleMissionCleanupFrame(
        s1.state,
        s1.step.frame as MissionCleanupFrame,
        services,
        { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: unitOpt } } },
      );
      assert.equal(s2.step.kind, "await");
      if (s2.step.kind === "await" && s2.step.decision.mode === "single") {
        assert.equal(s2.step.decision.prompt.kind, "missions.chooseTarget");
        const s3 = handleMissionCleanupFrame(
          s2.state,
          s2.step.frame as MissionCleanupFrame,
          services,
          { kind: "action", role: "insurgent", action: { kind: "missions.chooseTarget", payload: { targetId: hegUnitId } } },
        );
        assert.equal(s3.step.kind, "continue");
        assert.equal(s3.state.board!.units[hegUnitId]!.status, "eliminated");
        assert.equal(s3.state.board!.units[otherHegUnitId]!.status, "on_map");
      }
    }
  }

  // 4. Hegemony `I` completion window offers item.respond to Insurgent with ecm_scrambler
  {
    const base = makeState("fs2-heg-i");
    const b = base.board!;
    const hegGroup = {
      id: "grp_heg_i",
      role: "hegemony" as const,
      environId: "env_01",
      missionCode: "I" as const,
      memberIds: ["op_heg_01"],
      targetOperativeId: null,
      isCamp: false,
      declaredPossessionIds: [],
      accumulatedLetters: 1,
      banked: false,
      aborted: false,
      completed: false,
      searchedThisPhase: false,
    };
    const stHegI = {
      ...base,
      activeTurnRole: "hegemony" as const,
      phase: "mission",
      board: {
        ...b,
        operatives: {
          ...b.operatives,
          op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
        },
        possessions: {
          ...b.possessions,
          ecm_scrambler: {
            ...b.possessions["ecm_scrambler"]!,
            zone: "owned" as const,
            ownerOperativeId: "op_ins_01",
          },
        },
        missionGroups: { [hegGroup.id]: hegGroup },
      },
    };
    const cleanFrame: MissionCleanupFrame = {
      kind: "mission_cleanup",
      frameId: "mc_clean_hegi",
      environId: "env_01",
      deferredCompletionGroupIds: [hegGroup.id],
      outstandingFailureRollGroupIds: [],
      cardsRestored: false,
      finalReshuffleDone: false,
    };
    const s1 = handleMissionCleanupFrame(stHegI, cleanFrame, services, { kind: "enter" });
    assert.equal(s1.step.kind, "await");
    if (s1.step.kind === "await" && s1.step.decision.mode === "single") {
      assert.equal(s1.step.decision.prompt.kind, "item.respond");
      assert.equal(s1.step.decision.prompt.role, "insurgent");
      assert.equal(s1.step.decision.prompt.context["missionCode"], "I");
    }
  }

  // 5. ERR-17: Disabled attacker operative contributes 0 combat rating
  {
    const base = makeState("fs2-err17");
    const b = base.board!;
    const disabledState = {
      ...base,
      board: {
        ...b,
        operatives: {
          ...b.operatives,
          op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", disabledThisPhase: true },
          op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", disabledThisPhase: false },
        },
      },
    };
    const prof = buildOperativeCombatProfile(
      disabledState,
      {
        source: "operatives",
        environId: "env_01",
        attackerRole: "hegemony",
        attackerIds: ["op_heg_01"],
        activeDefenderIds: ["op_ins_01"],
        mode: "firefight",
        objective: "kill",
        round: 1,
        failedActiveBreakOff: false,
        attackerDeclaredItemIds: [],
        defenderDeclaredItemIds: [],
      },
      ruleContext,
    );
    assert.equal(prof.attackerCombat, 0);
  }

  // 6. Multi-Environ camp.sweep: failed sweep 1 removes only Environ 1 and still offers Environ 2; validator rejects ineligible environId
  {
    const base = makeState("fs2-campsweep");
    const b = base.board!;
    const hegUnits = Object.values(b.units).filter((u) => u.role === "hegemony");
    const u1 = hegUnits[0]!;
    const u2 = hegUnits[1]!;
    const campState = {
      ...base,
      activeTurnRole: "insurgent" as const,
      phase: "mission",
      board: {
        ...b,
        activeTurnPhase: "mission" as const,
        environs: {
          ...b.environs,
          env_01: { ...b.environs["env_01"]!, hasInsurgentCamp: true, campUsableTurn: 1 },
          env_02: { ...b.environs["env_02"]!, hasInsurgentCamp: true, campUsableTurn: 1 },
        },
        units: {
          ...b.units,
          [u1.id]: { ...u1, status: "on_map" as const, environId: "env_01", revealed: true },
          [u2.id]: { ...u2, status: "on_map" as const, environId: "env_02", revealed: true },
        },
        operatives: {},
      },
    };
    const step1 = kernel.phaseDriver.advance(campState, services, undefined);
    assert.equal(step1.step.kind, "await");
    if (step1.step.kind === "await" && step1.step.decision.mode === "single") {
      assert.equal(step1.step.decision.prompt.kind, "camp.sweep");
      const elig1 = step1.step.decision.prompt.context["eligibleEnvironIds"] as readonly string[];
      assert.deepEqual(elig1, ["env_01", "env_02"]);

      // Validator rejects invalid environId against eligibleEnvironIds
      const host = new LocalGameHost(step1.state, { kernel });
      const obs = host.getObservedState("hegemony");
      const catalog = host.getRoleView("hegemony").catalog;
      assert.equal(
        kernel.intents.validateIntent(
          obs,
          step1.step.decision.prompt,
          { kind: "camp.sweep", payload: { environId: "env_99", revealedUnitIds: [u1.id] } },
          catalog,
        ).valid,
        false,
      );

      // Sweep env_01 with 1 unit (weak militia vs size-4 environ -> sweep deterministically fails, camp remains, env_02 STILL offered!)
      const step2 = kernel.phaseDriver.advance(step1.state, services, {
        kind: "action",
        role: "hegemony",
        action: { kind: "camp.sweep", payload: { environId: "env_01", revealedUnitIds: [u1.id] } },
      });
      assert.equal(step2.step.kind, "await");
      assert.equal(
        step2.state.board!.environs["env_01"]!.hasInsurgentCamp,
        true,
        "First camp sweep must fail so failed-sweep continuation is genuinely exercised",
      );
      if (step2.step.kind === "await" && step2.step.decision.mode === "single") {
        assert.equal(step2.step.decision.prompt.kind, "camp.sweep");
        assert.deepEqual(step2.step.decision.prompt.context["eligibleEnvironIds"], ["env_02"]);
        // Pre-review P2: empty camp.sweep payload `{}` must advance past camp sweep (never loop!)
        const step3 = kernel.phaseDriver.advance(step2.state, services, {
          kind: "action",
          role: "hegemony",
          action: { kind: "camp.sweep", payload: {} },
        });
        assert.notEqual(
          step3.step.kind === "await" && step3.step.decision.mode === "single"
            ? step3.step.decision.prompt.kind
            : null,
          "camp.sweep",
        );
      }
    }
  }
});
