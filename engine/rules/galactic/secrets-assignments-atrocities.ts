/**
 * Planetary Secrets, 14-Card Strategic Assignments, and Atrocities
 * (`docs/RULES_SPEC_T3.md` §4).
 */

import type { PlanetarySecretDef, StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { EntityId, EnvironId, OperativeId, PlanetId, Role, UnitId } from "../../core/ids.js";
import { nextInt, type SeededRngState } from "../../core/rng.js";
import { clampLoyalty } from "../queries/galactic-queries.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import {
  applyActiveGalacticEventsForPhase,
  buildEventChoiceScope,
  clearDanglingQuestioningReferences,
  clearPhaseDisabledOperatives,
  eliminateGalacticUnitWithReveal,
  type EliminatedUnitDisclosure,
  enforceGalacticCampRemovalForPlanets,
  executeGalacticEventEffects,
  executePlanetarySecretEffects,
  type GalacticEffectExecutionResult,
  type GalacticEventSelectionMaps,
  getEffectiveGalacticOperativeStat,
  isPlanetarySecretExecutable,
  makeGalacticStageEventKey,
  normalizeGalacticTargetPhase,
  placeGalacticWithheldUnits,
  recomputeGalacticPlanetsControl,
  type RequiredPlayerChoice,
  syncGalacticPossessionsOwnership,
  syncPendingQuestioningResolution,
} from "./events.js";
import { applyTier3HqDestruction, interruptHqRelocationOnHegemonyEntry } from "./hq-fixed.js";
import type {
  ArchiveRemoveTrapAction,
  DeclareAtrocityAction,
  DeclineAtrocityAction,
  EmergencyMoveAction,
  GalacticEnvironState,
  GalacticOperativeState,
  GalacticPlanetState,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticValidationResult,
  PendingSecretResolutionState,
  PlacedPlanetarySecretState,
  ReconstructAssignmentsAction,
  RevealAssignmentAction,
  RevealSecretAction,
  SecretResolutionSelections,
  SetupArrangeAssignmentsAction,
  SetupPlaceSecretsAction,
} from "./types.js";

export const STRATEGIC_ASSIGNMENT_DECK_SIZE = 14;

// ============================================================================
// 1. Planetary Secrets (`galactic.setupPlaceSecrets`, `galactic.revealSecret`,
//    `galactic.archiveRemoveTrap`)
// ============================================================================

export function validatePlaceSecrets(
  state: GalacticState,
  action: SetupPlaceSecretsAction,
): GalacticValidationResult {
  if (state.setupStage !== "setup_place_secrets") {
    return { valid: false, reason: "Secrets may only be placed during Stage 1 of Galactic Setup." };
  }
  const seenPlanets = new Set<PlanetId>();
  const seenSecrets = new Set<EntityId>();
  for (const placement of action.placements) {
    if (seenPlanets.has(placement.planetId)) {
      return { valid: false, reason: `Duplicate secret placement on planet "${placement.planetId}".` };
    }
    if (seenSecrets.has(placement.secretId)) {
      return { valid: false, reason: `Duplicate secretId "${placement.secretId}".` };
    }
    seenPlanets.add(placement.planetId);
    seenSecrets.add(placement.secretId);

    const planet = Object.hasOwn(state.planets, placement.planetId)
      ? state.planets[placement.planetId]
      : undefined;
    if (planet === undefined || !planet.secretEligible || planet.politicalState === "destroyed") {
      return { valid: false, reason: `Planet "${placement.planetId}" is not eligible for a Planetary Secret.` };
    }
    if (!Object.hasOwn(state.planetarySecretCatalog, placement.secretId)) {
      return { valid: false, reason: `Unknown planetary secret "${placement.secretId}".` };
    }
  }
  return { valid: true };
}

export function applyPlaceSecrets(
  state: GalacticState,
  action: SetupPlaceSecretsAction,
): GalacticStepResult {
  const validation = validatePlaceSecrets(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const placed: Record<PlanetId, PlacedPlanetarySecretState> = { ...state.planetarySecrets };
  for (const placement of action.placements) {
    const def = state.planetarySecretCatalog[placement.secretId]!;
    placed[placement.planetId] = Object.freeze({
      planetId: placement.planetId,
      secretId: def.id,
      secretType: def.secretType,
      revealed: false,
      inspectedByRoles: [],
      permanentlyRemoved: false,
      removableByArchive: def.removableByArchive,
      rebellionResourceExempt: def.rebellionResourceExempt,
      oneShot: def.oneShot,
      consumed: false,
    });
  }

  const nextState: GalacticState = {
    ...state,
    planetarySecrets: placed,
    setupStage: "setup_arrange_assignments",
    activeRole: "hegemony",
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.secrets_placed",
    actorRole: null,
    procedureRoot: "galactic.setup",
    summary: `Placed ${action.placements.length} unrevealed Planetary Secret(s) on eligible planets.`,
    detail: { count: action.placements.length },
    patches:
      action.placements.length > 0
        ? [makePatch("secrets_placed", action.placements.map((p) => p.planetId))]
        : [],
  });

  return { state: withBeat, beats: [beat] };
}

/** Selects one concealed candidate the chooser cannot identify; the host samples which. */
export const CONCEALED_CHOICE_ID = "concealed";

const UNRESOLVED_CHOICE_REASON =
  "A pending Planetary Secret decision must be resolved first.";
const INVALID_SELECTION_REASON =
  "The submitted selection does not satisfy the pending Planetary Secret decision.";

const EMPTY_SECRET_SELECTIONS: SecretResolutionSelections = Object.freeze({
  optionIds: Object.freeze([]),
  unitIdGroups: Object.freeze([]),
  operativeIdGroups: Object.freeze([]),
  possessionIds: Object.freeze([]),
  stats: Object.freeze([]),
});

type SecretResolutionContext = Pick<
  PendingSecretResolutionState,
  | "planetId"
  | "environId"
  | "actorOperativeId"
  | "missionGroupOperativeIds"
  | "designatedTargetOperativeId"
>;

/**
 * Binds the discovery context from facts the Insurgent already knows, so the outcome never
 * depends on what the unrevealed secret contains.
 */
function resolveSecretDiscoveryContext(
  state: GalacticState,
  action: RevealSecretAction,
): SecretResolutionContext | null {
  const missionGroup =
    action.missionGroupOperativeIds !== undefined && action.missionGroupOperativeIds.length > 0
      ? action.missionGroupOperativeIds
      : null;
  const base = {
    planetId: action.planetId,
    missionGroupOperativeIds: missionGroup,
    designatedTargetOperativeId: action.designatedTargetOperativeId ?? null,
  };
  if (action.viaOrbitalIntel === true) {
    // A remote reveal exposes nobody, even when operatives happen to be on the planet:
    // stack- and environ-scoped effects find no target.
    return { ...base, environId: null, actorOperativeId: null };
  }
  const isPresent = (op: GalacticOperativeState): boolean =>
    op.role === "insurgent" &&
    (op.lane === "military_stack" || op.lane === "mission_stack") &&
    op.planetId === action.planetId &&
    op.environId !== null &&
    (action.environId === undefined || op.environId === action.environId) &&
    (missionGroup === null || missionGroup.includes(op.id));
  const candidates = Object.values(state.operatives).filter(isPresent);
  const discoverer =
    action.discovererOperativeId !== undefined
      ? candidates.find((op) => op.id === action.discovererOperativeId)
      : candidates.length === 1
        ? candidates[0]
        : undefined;
  if (discoverer !== undefined) {
    return { ...base, environId: discoverer.environId, actorOperativeId: discoverer.id };
  }
  return null;
}

function runSecretEffects(
  state: GalacticState,
  secretDef: PlanetarySecretDef,
  context: SecretResolutionContext,
  selections: SecretResolutionSelections,
): GalacticEffectExecutionResult {
  return executePlanetarySecretEffects(state, secretDef, {
    planetId: context.planetId,
    actorRole: "insurgent",
    ...(context.environId !== null ? { environId: context.environId } : {}),
    ...(context.actorOperativeId !== null ? { actorOperativeId: context.actorOperativeId } : {}),
    ...(context.missionGroupOperativeIds !== null
      ? { missionGroupOperativeIds: context.missionGroupOperativeIds }
      : {}),
    ...(context.designatedTargetOperativeId !== null
      ? { designatedTargetOperativeId: context.designatedTargetOperativeId }
      : {}),
    chosenOptionIds: selections.optionIds,
    chosenUnitIdGroups: selections.unitIdGroups,
    chosenOperativeIdGroups: selections.operativeIdGroups,
    chosenPossessionIds: selections.possessionIds,
    chosenStats: selections.stats,
    deferPlayerChoices: true,
    promptEveryChoice: true,
  });
}

/** Whether `candidateId` is something the choosing seat is not allowed to identify. */
function isConcealedFromChooser(
  state: GalacticState,
  choice: RequiredPlayerChoice,
  candidateId: string,
): boolean {
  if (choice.kind === "eliminate_enemy_units" || choice.kind === "subvert_enemy_units") {
    const unit = Object.hasOwn(state.units, candidateId) ? state.units[candidateId] : undefined;
    return unit === undefined || (unit.role !== choice.chooserRole && !unit.revealed);
  }
  if (choice.kind === "wound_operative" || choice.kind === "kill_operatives") {
    const op = Object.hasOwn(state.operatives, candidateId)
      ? state.operatives[candidateId]
      : undefined;
    // Only a mission stack can be undetected; every other lane is known to both seats.
    return (
      op === undefined ||
      (op.role !== choice.chooserRole && op.lane === "mission_stack" && !op.detected)
    );
  }
  // Secrets act for the Insurgent, so `lose_possession` always names Insurgent possessions.
  return choice.kind === "lose_possession" && choice.chooserRole !== "insurgent";
}

/** Choice options the choosing seat may see: identifiable candidates plus one opaque entry. */
export function getSeatVisibleSecretChoiceOptions(
  state: GalacticState,
  choice: RequiredPlayerChoice,
): readonly string[] {
  const visible = choice.feasibleOptionIds.filter(
    (id) => !isConcealedFromChooser(state, choice, id),
  );
  return visible.length < choice.feasibleOptionIds.length
    ? [...visible, CONCEALED_CHOICE_ID]
    : visible;
}


function appendSecretSelection(
  selections: SecretResolutionSelections,
  kind: RequiredPlayerChoice["kind"],
  ids: readonly string[],
): SecretResolutionSelections {
  switch (kind) {
    case "choose_one":
      return { ...selections, optionIds: [...selections.optionIds, ...ids] };
    case "eliminate_enemy_units":
    case "subvert_enemy_units":
      return { ...selections, unitIdGroups: [...selections.unitIdGroups, ids] };
    case "wound_operative":
    case "kill_operatives":
    case "free_prisoners":
    case "acquire_possession":
      return { ...selections, operativeIdGroups: [...selections.operativeIdGroups, ids] };
    case "lose_possession":
      return { ...selections, possessionIds: [...selections.possessionIds, ...ids] };
    case "modify_stat":
      return { ...selections, stats: [...selections.stats, ...(ids as readonly StatKey[])] };
  }
}

/** Pulls the submitted answer for `choice` off the front of the matching selection list. */
function createSelectionQueue(
  action: RevealSecretAction,
): (choice: RequiredPlayerChoice) => readonly string[] | undefined {
  const options = [
    ...(action.chosenOptionIds ??
      (action.chosenOptionId !== undefined ? [action.chosenOptionId] : [])),
  ];
  const unitGroups = [
    ...(action.chosenUnitIdGroups ??
      (action.chosenUnitIds !== undefined ? [action.chosenUnitIds] : [])),
  ];
  const operativeGroups = [
    ...(action.chosenOperativeIdGroups ??
      (action.chosenOperativeIds !== undefined ? [action.chosenOperativeIds] : [])),
  ];
  const possessions = [...(action.chosenPossessionIds ?? [])];
  const stats: string[] = [
    ...(action.chosenStats ?? (action.chosenStat !== undefined ? [action.chosenStat] : [])),
  ];
  const single = (value: string | undefined): readonly string[] | undefined =>
    value === undefined ? undefined : [value];
  return (choice) => {
    switch (choice.kind) {
      case "choose_one":
        return single(options.shift());
      case "eliminate_enemy_units":
      case "subvert_enemy_units":
        return unitGroups.shift();
      case "wound_operative":
      case "kill_operatives":
      case "free_prisoners":
      case "acquire_possession":
        return operativeGroups.shift();
      case "lose_possession":
        return possessions.length > 0 ? possessions.splice(0, choice.requiredCount) : undefined;
      case "modify_stat":
        return single(stats.shift());
    }
  };
}

type SecretAdvance =
  | { readonly done: true; readonly exec: GalacticEffectExecutionResult }
  | {
      readonly done: false;
      readonly rng: SeededRngState;
      readonly selections: SecretResolutionSelections;
      readonly choice: RequiredPlayerChoice;
      readonly answeredCount: number;
    };

/**
 * Re-runs the secret's effects from the untouched state with every answer so far, consuming the
 * submitting seat's answers in order until a choice is unanswered, illegal or another seat's.
 */
function advanceSecretResolution(
  state: GalacticState,
  secretDef: PlanetarySecretDef,
  context: SecretResolutionContext,
  startSelections: SecretResolutionSelections,
  submittingRole: Role,
  action: RevealSecretAction,
): SecretAdvance {
  const nextAnswer = createSelectionQueue(action);
  let working = state;
  let selections = startSelections;
  let answeredCount = 0;
  let exec = runSecretEffects(working, secretDef, context, selections);

  while (exec.pendingChoice !== undefined) {
    const choice = exec.pendingChoice;
    const stop = { done: false, rng: working.rng, selections, choice, answeredCount } as const;
    if (choice.chooserRole !== submittingRole) {
      return stop;
    }
    const answer = nextAnswer(choice);
    if (answer === undefined) {
      return stop;
    }
    const named = answer.filter((id) => id !== CONCEALED_CHOICE_ID);
    // Naming a concealed candidate is as invalid as naming a nonexistent one.
    if (named.some((id) => isConcealedFromChooser(working, choice, id))) {
      return stop;
    }
    let ids = named;
    if (named.length < answer.length) {
      // Any `requiredCount` distinct candidates are legal for a chooser who does not own them.
      if (answer.length !== choice.requiredCount) {
        return stop;
      }
      // The dedicated `setup` stream keeps this draw from changing dice the effects already used.
      let rng = working.rng;
      const pool = choice.feasibleOptionIds.filter((id) =>
        isConcealedFromChooser(working, choice, id),
      );
      for (let i = pool.length - 1; i > 0; i -= 1) {
        const draw = nextInt(rng, 0, i, "setup");
        rng = draw.next;
        [pool[i], pool[draw.value]] = [pool[draw.value]!, pool[i]!];
      }
      working = { ...working, rng };
      ids = [...named, ...pool.slice(0, answer.length - named.length)];
    }

    const nextSelections = appendSecretSelection(selections, choice.kind, ids);
    const nextExec = runSecretEffects(working, secretDef, context, nextSelections);
    if (
      nextExec.pendingChoice?.kind === choice.kind &&
      nextExec.pendingChoice.choiceIndex === choice.choiceIndex
    ) {
      return stop;
    }
    selections = nextSelections;
    exec = nextExec;
    answeredCount += 1;
  }
  return { done: true, exec };
}

function getSecretDef(
  state: GalacticState,
  placed: PlacedPlanetarySecretState,
): PlanetarySecretDef | undefined {
  return Object.hasOwn(state.planetarySecretCatalog, placed.secretId)
    ? state.planetarySecretCatalog[placed.secretId]
    : undefined;
}

/** The seat that must answer before play continues, or `null`. */
export function getPendingSecretChooserRole(state: GalacticState): Role | null {
  return state.pendingSecretResolution?.choice.chooserRole ?? null;
}

function validatePendingSecretSelection(
  state: GalacticState,
  pending: PendingSecretResolutionState,
  action: RevealSecretAction,
): GalacticValidationResult {
  const submittingRole = action.chooserRole ?? "insurgent";
  if (action.planetId !== pending.planetId || submittingRole !== pending.choice.chooserRole) {
    return { valid: false, reason: UNRESOLVED_CHOICE_REASON };
  }
  const secretDef = getSecretDef(state, state.planetarySecrets[pending.planetId]!)!;
  const advance = advanceSecretResolution(
    state,
    secretDef,
    pending,
    pending.selections,
    submittingRole,
    action,
  );
  return advance.done || advance.answeredCount > 0
    ? { valid: true }
    : { valid: false, reason: INVALID_SELECTION_REASON };
}

/**
 * Authorizes one remote reveal through a resolved orbital-intelligence object or trait, so
 * `galactic.revealSecret` may use `viaOrbitalIntel` without an operative on the planet.
 */
export function authorizeOrbitalIntelReveal(
  state: GalacticState,
  planetId: PlanetId,
): GalacticStepResult {
  if (!Object.hasOwn(state.planets, planetId)) {
    throw new Error(`Unknown planet "${planetId}" for orbital intelligence authorization.`);
  }
  const nextState: GalacticState = {
    ...state,
    authorizedOrbitalIntelPlanetIds: Array.from(
      new Set<PlanetId>([...(state.authorizedOrbitalIntelPlanetIds ?? []), planetId]),
    ).sort(compareOrdinal),
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.orbital_intel_authorized",
    actorRole: "insurgent",
    procedureRoot: "galactic.planetary_secrets",
    summary: `Authorized an orbital-intelligence secret reveal on planet "${planetId}".`,
    detail: { planetId },
  });
  return { state: withBeat, beats: [beat] };
}

/**
 * Authoritatively authorizes archive discovery (globally when `planetId` is omitted,
 * or for a specific target planet) so `galactic.revealSecret` may use `discoverySource: "archive"`.
 */
export function authorizeArchiveDiscovery(
  state: GalacticState,
  planetId?: PlanetId,
): GalacticStepResult {
  if (planetId !== undefined && !Object.hasOwn(state.planets, planetId)) {
    throw new Error(`Unknown planet "${planetId}" for archive discovery authorization.`);
  }
  const nextState: GalacticState =
    planetId === undefined
      ? {
          ...state,
          archiveDiscoveryAuthorized: true,
        }
      : {
          ...state,
          authorizedArchiveDiscoveryPlanetIds: Array.from(
            new Set<PlanetId>([...(state.authorizedArchiveDiscoveryPlanetIds ?? []), planetId]),
          ).sort(compareOrdinal),
        };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.archive_discovery_authorized",
    actorRole: "insurgent",
    procedureRoot: "galactic.planetary_secrets",
    summary:
      planetId !== undefined
        ? `Authorized archive secret discovery on planet "${planetId}".`
        : "Authorized archive secret discovery.",
    detail: { planetId: planetId ?? null },
  });
  return { state: withBeat, beats: [beat] };
}

/**
 * Normal Planetary Secret reveal (including orbital-intelligence traits/objects)
 * occurs strictly at the START of the Opposing Search phase during an Insurgent Player Turn —
 * NEVER mid-movement and NEVER during a Hegemony Player Turn.
 *
 * Until the reveal commits, no result may depend on the secret's identity or contents. Choices
 * the secret requires open afterwards as `pendingSecretResolution`, one seat at a time.
 */
export function validateRevealSecret(
  state: GalacticState,
  action: RevealSecretAction,
): GalacticValidationResult {
  const pending = state.pendingSecretResolution ?? null;
  if (pending !== null) {
    return validatePendingSecretSelection(state, pending, action);
  }
  if (action.chooserRole !== undefined && action.chooserRole !== "insurgent") {
    return { valid: false, reason: "Only the Insurgent may reveal a Planetary Secret." };
  }
  const isInsurgentTurn =
    state.activeRole === "insurgent" &&
    (state.stage === "pt1_insurgent" || state.stage === "pt3_insurgent");
  if (!isInsurgentTurn || state.subPhase !== "opposing_search_start") {
    return {
      valid: false,
      reason:
        "Planetary Secrets (including orbital-intelligence reveals) resolve strictly at the start of Opposing Search during an Insurgent Player Turn — never mid-movement.",
    };
  }
  if (state.pendingArchiveTrapPlanetId !== null) {
    return {
      valid: false,
      reason: `Mandatory archive trap removal on "${state.pendingArchiveTrapPlanetId}" must be resolved before revealing another secret.`,
    };
  }

  const placed = Object.hasOwn(state.planetarySecrets, action.planetId)
    ? state.planetarySecrets[action.planetId]
    : undefined;
  if (placed === undefined || placed.permanentlyRemoved) {
    return { valid: false, reason: `No active Planetary Secret exists on planet "${action.planetId}".` };
  }
  if (placed.revealed) {
    return { valid: false, reason: `Planetary Secret on planet "${action.planetId}" is already revealed.` };
  }
  if (
    !Object.hasOwn(state.planets, action.planetId) ||
    state.planets[action.planetId]!.politicalState !== "active"
  ) {
    return {
      valid: false,
      reason: `Planet "${action.planetId}" is destroyed; its Planetary Secret can no longer be revealed.`,
    };
  }
  if (action.environId !== undefined) {
    const env = Object.hasOwn(state.environs, action.environId)
      ? state.environs[action.environId]
      : undefined;
    if (env === undefined || env.planetId !== action.planetId) {
      return {
        valid: false,
        reason: `Environ "${action.environId}" does not belong to planet "${action.planetId}".`,
      };
    }
  }
  let explicitDiscovererEnvironId: EnvironId | undefined;
  if (action.discovererOperativeId !== undefined) {
    const op = Object.hasOwn(state.operatives, action.discovererOperativeId)
      ? state.operatives[action.discovererOperativeId]
      : undefined;
    if (
      op === undefined ||
      op.role !== "insurgent" ||
      (op.lane !== "military_stack" && op.lane !== "mission_stack") ||
      op.planetId !== action.planetId ||
      op.environId === null ||
      (action.environId !== undefined && op.environId !== action.environId)
    ) {
      return {
        valid: false,
        reason: `Discoverer operative "${action.discovererOperativeId}" must be an active Insurgent operative on planet "${action.planetId}".`,
      };
    }
    explicitDiscovererEnvironId = op.environId;
  }
  if (action.missionGroupOperativeIds !== undefined) {
    const seenGroupEnvs = new Set<EnvironId>();
    for (const memberId of action.missionGroupOperativeIds) {
      const op = Object.hasOwn(state.operatives, memberId)
        ? state.operatives[memberId]
        : undefined;
      if (
        op === undefined ||
        op.role !== "insurgent" ||
        (op.lane !== "military_stack" && op.lane !== "mission_stack") ||
        op.planetId !== action.planetId ||
        op.environId === null ||
        (action.environId !== undefined && op.environId !== action.environId) ||
        (explicitDiscovererEnvironId !== undefined && op.environId !== explicitDiscovererEnvironId)
      ) {
        return {
          valid: false,
          reason: `Mission group operative "${memberId}" must be an active Insurgent operative in the discovery environ on planet "${action.planetId}".`,
        };
      }
      seenGroupEnvs.add(op.environId);
      if (seenGroupEnvs.size > 1) {
        return {
          valid: false,
          reason: `Mission group operatives must all occupy the same environ on planet "${action.planetId}".`,
        };
      }
    }
  }
  if (action.designatedTargetOperativeId !== undefined) {
    const targetOp = Object.hasOwn(state.operatives, action.designatedTargetOperativeId)
      ? state.operatives[action.designatedTargetOperativeId]
      : undefined;
    if (
      targetOp === undefined ||
      targetOp.lane === "eliminated" ||
      targetOp.lane === "reserve" ||
      targetOp.planetId !== action.planetId ||
      (action.environId !== undefined && targetOp.environId !== action.environId)
    ) {
      return {
        valid: false,
        reason: `Designated target operative "${action.designatedTargetOperativeId}" must be an active deployed operative on planet "${action.planetId}".`,
      };
    }
  }
  const discoverySource = action.discoverySource ?? "opposing_search";
  if (discoverySource === "archive") {
    const hasRevealedArchiveIntel = Object.values(state.planetarySecrets).some(
      (s) => s.revealed && !s.permanentlyRemoved && s.secretType === "archive_intel",
    );
    const hasAuthorizedPlanet =
      state.authorizedArchiveDiscoveryPlanetIds?.includes(action.planetId) ?? false;
    if (
      state.archiveDiscoveryAuthorized !== true &&
      !hasAuthorizedPlanet &&
      !hasRevealedArchiveIntel
    ) {
      return {
        valid: false,
        reason:
          'Archive secret discovery ("archive") requires authoritative archive discovery authorization (such as a revealed archive_intel Planetary Secret).',
      };
    }
  }
  if (action.viaOrbitalIntel === true) {
    if (!(state.authorizedOrbitalIntelPlanetIds?.includes(action.planetId) ?? false)) {
      return {
        valid: false,
        reason:
          "An orbital-intelligence reveal requires an authorized orbital-intelligence object or trait.",
      };
    }
    if (
      action.discovererOperativeId !== undefined ||
      action.environId !== undefined ||
      action.missionGroupOperativeIds !== undefined
    ) {
      return {
        valid: false,
        reason: "An orbital-intelligence reveal is remote and cannot name a discoverer or environ.",
      };
    }
  }
  if (resolveSecretDiscoveryContext(state, action) === null) {
    return {
      valid: false,
      reason: `Revealing a Planetary Secret requires an active Insurgent discoverer on planet "${action.planetId}" (set environId or discovererOperativeId when more than one is present) or authorized orbital intelligence.`,
    };
  }
  const secretDef = getSecretDef(state, placed);
  if (secretDef !== undefined && !isPlanetarySecretExecutable(state, secretDef)) {
    // A campaign configuration fault, not a player error: name neither the secret nor the effect.
    return { valid: false, reason: "This campaign's rules cannot resolve that Planetary Secret." };
  }
  return { valid: true };
}

function markSecretRevealed(
  placed: PlacedPlanetarySecretState,
  consumed: boolean,
): PlacedPlanetarySecretState {
  return Object.freeze({
    ...placed,
    revealed: true,
    inspectedByRoles: Array.from(
      new Set<Role>([...placed.inspectedByRoles, "insurgent", "hegemony"]),
    ),
    consumed,
  });
}

function applyPendingSecretSelection(
  state: GalacticState,
  pending: PendingSecretResolutionState,
  action: RevealSecretAction,
): GalacticStepResult {
  const placed = state.planetarySecrets[pending.planetId]!;
  const advance = advanceSecretResolution(
    state,
    getSecretDef(state, placed)!,
    pending,
    pending.selections,
    pending.choice.chooserRole,
    action,
  );
  if (!advance.done) {
    // Another decision is still open. Emit nothing: a beat would tell the other seat about it.
    return {
      state: {
        ...state,
        rng: advance.rng,
        pendingSecretResolution: Object.freeze({
          ...pending,
          selections: advance.selections,
          choice: advance.choice,
        }),
      },
      beats: [],
    };
  }
  const nextState: GalacticState = {
    ...advance.exec.state,
    planetarySecrets: {
      ...advance.exec.state.planetarySecrets,
      [pending.planetId]: markSecretRevealed(placed, placed.oneShot),
    },
    pendingSecretResolution: null,
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.secret_effects_resolved",
    actorRole: "insurgent",
    procedureRoot: "galactic.opposing_search_start",
    summary: `Planetary Secret "${placed.secretId}" on planet "${pending.planetId}" took effect.`,
    detail: {
      planetId: pending.planetId,
      secretId: placed.secretId,
      appliedEffectKinds: advance.exec.appliedEffectKinds,
      eliminatedUnits: advance.exec.eliminatedUnits ?? [],
    },
  });
  return { state: withBeat, beats: [beat] };
}

export function applyRevealSecret(
  state: GalacticState,
  action: RevealSecretAction,
): GalacticStepResult {
  const validation = validateRevealSecret(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }
  const alreadyPending = state.pendingSecretResolution ?? null;
  if (alreadyPending !== null) {
    return applyPendingSecretSelection(state, alreadyPending, action);
  }

  const placed = state.planetarySecrets[action.planetId]!;
  // Mandatory archive trap removal is queued ONLY when an archive-removable trap
  // is discovered via an archive discovery (`discoverySource === "archive"`),
  // never on an ordinary Opposing Search reveal.
  const discoverySource = action.discoverySource ?? "opposing_search";
  const isArchiveTrapDiscovery =
    discoverySource === "archive" && placed.secretType === "trap" && placed.removableByArchive;

  let workingState = state;
  let appliedEffectKinds: readonly string[] = [];
  let eliminatedUnitDisclosures: readonly EliminatedUnitDisclosure[] = [];
  let pendingSecretResolution: PendingSecretResolutionState | null = null;
  const secretDef = getSecretDef(state, placed);
  if (secretDef !== undefined && secretDef.effects.length > 0 && !isArchiveTrapDiscovery) {
    const context = resolveSecretDiscoveryContext(state, action)!;
    const advance = advanceSecretResolution(
      state,
      secretDef,
      context,
      EMPTY_SECRET_SELECTIONS,
      "insurgent",
      action,
    );
    if (advance.done) {
      workingState = advance.exec.state;
      appliedEffectKinds = advance.exec.appliedEffectKinds;
      eliminatedUnitDisclosures = advance.exec.eliminatedUnits ?? [];
    } else {
      workingState = { ...state, rng: advance.rng };
      pendingSecretResolution = Object.freeze({
        ...context,
        selections: advance.selections,
        choice: advance.choice,
      });
    }
  }

  const updatedSecret = markSecretRevealed(
    placed,
    placed.oneShot && pendingSecretResolution === null,
  );

  const archiveTrapTarget = isArchiveTrapDiscovery
    ? action.planetId
    : workingState.pendingArchiveTrapPlanetId;
  const remainingAuthorizedPlanets =
    discoverySource === "archive" &&
    workingState.authorizedArchiveDiscoveryPlanetIds?.includes(action.planetId)
      ? workingState.authorizedArchiveDiscoveryPlanetIds.filter((pid) => pid !== action.planetId)
      : workingState.authorizedArchiveDiscoveryPlanetIds;

  const nextState: GalacticState = {
    ...workingState,
    planetarySecrets: {
      ...workingState.planetarySecrets,
      [action.planetId]: updatedSecret,
    },
    pendingArchiveTrapPlanetId: archiveTrapTarget,
    ...(placed.secretType === "archive_intel" ? { archiveDiscoveryAuthorized: true } : {}),
    ...(remainingAuthorizedPlanets !== undefined
      ? { authorizedArchiveDiscoveryPlanetIds: remainingAuthorizedPlanets }
      : {}),
    ...(action.viaOrbitalIntel === true
      ? {
          authorizedOrbitalIntelPlanetIds: (
            workingState.authorizedOrbitalIntelPlanetIds ?? []
          ).filter((pid) => pid !== action.planetId),
        }
      : {}),
    ...(pendingSecretResolution !== null ? { pendingSecretResolution } : {}),
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.secret_revealed",
    actorRole: "insurgent",
    procedureRoot: "galactic.opposing_search_start",
    summary: `Planetary Secret "${placed.secretId}" (${placed.secretType}) revealed on planet "${action.planetId}".`,
    detail: {
      planetId: action.planetId,
      secretId: placed.secretId,
      secretType: placed.secretType,
      viaOrbitalIntel: Boolean(action.viaOrbitalIntel),
      discoverySource,
      effectsPending: pendingSecretResolution !== null,
      appliedEffectKinds,
      eliminatedUnits: eliminatedUnitDisclosures,
    },
    patches: [makePatch("secret_revealed", [action.planetId])],
  });

  return { state: withBeat, beats: [beat] };
}

/**
 * Mandatory total permanent removal of an archive-discovered trap (`passLabel: null`).
 */
export function validateArchiveRemoveTrap(
  state: GalacticState,
  action: ArchiveRemoveTrapAction,
): GalacticValidationResult {
  if (state.pendingArchiveTrapPlanetId === null) {
    return {
      valid: false,
      reason: "No archive-discovered trap removal is currently pending.",
    };
  }
  if (state.pendingArchiveTrapPlanetId !== action.planetId) {
    return {
      valid: false,
      reason: `Archive trap removal must target pending planet "${state.pendingArchiveTrapPlanetId}", not "${action.planetId}".`,
    };
  }
  const placed = Object.hasOwn(state.planetarySecrets, action.planetId)
    ? state.planetarySecrets[action.planetId]
    : undefined;
  if (placed === undefined) {
    return { valid: false, reason: `No Planetary Secret found on planet "${action.planetId}".` };
  }
  if (placed.permanentlyRemoved) {
    return { valid: false, reason: `Trap on planet "${action.planetId}" is already permanently removed.` };
  }
  if (placed.secretType !== "trap" || !placed.removableByArchive) {
    return {
      valid: false,
      reason: `Secret on planet "${action.planetId}" is not an archive-removable trap.`,
    };
  }
  return { valid: true };
}

export function applyArchiveRemoveTrap(
  state: GalacticState,
  action: ArchiveRemoveTrapAction,
): GalacticStepResult {
  const validation = validateArchiveRemoveTrap(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const placed = state.planetarySecrets[action.planetId]!;
  const removedSecret: PlacedPlanetarySecretState = Object.freeze({
    ...placed,
    revealed: true,
    permanentlyRemoved: true,
    consumed: true,
  });

  const nextState: GalacticState = {
    ...state,
    planetarySecrets: {
      ...state.planetarySecrets,
      [action.planetId]: removedSecret,
    },
    pendingArchiveTrapPlanetId:
      state.pendingArchiveTrapPlanetId === action.planetId ? null : state.pendingArchiveTrapPlanetId,
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.archive_trap_removed",
    actorRole: "insurgent",
    procedureRoot: "galactic.planetary_secrets",
    summary: `Archive-discovered trap "${placed.secretId}" on planet "${action.planetId}" permanently removed.`,
    detail: {
      planetId: action.planetId,
      secretId: placed.secretId,
      permanentlyRemoved: true,
    },
    patches: [makePatch("secret_permanently_removed", [action.planetId])],
  });

  return { state: withBeat, beats: [beat] };
}

// ============================================================================
// 2. 14-Card Strategic Assignments (`galactic.setupArrangeAssignments`,
//    `galactic.revealAssignment`, `galactic.reconstructAssignments`,
//    `galactic.emergencyMove`)
// ============================================================================

export function validateArrangeAssignments(
  state: GalacticState,
  action: SetupArrangeAssignmentsAction,
): GalacticValidationResult {
  if (state.setupStage !== "setup_arrange_assignments") {
    return {
      valid: false,
      reason: "Strategic Assignment queue arrangement occurs during Stage 2 of Galactic Setup.",
    };
  }
  return validateAssignmentDeckPermutation(state, action.orderedCardIds);
}

function validateAssignmentDeckPermutation(
  state: GalacticState,
  orderedCardIds: readonly EntityId[],
): GalacticValidationResult {
  const catalogIds = Object.keys(state.strategicAssignments.catalog);
  const expectedSize =
    catalogIds.length === STRATEGIC_ASSIGNMENT_DECK_SIZE
      ? STRATEGIC_ASSIGNMENT_DECK_SIZE
      : catalogIds.length;

  if (orderedCardIds.length !== expectedSize) {
    return {
      valid: false,
      reason: `Strategic Assignment queue must contain exactly ${expectedSize} cards (received ${orderedCardIds.length}).`,
    };
  }
  const seen = new Set<EntityId>();
  for (const id of orderedCardIds) {
    if (seen.has(id)) {
      return { valid: false, reason: `Duplicate Strategic Assignment card "${id}".` };
    }
    if (!Object.hasOwn(state.strategicAssignments.catalog, id)) {
      return { valid: false, reason: `Unknown Strategic Assignment card "${id}".` };
    }
    seen.add(id);
  }
  return { valid: true };
}

export function applyArrangeAssignments(
  state: GalacticState,
  action: SetupArrangeAssignmentsAction,
): GalacticStepResult {
  const validation = validateArrangeAssignments(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const nextSetupStage =
    state.hq.mode === "disabled" ? "setup_deploy_hegemony" : "setup_select_hq";
  const nextActiveRole = state.hq.mode === "disabled" ? "hegemony" : "insurgent";

  const nextState: GalacticState = {
    ...state,
    setupStage: nextSetupStage,
    activeRole: nextActiveRole,
    strategicAssignments: {
      ...state.strategicAssignments,
      queueOrder: [...action.orderedCardIds],
      nextIndex: 0,
      activeCardId: null,
      insurgentPeekedCardId: null,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.assignments_arranged",
    actorRole: "hegemony",
    procedureRoot: "galactic.setup",
    summary: `Hegemony privately arranged ${action.orderedCardIds.length} Strategic Assignment cards.`,
    detail: { count: action.orderedCardIds.length },
  });

  return { state: withBeat, beats: [beat] };
}

/**
 * Checks whether Strategic Assignment restrictions are currently active.
 * Normative timing: restrictions stay active through the remainder of the Game Turn
 * in which HQ disclosure occurs, and lift strictly at the NEXT Game Turn's Strategic Assignment Stage.
 */
export function areStrategicAssignmentRestrictionsActive(state: GalacticState): boolean {
  if (state.strategicAssignments.restrictionsLifted) {
    return false;
  }
  return true;
}

function extractEventSelectionMaps(
  action: RevealAssignmentAction,
): GalacticEventSelectionMaps | undefined {
  if (
    action.chosenOptionIdByEventId === undefined &&
    action.chosenUnitIdsByEventId === undefined &&
    action.chosenOperativeIdsByEventId === undefined &&
    action.chosenPossessionIdsByEventId === undefined &&
    action.chosenStatByEventId === undefined
  ) {
    return undefined;
  }
  return {
    ...(action.chosenOptionIdByEventId !== undefined
      ? { chosenOptionIdByEventId: action.chosenOptionIdByEventId }
      : {}),
    ...(action.chosenUnitIdsByEventId !== undefined
      ? { chosenUnitIdsByEventId: action.chosenUnitIdsByEventId }
      : {}),
    ...(action.chosenOperativeIdsByEventId !== undefined
      ? { chosenOperativeIdsByEventId: action.chosenOperativeIdsByEventId }
      : {}),
    ...(action.chosenPossessionIdsByEventId !== undefined
      ? { chosenPossessionIdsByEventId: action.chosenPossessionIdsByEventId }
      : {}),
    ...(action.chosenStatByEventId !== undefined
      ? { chosenStatByEventId: action.chosenStatByEventId }
      : {}),
  };
}

export function validateRevealAssignment(
  state: GalacticState,
  action: RevealAssignmentAction,
): GalacticValidationResult {
  if (state.stage !== "strategic_assignment") {
    return {
      valid: false,
      reason: "Strategic Assignment reveal is only valid during the Strategic Assignment Stage.",
    };
  }
  const noCardsInCatalog = Object.keys(state.strategicAssignments.catalog).length === 0;
  const shouldLiftNow =
    noCardsInCatalog ||
    (state.hq.disclosedOnTurn !== null && state.turn > state.hq.disclosedOnTurn);
  if (!shouldLiftNow && state.strategicAssignments.nextIndex >= state.strategicAssignments.queueOrder.length) {
    return {
      valid: false,
      reason: "14-card Strategic Assignment deck is exhausted; reconstructAssignments is required first.",
    };
  }
  const nextCardId = shouldLiftNow
    ? null
    : state.strategicAssignments.queueOrder[state.strategicAssignments.nextIndex]!;
  const workingBase: GalacticState = shouldLiftNow
    ? {
        ...state,
        stage: "pt1_insurgent",
        turnSlot: 1,
        activeRole: "insurgent",
        subPhase: "start",
        strategicAssignments: {
          ...state.strategicAssignments,
          restrictionsLifted: true,
          insurgentPeekedCardId: null,
          emergencyMoveUsedThisTurn: false,
        },
      }
    : {
        ...state,
        stage: "pt1_insurgent",
        turnSlot: 1,
        activeRole: "insurgent",
        subPhase: "start",
        strategicAssignments: {
          ...state.strategicAssignments,
          activeCardId: nextCardId,
          nextIndex: state.strategicAssignments.nextIndex + 1,
          insurgentPeekedCardId:
            state.strategicAssignments.insurgentPeekedCardId === nextCardId
              ? null
              : state.strategicAssignments.insurgentPeekedCardId,
          emergencyMoveUsedThisTurn: false,
        },
      };
  let workingState = placeGalacticWithheldUnits(
    clearPhaseDisabledOperatives(workingBase),
    "insurgent",
  ).state;
  const selectionMaps = extractEventSelectionMaps(action);
  const pt1Phases = ["pt1_insurgent", "player_turn", "movement"];
  const firedKeys = new Set(workingState.galacticEvents.firedEventKeysThisStage ?? []);
  for (const active of workingState.galacticEvents.activeEvents) {
    const def = workingState.galacticEvents.catalog[active.eventId];
    if (
      def === undefined ||
      def.effects.length === 0 ||
      (def.targetPhase !== "any" &&
        !pt1Phases.includes(normalizeGalacticTargetPhase(def.targetPhase)))
    ) {
      continue;
    }
    if (firedKeys.has(makeGalacticStageEventKey(workingState, def.id))) {
      continue;
    }
    const baseScope = buildEventChoiceScope(def.id, selectionMaps);
    const res = executeGalacticEventEffects(workingState, def, {
      ...baseScope,
      deferPlayerChoices: true,
    });
    if (res.pendingChoice !== undefined) {
      return {
        valid: false,
        reason: `Active Galactic Event "${def.id}": ${res.pendingChoice.reason}`,
      };
    }
    if (res.unsupportedEffect !== undefined) {
      return {
        valid: false,
        reason: `Active Galactic Event "${def.id}": ${res.unsupportedEffect.reason}`,
      };
    }
    workingState = res.state;
  }
  return { valid: true };
}

export function applyRevealAssignment(
  state: GalacticState,
  action: RevealAssignmentAction,
): GalacticStepResult {
  const validation = validateRevealAssignment(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  // Lift restrictions strictly at the next Game Turn's Strategic Assignment Stage after HQ disclosure.
  const noCardsInCatalog = Object.keys(state.strategicAssignments.catalog).length === 0;
  const shouldLiftNow =
    noCardsInCatalog ||
    (state.hq.disclosedOnTurn !== null && state.turn > state.hq.disclosedOnTurn);
  const selectionMaps = extractEventSelectionMaps(action);

  if (shouldLiftNow) {
    const nextState: GalacticState = {
      ...state,
      stage: "pt1_insurgent",
      turnSlot: 1,
      activeRole: "insurgent",
      subPhase: "start",
      strategicAssignments: {
        ...state.strategicAssignments,
        restrictionsLifted: true,
        insurgentPeekedCardId: null,
        emergencyMoveUsedThisTurn: false,
      },
    };

    const { state: withBeat, beat } = appendPresentationBeat(nextState, {
      kind: "galactic.assignments_lifted",
      actorRole: "hegemony",
      procedureRoot: "galactic.strategic_assignment",
      summary: noCardsInCatalog
        ? `Strategic Assignment stage bypassed on Turn ${state.turn} (no active Strategic Assignment cards).`
        : `Strategic Assignment restrictions lifted on Turn ${state.turn} (HQ was disclosed on Turn ${state.hq.disclosedOnTurn}).`,
      detail: {
        hqDisclosedOnTurn: state.hq.disclosedOnTurn,
        liftedOnTurn: state.turn,
        noCardsInCatalog,
      },
    });
    const placedWithheld = placeGalacticWithheldUnits(
      clearPhaseDisabledOperatives(withBeat),
      "insurgent",
    );
    const pt1Events = applyActiveGalacticEventsForPhase(
      placedWithheld.state,
      ["pt1_insurgent", "player_turn", "movement"],
      selectionMaps,
    );
    return { state: pt1Events.state, beats: [beat, ...placedWithheld.beats, ...pt1Events.beats] };
  }

  const cardId = state.strategicAssignments.queueOrder[state.strategicAssignments.nextIndex]!;
  const card = state.strategicAssignments.catalog[cardId]!;

  const nextState: GalacticState = {
    ...state,
    stage: "pt1_insurgent",
    turnSlot: 1,
    activeRole: "insurgent",
    subPhase: "start",
    strategicAssignments: {
      ...state.strategicAssignments,
      activeCardId: cardId,
      nextIndex: state.strategicAssignments.nextIndex + 1,
      // Peek expires once that card becomes active.
      insurgentPeekedCardId:
        state.strategicAssignments.insurgentPeekedCardId === cardId
          ? null
          : state.strategicAssignments.insurgentPeekedCardId,
      emergencyMoveUsedThisTurn: false,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.assignment_revealed",
    actorRole: "hegemony",
    procedureRoot: "galactic.strategic_assignment",
    summary: `Revealed Strategic Assignment "${card.name ?? card.id}" (${card.provinceIds.join(" <-> ")}).`,
    detail: {
      cardId,
      provinceIds: card.provinceIds,
      remainingInQueue:
        nextState.strategicAssignments.queueOrder.length - nextState.strategicAssignments.nextIndex,
    },
  });

  const placedWithheld = placeGalacticWithheldUnits(
    clearPhaseDisabledOperatives(withBeat),
    "insurgent",
  );
  const pt1Events = applyActiveGalacticEventsForPhase(
    placedWithheld.state,
    ["pt1_insurgent", "player_turn", "movement"],
    selectionMaps,
  );
  return { state: pt1Events.state, beats: [beat, ...placedWithheld.beats, ...pt1Events.beats] };
}

export function validateReconstructAssignments(
  state: GalacticState,
  action: ReconstructAssignmentsAction,
): GalacticValidationResult {
  if (state.stage !== "strategic_assignment") {
    return {
      valid: false,
      reason: "Strategic Assignment reconstruction occurs during the Strategic Assignment Stage.",
    };
  }
  if (Object.keys(state.strategicAssignments.catalog).length === 0) {
    return {
      valid: false,
      reason:
        "No Strategic Assignment cards are active in this scenario; revealAssignment bypasses the stage directly.",
    };
  }
  if (state.strategicAssignments.nextIndex < state.strategicAssignments.queueOrder.length) {
    return {
      valid: false,
      reason: "Strategic Assignment deck is not yet exhausted.",
    };
  }
  return validateAssignmentDeckPermutation(state, action.orderedCardIds);
}

export function applyReconstructAssignments(
  state: GalacticState,
  action: ReconstructAssignmentsAction,
): GalacticStepResult {
  const validation = validateReconstructAssignments(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const nextState: GalacticState = {
    ...state,
    strategicAssignments: {
      ...state.strategicAssignments,
      queueOrder: [...action.orderedCardIds],
      nextIndex: 0,
      activeCardId: null,
      reconstructionCount: state.strategicAssignments.reconstructionCount + 1,
      insurgentPeekedCardId: null,
    },
  };

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.assignments_reconstructed",
    actorRole: "hegemony",
    procedureRoot: "galactic.strategic_assignment",
    summary: `Hegemony reconstructed the exhausted ${action.orderedCardIds.length}-card Strategic Assignment queue.`,
    detail: {
      reconstructionCount: nextState.strategicAssignments.reconstructionCount,
      cardCount: action.orderedCardIds.length,
    },
  });

  return { state: withBeat, beats: [beat] };
}

/**
 * Checks whether a Hegemony movement into `destinationPlanetId` is permitted by
 * the active Strategic Assignment card (free cross-movement in its 2 named provinces,
 * or restricted outside to systems containing a provincial capital, star-faring homeworld,
 * or Central Government Seat).
 */
export function isHegemonySystemMovementAllowedByAssignment(
  state: GalacticState,
  destinationPlanetId: PlanetId,
): boolean {
  if (!areStrategicAssignmentRestrictionsActive(state)) {
    return true;
  }
  const planet = Object.hasOwn(state.planets, destinationPlanetId)
    ? state.planets[destinationPlanetId]
    : undefined;
  if (planet === undefined) {
    return false;
  }
  const activeCard =
    state.strategicAssignments.activeCardId !== null &&
    Object.hasOwn(state.strategicAssignments.catalog, state.strategicAssignments.activeCardId)
      ? state.strategicAssignments.catalog[state.strategicAssignments.activeCardId]
      : undefined;
  if (activeCard !== undefined && activeCard.provinceIds.includes(planet.provinceId)) {
    return true;
  }

  // Outside named provinces: restricted to systems containing a provincial capital,
  // star-faring homeworld, or Central Government Seat.
  const system = Object.hasOwn(state.systems, planet.systemId)
    ? state.systems[planet.systemId]
    : undefined;
  if (system === undefined) {
    return false;
  }
  return system.planetIds.some((pid) => {
    const p = state.planets[pid];
    return (
      p !== undefined &&
      (p.isProvincialCapital || p.isCentralGovernmentSeat || p.isStarFaringHomeworld)
    );
  });
}

export function validateEmergencyMove(
  state: GalacticState,
  action: EmergencyMoveAction,
): GalacticValidationResult {
  const isHegemonyTurn =
    state.activeRole === "hegemony" &&
    (state.stage === "pt2_hegemony" || state.stage === "pt4_hegemony");
  const isMovementWindow =
    state.subPhase === "movement" ||
    state.subPhase === "interplanetary_move" ||
    state.subPhase === "military_movement" ||
    state.subPhase === "movement_start";
  if (!isHegemonyTurn || !isMovementWindow) {
    return {
      valid: false,
      reason:
        "Emergency movement is only permitted during Hegemony's movement phase (PT2 or PT4).",
    };
  }
  if (action.unitIds.length === 0) {
    return { valid: false, reason: "Emergency move requires at least one Hegemony unit." };
  }
  if (state.strategicAssignments.emergencyMoveUsedThisTurn) {
    return { valid: false, reason: "Emergency movement exception has already been used this turn." };
  }
  if (
    state.ruleset.variantFlags.restrictEmergencyCrossProvinceMove &&
    action.fromProvinceId !== action.toProvinceId &&
    !isHegemonySystemMovementAllowedByAssignment(state, action.destinationPlanetId)
  ) {
    return {
      valid: false,
      reason:
        "VAR-OB-04 restricts cross-province emergency movement strictly to assignment-permitted worlds (named provinces, provincial capitals, star-faring homeworlds, or Central Government Seat).",
    };
  }
  const destPlanet = Object.hasOwn(state.planets, action.destinationPlanetId)
    ? state.planets[action.destinationPlanetId]
    : undefined;
  const destEnviron = Object.hasOwn(state.environs, action.destinationEnvironId)
    ? state.environs[action.destinationEnvironId]
    : undefined;
  if (destPlanet === undefined || destPlanet.politicalState === "destroyed") {
    return { valid: false, reason: `Invalid or destroyed destination planet "${action.destinationPlanetId}".` };
  }
  if (destPlanet.provinceId !== action.toProvinceId) {
    return {
      valid: false,
      reason: `Destination planet "${action.destinationPlanetId}" is not in province "${action.toProvinceId}".`,
    };
  }
  if (destEnviron === undefined || destEnviron.planetId !== destPlanet.id || destEnviron.devastated) {
    return { valid: false, reason: `Invalid or devastated destination environ "${action.destinationEnvironId}".` };
  }

  const seenUnits = new Set<UnitId>();
  let arrivalsCount = 0;
  for (const unitId of action.unitIds) {
    if (seenUnits.has(unitId)) {
      return { valid: false, reason: `Duplicate unit "${unitId}" in emergency move.` };
    }
    seenUnits.add(unitId);
    const unit = Object.hasOwn(state.units, unitId) ? state.units[unitId] : undefined;
    if (unit === undefined || unit.role !== "hegemony" || unit.status !== "on_map") {
      return { valid: false, reason: `Unit "${unitId}" is not an active Hegemony unit on map.` };
    }
    if (unit.provinceId !== action.fromProvinceId) {
      return {
        valid: false,
        reason: `Unit "${unitId}" is not located in origin province "${action.fromProvinceId}".`,
      };
    }
    const tpl = Object.hasOwn(state.unitTemplates, unit.templateId)
      ? state.unitTemplates[unit.templateId]
      : undefined;
    if (tpl === undefined || tpl.mobile === false) {
      return {
        valid: false,
        reason: `Unit "${unitId}" (template "${unit.templateId}") is immobile and cannot execute emergency movement.`,
      };
    }
    if (unit.environId !== destEnviron.id) {
      arrivalsCount += 1;
    }
  }

  if (destEnviron.size !== undefined) {
    let existingFriendlyCount = 0;
    for (const unit of Object.values(state.units)) {
      if (
        unit.status === "on_map" &&
        unit.role === "hegemony" &&
        unit.environId === destEnviron.id
      ) {
        existingFriendlyCount += 1;
      }
    }
    if (existingFriendlyCount + arrivalsCount > destEnviron.size) {
      return {
        valid: false,
        reason: `Destination environ "${destEnviron.id}" cannot hold ${existingFriendlyCount + arrivalsCount} Hegemony units (stacking limit: ${destEnviron.size}).`,
      };
    }
  }

  return { valid: true };
}

export function applyEmergencyMove(
  state: GalacticState,
  action: EmergencyMoveAction,
): GalacticStepResult {
  const validation = validateEmergencyMove(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const affectedPlanetIds = new Set<PlanetId>([action.destinationPlanetId]);
  for (const unitId of action.unitIds) {
    const unit = updatedUnits[unitId]!;
    if (unit.planetId !== null) {
      affectedPlanetIds.add(unit.planetId);
    }
    updatedUnits[unitId] = {
      ...unit,
      provinceId: action.toProvinceId,
      planetId: action.destinationPlanetId,
      environId: action.destinationEnvironId,
    };
  }

  const baseNextState: GalacticState = {
    ...state,
    planets: recomputeGalacticPlanetsControl(
      state.planets,
      updatedUnits,
      state.ruleset,
      affectedPlanetIds,
    ),
    units: updatedUnits,
    strategicAssignments: {
      ...state.strategicAssignments,
      emergencyMoveUsedThisTurn: true,
    },
  };
  const nextState = interruptHqRelocationOnHegemonyEntry(baseNextState, [
    action.destinationEnvironId,
  ]);

  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.emergency_move",
    actorRole: "hegemony",
    procedureRoot: "galactic.strategic_assignment",
    summary: `Hegemony executed emergency move of ${action.unitIds.length} unit(s) to "${action.destinationPlanetId}".`,
    detail: {
      unitIds: action.unitIds,
      fromProvinceId: action.fromProvinceId,
      toProvinceId: action.toProvinceId,
      destinationPlanetId: action.destinationPlanetId,
      destinationEnvironId: action.destinationEnvironId,
    },
    patches: [makePatch("units_moved", action.unitIds)],
  });

  return { state: withBeat, beats: [beat] };
}

// ============================================================================
// 3. Atrocities (`galactic.declareAtrocity`)
// ============================================================================

function isAtrocityWindow(state: GalacticState): boolean {
  const isPlayerTurn =
    state.stage === "pt1_insurgent" ||
    state.stage === "pt2_hegemony" ||
    state.stage === "pt3_insurgent" ||
    state.stage === "pt4_hegemony";
  return isPlayerTurn && (state.subPhase === "missions" || state.subPhase === "mission");
}

/**
 * Opens the single atrocity opportunity a mission event triggered. `deciderRole` is then prompted
 * to declare or decline; the opportunity closes when the mission window ends.
 */
export function openAtrocityOpportunity(
  state: GalacticState,
  params: {
    readonly triggerRole: Role;
    readonly deciderRole: Role;
    readonly planetId: PlanetId;
    readonly environId?: EnvironId | null;
  },
): GalacticStepResult {
  if (!isAtrocityWindow(state)) {
    throw new Error("Atrocity opportunities may only open during a Player Turn mission phase.");
  }
  if (state.atrocityOpportunity.active && !state.atrocityOpportunity.usedThisOpportunity) {
    throw new Error("The current Atrocity opportunity must be declared or declined first.");
  }
  const planet = Object.hasOwn(state.planets, params.planetId)
    ? state.planets[params.planetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    throw new Error(`Planet "${params.planetId}" is invalid or already destroyed.`);
  }
  const environId = params.environId ?? null;
  if (
    environId !== null &&
    (!Object.hasOwn(state.environs, environId) ||
      state.environs[environId]!.planetId !== params.planetId)
  ) {
    throw new Error(`Environ "${environId}" does not belong to planet "${params.planetId}".`);
  }
  const { state: withBeat, beat } = appendPresentationBeat(
    {
      ...state,
      atrocityOpportunity: Object.freeze({
        active: true,
        triggerRole: params.triggerRole,
        deciderRole: params.deciderRole,
        planetId: params.planetId,
        environId,
        usedThisOpportunity: false,
      }),
    },
    {
      kind: "galactic.atrocity_opportunity_opened",
      actorRole: params.triggerRole,
      procedureRoot: "galactic.atrocities",
      summary: `An Atrocity opportunity opened on planet "${params.planetId}".`,
      detail: { planetId: params.planetId, environId },
    },
  );
  return { state: withBeat, beats: [beat] };
}

export function validateDeclareAtrocity(
  state: GalacticState,
  action: DeclareAtrocityAction | DeclineAtrocityAction,
): GalacticValidationResult {
  if (!isAtrocityWindow(state)) {
    return {
      valid: false,
      reason: "Atrocities may only be declared during an active Player Turn mission phase.",
    };
  }
  if (!state.atrocityOpportunity.active) {
    return { valid: false, reason: "No active event-triggered Atrocity opportunity is open." };
  }
  if (state.atrocityOpportunity.usedThisOpportunity) {
    return {
      valid: false,
      reason: "At most 1 atrocity may be declared per event-triggered opportunity.",
    };
  }
  const { deciderRole } = state.atrocityOpportunity;
  if (deciderRole !== undefined && deciderRole !== action.actorRole) {
    return {
      valid: false,
      reason: `Only ${deciderRole} may declare or decline this Atrocity opportunity.`,
    };
  }
  if ("decline" in action) {
    return action.decline === true
      ? { valid: true }
      : { valid: false, reason: "An Atrocity must be either declared or declined." };
  }

  const planet = Object.hasOwn(state.planets, action.planetId)
    ? state.planets[action.planetId]
    : undefined;
  if (planet === undefined || planet.politicalState === "destroyed") {
    return { valid: false, reason: `Planet "${action.planetId}" is invalid or already destroyed.` };
  }

  if (
    state.atrocityOpportunity.planetId !== null &&
    state.atrocityOpportunity.planetId !== action.planetId
  ) {
    return {
      valid: false,
      reason: `Atrocity target planet "${action.planetId}" does not match opportunity location "${state.atrocityOpportunity.planetId}".`,
    };
  }

  const unit = Object.hasOwn(state.units, action.unitId)
    ? state.units[action.unitId]
    : undefined;
  if (unit === undefined || unit.status !== "on_map" || unit.role !== action.actorRole) {
    return { valid: false, reason: `Acting unit "${action.unitId}" is not an active ${action.actorRole} unit.` };
  }
  if (unit.planetId !== action.planetId) {
    return { valid: false, reason: `Acting unit "${action.unitId}" must be located at target planet "${action.planetId}".` };
  }

  const tpl = Object.hasOwn(state.unitTemplates, unit.templateId)
    ? state.unitTemplates[unit.templateId]
    : undefined;
  if (tpl === undefined || !tpl.atrocityCapabilities.includes(action.atrocityKind)) {
    return {
      valid: false,
      reason: `Unit "${action.unitId}" lacks atrocity capability "${action.atrocityKind}".`,
    };
  }

  if (action.atrocityKind === "devastate_environ") {
    if (action.environId === null) {
      return { valid: false, reason: "devastate_environ requires a non-null target environId." };
    }
    if (
      state.atrocityOpportunity.environId !== null &&
      state.atrocityOpportunity.environId !== action.environId
    ) {
      return {
        valid: false,
        reason: `Atrocity target environ "${action.environId}" does not match opportunity environ "${state.atrocityOpportunity.environId}".`,
      };
    }
    const env = Object.hasOwn(state.environs, action.environId)
      ? state.environs[action.environId]
      : undefined;
    if (env === undefined || env.planetId !== action.planetId) {
      return { valid: false, reason: `Invalid target environ "${action.environId}" for planet "${action.planetId}".` };
    }
  }

  // Revealed-HQ rule: if targeting the Insurgent HQ environ/planet while HQ is unrevealed,
  // an atrocity cannot specifically target an unrevealed HQ unless the planet/environ is targeted legitimately.
  // (Targeting planet/environ is allowed; HQ destruction occurs if HQ is located there and revealed or planet destroyed.)

  return { valid: true };
}

export function applyDeclareAtrocity(
  state: GalacticState,
  action: DeclareAtrocityAction | DeclineAtrocityAction,
): GalacticStepResult {
  const validation = validateDeclareAtrocity(state, action);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }
  if ("decline" in action) {
    const { state: withBeat, beat } = appendPresentationBeat(
      {
        ...state,
        atrocityOpportunity: { ...state.atrocityOpportunity, usedThisOpportunity: true },
      },
      {
        kind: "galactic.atrocity_declined",
        actorRole: action.actorRole,
        procedureRoot: "galactic.atrocities",
        summary: `${action.actorRole} declined the Atrocity opportunity.`,
        detail: { planetId: state.atrocityOpportunity.planetId },
      },
    );
    return { state: withBeat, beats: [beat] };
  }

  const targetPlanet = state.planets[action.planetId]!;
  const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
  const updatedEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const updatedOperatives: Record<EntityId, GalacticOperativeState> = { ...state.operatives };

  const eliminatedUnitIds: UnitId[] = [];
  const eliminatedUnitDisclosures: EliminatedUnitDisclosure[] = [];
  const woundedOperativeIds: EntityId[] = [];
  const backlashPlanetIds: PlanetId[] = [];
  let hqHit = false;

  if (action.atrocityKind === "destroy_planet") {
    // Irreversible planet destruction: politicalState = "destroyed", 0 territorial VP.
    updatedPlanets[action.planetId] = {
      ...targetPlanet,
      politicalState: "destroyed",
      actualController: "neither",
      pdbLevel: 0,
      pdbStatus: "down",
      suppressedUntilTurn: null,
    };

    for (const eid of targetPlanet.environIds) {
      const env = updatedEnvirons[eid];
      if (env !== undefined) {
        updatedEnvirons[eid] = { ...env, devastated: true, suppressed: true };
      }
    }

    // All non-acting military units and operatives on the destroyed planet are eliminated.
    for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
      const unit = state.units[uid]!;
      if (unit.status === "on_map" && unit.planetId === action.planetId && unit.id !== action.unitId) {
        const eliminated = eliminateGalacticUnitWithReveal(state, unit);
        updatedUnits[unit.id] = eliminated.unit;
        eliminatedUnitIds.push(unit.id);
        eliminatedUnitDisclosures.push(eliminated.disclosure);
      }
    }
    for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
      const op = state.operatives[oid]!;
      if (op.planetId === action.planetId && op.lane !== "eliminated") {
        updatedOperatives[op.id] = {
          ...op,
          lane: "eliminated",
          planetId: null,
          environId: null,
          wounds: Math.max(op.wounds, getEffectiveGalacticOperativeStat(op, "endurance")),
        };
        woundedOperativeIds.push(op.id);
      }
    }

    // Province-wide loyalty backlash (-2 toward unrest on all surviving planets in province).
    for (const pid of Object.keys(updatedPlanets).sort(compareOrdinal)) {
      const p = updatedPlanets[pid]!;
      if (p.provinceId === targetPlanet.provinceId && p.id !== targetPlanet.id && p.politicalState === "active") {
        const nextLoyalty = clampLoyalty(p.loyalty - 2);
        updatedPlanets[p.id] = { ...p, loyalty: nextLoyalty };
        backlashPlanetIds.push(p.id);
      }
    }

    if (state.hq.locationPlanetId === action.planetId && !state.hq.destroyed) {
      hqHit = true;
    }
  } else {
    // devastate_environ: devastates environ, applies persistent suppression, inflicts military losses & operative wounds,
    // and triggers loyalty backlash (-2 on target planet, -1 across province).
    const environId = action.environId!;
    const env = updatedEnvirons[environId]!;
    updatedEnvirons[environId] = {
      ...env,
      devastated: true,
      suppressed: true,
    };

    updatedPlanets[action.planetId] = {
      ...targetPlanet,
      loyalty: clampLoyalty(targetPlanet.loyalty - 2),
      suppressedUntilTurn: state.turn + 1,
    };
    backlashPlanetIds.push(action.planetId);

    for (const pid of Object.keys(updatedPlanets).sort(compareOrdinal)) {
      const p = updatedPlanets[pid]!;
      if (p.provinceId === targetPlanet.provinceId && p.id !== targetPlanet.id && p.politicalState === "active") {
        updatedPlanets[p.id] = { ...p, loyalty: clampLoyalty(p.loyalty - 1) };
        backlashPlanetIds.push(p.id);
      }
    }

    // Eliminate up to 2 enemy military units in the devastated environ.
    let lossesApplied = 0;
    for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
      const unit = state.units[uid]!;
      if (
        lossesApplied < 2 &&
        unit.status === "on_map" &&
        unit.environId === environId &&
        unit.role !== action.actorRole
      ) {
        const eliminated = eliminateGalacticUnitWithReveal(state, unit);
        updatedUnits[unit.id] = eliminated.unit;
        eliminatedUnitIds.push(unit.id);
        eliminatedUnitDisclosures.push(eliminated.disclosure);
        lossesApplied += 1;
      }
    }

    // Inflict 1 wound to operatives in the devastated environ (eliminating if wounds >= effective endurance).
    for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
      const op = state.operatives[oid]!;
      if (op.environId === environId && op.lane !== "eliminated") {
        const nextWounds = op.wounds + 1;
        const eliminated = nextWounds >= getEffectiveGalacticOperativeStat(op, "endurance");
        updatedOperatives[op.id] = {
          ...op,
          wounds: nextWounds,
          lane: eliminated ? "eliminated" : op.lane,
          planetId: eliminated ? null : op.planetId,
          environId: eliminated ? null : op.environId,
        };
        woundedOperativeIds.push(op.id);
      }
    }

    if (state.hq.revealed && state.hq.locationEnvironId === environId && !state.hq.destroyed) {
      hqHit = true;
    }
  }

  const isLocationInterrupted = (
    planetId: PlanetId | null,
    environId: EnvironId | null,
  ): boolean =>
    action.atrocityKind === "destroy_planet"
      ? planetId === action.planetId
      : environId === action.environId;

  for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
    const op = updatedOperatives[oid];
    if (op === undefined || op.questioningPrisonerId === null) {
      continue;
    }
    const preOp = state.operatives[oid];
    const prePrisoner = Object.hasOwn(state.operatives, op.questioningPrisonerId)
      ? state.operatives[op.questioningPrisonerId]
      : undefined;
    if (
      (preOp !== undefined && isLocationInterrupted(preOp.planetId, preOp.environId)) ||
      (prePrisoner !== undefined &&
        isLocationInterrupted(prePrisoner.planetId, prePrisoner.environId))
    ) {
      updatedOperatives[oid] = {
        ...op,
        questioningPrisonerId: null,
      };
    }
  }

  const cleanedOperatives = clearDanglingQuestioningReferences(updatedOperatives);
  const isOpInterrupted = (oid: EntityId): boolean => {
    const pre = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
    const post = Object.hasOwn(cleanedOperatives, oid) ? cleanedOperatives[oid] : undefined;
    return (
      pre === undefined ||
      post === undefined ||
      post.lane === "eliminated" ||
      isLocationInterrupted(pre.planetId, pre.environId)
    );
  };
  const nextPendingOrbitalStrike =
    state.pendingOrbitalStrike === null ||
    isLocationInterrupted(
      state.pendingOrbitalStrike.targetPlanetId,
      state.pendingOrbitalStrike.targetEnvironId,
    ) ||
    isOpInterrupted(state.pendingOrbitalStrike.operativeId)
      ? null
      : state.pendingOrbitalStrike;
  const nextPendingResourceTheft =
    state.pendingResourceTheft === null ||
    (action.atrocityKind === "destroy_planet" &&
      state.pendingResourceTheft.targetPlanetId === action.planetId) ||
    isOpInterrupted(state.pendingResourceTheft.operativeId)
      ? null
      : state.pendingResourceTheft;
  const nextPendingSpecialQuest =
    state.pendingSpecialQuest === null ||
    (action.atrocityKind === "destroy_planet" &&
      state.pendingSpecialQuest.targetPlanetId === action.planetId) ||
    isOpInterrupted(state.pendingSpecialQuest.operativeId)
      ? null
      : state.pendingSpecialQuest;
  const syncedQuestioning = syncPendingQuestioningResolution(state, cleanedOperatives);
  const nextPendingQuestioning =
    syncedQuestioning === null ||
    isOpInterrupted(syncedQuestioning.interrogatorId) ||
    isOpInterrupted(syncedQuestioning.prisonerId)
      ? null
      : syncedQuestioning;

  const nextPlanets =
    action.atrocityKind === "devastate_environ" && eliminatedUnitIds.length > 0
      ? recomputeGalacticPlanetsControl(updatedPlanets, updatedUnits, state.ruleset, [
          action.planetId,
        ])
      : updatedPlanets;
  const nextPossessions = syncGalacticPossessionsOwnership(state, cleanedOperatives);
  let nextState: GalacticState = enforceGalacticCampRemovalForPlanets(
    {
      ...state,
      planets: nextPlanets,
      environs: updatedEnvirons,
      units: updatedUnits,
      operatives: cleanedOperatives,
      ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
      pendingOrbitalStrike: nextPendingOrbitalStrike,
      pendingResourceTheft: nextPendingResourceTheft,
      pendingSpecialQuest: nextPendingSpecialQuest,
      pendingQuestioningResolution: nextPendingQuestioning,
      atrocityOpportunity: {
        ...state.atrocityOpportunity,
        usedThisOpportunity: true,
      },
      atrocityHistory: [
        ...state.atrocityHistory,
        Object.freeze({
          turn: state.turn,
          playerTurnOrdinal: state.playerTurnOrdinal,
          actorRole: action.actorRole,
          atrocityKind: action.atrocityKind,
          planetId: action.planetId,
          environId: action.environId,
          unitId: action.unitId,
        }),
      ],
    },
    [action.planetId, ...backlashPlanetIds],
  );

  const beats = [];
  const beatRes = appendPresentationBeat(nextState, {
    kind: "galactic.atrocity_resolved",
    actorRole: action.actorRole,
    procedureRoot: "galactic.atrocities",
    summary: `${action.actorRole} executed ${action.atrocityKind} on planet "${action.planetId}".`,
    detail: {
      atrocityKind: action.atrocityKind,
      planetId: action.planetId,
      environId: action.environId,
      missionInterrupted: true,
      eliminatedUnitIds,
      eliminatedUnits: eliminatedUnitDisclosures,
      woundedOperativeIds,
      backlashPlanetIds,
      irreversibleDestruction: action.atrocityKind === "destroy_planet",
    },
    patches: [makePatch("atrocity_applied", [action.planetId, ...backlashPlanetIds])],
  });
  nextState = beatRes.state;
  beats.push(beatRes.beat);

  if (hqHit) {
    const hqDestruction = applyTier3HqDestruction(nextState);
    nextState = hqDestruction.state;
    beats.push(...hqDestruction.beats);
  }

  return { state: nextState, beats };
}
