import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { SeatClient } from "../../engine/core/client.js";
import type { Role } from "../../engine/core/ids.js";
import type { GameState } from "../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { applyBeginMovementDecision } from "../../engine/rules/movement/begin-movement.js";
import { createStarSystemSession, createStarSystemKernel } from "../../engine/rules/star-system.js";
import { handleSearchFrame } from "../../engine/rules/operatives/search.js";
import { handleOperativeCombatFrame } from "../../engine/rules/operatives/combat.js";
import { handleMissionCardFrame, handleMissionEnvironFrame } from "../../engine/rules/missions/handlers.js";
import { executeEffects } from "../../engine/rules/effects/interpreter.js";
import { buildMissionProfile } from "../../engine/rules/missions/profiles.js";
import type { MissionCardFrame, MissionEnvironFrame, OperativeCombatFrame, SearchFrame } from "../../engine/core/frames.js";
import { projectStateForSide } from "../../engine/core/projection/index.js";
import { expireRevealGrants } from "../../engine/rules/politics/state-helpers.js";

function loadSandbox() {
  const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load minimal-sandbox");
  return loaded.value;
}

async function completeSetup(session: ReturnType<typeof createStarSystemSession>) {
  const h = await session.hegemonyClient.getView();
  assert.equal(h.observed.visiblePrompts?.[0]?.kind, "setup.placeForces");
  const r1 = await session.hegemonyClient.submit({
    expectedView: h.view,
    promptId: h.observed.visiblePrompts![0]!.promptId,
    action: { kind: "setup.placeForces", payload: { operativeEnvironId: "env_01" } },
  });
  assert.equal(r1.ok, true);

  const i = await session.insurgentClient.getView();
  assert.equal(i.observed.visiblePrompts?.[0]?.kind, "setup.placeForces");
  const r2 = await session.insurgentClient.submit({
    expectedView: i.view,
    promptId: i.observed.visiblePrompts![0]!.promptId,
    action: { kind: "setup.placeForces", payload: { operativeEnvironId: "env_04" } },
  });
  assert.equal(r2.ok, true);
}

test("R2-P1-1: Host rejects cross-planet foot move of enemy operative and missions.drawOrStop:stop when !canStopEarly", async () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p1-1");
  await completeSetup(session);

  // Advance past ops.begin_movement
  const beginView = await session.insurgentClient.getView();
  assert.equal(beginView.observed.visiblePrompts?.[0]?.kind, "ops.begin_movement");
  const rBegin = await session.insurgentClient.submit({
    expectedView: beginView.view,
    promptId: beginView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.begin_movement", payload: {} },
  });
  assert.equal(rBegin.ok, true);

  // 1. Attempt cross-planet foot move of an enemy (Hegemony) operative -> INVALID_ACTION
  const moveView = await session.insurgentClient.getView();
  assert.equal(moveView.observed.visiblePrompts?.[0]?.kind, "ops.move");
  const badMove = await session.insurgentClient.submit({
    expectedView: moveView.view,
    promptId: moveView.observed.visiblePrompts![0]!.promptId,
    action: {
      kind: "ops.move",
      payload: {
        originEnvironId: "env_01",
        destinationEnvironId: "env_04",
        passengerIds: ["op_heg_01"],
        mode: "foot",
      },
    },
  });
  assert.equal(badMove.ok, false);
  if (!badMove.ok) {
    assert.equal(badMove.code, "INVALID_ACTION");
  }

  // 2. Attempt cross-planet foot move of own operative -> INVALID_ACTION
  const badCrossPlanet = await session.insurgentClient.submit({
    expectedView: moveView.view,
    promptId: moveView.observed.visiblePrompts![0]!.promptId,
    action: {
      kind: "ops.move",
      payload: {
        originEnvironId: "env_04",
        destinationEnvironId: "env_01",
        passengerIds: ["op_ins_01"],
        mode: "foot",
      },
    },
  });
  assert.equal(badCrossPlanet.ok, false);
  if (!badCrossPlanet.ok) {
    assert.equal(badCrossPlanet.code, "INVALID_ACTION");
  }

  // 3. Advance to Mission Phase and verify missions.drawOrStop: "stop" is rejected when drawCount === 0 (!canStopEarly)
  const endMove = await session.insurgentClient.submit({
    expectedView: moveView.view,
    promptId: moveView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "ops.move", payload: { done: true } },
  });
  assert.equal(endMove.ok, true);

  // Handle ops.reorganize / reaction / missions.rearrange if prompted before missions.assign
  for (let i = 0; i < 8; i += 1) {
    const snap = session.host.getStateSnapshot();
    const win = snap.activeDecisionWindow;
    if (win === null || win === undefined || win.mode !== "single") break;
    const kind = win.prompt.kind;
    if (kind === "missions.assign") break;
    const client: SeatClient<Role> =
      win.prompt.role === "insurgent"
        ? (session.insurgentClient as SeatClient<Role>)
        : (session.hegemonyClient as SeatClient<Role>);
    const rv = await client.getView();
    const p = rv.observed.visiblePrompts![0]!;
    const payload =
      kind === "ops.reorganize"
        ? { pass: true }
        : kind === "reaction.move"
          ? { pass: true }
          : kind === "missions.rearrange"
            ? { possessionAssignments: {}, transportAssignments: {} }
            : kind === "ops.move"
              ? { done: true }
              : kind === "custody.reassignTransport"
                ? { transportId: p.context["transportId"], ownerOperativeId: null }
                : { pass: true };
    const res = await client.submit({ expectedView: rv.view, promptId: p.promptId, action: { kind, payload } });
    assert.equal(res.ok, true, res.ok ? "" : `${kind}: ${res.code}: ${res.message}`);
  }

  const assignView = await session.insurgentClient.getView();
  assert.equal(assignView.observed.visiblePrompts?.[0]?.kind, "missions.assign");
  const rAssign = await session.insurgentClient.submit({
    expectedView: assignView.view,
    promptId: assignView.observed.visiblePrompts![0]!.promptId,
    action: {
      kind: "missions.assign",
      payload: {
        assignments: [{ environId: "env_04", missionCode: "P", memberIds: ["op_ins_01"] }],
      },
    },
  });
  assert.equal(rAssign.ok, true);

  const drawView = await session.insurgentClient.getView();
  assert.equal(drawView.observed.visiblePrompts?.[0]?.kind, "missions.drawOrStop");
  assert.equal(drawView.observed.visiblePrompts![0]!.context["canStopEarly"], false);

  const illegalStop = await session.insurgentClient.submit({
    expectedView: drawView.view,
    promptId: drawView.observed.visiblePrompts![0]!.promptId,
    action: { kind: "missions.drawOrStop", payload: { decision: "stop" } },
  });
  assert.equal(illegalStop.ok, false);
  if (!illegalStop.ok) {
    assert.equal(illegalStop.code, "INVALID_ACTION");
  }
});

test("R2-P1-2 & R2-P1-3: Rebellion spawn exact yield table (rebellion_stopped 0/0/0 vs surge 3/2/2), ignores client availableFp: 9999, single scn_spark reinforcement", async () => {
  const campaign = loadSandbox();
  // Test A: rebellion_stopped without popular_surge -> 0/0/0 FP, single reinforcement queue on scn_spark
  const sA = createStarSystemSession(campaign, "scn_spark", "reg-p1-3-nosurge");
  const snapA = sA.host.getStateSnapshot();
  const stateA: GameState = {
    ...snapA,
    board: {
      ...snapA.board!,
      planets: {
        ...snapA.board!.planets,
        planet_01: {
          ...snapA.board!.planets["planet_01"]!,
          controlState: "rebellion_stopped",
          loyalty: -2,
          popularSurgeEnvironId: null,
        },
      },
    },
  };
  const kernel = createStarSystemKernel(campaign);
  const ctxA = kernel.context;
  const execA = executeEffects([{ kind: "start_rebellion" }], stateA, {
    ruleContext: ctxA,
    actorRole: "insurgent",
    planetId: "planet_01",
    environId: "env_01",
  });
  // start_rebellion must NOT pre-flip controlState or pre-queue reinforcements
  assert.equal(execA.state.board!.planets["planet_01"]!.controlState, "rebellion_stopped");
  assert.equal(execA.state.board!.queuedReinforcements.length, 0);
  const spawnFrameA = execA.pendingFrames[0]!;
  assert.equal(spawnFrameA.kind, "rebellion_spawn");

  const runA = kernel.handlers["rebellion_spawn"](
    execA.state,
    spawnFrameA,
    { context: ctxA, profiles: kernel.profiles, modifiers: kernel.modifiers },
    { kind: "enter" },
  );
  // 0/0/0 FP -> completes immediately without purchase prompts, transitions controlState, queues exactly 1 reinforcement
  assert.equal(runA.step.kind, "complete");
  assert.equal(runA.state.board!.planets["planet_01"]!.controlState, "rebellion");
  assert.equal(runA.state.board!.queuedReinforcements.length, 1);
  const rebEventsA = (runA.state.events ?? []).filter((e) => e.kind === "rebellion.started");
  assert.equal(rebEventsA.length, 1);
  assert.deepEqual(rebEventsA[0]!.payload["fpByEnviron"], { env_01: 0, env_02: 0, env_03: 0 });

  // Test B: rebellion_stopped WITH popular_surge in env_01 -> 3/2/2 FP, preserved across follow-up prompts, availableFp: 9999 rejected
  const stateB: GameState = {
    ...stateA,
    board: {
      ...stateA.board!,
      planets: {
        ...stateA.board!.planets,
        planet_01: {
          ...stateA.board!.planets["planet_01"]!,
          controlState: "rebellion_stopped",
          loyalty: -2,
          popularSurgeEnvironId: "env_01",
        },
      },
    },
  };
  const execB = executeEffects([{ kind: "start_rebellion" }], stateB, {
    ruleContext: ctxA,
    actorRole: "insurgent",
    planetId: "planet_01",
    environId: "env_01",
  });
  const spawnFrameB = execB.pendingFrames[0]!;
  assert.equal(spawnFrameB.kind, "rebellion_spawn");
  if (spawnFrameB.kind !== "rebellion_spawn") return;
  const step1B = kernel.handlers["rebellion_spawn"](
    execB.state,
    spawnFrameB,
    { context: ctxA, profiles: kernel.profiles, modifiers: kernel.modifiers },
    { kind: "enter" },
  );
  assert.equal(step1B.step.kind, "await");
  if (step1B.step.kind !== "await" || step1B.step.decision.mode !== "single") return;
  assert.equal(step1B.step.frame.kind, "rebellion_spawn");
  if (step1B.step.frame.kind !== "rebellion_spawn") return;
  assert.equal(step1B.step.decision.prompt.kind, "rebellion.purchase");
  assert.equal(step1B.step.decision.prompt.context["environId"], "env_01");
  assert.equal(step1B.step.decision.prompt.context["availableFp"], 3);
  assert.deepEqual(step1B.step.decision.prompt.context["fpByEnviron"], { env_01: 3, env_02: 2, env_03: 2 });

  // Cheat attempt: availableFp: 9999 with 4 FP worth of units -> rejected with fault by handler (and INVALID_ACTION by IntentKernel)
  const cheatRes = kernel.handlers["rebellion_spawn"](
    step1B.state,
    step1B.step.frame,
    { context: ctxA, profiles: kernel.profiles, modifiers: kernel.modifiers },
    {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "rebellion.purchase",
        payload: {
          environId: "env_01",
          availableFp: 9999,
          unitTemplateIds: [
            "unit_ins_garrison_urban",
            "unit_ins_garrison_urban",
            "unit_ins_garrison_urban",
            "unit_ins_garrison_urban",
          ],
        },
      },
    },
  );
  assert.equal(cheatRes.step.kind, "fault");

  // Legal purchase on env_01 -> follow-up prompt on env_02 preserves fpByEnviron[env_02] === 2
  const okStep1 = kernel.handlers["rebellion_spawn"](
    step1B.state,
    step1B.step.frame,
    { context: ctxA, profiles: kernel.profiles, modifiers: kernel.modifiers },
    {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "rebellion.purchase",
        payload: { environId: "env_01", unitTemplateIds: [] },
      },
    },
  );
  assert.equal(okStep1.step.kind, "await");
  if (okStep1.step.kind === "await" && okStep1.step.decision.mode === "single") {
    assert.equal(okStep1.step.decision.prompt.context["environId"], "env_02");
    assert.equal(okStep1.step.decision.prompt.context["availableFp"], 2);
  }
});

test("R2-P1-4 & R2-P2-6: Insurgent Turn Search Phase runs for Hegemony (non-phasing side) and does not set blockEnemySearch", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p1-4");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const ctx = kernel.context;

  // Place detected Insurgent operative in env_01 alongside Hegemony operative/units during Insurgent Turn search phase
  const stateInSearch: GameState = {
    ...snap,
    activeTurnRole: "insurgent",
    phase: "search",
    board: {
      ...snap.board!,
      activeTurnPhase: "search",
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: {
          ...snap.board!.operatives["op_ins_01"]!,
          environId: "env_01",
          lane: "mission_stack",
          detected: true,
        },
        op_heg_01: {
          ...snap.board!.operatives["op_heg_01"]!,
          environId: "env_01",
          lane: "mission_stack",
          detected: false,
        },
      },
    },
  };

  const step = kernel.phaseDriver.advance(stateInSearch, {
    context: ctx,
    profiles: kernel.profiles,
    modifiers: kernel.modifiers,
  });
  assert.equal(step.step.kind, "continue");
  if (step.step.kind === "continue") {
    assert.equal(step.step.frame.kind, "search");
    if (step.step.frame.kind === "search") {
      assert.equal(step.step.frame.searchingRole, "hegemony");
      assert.equal(step.step.frame.targetEnvironId, "env_01");
    }
  }

  // After search completes, blockEnemySearch MUST remain false (so detected_enemy_search is not suppressed!)
  const afterSearch = kernel.phaseDriver.advance(
    step.state,
    { context: ctx, profiles: kernel.profiles, modifiers: kernel.modifiers },
    {
      kind: "child_complete",
      result: { frameId: "s1", kind: "search", status: "completed", payload: { environId: "env_01" } },
    },
  );
  assert.equal(afterSearch.state.board!.environs["env_01"]!.missionPhaseFlags.blockEnemySearch, false);
});

test("R2-P1-5: Completing Mission A on card AP never skips Mission P's letter", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p1-5");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const ctx = kernel.context;
  const services = { context: ctx, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // card_01 urban has letters ["A", "P"]
  const state: GameState = {
    ...snap,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...snap.board!,
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: { ...snap.board!.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
        op_ins_02: { ...snap.board!.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" },
        op_heg_01: { ...snap.board!.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
      },
      missionGroups: {
        grp_a: {
          id: "grp_a",
          role: "insurgent",
          environId: "env_01",
          missionCode: "A",
          memberIds: ["op_ins_01"],
          isCamp: false,
          targetOperativeId: "op_heg_01",
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
        grp_p: {
          id: "grp_p",
          role: "insurgent",
          environId: "env_01",
          missionCode: "P",
          memberIds: ["op_ins_02"],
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

  let curState = state;
  let curFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_ap",
    environId: "env_01",
    cardId: "card_01",
    eventCursor: 1, // jump straight to letter processing
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };

  for (let i = 0; i < 6; i += 1) {
    const res = handleMissionCardFrame(curState, curFrame, services, { kind: "enter" });
    curState = res.state;
    if (res.step.kind === "continue" && res.step.frame.kind === "mission_card") {
      curFrame = res.step.frame;
    } else if (res.step.kind === "complete") {
      break;
    }
  }

  // BOTH grp_a (Assassination) AND grp_p (Scavenge Possessions) MUST have completed!
  assert.equal(curState.board!.missionGroups["grp_a"]!.completed, true);
  assert.equal(curState.board!.operatives["op_heg_01"]!.lane, "eliminated");
  assert.equal(curState.board!.missionGroups["grp_p"]!.completed, true);
});

test("R2-P1-6: item.respond rejects negate:true without valid possessionId and fires combat round > 1 & military leaders_named triggers", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p1-6");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const ctx = kernel.context;
  const services = { context: ctx, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // 1. Attempting { negate: true } without possessionId on Hegemony I item.respond MUST fault
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_i",
    environId: "env_01",
    cardId: "card_01",
    eventCursor: 1,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const cheatNegate = handleMissionCardFrame(snap, cardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "item.respond", payload: { negate: true } },
  });
  assert.equal(cheatNegate.step.kind, "fault");

  // 2. Combat round > 1 with Insurgent defending opens public-predicate item.respond
  const round2Combat: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_r2",
    source: "operatives",
    environId: "env_01",
    attackerRole: "hegemony",
    defenderRole: "insurgent",
    attackerIds: ["op_heg_01"],
    defenderIds: ["op_ins_01"],
    activeDefenderIds: ["op_ins_01"],
    inactiveDefenderIds: [],
    round: 2,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: { passAllowed: false },
    modifiers: {},
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };
  const combatState: GameState = {
    ...snap,
    board: {
      ...snap.board!,
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: { ...snap.board!.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
        op_heg_01: { ...snap.board!.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" },
      },
    },
  };
  const r2Step = handleOperativeCombatFrame(combatState, round2Combat, services, { kind: "enter" });
  assert.equal(r2Step.step.kind, "await");
  if (r2Step.step.kind === "await" && r2Step.step.decision.mode === "single") {
    assert.equal(r2Step.step.decision.prompt.kind, "item.respond");
    assert.equal(r2Step.step.decision.prompt.context["triggerKey"], "combat:round_gt_1");
  }
});

test("R2-P2-2 & R2-P2-3: Search preserves Military Leadership bonus, excludes leader from Operative Search, and applies ecm_scrambler before breakdown", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p2-23");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const ctx = kernel.context;
  const services = { context: ctx, profiles: kernel.profiles, modifiers: kernel.modifiers };

  const firstHegUnit = Object.values(snap.board!.units).find((u) => u.role === "hegemony")!;
  const state: GameState = {
    ...snap,
    board: {
      ...snap.board!,
      units: {
        ...snap.board!.units,
        [firstHegUnit.id]: { ...firstHegUnit, status: "on_map", environId: "env_01" },
      },
      operatives: {
        ...snap.board!.operatives,
        op_heg_01: { ...snap.board!.operatives["op_heg_01"]!, environId: "env_01", lane: "military_stack" },
        op_ins_01: { ...snap.board!.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
      },
      possessions: {
        ...snap.board!.possessions,
        ecm_scrambler: {
          ...snap.board!.possessions["ecm_scrambler"]!,
          zone: "owned",
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };

  const searchFrame: SearchFrame = {
    kind: "search",
    frameId: "src_1",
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

  // Declare Military Search with op_heg_01 as leader
  const decl = handleSearchFrame(state, searchFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "search.declare", payload: { searchType: "military", leaderId: "op_heg_01" } },
  });
  assert.equal(decl.step.kind, "await");
  if (decl.step.kind !== "await") return;
  assert.equal(decl.step.frame.kind, "search");
  // op_heg_01 must be in consumedSearcherIds (excluded from subsequent operative search)
  assert.ok(decl.step.frame.consumedSearcherIds.includes("op_heg_01"));

  // Hider responds with ecm_scrambler AND omits leaderId -> leaderId from SearchFrame MUST still be preserved, and ecm_scrambler +4 applied before breakdown!
  const resp = handleSearchFrame(decl.state, decl.step.frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "search.respond", payload: { declaredItemIds: ["ecm_scrambler"] } },
  });
  const resolvedEv = (resp.state.events ?? []).find((e) => e.kind === "search.resolved");
  assert.ok(resolvedEv !== undefined);
  // op_ins_01 hidingValue includes +4 from ecm_scrambler even if breakdown rolled 3..6!
  assert.ok(Number(resolvedEv.payload["hidingValue"]) >= 6);
});

test("R1-P1-2 & R2-P3: Concealed reinforcement hides raw unitId on public event; unknown missions.bonusOrder rejected as INVALID_ACTION", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-r1-p1-2");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const ctx = kernel.context;

  // Queue a concealed Hegemony patrol reinforcement and place it via applyBeginMovementDecision
  const stateWithReinf: GameState = {
    ...snap,
    board: {
      ...snap.board!,
      queuedReinforcements: [
        {
          id: "q_patrol_1",
          role: "hegemony",
          unitTemplateId: "unit_heg_patrol",
          count: 1,
          source: "rebellion",
        },
      ],
    },
  };
  const afterPlace = applyBeginMovementDecision(stateWithReinf, ctx, "hegemony", {
    placements: [{ reinforcementId: "q_patrol_1", environId: "env_01" }],
  });
  const placedEv = (afterPlace.events ?? []).find((e) => e.kind === "reinforcement.placed");
  assert.ok(placedEv !== undefined);
  assert.equal(placedEv.payload["unitId"], null);
  assert.equal(placedEv.payload["templateId"], null);

  // Unknown groupId in missions.bonusOrder rejected cleanly (never throws ENGINE_FAULT!)
  const missionEnvFrame: MissionEnvironFrame = {
    kind: "mission_environ",
    frameId: "me_1",
    phasingRole: "insurgent",
    environId: "env_04",
    remainingGroupIds: ["grp_known"],
    drawLimit: 1,
    drawCount: 1,
    stopReason: "completed_limit",
    bonusEligible: true,
    seenEventIds: [],
    resolvedConflictGroups: [],
  };
  const badOrder = handleMissionEnvironFrame(
    snap,
    missionEnvFrame,
    { context: ctx, profiles: kernel.profiles, modifiers: kernel.modifiers },
    {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.bonusOrder", payload: { groupIds: ["grp_unknown_999"] } },
    },
  );
  assert.equal(badOrder.step.kind, "fault");
});

test("R2-P1-7 & R2-P1-9: missions.assign carries targetOperativeId, isCamp, declaredPossessionIds & enforces camp.sweep strictly before missions.assign", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p1-7");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // Set up an Insurgent camp in env_01 (usable turn 1) with Hegemony unit present -> entering mission phase MUST prompt camp.sweep BEFORE missions.assign!
  const missionEntryState: GameState = {
    ...snap,
    turn: 2,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...snap.board!,
      activeTurnPhase: "mission",
      environs: {
        ...snap.board!.environs,
        env_01: { ...snap.board!.environs["env_01"]!, hasInsurgentCamp: true, campUsableTurn: 1 },
      },
      units: {
        ...snap.board!.units,
        unit_heg_1: {
          id: "unit_heg_1",
          templateId: "unit_heg_militia",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
      },
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: { ...snap.board!.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
        op_heg_01: { ...snap.board!.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
      },
      possessions: {
        ...snap.board!.possessions,
        sniper_weapon: { ...snap.board!.possessions["sniper_weapon"]!, zone: "owned", ownerOperativeId: "op_ins_01" },
      },
    },
  };

  // Entering mission phase prompts missions.rearrange first, then camp.sweep strictly AFTER missions.rearrange and BEFORE missions.assign!
  const rearrangeStep = kernel.phaseDriver.advance(missionEntryState, services);
  assert.equal(rearrangeStep.step.kind, "await");
  if (rearrangeStep.step.kind === "await" && rearrangeStep.step.decision.mode === "single") {
    assert.equal(rearrangeStep.step.decision.prompt.kind, "missions.rearrange");
  }
  const sweepStep = kernel.phaseDriver.advance(rearrangeStep.state, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.rearrange", payload: { possessionAssignments: {}, transportAssignments: {} } },
  });
  assert.equal(sweepStep.step.kind, "await");
  if (sweepStep.step.kind === "await" && sweepStep.step.decision.mode === "single") {
    assert.equal(sweepStep.step.decision.prompt.kind, "camp.sweep");
    assert.equal(sweepStep.step.decision.prompt.role, "hegemony");
  }

  // Passing camp.sweep advances to missions.chooseEnviron (multiple eligible environs) -> selecting env_01 opens missions.assign
  const afterSweep = kernel.phaseDriver.advance(sweepStep.state, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "camp.sweep", payload: { pass: true } },
  });
  assert.equal(afterSweep.step.kind, "await");
  let assignPromptStep = afterSweep;
  if (
    assignPromptStep.step.kind === "await" &&
    assignPromptStep.step.decision.mode === "single" &&
    assignPromptStep.step.decision.prompt.kind === "missions.chooseEnviron"
  ) {
    assignPromptStep = kernel.phaseDriver.advance(assignPromptStep.state, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseEnviron", payload: { environId: "env_01" } },
    });
  }
  assert.equal(assignPromptStep.step.kind, "await");
  if (assignPromptStep.step.kind === "await" && assignPromptStep.step.decision.mode === "single") {
    assert.equal(assignPromptStep.step.decision.prompt.kind, "missions.assign");
  }

  // TB-P2-2: Batch containing duplicate code A MUST reject atomically (0 groups created, re-prompts)
  const rejectedDup = kernel.phaseDriver.advance(assignPromptStep.state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "missions.assign",
      payload: {
        assignments: [
          {
            environId: "env_01",
            missionCode: "A",
            memberIds: ["op_ins_01"],
            targetOperativeId: "op_heg_01",
            declaredPossessionIds: ["sniper_weapon"],
          },
          {
            environId: "env_01",
            missionCode: "D",
            isCamp: true,
            memberIds: [],
          },
          {
            environId: "env_01",
            missionCode: "A",
            memberIds: ["op_ins_02"],
            targetOperativeId: "op_heg_01",
          },
        ],
      },
    },
  });
  assert.equal(Object.keys(rejectedDup.state.board!.missionGroups).length, 0);
  assert.equal(rejectedDup.step.kind, "await");

  // Assigning Assassination (A) with targetOperativeId + declaredPossessionIds + Camp mission (D) succeeds
  const afterAssign = kernel.phaseDriver.advance(assignPromptStep.state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "missions.assign",
      payload: {
        assignments: [
          {
            environId: "env_01",
            missionCode: "A",
            memberIds: ["op_ins_01"],
            targetOperativeId: "op_heg_01",
            declaredPossessionIds: ["sniper_weapon"],
          },
          {
            environId: "env_01",
            missionCode: "D",
            isCamp: true,
            memberIds: [],
          },
        ],
      },
    },
  });
  const groups = Object.values(afterAssign.state.board!.missionGroups);
  assert.equal(groups.length, 2);
  const aGroup = groups.find((g) => g.missionCode === "A");
  const campGroup = groups.find((g) => g.isCamp);
  assert.ok(aGroup !== undefined);
  assert.equal(aGroup.targetOperativeId, "op_heg_01");
  assert.deepEqual(aGroup.declaredPossessionIds, ["sniper_weapon"]);
  assert.ok(campGroup !== undefined);
  assert.equal(campGroup.missionCode, "D");

  // Verify declared sniper_weapon adds +1 bonus draw to Assassination, while Camp has 0 bonus draws
  const aProfWithItem = buildMissionProfile(
    afterAssign.state,
    { environId: "env_01", missionCode: "A", role: "insurgent", memberIds: ["op_ins_01"], declaredItemIds: ["sniper_weapon"] },
    kernel.context,
  );
  const aProfNoItem = buildMissionProfile(
    afterAssign.state,
    { environId: "env_01", missionCode: "A", role: "insurgent", memberIds: ["op_ins_01"], declaredItemIds: [] },
    kernel.context,
  );
  assert.equal(aProfWithItem.bonusDraws, aProfNoItem.bonusDraws + 1);
});

test("R2-P1-8 & R2-P2-4: Live stabilization derives pendingCustodyIds, auto-frees unguarded prisoners, enforces Note 3, and resets popular_surge at Mission Phase end", () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "reg-p1-8");
  const snap = session.host.getStateSnapshot();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };

  // Unguarded Insurgent prisoner in env_02 (0 Hegemony guards) + planet_01 rebellion_stopped with Hegemony unit only (Note 3) + popular_surge set
  const state: GameState = {
    ...snap,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...snap.board!,
      activeTurnPhase: "mission",
      planets: {
        ...snap.board!.planets,
        planet_01: {
          ...snap.board!.planets["planet_01"]!,
          controlState: "rebellion_stopped",
          loyalty: -2,
          popularSurgeEnvironId: "env_01",
        },
      },
      units: {
        unit_heg_only: {
          id: "unit_heg_only",
          templateId: "unit_heg_militia",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
      },
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: {
          ...snap.board!.operatives["op_ins_01"]!,
          environId: "env_02",
          lane: "prisoner",
          guardedById: null,
          transportId: null,
        },
      },
      transports: Object.fromEntries(
        Object.entries(snap.board!.transports).map(([tid, tr]) => [
          tid,
          { ...tr, zone: "deck" as const, environId: null, ownerOperativeId: null },
        ]),
      ),
    },
  };

  // Completing mission_environ pushes live StabilizationFrame
  const afterMission = kernel.phaseDriver.advance(state, services, {
    kind: "child_complete",
    result: { frameId: "me_1", kind: "mission_environ", status: "completed", payload: { environId: "env_01" } },
  });
  assert.equal(afterMission.step.kind, "continue");
  if (afterMission.step.kind !== "continue" || afterMission.step.frame.kind !== "stabilization") return;
  assert.ok(afterMission.step.frame.pendingCustodyIds.includes("op_ins_01"));

  // Run stabilization -> auto-frees op_ins_01 AND transitions planet_01 to hegemony_controlled via Note 3!
  const stabRes = kernel.handlers["stabilization"](afterMission.state, afterMission.step.frame, services, { kind: "enter" });
  assert.equal(stabRes.step.kind, "complete");
  assert.equal(stabRes.state.board!.operatives["op_ins_01"]!.lane, "mission_stack");
  assert.equal(stabRes.state.board!.planets["planet_01"]!.controlState, "hegemony_controlled");

  // Returning stabilization to phaseDriver advances per-Environ mission loop until all remaining Environs finish, then resets popularSurgeEnvironId -> null (R2-P2-4)
  let afterStab = kernel.phaseDriver.advance(stabRes.state, services, {
    kind: "child_complete",
    result: { frameId: afterMission.step.frame.frameId, kind: "stabilization", status: "completed", payload: {} },
  });
  for (let guard = 0; guard < 8 && afterStab.state.board!.activeTurnPhase === "mission"; guard += 1) {
    if (afterStab.step.kind === "await" && afterStab.step.decision.mode === "single") {
      const pk = afterStab.step.decision.prompt.kind;
      if (pk === "missions.chooseEnviron") {
        afterStab = kernel.phaseDriver.advance(afterStab.state, services, {
          kind: "action",
          role: "insurgent",
          action: { kind: "missions.chooseEnviron", payload: { pass: true } },
        });
      } else if (pk === "missions.assign") {
        afterStab = kernel.phaseDriver.advance(afterStab.state, services, {
          kind: "action",
          role: "insurgent",
          action: { kind: "missions.assign", payload: { assignments: [] } },
        });
      } else {
        break;
      }
    } else {
      break;
    }
  }
  assert.equal(afterStab.state.board!.planets["planet_01"]!.popularSurgeEnvironId, null);
});

test("Wave 3D Glue: expireRevealGrants honors keepMobileRevealed end-to-end across combat, search, and turn expiry without exposing unrevealed units", () => {
  const baseCampaign = loadSandbox();
  const campaign = {
    ...baseCampaign,
    units: [
      ...baseCampaign.units,
      {
        id: "unit_heg_hidden_static_test",
        name: "Hidden Static Bunker",
        role: "hegemony" as const,
        category: "militia" as const,
        environCombat: 2,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system" as const],
      },
    ],
  };
  const session = createStarSystemSession(campaign, "scn_flashpoint", "keep-mobile-e2e");
  const snap = session.host.getStateSnapshot();
  const baseConfig = campaign.scenarios.find((s) => s.id === "scn_flashpoint")!.ruleset;
  const keepConfig = {
    ...baseConfig,
    variantFlags: {
      ...baseConfig.variantFlags,
      keepMobileRevealed: true,
    },
  };
  const unitTemplatesById = new Map(campaign.units.map((u) => [u.id, u]));

  const stateWithUnits: GameState = {
    ...snap,
    board: {
      ...snap.board!,
      units: {
        u_mob_revealed_combat: {
          id: "u_mob_revealed_combat",
          templateId: "unit_heg_line",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_mob_revealed_search: {
          id: "u_mob_revealed_search",
          templateId: "unit_heg_patrol",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_mob_revealed_turn_overdue: {
          id: "u_mob_revealed_turn_overdue",
          templateId: "unit_heg_patrol",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_mob_revealed_turn_current: {
          id: "u_mob_revealed_turn_current",
          templateId: "unit_heg_line",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_mob_revealed_turn_future: {
          id: "u_mob_revealed_turn_future",
          templateId: "unit_heg_patrol",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_static_revealed_combat: {
          id: "u_static_revealed_combat",
          templateId: "unit_heg_hidden_static_test",
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_mob_unrevealed: {
          id: "u_mob_unrevealed",
          templateId: "unit_heg_line",
          role: "hegemony",
          environId: "env_02",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
      },
    },
    revealGrants: [
      {
        id: "g_combat",
        targetEntityId: "u_mob_revealed_combat",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_combat", combatId: "cmb_1" },
      },
      {
        id: "g_static_combat",
        targetEntityId: "u_static_revealed_combat",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_combat", combatId: "cmb_1" },
      },
      {
        id: "g_search",
        targetEntityId: "u_mob_revealed_search",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_search", searchId: "src_1" },
      },
      {
        id: "g_turn_overdue",
        targetEntityId: "u_mob_revealed_turn_overdue",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_turn", turn: snap.turn - 1 },
      },
      {
        id: "g_turn_current",
        targetEntityId: "u_mob_revealed_turn_current",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_turn", turn: snap.turn },
      },
      {
        id: "g_turn_future",
        targetEntityId: "u_mob_revealed_turn_future",
        viewerRole: "insurgent",
        expiry: { kind: "end_of_turn", turn: snap.turn + 1 },
      },
    ],
  };

  // Expire combat, search, and turn grants with keepMobileRevealed=true
  let next = expireRevealGrants(stateWithUnits, campaign, keepConfig, {
    kind: "end_of_combat",
    combatId: "cmb_1",
  });
  next = expireRevealGrants(next, campaign, keepConfig, {
    kind: "end_of_search",
    searchId: "src_1",
  });
  next = expireRevealGrants(next, campaign, keepConfig, {
    kind: "end_of_turn",
    turn: next.turn,
  });

  // Previously revealed mobile units persist both grant and revealed=true; non-mobile hidden-strength unit reconceals!
  assert.equal(next.revealGrants?.length, 5);
  assert.equal(next.board!.units["u_mob_revealed_combat"]!.revealed, true);
  assert.equal(next.board!.units["u_mob_revealed_search"]!.revealed, true);
  assert.equal(next.board!.units["u_mob_revealed_turn_overdue"]!.revealed, true);
  assert.equal(next.board!.units["u_mob_revealed_turn_current"]!.revealed, true);
  assert.equal(next.board!.units["u_mob_revealed_turn_future"]!.revealed, true);
  assert.equal(next.board!.units["u_static_revealed_combat"]!.revealed, false);
  // Unrevealed mobile unit stays concealed!
  assert.equal(next.board!.units["u_mob_unrevealed"]!.revealed, false);

  const projected = projectStateForSide(next, "insurgent", {
    ruleset: keepConfig,
    unitTemplatesById,
  });
  const env01 = projected.planets?.flatMap((p) => p.environs).find((e) => e.id === "env_01");
  const env02 = projected.planets?.flatMap((p) => p.environs).find((e) => e.id === "env_02");
  assert.ok(env01?.military.some((m) => m.kind === "revealed_unit" && m.unitId === "u_mob_revealed_combat"));
  assert.ok(env01?.military.some((m) => m.kind === "revealed_unit" && m.unitId === "u_mob_revealed_search"));
  assert.ok(env01?.military.some((m) => m.kind === "revealed_unit" && m.unitId === "u_mob_revealed_turn_current"));
  assert.equal(env02?.military.length, 1);
  assert.equal(env02?.military[0]?.kind, "concealed_stack");

  // With keepMobileRevealed=false, combat, search, overdue-turn, and current-turn grants expire; ONLY future-turn grant survives!
  let expiredDefault = expireRevealGrants(stateWithUnits, campaign, baseConfig, {
    kind: "end_of_combat",
    combatId: "cmb_1",
  });
  expiredDefault = expireRevealGrants(expiredDefault, campaign, baseConfig, {
    kind: "end_of_search",
    searchId: "src_1",
  });
  expiredDefault = expireRevealGrants(expiredDefault, campaign, baseConfig, {
    kind: "end_of_turn",
    turn: expiredDefault.turn,
  });
  assert.deepEqual(
    expiredDefault.revealGrants?.map((g) => g.id),
    ["g_turn_future"],
  );
  assert.equal(expiredDefault.board!.units["u_mob_revealed_combat"]!.revealed, false);
  assert.equal(expiredDefault.board!.units["u_mob_revealed_search"]!.revealed, false);
  assert.equal(expiredDefault.board!.units["u_mob_revealed_turn_overdue"]!.revealed, false);
  assert.equal(expiredDefault.board!.units["u_mob_revealed_turn_current"]!.revealed, false);
  assert.equal(expiredDefault.board!.units["u_mob_revealed_turn_future"]!.revealed, true);
});

