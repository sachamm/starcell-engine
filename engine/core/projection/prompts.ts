import { planOrbitalArrival } from "../arrival.js";
import type { PublicCatalog } from "../catalog.js";
import { compareOrdinal, deepCloneJson } from "../canonical.js";
import type { DecisionKind, DecisionWindow, PendingDecision, VisiblePrompt } from "../decisions.js";
import type { PromptId, Role } from "../ids.js";
import type { GameState } from "../state.js";

export interface ProjectedPrompts {
  readonly pendingDecisions: PendingDecision[];
  readonly visiblePrompts: VisiblePrompt[];
}

export interface PromptProjectionOptions {
  readonly arrivalCatalog?: PublicCatalog;
  readonly barrierCommittedRoles?: ReadonlySet<Role>;
  readonly seatPromptToken?: PromptId;
}

const PROMPT_CONTEXT_ALLOWLIST: Readonly<Record<DecisionKind, ReadonlySet<string>>> = {
  "setup.placeForces": new Set([
    "scenarioId",
    "planetId",
    "environId",
    "remainingUnits",
    "phase",
    "controlledPlanetIds",
    "eligibleEnvironIds",
    "entersFromSpace",
    "stagingUnits",
    "stagingOperatives",
  ]),
  "setup.assignPossessions": new Set(["possessionIds", "operativeIds", "initialAssignments"]),
  "turn.heal": new Set(["environId", "eligibleHealerIds", "woundedOperativeIds"]),
  "ops.begin_movement": new Set([
    "planetId",
    "environId",
    "eligiblePdbPlanetIds",
    "queuedReinforcementCount",
    "dueReinforcements",
    "eligibleDestinationIds",
    "turn",
  ]),
  "ops.prisoners": new Set(["environId", "prisonerIds"]),
  "ops.move": new Set([
    "environId",
    "planetId",
    "originEnvironId",
    "destinationEnvironId",
    "turn",
    "fromSpace",
    "movedEntityIds",
    "hasInTransitOperatives",
    "remainingArrivals",
    "groundedTransportIds",
    "memberIds",
    "pilotId",
    "transportId",
  ]),
  "ops.reorganize": new Set(["eligibleEnvironIds", "environId", "planetId", "step"]),
  "stack.overflow": new Set(["environId", "planetId", "context", "lossCeiling", "maxFeasibleRemoval", "eligibleUnitIds", "eligibleUnitStrengths", "unitStrengthById"]),
  "loss.allocateTransit": new Set(["environId", "planetId", "context", "lossCeiling", "maxFeasibleRemoval", "eligibleUnitIds", "eligibleUnitStrengths", "unitStrengthById"]),
  "loss.allocate": new Set(["environId", "planetId", "context", "lossCeiling", "maxFeasibleRemoval", "eligibleUnitIds", "eligibleUnitStrengths", "unitStrengthById"]),
  "reaction.move": new Set([
    "remainingDestinations",
    "eligibleDestinationIds",
    "usedMoverIds",
    "planetId",
    "environId",
  ]),
  "base.detect": new Set(["planetId", "environId", "leg", "baseLevel", "transportId", "pilotId"]),
  "base.fire": new Set(["planetId", "destinationEnvironId", "environId", "cohortCount"]),
  "combat.order": new Set(["eligibleEnvironIds", "remainingEnvironIds", "planetId"]),
  "combat.declare": new Set(["environId", "planetId", "isRebellionCombat"]),
  "combat.nameLeader": new Set(["environId", "planetId", "side", "attackerLeaderId"]),
  "search.declare": new Set([
    "environId",
    "planetId",
    "remainingSearchTypes",
    "consumedSearcherIds",
    "targetGroupId",
  ]),
  "search.respond": new Set(["environId", "planetId", "searchType", "targetGroupId", "searcherIds", "leaderId"]),
  "opcombat.engage": new Set([
    "environId",
    "planetId",
    "passAllowed",
    "allowedModes",
    "source",
    "round",
    "mode",
    "objective",
    "defenderIds",
    "attackerIds",
  ]),
  "opcombat.posture": new Set([
    "attackerIds",
    "creatureId", "speciesId", "creatureWounds", "combatCaptiveIds",
    "environId",
    "planetId",
    "breakOffPolicy",
    "round",
    "source",
    "defenderIds",
    "mode",
    "objective",
    "creatureId",
    "creatureWounds",
  ]),
  "opcombat.allocateWounds": new Set([
    "attackerIds",
    "creatureId", "speciesId", "creatureWounds", "combatCaptiveIds",
    "environId",
    "planetId",
    "woundsToAllocate",
    "source", "mode", "objective", "attackerLoss", "captures",
    "requiredWounds",
    "eligibleOperativeIds",
    "targetOperativeIds",
    "defenderIds",
    "round",
  ]),
  "opcombat.resolveDisabled": new Set([
    "environId",
    "planetId",
    "disabledOperativeIds",
    "targetOperativeIds",
    "round",
  ]),
  "item.respond": new Set([
    "attackerIds",
    "attackerLeaderId", "defenderLeaderId",
    "attackerRole", "round", "source", "mode", "objective", "defenderIds", "completingLetter",
    "creatureId", "speciesId", "creatureWounds", "combatCaptiveIds",
    "environId",
    "planetId",
    "trigger",
    "triggerKey",
    "possessionId",
    "modeId",
    "eligiblePossessionIds",
    "eventTags",
    "missionCode",
    "contextTag",
  ]),
  "custody.assignGuard": new Set(["environId", "planetId", "prisonerId", "eligibleGuardIds"]),
  "custody.reassignTransport": new Set(["environId", "planetId", "transportId", "eligibleOwnerIds", "transportDamaged"]),
  "missions.rearrange": new Set(["environId", "planetId"]),
  "missions.assign": new Set([
    "environId",
    "planetId",
    "eligibleEnvironIds",
    "eligibleOperativeIds",
    "usableCampEnvironIds",
    "reservePoolNonEmpty",
    "possessionDeckNonEmpty",
    "activeOperativesLteStartingCount",
    "eligibleMissionCodes",
    "eligibleCampMissionCodes",
    "excludedMissionCodes",
  ]),
  "reward.assign": new Set(["environId", "planetId", "rewardKind", "possessionId", "transportId", "eligibleOperativeIds"]),
  "camp.sweep": new Set(["environId", "planetId", "threshold", "eligibleEnvironIds"]),
  "event.chooseForce": new Set(["environId", "planetId", "groupId", "options", "cardId"]),
  "event.chooseOption": new Set(["missionCode", "memberIds", "accumulatedLetters", "remainingGroupIds", "isCamp", "eventId", "environId", "planetId", "groupId", "options", "cardId"]),
  "missions.chooseEnviron": new Set(["eligibleEnvironIds", "remainingEnvironIds", "planetId"]),
  "missions.drawOrStop": new Set(["environId", "planetId", "groupId", "canStopEarly", "drawCount", "drawLimit"]),
  "missions.bankOrContinue": new Set(["environId", "planetId", "groupId", "missionCode", "accumulatedLetters", "maxLetters", "drawCount", "drawLimit"]),
  "missions.bonusOrder": new Set(["environId", "planetId", "groupIds"]),
  "missions.chooseTarget": new Set(["remainingGroupIds", "environId", "planetId", "groupId", "missionCode", "eligibleTargetIds", "subvertOptions", "requiredCount", "targetKind"]),
  "rebellion.purchase": new Set(["environId", "planetId", "availableFp", "remainingPlacementEnvironIds"]),
  "rebellion.attack": new Set(["planetId", "eligibleCombatEnvironIds", "environId"]),
  "turn.replaceTransport": new Set(["replacementTransportIds", "eligibleOperativeIds", "planetId", "environId"]),
  // Tier 2 Province & Relocatable Hidden HQ
  "province.purchaseUnits": new Set(["role", "availableFp", "turn"]),
  "province.upgradePdb": new Set(["role", "planetId", "eligiblePdbPlanetIds", "availableFp"]),
  "province.deployReinforcements": new Set(["role", "planetId", "environId", "queuedReinforcementCount"]),
  "space.move": new Set(["planetId", "systemId", "eligibleUnitIds"]),
  "space.hyperjump": new Set(["systemId", "planetId", "eligibleUnitIds"]),
  "space.recoverDrift": new Set(["systemId", "planetId", "eligibleUnitIds"]),
  "space.interceptEntryExit": new Set(["planetId", "eligibleUnitIds"]),
  "space.interceptStationary": new Set(["planetId", "eligibleUnitIds"]),
  "space.declareBattle": new Set(["planetId", "eligibleUnitIds"]),
  "space.nameLeader": new Set(["planetId", "battleId", "eligibleOperativeIds"]),
  "space.combatPosture": new Set(["planetId", "battleId", "round"]),
  "space.allocateLosses": new Set(["planetId", "battleId", "lossCeiling", "maxFeasibleRemoval", "eligibleUnitIds"]),
  "space.fleetDetachAttack": new Set(["planetId", "transportId", "eligibleUnitIds"]),
  "space.rakeFire": new Set(["planetId", "eligibleUnitIds"]),
  "space.reorganizeOrbit": new Set(["planetId", "systemId"]),
  "space.loadTransport": new Set(["planetId", "eligibleUnitIds"]),
  "space.unloadTransport": new Set(["planetId", "eligibleUnitIds"]),
  "space.transferCharacters": new Set(["planetId", "eligibleOperativeIds", "eligibleUnitIds"]),
  "landing.surfaceMove": new Set(["planetId", "environId", "eligibleUnitIds"]),
  "landing.blockadeSelect": new Set(["planetId", "environId", "eligibleUnitIds"]),
  "landing.determinedAssault": new Set(["planetId", "environId", "eligibleUnitIds"]),
  "province.repairPossession": new Set(["environId", "planetId", "eligibleOperativeIds", "possessionIds"]),
  "province.summonSovereign": new Set(["planetId", "environId", "eligibleOperativeIds"]),
  "province.orbitalRescue": new Set(["planetId", "transportId", "pilotId", "eligibleOperativeIds"]),
  "hq.setupSelect": new Set(["eligibleEnvironIds"]),
  "hq.initiateRelocation": new Set(["eligibleEnvironIds", "turn"]),
  "hq.sweep": new Set(["environId", "planetId", "eligibleEnvironIds", "searcherIds"]),
  // Tier 3 Galactic
  "galactic.setupPlaceSecrets": new Set(["setupStage"]),
  "galactic.setupArrangeAssignments": new Set(["setupStage", "cardCount"]),
  "galactic.setupDeploy": new Set(["setupStage", "role"]),
  "galactic.declareTaxation": new Set(["turn", "provinceId"]),
  "galactic.payUpkeep": new Set(["turn", "resources"]),
  "galactic.purchaseUnits": new Set(["turn", "role", "resources"]),
  "galactic.adjustPdbPosture": new Set(["turn", "role", "eligiblePdbPlanetIds"]),
  "galactic.revealAssignment": new Set(["turn", "exhausted", "willLiftRestrictions"]),
  "galactic.reconstructAssignments": new Set(["turn", "exhausted", "willLiftRestrictions"]),
  "galactic.emergencyMove": new Set(["turn", "provinceId", "eligibleUnitIds"]),
  "galactic.revealSecret": new Set(["planetId", "environId", "choiceKind", "requiredCount", "allowedCounts", "options"]),
  "galactic.archiveRemoveTrap": new Set(["planetId"]),
  "galactic.declareAtrocity": new Set(["planetId", "environId", "turn"]),
  "galactic.questionPrisoner": new Set(["interrogatorId", "prisonerId", "mode"]),
  "galactic.chooseIntelReward": new Set(["role"]),
  "galactic.orbitalStrike": new Set(["operativeId", "targetPlanetId", "targetEnvironId"]),
  "galactic.resourceTheft": new Set(["operativeId", "targetPlanetId"]),
  "galactic.specialQuest": new Set(["questId", "operativeId", "targetPlanetId"]),
};

const ALLOWED_OPTION_ITEM_KEYS = new Set([
  "id",
  "label",
  "enabled",
  "disabledReason",
  "description",
]);

const BOUNDED_WOUND_NUMBER_KEYS = new Set(["requiredWounds", "woundsToAllocate", "creatureWounds", "attackerLoss", "captures"]);

const BOUNDED_POSITIVE_INTEGER_PROMPT_KEYS = new Set(["requiredCount"]);

const NUMBER_PROMPT_KEYS = new Set([
  "creatureWounds", "attackerLoss", "captures",
  "requiredWounds",
  "woundsToAllocate",
  "creatureWounds",
  "requiredCount",
  "remainingUnits",
  "queuedReinforcementCount",
  "turn",
  "lossCeiling",
  "maxFeasibleRemoval",
  "baseLevel",
  "cohortCount",
  "round",
  "threshold",
  "drawCount",
  "drawLimit",
  "accumulatedLetters",
  "maxLetters",
  "availableFp",
  "cardCount",
  "resources",
]);

const BOOLEAN_PROMPT_KEYS = new Set([
  "transportDamaged",
  "isCamp",
  "completingLetter",
  "fromSpace",
  "isRebellionCombat",
  "passAllowed",
  "canStopEarly",
  "hasInTransitOperatives",
  "reservePoolNonEmpty",
  "possessionDeckNonEmpty",
  "activeOperativesLteStartingCount",
  "entersFromSpace",
  "exhausted",
  "willLiftRestrictions",
]);

const STRING_ARRAY_PROMPT_KEYS = new Set([
  "groundedTransportIds",
  "replacementTransportIds",
  "memberIds",
  "remainingGroupIds",
  "combatCaptiveIds",
  "possessionIds",
  "controlledPlanetIds",
  "operativeIds",
  "eligibleHealerIds",
  "woundedOperativeIds",
  "eligiblePdbPlanetIds",
  "prisonerIds",
  "movedEntityIds",
  "eligibleUnitIds",
  "remainingDestinations",
  "eligibleDestinationIds",
  "usedMoverIds",
  "eligibleEnvironIds",
  "usableCampEnvironIds",
  "remainingEnvironIds",
  "remainingSearchTypes",
  "consumedSearcherIds",
  "searcherIds",
  "allowedModes",
  "defenderIds",
  "attackerIds",
  "eligibleOperativeIds",
  "targetOperativeIds",
  "disabledOperativeIds",
  "eligiblePossessionIds",
  "eventTags",
  "eligibleGuardIds",
  "eligibleOwnerIds",
  "groupIds",
  "eligibleTargetIds",
  "remainingPlacementEnvironIds",
  "eligibleCombatEnvironIds",
  "usableCampEnvironIds",
  "eligibleMissionCodes",
  "eligibleCampMissionCodes",
  "excludedMissionCodes",
]);

const OPTIONS_ARRAY_PROMPT_KEYS = new Set(["options"]);

const VALID_REINFORCEMENT_SOURCES = new Set(["turn", "rebellion"]);

function sanitizeDueReinforcements(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, unknown>[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = rec["id"];
    const unitTemplateId = rec["unitTemplateId"];
    const count = rec["count"];
    const source = rec["source"];
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      typeof unitTemplateId !== "string" ||
      unitTemplateId.length === 0 ||
      typeof count !== "number" ||
      !Number.isSafeInteger(count) ||
      count < 1 ||
      count > 1000
    ) {
      continue;
    }
    const clean: Record<string, unknown> = {
      id,
      unitTemplateId,
      count,
    };
    const alt = rec["alternateIfPdbRepairedUnitTemplateId"];
    if (typeof alt === "string" && alt.length > 0) {
      clean["alternateIfPdbRepairedUnitTemplateId"] = alt;
    }
    if (typeof source === "string" && VALID_REINFORCEMENT_SOURCES.has(source)) {
      clean["source"] = source;
    }
    out.push(clean);
  }
  return out;
}

function sanitizeStagingUnits(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: { readonly unitId: string; readonly templateId: string; readonly concealed: boolean }[] = [];
  for (const item of value) {
    if (out.length >= 500) {
      break;
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const unitId = rec["unitId"];
    const templateId = rec["templateId"];
    const concealed = rec["concealed"];
    if (
      typeof unitId === "string" &&
      unitId.length > 0 &&
      typeof templateId === "string" &&
      templateId.length > 0 &&
      typeof concealed === "boolean"
    ) {
      out.push({ unitId, templateId, concealed });
    }
  }
  return out;
}

function sanitizeStagingOperatives(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: {
    readonly operativeId: string;
    readonly lane: "mission_stack" | "in_transit";
    readonly transportId: string | null;
  }[] = [];
  for (const item of value) {
    if (out.length >= 200) {
      break;
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const operativeId = rec["operativeId"];
    const lane = rec["lane"];
    const transportId = rec["transportId"];
    if (
      typeof operativeId === "string" &&
      operativeId.length > 0 &&
      (lane === "mission_stack" || lane === "in_transit") &&
      (transportId === null || (typeof transportId === "string" && transportId.length > 0))
    ) {
      out.push({ operativeId, lane, transportId });
    }
  }
  return out;
}

function sanitizePromptContextValue(key: string, value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return undefined;
  }

  if (key === "stagingUnits") {
    return sanitizeStagingUnits(value);
  }

  if (key === "stagingOperatives" || key === "remainingArrivals") {
    return sanitizeStagingOperatives(value);
  }

  if (key === "targetKind") {
    return value === "unit" || value === "operative" || value === "prisoner" ? value : undefined;
  }

  if (key === "subvertOptions") {
    if (!Array.isArray(value)) return [];
    return value.flatMap((option) => {
      if (option === null || typeof option !== "object" || Array.isArray(option)) return [];
      const { count, unitIds } = option;
      if (!Number.isSafeInteger(count) || count < 1 || !Array.isArray(unitIds) ||
          !unitIds.every((id: unknown) => typeof id === "string" && id.length > 0)) return [];
      return [{ count, unitIds }];
    });
  }

  if (key === "dueReinforcements") {
    return sanitizeDueReinforcements(value);
  }

  // Enforce strict expected runtime type per prompt key BEFORE any recursive processing.
  if (key === "allowedCounts") {
    if (!Array.isArray(value) || value.length === 0) return undefined;
    // Reject the entire list if malformed so clients can fall back to requiredCount.
    const counts: number[] = [];
    for (const count of value) {
      if (!Number.isSafeInteger(count) || count < 1) return undefined;
      counts.push(count);
    }
    return counts;
  }

  if (NUMBER_PROMPT_KEYS.has(key)) {
    if (typeof value !== "number") {
      return undefined;
    }
    if (BOUNDED_WOUND_NUMBER_KEYS.has(key)) {
      return Number.isSafeInteger(value) && value >= 0 && value <= 100 ? value : undefined;
    }
    if (BOUNDED_POSITIVE_INTEGER_PROMPT_KEYS.has(key)) {
      return Number.isSafeInteger(value) && value >= 1 && value <= 100 ? value : undefined;
    }
    return Number.isFinite(value) ? value : undefined;
  }

  if (BOOLEAN_PROMPT_KEYS.has(key)) {
    return typeof value === "boolean" ? value : undefined;
  }

  if (OPTIONS_ARRAY_PROMPT_KEYS.has(key)) {
    if (!Array.isArray(value)) {
      return undefined;
    }
    const out: unknown[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        out.push(item);
      } else if (item !== null && typeof item === "object" && !Array.isArray(item)) {
        const cleanOpt: Record<string, unknown> = {};
        for (const [optKey, optVal] of Object.entries(item as Record<string, unknown>)) {
          if (!ALLOWED_OPTION_ITEM_KEYS.has(optKey)) {
            continue;
          }
          if (optKey === "enabled" && typeof optVal === "boolean") {
            cleanOpt[optKey] = optVal;
          } else if (optKey !== "enabled" && typeof optVal === "string") {
            cleanOpt[optKey] = optVal;
          }
        }
        if (Object.keys(cleanOpt).length > 0) {
          out.push(cleanOpt);
        }
      }
    }
    return out;
  }

  if (STRING_ARRAY_PROMPT_KEYS.has(key)) {
    if (!Array.isArray(value)) {
      return undefined;
    }
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === "string" && item.length > 0) {
        out.push(item);
      }
    }
    return out;
  }

  // All remaining allowlisted prompt keys are scalar strings (or null for optional IDs).
  if (value === null || typeof value === "string") {
    return value;
  }
  return undefined;
}

/**
 * Projects prompt context strictly through the explicit per-kind allowlist contract,
 * stripping internal frame IDs, barrier IDs, and unauthorized top-level or nested fields.
 */
export function projectPromptContext(
  kind: DecisionKind,
  rawContext: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const allowedKeys = PROMPT_CONTEXT_ALLOWLIST[kind];
  const projected: Record<string, unknown> = {};
  if (allowedKeys === undefined) {
    return projected;
  }
  for (const [key, value] of Object.entries(rawContext)) {
    if (!allowedKeys.has(key) || value === undefined) {
      continue;
    }
    if (key === "initialAssignments") {
      const items = rawContext["possessionIds"];
      const recipients = rawContext["operativeIds"];
      if (!Array.isArray(items) || !Array.isArray(recipients) ||
          !value || typeof value !== "object" || Array.isArray(value)) continue;
      const owners = new Map<string, string>();
      for (const id of items) {
        if (typeof id !== "string" || !id || !Object.hasOwn(value, id)) continue;
        const owner = (value as Record<string, unknown>)[id];
        if (typeof owner === "string" && owner && recipients.includes(owner)) owners.set(id, owner);
      }
      projected[key] = Object.fromEntries(owners);
      continue;
    }
    if (key === "eligibleUnitStrengths" || key === "unitStrengthById") {
      const ids = rawContext["eligibleUnitIds"];
      if (!Array.isArray(ids) || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const strengths = new Map<string, number>();
      for (const id of ids) {
        if (typeof id !== "string" || !Object.hasOwn(value, id)) continue;
        const strength = (value as Record<string, unknown>)[id];
        if (typeof strength === "number" && Number.isSafeInteger(strength) && strength >= 0) {
          strengths.set(id, strength);
        }
      }
      projected[key] = Object.fromEntries(strengths);
      continue;
    }
    const sanitized = sanitizePromptContextValue(key, value, 0);
    if (sanitized !== undefined) {
      projected[key] = deepCloneJson(sanitized);
    }
  }
  return projected;
}

/**
 * Projects `activeDecisionWindow` (or legacy `pendingDecisions`) for `viewerRole`.
 *
 * Simultaneous barrier non-interference guarantee (Gate C):
 * - When a simultaneous `DecisionWindow` is open, `viewerRole`'s own prompt disappears for
 *   `viewerRole` once `viewerRole` commits, while the opponent's entry remains masked as
 *   `{ role: opponent, kind: "hidden", promptId: "redacted" }` regardless of whether the
 *   opponent has committed yet.
 * - Consequently, a seat committing first NEVER alters the peer seat's `promptId`,
 *   `visiblePrompts`, `pendingDecisions`, or `ObservedState`.
 * - When `seatPromptToken` is supplied by the host, emits the seat-local opaque token
 *   rather than global internal `prompt_N` identifiers.
 */
export function projectPrompts(
  state: GameState,
  viewerRole: Role,
  barrierCommittedRolesOrOptions?: ReadonlySet<Role> | PromptProjectionOptions,
): ProjectedPrompts {
  const options: PromptProjectionOptions =
    barrierCommittedRolesOrOptions === undefined
      ? {}
      : "has" in barrierCommittedRolesOrOptions
        ? { barrierCommittedRoles: barrierCommittedRolesOrOptions }
        : barrierCommittedRolesOrOptions;
  const barrierCommittedRoles = options.barrierCommittedRoles;
  const seatPromptToken = options.seatPromptToken;

  const window: DecisionWindow | null | undefined = state.activeDecisionWindow;

  if (window !== undefined && window !== null) {
    if (window.mode === "single") {
      if (window.prompt.role === viewerRole) {
        const exposedPromptId = seatPromptToken ?? window.prompt.promptId;
        let context = window.prompt.context;
        // Derive the rest of the landing party only for the acting seat.
        // Keep historical command prompts and their replay hashes unchanged.
        if (window.prompt.kind === "ops.move" && state.turn === 1 && state.board &&
            context["hasInTransitOperatives"] === true && Array.isArray(context["memberIds"])) {
          const catalog = options.arrivalCatalog;
          const flight = catalog && planOrbitalArrival(state.board, viewerRole, catalog,
            catalog.ruleset.corrections.possessionClassification);
          const aboard = new Set(flight?.paxIds ?? context["memberIds"]);
          if (flight) {
            const { transportId, pilotId, ...other } = context;
            context = { ...other, memberIds: flight.paxIds,
              ...(flight.grounded.length ? { groundedTransportIds: flight.grounded } : {}),
              ...(flight.trId ? { transportId: flight.trId, pilotId: flight.pilotId } : {}) };
          }
          const remainingArrivals = Object.values(state.board.operatives)
            .filter(op => op.role === viewerRole && op.lane === "in_transit" &&
              !op.movedThisSegment && !aboard.has(op.id))
            .sort((a, b) => compareOrdinal(a.id, b.id))
            .map(op => ({ operativeId: op.id, lane: op.lane, transportId: op.transportId }));
          if (remainingArrivals.length) context = { ...context, remainingArrivals };
        }
        const projectedContext = projectPromptContext(window.prompt.kind, context);
        return {
          pendingDecisions: [
            {
              role: window.prompt.role,
              kind: window.prompt.kind,
              promptId: exposedPromptId,
            },
          ],
          visiblePrompts: [
            {
              promptId: exposedPromptId,
              role: window.prompt.role,
              kind: window.prompt.kind,
              context: projectedContext,
            },
          ],
        };
      }
      return {
        pendingDecisions: [
          {
            role: window.prompt.role,
            kind: "hidden",
            promptId: "redacted",
          },
        ],
        visiblePrompts: [],
      };
    }

    // Simultaneous barrier window
    const pendingDecisions: PendingDecision[] = [];
    const visiblePrompts: VisiblePrompt[] = [];

    for (const prompt of window.prompts) {
      if (prompt.role === viewerRole) {
        if (barrierCommittedRoles?.has(viewerRole) === true) {
          // Viewer has already committed; do not re-expose own prompt.
          continue;
        }
        const exposedPromptId = seatPromptToken ?? prompt.promptId;
        const projectedContext = projectPromptContext(prompt.kind, prompt.context);
        pendingDecisions.push({
          role: prompt.role,
          kind: prompt.kind,
          promptId: exposedPromptId,
        });
        visiblePrompts.push({
          promptId: exposedPromptId,
          role: prompt.role,
          kind: prompt.kind,
          context: projectedContext,
        });
      } else {
        // Always keep opponent masked while barrier is open so peer commitment timing never leaks.
        pendingDecisions.push({
          role: prompt.role,
          kind: "hidden",
          promptId: "redacted",
        });
      }
    }

    return { pendingDecisions, visiblePrompts };
  }

  // Phase 1 states must NEVER fall back to exposing raw internal pendingDecisions promptIds.
  if (state.board !== undefined) {
    return {
      pendingDecisions: [],
      visiblePrompts: [],
    };
  }

  // Legacy Phase 0 fallback (no activeDecisionWindow, no Phase 1 board)
  const pendingDecisions: PendingDecision[] = state.pendingDecisions.map((decision) => {
    if (decision.role === viewerRole) {
      return { ...decision };
    }
    return {
      role: decision.role,
      kind: "hidden",
      promptId: "redacted",
    };
  });

  return {
    pendingDecisions,
    visiblePrompts: [],
  };
}
