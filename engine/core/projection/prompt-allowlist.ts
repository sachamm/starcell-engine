import { deepCloneJson } from "../canonical.js";
import type { DecisionKind } from "../decisions.js";
import type { Role } from "../ids.js";

const baseKeys: Readonly<Record<DecisionKind, ReadonlySet<string>>> = {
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
    "isFixedStartingBatch",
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
  "province.deployReinforcements": new Set(["role", "planetId", "environId", "queuedReinforcementCount", "isFixedStartingBatch"]),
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

const provinceKeys: Partial<Record<DecisionKind, readonly string[]>> = {
  "rebellion.purchase": ["fpByEnviron"],
  "province.deployReinforcements": ["deploymentKind", "instanceId"],
  "province.repairPossession": ["canPass"],
  "province.summonSovereign": ["sovereignId", "canPass"],
  "event.chooseOption": ["choicePathOrdinal", "continuationStage"],
  "reward.assign": ["continuationStage"],
  "missions.chooseTarget": [
    "continuationStage", "triggerId", "sourcePlanetId", "targetEffect", "family",
    "systemTargetsRemaining", "canPass", "homeworldSubstitutionEligiblePopIds",
    "colonyQuotasByPopulation", "memberIds", "isCamp", "accumulatedLetters",
  ],
  "search.respond": ["declaredSearcherItemIds", "declaredSearcherSelections", "searcherBonusDelta"],
  "space.allocateLosses": ["lossSource", "source", "lossBudget"],
  "space.recoverDrift": ["eligibleStackIds", "concealedNav2DeclaredThisSegment"],
  "space.loadTransport": ["concealedNav2DeclaredThisSegment"],
  "ops.move": ["eligibleUnitIds", "concealedNav2DeclaredThisSegment"],
  "space.declareBattle": ["targetKind", "mandatory"],
  "space.combatPosture": ["mode", "eligibleUnitIds"],
  "base.detect": ["finalColumnKey"],
  "landing.surfaceMove": ["seg4MovedUnitIds"],
  "landing.blockadeSelect": ["targetEnvironId", "landingUnitIds", "publicEnemyBlockCandidateCount"],
  "landing.determinedAssault": ["battleId", "domain"],
  "reaction.move": ["reactingRole", "consumedDestinationIds"],
  "space.move": ["concealedNav2DeclaredThisSegment"],
  "space.hyperjump": ["concealedNav2DeclaredThisSegment"],
  "space.interceptEntryExit": ["enteringStackId", "crossingId", "eligibleTargetStackIds"],
  "space.interceptStationary": ["targetStackId", "eligibleTargetStackIds"],
  "space.rakeFire": ["crossingId", "targetStackId", "pdbLevel"],
  "space.fleetDetachAttack": ["crossingId", "targetStackId"],
  "opcombat.engage": ["consecutiveNonProgressRounds"],
  "opcombat.posture": ["consecutiveNonProgressRounds"],
  "opcombat.allocateWounds": ["consecutiveNonProgressRounds"],
  "opcombat.resolveDisabled": ["consecutiveNonProgressRounds"],
  "item.respond": ["consecutiveNonProgressRounds"],
};

function buildAllowlist(): typeof baseKeys {
  const keys = { ...baseKeys };
  for (const kind of Object.keys(provinceKeys) as DecisionKind[]) {
    keys[kind] = new Set([...baseKeys[kind], ...(provinceKeys[kind] ?? [])]);
  }
  return keys;
}

export const PROMPT_CONTEXT_ALLOWLIST = buildAllowlist();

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
  "isFixedStartingBatch",
  "hasInTransitOperatives",
  "reservePoolNonEmpty",
  "possessionDeckNonEmpty",
  "activeOperativesLteStartingCount",
  "entersFromSpace",
  "exhausted",
  "willLiftRestrictions",
]);

const STRING_ARRAY_PROMPT_KEYS = new Set([
  "consumedDestinationIds", "eligibleTargetStackIds", "homeworldSubstitutionEligiblePopIds",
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

export interface PromptContextOptions {
  readonly isProvince?: boolean;
  readonly viewerRole?: Role;
  readonly promptRole?: Role;
  readonly phasingRole?: Role;
  readonly activeTurnRole?: Role;
}

const stages = new Set(["event", "ordinary_outcome", "bank_outcome", "bonus_outcome",
  "cleanup_outcome", "failure", "abort", "mission_domino", "control_checkpoint_domino"]);
const NON_PHASING_CHOOSER_PRIVATE_KEYS = new Set(["groupId", "missionCode", "memberIds", "accumulatedLetters",
  "isCamp", "remainingGroupIds", "choicePathOrdinal", "cardId", "eventId"]);
const dominoKeys = new Set(["triggerId", "family", "systemTargetsRemaining",
  "homeworldSubstitutionEligiblePopIds", "colonyQuotasByPopulation", "sourcePlanetId"]);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const bounded = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;

export function sanitizeDeclaredSearcherSelections(value: unknown, ids: unknown) {
  if (!Array.isArray(value) || !Array.isArray(ids) || value.length > 64 ||
      value.length !== ids.length || new Set(ids).size !== ids.length) return undefined;
  const result: { possessionId: string; modeId: string }[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const { possessionId, modeId } = item;
    if (!isId(possessionId) || !isId(modeId) || possessionId !== ids[result.length]) return undefined;
    result.push({ possessionId, modeId });
  }
  return result;
}

export function sanitizeLossSource(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { kind, battleId, transitId, crossingId } = value as Record<string, unknown>;
  if (kind === "space_battle" && isId(battleId)) return { kind, battleId };
  if (kind === "hyperjump" && isId(transitId)) return { kind, transitId };
  if (kind === "raking_fire" && isId(crossingId)) return { kind, crossingId };
  return undefined;
}

export function sanitizeColonyQuotasByPopulation(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 8 || entries.some(([id, n]) =>
    !id || id.length > 48 || (n !== "all" && bounded(n, 0, 48) === undefined))) return undefined;
  return Object.fromEntries(entries);
}

function provinceValue(kind: DecisionKind, key: string, value: unknown, raw: Readonly<Record<string, unknown>>) {
  if (kind === "rebellion.purchase" && key === "fpByEnviron") {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return undefined;
    const entries = Object.entries(value);
    return entries.length <= 96 && entries.every(([id, fp]) => id.length && id.length <= 48 &&
      bounded(fp, 0, Number.MAX_SAFE_INTEGER) !== undefined) ? Object.fromEntries(entries) : undefined;
  }
  if (kind === "missions.chooseTarget" && key === "continuationStage" &&
      (value === "mission_card" || value === "mission_group_resolution" ||
        value === "bonus_draw_batch" || value === "mission_cleanup")) return value;
  if (kind === "province.repairPossession" || kind === "province.summonSovereign" ||
      kind === "province.orbitalRescue" || kind === "hq.initiateRelocation" || kind === "hq.sweep" ||
      kind === "hq.setupSelect") {
    if (key === "canPass") return value === true ? true : undefined;
    if (key === "turn") return bounded(value, 1, 30);
    if (key.endsWith("Ids")) return Array.isArray(value) && value.length <= (key === "eligibleEnvironIds" ? 96 : 64) &&
      value.every(id => isId(id) && id.length <= 64) && new Set(value).size === value.length ? value : undefined;
    return isId(value) && value.length <= 64 ? value : undefined;
  }
  if (key === "eligibleStackIds" || key === "seg4MovedUnitIds" || key === "landingUnitIds" ||
      key === "eligibleTargetStackIds" || (key === "eligibleUnitIds" && (kind === "ops.move" || kind === "space.combatPosture")))
    return Array.isArray(value) && value.length <= 250 && value.every(id => isId(id) && id.length <= 64) &&
      new Set(value).size === value.length ? value : undefined;
  if (kind === "landing.blockadeSelect" && key === "targetEnvironId")
    return isId(value) && value.length <= 48 ? value : undefined;
  if (kind === "landing.determinedAssault" && key === "battleId")
    return isId(value) && value.length <= 64 ? value : undefined;
  if (key === "domain") return value === "space" || value === "ground" ? value : undefined;
  if (key === "publicEnemyBlockCandidateCount") return bounded(value, 0, 250);
  if (key === "pdbLevel") return bounded(value, 0, 2);
  if (key === "lossBudget") return bounded(value, 0, Number.MAX_SAFE_INTEGER);
  if (kind === "space.allocateLosses" && key === "source") {
    const source = sanitizeLossSource(value);
    return source?.kind === "raking_fire" ? source : undefined;
  }
  if (key === "finalColumnKey")
    return isId(value) && ["0", "1", "2", "3", "4", "5-6", "7-8", "9+"].includes(value) ? value : undefined;
  if (kind === "space.declareBattle" && key === "targetKind")
    return value === "interception" || value === "open_fleet" || value === "pdb" ? value : undefined;
  if (kind === "space.declareBattle" && key === "mandatory") return typeof value === "boolean" ? value : undefined;
  if (kind === "space.combatPosture" && key === "mode")
    return value === "fleet_aid_for_pdb" || value === "pdb_aid_for_fleet" ? value : undefined;
  if (key === "choicePathOrdinal") return bounded(value, 0, 63);
  if (key === "consecutiveNonProgressRounds") return bounded(value, 0, 100);
  if (key === "continuationStage") return isId(value) && stages.has(value) ? value : undefined;
  if (key === "lossSource") return sanitizeLossSource(value);
  if (key === "declaredSearcherSelections") return sanitizeDeclaredSearcherSelections(value, raw["declaredSearcherItemIds"]);
  if (key === "declaredSearcherItemIds") return Array.isArray(value) && value.length <= 64 &&
    value.every(isId) && new Set(value).size === value.length ? value : undefined;
  if (key === "searcherBonusDelta") return Number.isSafeInteger(value) ? value : undefined;
  if (key === "possessionDeckNonEmpty") return undefined;
  if (key === "reactingRole") return value === "insurgent" || value === "hegemony" ? value : undefined;
  if (key === "concealedNav2DeclaredThisSegment") return typeof value === "boolean" ? value : undefined;
  if (kind === "missions.chooseTarget") {
    const target = raw["targetKind"];
    const domino = target === "domino_targets";
    const sovereign = target === "sovereign_assassination";
    const grouped = target === "unit" && Array.isArray(raw["subvertOptions"]);
    if (key === "targetKind" && (domino || sovereign || target === "wound_operative" || target === "kill_operatives")) return target;
    if (key === "canPass") return domino ? true : sovereign ? false : undefined;
    if (dominoKeys.has(key) && !domino) return undefined;
    if (domino && (key === "triggerId" || key === "sourcePlanetId"))
      return isId(value) && value.length <= 64 ? value : undefined;
    if (domino && (key === "homeworldSubstitutionEligiblePopIds" || key === "eligibleTargetIds"))
      return Array.isArray(value) && value.length <= (key === "eligibleTargetIds" ? 48 : 8) &&
        value.every(id => isId(id) && id.length <= 48) && new Set(value).size === value.length ? value : undefined;
    if (key === "family") return bounded(value, 1, 3);
    if (key === "systemTargetsRemaining") return bounded(value, 0, 48);
    if (key === "colonyQuotasByPopulation") return sanitizeColonyQuotasByPopulation(value);
    if (key === "subvertOptions" && !grouped) return undefined;
    if (key === "targetEffect" || key === "requiredCount") {
      if (domino || sovereign || grouped) return undefined;
      if (key === "targetEffect") {
        if (target !== "operative" && target !== "wound_operative" && target !== "kill_operatives") return undefined;
        return value === "wound" || value === "eliminate" ? value : undefined;
      }
      const ids = raw["eligibleTargetIds"];
      return Array.isArray(ids) ? bounded(value, 1, Math.min(250, ids.filter(isId).length)) : undefined;
    }
  }
  return sanitizePromptContextValue(key, value, 0);
}

/**
 * Projects prompt context strictly through the explicit per-kind allowlist contract,
 * stripping internal frame IDs, barrier IDs, and unauthorized top-level or nested fields.
 */
export function projectPromptContext(
  kind: DecisionKind,
  rawContext: Readonly<Record<string, unknown>>,
  options: PromptContextOptions = {},
): Readonly<Record<string, unknown>> {
  const isProvince = options.isProvince === true;
  const allowedKeys = (isProvince ? PROMPT_CONTEXT_ALLOWLIST : baseKeys)[kind];
  const phasing = options.phasingRole ?? options.activeTurnRole;
  const redact = isProvince && options.viewerRole !== undefined &&
    phasing !== undefined && options.viewerRole !== phasing &&
    (kind === "missions.chooseTarget" || kind === "event.chooseOption" || kind === "event.chooseForce");
  const squad = isProvince && kind === "opcombat.engage" && rawContext["source"] === "squad";
  const projected: Record<string, unknown> = {};
  if (allowedKeys === undefined) {
    return projected;
  }
  for (const [key, value] of Object.entries(rawContext)) {
    if (!allowedKeys.has(key) || value === undefined || (squad && key === "attackerIds") ||
        (redact && NON_PHASING_CHOOSER_PRIVATE_KEYS.has(key))) {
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
    const sanitized = isProvince ? provinceValue(kind, key, value, rawContext) : sanitizePromptContextValue(key, value, 0);
    if (sanitized !== undefined) {
      projected[key] = deepCloneJson(sanitized);
    }
  }
  if (isProvince && kind === "missions.chooseTarget") {
    const target = projected["targetKind"];
    if (target === "domino_targets" || target === "sovereign_assassination") projected["canPass"] = target === "domino_targets";
    if (target === "wound_operative" || target === "kill_operatives") projected["targetEffect"] = target === "wound_operative" ? "wound" : "eliminate";
    if (projected["targetEffect"] === "wound") projected["requiredCount"] = 1;
  }
  return projected;
}
