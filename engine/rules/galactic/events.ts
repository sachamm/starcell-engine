/**
 * Declarative `Effect[]` execution and phase-targeted activation for Tier 3 Galactic Events.
 *
 * Strictly browser-safe (zero `node:*` imports) and deterministic (uses host `state.rng`).
 */

import type { Condition, Effect, GalacticEventDef, PlanetarySecretDef, StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type {
  CombatMode,
  EntityId,
  EnvironId,
  MissionCode,
  OperativeId,
  PdbLevel,
  PlanetControlState,
  PlanetId,
  Role,
  UnitId,
  UnitTemplateId,
} from "../../core/ids.js";
import type { PresentationBeat } from "../../core/presentation.js";
import type { SeededRngState } from "../../core/rng.js";
import { nextIntRouted, rollDieRouted } from "../../core/rng-adapter.js";
import { clampLoyalty, resolveLevel2PdbUpkeepCost } from "../queries/galactic-queries.js";
import { classifyMilitaryPresence, lookupPlanetControlCell } from "../tables/planet-control.js";
import { appendPresentationBeat, makePatch } from "./beats.js";
import type {
  GalacticActiveStatModifier,
  GalacticEnvironState,
  GalacticMissionPhaseFlags,
  GalacticOperativeState,
  GalacticPlanetState,
  GalacticPossessionState,
  GalacticStage,
  GalacticState,
  GalacticStepResult,
  GalacticUnitState,
  GalacticUnitTemplate,
  PendingQuestioningResolutionState,
} from "./types.js";

/** Selects one concealed candidate the chooser cannot identify; the host samples which. */
export const CONCEALED_CHOICE_ID = "concealed";

// Outside the EntityId grammar. Use only when a visible ID occupies the usual token.
export const ALTERNATE_CONCEALED_CHOICE_ID = "@concealed";

function opaqueChoiceId(hasVisibleCollision: boolean): string {
  return hasVisibleCollision ? ALTERNATE_CONCEALED_CHOICE_ID : CONCEALED_CHOICE_ID;
}

export interface RequiredPlayerChoice {
  readonly kind:
    | "choose_one"
    | "eliminate_enemy_units"
    | "subvert_enemy_units"
    | "wound_operative"
    | "kill_operatives"
    | "free_prisoners"
    | "modify_stat"
    | "acquire_possession"
    | "lose_possession";
  readonly chooser: "phasing" | "non_phasing" | "owner";
  readonly chooserRole: Role;
  readonly choiceIndex: number;
  readonly requiredCount: number;
  /** Distinct legal selection counts when a choice supports multiple alternatives (e.g. subversion). */
  readonly allowedCounts?: readonly number[];
  /**
   * Authoritative candidates. HOST-ONLY: may name concealed units, so it must never reach a
   * client except through `buildGalacticPrompt`, which redacts it per seat.
   */
  readonly feasibleOptionIds: readonly string[];
  /**
   * Execution-point concealed candidate IDs (HOST-ONLY) recorded at the exact moment the effect
   * paused, so preceding effects (like `recruit_operative` or `reveal_enemy_military`) stay
   * consistent between prompt redaction and selection validation.
   */
  readonly concealedOptionIds?: readonly string[];
  /**
   * Execution-point seat-visible options recorded at pause time: identifiable candidates plus at
   * most one opaque entry when any candidate is concealed.
   */
  readonly seatVisibleOptionIds?: readonly string[];
  /** Safe for either seat: never names units or possessions. */
  readonly reason: string;
}

/** Whether `candidateId` is concealed from `choice.chooserRole` in `state`. */
export function isChoiceCandidateConcealed(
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
  if (choice.kind === "lose_possession") {
    const pos =
      state.possessions !== undefined && Object.hasOwn(state.possessions, candidateId)
        ? state.possessions[candidateId]
        : undefined;
    const owner =
      pos !== undefined &&
      pos.ownerOperativeId !== null &&
      Object.hasOwn(state.operatives, pos.ownerOperativeId)
        ? state.operatives[pos.ownerOperativeId]
        : undefined;
    return owner === undefined || owner.role !== choice.chooserRole;
  }
  return false;
}

/**
 * Computes and freezes execution-point visibility on `choice` at the exact state where execution
 * paused, so both prompt redaction and selection validation share one source of truth.
 */
export function attachExecutionPointChoiceVisibility(
  state: GalacticState,
  choice: RequiredPlayerChoice,
): RequiredPlayerChoice {
  const concealedOptionIds: string[] = [];
  const visibleOptionIds: string[] = [];
  for (const id of choice.feasibleOptionIds) {
    if (isChoiceCandidateConcealed(state, choice, id)) {
      concealedOptionIds.push(id);
    } else {
      visibleOptionIds.push(id);
    }
  }
  const seatVisibleOptionIds =
    concealedOptionIds.length > 0
      ? [...visibleOptionIds, opaqueChoiceId(visibleOptionIds.includes(CONCEALED_CHOICE_ID))]
      : visibleOptionIds;
  return Object.freeze({
    ...choice,
    concealedOptionIds: Object.freeze(concealedOptionIds),
    seatVisibleOptionIds: Object.freeze(seatVisibleOptionIds),
  });
}

/** Choice options the choosing seat may see, using recorded execution-point visibility. */
export function getSeatVisibleChoiceOptions(
  state: GalacticState,
  choice: RequiredPlayerChoice,
): readonly string[] {
  if (choice.seatVisibleOptionIds !== undefined) {
    return choice.seatVisibleOptionIds;
  }
  return attachExecutionPointChoiceVisibility(state, choice).seatVisibleOptionIds!;
}

/**
 * Whether `candidateId` cannot be explicitly named by `choice.chooserRole` at pause time
 * (either unknown/infeasible or concealed from the chooser).
 */
export function isChoiceCandidateConcealedAtPause(
  state: GalacticState,
  choice: RequiredPlayerChoice,
  candidateId: string,
): boolean {
  if (choice.concealedOptionIds !== undefined) {
    return (
      !choice.feasibleOptionIds.includes(candidateId) ||
      choice.concealedOptionIds.includes(candidateId)
    );
  }
  return (
    !choice.feasibleOptionIds.includes(candidateId) ||
    isChoiceCandidateConcealed(state, choice, candidateId)
  );
}

/** Validate only what the seat can name. The effect executor checks alternative membership. */
export function isLegalSeatChoice(
  state: GalacticState,
  choice: RequiredPlayerChoice,
  answer: readonly string[],
): boolean {
  if (!(choice.allowedCounts ?? [choice.requiredCount]).includes(answer.length)) return false;
  const hidden = choice.concealedOptionIds ?? choice.feasibleOptionIds.filter(
    (id) => isChoiceCandidateConcealedAtPause(state, choice, id),
  );
  const opaque = opaqueChoiceId(
    !isChoiceCandidateConcealedAtPause(state, choice, CONCEALED_CHOICE_ID),
  );
  const named = hidden.length ? answer.filter((id) => id !== opaque) : answer;
  return answer.length - named.length <= hidden.length &&
    new Set(named).size === named.length &&
    named.every((id) => !isChoiceCandidateConcealedAtPause(state, choice, id));
}

/**
 * Resolves a submitted selection that may include opaque `CONCEALED_CHOICE_ID` entries against
 * execution-point visibility, sampling concealed candidates deterministically on the `"setup"`
 * RNG stream so collection and authoritative replay advance RNG identically exactly once.
 */
function resolveConcealedSelectionIds(
  state: GalacticState,
  rng: SeededRngState,
  kind:
    | "eliminate_enemy_units"
    | "subvert_enemy_units"
    | "wound_operative"
    | "kill_operatives"
    | "lose_possession",
  chooserRole: Role,
  feasibleOptionIds: readonly string[],
  requiredCount: number,
  selectedIds: readonly string[] | undefined,
  choiceIds: readonly string[] = feasibleOptionIds,
): { readonly ids: readonly string[]; readonly rng: SeededRngState } | null {
  if (selectedIds === undefined || selectedIds.length !== requiredCount) {
    return null;
  }
  if (!selectedIds.includes(CONCEALED_CHOICE_ID) && !selectedIds.includes(ALTERNATE_CONCEALED_CHOICE_ID)) {
    const feasibleSet = new Set(feasibleOptionIds);
    if (
      new Set(selectedIds).size !== requiredCount ||
      !selectedIds.every((id) => feasibleSet.has(id))
    ) {
      return null;
    }
    return { ids: [...selectedIds], rng };
  }
  const choiceStub: RequiredPlayerChoice = {
    kind,
    chooser: "phasing",
    chooserRole,
    choiceIndex: 0,
    requiredCount,
    feasibleOptionIds,
    reason: "",
  };
  const concealedPool: string[] = [];
  const visibleSet = new Set<string>();
  for (const id of feasibleOptionIds) {
    if (isChoiceCandidateConcealed(state, choiceStub, id)) {
      concealedPool.push(id);
    } else {
      visibleSet.add(id);
    }
  }
  // The token belongs to the whole prompt, even when testing one removal alternative.
  const opaque = opaqueChoiceId(
    choiceIds.includes(CONCEALED_CHOICE_ID) &&
      !isChoiceCandidateConcealed(state, choiceStub, CONCEALED_CHOICE_ID),
  );
  const named = selectedIds.filter((id) => id !== opaque);
  if (new Set(named).size !== named.length || !named.every((id) => visibleSet.has(id))) {
    return null;
  }
  const neededConcealed = selectedIds.length - named.length;
  if (concealedPool.length < neededConcealed) {
    return null;
  }
  if (neededConcealed === 0) return { ids: named, rng };
  let nextRng = rng;
  for (let i = concealedPool.length - 1; i > 0; i -= 1) {
    const draw = nextIntRouted(nextRng, 0, i, { legacyStream: "setup", v3Domain: "galactic_deck" });
    nextRng = draw.next;
    [concealedPool[i], concealedPool[draw.value]] = [
      concealedPool[draw.value]!,
      concealedPool[i]!,
    ];
  }
  return {
    ids: [...named, ...concealedPool.slice(0, neededConcealed)],
    rng: nextRng,
  };
}

/** Whether `state` is in a Player Turn missions sub-phase where an Atrocity window may open. */
export function isAtrocityWindow(state: GalacticState): boolean {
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

export interface UnsupportedGalacticEffect {
  readonly kind: Effect["kind"];
  readonly reason: string;
}

export interface GalacticEventSelectionMaps {
  readonly chosenOptionIdByEventId?: Readonly<Record<EntityId, string | readonly string[]>>;
  readonly chosenUnitIdsByEventId?: Readonly<
    Record<EntityId, readonly UnitId[] | readonly (readonly UnitId[])[]>
  >;
  readonly chosenOperativeIdsByEventId?: Readonly<
    Record<EntityId, readonly OperativeId[] | readonly (readonly OperativeId[])[]>
  >;
  readonly chosenPossessionIdsByEventId?: Readonly<Record<EntityId, readonly EntityId[]>>;
  readonly chosenStatByEventId?: Readonly<Record<EntityId, StatKey | readonly StatKey[]>>;
  readonly promptEveryChoiceByEventId?: Readonly<Record<EntityId, boolean>>;
}

export interface EliminatedUnitDisclosure {
  readonly unitId: UnitId;
  readonly templateId: UnitTemplateId;
  readonly role: Role;
  readonly environCombat: number | null;
  readonly spaceCombat: number | null;
  readonly revealed: true;
  readonly revealedOnElimination: boolean;
}

/**
 * Eliminates a Galactic military unit and permanently discloses its identity (RUL-19).
 */
export function eliminateGalacticUnitWithReveal(
  state: Pick<GalacticState, "unitTemplates">,
  unit: GalacticUnitState,
): { readonly unit: GalacticUnitState; readonly disclosure: EliminatedUnitDisclosure } {
  const tpl = Object.hasOwn(state.unitTemplates, unit.templateId)
    ? state.unitTemplates[unit.templateId]
    : undefined;
  const revealedUnit: GalacticUnitState = {
    ...unit,
    status: "eliminated",
    provinceId: null,
    planetId: null,
    environId: null,
    revealed: true,
    revealedUntilTurnEnd: false,
  };
  const disclosure: EliminatedUnitDisclosure = Object.freeze({
    unitId: unit.id,
    templateId: unit.templateId,
    role: unit.role,
    environCombat: tpl?.environCombat ?? null,
    spaceCombat: tpl?.spaceCombat ?? null,
    revealed: true,
    revealedOnElimination: !unit.revealed,
  });
  return { unit: revealedUnit, disclosure };
}

export interface GalacticEffectExecutionResult {
  readonly state: GalacticState;
  readonly appliedEffectKinds: readonly Effect["kind"][];
  readonly eliminatedUnits?: readonly EliminatedUnitDisclosure[];
  readonly pendingChoice?: RequiredPlayerChoice;
  readonly unsupportedEffect?: UnsupportedGalacticEffect;
}

export interface EffectExecutionScope {
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly actorRole?: Role;
  readonly actorOperativeId?: OperativeId;
  readonly missionGroupOperativeIds?: readonly OperativeId[];
  readonly designatedTargetOperativeId?: OperativeId;
  readonly boundBaseControllersByPlanetId?: Readonly<Record<PlanetId, Role | "neither">>;
  readonly chosenOptionId?: string;
  readonly chosenOptionIds?: readonly string[];
  readonly chosenUnitIds?: readonly UnitId[];
  readonly chosenUnitIdGroups?: readonly (readonly UnitId[])[];
  readonly chosenOperativeIds?: readonly OperativeId[];
  readonly chosenOperativeIdGroups?: readonly (readonly OperativeId[])[];
  readonly chosenPossessionIds?: readonly EntityId[];
  readonly chosenStat?: StatKey;
  /** Ordered selections, one per `owner_choice` stat effect. */
  readonly chosenStats?: readonly StatKey[];
  readonly deferPlayerChoices?: boolean;
  /**
   * Seat-by-seat resolution: selections exist only for real choices, so forced choices never
   * consume one and optional choices are reported instead of defaulted.
   */
  readonly promptEveryChoice?: boolean;
  readonly actorKind?: "operative_group" | "camp";
  readonly missionCode?: MissionCode;
  readonly possessionDeckNonempty?: boolean;
  readonly coAssignedMissionCodes?: readonly MissionCode[];
  readonly coAssignedMissions?: readonly {
    readonly code: MissionCode;
    readonly maxLetters?: number;
  }[];
  readonly startingOperativeCount?: number;
}

function isGalacticPlanetLoyaltyLocked(planet: GalacticPlanetState): boolean {
  return (
    planet.controlState === "rebellion" ||
    planet.controlState === "insurgent_controlled"
  );
}

function isGalacticPlanetCampInvalid(planet: GalacticPlanetState): boolean {
  return (
    planet.politicalState === "destroyed" ||
    planet.controlState === "rebellion" ||
    planet.controlState === "insurgent_controlled" ||
    planet.loyalty <= -1
  );
}

/**
 * Removes Insurgent camps from planets whose political state, control state, or loyalty
 * invalidates Insurgent camps (matching `enforceCampRemovalForPlanet`).
 */
export function enforceGalacticCampRemovalForPlanets(
  state: GalacticState,
  planetIds: Iterable<PlanetId>,
): GalacticState {
  let changed = false;
  const nextEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
  for (const pid of planetIds) {
    if (!Object.hasOwn(state.planets, pid)) {
      continue;
    }
    const planet = state.planets[pid]!;
    if (!isGalacticPlanetCampInvalid(planet)) {
      continue;
    }
    for (const eid of planet.environIds) {
      if (!Object.hasOwn(nextEnvirons, eid)) {
        continue;
      }
      const env = nextEnvirons[eid]!;
      if (env.friendlyCampRoles === undefined || !env.friendlyCampRoles.includes("insurgent")) {
        continue;
      }
      const remaining = env.friendlyCampRoles.filter((role) => role !== "insurgent");
      if (remaining.length > 0) {
        nextEnvirons[eid] = { ...env, friendlyCampRoles: remaining };
      } else {
        const { friendlyCampRoles: _removed, ...rest } = env;
        nextEnvirons[eid] = rest;
      }
      changed = true;
    }
  }
  return changed ? { ...state, environs: nextEnvirons } : state;
}

/**
 * Recomputes a single active planet's `actualController` (and instant Note 3 `rebellion_stopped`
 * conversion) from the shared Control Matrix without applying interphase-only Note 1.
 */
export function recomputeGalacticPlanetControl(
  planet: GalacticPlanetState,
  units: Readonly<Record<UnitId, GalacticUnitState>>,
  ruleset: GalacticState["ruleset"],
): GalacticPlanetState {
  if (planet.politicalState === "destroyed") {
    return planet;
  }
  let hasHegemonyMil = false;
  let hasInsurgentMil = false;
  for (const unit of Object.values(units)) {
    if (unit.status !== "on_map" || unit.planetId !== planet.id) {
      continue;
    }
    if (unit.role === "hegemony") hasHegemonyMil = true;
    if (unit.role === "insurgent") hasInsurgentMil = true;
  }
  const presence = classifyMilitaryPresence(hasHegemonyMil, hasInsurgentMil);
  const cell = lookupPlanetControlCell(
    planet.controlState,
    planet.pdbStatus,
    presence,
    ruleset,
  );
  if (cell.note3InstantHegemonyControl) {
    const hegCell = lookupPlanetControlCell(
      "hegemony_controlled",
      planet.pdbStatus,
      presence,
      ruleset,
    );
    if (
      planet.controlState === "hegemony_controlled" &&
      planet.actualController === hegCell.actualController
    ) {
      return planet;
    }
    return {
      ...planet,
      controlState: "hegemony_controlled",
      actualController: hegCell.actualController,
    };
  }
  if (planet.actualController === cell.actualController) {
    return planet;
  }
  return {
    ...planet,
    actualController: cell.actualController,
  };
}

/**
 * Recomputes `actualController` (and instant Note 3 conversion) for the specified planets
 * (or all planets if omitted), returning a shallowly updated map only when changed.
 */
export function recomputeGalacticPlanetsControl(
  planets: Readonly<Record<PlanetId, GalacticPlanetState>>,
  units: Readonly<Record<UnitId, GalacticUnitState>>,
  ruleset: GalacticState["ruleset"],
  targetPlanetIds?: Iterable<PlanetId>,
): Record<PlanetId, GalacticPlanetState> {
  const next: Record<PlanetId, GalacticPlanetState> = { ...planets };
  const ids = targetPlanetIds ?? Object.keys(planets);
  for (const pid of ids) {
    if (!Object.hasOwn(next, pid)) continue;
    next[pid] = recomputeGalacticPlanetControl(next[pid]!, units, ruleset);
  }
  return next;
}

/**
 * Syncs `pendingQuestioningResolution` against the latest operatives map so releasing
 * or eliminating either participant also clears any stale questioning completion token.
 */
export function syncPendingQuestioningResolution(
  state: GalacticState,
  operatives: Readonly<Record<OperativeId, GalacticOperativeState>>,
): PendingQuestioningResolutionState | null {
  const pending = state.pendingQuestioningResolution;
  if (pending === null) {
    return null;
  }
  const interrogator = Object.hasOwn(operatives, pending.interrogatorId)
    ? operatives[pending.interrogatorId]
    : undefined;
  if (interrogator === undefined || interrogator.questioningPrisonerId !== pending.prisonerId) {
    return null;
  }
  return pending;
}

const OWNER_CHOICE_STATS: readonly StatKey[] = [
  "combat",
  "endurance",
  "intelligence",
  "leadership",
  "diplomacy",
  "navigation",
  "hiding",
  "search",
  "evasion",
];

export function getBaseGalacticOperativeStat(
  op: GalacticOperativeState,
  stat: StatKey | "spaceLeadership",
): number {
  switch (stat) {
    case "spaceLeadership":
      return op.spaceLeadership;
    case "intelligence":
      return op.intelligence;
    case "navigation":
      return op.navigation;
    case "leadership":
      return op.leadership ?? op.spaceLeadership;
    case "endurance":
      return op.maxEndurance;
    case "combat":
      return op.combat ?? 0;
    case "diplomacy":
      return op.diplomacy ?? 0;
    case "hiding":
      return op.hiding ?? 0;
    case "search":
      return op.search ?? 0;
    case "evasion":
      return op.evasion ?? 0;
    case "mission_bonus_draws":
    case "military_combat_shift":
    case "character_combat_shift":
    case "wound_reduction":
      return 0;
  }
}

export function getEffectiveGalacticOperativeStat(
  op: GalacticOperativeState,
  stat: StatKey | "spaceLeadership",
  options?: {
    readonly combatSide?: "attacker" | "defender";
    readonly combatMode?: CombatMode;
    readonly searcherKind?: "military" | "operative";
    readonly missionCode?: MissionCode;
  },
): number {
  const modStat: StatKey = stat === "spaceLeadership" ? "leadership" : stat;
  let base = getBaseGalacticOperativeStat(op, stat);
  if (stat === "combat") {
    base = Math.max(0, base - op.wounds);
  }
  let bonus = 0;
  for (const mod of op.activeStatModifiers ?? []) {
    if (mod.stat !== modStat) {
      continue;
    }
    if (
      mod.combatSide !== undefined &&
      mod.combatSide !== "any" &&
      (options?.combatSide === undefined || mod.combatSide !== options.combatSide)
    ) {
      continue;
    }
    if (
      mod.combatModeFilter !== undefined &&
      mod.combatModeFilter !== "any" &&
      (options?.combatMode === undefined || mod.combatModeFilter !== options.combatMode)
    ) {
      continue;
    }
    if (
      mod.searcherKinds !== undefined &&
      (options?.searcherKind === undefined || !mod.searcherKinds.includes(options.searcherKind))
    ) {
      continue;
    }
    if (
      mod.missionCodeFilter !== undefined &&
      (options?.missionCode === undefined || !mod.missionCodeFilter.includes(options.missionCode))
    ) {
      continue;
    }
    bonus += mod.delta;
  }
  return Math.max(0, base + bonus);
}

const GALACTIC_STAGE_ORDER: Readonly<Record<GalacticStage, number>> = {
  setup: 0,
  galactic_event: 1,
  resource_administration: 2,
  strategic_assignment: 3,
  pt1_insurgent: 4,
  pt2_hegemony: 5,
  mid_turn_checkpoint: 6,
  pt3_insurgent: 7,
  pt4_hegemony: 8,
  end_of_turn_checkpoint: 9,
  game_over: 10,
};

const GALACTIC_SUB_PHASE_ORDER: Readonly<Record<string, number>> = {
  start: 0,
  movement_start: 1,
  movement: 1,
  interplanetary_move: 1,
  military_movement: 1,
  opposing_search_start: 2,
  opposing_search: 2,
  search: 2,
  missions: 3,
  mission: 3,
  combat: 4,
  end: 5,
};

function isNextSameSegmentModifierExpired(
  mod: GalacticActiveStatModifier,
  checkTurn: number,
  checkStage: GalacticStage,
  checkPhase: string,
): boolean {
  if (mod.duration !== "until_next_same_segment" || mod.expiresAtTurn === undefined) {
    return false;
  }
  if (checkTurn > mod.expiresAtTurn) {
    return true;
  }
  if (checkTurn < mod.expiresAtTurn) {
    return false;
  }
  if (mod.expiresAtStage === undefined) {
    return true;
  }
  const currentStageRank = GALACTIC_STAGE_ORDER[checkStage];
  const expiryStageRank = GALACTIC_STAGE_ORDER[mod.expiresAtStage];
  if (currentStageRank > expiryStageRank) {
    return true;
  }
  if (currentStageRank < expiryStageRank) {
    return false;
  }
  if (mod.expiresAtPhase === undefined || checkPhase === mod.expiresAtPhase) {
    return true;
  }
  if (
    Object.hasOwn(GALACTIC_SUB_PHASE_ORDER, checkPhase) &&
    Object.hasOwn(GALACTIC_SUB_PHASE_ORDER, mod.expiresAtPhase)
  ) {
    return GALACTIC_SUB_PHASE_ORDER[checkPhase]! >= GALACTIC_SUB_PHASE_ORDER[mod.expiresAtPhase]!;
  }
  return false;
}

export function expireGalacticOperativeStatModifiers(
  state: GalacticState,
  options?: {
    readonly expirePhase?: boolean;
    readonly expiredSourceIds?: ReadonlySet<EntityId>;
    readonly nextTurn?: number;
    readonly nextStage?: GalacticStage;
    readonly nextPhase?: string;
  },
): GalacticState {
  const checkTurn = options?.nextTurn ?? state.turn;
  const checkStage = options?.nextStage ?? state.stage;
  const checkPhase = options?.nextPhase ?? state.subPhase;
  const expirePhase = options?.expirePhase === true;
  const expiredSourceIds = options?.expiredSourceIds;
  let changed = false;
  let eliminatedAny = false;
  const updatedOperatives: Record<OperativeId, GalacticOperativeState> = {};

  for (const [oid, op] of Object.entries(state.operatives)) {
    const mods = op.activeStatModifiers;
    if (mods === undefined || mods.length === 0) {
      updatedOperatives[oid] = op;
      continue;
    }
    const kept = mods.filter((mod) => {
      if (expiredSourceIds !== undefined && expiredSourceIds.has(mod.sourceId)) {
        return false;
      }
      if (
        expirePhase &&
        (mod.duration === "phase" || mod.duration === "combat" || mod.duration === "combat_round")
      ) {
        return false;
      }
      if (isNextSameSegmentModifierExpired(mod, checkTurn, checkStage, checkPhase)) {
        return false;
      }
      return true;
    });
    if (kept.length !== mods.length) {
      changed = true;
      let nextOp: GalacticOperativeState;
      if (kept.length === 0) {
        const { activeStatModifiers: _removed, ...rest } = op;
        nextOp = rest;
      } else {
        nextOp = { ...op, activeStatModifiers: kept };
      }
      // RUL-18: re-check survival when temporary Endurance modifiers expire.
      if (
        nextOp.lane !== "eliminated" &&
        nextOp.lane !== "reserve" &&
        nextOp.wounds >= getEffectiveGalacticOperativeStat(nextOp, "endurance")
      ) {
        eliminatedAny = true;
        updatedOperatives[oid] = {
          ...nextOp,
          lane: "eliminated",
          planetId: null,
          environId: null,
        };
      } else {
        updatedOperatives[oid] = nextOp;
      }
    } else {
      updatedOperatives[oid] = op;
    }
  }

  if (!changed) {
    return state;
  }
  if (!eliminatedAny) {
    return { ...state, operatives: updatedOperatives };
  }
  const cleanedOps = clearDanglingQuestioningReferences(updatedOperatives);
  const nextPossessions = syncGalacticPossessionsOwnership(state, cleanedOps);
  const isEliminated = (oid: OperativeId): boolean =>
    !Object.hasOwn(cleanedOps, oid) || cleanedOps[oid]!.lane === "eliminated";
  return {
    ...state,
    operatives: cleanedOps,
    ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
    pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
    pendingOrbitalStrike:
      state.pendingOrbitalStrike !== null && isEliminated(state.pendingOrbitalStrike.operativeId)
        ? null
        : state.pendingOrbitalStrike,
    pendingResourceTheft:
      state.pendingResourceTheft !== null && isEliminated(state.pendingResourceTheft.operativeId)
        ? null
        : state.pendingResourceTheft,
    pendingSpecialQuest:
      state.pendingSpecialQuest !== null && isEliminated(state.pendingSpecialQuest.operativeId)
        ? null
        : state.pendingSpecialQuest,
  };
}

export function syncGalacticPossessionsOwnership(
  state: Pick<GalacticState, "possessions">,
  operatives: Readonly<Record<OperativeId, GalacticOperativeState>>,
): Readonly<Record<EntityId, GalacticPossessionState>> | undefined {
  if (state.possessions === undefined) {
    return undefined;
  }
  let changed = false;
  const nextPossessions: Record<EntityId, GalacticPossessionState> = {};
  for (const [id, pos] of Object.entries(state.possessions)) {
    if (pos.zone === "owned" && pos.ownerOperativeId !== null) {
      const owner = Object.hasOwn(operatives, pos.ownerOperativeId)
        ? operatives[pos.ownerOperativeId]
        : undefined;
      if (owner === undefined || owner.lane === "eliminated" || owner.lane === "prisoner") {
        changed = true;
        nextPossessions[id] = {
          ...pos,
          zone: "deck",
          ownerOperativeId: null,
        };
        continue;
      }
    }
    nextPossessions[id] = pos;
  }
  return changed ? nextPossessions : state.possessions;
}

function getScopedEnvirons(
  state: GalacticState,
  scope: EffectExecutionScope | undefined,
  activePlanets: readonly GalacticPlanetState[],
): readonly GalacticEnvironState[] {
  if (scope?.environId !== undefined) {
    const env = Object.hasOwn(state.environs, scope.environId)
      ? state.environs[scope.environId]
      : undefined;
    return env !== undefined && !env.devastated ? [env] : [];
  }
  const activePlanetIds = new Set(activePlanets.map((p) => p.id));
  return Object.values(state.environs).filter(
    (env) => !env.devastated && activePlanetIds.has(env.planetId),
  );
}

function matchesLocationScope(
  entity: { readonly planetId: PlanetId | null; readonly environId: EnvironId | null },
  scope: EffectExecutionScope | undefined,
): boolean {
  if (scope?.environId !== undefined && entity.environId !== scope.environId) {
    return false;
  }
  if (scope?.planetId !== undefined && entity.planetId !== scope.planetId) {
    return false;
  }
  return true;
}

function isOperativeActiveDeployed(op: GalacticOperativeState): boolean {
  return op.lane !== "eliminated" && op.lane !== "prisoner" && op.lane !== "reserve";
}

/**
 * Mirrors shared `isOperativeDetectedForTargeting`: military_stack operatives are
 * always logically detected for targeting regardless of their stored `detected` flag.
 */
export function isGalacticOperativeDetectedForTargeting(op: GalacticOperativeState): boolean {
  if (op.lane === "military_stack") {
    return true;
  }
  if (op.lane === "mission_stack") {
    return op.detected;
  }
  return false;
}

/**
 * Propagates detection strictly across co-located friendly `mission_stack` operatives
 * in `environId` (leaving `military_stack`, `prisoner`, `eliminated`, and `reserve` untouched).
 */
export function propagateGalacticMissionStackDetection(
  operatives: Readonly<Record<OperativeId, GalacticOperativeState>>,
  environId: EnvironId | null,
  role: Role,
): Record<OperativeId, GalacticOperativeState> {
  if (environId === null) {
    return { ...operatives };
  }
  let changed = false;
  const next: Record<OperativeId, GalacticOperativeState> = {};
  for (const [oid, op] of Object.entries(operatives)) {
    if (
      op.role === role &&
      op.lane === "mission_stack" &&
      op.environId === environId &&
      !op.detected
    ) {
      changed = true;
      next[oid] = { ...op, detected: true };
    } else {
      next[oid] = op;
    }
  }
  return changed ? next : { ...operatives };
}

export function makeGalacticStageEventKey(
  state: Pick<GalacticState, "turn" | "playerTurnOrdinal" | "stage">,
  eventId: EntityId,
): string {
  return `${state.turn}:${state.playerTurnOrdinal}:${state.stage}:${eventId}`;
}

/**
 * Places previously withheld units for `role` strictly back into their originating
 * environ whenever stacking allows (never forfeited on overflow).
 */
export function placeGalacticWithheldUnits(
  state: GalacticState,
  role: Role,
): GalacticStepResult {
  const withheldIds = Object.keys(state.units)
    .sort(compareOrdinal)
    .filter((uid) => {
      const u = state.units[uid]!;
      return (
        u.role === role &&
        u.status === "withheld" &&
        u.originEnvironId !== undefined &&
        u.originEnvironId !== null
      );
    });
  if (withheldIds.length === 0) {
    return { state, beats: [] };
  }

  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const placedIds: UnitId[] = [];
  const affectedPlanetIds = new Set<PlanetId>();

  for (const uid of withheldIds) {
    const unit = updatedUnits[uid]!;
    const originId = unit.originEnvironId!;
    const env = Object.hasOwn(state.environs, originId) ? state.environs[originId] : undefined;
    const planet =
      env !== undefined && Object.hasOwn(state.planets, env.planetId)
        ? state.planets[env.planetId]
        : undefined;
    if (
      env === undefined ||
      env.devastated ||
      planet === undefined ||
      planet.politicalState !== "active"
    ) {
      continue;
    }
    if (env.size !== undefined) {
      let existingCount = 0;
      for (const u of Object.values(updatedUnits)) {
        if (u.status === "on_map" && u.role === role && u.environId === originId) {
          existingCount += 1;
        }
      }
      if (existingCount >= env.size) {
        continue;
      }
    }
    updatedUnits[uid] = {
      ...unit,
      status: "on_map",
      provinceId: planet.provinceId,
      planetId: planet.id,
      environId: originId,
    };
    placedIds.push(uid);
    affectedPlanetIds.add(planet.id);
  }

  if (placedIds.length === 0) {
    return { state, beats: [] };
  }

  const nextState: GalacticState = {
    ...state,
    planets: recomputeGalacticPlanetsControl(
      state.planets,
      updatedUnits,
      state.ruleset,
      affectedPlanetIds,
    ),
    units: updatedUnits,
  };
  const { state: withBeat, beat } = appendPresentationBeat(nextState, {
    kind: "galactic.withheld_units_placed",
    actorRole: role,
    procedureRoot: "galactic.movement",
    summary: `Placed ${placedIds.length} withheld ${role} unit(s) into their originating environ(s).`,
    detail: {
      role,
      placedUnitIds: placedIds,
    },
    patches: [makePatch("units_deployed", placedIds)],
  });
  return { state: withBeat, beats: [beat] };
}

/**
 * Clears dangling questioning and guard references after prisoners are freed or operatives eliminated.
 */
export function clearDanglingQuestioningReferences(
  operatives: Readonly<Record<OperativeId, GalacticOperativeState>>,
): Record<OperativeId, GalacticOperativeState> {
  const next: Record<OperativeId, GalacticOperativeState> = {};
  for (const [oid, op] of Object.entries(operatives)) {
    let questioningPrisonerId = op.questioningPrisonerId;
    if (questioningPrisonerId !== null) {
      const target = Object.hasOwn(operatives, questioningPrisonerId)
        ? operatives[questioningPrisonerId]
        : undefined;
      if (
        op.lane === "eliminated" ||
        op.lane === "prisoner" ||
        op.lane === "reserve" ||
        op.environId === null ||
        target === undefined ||
        target.lane !== "prisoner" ||
        target.environId !== op.environId
      ) {
        questioningPrisonerId = null;
      }
    }

    let guardedByOperativeId = op.guardedByOperativeId;
    if (guardedByOperativeId !== null) {
      const guard = Object.hasOwn(operatives, guardedByOperativeId)
        ? operatives[guardedByOperativeId]
        : undefined;
      if (
        op.lane !== "prisoner" ||
        op.environId === null ||
        guard === undefined ||
        guard.lane === "eliminated" ||
        guard.lane === "prisoner" ||
        guard.lane === "reserve" ||
        guard.environId !== op.environId
      ) {
        guardedByOperativeId = null;
      }
    }

    next[oid] =
      questioningPrisonerId !== op.questioningPrisonerId ||
      guardedByOperativeId !== op.guardedByOperativeId
        ? { ...op, questioningPrisonerId, guardedByOperativeId }
        : op;
  }
  return next;
}

/**
 * Clears phase-duration operative disabling applied by Galactic Events while leaving
 * manually set permanent `disabled: true` flags untouched.
 */
export function clearPhaseDisabledOperatives(state: GalacticState): GalacticState {
  let changed = false;
  const updatedOperatives: Record<OperativeId, GalacticOperativeState> = {};
  for (const [oid, op] of Object.entries(state.operatives)) {
    if (op.disabledUntilPhaseEnd === true) {
      changed = true;
      updatedOperatives[oid] = {
        ...op,
        disabled: false,
        disabledUntilPhaseEnd: false,
      };
    } else {
      updatedOperatives[oid] = op;
    }
  }
  const cleared = changed ? { ...state, operatives: updatedOperatives } : state;
  return expireGalacticOperativeStatModifiers(cleared, { expirePhase: true });
}

function oppositeRole(role: Role): Role {
  return role === "hegemony" ? "insurgent" : "hegemony";
}

function cancelMatchingGalacticMissions(
  state: GalacticState,
  codes: "all_in_group" | readonly MissionCode[],
  options: {
    readonly role: Role;
    readonly matchAnyRole?: boolean;
    readonly operativeIds?: ReadonlySet<OperativeId>;
    readonly environId?: EnvironId;
    readonly planetId?: PlanetId;
  },
): GalacticState {
  const matchesCode = (code: MissionCode): boolean =>
    codes === "all_in_group" || codes.includes(code);
  const matchesRole = (role: Role): boolean =>
    options.matchAnyRole === true || role === options.role;
  const matchesOpOrLocation = (
    opId: OperativeId | null,
    targetEnvironId?: EnvironId | null,
    targetPlanetId?: PlanetId | null,
  ): boolean => {
    if (options.operativeIds !== undefined) {
      return opId !== null && options.operativeIds.has(opId);
    }
    const op =
      opId !== null && Object.hasOwn(state.operatives, opId) ? state.operatives[opId] : undefined;
    if (options.environId !== undefined) {
      return targetEnvironId === options.environId || op?.environId === options.environId;
    }
    if (options.planetId !== undefined) {
      return targetPlanetId === options.planetId || op?.planetId === options.planetId;
    }
    return true;
  };

  let changed = false;
  let pendingOrbitalStrike = state.pendingOrbitalStrike;
  if (
    matchesCode("J") &&
    pendingOrbitalStrike !== null &&
    matchesRole(pendingOrbitalStrike.actorRole) &&
    matchesOpOrLocation(
      pendingOrbitalStrike.operativeId,
      pendingOrbitalStrike.targetEnvironId,
      pendingOrbitalStrike.targetPlanetId,
    )
  ) {
    pendingOrbitalStrike = null;
    changed = true;
  }

  let pendingResourceTheft = state.pendingResourceTheft;
  if (
    matchesCode("H") &&
    pendingResourceTheft !== null &&
    matchesRole("insurgent") &&
    matchesOpOrLocation(
      pendingResourceTheft.operativeId,
      null,
      pendingResourceTheft.targetPlanetId,
    )
  ) {
    pendingResourceTheft = null;
    changed = true;
  }

  let pendingSpecialQuest = state.pendingSpecialQuest;
  if (
    matchesCode("Q") &&
    pendingSpecialQuest !== null &&
    matchesRole("insurgent") &&
    matchesOpOrLocation(
      pendingSpecialQuest.operativeId,
      null,
      pendingSpecialQuest.targetPlanetId,
    )
  ) {
    pendingSpecialQuest = null;
    changed = true;
  }

  let operatives = state.operatives;
  let pendingQuestioningResolution = state.pendingQuestioningResolution;
  if (matchesCode("Q")) {
    let opsChanged = false;
    const nextOps: Record<OperativeId, GalacticOperativeState> = { ...state.operatives };
    for (const [oid, op] of Object.entries(state.operatives)) {
      if (
        op.questioningPrisonerId !== null &&
        matchesRole(op.role) &&
        matchesOpOrLocation(oid, op.environId, op.planetId)
      ) {
        nextOps[oid] = { ...op, questioningPrisonerId: null };
        opsChanged = true;
      }
    }
    if (opsChanged) {
      operatives = clearDanglingQuestioningReferences(nextOps);
      pendingQuestioningResolution = syncPendingQuestioningResolution(state, operatives);
      changed = true;
    } else if (
      pendingQuestioningResolution !== null &&
      matchesRole("hegemony") &&
      matchesOpOrLocation(pendingQuestioningResolution.interrogatorId, null, null)
    ) {
      pendingQuestioningResolution = null;
      changed = true;
    }
  }

  let pendingIntelRewardRole = state.pendingIntelRewardRole;
  let pendingIntelRewardOrigin = state.pendingIntelRewardOrigin ?? null;
  if (
    matchesCode("I") &&
    pendingIntelRewardRole !== null &&
    matchesRole(pendingIntelRewardRole) &&
    matchesOpOrLocation(
      pendingIntelRewardOrigin?.operativeId ?? null,
      pendingIntelRewardOrigin?.environId ?? null,
      pendingIntelRewardOrigin?.planetId ?? null,
    )
  ) {
    pendingIntelRewardRole = null;
    pendingIntelRewardOrigin = null;
    changed = true;
  }

  if (!changed) {
    return state;
  }
  return {
    ...state,
    operatives,
    pendingOrbitalStrike,
    pendingResourceTheft,
    pendingSpecialQuest,
    pendingQuestioningResolution,
    pendingIntelRewardRole,
    pendingIntelRewardOrigin,
  };
}

function resolveChooserRole(
  chooser: "phasing" | "non_phasing" | "owner",
  actorRole: Role,
): Role {
  return chooser === "non_phasing" ? oppositeRole(actorRole) : actorRole;
}

function resolveEffectOwnerRole(
  state: GalacticState,
  owner: "actor" | "opponent",
  scope?: EffectExecutionScope,
): Role {
  const actorRole = scope?.actorRole ?? state.activeRole;
  return owner === "actor" ? actorRole : oppositeRole(actorRole);
}

function getBoundPlanetController(
  planet: GalacticPlanetState,
  scope?: EffectExecutionScope,
): Role | "neither" {
  if (
    scope?.boundBaseControllersByPlanetId !== undefined &&
    Object.hasOwn(scope.boundBaseControllersByPlanetId, planet.id)
  ) {
    return scope.boundBaseControllersByPlanetId[planet.id]!;
  }
  return planet.actualController;
}

function resolveEffectivePlanetId(
  state: GalacticState,
  scope?: EffectExecutionScope,
): PlanetId | undefined {
  if (scope?.planetId !== undefined) {
    return scope.planetId;
  }
  if (scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)) {
    return state.environs[scope.environId]!.planetId;
  }
  return undefined;
}

export function evaluateGalacticCondition(
  state: GalacticState,
  condition: Condition,
  scope?: EffectExecutionScope,
): boolean {
  const actorRole = scope?.actorRole ?? state.activeRole;
  const scopedPlanetId = resolveEffectivePlanetId(state, scope);
  const activePlanets = Object.values(state.planets).filter(
    (p) =>
      p.politicalState === "active" &&
      (scopedPlanetId === undefined || p.id === scopedPlanetId),
  );
  const scopedEnvirons = getScopedEnvirons(state, scope, activePlanets);
  const getScopedActorOperatives = (): GalacticOperativeState[] => {
    if (scope?.actorOperativeId !== undefined) {
      const op = Object.hasOwn(state.operatives, scope.actorOperativeId)
        ? state.operatives[scope.actorOperativeId]
        : undefined;
      return op !== undefined && isOperativeActiveDeployed(op) ? [op] : [];
    }
    return Object.values(state.operatives).filter(
      (op) =>
        op.role === actorRole &&
        isOperativeActiveDeployed(op) &&
        matchesLocationScope(op, scope),
    );
  };
  const getScopedGroupOperatives = (): GalacticOperativeState[] => {
    if (scope?.missionGroupOperativeIds !== undefined) {
      const result: GalacticOperativeState[] = [];
      for (const oid of new Set(scope.missionGroupOperativeIds)) {
        const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
        if (op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op)) {
          result.push(op);
        }
      }
      return result;
    }
    return getScopedActorOperatives();
  };

  switch (condition.kind) {
    case "all_of":
      return condition.conditions.every((c) => evaluateGalacticCondition(state, c, scope));
    case "any_of":
      return condition.conditions.some((c) => evaluateGalacticCondition(state, c, scope));
    case "not":
      return !evaluateGalacticCondition(state, condition.condition, scope);
    case "actor_role":
      return actorRole === condition.role;
    case "actor_kind":
      return (scope?.actorKind ?? "operative_group") === condition.is;
    case "planet_control_state":
      return activePlanets.some((p) => condition.states.includes(p.controlState));
    case "planet_controlled_by": {
      const targetController =
        condition.controller === "actor"
          ? actorRole
          : condition.controller === "opponent"
            ? oppositeRole(actorRole)
            : condition.controller === "none"
              ? "neither"
              : condition.controller;
      return activePlanets.some((p) => p.actualController === targetController);
    }
    case "planet_loyalty_in":
      return activePlanets.some((p) => condition.levels.includes(p.loyalty));
    case "loyalty_favors": {
      const side =
        condition.side === "phasing"
          ? actorRole
          : condition.side === "non_phasing"
            ? oppositeRole(actorRole)
            : condition.side;
      return activePlanets.some(
        (p) =>
          !isGalacticPlanetLoyaltyLocked(p) &&
          (side === "hegemony" ? p.loyalty > 0 : p.loyalty < 0),
      );
    }
    case "environ_type_in":
      return scopedEnvirons.some((env) => condition.types.includes(env.environType));
    case "has_coup_rating":
      return (
        scopedEnvirons.some((env) => env.coupRating !== undefined && env.coupRating !== null) ===
        condition.expected
      );
    case "has_coup_marker":
      return scopedEnvirons.some((env) => Boolean(env.hasCoupMarker)) === condition.expected;
    case "friendly_camp_in_environ":
      return (
        scopedEnvirons.some((env) => Boolean(env.friendlyCampRoles?.includes(actorRole))) ===
        condition.expected
      );
    case "pool_nonempty": {
      const role = condition.role === "actor" ? actorRole : condition.role;
      return Object.values(state.operatives).some(
        (op) => op.role === role && op.lane === "reserve",
      );
    }
    case "base_state": {
      const ownerRole = resolveEffectOwnerRole(state, condition.owner, scope);
      return activePlanets.some(
        (p) =>
          getBoundPlanetController(p, scope) === ownerRole &&
          p.pdbStatus === condition.status &&
          (condition.minLevel === undefined || p.pdbLevel >= condition.minLevel),
      );
    }
    case "enemy_present_in_environ": {
      if (scope?.environId === undefined) {
        return false;
      }
      const enemyRole = oppositeRole(actorRole);
      if (condition.unitKind === "military" || condition.unitKind === "any") {
        if (
          Object.values(state.units).some(
            (u) =>
              u.status === "on_map" &&
              u.role === enemyRole &&
              u.environId === scope.environId,
          )
        ) {
          return true;
        }
      }
      if (condition.unitKind === "operative" || condition.unitKind === "any") {
        if (
          Object.values(state.operatives).some(
            (op) =>
              op.role === enemyRole &&
              isOperativeActiveDeployed(op) &&
              op.environId === scope.environId,
          )
        ) {
          return true;
        }
      }
      return false;
    }
    case "detected_enemy_operative_present": {
      if (condition.scope === "environ" && scope?.environId === undefined) {
        return false;
      }
      const enemyRole = oppositeRole(actorRole);
      return Object.values(state.operatives).some((op) => {
        if (op.role !== enemyRole || !isGalacticOperativeDetectedForTargeting(op)) {
          return false;
        }
        if (condition.scope === "environ") {
          return op.environId === scope!.environId;
        }
        return scopedPlanetId === undefined || op.planetId === scopedPlanetId;
      });
    }
    case "enemy_leader_with_military": {
      if (scope?.environId === undefined) {
        return false;
      }
      const enemyRole = oppositeRole(actorRole);
      const hasEnemyMilitaryInEnviron = Object.values(state.units).some(
        (u) =>
          u.status === "on_map" &&
          u.role === enemyRole &&
          u.environId === scope.environId,
      );
      if (!hasEnemyMilitaryInEnviron) {
        return false;
      }
      return Object.values(state.operatives).some(
        (op) =>
          op.role === enemyRole &&
          op.lane === "military_stack" &&
          op.environId === scope.environId &&
          getEffectiveGalacticOperativeStat(op, "leadership") > 0,
      );
    }
    case "sovereign_eligible":
      return false;
    case "friendly_prisoner_in_orbit":
      return scopedPlanetId !== undefined && Object.values(state.operatives).some(op =>
        op.role === actorRole && op.lane === "prisoner" && op.planetId === scopedPlanetId && op.environId === null);
    case "friendly_prisoner_present":
      if (condition.scope === "environ" && scope?.environId === undefined) {
        return false;
      }
      return Object.values(state.operatives).some((op) => {
        if (op.role !== actorRole || op.lane !== "prisoner") {
          return false;
        }
        if (condition.scope === "environ") {
          return op.environId === scope!.environId;
        }
        return scopedPlanetId === undefined || op.planetId === scopedPlanetId;
      });
    case "enemy_prisoner_present": {
      if (condition.scope === "environ" && scope?.environId === undefined) {
        return false;
      }
      if (condition.scope === "planet" && scopedPlanetId === undefined) {
        return false;
      }
      const enemyRole: Role = actorRole === "insurgent" ? "hegemony" : "insurgent";
      return Object.values(state.operatives).some((op) => {
        if (op.role !== enemyRole || op.lane !== "prisoner") {
          return false;
        }
        if (condition.scope === "environ") {
          return op.environId === scope!.environId;
        }
        return op.planetId === scopedPlanetId;
      });
    }
    case "active_operatives_lte_starting_count": {
      const startingCount =
        scope?.startingOperativeCount ??
        state.startingOperativeCountByRole?.[actorRole] ??
        Object.values(state.operatives).filter(
          (op) => op.role === actorRole && op.lane !== "reserve",
        ).length;
      const activeCount = Object.values(state.operatives).filter(
        (op) => op.role === actorRole && op.lane !== "eliminated" && op.lane !== "reserve",
      ).length;
      return activeCount <= startingCount;
    }
    case "possession_deck_nonempty":
      if (state.possessions !== undefined) {
        return Object.values(state.possessions).some((p) => p.zone === "deck");
      }
      return scope?.possessionDeckNonempty === true;
    case "co_assigned_mission_can_reach_loyalty": {
      let maxCombinedShift = 0;
      if (scope?.coAssignedMissions !== undefined) {
        for (const mission of scope.coAssignedMissions) {
          if (condition.codes.includes(mission.code)) {
            maxCombinedShift += mission.maxLetters ?? 2;
          }
        }
      } else {
        for (const code of scope?.coAssignedMissionCodes ?? []) {
          if (condition.codes.includes(code)) {
            maxCombinedShift += 2;
          }
        }
      }
      if (maxCombinedShift <= 0) {
        return false;
      }
      return activePlanets.some((p) => {
        if (isGalacticPlanetLoyaltyLocked(p)) {
          return false;
        }
        return actorRole === "hegemony"
          ? condition.level >= p.loyalty &&
              condition.level <= clampLoyalty(p.loyalty + maxCombinedShift)
          : condition.level <= p.loyalty &&
              condition.level >= clampLoyalty(p.loyalty - maxCombinedShift);
      });
    }
    case "actor_min_stat": {
      const actors = getScopedActorOperatives();
      if (actors.length === 0) {
        return false;
      }
      const statOpts =
        scope?.missionCode !== undefined ? { missionCode: scope.missionCode } : undefined;
      return actors.some(
        (op) => getEffectiveGalacticOperativeStat(op, condition.stat, statOpts) >= condition.min,
      );
    }
    case "group_any_min_stat": {
      const actors = getScopedGroupOperatives();
      if (actors.length === 0) {
        return false;
      }
      const statOpts =
        scope?.missionCode !== undefined ? { missionCode: scope.missionCode } : undefined;
      return actors.some((op) => {
        const value = condition.useEffective
          ? getEffectiveGalacticOperativeStat(op, condition.stat, statOpts)
          : getBaseGalacticOperativeStat(op, condition.stat);
        return value >= condition.min;
      });
    }
    case "actor_has_tag": {
      const actors = getScopedActorOperatives();
      return actors.some((op) => op.tags?.includes(condition.tag) === true);
    }
    case "co_located_with": {
      const target = Object.hasOwn(state.operatives, condition.operativeId)
        ? state.operatives[condition.operativeId]
        : undefined;
      if (target === undefined || !isOperativeActiveDeployed(target) || target.environId === null) {
        return false;
      }
      return getScopedActorOperatives().some((op) => op.environId === target.environId);
    }
    case "mission_code_in":
      return scope?.missionCode !== undefined && condition.codes.includes(scope.missionCode);
    default: {
      const _exhaustive: never = condition;
      void _exhaustive;
      return false;
    }
  }
}

function inferUnitCategory(tpl: GalacticUnitTemplate): GalacticUnitTemplate["category"] {
  if (tpl.category !== undefined) {
    return tpl.category;
  }
  if (
    tpl.recruitmentSources.includes("hq_only") ||
    tpl.unpaidUpkeepBehavior === "replace_or_remove" ||
    tpl.atrocityCapabilities.length > 0
  ) {
    return "elite";
  }
  if (tpl.spaceCombat > 0) {
    return "space";
  }
  if (tpl.role === "insurgent") {
    return tpl.mobile ? "insurgent_mobile" : "insurgent_garrison";
  }
  if (tpl.environCombat >= 2) {
    return "line";
  }
  return tpl.mobile ? "patrol" : "militia";
}

const SUPPORTED_GALACTIC_EFFECT_KINDS = new Set<Effect["kind"]>([
  "conditional",
  "choose_one",
  "roll_table",
  "shift_loyalty",
  "set_loyalty",
  "start_rebellion",
  "stop_rebellion",
  "set_pdb_status",
  "modify_pdb_level",
  "establish_camp",
  "record_popular_surge",
  "set_mission_phase_flag",
  "set_intel_objective",
  "recruit_operative",
  "capture_mission_group",
  "subvert_enemy_units",
  "eliminate_enemy_units",
  "reveal_enemy_military",
  "free_prisoners",
  "heal_operatives",
  "wound_operative",
  "kill_operatives",
  "detect_operatives",
  "disable_enemy_operative",
  "modify_stat",
  "abort_mission",
  "negate_mission",
  "acquire_possession",
  "lose_possession",
  "summon_sovereign",
  "adjust_resource",
  "open_atrocity_opportunity",
]);

function findUnsupportedEffectInRollTables(
  effects: readonly Effect[],
  hasPossessionsInventory: boolean,
  checkEveryBranch = false,
): UnsupportedGalacticEffect | null {
  const visit = (list: readonly Effect[], insideRollTable: boolean): UnsupportedGalacticEffect | null => {
    for (const effect of list) {
      if (insideRollTable) {
        if (!SUPPORTED_GALACTIC_EFFECT_KINDS.has(effect.kind)) {
          return {
            kind: effect.kind,
            reason: `Effect "${effect.kind}" inside roll_table is not supported by the Galactic effect interpreter.`,
          };
        }
        if (
          (effect.kind === "acquire_possession" || effect.kind === "lose_possession") &&
          !hasPossessionsInventory
        ) {
          return {
            kind: effect.kind,
            reason: `Effect "${effect.kind}" requires an initialized possessions inventory on GalacticState.`,
          };
        }
        if (checkEveryBranch && effect.kind === "adjust_resource" && effect.currency !== "resources") {
          return {
            kind: effect.kind,
            reason: `Currency "${effect.currency}" is not supported on the Galactic resource treasury.`,
          };
        }
      }
      if (effect.kind === "conditional") {
        const resThen = visit(effect.then, insideRollTable);
        if (resThen !== null) return resThen;
        if (effect.else !== undefined) {
          const resElse = visit(effect.else, insideRollTable);
          if (resElse !== null) return resElse;
        }
      } else if (effect.kind === "choose_one") {
        for (const opt of effect.options) {
          const resOpt = visit(opt.effects, insideRollTable);
          if (resOpt !== null) return resOpt;
        }
      } else if (effect.kind === "roll_table") {
        for (const row of effect.rows) {
          const resRow = visit(row.effects, true);
          if (resRow !== null) return resRow;
        }
      }
    }
    return null;
  };
  return visit(effects, checkEveryBranch);
}

interface EffectSelectionCursors {
  optionIndex: number;
  unitGroupIndex: number;
  operativeGroupIndex: number;
  statIndex: number;
  /** Offset into the flat `chosenPossessionIds` list. */
  possessionIndex: number;
  unmatchedForcedOption: RequiredPlayerChoice | null;
  unmatchedForcedUnitGroup: RequiredPlayerChoice | null;
  unmatchedForcedOperativeGroup: RequiredPlayerChoice | null;
  unmatchedForcedStat: RequiredPlayerChoice | null;
  unmatchedForcedPossession: RequiredPlayerChoice | null;
}

type InternalEffectStepResult =
  | { readonly ok: true; readonly state: GalacticState }
  | { readonly ok: false; readonly missingChoice: RequiredPlayerChoice }
  | { readonly ok: false; readonly unsupportedEffect: UnsupportedGalacticEffect };

type InternalEffectListResult =
  | {
      readonly ok: true;
      readonly state: GalacticState;
      readonly appliedEffectKinds: readonly Effect["kind"][];
      readonly eliminatedUnits: readonly EliminatedUnitDisclosure[];
    }
  | {
      readonly ok: false;
      readonly missingChoice: RequiredPlayerChoice;
    }
  | {
      readonly ok: false;
      readonly unsupportedEffect: UnsupportedGalacticEffect;
    };

function resolveChoiceSelections(scope?: EffectExecutionScope): readonly string[] {
  if (scope?.chosenOptionIds !== undefined) {
    return scope.chosenOptionIds;
  }
  return scope?.chosenOptionId !== undefined ? [scope.chosenOptionId] : [];
}

function resolveUnitGroupSelections(scope?: EffectExecutionScope): readonly (readonly UnitId[])[] {
  if (scope?.chosenUnitIdGroups !== undefined) {
    return scope.chosenUnitIdGroups;
  }
  return scope?.chosenUnitIds !== undefined ? [scope.chosenUnitIds] : [];
}

function resolveOperativeGroupSelections(
  scope?: EffectExecutionScope,
): readonly (readonly OperativeId[])[] {
  if (scope?.chosenOperativeIdGroups !== undefined) {
    return scope.chosenOperativeIdGroups;
  }
  return scope?.chosenOperativeIds !== undefined ? [scope.chosenOperativeIds] : [];
}

function resolveStatSelections(scope?: EffectExecutionScope): readonly StatKey[] {
  if (scope?.chosenStats !== undefined) {
    return scope.chosenStats;
  }
  return scope?.chosenStat !== undefined ? [scope.chosenStat] : [];
}

function isExactIdGroupMatch(
  selected: readonly string[],
  candidateSet: ReadonlySet<string>,
): boolean {
  return (
    selected.length === candidateSet.size &&
    new Set(selected).size === candidateSet.size &&
    selected.every((id) => candidateSet.has(id))
  );
}

/**
 * Extracts per-event option/unit/operative selection fields using prototype-safe own-key checks.
 */
export function buildEventChoiceScope(
  eventId: EntityId,
  options?: GalacticEventSelectionMaps,
): EffectExecutionScope | undefined {
  if (options === undefined) {
    return undefined;
  }
  const hasOption =
    options.chosenOptionIdByEventId !== undefined &&
    Object.hasOwn(options.chosenOptionIdByEventId, eventId);
  const hasUnits =
    options.chosenUnitIdsByEventId !== undefined &&
    Object.hasOwn(options.chosenUnitIdsByEventId, eventId);
  const hasOps =
    options.chosenOperativeIdsByEventId !== undefined &&
    Object.hasOwn(options.chosenOperativeIdsByEventId, eventId);
  const hasPossessions =
    options.chosenPossessionIdsByEventId !== undefined &&
    Object.hasOwn(options.chosenPossessionIdsByEventId, eventId);
  const hasStat =
    options.chosenStatByEventId !== undefined &&
    Object.hasOwn(options.chosenStatByEventId, eventId);
  const hasPromptMode =
    options.promptEveryChoiceByEventId !== undefined &&
    Object.hasOwn(options.promptEveryChoiceByEventId, eventId);

  if (!hasOption && !hasUnits && !hasOps && !hasPossessions && !hasStat && !hasPromptMode) {
    return undefined;
  }

  let optionFields: Pick<EffectExecutionScope, "chosenOptionId" | "chosenOptionIds"> = {};
  if (hasOption) {
    const choice = options.chosenOptionIdByEventId![eventId]!;
    optionFields =
      typeof choice === "string" ? { chosenOptionId: choice } : { chosenOptionIds: choice };
  }

  let unitFields: Pick<EffectExecutionScope, "chosenUnitIds" | "chosenUnitIdGroups"> = {};
  if (hasUnits) {
    const unitChoice = options.chosenUnitIdsByEventId![eventId]!;
    unitFields =
      unitChoice.length > 0 && Array.isArray(unitChoice[0])
        ? { chosenUnitIdGroups: unitChoice as readonly (readonly UnitId[])[] }
        : { chosenUnitIds: unitChoice as readonly UnitId[] };
  }

  let operativeFields: Pick<
    EffectExecutionScope,
    "chosenOperativeIds" | "chosenOperativeIdGroups"
  > = {};
  if (hasOps) {
    const opChoice = options.chosenOperativeIdsByEventId![eventId]!;
    operativeFields =
      opChoice.length > 0 && Array.isArray(opChoice[0])
        ? { chosenOperativeIdGroups: opChoice as readonly (readonly OperativeId[])[] }
        : { chosenOperativeIds: opChoice as readonly OperativeId[] };
  }

  return {
    ...optionFields,
    ...unitFields,
    ...operativeFields,
    ...(hasPossessions
      ? { chosenPossessionIds: options.chosenPossessionIdsByEventId![eventId]! }
      : {}),
    ...(hasStat ? { chosenStats: [options.chosenStatByEventId![eventId]!].flat() } : {}),
    ...(hasPromptMode
      ? { promptEveryChoice: options.promptEveryChoiceByEventId![eventId]! }
      : {}),
  };
}

function applyRebellionUprisingRecruitment(
  state: GalacticState,
  planetId: PlanetId,
  priorControlState: PlanetControlState,
  preferredEnvironId?: EnvironId,
): GalacticState {
  const planet = Object.hasOwn(state.planets, planetId) ? state.planets[planetId] : undefined;
  if (planet === undefined || planet.politicalState !== "active") {
    return state;
  }

  const surgeEnvironId = planet.popularSurgeEnvironId ?? null;
  const preferredEnv =
    preferredEnvironId !== undefined && Object.hasOwn(state.environs, preferredEnvironId)
      ? state.environs[preferredEnvironId]
      : undefined;
  const candidateEnvironIds = [
    ...(preferredEnv !== undefined &&
    preferredEnv.planetId === planetId &&
    !preferredEnv.devastated
      ? [preferredEnv.id]
      : []),
    ...[...planet.environIds]
      .sort(compareOrdinal)
      .filter(
        (eid) =>
          eid !== preferredEnv?.id &&
          Object.hasOwn(state.environs, eid) &&
          !state.environs[eid]!.devastated,
      ),
  ];

  const spawnPlan = candidateEnvironIds.map((eid) => ({
    eid,
    count:
      priorControlState === "rebellion_stopped"
        ? surgeEnvironId !== null
          ? 1
          : 0
        : eid === surgeEnvironId
          ? 2
          : 1,
  }));
  const totalRequested = spawnPlan.reduce((sum, entry) => sum + entry.count, 0);
  const baseCount = candidateEnvironIds.length;

  const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
  const updatedPool = { ...state.unitPool };
  let nextUnitSeq = state.nextUnitSeq;
  let unitsChanged = false;

  const hasCapacity = (eid: EnvironId): boolean => {
    const env = state.environs[eid]!;
    if (env.size === undefined) {
      return true;
    }
    let onMapFriendlyCount = 0;
    for (const unit of Object.values(updatedUnits)) {
      if (unit.status === "on_map" && unit.role === "insurgent" && unit.environId === eid) {
        onMapFriendlyCount += 1;
      }
    }
    return onMapFriendlyCount < env.size;
  };

  for (const entry of spawnPlan) {
    for (let i = 0; i < entry.count; i += 1) {
      const militiaTplId = Object.keys(state.unitTemplates)
        .sort(compareOrdinal)
        .find((tplId) => {
          const tpl = state.unitTemplates[tplId]!;
          const available = Object.hasOwn(updatedPool, tplId) ? updatedPool[tplId]! : 0;
          return (
            tpl.role === "insurgent" &&
            tpl.recruitmentSources.includes("uprising") &&
            available > 0
          );
        });
      if (militiaTplId === undefined) {
        break;
      }
      const unitId = `gal-unit-${nextUnitSeq}`;
      nextUnitSeq += 1;
      const isWithheld = !hasCapacity(entry.eid);
      updatedUnits[unitId] = {
        id: unitId,
        templateId: militiaTplId,
        role: "insurgent",
        provinceId: isWithheld ? null : planet.provinceId,
        planetId: isWithheld ? null : planet.id,
        environId: isWithheld ? null : entry.eid,
        originEnvironId: entry.eid,
        status: isWithheld ? "withheld" : "on_map",
        revealed: true,
      };
      updatedPool[militiaTplId] = updatedPool[militiaTplId]! - 1;
      unitsChanged = true;
    }
  }

  const secret = Object.hasOwn(state.planetarySecrets, planetId)
    ? state.planetarySecrets[planetId]
    : undefined;
  const secretExemptsCredit =
    secret !== undefined && !secret.permanentlyRemoved && secret.rebellionResourceExempt;
  const baseTax = Math.max(0, Math.floor(planet.taxValue));
  const credit = secretExemptsCredit
    ? 0
    : priorControlState === "rebellion_stopped"
      ? surgeEnvironId !== null
        ? baseTax
        : 0
      : baseCount > 0
        ? Math.ceil((baseTax * totalRequested) / baseCount)
        : baseTax;
  const nextInsurgentResources = Math.min(
    Math.max(0, state.resourceCaps.insurgent),
    Math.max(0, state.resources.insurgent + credit),
  );
  const planetsWithSurgeConsumed =
    surgeEnvironId !== null
      ? {
          ...state.planets,
          [planetId]: {
            ...planet,
            popularSurgeEnvironId: null,
          },
        }
      : state.planets;
  const nextPlanets = unitsChanged
    ? recomputeGalacticPlanetsControl(
        planetsWithSurgeConsumed,
        updatedUnits,
        state.ruleset,
        [planetId],
      )
      : planetsWithSurgeConsumed;

  return {
    ...state,
    planets: nextPlanets,
    units: unitsChanged ? updatedUnits : state.units,
    unitPool: unitsChanged ? updatedPool : state.unitPool,
    nextUnitSeq,
    resources: {
      ...state.resources,
      insurgent: nextInsurgentResources,
    },
  };
}

function applySingleGalacticEffect(
  state: GalacticState,
  effect: Effect,
  eventId: EntityId,
  targetPhase: string,
  appliedKinds: Effect["kind"][],
  eliminatedUnits: EliminatedUnitDisclosure[],
  scope: EffectExecutionScope | undefined,
  cursors: EffectSelectionCursors,
): InternalEffectStepResult {
  appliedKinds.push(effect.kind);
  const actorRole = scope?.actorRole ?? state.activeRole;
  const scopedPlanetId = resolveEffectivePlanetId(state, scope);

  switch (effect.kind) {
    case "conditional": {
      const branch = evaluateGalacticCondition(state, effect.when, scope)
        ? effect.then
        : (effect.else ?? []);
      return applyGalacticEffectList(
        state,
        branch,
        eventId,
        targetPhase,
        appliedKinds,
        eliminatedUnits,
        scope,
        cursors,
      );
    }

    case "choose_one": {
      const feasible = effect.options.filter(
        (opt) =>
          opt.feasibleWhen === undefined || evaluateGalacticCondition(state, opt.feasibleWhen, scope),
      );
      if (feasible.length === 0) {
        return { ok: true, state };
      }
      if (effect.chooser === "random") {
        let nextState = state;
        let chosen = feasible[0]!;
        if (feasible.length > 1) {
          const draw = nextIntRouted(state.rng, 0, feasible.length - 1, { legacyStream: "dice", v3Domain: "galactic_deck" });
          nextState = { ...state, rng: draw.next };
          chosen = feasible[draw.value]!;
        }
        return applyGalacticEffectList(
          nextState,
          chosen.effects,
          eventId,
          targetPhase,
          appliedKinds,
          eliminatedUnits,
          scope,
          cursors,
        );
      }
      const optionSelections = resolveChoiceSelections(scope);
      if (feasible.length === 1) {
        if (scope?.promptEveryChoice === true) {
          // Forced: resolves without consuming a selection.
        } else if (
          cursors.optionIndex < optionSelections.length &&
          optionSelections[cursors.optionIndex] === feasible[0]!.id
        ) {
          cursors.optionIndex += 1;
        } else if (
          cursors.optionIndex < optionSelections.length &&
          cursors.unmatchedForcedOption === null
        ) {
          cursors.unmatchedForcedOption = {
            kind: "choose_one",
            chooser: effect.chooser,
            chooserRole: resolveChooserRole(effect.chooser, actorRole),
            choiceIndex: cursors.optionIndex,
            requiredCount: 1,
            feasibleOptionIds: [feasible[0]!.id],
            reason: `Invalid choose_one option "${optionSelections[cursors.optionIndex]}" for event "${eventId}" (feasible: ${feasible[0]!.id}).`,
          };
        }
        return applyGalacticEffectList(
          state,
          feasible[0]!.effects,
          eventId,
          targetPhase,
          appliedKinds,
          eliminatedUnits,
          scope,
          cursors,
        );
      }
      const currentIdx = cursors.optionIndex;
      const selectedId = optionSelections[currentIdx];
      const chosen =
        selectedId !== undefined
          ? feasible.find((opt) => opt.id === selectedId)
          : undefined;
      if (chosen === undefined) {
        const feasibleOptionIds = feasible.map((o) => o.id);
        return {
          ok: false,
          missingChoice: {
            kind: "choose_one",
            chooser: effect.chooser,
            chooserRole: resolveChooserRole(effect.chooser, actorRole),
            choiceIndex: currentIdx,
            requiredCount: 1,
            feasibleOptionIds,
            reason: `choose_one (${effect.chooser}) #${currentIdx} for event "${eventId}" requires an explicit chosenOptionId among: ${feasibleOptionIds.join(", ")}.`,
          },
        };
      }
      cursors.optionIndex += 1;
      return applyGalacticEffectList(
        state,
        chosen.effects,
        eventId,
        targetPhase,
        appliedKinds,
        eliminatedUnits,
        scope,
        cursors,
      );
    }

    case "roll_table": {
      const drawn = rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "galactic_deck" });
      const nextState: GalacticState = { ...state, rng: drawn.next };
      const row = effect.rows.find((r) => drawn.value >= r.from && drawn.value <= r.to);
      if (row === undefined) {
        return { ok: true, state: nextState };
      }
      return applyGalacticEffectList(
        nextState,
        row.effects,
        eventId,
        targetPhase,
        appliedKinds,
        eliminatedUnits,
        scope,
        cursors,
      );
    }

    case "shift_loyalty": {
      const signedDelta =
        effect.direction === "toward_hegemony"
          ? effect.delta
          : effect.direction === "toward_insurgent"
            ? -effect.delta
            : effect.direction === "toward_actor"
              ? actorRole === "hegemony"
                ? effect.delta
                : -effect.delta
              : actorRole === "hegemony"
                ? -effect.delta
                : effect.delta;

      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const shiftedPlanetIds: PlanetId[] = [];
      const newlyRebelled: { readonly planetId: PlanetId; readonly priorControlState: PlanetControlState }[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || isGalacticPlanetLoyaltyLocked(planet)) {
          continue;
        }
        shiftedPlanetIds.push(pid);
        const nextLoyalty = clampLoyalty(planet.loyalty + signedDelta);
        const triggerRebellion =
          effect.allowTriggerRebellion &&
          signedDelta < 0 &&
          planet.loyalty === -2 &&
          (planet.controlState === "hegemony_controlled" ||
            planet.controlState === "rebellion_stopped");
        if (triggerRebellion) {
          let hasHeg = false;
          let hasIns = false;
          for (const u of Object.values(state.units)) {
            if (u.status !== "on_map" || u.planetId !== pid) continue;
            if (u.role === "hegemony") hasHeg = true;
            if (u.role === "insurgent") hasIns = true;
          }
          const cell = lookupPlanetControlCell(
            "rebellion",
            planet.pdbStatus,
            classifyMilitaryPresence(hasHeg, hasIns),
            state.ruleset,
          );
          newlyRebelled.push({ planetId: pid, priorControlState: planet.controlState });
          updatedPlanets[pid] = {
            ...planet,
            loyalty: nextLoyalty,
            controlState: "rebellion",
            actualController: cell.actualController,
          };
        } else {
          updatedPlanets[pid] = {
            ...planet,
            loyalty: nextLoyalty,
          };
        }
      }
      let nextState: GalacticState = { ...state, planets: updatedPlanets };
      if (effect.placeCoupMarker === true && shiftedPlanetIds.length > 0) {
        const updatedEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
        let environsChanged = false;
        for (const pid of shiftedPlanetIds) {
          const explicitEnv =
            scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)
              ? state.environs[scope.environId]
              : undefined;
          if (explicitEnv !== undefined && !explicitEnv.devastated && explicitEnv.planetId === pid) {
            if (!explicitEnv.hasCoupMarker) {
              updatedEnvirons[explicitEnv.id] = { ...explicitEnv, hasCoupMarker: true };
              environsChanged = true;
            }
            continue;
          }
          const nonDevastated = [...state.planets[pid]!.environIds]
            .sort(compareOrdinal)
            .map((eid) => (Object.hasOwn(state.environs, eid) ? state.environs[eid] : undefined))
            .filter((env): env is GalacticEnvironState => env !== undefined && !env.devastated);
          const coupRated = nonDevastated.filter(
            (env) => env.coupRating !== undefined && env.coupRating !== null,
          );
          const targets = coupRated.length > 0 ? coupRated : nonDevastated;
          for (const env of targets) {
            if (!env.hasCoupMarker) {
              updatedEnvirons[env.id] = { ...env, hasCoupMarker: true };
              environsChanged = true;
            }
          }
        }
        if (environsChanged) {
          nextState = { ...nextState, environs: updatedEnvirons };
        }
      }
      for (const entry of newlyRebelled) {
        nextState = applyRebellionUprisingRecruitment(
          nextState,
          entry.planetId,
          entry.priorControlState,
          scope?.environId,
        );
      }
      return { ok: true, state: enforceGalacticCampRemovalForPlanets(nextState, shiftedPlanetIds) };
    }

    case "set_loyalty": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const touchedPlanetIds: PlanetId[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active" || isGalacticPlanetLoyaltyLocked(planet)) {
          continue;
        }
        updatedPlanets[pid] = { ...planet, loyalty: effect.level };
        touchedPlanetIds.push(pid);
      }
      return {
        ok: true,
        state: enforceGalacticCampRemovalForPlanets(
          { ...state, planets: updatedPlanets },
          touchedPlanetIds,
        ),
      };
    }

    case "start_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const rebelled: { readonly planetId: PlanetId; readonly priorControlState: PlanetControlState }[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (
          planet.politicalState !== "active" ||
          (planet.controlState !== "hegemony_controlled" &&
            planet.controlState !== "rebellion_stopped")
        ) {
          continue;
        }
        let hasHeg = false;
        let hasIns = false;
        for (const u of Object.values(state.units)) {
          if (u.status !== "on_map" || u.planetId !== pid) continue;
          if (u.role === "hegemony") hasHeg = true;
          if (u.role === "insurgent") hasIns = true;
        }
        const cell = lookupPlanetControlCell(
          "rebellion",
          planet.pdbStatus,
          classifyMilitaryPresence(hasHeg, hasIns),
          state.ruleset,
        );
        rebelled.push({ planetId: pid, priorControlState: planet.controlState });
        updatedPlanets[pid] = {
          ...planet,
          controlState: "rebellion",
          actualController: cell.actualController,
        };
      }
      let nextState: GalacticState = { ...state, planets: updatedPlanets };
      for (const entry of rebelled) {
        nextState = applyRebellionUprisingRecruitment(
          nextState,
          entry.planetId,
          entry.priorControlState,
          scope?.environId,
        );
      }
      return {
        ok: true,
        state: enforceGalacticCampRemovalForPlanets(
          nextState,
          rebelled.map((e) => e.planetId),
        ),
      };
    }

    case "stop_rebellion": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      const stoppedPlanetIds: PlanetId[] = [];
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (
          planet.politicalState !== "active" ||
          (planet.controlState !== "rebellion" &&
            planet.controlState !== "insurgent_controlled")
        ) {
          continue;
        }
        updatedPlanets[pid] = recomputeGalacticPlanetControl(
          {
            ...planet,
            controlState: "rebellion_stopped",
            loyalty: -2,
          },
          state.units,
          state.ruleset,
        );
        stoppedPlanetIds.push(pid);
      }
      return {
        ok: true,
        state: enforceGalacticCampRemovalForPlanets(
          { ...state, planets: updatedPlanets },
          stoppedPlanetIds,
        ),
      };
    }

    case "set_pdb_status": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner, scope);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (
          planet.politicalState !== "active" ||
          getBoundPlanetController(planet, scope) !== ownerRole
        ) {
          continue;
        }
        updatedPlanets[pid] = recomputeGalacticPlanetControl(
          { ...planet, pdbStatus: effect.status },
          state.units,
          state.ruleset,
        );
      }
      return { ok: true, state: { ...state, planets: updatedPlanets } };
    }

    case "modify_pdb_level": {
      const ownerRole = resolveEffectOwnerRole(state, effect.owner, scope);
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (
          planet.politicalState !== "active" ||
          getBoundPlanetController(planet, scope) !== ownerRole
        ) {
          continue;
        }
        if (effect.effectiveOnly === true) {
          updatedPlanets[pid] = {
            ...planet,
            effectivePdbLevelDelta: (planet.effectivePdbLevelDelta ?? 0) + effect.delta,
          };
        } else {
          const clamped = Math.max(0, Math.min(2, planet.pdbLevel + effect.delta)) as PdbLevel;
          updatedPlanets[pid] = {
            ...planet,
            pdbLevel: clamped,
            ...(clamped === 2
              ? { pdbUpkeepCost: resolveLevel2PdbUpkeepCost(planet.pdbUpkeepCost) }
              : {}),
          };
        }
      }
      return { ok: true, state: { ...state, planets: updatedPlanets } };
    }

    case "establish_camp": {
      const targetEnvironId =
        scope?.environId ??
        (scope?.actorOperativeId !== undefined && Object.hasOwn(state.operatives, scope.actorOperativeId)
          ? (state.operatives[scope.actorOperativeId]!.environId ?? undefined)
          : undefined);
      if (targetEnvironId === undefined || !Object.hasOwn(state.environs, targetEnvironId)) {
        return { ok: true, state };
      }
      const env = state.environs[targetEnvironId]!;
      if (env.devastated) {
        return { ok: true, state };
      }
      const envPlanet = Object.hasOwn(state.planets, env.planetId)
        ? state.planets[env.planetId]
        : undefined;
      if (
        actorRole === "insurgent" &&
        (envPlanet === undefined || isGalacticPlanetCampInvalid(envPlanet))
      ) {
        return { ok: true, state };
      }
      const nextRoles = Array.from(
        new Set<Role>([...(env.friendlyCampRoles ?? []), actorRole]),
      ).sort(compareOrdinal);
      return {
        ok: true,
        state: {
          ...state,
          environs: {
            ...state.environs,
            [targetEnvironId]: {
              ...env,
              friendlyCampRoles: nextRoles,
            },
          },
        },
      };
    }

    case "record_popular_surge": {
      const updatedPlanets: Record<PlanetId, GalacticPlanetState> = { ...state.planets };
      for (const pid of Object.keys(state.planets).sort(compareOrdinal)) {
        if (scopedPlanetId !== undefined && pid !== scopedPlanetId) continue;
        const planet = state.planets[pid]!;
        if (planet.politicalState !== "active") continue;
        const explicitEnv =
          scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)
            ? state.environs[scope.environId]
            : undefined;
        const surgeEnvironId =
          explicitEnv !== undefined && explicitEnv.planetId === pid && !explicitEnv.devastated
            ? explicitEnv.id
            : ([...planet.environIds]
                .sort(compareOrdinal)
                .find((eid) => Object.hasOwn(state.environs, eid) && !state.environs[eid]!.devastated) ??
              null);
        updatedPlanets[pid] = {
          ...planet,
          popularSurgeEnvironId: surgeEnvironId,
        };
      }
      return { ok: true, state: { ...state, planets: updatedPlanets } };
    }

    case "set_mission_phase_flag": {
      const activePlanets = Object.keys(state.planets)
        .sort(compareOrdinal)
        .map((pid) => state.planets[pid]!)
        .filter(
          (p) =>
            p.politicalState === "active" &&
            (scopedPlanetId === undefined || p.id === scopedPlanetId),
        );
      const scopedEnvirons = getScopedEnvirons(state, scope, activePlanets);
      if (scopedEnvirons.length === 0) {
        return { ok: true, state };
      }
      const updatedEnvirons: Record<EnvironId, GalacticEnvironState> = { ...state.environs };
      for (const env of scopedEnvirons) {
        const currentFlags: GalacticMissionPhaseFlags = env.missionPhaseFlags ?? {
          blockEnemySearch: false,
          blockCreatures: false,
          blockBonusDraws: false,
          extraBonusDraws: 0,
        };
        let nextFlags: GalacticMissionPhaseFlags = currentFlags;
        switch (effect.flag) {
          case "block_enemy_search":
            nextFlags = { ...currentFlags, blockEnemySearch: Boolean(effect.value) };
            break;
          case "block_creatures":
            nextFlags = { ...currentFlags, blockCreatures: Boolean(effect.value) };
            break;
          case "block_bonus_draws":
            nextFlags = { ...currentFlags, blockBonusDraws: Boolean(effect.value) };
            break;
          case "grant_extra_bonus_draw":
            nextFlags = {
              ...currentFlags,
              extraBonusDraws:
                currentFlags.extraBonusDraws + (typeof effect.value === "number" ? effect.value : 1),
            };
            break;
        }
        updatedEnvirons[env.id] = { ...env, missionPhaseFlags: nextFlags };
      }
      return { ok: true, state: { ...state, environs: updatedEnvirons } };
    }

    case "set_intel_objective": {
      const alreadyAchieved = state.intelObjectiveAchievedByRole?.[actorRole] === true;
      return {
        ok: true,
        state: {
          ...state,
          intelObjectiveAchievedByRole: {
            hegemony: state.intelObjectiveAchievedByRole?.hegemony ?? false,
            insurgent: state.intelObjectiveAchievedByRole?.insurgent ?? false,
            [actorRole]: true,
          },
          intelMissionVpByRole: alreadyAchieved
            ? state.intelMissionVpByRole
            : {
                ...state.intelMissionVpByRole,
                [actorRole]: (state.intelMissionVpByRole[actorRole] ?? 0) + 1,
              },
        },
      };
    }

    case "recruit_operative": {
      const reserves = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = state.operatives[oid]!;
          return op.role === actorRole && op.lane === "reserve";
        });
      if (reserves.length === 0 || effect.count <= 0) {
        return { ok: true, state };
      }

      const firstValidEnvironOnPlanet = (pid: PlanetId): EnvironId | null => {
        const planet = Object.hasOwn(state.planets, pid) ? state.planets[pid] : undefined;
        if (planet === undefined || planet.politicalState !== "active") {
          return null;
        }
        return (
          [...planet.environIds]
            .sort(compareOrdinal)
            .find((eid) => Object.hasOwn(state.environs, eid) && !state.environs[eid]!.devastated) ??
          null
        );
      };

      let deployPlanetId: PlanetId | null = null;
      let deployEnvironId: EnvironId | null = null;

      if (scope?.environId !== undefined && Object.hasOwn(state.environs, scope.environId)) {
        const env = state.environs[scope.environId]!;
        const planet = Object.hasOwn(state.planets, env.planetId) ? state.planets[env.planetId] : undefined;
        if (!env.devastated && planet !== undefined && planet.politicalState === "active") {
          deployPlanetId = env.planetId;
          deployEnvironId = env.id;
        }
      }
      if (deployEnvironId === null && scopedPlanetId !== undefined) {
        const eid = firstValidEnvironOnPlanet(scopedPlanetId);
        if (eid !== null) {
          deployPlanetId = scopedPlanetId;
          deployEnvironId = eid;
        }
      }
      if (
        deployEnvironId === null &&
        actorRole === "insurgent" &&
        !state.hq.destroyed &&
        state.hq.locationEnvironId !== null &&
        Object.hasOwn(state.environs, state.hq.locationEnvironId)
      ) {
        const hqEnv = state.environs[state.hq.locationEnvironId]!;
        const hqPlanet = Object.hasOwn(state.planets, hqEnv.planetId)
          ? state.planets[hqEnv.planetId]
          : undefined;
        if (!hqEnv.devastated && hqPlanet !== undefined && hqPlanet.politicalState === "active") {
          deployPlanetId = hqEnv.planetId;
          deployEnvironId = hqEnv.id;
        }
      }
      if (deployEnvironId === null) {
        const sortedPlanetIds = Object.keys(state.planets).sort(compareOrdinal);
        const controlledPlanetIds = sortedPlanetIds.filter(
          (pid) => state.planets[pid]!.actualController === actorRole,
        );
        for (const pid of [...controlledPlanetIds, ...sortedPlanetIds]) {
          const eid = firstValidEnvironOnPlanet(pid);
          if (eid !== null) {
            deployPlanetId = pid;
            deployEnvironId = eid;
            break;
          }
        }
      }
      if (deployPlanetId === null || deployEnvironId === null) {
        return { ok: true, state };
      }

      const inheritDetected = Object.values(state.operatives).some(
        (op) =>
          op.role === actorRole &&
          op.lane === "mission_stack" &&
          op.environId === deployEnvironId &&
          op.detected,
      );
      let nextRng = state.rng;
      const pool = [...reserves];
      const updatedOps = { ...state.operatives };
      for (let i = 0; i < effect.count && pool.length > 0; i += 1) {
        const draw = nextIntRouted(nextRng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "galactic_deck" });
        nextRng = draw.next;
        const [oid] = pool.splice(draw.value, 1);
        const op = updatedOps[oid!]!;
        updatedOps[oid!] = {
          ...op,
          lane: "mission_stack",
          planetId: deployPlanetId,
          environId: deployEnvironId,
          detected: inheritDetected,
        };
      }
      return { ok: true, state: { ...state, rng: nextRng, operatives: updatedOps } };
    }

    case "capture_mission_group": {
      const rawIds =
        scope?.missionGroupOperativeIds !== undefined
          ? [...new Set(scope.missionGroupOperativeIds)]
          : scope?.actorOperativeId !== undefined
            ? [scope.actorOperativeId]
            : Object.keys(state.operatives).filter((oid) => {
                const op = state.operatives[oid]!;
                return (
                  op.role === actorRole &&
                  op.lane === "mission_stack" &&
                  matchesLocationScope(op, scope)
                );
              });
      const candidates = rawIds
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
          return op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op);
        });
      if (candidates.length === 0) {
        return { ok: true, state };
      }

      const captorRole = oppositeRole(actorRole);
      const sortedOpIds = Object.keys(state.operatives).sort(compareOrdinal);
      const updatedOps = { ...state.operatives };
      let changed = false;

      for (const oid of candidates) {
        const op = updatedOps[oid]!;
        if (effect.requireEnemyPresenceInEnviron) {
          if (op.environId === null) {
            continue;
          }
          const hasEnemyUnit = Object.values(state.units).some(
            (u) => u.status === "on_map" && u.role === captorRole && u.environId === op.environId,
          );
          const hasEnemyOp = Object.values(state.operatives).some(
            (other) =>
              other.role === captorRole &&
              isOperativeActiveDeployed(other) &&
              other.environId === op.environId,
          );
          if (!hasEnemyUnit && !hasEnemyOp) {
            continue;
          }
        }
        const guardId =
          op.environId !== null
            ? (sortedOpIds.find((otherId) => {
                const other = state.operatives[otherId]!;
                return (
                  other.role === captorRole &&
                  isOperativeActiveDeployed(other) &&
                  other.environId === op.environId
                );
              }) ?? null)
            : null;
        updatedOps[oid] = {
          ...op,
          lane: "prisoner",
          detected: false,
          guardedByOperativeId: guardId,
          disturbedThisTurn: false,
          suspendedQuestioningHealingPending: false,
        };
        changed = true;
      }
      if (!changed) {
        return { ok: true, state };
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      const nextPossessions = syncGalacticPossessionsOwnership(state, cleanedOps);
      return {
        ok: true,
        state: {
          ...state,
          operatives: cleanedOps,
          ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
          pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
        },
      };
    }

    case "subvert_enemy_units": {
      if (scope?.environId === undefined || !Object.hasOwn(state.environs, scope.environId)) {
        return { ok: true, state };
      }
      const env = state.environs[scope.environId]!;
      const envPlanet = Object.hasOwn(state.planets, env.planetId) ? state.planets[env.planetId] : undefined;
      if (env.devastated || envPlanet === undefined || envPlanet.politicalState !== "active") {
        return { ok: true, state };
      }
      const enemyRole = oppositeRole(actorRole);
      const enemyUnitIds = Object.keys(state.units)
        .sort(compareOrdinal)
        .filter((uid) => {
          const u = state.units[uid]!;
          return u.status === "on_map" && u.role === enemyRole && u.environId === env.id;
        });
      const feasibleOptions: {
        readonly opt: (typeof effect.removeOptions)[number];
        readonly matching: readonly UnitId[];
        readonly matchingSet: ReadonlySet<UnitId>;
      }[] = [];
      for (const opt of effect.removeOptions) {
        const matching = enemyUnitIds.filter((uid) => {
          const tplId = state.units[uid]!.templateId;
          const tpl = Object.hasOwn(state.unitTemplates, tplId) ? state.unitTemplates[tplId] : undefined;
          return tpl !== undefined && inferUnitCategory(tpl) === opt.unitCategory;
        });
        if (matching.length >= opt.count) {
          feasibleOptions.push({ opt, matching, matchingSet: new Set(matching) });
        }
      }
      if (feasibleOptions.length === 0) {
        return { ok: true, state };
      }

      const unitGroups = resolveUnitGroupSelections(scope);
      const forcedOption =
        feasibleOptions.length === 1 &&
        feasibleOptions[0]!.matching.length === feasibleOptions[0]!.opt.count
          ? feasibleOptions[0]!
          : null;
      let nextRng = state.rng;
      let chosenUnitIds: readonly UnitId[];
      if (forcedOption !== null) {
        const currentGroup = unitGroups[cursors.unitGroupIndex];
        if (currentGroup !== undefined && scope?.promptEveryChoice !== true) {
          if (isExactIdGroupMatch(currentGroup, forcedOption.matchingSet)) {
            cursors.unitGroupIndex += 1;
          } else if (cursors.unmatchedForcedUnitGroup === null) {
            cursors.unmatchedForcedUnitGroup = {
              kind: "subvert_enemy_units",
              chooser: effect.chooser,
              chooserRole: resolveChooserRole(effect.chooser, actorRole),
              choiceIndex: cursors.unitGroupIndex,
              requiredCount: forcedOption.opt.count,
              feasibleOptionIds: forcedOption.matching,
              reason: `subvert_enemy_units (${effect.chooser}) #${cursors.unitGroupIndex} for event "${eventId}": the supplied chosenUnitIds do not match the forced selection.`,
            };
          }
        }
        chosenUnitIds = forcedOption.matching;
      } else {
        const currentIdx = cursors.unitGroupIndex;
        const selectedGroup = unitGroups[currentIdx];
        const chooserRole = resolveChooserRole(effect.chooser, actorRole);
        let resolvedSubvert: { readonly ids: readonly string[]; readonly rng: SeededRngState } | null =
          null;
        if (selectedGroup !== undefined) {
          const choiceIds = feasibleOptions.flatMap((fo) => fo.matching);
          for (const fo of feasibleOptions) {
            const attempt = resolveConcealedSelectionIds(
              state,
              nextRng,
              "subvert_enemy_units",
              chooserRole,
              fo.matching,
              fo.opt.count,
              selectedGroup,
              choiceIds,
            );
            if (attempt !== null) {
              resolvedSubvert = attempt;
              break;
            }
          }
        }
        if (resolvedSubvert === null) {
          const unionIds = new Set<UnitId>();
          for (const fo of feasibleOptions) {
            for (const uid of fo.matching) {
              unionIds.add(uid);
            }
          }
          const feasibleOptionIds = [...unionIds].sort(compareOrdinal);
          const allowedCounts = Array.from(
            new Set(feasibleOptions.map((fo) => fo.opt.count)),
          ).sort((a, b) => a - b);
          return {
            ok: false,
            missingChoice: {
              kind: "subvert_enemy_units",
              chooser: effect.chooser,
              chooserRole,
              choiceIndex: currentIdx,
              requiredCount: allowedCounts[0]!,
              ...(allowedCounts.length > 1 ? { allowedCounts: Object.freeze(allowedCounts) } : {}),
              feasibleOptionIds,
              reason: `subvert_enemy_units (${effect.chooser}) #${currentIdx} for event "${eventId}" requires an explicit legal chosenUnitIds selection from the ${chooserRole} seat.`,
            },
          };
        }
        cursors.unitGroupIndex += 1;
        nextRng = resolvedSubvert.rng;
        chosenUnitIds = resolvedSubvert.ids;
      }

      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      for (const uid of chosenUnitIds) {
        const u = updatedUnits[uid]!;
        const eliminated = eliminateGalacticUnitWithReveal(state, u);
        updatedUnits[uid] = eliminated.unit;
        eliminatedUnits.push(eliminated.disclosure);
      }

      const updatedPool = { ...state.unitPool };
      let nextUnitSeq = state.nextUnitSeq;
      const spawnTplId = Object.keys(state.unitTemplates)
        .sort(compareOrdinal)
        .find((tplId) => {
          const tpl = state.unitTemplates[tplId]!;
          const available = Object.hasOwn(updatedPool, tplId) ? updatedPool[tplId]! : 0;
          if (tpl.role !== actorRole || available <= 0) {
            return false;
          }
          if (inferUnitCategory(tpl) !== effect.spawnUnitCategory) {
            return false;
          }
          if (effect.matchEnvironType && tpl.recruitmentCategory !== "any") {
            if (tpl.recruitmentCategory === "urban" && env.environType !== "urban") {
              return false;
            }
            if (tpl.recruitmentCategory === "space") {
              return false;
            }
            if (tpl.recruitmentCategory === "wild" && env.environType === "urban") {
              return false;
            }
          }
          return true;
        });
      if (spawnTplId !== undefined) {
        let currentFriendlyCount = 0;
        for (const u of Object.values(updatedUnits)) {
          if (u.status === "on_map" && u.role === actorRole && u.environId === env.id) {
            currentFriendlyCount += 1;
          }
        }
        const shouldWithhold =
          env.size !== undefined &&
          currentFriendlyCount >= env.size &&
          effect.onOverStack === "withhold";
        updatedPool[spawnTplId] = updatedPool[spawnTplId]! - 1;
        const unitId = `gal-unit-${nextUnitSeq}`;
        nextUnitSeq += 1;
        updatedUnits[unitId] = {
          id: unitId,
          templateId: spawnTplId,
          role: actorRole,
          provinceId: shouldWithhold ? null : envPlanet.provinceId,
          planetId: shouldWithhold ? null : env.planetId,
          environId: shouldWithhold ? null : env.id,
          originEnvironId: env.id,
          status: shouldWithhold ? "withheld" : "on_map",
          revealed: true,
        };
      }

      const nextPlanets = recomputeGalacticPlanetsControl(
        state.planets,
        updatedUnits,
        state.ruleset,
        [env.planetId],
      );
      return {
        ok: true,
        state: {
          ...state,
          rng: nextRng,
          planets: nextPlanets,
          units: updatedUnits,
          unitPool: updatedPool,
          nextUnitSeq,
        },
      };
    }

    case "eliminate_enemy_units": {
      if (effect.targetScope === "environ" && scope?.environId === undefined) {
        return { ok: true, state };
      }
      const enemyRole = oppositeRole(actorRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      const candidates: UnitId[] = [];
      const affectedPlanetIds = new Set<PlanetId>();
      for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
        const unit = state.units[uid]!;
        if (unit.status !== "on_map" || unit.role !== enemyRole) {
          continue;
        }
        if (effect.targetScope === "environ") {
          if (unit.environId !== scope!.environId) {
            continue;
          }
        } else if (scopedPlanetId !== undefined && unit.planetId !== scopedPlanetId) {
          continue;
        }
        if (effect.staticMilitiaOnly === true) {
          const tpl = Object.hasOwn(state.unitTemplates, unit.templateId)
            ? state.unitTemplates[unit.templateId]
            : undefined;
          if (tpl === undefined || tpl.mobile === true || tpl.environCombat !== 1 || tpl.spaceCombat > 0) {
            continue;
          }
        }
        candidates.push(uid);
      }
      const requiredCount = Math.min(Math.max(0, Math.floor(effect.maxUnits)), candidates.length);
      if (requiredCount === 0) {
        return { ok: true, state };
      }

      let nextRng = state.rng;
      let chosenUnitIds: UnitId[];
      if (effect.chooser === "random") {
        const pool = [...candidates];
        chosenUnitIds = [];
        while (chosenUnitIds.length < requiredCount && pool.length > 0) {
          const draw = nextIntRouted(nextRng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "galactic_deck" });
          nextRng = draw.next;
          const [uid] = pool.splice(draw.value, 1);
          chosenUnitIds.push(uid!);
        }
      } else {
        const candidateSet = new Set(candidates);
        const unitGroups = resolveUnitGroupSelections(scope);
        if (candidates.length <= requiredCount) {
          const currentGroup = unitGroups[cursors.unitGroupIndex];
          if (currentGroup !== undefined && scope?.promptEveryChoice !== true) {
            if (isExactIdGroupMatch(currentGroup, candidateSet)) {
              cursors.unitGroupIndex += 1;
            } else if (cursors.unmatchedForcedUnitGroup === null) {
              cursors.unmatchedForcedUnitGroup = {
                kind: "eliminate_enemy_units",
                chooser: effect.chooser,
                chooserRole: resolveChooserRole(effect.chooser, actorRole),
                choiceIndex: cursors.unitGroupIndex,
                requiredCount,
                feasibleOptionIds: candidates,
                reason: `eliminate_enemy_units (${effect.chooser}) #${cursors.unitGroupIndex} for event "${eventId}": the supplied chosenUnitIds do not match the forced selection.`,
              };
            }
          }
          chosenUnitIds = candidates;
        } else {
          const currentIdx = cursors.unitGroupIndex;
          const selectedGroup = unitGroups[currentIdx];
          const chooserRole = resolveChooserRole(effect.chooser, actorRole);
          const resolvedElim = resolveConcealedSelectionIds(
            state,
            nextRng,
            "eliminate_enemy_units",
            chooserRole,
            candidates,
            requiredCount,
            selectedGroup,
          );
          if (resolvedElim === null) {
            return {
              ok: false,
              missingChoice: {
                kind: "eliminate_enemy_units",
                chooser: effect.chooser,
                chooserRole,
                choiceIndex: currentIdx,
                requiredCount,
                feasibleOptionIds: candidates,
                reason: `eliminate_enemy_units (${effect.chooser}) #${currentIdx} for event "${eventId}" requires an explicit legal chosenUnitIds selection from the ${chooserRole} seat.`,
              },
            };
          }
          cursors.unitGroupIndex += 1;
          nextRng = resolvedElim.rng;
          chosenUnitIds = [...resolvedElim.ids];
        }
      }

      for (const uid of chosenUnitIds) {
        const unit = updatedUnits[uid]!;
        if (unit.planetId !== null) {
          affectedPlanetIds.add(unit.planetId);
        }
        const eliminated = eliminateGalacticUnitWithReveal(state, unit);
        updatedUnits[uid] = eliminated.unit;
        eliminatedUnits.push(eliminated.disclosure);
      }
      const nextPlanets =
        affectedPlanetIds.size > 0
          ? recomputeGalacticPlanetsControl(state.planets, updatedUnits, state.ruleset, affectedPlanetIds)
          : state.planets;
      return { ok: true, state: { ...state, rng: nextRng, units: updatedUnits, planets: nextPlanets } };
    }

    case "reveal_enemy_military": {
      if (effect.scope === "environ" && scope?.environId === undefined) {
        return { ok: true, state };
      }
      const enemyRole = oppositeRole(actorRole);
      const updatedUnits: Record<UnitId, GalacticUnitState> = { ...state.units };
      for (const uid of Object.keys(state.units).sort(compareOrdinal)) {
        const unit = state.units[uid]!;
        if (unit.status !== "on_map" || unit.role !== enemyRole || unit.revealed) {
          continue;
        }
        if (effect.scope === "environ") {
          if (unit.environId !== scope!.environId) {
            continue;
          }
        } else if (scopedPlanetId !== undefined && unit.planetId !== scopedPlanetId) {
          continue;
        }
        updatedUnits[uid] = { ...unit, revealed: true, revealedUntilTurnEnd: true };
      }
      return { ok: true, state: { ...state, units: updatedUnits } };
    }

    case "free_prisoners": {
      if (scope?.environId === undefined) {
        return { ok: true, state };
      }
      const eligiblePrisoners = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = state.operatives[oid]!;
          return op.lane === "prisoner" && op.role === actorRole && op.environId === scope.environId;
        });
      const requiredCount = Math.min(
        Math.max(0, Math.floor(effect.maxCount)),
        eligiblePrisoners.length,
      );
      if (requiredCount === 0) {
        return { ok: true, state };
      }

      const eligibleSet = new Set(eligiblePrisoners);
      const operativeGroups = resolveOperativeGroupSelections(scope);
      let chosenPrisonerIds: readonly OperativeId[];
      if (eligiblePrisoners.length <= requiredCount) {
        const currentGroup = operativeGroups[cursors.operativeGroupIndex];
        if (currentGroup !== undefined && scope?.promptEveryChoice !== true) {
          if (isExactIdGroupMatch(currentGroup, eligibleSet)) {
            cursors.operativeGroupIndex += 1;
          } else if (cursors.unmatchedForcedOperativeGroup === null) {
            cursors.unmatchedForcedOperativeGroup = {
              kind: "free_prisoners",
              chooser: "phasing",
              chooserRole: actorRole,
              choiceIndex: cursors.operativeGroupIndex,
              requiredCount,
              feasibleOptionIds: eligiblePrisoners,
              reason: `free_prisoners #${cursors.operativeGroupIndex} for event "${eventId}" must select: ${eligiblePrisoners.join(", ")}.`,
            };
          }
        }
        chosenPrisonerIds = eligiblePrisoners;
      } else {
        const currentIdx = cursors.operativeGroupIndex;
        const selectedGroup = operativeGroups[currentIdx];
        if (
          selectedGroup === undefined ||
          selectedGroup.length !== requiredCount ||
          new Set(selectedGroup).size !== requiredCount ||
          !selectedGroup.every((oid) => eligibleSet.has(oid))
        ) {
          return {
            ok: false,
            missingChoice: {
              kind: "free_prisoners",
              chooser: "phasing",
              chooserRole: actorRole,
              choiceIndex: currentIdx,
              requiredCount,
              feasibleOptionIds: eligiblePrisoners,
              reason: `free_prisoners #${currentIdx} for event "${eventId}" requires ${requiredCount} explicit chosenOperativeIds among: ${eligiblePrisoners.join(", ")}.`,
            },
          };
        }
        cursors.operativeGroupIndex += 1;
        chosenPrisonerIds = [...selectedGroup];
      }

      const inheritDetected = Object.values(state.operatives).some(
        (o) =>
          o.role === actorRole &&
          o.lane === "mission_stack" &&
          o.environId === scope.environId &&
          o.detected,
      );
      const updatedOps = { ...state.operatives };
      for (const oid of chosenPrisonerIds) {
        const op = state.operatives[oid]!;
        updatedOps[oid] = {
          ...op,
          lane: "mission_stack",
          detected: inheritDetected,
          guardedByOperativeId: null,
          disturbedThisTurn: false,
          suspendedQuestioningHealingPending: false,
        };
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      return {
        ok: true,
        state: {
          ...state,
          operatives: cleanedOps,
          pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
        },
      };
    }

    case "heal_operatives": {
      // Strictly mirror shared interpreter `same_stack` semantics:
      // only heal wounded friendly operatives in the discovering operative's exact (role, environId, lane) stack.
      // Without a bound discoverer there is no stack to heal, so never guess one.
      const anchor =
        scope?.actorOperativeId !== undefined &&
        Object.hasOwn(state.operatives, scope.actorOperativeId)
          ? state.operatives[scope.actorOperativeId]
          : undefined;
      if (
        anchor === undefined ||
        anchor.environId === null ||
        (anchor.lane !== "military_stack" && anchor.lane !== "mission_stack")
      ) {
        return { ok: true, state };
      }

      const updatedOps = { ...state.operatives };
      for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
        const op = state.operatives[oid]!;
        if (
          op.role !== anchor.role ||
          op.environId !== anchor.environId ||
          op.lane !== anchor.lane ||
          op.wounds <= 0
        ) {
          continue;
        }
        const nextWounds =
          effect.amount === "all" ? 0 : Math.max(0, op.wounds - Math.max(0, effect.amount));
        updatedOps[oid] = { ...op, wounds: nextWounds };
      }
      return { ok: true, state: { ...state, operatives: updatedOps } };
    }

    case "wound_operative": {
      const updatedOps = { ...state.operatives };
      const activeIds = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = state.operatives[oid]!;
          return (
            op.lane !== "eliminated" &&
            op.lane !== "reserve" &&
            matchesLocationScope(op, scope)
          );
        });
      let pool: OperativeId[];
      if (effect.target === "active_actor") {
        // Mirrors the shared interpreter: without a bound actor there is nobody to wound.
        const actorId = scope?.actorOperativeId;
        const actorOp =
          actorId !== undefined && Object.hasOwn(state.operatives, actorId)
            ? state.operatives[actorId]
            : undefined;
        pool =
          actorOp !== undefined && actorOp.lane !== "eliminated" && actorOp.lane !== "reserve"
            ? [actorOp.id]
            : [];
      } else if (effect.target === "mission_group") {
        const groupIds =
          scope?.missionGroupOperativeIds ??
          (scope?.actorOperativeId !== undefined ? [scope.actorOperativeId] : []);
        pool = [...new Set(groupIds)]
          .filter((oid) => {
            const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
            return (
              op !== undefined &&
              op.role === actorRole &&
              op.lane !== "eliminated" &&
              op.lane !== "reserve"
            );
          })
          .sort(compareOrdinal);
      } else {
        pool =
          scope?.environId === undefined
            ? []
            : activeIds.filter(
                (oid) =>
                  state.operatives[oid]!.role === actorRole &&
                  state.operatives[oid]!.environId === scope.environId &&
                  state.operatives[oid]!.lane === "mission_stack",
              );
      }
      if (pool.length === 0) {
        return { ok: true, state };
      }

      let nextRng = state.rng;
      let targetId: OperativeId;
      if (effect.chooser === "random") {
        if (pool.length > 1) {
          const draw = nextIntRouted(nextRng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "galactic_deck" });
          nextRng = draw.next;
          targetId = pool[draw.value]!;
        } else {
          targetId = pool[0]!;
        }
      } else {
        const operativeGroups = resolveOperativeGroupSelections(scope);
        const poolSet = new Set(pool);
        if (pool.length === 1) {
          const currentGroup = operativeGroups[cursors.operativeGroupIndex];
          if (currentGroup !== undefined && scope?.promptEveryChoice !== true) {
            if (isExactIdGroupMatch(currentGroup, poolSet)) {
              cursors.operativeGroupIndex += 1;
            } else if (cursors.unmatchedForcedOperativeGroup === null) {
              cursors.unmatchedForcedOperativeGroup = {
                kind: "wound_operative",
                chooser: effect.chooser,
                chooserRole: resolveChooserRole(effect.chooser, actorRole),
                choiceIndex: cursors.operativeGroupIndex,
                requiredCount: 1,
                feasibleOptionIds: pool,
                reason: `wound_operative (${effect.chooser}) #${cursors.operativeGroupIndex} for event "${eventId}" must select: ${pool[0]}.`,
              };
            }
          }
          targetId = pool[0]!;
        } else {
          const currentIdx = cursors.operativeGroupIndex;
          const selectedGroup = operativeGroups[currentIdx];
          const chooserRole = resolveChooserRole(effect.chooser, actorRole);
          const resolvedWound = resolveConcealedSelectionIds(
            state,
            nextRng,
            "wound_operative",
            chooserRole,
            pool,
            1,
            selectedGroup,
          );
          if (resolvedWound === null) {
            return {
              ok: false,
              missingChoice: {
                kind: "wound_operative",
                chooser: effect.chooser,
                chooserRole,
                choiceIndex: currentIdx,
                requiredCount: 1,
                feasibleOptionIds: pool,
                reason: `wound_operative (${effect.chooser}) #${currentIdx} for event "${eventId}" requires 1 explicit chosenOperativeIds among: ${pool.join(", ")}.`,
              },
            };
          }
          cursors.operativeGroupIndex += 1;
          nextRng = resolvedWound.rng;
          targetId = resolvedWound.ids[0]!;
        }
      }

      const op = state.operatives[targetId]!;
      const nextWounds = op.wounds + Math.max(0, effect.wounds);
      const eliminated = nextWounds >= getEffectiveGalacticOperativeStat(op, "endurance");
      updatedOps[targetId] = {
        ...op,
        wounds: nextWounds,
        lane: eliminated ? "eliminated" : op.lane,
        planetId: eliminated ? null : op.planetId,
        environId: eliminated ? null : op.environId,
      };
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      const nextPossessions = syncGalacticPossessionsOwnership(state, cleanedOps);
      return {
        ok: true,
        state: {
          ...state,
          rng: nextRng,
          operatives: cleanedOps,
          ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
          pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
        },
      };
    }

    case "kill_operatives": {
      const updatedOps = { ...state.operatives };
      let nextRng = state.rng;
      let chosenOperativeIds: OperativeId[];

      if (effect.scope === "designated_target") {
        // No binding means no target: never widen to other operatives in scope.
        const targetId = scope?.designatedTargetOperativeId;
        const targetOp =
          targetId !== undefined && Object.hasOwn(state.operatives, targetId)
            ? state.operatives[targetId]
            : undefined;
        if (
          targetOp === undefined ||
          targetOp.lane === "eliminated" ||
          targetOp.lane === "reserve"
        ) {
          return { ok: true, state };
        }
        chosenOperativeIds = [targetOp.id];
      } else {
        const groupIds =
          scope?.missionGroupOperativeIds ??
          (scope?.actorOperativeId !== undefined ? [scope.actorOperativeId] : []);
        const candidateIds = [...new Set(groupIds)]
          .filter((oid) => {
            const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
            return (
              op !== undefined &&
              op.role === actorRole &&
              op.lane !== "eliminated" &&
              op.lane !== "reserve"
            );
          })
          .sort(compareOrdinal);
        const requiredCount =
          effect.count === "all"
            ? candidateIds.length
            : Math.min(Math.max(0, Math.floor(effect.count)), candidateIds.length);
        if (requiredCount === 0) {
          return { ok: true, state };
        }

        if (effect.chooser === "random") {
          const pool = [...candidateIds];
          chosenOperativeIds = [];
          while (chosenOperativeIds.length < requiredCount && pool.length > 0) {
            const draw = nextIntRouted(nextRng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "galactic_deck" });
            nextRng = draw.next;
            const [oid] = pool.splice(draw.value, 1);
            chosenOperativeIds.push(oid!);
          }
        } else {
          const candidateSet = new Set(candidateIds);
          const operativeGroups = resolveOperativeGroupSelections(scope);
          if (candidateIds.length <= requiredCount) {
            const currentGroup = operativeGroups[cursors.operativeGroupIndex];
            if (currentGroup !== undefined && scope?.promptEveryChoice !== true) {
              if (isExactIdGroupMatch(currentGroup, candidateSet)) {
                cursors.operativeGroupIndex += 1;
              } else if (cursors.unmatchedForcedOperativeGroup === null) {
                cursors.unmatchedForcedOperativeGroup = {
                  kind: "kill_operatives",
                  chooser: effect.chooser,
                  chooserRole: resolveChooserRole(effect.chooser, actorRole),
                  choiceIndex: cursors.operativeGroupIndex,
                  requiredCount,
                  feasibleOptionIds: candidateIds,
                  reason: `kill_operatives (${effect.chooser}) #${cursors.operativeGroupIndex} for event "${eventId}" must select: ${candidateIds.join(", ")}.`,
                };
              }
            }
            chosenOperativeIds = candidateIds;
          } else {
            const currentIdx = cursors.operativeGroupIndex;
            const selectedGroup = operativeGroups[currentIdx];
            const chooserRole = resolveChooserRole(effect.chooser, actorRole);
            const resolvedKill = resolveConcealedSelectionIds(
              state,
              nextRng,
              "kill_operatives",
              chooserRole,
              candidateIds,
              requiredCount,
              selectedGroup,
            );
            if (resolvedKill === null) {
              return {
                ok: false,
                missingChoice: {
                  kind: "kill_operatives",
                  chooser: effect.chooser,
                  chooserRole,
                  choiceIndex: currentIdx,
                  requiredCount,
                  feasibleOptionIds: candidateIds,
                  reason: `kill_operatives (${effect.chooser}) #${currentIdx} for event "${eventId}" requires ${requiredCount} explicit chosenOperativeIds among: ${candidateIds.join(", ")}.`,
                },
              };
            }
            cursors.operativeGroupIndex += 1;
            nextRng = resolvedKill.rng;
            chosenOperativeIds = [...resolvedKill.ids];
          }
        }
      }

      for (const oid of chosenOperativeIds) {
        const op = updatedOps[oid]!;
        updatedOps[oid] = {
          ...op,
          lane: "eliminated",
          wounds: Math.max(op.wounds, getEffectiveGalacticOperativeStat(op, "endurance")),
          planetId: null,
          environId: null,
        };
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      const nextPossessions = syncGalacticPossessionsOwnership(state, cleanedOps);
      return {
        ok: true,
        state: {
          ...state,
          rng: nextRng,
          operatives: cleanedOps,
          ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
          pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
        },
      };
    }

    case "detect_operatives": {
      if (
        (effect.scope === "phasing_in_environ" || effect.scope === "enemy_in_environ") &&
        scope?.environId === undefined
      ) {
        return { ok: true, state };
      }
      const enemyRole = oppositeRole(actorRole);
      const missionGroupSet =
        effect.scope === "mission_group"
          ? new Set(
              scope?.missionGroupOperativeIds ??
                (scope?.actorOperativeId !== undefined ? [scope.actorOperativeId] : []),
            )
          : null;
      const updatedOps = { ...state.operatives };
      const touchedEnvirons = new Set<string>();
      for (const oid of Object.keys(state.operatives).sort(compareOrdinal)) {
        const op = state.operatives[oid]!;
        if (op.lane !== "mission_stack") {
          continue;
        }
        if (missionGroupSet !== null) {
          if (!missionGroupSet.has(oid)) {
            continue;
          }
        } else {
          const inScope =
            effect.scope === "enemy_on_planet"
              ? scopedPlanetId === undefined || op.planetId === scopedPlanetId
              : op.environId === scope!.environId;
          if (!inScope) {
            continue;
          }
        }
        const matchesRole =
          effect.scope === "enemy_in_environ" || effect.scope === "enemy_on_planet"
            ? op.role === enemyRole
            : effect.scope === "phasing_in_environ"
              ? op.role === actorRole
              : true;
        if (matchesRole) {
          if (!op.detected) {
            updatedOps[oid] = { ...op, detected: true };
          }
          if (op.environId !== null) {
            touchedEnvirons.add(`${op.environId}:${op.role}`);
          }
        }
      }
      if (touchedEnvirons.size > 0) {
        for (const oid of Object.keys(updatedOps).sort(compareOrdinal)) {
          const op = updatedOps[oid]!;
          if (
            op.lane === "mission_stack" &&
            !op.detected &&
            op.environId !== null &&
            touchedEnvirons.has(`${op.environId}:${op.role}`)
          ) {
            updatedOps[oid] = { ...op, detected: true };
          }
        }
      }
      return { ok: true, state: { ...state, operatives: updatedOps } };
    }

    case "disable_enemy_operative": {
      const enemyRole = oppositeRole(actorRole);
      const updatedOps = { ...state.operatives };
      const candidates = Object.keys(state.operatives)
        .sort(compareOrdinal)
        .filter((oid) => {
          const op = state.operatives[oid]!;
          const inLocation = effect.targetFilter.samePlanet
            ? scopedPlanetId === undefined || op.planetId === scopedPlanetId
            : scope?.environId !== undefined && op.environId === scope.environId;
          return (
            op.role === enemyRole &&
            op.lane !== "eliminated" &&
            op.lane !== "prisoner" &&
            op.lane !== "reserve" &&
            !op.disabled &&
            inLocation &&
            (!effect.targetFilter.detected || isGalacticOperativeDetectedForTargeting(op))
          );
        });
      const targetId: OperativeId | undefined =
        scope?.designatedTargetOperativeId !== undefined &&
        candidates.includes(scope.designatedTargetOperativeId)
          ? scope.designatedTargetOperativeId
          : candidates[0];
      if (targetId !== undefined) {
        updatedOps[targetId] = {
          ...state.operatives[targetId]!,
          disabled: true,
          disabledUntilPhaseEnd: true,
        };
      }
      return { ok: true, state: { ...state, operatives: updatedOps } };
    }

    case "modify_stat": {
      const targetIdSet = new Set<OperativeId>();
      if (scope?.actorOperativeId !== undefined) {
        const actorOp = Object.hasOwn(state.operatives, scope.actorOperativeId)
          ? state.operatives[scope.actorOperativeId]
          : undefined;
        if (actorOp !== undefined && isOperativeActiveDeployed(actorOp)) {
          targetIdSet.add(actorOp.id);
        }
        if (effect.appliesTo === "owner_force") {
          for (const oid of Object.keys(state.operatives)) {
            const op = state.operatives[oid]!;
            if (
              op.role === actorRole &&
              isOperativeActiveDeployed(op) &&
              matchesLocationScope(op, scope)
            ) {
              targetIdSet.add(oid);
            }
          }
        }
      } else if (scope?.missionGroupOperativeIds !== undefined) {
        for (const oid of scope.missionGroupOperativeIds) {
          const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
          if (op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op)) {
            targetIdSet.add(oid);
          }
        }
      } else {
        for (const oid of Object.keys(state.operatives)) {
          const op = state.operatives[oid]!;
          if (
            op.role === actorRole &&
            isOperativeActiveDeployed(op) &&
            matchesLocationScope(op, scope)
          ) {
            targetIdSet.add(oid);
          }
        }
      }

      const targetIds = [...targetIdSet].sort(compareOrdinal);
      if (targetIds.length === 0) {
        return { ok: true, state };
      }

      let resolvedStat: StatKey;
      if (effect.stat === "owner_choice") {
        const feasibleStats = OWNER_CHOICE_STATS.filter((candidateStat) =>
          effect.requireBasePositive !== true
            ? true
            : targetIds.some(
                (oid) => getBaseGalacticOperativeStat(state.operatives[oid]!, candidateStat) > 0,
              ),
        );
        if (feasibleStats.length === 0) {
          return { ok: true, state };
        }
        const statIndex = cursors.statIndex;
        const selectedStat = resolveStatSelections(scope)[statIndex];
        const missingStat: RequiredPlayerChoice = {
          kind: "modify_stat",
          chooser: "owner",
          chooserRole: actorRole,
          choiceIndex: statIndex,
          requiredCount: 1,
          feasibleOptionIds: feasibleStats,
          reason: `modify_stat (owner_choice) #${statIndex} for event "${eventId}" requires an explicit chosenStat among: ${feasibleStats.join(", ")}.`,
        };
        if (feasibleStats.length === 1) {
          resolvedStat = feasibleStats[0]!;
          if (selectedStat !== undefined && scope?.promptEveryChoice !== true) {
            if (selectedStat === resolvedStat) {
              cursors.statIndex += 1;
            } else {
              cursors.unmatchedForcedStat ??= missingStat;
            }
          }
        } else if (selectedStat !== undefined && feasibleStats.includes(selectedStat)) {
          cursors.statIndex += 1;
          resolvedStat = selectedStat;
        } else {
          return { ok: false, missingChoice: missingStat };
        }
      } else {
        resolvedStat = effect.stat;
      }

      const updatedOps = { ...state.operatives };
      let changed = false;
      let eliminatedAny = false;
      for (const oid of targetIds) {
        const op = state.operatives[oid]!;
        if (
          effect.requireBasePositive === true &&
          getBaseGalacticOperativeStat(op, resolvedStat) <= 0
        ) {
          continue;
        }
        const existing = op.activeStatModifiers ?? [];
        const modifier: GalacticActiveStatModifier = Object.freeze({
          id: `${eventId}:${state.turn}:${state.stage}:${resolvedStat}:${existing.length}`,
          sourceId: eventId,
          stat: resolvedStat,
          delta: effect.delta,
          duration: effect.duration,
          appliesTo: effect.appliesTo,
          ...(effect.duration === "until_next_same_segment"
            ? {
                expiresAtTurn: state.turn + 1,
                expiresAtStage: state.stage,
                expiresAtPhase: state.subPhase,
              }
            : {}),
          ...(effect.combatSide !== undefined ? { combatSide: effect.combatSide } : {}),
          ...(effect.combatModeFilter !== undefined
            ? { combatModeFilter: effect.combatModeFilter }
            : {}),
          ...(effect.searcherKinds !== undefined ? { searcherKinds: effect.searcherKinds } : {}),
          ...(effect.missionCodeFilter !== undefined
            ? { missionCodeFilter: effect.missionCodeFilter }
            : {}),
          ...(effect.stage !== undefined ? { stage: effect.stage } : {}),
          ...(effect.includeBoostableTraits !== undefined
            ? { includeBoostableTraits: effect.includeBoostableTraits }
            : {}),
        });
        const nextOp: GalacticOperativeState = {
          ...op,
          activeStatModifiers: [...existing, modifier],
        };
        if (
          resolvedStat === "endurance" &&
          nextOp.lane !== "eliminated" &&
          nextOp.lane !== "reserve" &&
          nextOp.wounds >= getEffectiveGalacticOperativeStat(nextOp, "endurance")
        ) {
          eliminatedAny = true;
          updatedOps[oid] = {
            ...nextOp,
            lane: "eliminated",
            planetId: null,
            environId: null,
          };
        } else {
          updatedOps[oid] = nextOp;
        }
        changed = true;
      }
      if (!changed) {
        return { ok: true, state };
      }
      if (!eliminatedAny) {
        return { ok: true, state: { ...state, operatives: updatedOps } };
      }
      const cleanedOps = clearDanglingQuestioningReferences(updatedOps);
      const nextPossessions = syncGalacticPossessionsOwnership(state, cleanedOps);
      const isEliminated = (oid: OperativeId): boolean =>
        !Object.hasOwn(cleanedOps, oid) || cleanedOps[oid]!.lane === "eliminated";
      return {
        ok: true,
        state: {
          ...state,
          operatives: cleanedOps,
          ...(nextPossessions !== undefined ? { possessions: nextPossessions } : {}),
          pendingQuestioningResolution: syncPendingQuestioningResolution(state, cleanedOps),
          pendingOrbitalStrike:
            state.pendingOrbitalStrike !== null &&
            isEliminated(state.pendingOrbitalStrike.operativeId)
              ? null
              : state.pendingOrbitalStrike,
          pendingResourceTheft:
            state.pendingResourceTheft !== null &&
            isEliminated(state.pendingResourceTheft.operativeId)
              ? null
              : state.pendingResourceTheft,
          pendingSpecialQuest:
            state.pendingSpecialQuest !== null &&
            isEliminated(state.pendingSpecialQuest.operativeId)
              ? null
              : state.pendingSpecialQuest,
        },
      };
    }

    case "abort_mission": {
      const operativeIds =
        scope?.missionGroupOperativeIds !== undefined
          ? new Set(scope.missionGroupOperativeIds)
          : scope?.actorOperativeId !== undefined
            ? new Set([scope.actorOperativeId])
            : undefined;
      return {
        ok: true,
        state: cancelMatchingGalacticMissions(state, effect.targetMissionCodes, {
          role: actorRole,
          ...(operativeIds !== undefined ? { operativeIds } : {}),
          ...(operativeIds === undefined && scope?.environId !== undefined
            ? { environId: scope.environId }
            : {}),
          ...(operativeIds === undefined &&
          scope?.environId === undefined &&
          scopedPlanetId !== undefined
            ? { planetId: scopedPlanetId }
            : {}),
        }),
      };
    }

    case "negate_mission": {
      if (scope?.environId === undefined || !Object.hasOwn(state.environs, scope.environId)) {
        return { ok: true, state };
      }
      const env = state.environs[scope.environId]!;
      if (env.devastated) {
        return { ok: true, state };
      }
      const currentFlags: GalacticMissionPhaseFlags = env.missionPhaseFlags ?? {
        blockEnemySearch: false,
        blockCreatures: false,
        blockBonusDraws: false,
        extraBonusDraws: 0,
      };
      const mergedCodes = Array.from(
        new Set<MissionCode>([...(currentFlags.negatedMissionCodes ?? []), ...effect.codes]),
      ).sort(compareOrdinal);
      const flaggedState: GalacticState = {
        ...state,
        environs: {
          ...state.environs,
          [env.id]: {
            ...env,
            missionPhaseFlags: {
              ...currentFlags,
              negatedMissionCodes: mergedCodes,
            },
          },
        },
      };
      return {
        ok: true,
        state: cancelMatchingGalacticMissions(flaggedState, effect.codes, {
          role: actorRole,
          matchAnyRole: true,
          environId: env.id,
        }),
      };
    }

    case "acquire_possession": {
      if (state.possessions === undefined) {
        return {
          ok: false,
          unsupportedEffect: {
            kind: "acquire_possession",
            reason:
              'Effect "acquire_possession" requires an initialized possessions inventory on GalacticState.',
          },
        };
      }
      const drawCount = Math.max(0, Math.floor(effect.count));
      if (drawCount === 0) {
        return { ok: true, state };
      }
      const deckItems = Object.values(state.possessions)
        .filter((p) => p.zone === "deck")
        .sort((a, b) => compareOrdinal(a.id, b.id));
      if (deckItems.length === 0) {
        return { ok: true, state };
      }

      const eligibleRecipients =
        scope?.missionGroupOperativeIds !== undefined && scope.missionGroupOperativeIds.length > 0
          ? [...new Set(scope.missionGroupOperativeIds)]
              .filter((oid) => {
                const op = Object.hasOwn(state.operatives, oid) ? state.operatives[oid] : undefined;
                return op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op);
              })
              .sort(compareOrdinal)
          : scope?.actorOperativeId !== undefined
            ? (() => {
                const op = Object.hasOwn(state.operatives, scope.actorOperativeId)
                  ? state.operatives[scope.actorOperativeId]
                  : undefined;
                return op !== undefined && op.role === actorRole && isOperativeActiveDeployed(op)
                  ? [op.id]
                  : [];
              })()
            : Object.keys(state.operatives)
                .filter((oid) => {
                  const op = state.operatives[oid]!;
                  return (
                    op.role === actorRole &&
                    isOperativeActiveDeployed(op) &&
                    matchesLocationScope(op, scope)
                  );
                })
                .sort(compareOrdinal);
      if (eligibleRecipients.length === 0) {
        return { ok: true, state };
      }

      const eligibleSet = new Set(eligibleRecipients);
      const operativeGroups = resolveOperativeGroupSelections(scope);
      const currentIdx = cursors.operativeGroupIndex;
      const currentSelection = operativeGroups[currentIdx];
      let recipientId: OperativeId;
      if (eligibleRecipients.length === 1) {
        if (currentSelection !== undefined && scope?.promptEveryChoice !== true) {
          if (isExactIdGroupMatch(currentSelection, eligibleSet)) {
            cursors.operativeGroupIndex += 1;
          } else if (cursors.unmatchedForcedOperativeGroup === null) {
            cursors.unmatchedForcedOperativeGroup = {
              kind: "acquire_possession",
              chooser: "phasing",
              chooserRole: actorRole,
              choiceIndex: currentIdx,
              requiredCount: 1,
              feasibleOptionIds: eligibleRecipients,
              reason: `acquire_possession #${currentIdx} for event "${eventId}" must select: ${eligibleRecipients.join(", ")}.`,
            };
          }
        }
        recipientId = eligibleRecipients[0]!;
      } else if (
        scope?.actorOperativeId !== undefined &&
        eligibleSet.has(scope.actorOperativeId) &&
        currentSelection === undefined &&
        scope.promptEveryChoice !== true
      ) {
        recipientId = scope.actorOperativeId;
      } else {
        if (
          currentSelection === undefined ||
          currentSelection.length !== 1 ||
          !eligibleSet.has(currentSelection[0]!)
        ) {
          return {
            ok: false,
            missingChoice: {
              kind: "acquire_possession",
              chooser: "phasing",
              chooserRole: actorRole,
              choiceIndex: currentIdx,
              requiredCount: 1,
              feasibleOptionIds: eligibleRecipients,
              reason: `acquire_possession #${currentIdx} for event "${eventId}" requires 1 explicit chosenOperativeIds among: ${eligibleRecipients.join(", ")}.`,
            },
          };
        }
        cursors.operativeGroupIndex += 1;
        recipientId = currentSelection[0]!;
      }

      let nextRng = state.rng;
      const pool = [...deckItems];
      const nextPossessions: Record<EntityId, GalacticPossessionState> = { ...state.possessions };
      const picks = Math.min(drawCount, pool.length);
      for (let i = 0; i < picks; i += 1) {
        const draw = nextIntRouted(nextRng, 0, pool.length - 1, { legacyStream: "deck", v3Domain: "galactic_deck" });
        nextRng = draw.next;
        const [picked] = pool.splice(draw.value, 1);
        if (picked === undefined) {
          break;
        }
        nextPossessions[picked.id] = {
          ...picked,
          zone: "owned",
          ownerOperativeId: recipientId,
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          rng: nextRng,
          possessions: nextPossessions,
        },
      };
    }

    case "lose_possession": {
      if (state.possessions === undefined) {
        return {
          ok: false,
          unsupportedEffect: {
            kind: "lose_possession",
            reason:
              'Effect "lose_possession" requires an initialized possessions inventory on GalacticState.',
          },
        };
      }
      const groupIds =
        scope?.missionGroupOperativeIds !== undefined && scope.missionGroupOperativeIds.length > 0
          ? [...new Set(scope.missionGroupOperativeIds)]
          : scope?.actorOperativeId !== undefined
            ? [scope.actorOperativeId]
            : Object.keys(state.operatives).filter((oid) => {
                const op = state.operatives[oid]!;
                return (
                  op.role === actorRole &&
                  isOperativeActiveDeployed(op) &&
                  matchesLocationScope(op, scope)
                );
              });
      const groupSet = new Set(groupIds);
      const ownedIds = Object.values(state.possessions)
        .filter(
          (p) =>
            p.zone === "owned" && p.ownerOperativeId !== null && groupSet.has(p.ownerOperativeId),
        )
        .map((p) => p.id)
        .sort(compareOrdinal);
      const requiredCount = Math.min(Math.max(0, Math.floor(effect.count)), ownedIds.length);
      if (requiredCount === 0) {
        return { ok: true, state };
      }

      let nextRng = state.rng;
      let chosenIds: readonly EntityId[];
      if (effect.chooser === "random") {
        const pool = [...ownedIds];
        const picked: EntityId[] = [];
        while (picked.length < requiredCount && pool.length > 0) {
          const draw = nextIntRouted(nextRng, 0, pool.length - 1, { legacyStream: "deck", v3Domain: "galactic_deck" });
          nextRng = draw.next;
          const [id] = pool.splice(draw.value, 1);
          picked.push(id!);
        }
        chosenIds = picked;
      } else {
        const ownedSet = new Set(ownedIds);
        const possessionIndex = cursors.possessionIndex;
        const explicitSelection = (scope?.chosenPossessionIds ?? []).slice(
          possessionIndex,
          possessionIndex + requiredCount,
        );
        if (ownedIds.length <= requiredCount) {
          if (explicitSelection.length > 0 && scope?.promptEveryChoice !== true) {
            if (isExactIdGroupMatch(explicitSelection, ownedSet)) {
              cursors.possessionIndex += requiredCount;
            } else if (cursors.unmatchedForcedPossession === null) {
              cursors.unmatchedForcedPossession = {
                kind: "lose_possession",
                chooser: effect.chooser,
                chooserRole: resolveChooserRole(effect.chooser, actorRole),
                choiceIndex: possessionIndex,
                requiredCount,
                feasibleOptionIds: ownedIds,
                reason: `lose_possession (${effect.chooser}) for event "${eventId}": the supplied chosenPossessionIds do not match the forced selection.`,
              };
            }
          }
          chosenIds = ownedIds;
        } else {
          const chooserRole = resolveChooserRole(effect.chooser, actorRole);
          const resolvedLoss = resolveConcealedSelectionIds(
            state,
            nextRng,
            "lose_possession",
            chooserRole,
            ownedIds,
            requiredCount,
            explicitSelection,
          );
          if (resolvedLoss === null) {
            return {
              ok: false,
              missingChoice: {
                kind: "lose_possession",
                chooser: effect.chooser,
                chooserRole,
                choiceIndex: possessionIndex,
                requiredCount,
                feasibleOptionIds: ownedIds,
                reason: `lose_possession (${effect.chooser}) for event "${eventId}" requires ${requiredCount} explicit chosenPossessionIds from the ${chooserRole} seat.`,
              },
            };
          }
          cursors.possessionIndex += requiredCount;
          nextRng = resolvedLoss.rng;
          chosenIds = resolvedLoss.ids;
        }
      }

      const nextZone = effect.disposal === "return_to_deck" ? "deck" : "removed";
      const nextPossessions: Record<EntityId, GalacticPossessionState> = { ...state.possessions };
      for (const pid of chosenIds) {
        const pos = nextPossessions[pid]!;
        nextPossessions[pid] = {
          ...pos,
          zone: nextZone,
          ownerOperativeId: null,
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          rng: nextRng,
          possessions: nextPossessions,
        },
      };
    }

    case "summon_sovereign": {
      const targetPlanets =
        scopedPlanetId !== undefined && Object.hasOwn(state.planets, scopedPlanetId)
          ? [state.planets[scopedPlanetId]!]
          : [];
      if (targetPlanets.length === 0) {
        return { ok: true, state };
      }
      const planet = targetPlanets[0]!;
      const sov = planet.sovereign;
      if (
        sov === undefined ||
        sov.activated === true ||
        !sov.alignmentEligibility.includes(actorRole) ||
        planet.politicalState === "destroyed"
      ) {
        return { ok: true, state };
      }
      let regionalControlledOrRebelliousCount = 0;
      for (const p of Object.values(state.planets)) {
        if (p.provinceId !== planet.provinceId || p.politicalState === "destroyed") continue;
        if (
          p.actualController === actorRole ||
          (actorRole === "insurgent" && p.controlState === "rebellion")
        ) {
          regionalControlledOrRebelliousCount += 1;
        }
      }
      if (regionalControlledOrRebelliousCount < sov.activationThreshold) {
        return { ok: true, state };
      }
      const nextLoyalty = isGalacticPlanetLoyaltyLocked(planet)
        ? planet.loyalty
        : clampLoyalty(planet.loyalty + (actorRole === "insurgent" ? -1 : 1));
      const nextState = enforceGalacticCampRemovalForPlanets(
        {
          ...state,
          planets: {
            ...state.planets,
            [planet.id]: {
              ...planet,
              loyalty: nextLoyalty,
              sovereign: { ...sov, activated: true },
            },
          },
        },
        [planet.id],
      );
      appliedKinds.push("summon_sovereign");
      return { ok: true, state: nextState };
    }

    case "adjust_resource": {
      if (effect.currency !== "resources") {
        return {
          ok: false,
          unsupportedEffect: {
            kind: "adjust_resource",
            reason: `Currency "${effect.currency}" in event "${eventId}" is not supported on the Galactic resource treasury (use "resources").`,
          },
        };
      }
      const enemyRole: Role = actorRole === "insurgent" ? "hegemony" : "insurgent";
      const targetRole: Role =
        effect.target === "actor"
          ? actorRole
          : effect.target === "opponent"
            ? enemyRole
            : effect.target;
      const defaultCap = targetRole === "insurgent" ? 199 : 99;
      const cap =
        state.resourceCaps !== undefined && typeof state.resourceCaps[targetRole] === "number"
          ? state.resourceCaps[targetRole]
          : defaultCap;
      const currentAmount = state.resources[targetRole];
      const clamped = Math.max(0, Math.min(cap, currentAmount + effect.delta));
      appliedKinds.push("adjust_resource");
      return {
        ok: true,
        state: {
          ...state,
          resources: {
            ...state.resources,
            [targetRole]: clamped,
          },
        },
      };
    }

    case "open_atrocity_opportunity": {
      if (
        scopedPlanetId === undefined ||
        !Object.hasOwn(state.planets, scopedPlanetId) ||
        state.planets[scopedPlanetId]!.politicalState === "destroyed" ||
        !isAtrocityWindow(state) ||
        (state.atrocityOpportunity.active && !state.atrocityOpportunity.usedThisOpportunity)
      ) {
        return { ok: true, state };
      }
      const enemyRole: Role = actorRole === "insurgent" ? "hegemony" : "insurgent";
      const deciderRole: Role =
        effect.decider === "actor"
          ? actorRole
          : effect.decider === "opponent"
            ? enemyRole
            : effect.decider;
      const resolvedEnvironId =
        scope?.environId !== undefined &&
        Object.hasOwn(state.environs, scope.environId) &&
        state.environs[scope.environId]!.planetId === scopedPlanetId
          ? scope.environId
          : null;
      if (effect.scope === "environ" && resolvedEnvironId === null) {
        return { ok: true, state };
      }
      const environId = effect.scope === "planet" ? null : resolvedEnvironId;
      const opened = openAtrocityOpportunity(state, {
        triggerRole: actorRole,
        deciderRole,
        planetId: scopedPlanetId,
        environId,
      });
      return { ok: true, state: opened.state };
    }

    default:
      return {
        ok: false,
        unsupportedEffect: {
          kind: effect.kind,
          reason: `Effect "${effect.kind}" in event "${eventId}" is not supported by the Galactic effect interpreter.`,
        },
      };
  }
}

function applyGalacticEffectList(
  state: GalacticState,
  effects: readonly Effect[],
  eventId: EntityId,
  targetPhase: string,
  appliedKinds: Effect["kind"][],
  eliminatedUnits: EliminatedUnitDisclosure[],
  scope: EffectExecutionScope | undefined,
  cursors: EffectSelectionCursors,
): InternalEffectStepResult {
  let current = state;
  for (const effect of effects) {
    const step = applySingleGalacticEffect(
      current,
      effect,
      eventId,
      targetPhase,
      appliedKinds,
      eliminatedUnits,
      scope,
      cursors,
    );
    if (!step.ok) {
      if ("missingChoice" in step && step.missingChoice.seatVisibleOptionIds === undefined) {
        return {
          ok: false,
          missingChoice: attachExecutionPointChoiceVisibility(current, step.missingChoice),
        };
      }
      return step;
    }
    current = step.state;
  }
  return { ok: true, state: current };
}

function runGalacticEffectList(
  state: GalacticState,
  effects: readonly Effect[],
  eventId: EntityId,
  targetPhase: string,
  scope?: EffectExecutionScope,
): InternalEffectListResult {
  const syncedState = expireGalacticOperativeStatModifiers(state);
  const appliedKinds: Effect["kind"][] = [];
  const eliminatedUnits: EliminatedUnitDisclosure[] = [];
  const cursors: EffectSelectionCursors = {
    optionIndex: 0,
    unitGroupIndex: 0,
    operativeGroupIndex: 0,
    statIndex: 0,
    possessionIndex: 0,
    unmatchedForcedOption: null,
    unmatchedForcedUnitGroup: null,
    unmatchedForcedOperativeGroup: null,
    unmatchedForcedStat: null,
    unmatchedForcedPossession: null,
  };
  const boundBaseControllers: Record<PlanetId, Role | "neither"> = {};
  if (scope?.boundBaseControllersByPlanetId === undefined) {
    for (const [pid, planet] of Object.entries(syncedState.planets)) {
      boundBaseControllers[pid] = planet.actualController;
    }
  }
  const boundScope: EffectExecutionScope = {
    ...scope,
    boundBaseControllersByPlanetId:
      scope?.boundBaseControllersByPlanetId ?? boundBaseControllers,
  };
  const res = applyGalacticEffectList(
    syncedState,
    effects,
    eventId,
    targetPhase,
    appliedKinds,
    eliminatedUnits,
    boundScope,
    cursors,
  );
  if (!res.ok) {
    return res;
  }
  const optionSelections = resolveChoiceSelections(scope);
  if (cursors.optionIndex < optionSelections.length && cursors.unmatchedForcedOption !== null) {
    return {
      ok: false,
      missingChoice:
        cursors.unmatchedForcedOption.seatVisibleOptionIds !== undefined
          ? cursors.unmatchedForcedOption
          : attachExecutionPointChoiceVisibility(res.state, cursors.unmatchedForcedOption),
    };
  }
  const unitGroups = resolveUnitGroupSelections(scope);
  if (cursors.unitGroupIndex < unitGroups.length && cursors.unmatchedForcedUnitGroup !== null) {
    return {
      ok: false,
      missingChoice:
        cursors.unmatchedForcedUnitGroup.seatVisibleOptionIds !== undefined
          ? cursors.unmatchedForcedUnitGroup
          : attachExecutionPointChoiceVisibility(res.state, cursors.unmatchedForcedUnitGroup),
    };
  }
  const operativeGroups = resolveOperativeGroupSelections(scope);
  if (
    cursors.operativeGroupIndex < operativeGroups.length &&
    cursors.unmatchedForcedOperativeGroup !== null
  ) {
    return {
      ok: false,
      missingChoice:
        cursors.unmatchedForcedOperativeGroup.seatVisibleOptionIds !== undefined
          ? cursors.unmatchedForcedOperativeGroup
          : attachExecutionPointChoiceVisibility(res.state, cursors.unmatchedForcedOperativeGroup),
    };
  }
  if (
    cursors.statIndex < resolveStatSelections(scope).length &&
    cursors.unmatchedForcedStat !== null
  ) {
    return {
      ok: false,
      missingChoice:
        cursors.unmatchedForcedStat.seatVisibleOptionIds !== undefined
          ? cursors.unmatchedForcedStat
          : attachExecutionPointChoiceVisibility(res.state, cursors.unmatchedForcedStat),
    };
  }
  if (
    cursors.possessionIndex < (scope?.chosenPossessionIds ?? []).length &&
    cursors.unmatchedForcedPossession !== null
  ) {
    return {
      ok: false,
      missingChoice:
        cursors.unmatchedForcedPossession.seatVisibleOptionIds !== undefined
          ? cursors.unmatchedForcedPossession
          : attachExecutionPointChoiceVisibility(res.state, cursors.unmatchedForcedPossession),
    };
  }
  return { ok: true, state: res.state, appliedEffectKinds: appliedKinds, eliminatedUnits };
}

/**
 * Executes a Galactic Event's declarative `Effect[]` list against `GalacticState`.
 */
export function executeGalacticEventEffects(
  state: GalacticState,
  def: GalacticEventDef,
  scope?: EffectExecutionScope,
): GalacticEffectExecutionResult {
  if (def.effects.length === 0) {
    return { state, appliedEffectKinds: [], eliminatedUnits: [] };
  }
  const unsupportedRoll = findUnsupportedEffectInRollTables(
    def.effects,
    state.possessions !== undefined,
  );
  if (unsupportedRoll !== null) {
    if (scope?.deferPlayerChoices === true) {
      return {
        state,
        appliedEffectKinds: [],
        eliminatedUnits: [],
        unsupportedEffect: unsupportedRoll,
      };
    }
    throw new Error(unsupportedRoll.reason);
  }
  const res = runGalacticEffectList(state, def.effects, def.id, def.targetPhase, scope);
  if (!res.ok) {
    if (scope?.deferPlayerChoices === true) {
      return {
        state,
        appliedEffectKinds: [],
        eliminatedUnits: [],
        ...("missingChoice" in res
          ? { pendingChoice: res.missingChoice }
          : { unsupportedEffect: res.unsupportedEffect }),
      };
    }
    throw new Error("missingChoice" in res ? res.missingChoice.reason : res.unsupportedEffect.reason);
  }
  return {
    state: res.state,
    appliedEffectKinds: res.appliedEffectKinds,
    eliminatedUnits: res.eliminatedUnits,
  };
}

/**
 * Checks whether an effect list requires explicit player option/unit/operative selections
 * by advancing state through preceding effects so feasibility reflects the execution point.
 */
export function findRequiredPlayerChoiceOptions(
  state: GalacticState,
  effects: readonly Effect[],
  scope?: EffectExecutionScope,
): RequiredPlayerChoice | null {
  if (effects.length === 0) {
    return null;
  }
  const res = runGalacticEffectList(state, effects, "<preflight>", "<preflight>", scope);
  return !res.ok && "missingChoice" in res ? res.missingChoice : null;
}

/**
 * Whether every effect a Planetary Secret could reach, on any branch, can be executed. Checked
 * before a reveal commits, because a committed reveal must always be able to finish.
 */
export function isPlanetarySecretExecutable(
  state: GalacticState,
  def: PlanetarySecretDef,
): boolean {
  return (
    findUnsupportedEffectInRollTables(def.effects, state.possessions !== undefined, true) === null
  );
}

/**
 * Executes a Planetary Secret's declarative `Effect[]` list scoped to its discovery planet.
 */
export function executePlanetarySecretEffects(
  state: GalacticState,
  def: PlanetarySecretDef,
  context: {
    readonly planetId: PlanetId;
    readonly environId?: EnvironId;
    readonly actorRole?: Role;
    readonly actorOperativeId?: OperativeId;
    readonly missionGroupOperativeIds?: readonly OperativeId[];
    readonly designatedTargetOperativeId?: OperativeId;
    readonly chosenOptionId?: string;
    readonly chosenOptionIds?: readonly string[];
    readonly chosenUnitIds?: readonly UnitId[];
    readonly chosenUnitIdGroups?: readonly (readonly UnitId[])[];
    readonly chosenOperativeIds?: readonly OperativeId[];
    readonly chosenOperativeIdGroups?: readonly (readonly OperativeId[])[];
    readonly chosenPossessionIds?: readonly EntityId[];
    readonly chosenStat?: StatKey;
    readonly chosenStats?: readonly StatKey[];
    readonly deferPlayerChoices?: boolean;
    readonly promptEveryChoice?: boolean;
  },
): GalacticEffectExecutionResult {
  if (def.effects.length === 0) {
    return { state, appliedEffectKinds: [], eliminatedUnits: [] };
  }
  const unsupportedRoll = findUnsupportedEffectInRollTables(
    def.effects,
    state.possessions !== undefined,
  );
  if (unsupportedRoll !== null) {
    if (context.deferPlayerChoices === true) {
      return {
        state,
        appliedEffectKinds: [],
        eliminatedUnits: [],
        unsupportedEffect: unsupportedRoll,
      };
    }
    throw new Error(unsupportedRoll.reason);
  }
  const scope: EffectExecutionScope = {
    planetId: context.planetId,
    actorRole: context.actorRole ?? "insurgent",
    ...(context.environId !== undefined ? { environId: context.environId } : {}),
    ...(context.actorOperativeId !== undefined
      ? { actorOperativeId: context.actorOperativeId }
      : {}),
    ...(context.missionGroupOperativeIds !== undefined
      ? { missionGroupOperativeIds: context.missionGroupOperativeIds }
      : {}),
    ...(context.designatedTargetOperativeId !== undefined
      ? { designatedTargetOperativeId: context.designatedTargetOperativeId }
      : {}),
    ...(context.chosenOptionId !== undefined ? { chosenOptionId: context.chosenOptionId } : {}),
    ...(context.chosenOptionIds !== undefined ? { chosenOptionIds: context.chosenOptionIds } : {}),
    ...(context.chosenUnitIds !== undefined ? { chosenUnitIds: context.chosenUnitIds } : {}),
    ...(context.chosenUnitIdGroups !== undefined
      ? { chosenUnitIdGroups: context.chosenUnitIdGroups }
      : {}),
    ...(context.chosenOperativeIds !== undefined
      ? { chosenOperativeIds: context.chosenOperativeIds }
      : {}),
    ...(context.chosenOperativeIdGroups !== undefined
      ? { chosenOperativeIdGroups: context.chosenOperativeIdGroups }
      : {}),
    ...(context.chosenPossessionIds !== undefined
      ? { chosenPossessionIds: context.chosenPossessionIds }
      : {}),
    ...(context.chosenStat !== undefined ? { chosenStat: context.chosenStat } : {}),
    ...(context.chosenStats !== undefined ? { chosenStats: context.chosenStats } : {}),
    ...(context.promptEveryChoice === true ? { promptEveryChoice: true } : {}),
    ...(context.deferPlayerChoices !== undefined
      ? { deferPlayerChoices: context.deferPlayerChoices }
      : {}),
  };
  const res = runGalacticEffectList(state, def.effects, def.id, def.revealTiming, scope);
  if (!res.ok) {
    if (context.deferPlayerChoices === true) {
      return {
        state,
        appliedEffectKinds: [],
        eliminatedUnits: [],
        ...("missingChoice" in res
          ? { pendingChoice: res.missingChoice }
          : { unsupportedEffect: res.unsupportedEffect }),
      };
    }
    throw new Error("missingChoice" in res ? res.missingChoice.reason : res.unsupportedEffect.reason);
  }
  return {
    state: res.state,
    appliedEffectKinds: res.appliedEffectKinds,
    eliminatedUnits: res.eliminatedUnits,
  };
}

const GALACTIC_TARGET_PHASE_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  resource_admin: "resource_administration",
  resource_administration: "resource_administration",
  galactic_events: "galactic_event",
  galactic_event: "galactic_event",
  interplanetary_move: "movement",
  movement_start: "movement",
  military_movement: "movement",
  movement: "movement",
  missions: "missions",
  mission: "missions",
  opposing_search: "opposing_search",
  opposing_search_start: "opposing_search",
  search: "opposing_search",
  strategic_assignment: "strategic_assignment",
  strategic_assignments: "strategic_assignment",
});

/**
 * Normalizes campaign-authored Galactic Event `targetPhase` aliases to canonical
 * Galactic stage/sub-phase identifiers.
 */
export function normalizeGalacticTargetPhase(phase: string): string {
  const trimmed = phase.trim();
  if (Object.hasOwn(GALACTIC_TARGET_PHASE_ALIASES, trimmed)) {
    return GALACTIC_TARGET_PHASE_ALIASES[trimmed]!;
  }
  return trimmed;
}

/**
 * Checks whether an active Galactic Event's `targetPhase` matches one of the active phase aliases.
 */
function doesEventTargetPhaseMatch(targetPhase: string, phases: readonly string[]): boolean {
  const normalizedTarget = normalizeGalacticTargetPhase(targetPhase);
  if (normalizedTarget === "any") {
    return true;
  }
  for (const phase of phases) {
    if (phase === targetPhase || normalizeGalacticTargetPhase(phase) === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Applies effects for all active (`until_game_turn_end` / `permanent`) Galactic Events
 * whose `targetPhase` matches any of `phases`.
 *
 * No-ops silently when no matching active events have nonempty `effects`.
 */
export function applyActiveGalacticEventsForPhase(
  state: GalacticState,
  phases: string | readonly string[],
  options?: GalacticEventSelectionMaps,
): GalacticStepResult {
  const phaseList = typeof phases === "string" ? [phases] : phases;
  const stagePrefix = `${state.turn}:${state.playerTurnOrdinal}:${state.stage}:`;
  const firedSet = new Set(
    (state.galacticEvents.firedEventKeysThisStage ?? []).filter((k) => k.startsWith(stagePrefix)),
  );
  let current = state;
  const beats: PresentationBeat[] = [];

  for (const active of state.galacticEvents.activeEvents) {
    const def = current.galacticEvents.catalog[active.eventId];
    if (def === undefined || def.effects.length === 0) {
      continue;
    }
    if (!doesEventTargetPhaseMatch(def.targetPhase, phaseList)) {
      continue;
    }
    const eventKey = makeGalacticStageEventKey(current, def.id);
    if (firedSet.has(eventKey)) {
      continue;
    }

    const scope = buildEventChoiceScope(def.id, options);
    const exec = executeGalacticEventEffects(current, def, scope);
    current = exec.state;
    firedSet.add(eventKey);
    current = {
      ...current,
      galacticEvents: {
        ...current.galacticEvents,
        firedEventKeysThisStage: [...firedSet],
      },
    };

    const beatRes = appendPresentationBeat(current, {
      kind: "galactic.event_effects_applied",
      actorRole: null,
      procedureRoot: "galactic.event_stage",
      summary: `Applied active Galactic Event "${def.name}" (${def.duration}) effects for phase "${phaseList[0]}".`,
      detail: {
        eventId: def.id,
        duration: def.duration,
        targetPhase: def.targetPhase,
        triggeredPhases: phaseList,
        appliedEffectKinds: exec.appliedEffectKinds,
        eliminatedUnits: exec.eliminatedUnits ?? [],
      },
      patches: [makePatch("galactic_event_active", [def.id])],
    });
    current = beatRes.state;
    beats.push(beatRes.beat);
  }

  return { state: current, beats };
}

// ============================================================================
// Per-Seat Galactic Event Choice Collection (Execution-Point Redacted)
// ============================================================================

export interface SeatRedactedGalacticEventPrompt {
  readonly eventId: EntityId;
  readonly chooserRole: Role;
  readonly choiceKind: RequiredPlayerChoice["kind"];
  readonly choiceIndex: number;
  readonly requiredCount: number;
  readonly allowedCounts?: readonly number[];
  /** Execution-point seat-visible options only; concealed opponent IDs are never exposed. */
  readonly options: readonly string[];
}

export interface GalacticEventChoiceSubmission {
  readonly chooserRole: Role;
  readonly selectedIds: readonly string[];
}

export interface GalacticEventChoiceSelections {
  readonly optionIds: readonly string[];
  readonly unitIdGroups: readonly (readonly UnitId[])[];
  readonly operativeIdGroups: readonly (readonly OperativeId[])[];
  readonly possessionIds: readonly EntityId[];
  readonly stats: readonly StatKey[];
}

export interface GalacticEventChoiceSession {
  readonly eventId: EntityId;
  readonly baseScope?: EffectExecutionScope;
  readonly rng: SeededRngState;
  readonly selections: GalacticEventChoiceSelections;
  readonly pendingChoice: RequiredPlayerChoice | null;
  readonly result: GalacticEffectExecutionResult | null;
}

const EMPTY_EVENT_CHOICE_SELECTIONS: GalacticEventChoiceSelections = Object.freeze({
  optionIds: Object.freeze([]),
  unitIdGroups: Object.freeze([]),
  operativeIdGroups: Object.freeze([]),
  possessionIds: Object.freeze([]),
  stats: Object.freeze([]),
});

function eventSelectionsToScope(
  selections: GalacticEventChoiceSelections,
  baseScope?: EffectExecutionScope,
): EffectExecutionScope {
  return {
    ...(baseScope ?? {}),
    ...(selections.optionIds.length > 0 ? { chosenOptionIds: selections.optionIds } : {}),
    ...(selections.unitIdGroups.length > 0 ? { chosenUnitIdGroups: selections.unitIdGroups } : {}),
    ...(selections.operativeIdGroups.length > 0
      ? { chosenOperativeIdGroups: selections.operativeIdGroups }
      : {}),
    ...(selections.possessionIds.length > 0
      ? { chosenPossessionIds: selections.possessionIds }
      : {}),
    ...(selections.stats.length > 0 ? { chosenStats: selections.stats } : {}),
    deferPlayerChoices: true,
    promptEveryChoice: true,
  };
}

function appendEventChoiceSelection(
  selections: GalacticEventChoiceSelections,
  kind: RequiredPlayerChoice["kind"],
  ids: readonly string[],
): GalacticEventChoiceSelections {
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

function stripSelectionFieldsFromScope(
  baseScope: EffectExecutionScope | undefined,
): EffectExecutionScope | undefined {
  if (baseScope === undefined) {
    return undefined;
  }
  const {
    chosenOptionId: _o1,
    chosenOptionIds: _o2,
    chosenUnitIds: _u1,
    chosenUnitIdGroups: _u2,
    chosenOperativeIds: _op1,
    chosenOperativeIdGroups: _op2,
    chosenPossessionIds: _p1,
    chosenStat: _s1,
    chosenStats: _s2,
    ...rest
  } = baseScope;
  return Object.keys(rest).length > 0 ? Object.freeze(rest) : undefined;
}

function extractInitialSelectionsFromScope(
  baseScope: EffectExecutionScope | undefined,
): GalacticEventChoiceSelections {
  if (baseScope === undefined) {
    return EMPTY_EVENT_CHOICE_SELECTIONS;
  }
  const optionIds = resolveChoiceSelections(baseScope);
  const unitIdGroups = resolveUnitGroupSelections(baseScope);
  const operativeIdGroups = resolveOperativeGroupSelections(baseScope);
  const possessionIds = baseScope.chosenPossessionIds ?? [];
  const stats = resolveStatSelections(baseScope);
  if (
    optionIds.length === 0 &&
    unitIdGroups.length === 0 &&
    operativeIdGroups.length === 0 &&
    possessionIds.length === 0 &&
    stats.length === 0
  ) {
    return EMPTY_EVENT_CHOICE_SELECTIONS;
  }
  return Object.freeze({
    optionIds: Object.freeze([...optionIds]),
    unitIdGroups: Object.freeze(unitIdGroups.map((g) => Object.freeze([...g]))),
    operativeIdGroups: Object.freeze(operativeIdGroups.map((g) => Object.freeze([...g]))),
    possessionIds: Object.freeze([...possessionIds]),
    stats: Object.freeze([...stats]),
  });
}

/**
 * Starts a per-seat choice-collection session for a Galactic Event, pausing at the first choice
 * with execution-point visibility already attached.
 */
export function beginGalacticEventChoiceSession(
  state: GalacticState,
  def: GalacticEventDef,
  baseScope?: EffectExecutionScope,
): GalacticEventChoiceSession {
  const initialSelections = extractInitialSelectionsFromScope(baseScope);
  const frozenBaseScope = stripSelectionFieldsFromScope(baseScope);
  const exec = executeGalacticEventEffects(
    state,
    def,
    eventSelectionsToScope(initialSelections, frozenBaseScope),
  );
  if (exec.pendingChoice !== undefined) {
    return Object.freeze({
      eventId: def.id,
      ...(frozenBaseScope !== undefined ? { baseScope: frozenBaseScope } : {}),
      rng: state.rng,
      selections: initialSelections,
      pendingChoice: exec.pendingChoice,
      result: null,
    });
  }
  return Object.freeze({
    eventId: def.id,
    ...(frozenBaseScope !== undefined ? { baseScope: frozenBaseScope } : {}),
    rng: exec.state.rng,
    selections: initialSelections,
    pendingChoice: null,
    result: exec,
  });
}

/**
 * Builds the seat-redacted prompt for the current pending Galactic Event choice, or `null` when
 * no further choice is needed.
 */
export function buildSeatGalacticEventPrompt(
  state: GalacticState,
  session: GalacticEventChoiceSession,
): SeatRedactedGalacticEventPrompt | null {
  if (session.pendingChoice === null) {
    return null;
  }
  const choice = session.pendingChoice;
  return Object.freeze({
    eventId: session.eventId,
    chooserRole: choice.chooserRole,
    choiceKind: choice.kind,
    choiceIndex: choice.choiceIndex,
    requiredCount: choice.requiredCount,
    ...(choice.allowedCounts !== undefined ? { allowedCounts: choice.allowedCounts } : {}),
    options: Object.freeze(getSeatVisibleChoiceOptions(state, choice)),
  });
}

/**
 * Validates and applies one seat-bound submission to an active Galactic Event choice session.
 * Rejects wrong-seat submissions and any attempt to name concealed opponent IDs.
 */
export function submitGalacticEventSeatChoice(
  state: GalacticState,
  def: GalacticEventDef,
  session: GalacticEventChoiceSession,
  submission: GalacticEventChoiceSubmission,
):
  | { readonly ok: true; readonly session: GalacticEventChoiceSession }
  | { readonly ok: false; readonly reason: string } {
  if (def.id !== session.eventId) {
    return {
      ok: false,
      reason: `Galactic Event "${def.id}" does not match active choice session "${session.eventId}".`,
    };
  }
  const choice = session.pendingChoice;
  if (choice === null) {
    return { ok: false, reason: "No pending Galactic Event choice requires a submission." };
  }
  if (submission.chooserRole !== choice.chooserRole) {
    return {
      ok: false,
      reason: "The pending Galactic Event choice belongs to the other seat.",
    };
  }
  const answer = submission.selectedIds;
  if (!isLegalSeatChoice(state, choice, answer)) {
    return {
      ok: false,
      reason: "The submitted selection does not satisfy the pending Galactic Event choice.",
    };
  }

  const nextSelections = appendEventChoiceSelection(session.selections, choice.kind, [...answer]);
  const nextExec = executeGalacticEventEffects(
    state,
    def,
    eventSelectionsToScope(nextSelections, session.baseScope),
  );
  if (
    nextExec.pendingChoice?.kind === choice.kind &&
    nextExec.pendingChoice.choiceIndex === choice.choiceIndex
  ) {
    return {
      ok: false,
      reason: "The submitted selection does not satisfy the pending Galactic Event choice.",
    };
  }
  if (nextExec.pendingChoice !== undefined) {
    return {
      ok: true,
      session: Object.freeze({
        eventId: def.id,
        ...(session.baseScope !== undefined ? { baseScope: session.baseScope } : {}),
        rng: state.rng,
        selections: nextSelections,
        pendingChoice: nextExec.pendingChoice,
        result: null,
      }),
    };
  }
  return {
    ok: true,
    session: Object.freeze({
      eventId: def.id,
      ...(session.baseScope !== undefined ? { baseScope: session.baseScope } : {}),
      rng: nextExec.state.rng,
      selections: nextSelections,
      pendingChoice: null,
      result: nextExec,
    }),
  };
}

/**
 * Extracts authoritative `GalacticEventSelectionMaps` (including multi-stat `chosenStatByEventId`
 * arrays) from a completed or partially completed per-seat choice session.
 */
export function extractGalacticEventSelectionMaps(
  session: GalacticEventChoiceSession,
): GalacticEventSelectionMaps {
  const { eventId, selections } = session;
  return {
    ...(selections.optionIds.length > 0
      ? {
          chosenOptionIdByEventId: {
            [eventId]:
              selections.optionIds.length === 1
                ? selections.optionIds[0]!
                : [...selections.optionIds],
          },
        }
      : {}),
    ...(selections.unitIdGroups.length > 0
      ? {
          chosenUnitIdsByEventId: {
            [eventId]:
              selections.unitIdGroups.length === 1
                ? [...selections.unitIdGroups[0]!]
                : selections.unitIdGroups.map((g) => [...g]),
          },
        }
      : {}),
    ...(selections.operativeIdGroups.length > 0
      ? {
          chosenOperativeIdsByEventId: {
            [eventId]:
              selections.operativeIdGroups.length === 1
                ? [...selections.operativeIdGroups[0]!]
                : selections.operativeIdGroups.map((g) => [...g]),
          },
        }
      : {}),
    ...(selections.possessionIds.length > 0
      ? {
          chosenPossessionIdsByEventId: {
            [eventId]: [...selections.possessionIds],
          },
        }
      : {}),
    ...(selections.stats.length > 0
      ? {
          chosenStatByEventId: {
            [eventId]:
              selections.stats.length === 1 ? selections.stats[0]! : [...selections.stats],
          },
        }
      : {}),
    promptEveryChoiceByEventId: {
      [eventId]: true,
    },
  };
}

/**
 * Collects all choices required by `def` by prompting only each choice's entitled seat with
 * execution-point redacted options, binding every submission to that seat's role.
 */
export function collectGalacticEventChoicesPerSeat(
  state: GalacticState,
  def: GalacticEventDef,
  deciderByRole: Readonly<
    Record<Role, (prompt: SeatRedactedGalacticEventPrompt) => readonly string[]>
  >,
  baseScope?: EffectExecutionScope,
  maxSteps = 32,
): {
  readonly state: GalacticState;
  readonly selections: GalacticEventSelectionMaps;
  readonly prompts: readonly SeatRedactedGalacticEventPrompt[];
  readonly result: GalacticEffectExecutionResult | null;
} {
  let session = beginGalacticEventChoiceSession(state, def, baseScope);
  const prompts: SeatRedactedGalacticEventPrompt[] = [];

  for (let step = 0; step < maxSteps && session.pendingChoice !== null; step += 1) {
    const prompt = buildSeatGalacticEventPrompt(state, session)!;
    prompts.push(prompt);
    const selectedIds = deciderByRole[prompt.chooserRole](prompt);
    const applied = submitGalacticEventSeatChoice(state, def, session, {
      chooserRole: prompt.chooserRole,
      selectedIds,
    });
    if (!applied.ok) {
      break;
    }
    session = applied.session;
  }

  return {
    state: session.result !== null ? session.result.state : state,
    selections: extractGalacticEventSelectionMaps(session),
    prompts,
    result: session.result,
  };
}
