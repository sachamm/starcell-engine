import assert from "node:assert/strict";
import test from "node:test";
import { planOrbitalArrival } from "../../../engine/core/arrival.js";
import type { CampaignPack, CharacterDef, MissionDef, TransportDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import { deepCloneJson } from "../../../engine/core/canonical.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { MilitaryCombatFrame, ProvinceSpaceCombatFrame } from "../../../engine/core/frames.js";
import { projectPrompts } from "../../../engine/core/projection/prompts.js";
import type { GameState, MissionGroupState, OperativeState, StarSystemBoardState, UnitState } from "../../../engine/core/state.js";
import { militaryCombatFrameHandler } from "../../../engine/rules/military/military-combat.js";
import { handleProvinceTransitInterruptFrame, type ProvinceFlightFrame } from "../../../engine/rules/province/orbital-detection.js";
import { handleProvinceSpaceCombatFrame } from "../../../engine/rules/province/space-combat.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

function makeProvinceContext(overrides?: {
  readonly extraCharacters?: readonly CharacterDef[];
  readonly substituteTemplates?: readonly CharacterDef[];
  readonly extraTransports?: readonly TransportDef[];
  readonly extraUnits?: readonly UnitTemplateDef[];
  readonly extraMissions?: readonly MissionDef[];
  readonly detectionOptional?: boolean;
}) {
  const base = createWs3aTestHarness("scn_test_early", 77);
  const campaign: CampaignPack = {
    ...base.context.campaign,
    characters: [...base.context.campaign.characters, ...(overrides?.extraCharacters ?? [])],
    ...(overrides?.substituteTemplates !== undefined ? { substituteTemplates: overrides.substituteTemplates } : {}),
    units: [...base.context.campaign.units, ...(overrides?.extraUnits ?? [])],
    missions: [...base.context.campaign.missions, ...(overrides?.extraMissions ?? [])],
    possessions: {
      ...base.context.campaign.possessions,
      transports: [...base.context.campaign.possessions.transports, ...(overrides?.extraTransports ?? [])],
    },
  };
  const ruleset = {
    ...base.context.ruleset,
    config: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      ...base.context.ruleset.config,
      tier: "province" as const,
      corrections: {
        ...base.context.ruleset.config.corrections,
        ...(overrides?.detectionOptional !== undefined
          ? {
              detectionDeclineMode: overrides.detectionOptional
                ? ("optional_decline_clears_on_departure" as const)
                : ("mandatory_when_eligible" as const),
            }
          : {}),
      },
    },
  };
  const context = { ...base.context, campaign, ruleset };
  const services = { ...base.services, context };
  const board = base.state.board!;
  const state: GameState = {
    ...base.state,
    activeTurnRole: "insurgent",
    board: {
      ...board,
      province: {
        clock: {
          gameTurn: 1,
          turnSlot: 1,
          activeRole: "insurgent",
          phase: "space_combat",
          segment: "space_combat",
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          interruptStack: [],
        },
        orbits: {},
        sovereigns: {},
        openFleetBattleFoughtPlanetIds: [],
      },
    },
  };
  return { state, context, services };
}

test("W3B1-3: cmd_tiberius_varn space combat shift trait shifts column right on attack and left on defense", () => {
  const varn: CharacterDef = {
    id: "cmd_tiberius_varn",
    name: "Commander Tiberius Varn",
    role: "hegemony",
    characterClass: "commander",
    combat: 3,
    endurance: 4,
    intelligence: 3,
    leadership: 2,
    spaceLeadership: 2,
    groundLeadership: 2,
    diplomacy: 1,
    navigation: 2,
    traits: [
      {
        id: "tr_varn_space_shift",
        label: "Fleet Tactician",
        boostable: false,
        trigger: "on_military_combat",
        effects: [{ kind: "modify_stat", stat: "military_combat_shift", delta: 1, appliesTo: "owner_force", duration: "combat" }],
      },
    ],
  };
  const baselinePeer: CharacterDef = {
    ...varn,
    id: "cmd_baseline_peer",
    name: "Baseline Peer",
    traits: [],
  };
  const cruiserTpl: UnitTemplateDef = {
    id: "tpl_cruiser_w3",
    name: "Line Cruiser",
    role: "hegemony",
    category: "space",
    unitClass: "space",
    environCombat: 0,
    spaceCombat: 2,
    mobile: true,
    hiddenStrength: false,
    forcePointCost: 4,
    availableTiers: ["province"],
  };
  const insCruiserTpl: UnitTemplateDef = {
    ...cruiserTpl,
    id: "tpl_ins_cruiser_w3",
    role: "insurgent",
  };

  const runWithLeader = (leaderId: string, side: "attacker" | "defender") => {
    const { state: baseState, services } = makeProvinceContext({
      extraCharacters: [varn, baselinePeer],
      extraUnits: [cruiserTpl, insCruiserTpl],
    });
    const hegShip: UnitState = {
      id: "u_heg_ship_1",
      templateId: cruiserTpl.id,
      role: "hegemony",
      status: "in_orbit",
      environId: null,
      originEnvironId: null,
      planetId: "planet_01",
      orbitalStackKind: "unintercepted",
      revealed: true,
      movedThisSegment: false,
      reactedThisSegment: false,
      creationOrdinal: 1,
    };
    const insShip: UnitState = {
      id: "u_ins_ship_1",
      templateId: insCruiserTpl.id,
      role: "insurgent",
      status: "in_orbit",
      environId: null,
      originEnvironId: null,
      planetId: "planet_01",
      orbitalStackKind: "unintercepted",
      revealed: true,
      movedThisSegment: false,
      reactedThisSegment: false,
      creationOrdinal: 2,
    };
    const op: OperativeState = {
      id: leaderId,
      role: "hegemony",
      lane: "military_stack",
      environId: null,
      planetId: "planet_01",
      currentMilitaryUnitId: hegShip.id,
      orbitalStackKind: "unintercepted",
      wounds: 0,
      detected: true,
      disabledThisPhase: false,
      actedThisTurn: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: null,
      activeModifiers: [],
    };
    const state: GameState = {
      ...baseState,
      board: {
        ...baseState.board!,
        units: { [hegShip.id]: hegShip, [insShip.id]: insShip },
        operatives: { [op.id]: op },
        province: {
          ...baseState.board!.province!,
          clock: { ...baseState.board!.province!.clock, activeRole: side === "attacker" ? "hegemony" : "insurgent" },
        },
      },
    };
    const frame: ProvinceSpaceCombatFrame = {
      kind: "province_space_combat",
      frameId: "frm_spc_trait",
      planetId: "planet_01",
      remainingPlanetIds: ["planet_01"],
      stage: "roll",
      battleId: "battle_1",
      targetKind: "open_fleet",
      attacker: side === "attacker" ? "hegemony" : "insurgent",
      attackerLeader: side === "attacker" ? leaderId : null,
      defenderLeader: side === "defender" ? leaderId : null,
    } as ProvinceSpaceCombatFrame;

    const out = handleProvinceSpaceCombatFrame(state, frame, services, { kind: "enter" });
    assert.equal(out.step.kind, "await");
    const nextFrame = out.step.frame as ProvinceSpaceCombatFrame & {
      resolution?: { profile: { finalColumnIndex: number; finalColumnKey: string; totalShift: number } };
    };
    assert.ok(nextFrame.resolution !== undefined);
    return nextFrame.resolution.profile;
  };

  // Attacking: Varn shifts +1 right over equal-leadership peer
  const atkPeer = runWithLeader("cmd_baseline_peer", "attacker");
  const atkVarn = runWithLeader("cmd_tiberius_varn", "attacker");
  assert.equal(atkVarn.finalColumnIndex, atkPeer.finalColumnIndex + 1);
  assert.equal(atkVarn.totalShift, atkPeer.totalShift + 1);

  // Defending: Varn shifts -1 left over equal-leadership peer
  const defPeer = runWithLeader("cmd_baseline_peer", "defender");
  const defVarn = runWithLeader("cmd_tiberius_varn", "defender");
  assert.equal(defVarn.finalColumnIndex, defPeer.finalColumnIndex - 1);
  assert.equal(defVarn.totalShift, defPeer.totalShift - 1);
});

test("W3B1-3: op_corin_hale orbital detection 8 -> 9 boundary shift including covert courier snapshot", () => {
  const corin: CharacterDef = {
    id: "op_corin_hale",
    name: "Corin Hale",
    role: "insurgent",
    combat: 2,
    endurance: 3,
    intelligence: 3,
    leadership: 1,
    diplomacy: 1,
    navigation: 4,
    traits: [
      {
        id: "tr_corin_evasion",
        label: "Slipstream Ace",
        boostable: false,
        trigger: "on_detection_check",
        effects: [{ kind: "modify_stat", stat: "evasion", delta: 1, appliesTo: "owner", duration: "passive" }],
      },
    ],
  };
  const baselinePilot: CharacterDef = {
    ...corin,
    id: "op_baseline_pilot",
    name: "Baseline Pilot",
    traits: [],
  };
  const fastCourier: TransportDef = {
    id: "trp_fast_courier",
    name: "Fast Courier",
    role: "insurgent",
    maneuver: 4,
    offense: 1,
    shields: 2,
    passengers: 3,
  };

  const runDetectionPrompt = (pilotId: string, opts?: { covertCourier?: boolean; courierEvasion?: number; disabled?: boolean }) => {
    const { state: baseState, services } = makeProvinceContext({
      extraCharacters: [corin, baselinePilot],
      extraTransports: [fastCourier],
      detectionOptional: true,
    });
    const pilot: OperativeState = {
      id: pilotId,
      role: "insurgent",
      lane: "in_transit",
      environId: null,
      planetId: "planet_01",
      wounds: 0,
      detected: false,
      disabledThisPhase: opts?.disabled === true,
      actedThisTurn: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: fastCourier.id,
      activeModifiers: [],
    };
    const state: GameState = {
      ...baseState,
      board: {
        ...baseState.board!,
        planets: {
          ...baseState.board!.planets,
          planet_01: {
            ...baseState.board!.planets["planet_01"]!,
            controlState: "hegemony_controlled",
            pdbLevel: 1,
            pdbStatus: "up",
          },
        },
        operatives: { [pilot.id]: pilot },
        transports: {
          [fastCourier.id]: {
            id: fastCourier.id,
            role: "insurgent",
            zone: "in_transit",
            environId: null,
            planetId: "planet_01",
            ownerOperativeId: pilot.id,
            damaged: false,
            movedThisSegment: false,
          },
        },
      },
    };
    const frame: ProvinceFlightFrame = {
      kind: "province_transit_interrupt",
      frameId: "frm_orb_det",
      role: "insurgent",
      planetId: "planet_01",
      leg: "arrival",
      transportId: fastCourier.id,
      pilotId,
      survivorIds: [pilotId],
      declaredItemIds: [],
      accumulatedDamage: 0,
      ...(opts?.covertCourier ? { covertCourier: true } : {}),
      ...(opts?.courierEvasion !== undefined ? { courierEvasion: opts.courierEvasion } : {}),
    };
    return handleProvinceTransitInterruptFrame(state, frame, services, { kind: "enter" });
  };

  // Baseline nav 4 + maneuver 4 = evasion 8 -> column "7-8"
  const baseOut = runDetectionPrompt("op_baseline_pilot");
  assert.equal(baseOut.step.kind, "await");
  assert.equal(baseOut.step.decision.mode, "single");
  assert.equal(baseOut.step.decision.prompt.kind, "base.detect");
  assert.equal(baseOut.step.decision.prompt.context["finalColumnKey"], "7-8");

  // Corin Hale nav 4 + maneuver 4 + trait +1 = evasion 9 -> column "9+"
  const corinOut = runDetectionPrompt("op_corin_hale");
  assert.equal(corinOut.step.kind, "await");
  assert.equal(corinOut.step.decision.mode, "single");
  assert.equal(corinOut.step.decision.prompt.kind, "base.detect");
  assert.equal(corinOut.step.decision.prompt.context["finalColumnKey"], "9+");

  // Covert courier snapshot profile preserves evasion 9 -> column "9+" even if pilot is disabled later
  const snapshotOut = runDetectionPrompt("op_corin_hale", {
    covertCourier: true,
    courierEvasion: 9,
    disabled: true,
  });
  assert.equal(snapshotOut.step.kind, "complete");
  // Covert courier resolves silently without prompting base.detect
  assert.equal(snapshotOut.step.result.status, "completed");
});

test("W3B1-3: military-combat last-member leader transfer dispatches genuine abort with interrupted choice & save/restore continuity", () => {
  const abortChoiceMission: MissionDef = {
    id: "mis_ins_abort_choice",
    code: "D",
    name: "Abort Choice Test Mission",
    role: "insurgent",
    availableTiers: ["province"],
    locationScope: "environ",
    allowedForCamp: false,
    minLetters: 1,
    maxLetters: 2,
    multiLetterBehavior: "bank_or_continue",
    assignPrerequisites: [],
    bonusDrawFormula: { terms: [] },
    outcomesByLetterCount: {},
    onAbortEffects: [
      {
        kind: "choose_one",
        chooser: "phasing",
        onNoneFeasible: "skip",
        options: [
          {
            id: "opt_shift_ins",
            effects: [{ kind: "shift_loyalty", delta: 1, direction: "toward_insurgent", allowTriggerRebellion: false }],
          },
          {
            id: "opt_shift_heg",
            effects: [{ kind: "shift_loyalty", delta: 1, direction: "toward_hegemony", allowTriggerRebellion: false }],
          },
        ],
      },
    ],
  };

  const leaderChar: CharacterDef = {
    id: "op_last_member_leader",
    name: "Last Member Leader",
    role: "insurgent",
    combat: 3,
    endurance: 4,
    intelligence: 3,
    leadership: 2,
    groundLeadership: 2,
    diplomacy: 2,
    navigation: 1,
  };

  const insTpl: UnitTemplateDef = {
    id: "tpl_ins_ground_w3",
    name: "Insurgent Squad",
    role: "insurgent",
    category: "insurgent_mobile",
    unitClass: "detachment",
    environCombat: 2,
    spaceCombat: 1,
    mobile: true,
    hiddenStrength: false,
    forcePointCost: 3,
    availableTiers: ["province"],
  };
  const hegTpl: UnitTemplateDef = {
    ...insTpl,
    id: "tpl_heg_ground_w3",
    role: "hegemony",
    category: "line",
    unitClass: "ground",
  };

  const { state: baseState, services } = makeProvinceContext({
    extraCharacters: [leaderChar],
    extraUnits: [insTpl, hegTpl],
    extraMissions: [abortChoiceMission],
  });

  const envId = baseState.board!.planets["planet_01"]!.environIds[0]!;
  const initialLoyalty = baseState.board!.planets["planet_01"]!.loyalty;
  const group: MissionGroupState = {
    id: "grp_last_member_1",
    role: "insurgent",
    environId: envId,
    missionCode: "D",
    missionDefId: abortChoiceMission.id,
    memberIds: [leaderChar.id],
    isCamp: false,
    targetOperativeId: null,
    declaredPossessionIds: [],
    searchedThisPhase: false,
    accumulatedLetters: 0,
    banked: false,
    completed: false,
    aborted: false,
    creationOrdinal: 1,
  };
  const op: OperativeState = {
    id: leaderChar.id,
    role: "insurgent",
    lane: "mission_stack",
    environId: envId,
    planetId: "planet_01",
    wounds: 0,
    detected: false,
    disabledThisPhase: false,
    actedThisTurn: false,
    movedThisSegment: false,
    guardedById: null,
    transportId: null,
    activeModifiers: [],
  };
  const state: GameState = {
    ...baseState,
    board: {
      ...baseState.board!,
      units: {
        u_ins_1: {
          id: "u_ins_1",
          templateId: insTpl.id,
          role: "insurgent",
          status: "on_map",
          environId: envId,
          originEnvironId: envId,
          planetId: "planet_01",
          revealed: true,
          movedThisSegment: false,
          reactedThisSegment: false,
          creationOrdinal: 1,
        },
        u_heg_1: {
          id: "u_heg_1",
          templateId: hegTpl.id,
          role: "hegemony",
          status: "on_map",
          environId: envId,
          originEnvironId: envId,
          planetId: "planet_01",
          revealed: true,
          movedThisSegment: false,
          reactedThisSegment: false,
          creationOrdinal: 2,
        },
      },
      operatives: { [op.id]: op },
      missionGroups: { [group.id]: group },
    },
  };

  const frame: MilitaryCombatFrame = {
    kind: "military_combat",
    frameId: "frm_mil_abort_1",
    phasingRole: "insurgent",
    remainingEnvironIds: [],
    currentEnvironId: envId,
    declarationStage: "name_leaders",
    attackerRole: "insurgent",
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: { leaderStep: "attacker" },
    rolledLosses: null,
  };

  // Name the sole member of grp_last_member_1 as attacker leader
  const step1 = militaryCombatFrameHandler(state, frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "combat.nameLeader", payload: { leaderId: leaderChar.id } },
  });

  // Must suspend on event.chooseOption for the genuine abort choice
  assert.equal(step1.step.kind, "await");
  assert.equal(step1.step.decision.mode, "single");
  assert.equal(step1.step.decision.prompt.kind, "event.chooseOption");
  assert.equal(step1.step.decision.prompt.context["continuationStage"], "abort");
  assert.equal(step1.state.board!.operatives[leaderChar.id]!.lane, "military_stack");
  assert.equal(step1.state.board!.missionGroups[group.id]!.aborted, true);
  assert.ok(
    (step1.state.events ?? []).some(
      (ev) => ev.kind === "mission.aborted" && Array.isArray(ev.payload["abortedGroupIds"]) &&
        (ev.payload["abortedGroupIds"] as readonly unknown[]).includes(group.id),
    ),
    "Expected mission.aborted event to be emitted by dispatchProvinceAbort",
  );

  // Simulate save/restore round-trip while suspended on the abort choice
  const restoredState = deepCloneJson(step1.state);
  const restoredFrame = deepCloneJson(step1.step.frame) as MilitaryCombatFrame;

  // Submit the abort choice after restore
  const step2 = militaryCombatFrameHandler(restoredState, restoredFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "event.chooseOption", payload: { optionId: "opt_shift_ins" } },
  });

  assert.equal(step2.step.kind, "continue");
  const resumedFrame = step2.step.frame as MilitaryCombatFrame;
  assert.equal(resumedFrame.declarationStage, "name_leaders");
  assert.equal(resumedFrame.frozenInputs?.["leaderStep"], "defender");
  assert.equal(resumedFrame.frozenInputs?.["pendingAbort"], undefined);
  assert.equal(step2.state.board!.planets["planet_01"]!.loyalty, Math.max(-2, initialLoyalty - 1));
});

test("W3B1-3: arrival.ts resolves substitute characterDefId on Province while preserving Tier 1 bit-identically", () => {
  const subTpl: CharacterDef = {
    id: "op_sub_pilot_tpl",
    name: "Substitute Pilot",
    role: "insurgent",
    combat: 1,
    endurance: 2,
    intelligence: 1,
    leadership: 0,
    diplomacy: 0,
    navigation: 2,
  };
  const trp: TransportDef = {
    id: "trp_sub_shuttle",
    name: "Shuttle",
    role: "insurgent",
    maneuver: 2,
    offense: 0,
    shields: 1,
    passengers: 2,
  };
  const { state: harnessState } = makeProvinceContext();
  const { province: _omitProvince, ...cleanBaseBoard } = harnessState.board!;
  const baseBoard: StarSystemBoardState = {
    ...cleanBaseBoard,
    operatives: {
      sub_op_sub_pilot_tpl_10: {
        id: "sub_op_sub_pilot_tpl_10",
        characterDefId: "op_sub_pilot_tpl",
        isSubstitute: true,
        role: "insurgent",
        lane: "in_transit",
        environId: null,
        wounds: 0,
        detected: false,
        disabledThisPhase: false,
        actedThisTurn: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: trp.id,
        activeModifiers: [],
        creationOrdinal: 1,
      },
      sub_op_sub_pilot_tpl_2: {
        id: "sub_op_sub_pilot_tpl_2",
        characterDefId: "op_sub_pilot_tpl",
        isSubstitute: true,
        role: "insurgent",
        lane: "in_transit",
        environId: null,
        wounds: 0,
        detected: false,
        disabledThisPhase: false,
        actedThisTurn: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
        creationOrdinal: 2,
      },
    },
    possessions: {},
    transports: {},
    missionGroups: {},
  };
  const flightData = {
    characters: [],
    substituteTemplates: [subTpl],
    transports: [trp],
    possessions: [],
  };

  // Tier 1 (province === undefined): legacy characters.find -> navigation 0 -> transport grounded, foot arrival
  const tier1Plan = planOrbitalArrival(baseBoard, "insurgent", flightData, "faq");
  assert.ok(tier1Plan !== null);
  assert.equal(tier1Plan.mvMode, "foot");
  assert.equal(tier1Plan.trId, null);
  assert.deepEqual(tier1Plan.grounded, [trp.id]);

  // Province: resolves substitute template navigation=2 & respects creationOrdinal ordering
  const provinceBoard: StarSystemBoardState = {
    ...baseBoard,
    province: {
      clock: {
        gameTurn: 1,
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "interplanetary_movement",
        segment: "interplanetary_movement",
        strategicStage: "player_turn",
        playerTurnOrdinal: 1,
        interruptStack: [],
      },
    },
  };
  const provincePlan = planOrbitalArrival(provinceBoard, "insurgent", flightData, "faq");
  assert.ok(provincePlan !== null);
  assert.equal(provincePlan.mvMode, "transport");
  assert.equal(provincePlan.trId, trp.id);
  assert.equal(provincePlan.pilotId, "sub_op_sub_pilot_tpl_10");
  assert.deepEqual(provincePlan.paxIds, ["sub_op_sub_pilot_tpl_10", "sub_op_sub_pilot_tpl_2"]);
  assert.deepEqual(provincePlan.grounded, []);
});

test("W3B1-3: prompts.ts redacts non-phasing chooser private keys and squad attackerIds on Province while keeping Tier 1 unchanged", () => {
  const { state: provState } = makeProvinceContext();

  // 1. Non-phasing chooser (hegemony during insurgent turn) on missions.chooseTarget
  const nonPhasingTargetState: GameState = {
    ...provState,
    activeTurnRole: "insurgent",
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prm_1",
        role: "hegemony",
        kind: "missions.chooseTarget",
        context: {
          environId: "env_1",
          planetId: "planet_01",
          groupId: "grp_secret_9",
          missionCode: "T",
          memberIds: ["op_secret_1"],
          accumulatedLetters: 2,
          isCamp: false,
          remainingGroupIds: ["grp_secret_10"],
          targetKind: "unit",
          eligibleTargetIds: ["u_heg_1", "u_heg_2"],
          subvertOptions: [{ count: 2, unitIds: ["u_heg_1", "u_heg_2"] }],
        },
      },
    },
  };
  const hegProjected = projectPrompts(nonPhasingTargetState, "hegemony");
  assert.equal(hegProjected.visiblePrompts.length, 1);
  const hegCtx = hegProjected.visiblePrompts[0]!.context;
  assert.equal(hegCtx["environId"], "env_1");
  assert.equal(hegCtx["targetKind"], "unit");
  assert.deepEqual(hegCtx["eligibleTargetIds"], ["u_heg_1", "u_heg_2"]);
  assert.equal("groupId" in hegCtx, false);
  assert.equal("missionCode" in hegCtx, false);
  assert.equal("memberIds" in hegCtx, false);
  assert.equal("accumulatedLetters" in hegCtx, false);
  assert.equal("isCamp" in hegCtx, false);
  assert.equal("remainingGroupIds" in hegCtx, false);

  // 2. Phasing chooser (insurgent during insurgent turn) retains private mission keys
  assert.equal(nonPhasingTargetState.activeDecisionWindow?.mode, "single");
  const phasingTargetState: GameState = {
    ...nonPhasingTargetState,
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        ...nonPhasingTargetState.activeDecisionWindow.prompt,
        role: "insurgent",
      },
    },
  };
  const insProjected = projectPrompts(phasingTargetState, "insurgent");
  const insCtx = insProjected.visiblePrompts[0]!.context;
  assert.equal(insCtx["groupId"], "grp_secret_9");
  assert.equal(insCtx["missionCode"], "T");
  assert.deepEqual(insCtx["memberIds"], ["op_secret_1"]);

  // 3. Non-phasing chooser on event.chooseOption redacts eventId/cardId/groupId/choicePathOrdinal
  const nonPhasingOptState: GameState = {
    ...provState,
    activeTurnRole: "insurgent",
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prm_2",
        role: "hegemony",
        kind: "event.chooseOption",
        context: {
          environId: "env_1",
          groupId: "grp_secret_9",
          cardId: "card_secret_1",
          eventId: "ev_secret_1",
          choicePathOrdinal: 2,
          continuationStage: "abort",
          options: ["opt_a", "opt_b"],
        },
      },
    },
  };
  const optCtx = projectPrompts(nonPhasingOptState, "hegemony").visiblePrompts[0]!.context;
  assert.deepEqual(optCtx["options"], ["opt_a", "opt_b"]);
  assert.equal(optCtx["continuationStage"], "abort");
  assert.equal("groupId" in optCtx, false);
  assert.equal("cardId" in optCtx, false);
  assert.equal("eventId" in optCtx, false);
  assert.equal("choicePathOrdinal" in optCtx, false);

  // 4. VAR-EO-03 squad opcombat.engage omits synthetic attackerIds on Province
  const squadEngageState: GameState = {
    ...provState,
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prm_3",
        role: "hegemony",
        kind: "opcombat.engage",
        context: {
          environId: "env_1",
          source: "squad",
          round: 1,
          passAllowed: false,
          allowedModes: ["firefight"],
          defenderIds: ["op_ins_1"],
          attackerIds: ["squad_hegemony"],
        },
      },
    },
  };
  const squadCtx = projectPrompts(squadEngageState, "hegemony").visiblePrompts[0]!.context;
  assert.equal(squadCtx["source"], "squad");
  assert.equal("attackerIds" in squadCtx, false);
  assert.deepEqual(squadCtx["defenderIds"], ["op_ins_1"]);

  // 5. Tier 1 (board.province === undefined) remains bit-identical (no Province redaction)
  const { province: _omitTier1Prov, ...tier1Board } = nonPhasingTargetState.board!;
  const tier1State: GameState = {
    ...nonPhasingTargetState,
    board: tier1Board,
  };
  const tier1Ctx = projectPrompts(tier1State, "hegemony").visiblePrompts[0]!.context;
  assert.equal(tier1Ctx["groupId"], "grp_secret_9");
  assert.equal(tier1Ctx["missionCode"], "T");
});
