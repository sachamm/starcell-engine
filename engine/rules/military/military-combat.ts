import type {
  LossAllocationFrame,
  MilitaryCombatFrame,
  OperativeCombatFrame,
} from "../../core/frames.js";
import type { EntityId, EnvironId, GrantId, OperativeId, PossessionId, Role, UnitId } from "../../core/ids.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, MissionGroupState, OperativeState } from "../../core/state.js";
import type { FrameHandler } from "../contracts.js";
import { activatePossessionMode, canActivatePossessionMode } from "../possessions/activation.js";
import {
  addRevealGrant,
  allocateFrameId,
  appendDomainEvent,
  applyMissionStackContagion,
  computeMaxFeasibleLossRemoval,
  expireRevealGrants,
  findCharacterDef,
  findEnvironDef,
  findUnitTemplate,
  getOnMapUnitsInEnviron,
  getOperativesInEnviron,
  getUnitEnvironStrength,
  makePrompt,
  opponentOf,
  requireBoard,
  sumUnitsStrength,
} from "../politics/state-helpers.js";
import {
  buildMilitaryCombatProfile,
  lookupMilitaryCrtCell,
} from "../tables/military-crt.js";
import { lookupSquadProfile } from "../tables/squad.js";

function findEligibleLeadersInEnviron(
  state: GameState,
  campaign: Parameters<typeof findCharacterDef>[0],
  environId: EnvironId,
  role: Role,
): OperativeId[] {
  const board = requireBoard(state);
  return getOperativesInEnviron(board, environId, role)
    .filter((op) => {
      if (op.lane !== "military_stack" && op.lane !== "mission_stack") {
        return false;
      }
      if (op.disabledThisPhase) {
        return false;
      }
      const def = findCharacterDef(campaign, op.id);
      return def !== undefined && def.leadership >= 1;
    })
    .map((op) => op.id);
}

/**
 * Transfers a named leader from `mission_stack` to `military_stack` (RUL-07 / RUL-15).
 * If they belonged to an active MissionGroup (e.g. during Rebellion Combat per RUL-15),
 * removes them from that MissionGroup and aborts it if 0 operatives remain.
 */
function assignLeaderToMilitaryStack(
  state: GameState,
  leaderId: OperativeId,
): GameState {
  const board = requireBoard(state);
  const op = board.operatives[leaderId];
  if (op === undefined) {
    return state;
  }
  const nextOps: Record<OperativeId, OperativeState> = {
    ...board.operatives,
    [leaderId]: {
      ...op,
      lane: "military_stack",
      actedThisTurn: true,
    },
  };

  // RUL-15: detach from any active MissionGroup and abort if empty
  const nextGroups: Record<EntityId, MissionGroupState> = { ...board.missionGroups };
  let groupsChanged = false;
  for (const [gId, group] of Object.entries(board.missionGroups)) {
    if (!group.completed && !group.aborted && group.memberIds.includes(leaderId)) {
      const remaining = group.memberIds.filter((id) => id !== leaderId);
      nextGroups[gId] = {
        ...group,
        memberIds: remaining,
        aborted: remaining.length === 0 ? true : group.aborted,
      };
      groupsChanged = true;
    }
  }

  return {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
      missionGroups: groupsChanged ? nextGroups : board.missionGroups,
    },
  };
}

/**
 * Handles `MilitaryCombatFrame` (SS-MIL-01..09):
 * - Attack declaration order (Phasing chooses Environ order; Phasing declares attack, else Non-Phasing).
 * - Leader naming order: Attacker first, then Defender (RUL-07; mission_stack -> military_stack transfer).
 * - Reveal grant creation & expiry (honoring `keepMobileRevealed`).
 * - Simultaneous CRT losses via `LossAllocationFrame` (`RUL-21`).
 * - Post-elimination `OperativeCombatFrame` (`source: "squad"`) push when one side is totally eliminated
 *   and opponent has surviving strength > 0; skipped on mutual elimination (moving survivors to `mission_stack`).
 */
export const militaryCombatFrameHandler: FrameHandler<"military_combat"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const campaign = services.context.campaign;
  const config = services.context.ruleset.config;
  const isRebellionCombat = frame.frozenInputs?.["isRebellionCombat"] === true;

  // Stage 1: Select next Environ
  if (frame.declarationStage === "select_environ") {
    const validRemaining = frame.remainingEnvironIds.filter((envId) => {
      const ins = getOnMapUnitsInEnviron(board, envId, "insurgent");
      const heg = getOnMapUnitsInEnviron(board, envId, "hegemony");
      return ins.length > 0 && heg.length > 0;
    });

    if (validRemaining.length === 0) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: frame.frameId,
            kind: "military_combat",
            status: "completed",
            payload: {},
          },
        },
      };
    }

    if (input.kind === "action" && input.action.kind === "combat.order") {
      const chosen = input.action.payload["environId"] as EnvironId;
      if (!validRemaining.includes(chosen)) {
        return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
      }
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        remainingEnvironIds: validRemaining.filter((id) => id !== chosen),
        currentEnvironId: chosen,
        declarationStage: isRebellionCombat ? "name_leaders" : "phasing_declare",
        attackerRole: isRebellionCombat ? "insurgent" : null,
        attackerLeaderId: null,
        defenderLeaderId: null,
        revealGrantIds: [],
        frozenInputs: isRebellionCombat ? { isRebellionCombat: true } : null,
        rolledLosses: null,
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    if (validRemaining.length === 1) {
      const only = validRemaining[0]!;
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        remainingEnvironIds: [],
        currentEnvironId: only,
        declarationStage: isRebellionCombat ? "name_leaders" : "phasing_declare",
        attackerRole: isRebellionCombat ? "insurgent" : null,
        attackerLeaderId: null,
        defenderLeaderId: null,
        revealGrantIds: [],
        frozenInputs: isRebellionCombat ? { isRebellionCombat: true } : null,
        rolledLosses: null,
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    const prompted = makePrompt(state, frame.phasingRole, "combat.order", {
      eligibleEnvironIds: validRemaining,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame: { ...frame, remainingEnvironIds: validRemaining },
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  const environId = frame.currentEnvironId;
  if (environId === null) {
    return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
  }

  // Stage 2: Phasing declares attack
  if (frame.declarationStage === "phasing_declare") {
    if (input.kind === "action" && input.action.kind === "combat.declare") {
      const attack = input.action.payload["attack"] === true;
      if (attack) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerRole: frame.phasingRole,
          declarationStage: "name_leaders",
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        declarationStage: "non_phasing_declare",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    const prompted = makePrompt(state, frame.phasingRole, "combat.declare", {
      environId,
      declaringRole: frame.phasingRole,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  // Stage 3: Non-Phasing declares attack
  if (frame.declarationStage === "non_phasing_declare") {
    const nonPhasing = opponentOf(frame.phasingRole);
    if (input.kind === "action" && input.action.kind === "combat.declare") {
      const attack = input.action.payload["attack"] === true;
      if (attack) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerRole: nonPhasing,
          declarationStage: "name_leaders",
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }
      // Neither side attacks in this Environ -> move to next Environ
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    const prompted = makePrompt(state, nonPhasing, "combat.declare", {
      environId,
      declaringRole: nonPhasing,
    });
    return {
      state: prompted.state,
      step: {
        kind: "await",
        frame,
        decision: { mode: "single", prompt: prompted.prompt },
      },
    };
  }

  const attackerRole = frame.attackerRole ?? frame.phasingRole;
  const defenderRole = opponentOf(attackerRole);

  // Stage 4: Name Leaders (RUL-07: Attacker first, then Defender)
  if (frame.declarationStage === "name_leaders") {
    const leaderStep = (frame.frozenInputs?.["leaderStep"] as string | undefined) ?? "attacker";

    if (leaderStep === "attacker") {
      const eligible = findEligibleLeadersInEnviron(state, campaign, environId, attackerRole);
      if (input.kind === "action" && input.action.kind === "combat.nameLeader") {
        const leaderId = (input.action.payload["leaderId"] as OperativeId | null | undefined) ?? null;
        if (leaderId !== null && !eligible.includes(leaderId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const nextState =
          leaderId !== null ? assignLeaderToMilitaryStack(state, leaderId) : state;
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerLeaderId: leaderId,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "defender" },
        };
        return { state: nextState, step: { kind: "continue", frame: nextFrame } };
      }

      if (eligible.length === 0) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerLeaderId: null,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "defender" },
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      const prompted = makePrompt(state, attackerRole, "combat.nameLeader", {
        environId,
        side: "attacker",
        eligibleLeaderIds: eligible,
      });
      return {
        state: prompted.state,
        step: {
          kind: "await",
          frame,
          decision: { mode: "single", prompt: prompted.prompt },
        },
      };
    }

    if (leaderStep === "defender") {
      const eligible = findEligibleLeadersInEnviron(state, campaign, environId, defenderRole);
      if (input.kind === "action" && input.action.kind === "combat.nameLeader") {
        const leaderId = (input.action.payload["leaderId"] as OperativeId | null | undefined) ?? null;
        if (leaderId !== null && !eligible.includes(leaderId)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const nextState =
          leaderId !== null ? assignLeaderToMilitaryStack(state, leaderId) : state;
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          defenderLeaderId: leaderId,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "item_respond" },
        };
        return { state: nextState, step: { kind: "continue", frame: nextFrame } };
      }

      if (eligible.length === 0) {
        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          defenderLeaderId: null,
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "item_respond" },
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      const prompted = makePrompt(state, defenderRole, "combat.nameLeader", {
        environId,
        side: "defender",
        eligibleLeaderIds: eligible,
      });
      return {
        state: prompted.state,
        step: {
          kind: "await",
          frame,
          decision: { mode: "single", prompt: prompted.prompt },
        },
      };
    }

    // R2-P1-6: Public-predicate item.respond after leaders are named with an Insurgent operative on the planet
    if (leaderStep === "item_respond") {
      const envState = board.environs[environId];
      const planetId = envState?.planetId;
      const planet = planetId !== undefined ? board.planets[planetId] : undefined;
      const triggerKey = "military:leaders_named";

      if (input.kind === "action" && input.action.kind === "item.respond") {
        const payload = input.action.payload;
        let nextState = state;
        const optOut = payload["optOut"] === true || typeof payload["optOutTriggerKey"] === "string";
        if (optOut) {
          const keyToStore =
            typeof payload["optOutTriggerKey"] === "string"
              ? payload["optOutTriggerKey"]
              : triggerKey;
          const curBoard = requireBoard(nextState);
          const existing = curBoard.itemRespondOptOutsByRole[input.role] ?? [];
          if (!existing.includes(keyToStore)) {
            nextState = {
              ...nextState,
              board: {
                ...curBoard,
                itemRespondOptOutsByRole: {
                  ...curBoard.itemRespondOptOutsByRole,
                  [input.role]: [...existing, keyToStore],
                },
              },
            };
          }
        }

        let nextAttLeader = frame.attackerLeaderId;
        let nextDefLeader = frame.defenderLeaderId;
        if (payload["pass"] !== true) {
          const posId = payload["possessionId"] as PossessionId | undefined;
          if (posId === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const posDef = campaign.possessions.possessions.find((p) => p.id === posId);
          const requestedModeId = payload["modeId"] as string | undefined;
          const modeDef =
            requestedModeId !== undefined
              ? posDef?.modes.find((m) => m.id === requestedModeId)
              : posDef?.modes.find((m) => m.trigger === "on_activated_use" || m.trigger === "on_military_combat");
          if (modeDef === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const targetOpId = payload["targetOperativeId"] as OperativeId | undefined;
          const checkCtx = {
            trigger: modeDef.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.phasingRole,
            currentPhase: "movement" as const,
            evalContext: {
              ruleContext: services.context,
              actorRole: input.role,
              environId,
              ...(planetId !== undefined ? { planetId } : {}),
            },
          };
          const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
          if (!elig.ok) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
            contextTag: `${frame.frameId}_leaders`,
            ...(targetOpId !== undefined ? { choices: { chosenTargetOperativeId: targetOpId } } : {}),
          });
          nextState = act.state;
          const bAfter = requireBoard(nextState);
          if (nextAttLeader !== null && bAfter.operatives[nextAttLeader]?.disabledThisPhase) {
            nextAttLeader = null;
          }
          if (nextDefLeader !== null && bAfter.operatives[nextDefLeader]?.disabledThisPhase) {
            nextDefLeader = null;
          }
        }

        const nextFrame: MilitaryCombatFrame = {
          ...frame,
          attackerLeaderId: nextAttLeader,
          defenderLeaderId: nextDefLeader,
          declarationStage: "resolve",
          frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "done" },
        };
        return { state: nextState, step: { kind: "continue", frame: nextFrame } };
      }

      const hasInsurgentOpOnPlanet =
        planet !== undefined &&
        planet.environIds.some((eid) =>
          getOperativesInEnviron(board, eid, "insurgent").some(
            (o) => (o.lane === "mission_stack" || o.lane === "military_stack") && !o.disabledThisPhase,
          ),
        );
      const anyLeaderNamed = frame.attackerLeaderId !== null || frame.defenderLeaderId !== null;
      const optedOut = (board.itemRespondOptOutsByRole["insurgent"] ?? []).includes(triggerKey);

      if (anyLeaderNamed && hasInsurgentOpOnPlanet && !optedOut) {
        const prompted = makePrompt(state, "insurgent", "item.respond", {
          frameId: frame.frameId,
          environId,
          planetId: planetId ?? null,
          attackerLeaderId: frame.attackerLeaderId,
          defenderLeaderId: frame.defenderLeaderId,
          trigger: "on_activated_use",
          triggerKey,
        });
        return {
          state: prompted.state,
          step: {
            kind: "await",
            frame,
            decision: { mode: "single", prompt: prompted.prompt },
          },
        };
      }

      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        declarationStage: "resolve",
        frozenInputs: { ...(frame.frozenInputs ?? {}), leaderStep: "done" },
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }
  }

  // Stage 5: Reveal units, compute CRT, roll 1d6, push LossAllocationFrame (RUL-21)
  if (frame.declarationStage === "resolve") {
    let nextState = state;
    const attUnits = getOnMapUnitsInEnviron(board, environId, attackerRole);
    const defUnits = getOnMapUnitsInEnviron(board, environId, defenderRole);
    const envDef = findEnvironDef(campaign, environId);
    if (envDef === undefined || attUnits.length === 0 || defUnits.length === 0) {
      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }

    // Create reveal grants for all concealed units participating in combat
    const grantIds: GrantId[] = [];
    for (const u of [...attUnits, ...defUnits]) {
      const tpl = findUnitTemplate(campaign, u.templateId);
      if (tpl?.hiddenStrength === true) {
        const granted = addRevealGrant(nextState, u.id, opponentOf(u.role), {
          kind: "end_of_combat",
          combatId: frame.frameId,
        });
        nextState = granted.state;
        grantIds.push(granted.grantId);
      }
    }

    const attStrength = sumUnitsStrength(attUnits, campaign);
    const defStrength = sumUnitsStrength(defUnits, campaign);
    const attLeaderDef =
      frame.attackerLeaderId !== null ? findCharacterDef(campaign, frame.attackerLeaderId) : undefined;
    const defLeaderDef =
      frame.defenderLeaderId !== null ? findCharacterDef(campaign, frame.defenderLeaderId) : undefined;

    const insurgentUnits = attackerRole === "insurgent" ? attUnits : defUnits;
    const insurgentMatchesEnvironType = insurgentUnits.some((u) => {
      const tpl = findUnitTemplate(campaign, u.templateId);
      return tpl?.environAffinity === envDef.environType;
    });
    const hegemonyHasLeader =
      attackerRole === "hegemony"
        ? frame.attackerLeaderId !== null
        : frame.defenderLeaderId !== null;
    const insurgentHasLeader =
      attackerRole === "insurgent"
        ? frame.attackerLeaderId !== null
        : frame.defenderLeaderId !== null;

    let extraShift = 0;
    for (const mod of services.modifiers.forHook("military_combat")) {
      const res = mod.evaluate(
        nextState,
        { environId, attackerRole, defenderRole, isRebellionCombat },
        services.context,
      );
      if (typeof res["columnShift"] === "number") {
        extraShift += res["columnShift"];
      }
    }

    const profile = buildMilitaryCombatProfile({
      attackerRole,
      attackerStrength: attStrength,
      defenderStrength: defStrength,
      attackerLeaderRating: attLeaderDef?.leadership ?? 0,
      defenderLeaderRating: defLeaderDef?.leadership ?? 0,
      insurgentMatchesEnvironType,
      environActionSection: envDef.actionSection,
      hegemonyHasLeader,
      isRebellionCombat,
      insurgentHasLeader,
      extraShift,
    });

    const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
    nextState = { ...nextState, rng: roll.next };
    const crtCell = lookupMilitaryCrtCell(
      profile.finalColumnIndex,
      roll.value,
      config.tableOverrides,
    );

    nextState = appendDomainEvent(nextState, {
      kind: "military_combat.rolled",
      actorRole: attackerRole,
      visibility: "public",
      payload: {
        environId,
        attackerRole,
        defenderRole,
        attackerStrength: attStrength,
        defenderStrength: defStrength,
        column: profile.finalColumnKey,
        die: roll.value,
        attackerLoss: crtCell.attackerLoss,
        defenderLoss: crtCell.defenderLoss,
      },
    });

    const attStrengths = attUnits.map((u) => getUnitEnvironStrength(u, campaign));
    const defStrengths = defUnits.map((u) => getUnitEnvironStrength(u, campaign));
    const attMaxFeasible = computeMaxFeasibleLossRemoval(attStrengths, crtCell.attackerLoss);
    const defMaxFeasible = computeMaxFeasibleLossRemoval(defStrengths, crtCell.defenderLoss);

    const b2 = requireBoard(nextState);
    const { frameId: lossFrameId, allocators } = allocateFrameId(b2, "loss_combat");
    const lossFrame: LossAllocationFrame = {
      kind: "loss_allocation",
      frameId: lossFrameId,
      context: "military_combat",
      environId,
      eligibleUnitSnapshot: {
        insurgent:
          attackerRole === "insurgent"
            ? attUnits.map((u) => u.id)
            : defUnits.map((u) => u.id),
        hegemony:
          attackerRole === "hegemony"
            ? attUnits.map((u) => u.id)
            : defUnits.map((u) => u.id),
      },
      lossCeiling: {
        insurgent:
          attackerRole === "insurgent" ? crtCell.attackerLoss : crtCell.defenderLoss,
        hegemony:
          attackerRole === "hegemony" ? crtCell.attackerLoss : crtCell.defenderLoss,
      },
      maxFeasibleRemoval: {
        insurgent: attackerRole === "insurgent" ? attMaxFeasible : defMaxFeasible,
        hegemony: attackerRole === "hegemony" ? attMaxFeasible : defMaxFeasible,
      },
      simultaneousSelections: {},
      applied: false,
    };

    const parentFrame: MilitaryCombatFrame = {
      ...frame,
      declarationStage: "post_elimination",
      revealGrantIds: grantIds,
      frozenInputs: {
        ...(frame.frozenInputs ?? {}),
        column: profile.finalColumnKey,
        die: roll.value,
      },
      rolledLosses: {
        attacker: crtCell.attackerLoss,
        defender: crtCell.defenderLoss,
      },
    };

    return {
      state: { ...nextState, board: { ...b2, allocators } },
      step: { kind: "push", parent: parentFrame, child: lossFrame },
    };
  }

  // Stage 6: Post-elimination Squad Combat interrupt or mutual-elimination skip
  if (frame.declarationStage === "post_elimination") {
    let nextState = state;

    // If returning from Squad OperativeCombatFrame -> move surviving defenders to mission_stack and finish Environ
    if (input.kind === "child_complete" && input.result.kind === "operative_combat") {
      const b2 = requireBoard(nextState);
      const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
      for (const op of getOperativesInEnviron(b2, environId)) {
        if (op.lane === "military_stack") {
          const ownUnits = getOnMapUnitsInEnviron(b2, environId, op.role);
          if (ownUnits.length === 0) {
            nextOps[op.id] = { ...op, lane: "mission_stack" };
          }
        }
      }
      let updatedBoard = { ...b2, operatives: nextOps };
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "insurgent");
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "hegemony");
      nextState = { ...nextState, board: updatedBoard };

      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state: nextState, step: { kind: "continue", frame: nextFrame } };
    }

    // Returning from LossAllocationFrame -> expire end_of_combat reveal grants
    nextState = expireRevealGrants(nextState, campaign, config, {
      kind: "end_of_combat",
      combatId: frame.frameId,
    });

    const b2 = requireBoard(nextState);
    const insUnits = getOnMapUnitsInEnviron(b2, environId, "insurgent");
    const hegUnits = getOnMapUnitsInEnviron(b2, environId, "hegemony");
    const insStr = sumUnitsStrength(insUnits, campaign);
    const hegStr = sumUnitsStrength(hegUnits, campaign);

    // Mutual elimination: both sides have 0 surviving strength -> skip Squad combat, move operatives to mission_stack
    if (insStr === 0 && hegStr === 0) {
      const nextOps: Record<OperativeId, OperativeState> = { ...b2.operatives };
      for (const op of getOperativesInEnviron(b2, environId)) {
        if (op.lane === "military_stack") {
          nextOps[op.id] = { ...op, lane: "mission_stack" };
        }
      }
      let updatedBoard = { ...b2, operatives: nextOps };
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "insurgent");
      updatedBoard = applyMissionStackContagion(updatedBoard, environId, "hegemony");
      nextState = { ...nextState, board: updatedBoard };
      nextState = appendDomainEvent(nextState, {
        kind: "military_combat.mutual_elimination",
        actorRole: null,
        visibility: "public",
        payload: { environId },
      });

      const nextFrame: MilitaryCombatFrame = {
        ...frame,
        currentEnvironId: null,
        declarationStage: "select_environ",
      };
      return { state: nextState, step: { kind: "continue", frame: nextFrame } };
    }

    // One side totally eliminated while opponent has surviving strength > 0 -> Squad interrupt
    const eliminatedRole: Role | null =
      insStr === 0 && hegStr > 0
        ? "insurgent"
        : hegStr === 0 && insStr > 0
          ? "hegemony"
          : null;

    if (eliminatedRole !== null) {
      const survivingRole = opponentOf(eliminatedRole);
      const survivingStr = survivingRole === "insurgent" ? insStr : hegStr;
      const exposedOps = getOperativesInEnviron(b2, environId, eliminatedRole, "military_stack");

      if (exposedOps.length > 0) {
        const survivorOps = getOperativesInEnviron(b2, environId, survivingRole, "military_stack");
        const survivorHasLeader = survivorOps.some((op) => {
          const def = findCharacterDef(campaign, op.id);
          return def !== undefined && def.leadership >= 1;
        });
        const squadProfile = lookupSquadProfile(
          survivingStr,
          survivorHasLeader,
          config.tableOverrides,
        );
        const { frameId: squadFrameId, allocators } = allocateFrameId(b2, "squad_combat");
        const squadFrame: OperativeCombatFrame = {
          kind: "operative_combat",
          frameId: squadFrameId,
          source: "squad",
          environId,
          attackerRole: survivingRole,
          defenderRole: eliminatedRole,
          attackerIds: [`squad_${survivingRole}`],
          defenderIds: exposedOps.map((o) => o.id),
          activeDefenderIds: exposedOps.map((o) => o.id),
          inactiveDefenderIds: [],
          round: 1,
          weaponMode: "firefight",
          objective: null,
          posture: null,
          modifiers: {
            squadCombat: squadProfile.combat,
            squadEndurance: squadProfile.endurance,
            squadTierKey: squadProfile.tierKey,
            hasLeaderBonus: squadProfile.hasLeaderBonus,
          },
          rolls: null,
          pendingWoundAllocations: {},
          combatCaptiveIds: [],
          returnStage: "engage",
        };
        return {
          state: { ...nextState, board: { ...b2, allocators } },
          step: { kind: "push", parent: frame, child: squadFrame },
        };
      }
    }

    const nextFrame: MilitaryCombatFrame = {
      ...frame,
      currentEnvironId: null,
      declarationStage: "select_environ",
    };
    return { state: nextState, step: { kind: "continue", frame: nextFrame } };
  }

  return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
};
