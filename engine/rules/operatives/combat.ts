import type { CreatureDef, PossessionMode, SovereignDef, StatKey } from "../../core/campaign.js";
import { compareOrdinal } from "../../core/canonical.js";
import type { DecisionPrompt } from "../../core/decisions.js";
import type { OperativeCombatFrame } from "../../core/frames.js";
import type {
  CombatMode,
  CombatObjective,
  CreatureId,
  EntityId,
  EnvironId,
  OperativeId,
  PossessionId,
  Role,
  SpeciesId,
} from "../../core/ids.js";
import { nextIntRouted, rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, OperativeState } from "../../core/state.js";
import { evaluateOperativeTraits } from "../../core/trait-resolve.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import type { FrameHandler, ProfileProviderFn, RuleContext } from "../contracts.js";
import { evaluateCondition } from "../effects/conditions.js";
import {
  accumulateGroupBonusDrawDelta as sharedAccumulateGroupBonusDrawDelta,
  allocateId,
  appendDomainEvent,
  clearDanglingPrisonerGuards,
  findCharacterDef,
  findCreatureDef,
  findEnvironDef,
  findPossessionDef,
  findSpeciesDef,
  findUnitTemplateDef,
  getActualController,
  getEffectiveEndurance,
  getEffectiveOperativeStat,
  getOperativesInEnviron,
  getUnitsInEnviron,
  pruneMissionGroupsToActiveMembers,
  requireBoard,
} from "../effects/helpers.js";
import { executeEffects, expireModifiersForPhase } from "../effects/interpreter.js";
import {
  disposeOperativeEquipment,
  retireProvinceSubstitute,
} from "../possessions/disposal.js";
import {
  activatePossessionMode,
  canActivatePossessionMode,
  rollPerCombatBreakdowns,
} from "../possessions/activation.js";
import { operativeCombatPossessionModifier } from "../possessions/modifiers.js";
import type { ProvinceBoard, SovereignRuntimeState } from "../province/types.js";
import { isOperableOwnedPossession } from "../queries/possessions.js";
import { activationPhaseOf } from "../queries/province-phases.js";
import {
  applyShieldAndMode,
  clampOpcColumn,
  oppositeRole,
  scaleResidentCombat,
} from "../queries/tables.js";
import {
  differentialToOperativeColumnIndex,
  lookupBreakOffThresholds,
  lookupOperativeCrtCell,
  OPERATIVE_CRT_COLUMNS,
} from "../tables/operative-crt.js";
import { lookupSquadProfile } from "../tables/squad.js";
import {
  resolveUnitDependentSquadProfile,
  resolveVariants,
  type SquadGeneratorCandidate,
} from "../variants/index.js";

export interface OperativeCombatProfileResult {
  readonly attackerCombat: number;
  readonly activeDefenderCombat: number;
  readonly diff: number;
  readonly baseColumn: number;
  readonly finalColumn: number;
  readonly finalColumnLabel: string;
  readonly mode: CombatMode;
  readonly objective: CombatObjective;
  readonly attackerShieldReduction: number;
  readonly defenderShieldReduction: number;
  readonly breakActiveThreshold: number;
  readonly breakInactiveThreshold: number;
  readonly orderedShieldMath: string | null;
}

export interface CombatItemBonusSnapshot {
  readonly possessionId: PossessionId;
  readonly modeId: string;
  readonly side: "attacker" | "defender";
  readonly ownerOperativeId: OperativeId;
  readonly duration: "combat_round" | "combat";
  readonly expiresAfterRound: number | null;
  readonly ownerStatDeltas: Readonly<Partial<Record<StatKey, number>>>;
  readonly forceStatDeltas: Readonly<Partial<Record<StatKey, number>>>;
  readonly residentsScale: {
    readonly numerator: number;
    readonly denominator: number;
    readonly rounding: "up" | "down";
  } | null;
  readonly negateCreatureSurprise: boolean;
  readonly immuneToMentalCreatures: boolean;
}

export interface ValidatedCombatItemsResult {
  readonly ok: true;
  readonly resolvedModes: Readonly<Record<PossessionId, string>>;
  readonly snapshots: readonly CombatItemBonusSnapshot[];
}

export type ResolvedCombatParticipant =
  | {
      readonly kind: "operative";
      readonly id: OperativeId;
      readonly role: Role;
      readonly alive: boolean;
      readonly disabled: boolean;
      readonly combat: number;
      readonly endurance: number;
      readonly wounds: number;
      readonly intelligence: number;
      readonly leadership: number;
      readonly diplomacy: number;
      readonly navigation: number;
      readonly operative: OperativeState;
    }
  | {
      readonly kind: "sovereign";
      readonly id: EntityId;
      readonly role: Role;
      readonly alive: boolean;
      readonly disabled: false;
      readonly combat: number;
      readonly endurance: number;
      readonly wounds: number;
      readonly intelligence: number;
      readonly leadership: number;
      readonly diplomacy: number;
      readonly navigation: number;
      readonly sovereign: SovereignRuntimeState;
      readonly sovereignDef: SovereignDef;
    };

export { sharedAccumulateGroupBonusDrawDelta as accumulateGroupBonusDrawDelta };
const accumulateGroupBonusDrawDelta = sharedAccumulateGroupBonusDrawDelta;

function getProvinceSovereign(
  state: GameState,
  sovereignId: EntityId,
): SovereignRuntimeState | undefined {
  const board = state.board as ProvinceBoard | undefined;
  return board?.province?.sovereigns?.[sovereignId];
}

function findSovereignDef(context: RuleContext, sovereignId: EntityId): SovereignDef | undefined {
  return context.campaign.sovereigns?.find((s) => s.id === sovereignId);
}

/**
 * Resolves either an ordinary/substitute operative or a summoned Province sovereign
 * as a combat participant (`Math.max(0, combat - wounds)` for sovereigns).
 */
export function resolveCombatParticipant(
  state: GameState,
  participantId: EntityId,
  context: RuleContext,
  options?: {
    readonly combatSide?: "attacker" | "defender";
    readonly combatMode?: CombatMode;
  },
): ResolvedCombatParticipant | null {
  const board = requireBoard(state);
  const op = board.operatives[participantId];
  if (op !== undefined) {
    const charDef = findCharacterDef(context.campaign, op.characterDefId ?? op.id);
    const alive = op.lane !== "eliminated" && op.lane !== "prisoner" && op.lane !== "reserve";
    return {
      kind: "operative",
      id: op.id,
      role: op.role,
      alive,
      disabled: op.disabledThisPhase,
      combat:
        charDef !== undefined
          ? getEffectiveOperativeStat(op, charDef, "combat", options)
          : 0,
      endurance: charDef !== undefined ? getEffectiveEndurance(op, charDef) : 99,
      wounds: op.wounds,
      intelligence:
        charDef !== undefined
          ? getEffectiveOperativeStat(op, charDef, "intelligence", options)
          : 0,
      leadership:
        charDef !== undefined
          ? getEffectiveOperativeStat(op, charDef, "leadership", options)
          : 0,
      diplomacy:
        charDef !== undefined
          ? getEffectiveOperativeStat(op, charDef, "diplomacy", options)
          : 0,
      navigation:
        charDef !== undefined
          ? getEffectiveOperativeStat(op, charDef, "navigation", options)
          : 0,
      operative: op,
    };
  }

  if (board.province !== undefined) {
    const sov = getProvinceSovereign(state, participantId);
    const sovDef = findSovereignDef(context, participantId);
    if (sov !== undefined && sovDef !== undefined) {
      const role = sov.controller ?? sov.activeRole;
      const alive =
        role !== null &&
        (sov.status === "summoned" ||
          (sov.status === undefined && sov.activated && !sov.capturedOrRemoved && !sov.assassinated));
      const wounds = sov.wounds ?? 0;
      const baseCombat = sovDef.combat ?? 0;
      return {
        kind: "sovereign",
        id: sov.sovereignId,
        role: role ?? "insurgent",
        alive,
        disabled: false,
        combat: Math.max(0, baseCombat - wounds),
        endurance: sovDef.endurance ?? 1,
        wounds,
        intelligence: 0,
        leadership: sovDef.groundLeadership ?? 0,
        diplomacy: sovDef.diplomacy ?? 0,
        navigation: 0,
        sovereign: sov,
        sovereignDef: sovDef,
      };
    }
  }

  return null;
}

function updateProvinceSovereign(
  state: GameState,
  sovereignId: EntityId,
  patch: Partial<SovereignRuntimeState>,
): GameState {
  const board = requireBoard(state);
  if (board.province === undefined) return state;
  const pBoard = board as ProvinceBoard;
  const sov = pBoard.province.sovereigns[sovereignId];
  if (sov === undefined) return state;
  const nextBoard: ProvinceBoard = {
    ...pBoard,
    province: {
      ...pBoard.province,
      sovereigns: {
        ...pBoard.province.sovereigns,
        [sovereignId]: { ...sov, ...patch },
      },
    },
  };
  return {
    ...state,
    board: nextBoard as unknown as NonNullable<GameState["board"]>,
  };
}

/**
 * Marks either an operative (`actedThisTurn = true`) or a summoned sovereign
 * (`performedActiveActionThisTurn = true`) as having acted this turn.
 */
export function markParticipantActed(state: GameState, participantId: EntityId): GameState {
  const board = requireBoard(state);
  const op = board.operatives[participantId];
  if (op !== undefined) {
    if (op.actedThisTurn) return state;
    return {
      ...state,
      board: {
        ...board,
        operatives: {
          ...board.operatives,
          [op.id]: { ...op, actedThisTurn: true },
        },
      },
    };
  }
  if (board.province !== undefined) {
    const pBoard = board as ProvinceBoard;
    const sov = pBoard.province.sovereigns[participantId];
    if (sov !== undefined && !sov.performedActiveActionThisTurn) {
      return updateProvinceSovereign(state, participantId, {
        performedActiveActionThisTurn: true,
      });
    }
  }
  return state;
}

/**
 * Canonical Province active-defender normalization:
 * filters out eliminated/prisoner/disabled participants (operatives & summoned sovereigns),
 * preserves canonical order (operatives before sovereigns, each in defender-list order),
 * and falls back to the first eligible defender when `requestedActiveIds` has none.
 */
export function normalizeProvinceActiveDefenders(
  state: GameState,
  defenderIds: readonly EntityId[],
  requestedActiveIds: readonly EntityId[] | undefined,
  context: RuleContext,
): readonly EntityId[] {
  const eligible: EntityId[] = [];
  const seen = new Set<EntityId>();
  const isSovereign = new Set<EntityId>();
  for (const id of defenderIds) {
    if (seen.has(id)) continue;
    const part = resolveCombatParticipant(state, id, context);
    if (part !== null && part.alive && !part.disabled) {
      seen.add(id);
      eligible.push(id);
      if (part.kind === "sovereign") {
        isSovereign.add(id);
      }
    }
  }
  if (eligible.length === 0) return [];

  const canonicalize = (ids: readonly EntityId[]): readonly EntityId[] => {
    const ops = ids.filter((id) => !isSovereign.has(id));
    const sovs = ids.filter((id) => isSovereign.has(id));
    return [...ops, ...sovs];
  };

  const canonicalEligible = canonicalize(eligible);
  if (requestedActiveIds === undefined || requestedActiveIds.length === 0) {
    return [canonicalEligible[0]!];
  }
  const requestedSet = new Set(requestedActiveIds);
  const filtered = canonicalEligible.filter((id) => requestedSet.has(id));
  if (filtered.length === 0) {
    return [canonicalEligible[0]!];
  }
  return filtered;
}

/**
 * Exact BigInt resident combat scaling (floored at 1n).
 */
export function scaleResidentCombatBigInt(
  combat: bigint | number,
  numerator: bigint | number,
  denominator: bigint | number,
  rounding: "up" | "down",
): bigint {
  const c = BigInt(combat);
  const num = BigInt(numerator);
  const den = BigInt(denominator);
  if (den <= 0n) return c < 1n ? 1n : c;
  const prod = c * num;
  if (prod <= 0n) return 1n;
  const scaled = rounding === "up" ? (prod + den - 1n) / den : prod / den;
  return scaled < 1n ? 1n : scaled;
}

export function differentialToOperativeColumnIndexBigInt(diff: bigint): number {
  if (diff <= -7n) return 0;
  if (diff <= -4n) return 1;
  if (diff <= -2n) return 2;
  if (diff === -1n) return 3;
  if (diff === 0n) return 4;
  if (diff === 1n) return 5;
  if (diff <= 3n) return 6;
  if (diff <= 6n) return 7;
  if (diff <= 10n) return 8;
  return 9;
}

function clampBigIntToSafeNumber(value: bigint): number {
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  const minSafe = BigInt(Number.MIN_SAFE_INTEGER);
  if (value > maxSafe) return Number.MAX_SAFE_INTEGER;
  if (value < minSafe) return Number.MIN_SAFE_INTEGER;
  return Number(value);
}

/**
 * Resolves the maximum value of any of the 13 `StatKey`s across eligible active defenders,
 * including persisted modifiers, Province authored character traits, and active combat-item snapshots.
 */
export function resolveCreatureMaxGroupStat(
  state: GameState,
  activeDefenderIds: readonly EntityId[],
  stat: StatKey,
  context: RuleContext,
  options?: {
    readonly combatMode?: CombatMode;
    readonly snapshots?: readonly CombatItemBonusSnapshot[];
    readonly round?: number;
  },
): number {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined || context.ruleset?.config?.tier === "province";
  const round = options?.round ?? 1;
  const activeSnapshots = (options?.snapshots ?? []).filter(
    (s) =>
      s.side === "defender" &&
      (s.expiresAfterRound === null || s.expiresAfterRound >= round),
  );
  let forceBonus = 0;
  for (const snap of activeSnapshots) {
    forceBonus += snap.forceStatDeltas[stat] ?? 0;
  }

  let maxStat = 0;
  for (const id of activeDefenderIds) {
    const part = resolveCombatParticipant(state, id, context, {
      combatSide: "defender",
      ...(options?.combatMode !== undefined ? { combatMode: options.combatMode } : {}),
    });
    if (part === null || !part.alive || part.disabled) continue;

    let val = 0;
    if (part.kind === "operative") {
      const charDef = findCharacterDef(context.campaign, part.operative.characterDefId ?? part.id);
      if (charDef !== undefined) {
        val = getEffectiveOperativeStat(part.operative, charDef, stat, {
          combatSide: "defender",
          ...(options?.combatMode !== undefined ? { combatMode: options.combatMode } : {}),
        });
        if (isProvince && charDef.traits !== undefined && charDef.traits.length > 0) {
          const envDef =
            part.operative.environId !== null
              ? findEnvironDef(context.campaign, part.operative.environId)
              : undefined;
          const baseStat =
            stat === "combat"
              ? charDef.combat
              : stat === "endurance"
                ? charDef.endurance
                : stat === "intelligence"
                  ? charDef.intelligence
                  : stat === "leadership"
                    ? charDef.leadership
                    : stat === "diplomacy"
                      ? charDef.diplomacy
                      : stat === "navigation"
                        ? charDef.navigation
                        : 0;
          const deckNonEmpty = (state.actionDeck?.drawPile.length ?? 0) > 0 ||
            Object.values(board.possessions).some((p) => p.zone === "deck");
          const passiveTraits = evaluateOperativeTraits({
            participants: [
              {
                id: part.id,
                traits: charDef.traits,
                activeModifiers: part.operative.activeModifiers,
                baseStat,
              },
            ],
            tier: "province",
            trigger: "passive",
            stat,
            combatSide: "defender",
            ...(options?.combatMode !== undefined ? { combatMode: options.combatMode } : {}),
            role: part.role,
            ...(envDef !== undefined ? { environType: envDef.environType } : {}),
            possessionDeckNonempty: deckNonEmpty,
          });
          const combatTraits = evaluateOperativeTraits({
            participants: [
              {
                id: part.id,
                traits: charDef.traits,
                activeModifiers: part.operative.activeModifiers,
                baseStat,
              },
            ],
            tier: "province",
            trigger: "on_character_combat",
            stat,
            combatSide: "defender",
            ...(options?.combatMode !== undefined ? { combatMode: options.combatMode } : {}),
            role: part.role,
            ...(envDef !== undefined ? { environType: envDef.environType } : {}),
            possessionDeckNonempty: deckNonEmpty,
          });
          val += passiveTraits.delta + combatTraits.delta;
        }
      }
      for (const snap of activeSnapshots) {
        if (snap.ownerOperativeId === part.id) {
          val += snap.ownerStatDeltas[stat] ?? 0;
        }
      }
      val += forceBonus;
    } else {
      val =
        stat === "combat"
          ? part.combat
          : stat === "endurance"
            ? part.endurance
            : stat === "leadership"
              ? part.leadership
              : stat === "diplomacy"
                ? part.diplomacy
                : 0;
      val += forceBonus;
    }

    if (val > maxStat) maxStat = val;
  }

  return maxStat;
}

/**
 * Exact BigInt effective creature combat calculation with `0n`-floored signed `growth.strength`,
 * wound reduction, and 13-StatKey `strengthReducedByGroupStat`.
 */
export function computeEffectiveCreatureCombatBigInt(
  creature: CreatureDef,
  round: number,
  woundsTaken: number,
  activeDefenderIds: readonly EntityId[],
  state: GameState,
  context: RuleContext,
  options?: {
    readonly combatMode?: CombatMode;
    readonly snapshots?: readonly CombatItemBonusSnapshot[];
  },
): bigint {
  let combat = BigInt(creature.combat);

  if (creature.growth !== undefined && round >= creature.growth.fromRound) {
    const steps = BigInt(
      Math.floor((round - creature.growth.fromRound) / Math.max(1, creature.growth.everyRounds)) + 1,
    );
    combat += steps * BigInt(creature.growth.strength);
    if (combat < 0n) combat = 0n;
  }

  if (creature.woundsReduceStrength === true) {
    const ignored = creature.woundsIgnoredForStrength ?? 0;
    const effectiveWounds = BigInt(Math.max(0, woundsTaken - ignored));
    const delta = BigInt(creature.strengthDeltaPerWound ?? -1);
    combat += effectiveWounds * delta;
    if (combat < 0n) combat = 0n;
  }

  if (creature.strengthReducedByGroupStat !== undefined) {
    const maxStat = BigInt(
      resolveCreatureMaxGroupStat(state, activeDefenderIds, creature.strengthReducedByGroupStat, context, {
        ...options,
        round,
      }),
    );
    combat = combat > maxStat ? combat - maxStat : 0n;
  }

  return combat < 0n ? 0n : combat;
}

/**
 * 4-case defeated-unique creature encounter resolution for Province:
 * 1. Native creature eligible -> `{ kind: "creature", creatureId }`
 * 2. Defeated unique + `security_drones` fallback + opponent controls planet -> `{ kind: "security_drones", creatureId }`
 * 3. Defeated unique + no fallback -> `{ kind: "none", reason: "once_per_game_no_fallback" }`
 * 4. Defeated unique + `security_drones` fallback + planet not controlled by opponent -> `{ kind: "none", reason: "fallback_control_ineligible" }`
 */
export function resolveProvinceCreatureEncounter(
  state: GameState,
  creatureId: CreatureId,
  environId: EnvironId,
  actingRole: Role,
  context: RuleContext,
  fallback?: { readonly kind: "security_drones"; readonly creatureId: CreatureId } | { readonly kind: "none" } | null,
):
  | { readonly kind: "creature"; readonly creatureId: CreatureId }
  | { readonly kind: "security_drones"; readonly creatureId: CreatureId }
  | { readonly kind: "none"; readonly reason: "once_per_game_no_fallback" | "fallback_control_ineligible" | "creature_not_found" } {
  const board = requireBoard(state);
  const creatureDef = findCreatureDef(context.campaign, creatureId);
  if (creatureDef === undefined) {
    return { kind: "none", reason: "creature_not_found" };
  }
  if (creatureDef.oncePerGame !== true || !board.oncePerGameCreaturesUsed.includes(creatureId)) {
    return { kind: "creature", creatureId };
  }
  if (fallback === undefined || fallback === null || fallback.kind === "none") {
    return { kind: "none", reason: "once_per_game_no_fallback" };
  }
  const fallbackDef = findCreatureDef(context.campaign, fallback.creatureId);
  if (fallbackDef === undefined) {
    return { kind: "none", reason: "once_per_game_no_fallback" };
  }
  const env = board.environs[environId];
  const controller = env !== undefined ? getActualController(board, env.planetId) : "neither";
  if (controller !== oppositeRole(actingRole)) {
    return { kind: "none", reason: "fallback_control_ineligible" };
  }
  return { kind: "security_drones", creatureId: fallback.creatureId };
}

function buildCombatItemSnapshot(
  possessionId: PossessionId,
  mode: PossessionMode,
  side: "attacker" | "defender",
  ownerOperativeId: OperativeId,
  combatMode: CombatMode,
  round: number,
): CombatItemBonusSnapshot {
  const ownerStatDeltas: Partial<Record<StatKey, number>> = {};
  const forceStatDeltas: Partial<Record<StatKey, number>> = {};
  let residentsScale: CombatItemBonusSnapshot["residentsScale"] = null;
  let negateCreatureSurprise = false;
  let immuneToMentalCreatures = false;

  for (const eff of mode.effects) {
    if (eff.kind === "modify_stat") {
      if (eff.combatSide !== undefined && eff.combatSide !== "any" && eff.combatSide !== side) {
        continue;
      }
      if (
        eff.combatModeFilter !== undefined &&
        eff.combatModeFilter !== "any" &&
        eff.combatModeFilter !== combatMode
      ) {
        continue;
      }
      if (eff.stat === "owner_choice") continue;
      if (eff.appliesTo === "owner_force") {
        forceStatDeltas[eff.stat] = (forceStatDeltas[eff.stat] ?? 0) + eff.delta;
      } else {
        ownerStatDeltas[eff.stat] = (ownerStatDeltas[eff.stat] ?? 0) + eff.delta;
      }
    } else if (eff.kind === "scale_stat" && eff.target === "hostile_residents_combat") {
      residentsScale = {
        numerator: eff.numerator,
        denominator: eff.denominator,
        rounding: eff.rounding,
      };
    } else if (eff.kind === "override_rule_flag") {
      if (eff.flag === "negate_creature_surprise") negateCreatureSurprise = true;
      if (eff.flag === "immune_to_mental_creatures") immuneToMentalCreatures = true;
    }
  }

  const isSingleUse = mode.durability.kind === "single_use";
  return {
    possessionId,
    modeId: mode.id,
    side,
    ownerOperativeId,
    duration: isSingleUse ? "combat_round" : "combat",
    expiresAfterRound: isSingleUse ? round : null,
    ownerStatDeltas,
    forceStatDeltas,
    residentsScale,
    negateCreatureSurprise,
    immuneToMentalCreatures,
  };
}

/**
 * Shared validator & mode resolver for Operative Combat declared possessions (W3).
 * Enforces:
 * - Squad `opcombat.engage` rejects declared attacker items
 * - No duplicate items, no undeclared mode keys, no unknown modes, no cross-side items
 * - Omitted-key default: first eligible non-`single_use` mode, else first eligible `on_character_combat`/`passive` mode
 * - `mode.when` & `activationWindows` & `usesPerPhase` & operability check via `canActivatePossessionMode`
 * - Pre-disposal triggering-round bonus snapshot (`ownerStatDeltas`/`forceStatDeltas`)
 */
export function validateAndResolveCombatItemModes(
  state: GameState,
  params: {
    readonly source: OperativeCombatFrame["source"];
    readonly side: "attacker" | "defender";
    readonly environId: EnvironId;
    readonly participantIds: readonly EntityId[];
    readonly combatMode: CombatMode;
    readonly round: number;
    readonly declaredItemIds: readonly PossessionId[];
    readonly declaredItemModes?: Readonly<Record<string, string>>;
    readonly alreadyActivatedItemIds?: readonly PossessionId[];
  },
  context: RuleContext,
): ValidatedCombatItemsResult | { readonly ok: false; readonly reason: string } {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined;
  const declaredItemModes = params.declaredItemModes ?? {};

  if (params.source === "squad" && params.side === "attacker") {
    if (params.declaredItemIds.length > 0 || Object.keys(declaredItemModes).length > 0) {
      return { ok: false, reason: "Squad combat engagement cannot declare operative possessions." };
    }
    return { ok: true, resolvedModes: {}, snapshots: [] };
  }

  const seen = new Set<PossessionId>();
  const participantSet = new Set<EntityId>(params.participantIds);
  const alreadyActivated = new Set<PossessionId>(params.alreadyActivatedItemIds ?? []);

  for (const posId of params.declaredItemIds) {
    if (seen.has(posId)) {
      return { ok: false, reason: `Duplicate declared combat possession "${posId}".` };
    }
    seen.add(posId);
  }

  for (const modeKey of Object.keys(declaredItemModes)) {
    if (!seen.has(modeKey)) {
      return { ok: false, reason: `Mode specified for undeclared possession "${modeKey}".` };
    }
  }

  const currentPhaseRaw =
    isProvince ? activationPhaseOf(state.phase) : state.phase === "mission" ? "mission" : state.phase === "movement" || state.phase === "military_combat" ? "movement" : "search";
  const currentPhase: "movement" | "search" | "mission" =
    currentPhaseRaw === "none" ? "search" : currentPhaseRaw;

  const resolvedModes: Record<PossessionId, string> = {};
  const snapshots: CombatItemBonusSnapshot[] = [];

  for (const posId of params.declaredItemIds) {
    const pos = board.possessions[posId];
    if (pos === undefined || pos.ownerOperativeId === null) {
      return { ok: false, reason: `Possession "${posId}" is not owned.` };
    }
    if (isProvince ? !isOperableOwnedPossession(pos) : pos.zone !== "owned") {
      return { ok: false, reason: `Possession "${posId}" is not operable.` };
    }
    if (!participantSet.has(pos.ownerOperativeId)) {
      return { ok: false, reason: `Owner of "${posId}" is not participating on this side.` };
    }
    const owner = board.operatives[pos.ownerOperativeId];
    if (
      owner === undefined ||
      owner.disabledThisPhase ||
      owner.lane === "eliminated" ||
      owner.lane === "prisoner"
    ) {
      return { ok: false, reason: `Owner of "${posId}" is not active.` };
    }
    const def = findPossessionDef(context.campaign, posId);
    if (def === undefined) {
      return { ok: false, reason: `Possession definition "${posId}" not found.` };
    }

    const explicitModeId = declaredItemModes[posId];
    const checkForMode = (mode: PossessionMode) => {
      if (mode.trigger !== "on_character_combat" && mode.trigger !== "passive") {
        return { ok: false as const, reason: `Mode "${mode.id}" is not a combat mode.` };
      }
      if (alreadyActivated.has(posId)) {
        return { ok: true as const, mode };
      }
      return canActivatePossessionMode(state, posId, mode.id, {
        trigger: mode.trigger,
        activeTurnRole: state.activeTurnRole ?? owner.role,
        currentPhase,
        evalContext: {
          ruleContext: context,
          actorRole: owner.role,
          actorOperativeId: owner.id,
          environId: params.environId,
          combatMode: params.combatMode,
        },
      });
    };

    let chosenMode: PossessionMode | undefined;
    if (explicitModeId !== undefined) {
      const found = def.modes.find((m) => m.id === explicitModeId);
      if (found === undefined) {
        return { ok: false, reason: `Unknown mode "${explicitModeId}" on possession "${posId}".` };
      }
      const check = checkForMode(found);
      if (!check.ok) {
        return { ok: false, reason: check.reason };
      }
      chosenMode = found;
    } else {
      const combatModes = def.modes.filter(
        (m) => m.trigger === "on_character_combat" || m.trigger === "passive",
      );
      const nonSingleUse = combatModes.filter((m) => m.durability.kind !== "single_use");
      const singleUse = combatModes.filter((m) => m.durability.kind === "single_use");
      for (const cand of [...nonSingleUse, ...singleUse]) {
        if (checkForMode(cand).ok) {
          chosenMode = cand;
          break;
        }
      }
      if (chosenMode === undefined) {
        return { ok: false, reason: `No eligible combat mode on possession "${posId}".` };
      }
    }

    resolvedModes[posId] = chosenMode.id;
    snapshots.push(
      buildCombatItemSnapshot(
        posId,
        chosenMode,
        params.side,
        pos.ownerOperativeId,
        params.combatMode,
        params.round,
      ),
    );
  }

  return { ok: true, resolvedModes, snapshots };
}

/**
 * Re-checks survival of participants at round end after round-scoped endurance bonuses expire.
 */
export function recheckFrozenEnduranceSurvival(
  state: GameState,
  participantIds: readonly EntityId[],
  context: RuleContext,
  activeEnduranceDeltaByParticipant?: Readonly<Record<EntityId, number>>,
): { readonly state: GameState; readonly killedIds: readonly EntityId[] } {
  let nextState = state;
  const killedIds: EntityId[] = [];
  const isProvince = requireBoard(state).province !== undefined;

  for (const id of participantIds) {
    const part = resolveCombatParticipant(nextState, id, context);
    if (part === null || !part.alive) continue;
    const bonusEndurance = activeEnduranceDeltaByParticipant?.[id] ?? 0;
    const effectiveEndurance = part.endurance + bonusEndurance;
    if (part.wounds >= effectiveEndurance) {
      if (part.kind === "operative") {
        const disposed = disposeOperativeEquipment(nextState, part.id, "killed", context);
        nextState = disposed.state;
        const b2 = requireBoard(nextState);
        if (isProvince && b2.operatives[part.id]?.isSubstitute === true) {
          nextState = retireProvinceSubstitute(nextState, part.id);
        } else {
          nextState = clearDanglingPrisonerGuards({
            ...nextState,
            board: {
              ...b2,
              operatives: {
                ...b2.operatives,
                [part.id]: {
                  ...b2.operatives[part.id]!,
                  lane: "eliminated",
                  environId: null,
                  detected: false,
                  transportId: null,
                  guardedById: null,
                },
              },
            },
          });
        }
      } else {
        nextState = eliminateOrRemoveProvinceSovereign(nextState, part.id);
      }
      killedIds.push(id);
    }
  }

  return { state: nextState, killedIds };
}

function eliminateOrRemoveProvinceSovereign(state: GameState, sovereignId: EntityId): GameState {
  return updateProvinceSovereign(state, sovereignId, {
    status: "removed",
    activated: false,
    activeRole: null,
    controller: null,
    capturedOrRemoved: true,
    currentMilitaryUnitId: null,
    orbitalStackKind: null,
  });
}

/**
 * Pure post-casualty decision selector for Operative Combat continuation vs disabled resolution vs completion.
 */
export function selectPostCasualtyOperativeCombatDecision(
  state: GameState,
  frame: Pick<OperativeCombatFrame, "source" | "attackerIds" | "defenderIds" | "attackerRole" | "defenderRole" | "round">,
  context: RuleContext,
  options?: { readonly attackersEliminated?: boolean; readonly maxRounds?: number },
):
  | { readonly kind: "complete"; readonly reason: "attackers_eliminated" | "defenders_eliminated" | "max_rounds" }
  | { readonly kind: "resolve_disabled"; readonly targetId: OperativeId; readonly victorRole: Role }
  | { readonly kind: "next_round" } {
  const standingDefenders = frame.defenderIds.filter((id) => {
    const part = resolveCombatParticipant(state, id, context);
    return part !== null && part.alive;
  });
  if (options?.attackersEliminated === true) {
    return { kind: "complete", reason: "attackers_eliminated" };
  }
  if (standingDefenders.length === 0) {
    return { kind: "complete", reason: "defenders_eliminated" };
  }
  if (options?.maxRounds !== undefined && frame.round >= options.maxRounds) {
    return { kind: "complete", reason: "max_rounds" };
  }
  if (standingDefenders.length === 1) {
    const sole = resolveCombatParticipant(state, standingDefenders[0]!, context);
    if (sole !== null && sole.kind === "operative" && sole.disabled) {
      return {
        kind: "resolve_disabled",
        targetId: sole.id,
        victorRole: frame.attackerRole ?? oppositeRole(frame.defenderRole),
      };
    }
  }
  if (frame.source === "operatives") {
    const standingAttackers = frame.attackerIds.filter((id) => {
      const part = resolveCombatParticipant(state, id, context);
      return part !== null && part.alive;
    });
    if (standingAttackers.length === 0) {
      return { kind: "complete", reason: "attackers_eliminated" };
    }
    if (standingAttackers.length === 1) {
      const sole = resolveCombatParticipant(state, standingAttackers[0]!, context);
      if (sole !== null && sole.kind === "operative" && sole.disabled) {
        return {
          kind: "resolve_disabled",
          targetId: sole.id,
          victorRole: frame.defenderRole,
        };
      }
    }
  }
  return { kind: "next_round" };
}

/**
 * Computes effective creature combat & endurance accounting for growth, wounds,
 * and group stat reduction (declarative CreatureDef).
 */
export function computeCreatureEffectiveStats(
  creature: CreatureDef,
  round: number,
  woundsTaken: number,
  activeDefenderIds: readonly OperativeId[],
  state: GameState,
  context: RuleContext,
  options?: {
    readonly combatMode?: CombatMode;
    readonly snapshots?: readonly CombatItemBonusSnapshot[];
  },
): { readonly combat: number; readonly endurance: number } {
  const board = requireBoard(state);
  let endurance = creature.endurance;
  if (creature.growth !== undefined && round >= creature.growth.fromRound) {
    const steps =
      Math.floor((round - creature.growth.fromRound) / Math.max(1, creature.growth.everyRounds)) + 1;
    endurance += steps * creature.growth.endurance;
  }

  if (board.province !== undefined || context.ruleset?.config?.tier === "province") {
    const combatBig = computeEffectiveCreatureCombatBigInt(
      creature,
      round,
      woundsTaken,
      activeDefenderIds,
      state,
      context,
      options,
    );
    return { combat: clampBigIntToSafeNumber(combatBig), endurance };
  }

  let combat = creature.combat;
  if (creature.growth !== undefined && round >= creature.growth.fromRound) {
    const steps =
      Math.floor((round - creature.growth.fromRound) / Math.max(1, creature.growth.everyRounds)) + 1;
    combat += steps * creature.growth.strength;
  }

  if (creature.woundsReduceStrength === true) {
    const ignored = creature.woundsIgnoredForStrength ?? 0;
    const effectiveWounds = Math.max(0, woundsTaken - ignored);
    const delta = creature.strengthDeltaPerWound ?? -1;
    combat = Math.max(0, combat + effectiveWounds * delta);
  }

  if (creature.strengthReducedByGroupStat !== undefined) {
    let maxStat = 0;
    for (const id of activeDefenderIds) {
      const op = board.operatives[id];
      const charDef = findCharacterDef(context.campaign, id);
      if (op !== undefined && charDef !== undefined) {
        const val = getEffectiveOperativeStat(op, charDef, creature.strengthReducedByGroupStat);
        if (val > maxStat) maxStat = val;
      }
    }
    combat = Math.max(0, combat - maxStat);
  }

  return { combat, endurance };
}

function resolveCanonicalResidentsScale(
  snapshots: readonly CombatItemBonusSnapshot[],
  declaredItemIds: readonly PossessionId[],
  context: RuleContext,
): { readonly numerator: number; readonly denominator: number; readonly rounding: "up" | "down" } | null {
  const byId = new Map<PossessionId, CombatItemBonusSnapshot["residentsScale"]>();
  for (const snap of snapshots) {
    if (snap.residentsScale !== null) {
      byId.set(snap.possessionId, snap.residentsScale);
    }
  }
  const declaredSet = new Set<PossessionId>(declaredItemIds);
  let winner: CombatItemBonusSnapshot["residentsScale"] = null;
  for (const def of context.campaign.possessions.possessions) {
    const fromSnap = byId.get(def.id);
    if (fromSnap !== undefined && fromSnap !== null) {
      winner = fromSnap;
      continue;
    }
    if (byId.size === 0 && declaredSet.has(def.id)) {
      for (const m of def.modes) {
        if (m.trigger !== "on_character_combat" && m.trigger !== "passive") continue;
        for (const eff of m.effects) {
          if (eff.kind === "scale_stat" && eff.target === "hostile_residents_combat") {
            winner = {
              numerator: eff.numerator,
              denominator: eff.denominator,
              rounding: eff.rounding,
            };
          }
        }
      }
    }
  }
  return winner;
}

/**
 * Shared pure Operative Combat Round profile (SS-TBL-OPC, SS-TBL-SQD, RUL-02, RUL-06, RUL-17).
 */
export function buildOperativeCombatProfile(
  state: GameState,
  params: Readonly<Record<string, unknown>>,
  context: RuleContext,
): OperativeCombatProfileResult {
  const board = requireBoard(state);
  const isProvince = board.province !== undefined || context.ruleset?.config?.tier === "province";
  const source = (params["source"] as OperativeCombatFrame["source"] | undefined) ?? "operatives";
  const environId = params["environId"] as EnvironId;
  const attackerRole = (params["attackerRole"] as Role | null | undefined) ?? null;
  const attackerIds = (params["attackerIds"] as readonly string[] | undefined) ?? [];
  const rawActiveDefenderIds = (params["activeDefenderIds"] as readonly OperativeId[] | undefined) ?? [];
  const allDefenderIds = (params["defenderIds"] as readonly OperativeId[] | undefined) ?? rawActiveDefenderIds;
  const activeDefenderIds = isProvince
    ? normalizeProvinceActiveDefenders(state, allDefenderIds, rawActiveDefenderIds, context)
    : rawActiveDefenderIds;
  const mode = (params["mode"] as CombatMode | undefined) ?? (source === "squad" ? "firefight" : "hand_to_hand");
  const objective = (params["objective"] as CombatObjective | undefined) ?? "kill";
  const round = (params["round"] as number | undefined) ?? 1;
  const failedActiveBreakOff = params["failedActiveBreakOff"] === true;
  const attackerDeclaredItems = (params["attackerDeclaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const defenderDeclaredItems = (params["defenderDeclaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const creatureId = params["creatureId"] as CreatureId | undefined;
  const creatureWounds = (params["creatureWounds"] as number | undefined) ?? 0;
  const speciesId = params["speciesId"] as SpeciesId | undefined;
  const rawSnapshots =
    (params["combatItemSnapshots"] as readonly CombatItemBonusSnapshot[] | undefined) ?? [];
  const activeSnapshots = rawSnapshots.filter(
    (s) => s.expiresAfterRound === null || s.expiresAfterRound >= round,
  );
  const useSnapshots = isProvince && rawSnapshots.length > 0;

  const attSnaps = activeSnapshots.filter((s) => s.side === "attacker");
  const defSnaps = activeSnapshots.filter((s) => s.side === "defender");

  const attMods = useSnapshots
    ? null
    : operativeCombatPossessionModifier.evaluate(
        state,
        { combatSide: "attacker", combatMode: mode, declaredItemIds: attackerDeclaredItems },
        context,
      );
  const defMods = useSnapshots
    ? null
    : operativeCombatPossessionModifier.evaluate(
        state,
        { combatSide: "defender", combatMode: mode, declaredItemIds: defenderDeclaredItems },
        context,
      );

  const sumSnapshotStat = (
    snaps: readonly CombatItemBonusSnapshot[],
    participantIds: readonly EntityId[],
    stat: StatKey,
  ): bigint => {
    const activeOwnerSet = new Set<EntityId>();
    for (const id of participantIds) {
      const part = resolveCombatParticipant(state, id, context);
      if (part !== null && part.alive && !part.disabled) {
        activeOwnerSet.add(id);
      }
    }
    let total = 0n;
    for (const snap of snaps) {
      if (activeOwnerSet.has(snap.ownerOperativeId)) {
        total += BigInt(snap.ownerStatDeltas[stat] ?? 0);
      }
      total += BigInt(snap.forceStatDeltas[stat] ?? 0);
    }
    return total;
  };

  // 1. Attacker combat value (exact BigInt on Province)
  let attackerCombatBig = 0n;
  let fixedColumn: number | undefined;
  let surpriseShift = 0;
  let attackStat: "combat" | "intelligence" = "combat";

  const attackerComponents = params["attackerComponents"] as readonly (number | bigint)[] | undefined;
  const defenderComponents = params["defenderComponents"] as readonly (number | bigint)[] | undefined;

  if (isProvince && attackerComponents !== undefined) {
    for (const c of attackerComponents) {
      attackerCombatBig += BigInt(c);
    }
  } else if (source === "operatives") {
    for (const id of attackerIds) {
      const part = resolveCombatParticipant(state, id, context, {
        combatSide: "attacker",
        combatMode: mode,
      });
      if (part !== null && part.alive && !part.disabled) {
        attackerCombatBig += BigInt(part.combat);
      }
    }
    attackerCombatBig += useSnapshots
      ? sumSnapshotStat(attSnaps, attackerIds, "combat")
      : BigInt(Number(attMods?.["combatBonus"] ?? 0));
  } else if (source === "squad" && attackerRole !== null) {
    const resolvedSquad = params["resolvedSquadProfile"] as { readonly combat: number } | undefined;
    if (resolvedSquad !== undefined) {
      attackerCombatBig = BigInt(resolvedSquad.combat);
    } else {
      const units = getUnitsInEnviron(board, environId, attackerRole);
      const hasLeader = getOperativesInEnviron(board, environId, attackerRole, "military_stack").some((o) => {
        const c = findCharacterDef(context.campaign, o.characterDefId ?? o.id);
        return c !== undefined && !o.disabledThisPhase && getEffectiveOperativeStat(o, c, "leadership") >= 1;
      });
      if (isProvince && context.ruleset.config.variantFlags.unitDependentSquadGeneration === true) {
        const candidates: SquadGeneratorCandidate[] = [];
        for (let idx = 0; idx < units.length; idx++) {
          const u = units[idx]!;
          const tmpl = findUnitTemplateDef(context.campaign, u.templateId);
          if (tmpl === undefined) continue;
          const eff = resolveEffectiveUnitTemplate(tmpl, "province");
          candidates.push({
            unitId: u.id,
            environCombat: eff.environCombat,
            spaceCombat: eff.spaceCombat,
            ...(eff.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
            status: u.status,
            hasStackedLeader: hasLeader,
            creationOrdinal: u.creationOrdinal ?? idx,
          });
        }
        const eo03 = resolveUnitDependentSquadProfile(
          {
            source: "search",
            candidates,
            ...(context.ruleset.config.tableOverrides !== undefined
              ? { tableOverrides: context.ruleset.config.tableOverrides }
              : {}),
          },
          resolveVariants(context.ruleset.config),
        );
        attackerCombatBig = BigInt(eo03.skipped ? 0 : eo03.combat);
      } else {
        let milStr = 0;
        for (const u of units) {
          const tmpl = findUnitTemplateDef(context.campaign, u.templateId);
          milStr += tmpl?.environCombat ?? 0;
        }
        attackerCombatBig = BigInt(
          lookupSquadProfile(
            Math.max(1, milStr),
            hasLeader,
            context.ruleset.config.tableOverrides,
          ).combat,
        );
      }
    }
  } else if ((source === "creature" || source === "security_drones") && creatureId !== undefined) {
    const creature = findCreatureDef(context.campaign, creatureId);
    if (creature !== undefined) {
      if (isProvince) {
        attackerCombatBig = computeEffectiveCreatureCombatBigInt(
          creature,
          round,
          creatureWounds,
          activeDefenderIds,
          state,
          context,
          { combatMode: mode, snapshots: activeSnapshots },
        );
      } else {
        const stats = computeCreatureEffectiveStats(
          creature,
          round,
          creatureWounds,
          activeDefenderIds,
          state,
          context,
        );
        attackerCombatBig = BigInt(stats.combat);
      }
      fixedColumn = creature.fixedColumn;
      attackStat = creature.attackStat;
      const negateSurprise = useSnapshots
        ? defSnaps.some((s) => s.negateCreatureSurprise)
        : defMods?.["negateCreatureSurprise"] === true;
      if (round === 1 && creature.surpriseShift !== undefined && !negateSurprise) {
        surpriseShift = creature.surpriseShift;
      }
    }
  } else if (source === "hostile_residents" && speciesId !== undefined) {
    const species = findSpeciesDef(context.campaign, speciesId);
    if (species !== undefined) {
      if (isProvince) {
        const scale = resolveCanonicalResidentsScale(defSnaps, defenderDeclaredItems, context);
        attackerCombatBig =
          scale !== null
            ? scaleResidentCombatBigInt(species.combat, scale.numerator, scale.denominator, scale.rounding)
            : BigInt(species.combat);
      } else {
        let combat = species.combat;
        const num = defMods?.["residentsScaleNumerator"] as number | null;
        const den = defMods?.["residentsScaleDenominator"] as number | null;
        if (num != null && den != null) {
          const rounding = defMods?.["residentsScaleRounding"] === "up" ? "up" : "down";
          combat = scaleResidentCombat(combat, num, den, rounding);
        }
        attackerCombatBig = BigInt(combat);
      }
    }
  }

  // 2. Active Defender combat (or intelligence for mental creatures)
  let activeDefenderCombatBig = 0n;
  if (isProvince && defenderComponents !== undefined) {
    for (const c of defenderComponents) {
      activeDefenderCombatBig += BigInt(c);
    }
  } else {
    for (const id of activeDefenderIds) {
      const part = resolveCombatParticipant(state, id, context, {
        combatSide: "defender",
        combatMode: mode,
      });
      if (part !== null && part.alive && !part.disabled) {
        activeDefenderCombatBig += BigInt(attackStat === "intelligence" ? part.intelligence : part.combat);
      }
    }
    if (useSnapshots) {
      activeDefenderCombatBig += sumSnapshotStat(defSnaps, activeDefenderIds, attackStat);
    } else if (attackStat === "combat") {
      activeDefenderCombatBig += BigInt(Number(defMods?.["combatBonus"] ?? 0));
    }
  }

  // 3. Column & Shifts (exact BigInt differential on Province)
  const diffBig = attackerCombatBig - activeDefenderCombatBig;
  const baseColumn =
    fixedColumn !== undefined
      ? clampOpcColumn(fixedColumn)
      : isProvince
        ? differentialToOperativeColumnIndexBigInt(diffBig)
        : differentialToOperativeColumnIndex(Number(diffBig));
  let shift = 0;
  if (objective === "capture") {
    shift -= 2;
  }
  shift += surpriseShift;
  if (failedActiveBreakOff) {
    // RUL-06: Failed active break-off shifts +1 col on THIS immediate round
    shift += 1;
  }
  const finalColumn = clampOpcColumn(baseColumn + shift);
  const attackerShieldReduction = useSnapshots
    ? Number(sumSnapshotStat(attSnaps, attackerIds, "wound_reduction"))
    : Number(attMods?.["woundReductionBeforeFirefight"] ?? 0);
  const defenderShieldReduction = useSnapshots
    ? Number(sumSnapshotStat(defSnaps, activeDefenderIds, "wound_reduction"))
    : Number(defMods?.["woundReductionBeforeFirefight"] ?? 0);

  const sampleShield =
    defenderShieldReduction > 0
      ? applyShieldAndMode(3, defenderShieldReduction, mode).explanation
      : attackerShieldReduction > 0
        ? applyShieldAndMode(3, attackerShieldReduction, mode).explanation
        : null;

  const breakThresholds = lookupBreakOffThresholds(
    finalColumn,
    context.ruleset.config.tableOverrides,
  );

  return {
    attackerCombat: clampBigIntToSafeNumber(attackerCombatBig),
    activeDefenderCombat: clampBigIntToSafeNumber(activeDefenderCombatBig),
    diff: clampBigIntToSafeNumber(diffBig),
    baseColumn,
    finalColumn,
    finalColumnLabel: OPERATIVE_CRT_COLUMNS[finalColumn] ?? "0",
    mode,
    objective,
    attackerShieldReduction,
    defenderShieldReduction,
    breakActiveThreshold: breakThresholds.active,
    breakInactiveThreshold: breakThresholds.inactive,
    orderedShieldMath: sampleShield,
  };
}

export const operativeCombatProfileProvider: ProfileProviderFn = (state, params, context) => {
  return buildOperativeCombatProfile(state, params, context) as unknown as Readonly<Record<string, unknown>>;
};

function findCaptorGuardId(
  state: GameState,
  environId: EnvironId,
  captorRole: Role,
  preferredIds?: readonly string[],
): string | null {
  const board = requireBoard(state);
  if (preferredIds !== undefined) {
    for (const id of preferredIds) {
      const op = board.operatives[id];
      if (
        op !== undefined &&
        op.role === captorRole &&
        op.environId === environId &&
        (op.lane === "mission_stack" || op.lane === "military_stack")
      ) {
        return op.id;
      }
      const u = board.units[id];
      if (u !== undefined && u.role === captorRole && u.status === "on_map" && u.environId === environId) {
        return u.id;
      }
    }
  }
  const opGuard = getOperativesInEnviron(board, environId, captorRole).find(
    (o) => o.lane === "mission_stack" || o.lane === "military_stack",
  );
  if (opGuard !== undefined) return opGuard.id;
  const unitGuard = getUnitsInEnviron(board, environId, captorRole)[0];
  return unitGuard?.id ?? null;
}

function negateCombatCaptures(
  state: GameState,
  captiveIds: readonly OperativeId[],
  environId: EnvironId,
  confiscatedByCaptive?: Readonly<Record<string, readonly PossessionId[]>>,
): GameState {
  if (captiveIds.length === 0) return state;
  const board = requireBoard(state);
  const nextOps = { ...board.operatives };
  const nextPoss = { ...board.possessions };
  for (const id of captiveIds) {
    const op = nextOps[id];
    if (op !== undefined && op.lane === "prisoner") {
      nextOps[id] = {
        ...op,
        lane: "mission_stack",
        environId,
        guardedById: null,
      };
      // R2-P3: Return gear confiscated during this same combat when captures are negated
      const gearIds = confiscatedByCaptive?.[id] ?? [];
      for (const posId of gearIds) {
        const pos = nextPoss[posId];
        if (pos !== undefined && pos.zone === "confiscated") {
          nextPoss[posId] = {
            ...pos,
            zone: "owned",
            ownerOperativeId: id,
            confiscatedByRole: null,
            declaredInContext: null,
          };
        }
      }
    }
  }
  return {
    ...state,
    board: {
      ...board,
      operatives: nextOps,
      possessions: nextPoss,
    },
  };
}

function applyWoundsToOperatives(
  state: GameState,
  targetIds: readonly OperativeId[],
  totalWounds: number,
  allocations: Readonly<Record<string, number>> | undefined,
  context: RuleContext,
  enduranceDeltaByParticipant?: Readonly<Record<EntityId, number>>,
): { readonly state: GameState; readonly killedIds: readonly OperativeId[] } {
  if (totalWounds <= 0 || targetIds.length === 0) {
    return { state, killedIds: [] };
  }
  let nextState = state;
  const killedIds: OperativeId[] = [];
  let remaining = totalWounds;
  const isProvince = requireBoard(state).province !== undefined;

  // Apply explicit allocations first if provided, otherwise distribute deterministically
  const sortedTargets = isProvince ? [...targetIds] : [...targetIds].sort(compareOrdinal);
  const woundMap = new Map<OperativeId, number>();
  if (allocations !== undefined) {
    for (const id of sortedTargets) {
      const w = allocations[id];
      if (typeof w === "number" && w > 0 && remaining > 0) {
        const applied = Math.min(w, remaining);
        woundMap.set(id, applied);
        remaining -= applied;
      }
    }
  }
  let idx = 0;
  while (remaining > 0 && sortedTargets.length > 0) {
    const id = sortedTargets[idx % sortedTargets.length]!;
    woundMap.set(id, (woundMap.get(id) ?? 0) + 1);
    remaining -= 1;
    idx += 1;
  }

  for (const [id, added] of woundMap.entries()) {
    const curBoard = requireBoard(nextState);
    const op = curBoard.operatives[id];
    if (op !== undefined) {
      if (op.lane === "eliminated") continue;
      const charDef = findCharacterDef(context.campaign, op.characterDefId ?? id);
      const nextWounds = op.wounds + added;
      const baseEndurance = charDef !== undefined ? getEffectiveEndurance(op, charDef) : 99;
      const endurance = baseEndurance + (enduranceDeltaByParticipant?.[id] ?? 0);
      if (nextWounds >= endurance) {
        const disposed = disposeOperativeEquipment(nextState, id, "killed", context);
        nextState = disposed.state;
        const b2 = requireBoard(nextState);
        if (isProvince && b2.operatives[id]?.isSubstitute === true) {
          nextState = retireProvinceSubstitute(nextState, id);
        } else {
          nextState = clearDanglingPrisonerGuards({
            ...nextState,
            board: {
              ...b2,
              operatives: {
                ...b2.operatives,
                [id]: {
                  ...b2.operatives[id]!,
                  wounds: nextWounds,
                  lane: "eliminated",
                  environId: null,
                  detected: false,
                  transportId: null,
                  guardedById: null,
                },
              },
            },
          });
        }
        killedIds.push(id);
      } else {
        nextState = {
          ...nextState,
          board: {
            ...curBoard,
            operatives: {
              ...curBoard.operatives,
              [id]: { ...op, wounds: nextWounds },
            },
          },
        };
      }
      continue;
    }

    // Province summoned sovereign participant
    if (isProvince) {
      const pBoard = curBoard as ProvinceBoard;
      const sov = pBoard.province.sovereigns[id];
      const sovDef = findSovereignDef(context, id);
      if (sov !== undefined && sovDef !== undefined) {
        const nextWounds = (sov.wounds ?? 0) + added;
        const endurance = (sovDef.endurance ?? 1) + (enduranceDeltaByParticipant?.[id] ?? 0);
        if (nextWounds >= endurance) {
          nextState = eliminateOrRemoveProvinceSovereign(nextState, id);
          killedIds.push(id);
        } else {
          nextState = updateProvinceSovereign(nextState, id, { wounds: nextWounds });
        }
      }
    }
  }

  return { state: nextState, killedIds };
}

const MAX_ENCOUNTER_ROUNDS = 200;

/**
 * Resumable `OperativeCombatFrame` handler (SS-TBL-OPC, SS-TBL-SQD, ERR-03, ERR-17, RUL-02, RUL-06, RUL-16, RUL-17).
 */
export const handleOperativeCombatFrame: FrameHandler<"operative_combat"> = (
  state,
  frame,
  services,
  input,
) => {
  const board = requireBoard(state);
  const { context } = services;
  const creatureId = frame.modifiers["creatureId"] as CreatureId | undefined;
  const creatureDef = creatureId !== undefined ? findCreatureDef(context.campaign, creatureId) : undefined;
  const speciesId = frame.modifiers["speciesId"] as SpeciesId | undefined;
  const speciesDef = speciesId !== undefined ? findSpeciesDef(context.campaign, speciesId) : undefined;
  const creatureWounds = Number(frame.modifiers["creatureWounds"] ?? 0);
  const declaredDefenderItems =
    (frame.modifiers["declaredDefenderItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const declaredAttackerItems =
    (frame.modifiers["declaredAttackerItemIds"] as readonly PossessionId[] | undefined) ?? [];
  const isProvince = board.province !== undefined;

  // Helper to finish combat cleanly (rolls per_combat breakdowns per RUL-16 & expires combat modifiers per R2-P2-1)
  const finishCombat = (
    curState: GameState,
    payload: Readonly<Record<string, unknown>>,
    overrideDeclaredModes?: Readonly<Record<string, string>>,
  ): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"operative_combat">>["step"] } => {
    const resolvedModes =
      overrideDeclaredModes ??
      (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined);
    const bd = rollPerCombatBreakdowns(
      curState,
      [...declaredAttackerItems, ...declaredDefenderItems],
      context,
      resolvedModes,
    );
    const exp = expireModifiersForPhase(bd.state, ["combat_round", "combat"], {
      ruleContext: context,
      actorRole: frame.defenderRole,
      environId: frame.environId,
    });
    const prunedState = pruneMissionGroupsToActiveMembers(exp.state);
    return {
      state: prunedState,
      step: {
        kind: "complete",
        result: {
          frameId: frame.frameId,
          kind: "operative_combat",
          status: "completed",
          payload,
        },
      },
    };
  };

  if (isProvince && frame.round > MAX_ENCOUNTER_ROUNDS) return finishCombat(state, { round: frame.round });

  const responseResolved = isProvince ? frame.itemResponseResolvedThisRound :
    frame.modifiers[`itemRespondDoneRound_${frame.round}`];
  const markResponseResolved = (): OperativeCombatFrame => isProvince
    ? { ...frame, itemResponseResolvedThisRound: true }
    : { ...frame, modifiers: { ...frame.modifiers, [`itemRespondDoneRound_${frame.round}`]: true } };

  // Stage 1: Engage (mode & objective lock, creature attackWhen/non_combat/onEncounter)
  if (frame.returnStage === "engage") {
    // R2-P1-6: Public-predicate item.respond trigger family #1: Insurgent-attacked combat round > 1
    if (
      frame.round > 1 &&
      frame.defenderRole === "insurgent" &&
      responseResolved !== true
    ) {
      const triggerKey = "combat:round_gt_1";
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
        if (payload["pass"] !== true) {
          const posId = payload["possessionId"] as PossessionId | undefined;
          if (posId === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const posDef = context.campaign.possessions.possessions.find((p) => p.id === posId);
          const requestedModeId = payload["modeId"] as string | undefined;
          const modeDef =
            requestedModeId !== undefined
              ? posDef?.modes.find((m) => m.id === requestedModeId)
              : posDef?.modes.find(
                  (m) => m.trigger === "on_activated_use" || m.trigger === "on_character_combat",
                );
          if (modeDef === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const targetOpId = payload["targetOperativeId"] as OperativeId | undefined;
          const currentPhaseRaw = isProvince
            ? activationPhaseOf(state.phase)
            : state.phase === "mission"
              ? "mission"
              : state.phase === "movement" || state.phase === "military_combat"
                ? "movement"
                : "search";
          const currentPhase: "movement" | "search" | "mission" =
            currentPhaseRaw === "none" ? "search" : currentPhaseRaw;
          const checkCtx = {
            trigger: modeDef.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.defenderRole,
            currentPhase,
            evalContext: {
              ruleContext: context,
              actorRole: input.role,
              environId: frame.environId,
            },
          };
          const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
          if (!elig.ok) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
            contextTag: `${frame.frameId}_r${frame.round}`,
            ...(targetOpId !== undefined ? { choices: { chosenTargetOperativeId: targetOpId } } : {}),
          });
          nextState = act.state;
        }
        return {
          state: nextState,
          step: {
            kind: "continue",
            frame: markResponseResolved(),
          },
        };
      }

      const optedOut = (board.itemRespondOptOutsByRole["insurgent"] ?? []).includes(triggerKey);
      if (!optedOut) {
        const promptAlloc = allocateId(state, "prompt", "prm_item_respond_combat");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: "insurgent",
          kind: "item.respond",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            round: frame.round,
            trigger: "on_activated_use",
            triggerKey,
          },
        };
        return {
          state: promptAlloc.state,
          step: { kind: "await", frame, decision: { mode: "single", prompt } },
        };
      }
    }

    if (input.kind === "enter") {
      // Handle Creature declarative preconditions & non-combat encounters
      if ((frame.source === "creature" || frame.source === "security_drones") && creatureDef !== undefined) {
        let nextState = state;
        if (creatureDef.oncePerGame === true) {
          if (board.oncePerGameCreaturesUsed.includes(creatureDef.id)) {
            return finishCombat(state, { skipped: "once_per_game_already_used" });
          }
          nextState = {
            ...nextState,
            board: {
              ...board,
              oncePerGameCreaturesUsed: [...board.oncePerGameCreaturesUsed, creatureDef.id],
            },
          };
        }
        if (
          creatureDef.attackWhen !== undefined &&
          !evaluateCondition(creatureDef.attackWhen, nextState, {
            ruleContext: context,
            actorRole: frame.defenderRole,
            environId: frame.environId,
          })
        ) {
          return finishCombat(nextState, { skipped: "attack_when_false" });
        }
        if (creatureDef.onEncounter !== undefined && creatureDef.onEncounter.length > 0) {
          const groupId = frame.modifiers["groupId"];
          const enc = executeEffects(creatureDef.onEncounter, nextState, {
            ruleContext: context,
            actorRole: frame.defenderRole,
            environId: frame.environId,
            ...(typeof groupId === "string" ? { groupId } : {}),
            ...(frame.defenderIds[0] !== undefined ? { actorOperativeId: frame.defenderIds[0] } : {}),
          });
          nextState = enc.state;
          for (const effect of enc.sideEffects) {
            if (effect.kind !== "bonus_draws_delta") continue;
            const targetGroupId = effect.groupId ?? (typeof groupId === "string" ? groupId : null);
            if (!targetGroupId) continue;
            const curBoard = requireBoard(nextState);
            const group = curBoard.missionGroups[targetGroupId];
            if (!group) continue;
            nextState = {
              ...nextState,
              board: {
                ...curBoard,
                missionGroups: {
                  ...curBoard.missionGroups,
                  [group.id]: {
                    ...group,
                    bonusDrawDelta: accumulateGroupBonusDrawDelta(group.bonusDrawDelta, effect.delta),
                  },
                },
              },
            };
          }
        }
        if (creatureDef.combatMode === "non_combat") {
          return finishCombat(nextState, { nonCombatResolved: true, creatureId: creatureDef.id });
        }
        // Check mental creature immunity
        const defMods = operativeCombatPossessionModifier.evaluate(
          nextState,
          { combatSide: "defender", combatMode: creatureDef.combatMode, declaredItemIds: declaredDefenderItems },
          context,
        );
        if (creatureDef.attackStat === "intelligence" && defMods["immuneToMentalCreatures"] === true) {
          return finishCombat(nextState, { skipped: "immune_to_mental_creatures" });
        }

        const lockedFrame: OperativeCombatFrame = {
          ...frame,
          weaponMode: creatureDef.combatMode,
          objective: "kill",
          returnStage: "posture",
        };
        return { state: nextState, step: { kind: "continue", frame: lockedFrame } };
      }

      if (frame.source === "hostile_residents" && speciesDef !== undefined) {
        const lockedFrame: OperativeCombatFrame = {
          ...frame,
          weaponMode: speciesDef.combatMode,
          objective: "kill",
          returnStage: "posture",
        };
        return { state, step: { kind: "continue", frame: lockedFrame } };
      }

      // Operative or Squad attack: prompt attacker for `opcombat.engage`
      const attackerRole = frame.attackerRole ?? oppositeRole(frame.defenderRole);
      const promptAlloc = allocateId(state, "prompt", "prm_opcombat_engage");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: attackerRole,
        kind: "opcombat.engage",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          source: frame.source,
          round: frame.round,
          passAllowed: frame.posture?.["passAllowed"] === true,
          allowedModes: frame.source === "squad" ? ["firefight"] : ["hand_to_hand", "firefight"],
          defenderIds: frame.defenderIds,
          attackerIds: frame.attackerIds,
        },
      };
      return {
        state: promptAlloc.state,
        step: { kind: "await", frame, decision: { mode: "single", prompt } },
      };
    }

    if (input.kind === "action" && input.action.kind === "opcombat.engage") {
      const payload = input.action.payload;
      if (payload["pass"] === true && frame.posture?.["passAllowed"] === true) {
        return finishCombat(state, { declined: true });
      }
      const mode: CombatMode =
        frame.source === "squad"
          ? "firefight"
          : ((payload["mode"] as CombatMode | undefined) ?? "hand_to_hand");
      const objective: CombatObjective =
        (payload["objective"] as CombatObjective | undefined) ?? "kill";
      const rawAttDeclared = (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
      const attModes =
        (payload["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
      const existingModes =
        (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};

      if (isProvince) {
        const validated = validateAndResolveCombatItemModes(
          state,
          {
            source: frame.source,
            side: "attacker",
            environId: frame.environId,
            participantIds: frame.attackerIds,
            combatMode: mode,
            round: frame.round,
            declaredItemIds: rawAttDeclared,
            declaredItemModes: attModes,
            alreadyActivatedItemIds:
              (frame.modifiers["activatedItemIds"] as readonly PossessionId[] | undefined) ?? [],
          },
          context,
        );
        if (!validated.ok) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const existingSnaps =
          (frame.modifiers["combatItemSnapshots"] as readonly CombatItemBonusSnapshot[] | undefined) ?? [];
        const lockedFrame: OperativeCombatFrame = {
          ...frame,
          weaponMode: mode,
          objective,
          modifiers: {
            ...frame.modifiers,
            declaredAttackerItemIds: [...new Set([...declaredAttackerItems, ...rawAttDeclared])],
            declaredItemModes: { ...existingModes, ...validated.resolvedModes },
            combatItemSnapshots: [...existingSnaps, ...validated.snapshots],
          },
          returnStage: "posture",
        };
        return { state, step: { kind: "continue", frame: lockedFrame } };
      }

      // RC2-P2-6: Reject duplicate item IDs and verify owner is a participating attacker operative
      const seenAttItems = new Set<PossessionId>();
      const attSet = new Set<string>(frame.attackerIds);
      const attDeclared: PossessionId[] = [];
      for (const pid of rawAttDeclared) {
        if (seenAttItems.has(pid)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        seenAttItems.add(pid);
        const pos = board.possessions[pid];
        if (
          pos === undefined ||
          pos.zone !== "owned" ||
          pos.ownerOperativeId === null ||
          (frame.source === "operatives" && !attSet.has(pos.ownerOperativeId))
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        attDeclared.push(pid);
      }

      const lockedFrame: OperativeCombatFrame = {
        ...frame,
        weaponMode: mode,
        objective,
        modifiers: {
          ...frame.modifiers,
          declaredAttackerItemIds: [...new Set([...declaredAttackerItems, ...attDeclared])],
          declaredItemModes: { ...existingModes, ...attModes },
        },
        returnStage: "posture",
      };
      return { state, step: { kind: "continue", frame: lockedFrame } };
    }
  }

  // Stage 2: Posture (active/inactive lanes, 3-way break-off, ERR-17 sole disabled check)
  if (frame.returnStage === "posture") {
    const livingDefenders = frame.defenderIds.filter((id) => {
      if (isProvince) {
        const part = resolveCombatParticipant(state, id, context);
        return part !== null && part.alive;
      }
      const op = board.operatives[id];
      return op !== undefined && op.lane !== "eliminated" && op.lane !== "prisoner";
    });
    if (livingDefenders.length === 0) {
      return finishCombat(state, { defendersEliminated: true });
    }

    // ERR-17: If sole surviving defender is disabled, resolve via `opcombat.resolveDisabled`
    if (livingDefenders.length === 1 && board.operatives[livingDefenders[0]!]?.disabledThisPhase) {
      const victorRole = frame.attackerRole ?? oppositeRole(frame.defenderRole);
      const promptAlloc = allocateId(state, "prompt", "prm_opcombat_disabled");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: victorRole,
        kind: "opcombat.resolveDisabled",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          targetOperativeIds: [livingDefenders[0]!],
          disabledOperativeIds: [livingDefenders[0]!],
          round: frame.round,
        },
      };
      return {
        state: promptAlloc.state,
        step: {
          kind: "await",
          frame: {
            ...frame,
            modifiers: {
              ...frame.modifiers,
              disabledResolveTargetId: livingDefenders[0]!,
              disabledResolveVictorRole: victorRole,
            },
            returnStage: "resolve_disabled",
          },
          decision: { mode: "single", prompt },
        },
      };
    }

    // RC2-P3 ERR-17: Also cover sole surviving disabled attacker in operative-vs-operative combat
    if (frame.source === "operatives") {
      const livingAttackers = frame.attackerIds.filter((id) => {
        const op = board.operatives[id];
        return op !== undefined && op.lane !== "eliminated" && op.lane !== "prisoner";
      });
      if (livingAttackers.length === 1 && board.operatives[livingAttackers[0]!]?.disabledThisPhase) {
        const victorRole = frame.defenderRole;
        const promptAlloc = allocateId(state, "prompt", "prm_opcombat_disabled");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: victorRole,
          kind: "opcombat.resolveDisabled",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            targetOperativeIds: [livingAttackers[0]!],
            disabledOperativeIds: [livingAttackers[0]!],
            round: frame.round,
          },
        };
        return {
          state: promptAlloc.state,
          step: {
            kind: "await",
            frame: {
              ...frame,
              modifiers: {
                ...frame.modifiers,
                disabledResolveTargetId: livingAttackers[0]!,
                disabledResolveVictorRole: victorRole,
              },
              returnStage: "resolve_disabled",
            },
            decision: { mode: "single", prompt },
          },
        };
      }
    }

    // R2-P1-6: Public-predicate item.respond trigger family #1: Insurgent-attacked combat round > 1
    if (
      frame.round > 1 &&
      frame.defenderRole === "insurgent" &&
      responseResolved !== true
    ) {
      const triggerKey = "combat:round_gt_1";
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
        if (payload["pass"] !== true) {
          const posId = payload["possessionId"] as PossessionId | undefined;
          if (posId === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const posDef = context.campaign.possessions.possessions.find((p) => p.id === posId);
          const requestedModeId = payload["modeId"] as string | undefined;
          const modeDef =
            requestedModeId !== undefined
              ? posDef?.modes.find((m) => m.id === requestedModeId)
              : posDef?.modes.find(
                  (m) => m.trigger === "on_activated_use" || m.trigger === "on_character_combat",
                );
          if (modeDef === undefined) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const targetOpId = payload["targetOperativeId"] as OperativeId | undefined;
          const currentPhaseRaw = isProvince
            ? activationPhaseOf(state.phase)
            : state.phase === "mission"
              ? "mission"
              : state.phase === "movement" || state.phase === "military_combat"
                ? "movement"
                : "search";
          const currentPhase: "movement" | "search" | "mission" =
            currentPhaseRaw === "none" ? "search" : currentPhaseRaw;
          const checkCtx = {
            trigger: modeDef.trigger,
            activeTurnRole: state.activeTurnRole ?? frame.defenderRole,
            currentPhase,
            evalContext: {
              ruleContext: context,
              actorRole: input.role,
              environId: frame.environId,
            },
          };
          const elig = canActivatePossessionMode(nextState, posId, modeDef.id, checkCtx);
          if (!elig.ok) {
            return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
          }
          const act = activatePossessionMode(nextState, posId, modeDef.id, checkCtx, {
            contextTag: `${frame.frameId}_r${frame.round}`,
            ...(targetOpId !== undefined ? { choices: { chosenTargetOperativeId: targetOpId } } : {}),
          });
          nextState = act.state;
        }
        return {
          state: nextState,
          step: {
            kind: "continue",
            frame: markResponseResolved(),
          },
        };
      }

      const optedOut = (board.itemRespondOptOutsByRole["insurgent"] ?? []).includes(triggerKey);
      if (!optedOut) {
        const promptAlloc = allocateId(state, "prompt", "prm_item_respond_combat");
        const prompt: DecisionPrompt = {
          promptId: promptAlloc.id,
          role: "insurgent",
          kind: "item.respond",
          context: {
            frameId: frame.frameId,
            environId: frame.environId,
            round: frame.round,
            trigger: "on_activated_use",
            triggerKey,
          },
        };
        return {
          state: promptAlloc.state,
          step: { kind: "await", frame, decision: { mode: "single", prompt } },
        };
      }
    }

    if (input.kind === "enter") {
      const promptAlloc = allocateId(state, "prompt", "prm_opcombat_posture");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: frame.defenderRole,
        kind: "opcombat.posture",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          round: frame.round,
          source: frame.source,
          mode: frame.weaponMode,
          objective: frame.objective,
          defenderIds: livingDefenders,
          breakOffPolicy: creatureDef?.breakOff ?? "normal",
          ...(creatureId !== undefined ? { creatureId, creatureWounds } : {}),
        },
      };
      return {
        state: promptAlloc.state,
        step: { kind: "await", frame, decision: { mode: "single", prompt } },
      };
    }

    if (input.kind === "action" && input.action.kind === "opcombat.posture") {
      const payload = input.action.payload;
      const requestedActive = (payload["activeDefenderIds"] as readonly OperativeId[] | undefined) ?? livingDefenders;
      const breakOffAttempt = (payload["breakOff"] as "none" | "inactive_only" | "all" | undefined) ?? "none";
      const rawDefDeclared = (payload["declaredItemIds"] as readonly PossessionId[] | undefined) ?? [];
      const defModes =
        (payload["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
      const existingModes =
        (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};

      if (isProvince) {
        const validated = validateAndResolveCombatItemModes(
          state,
          {
            source: frame.source,
            side: "defender",
            environId: frame.environId,
            participantIds: livingDefenders,
            combatMode: frame.weaponMode ?? "hand_to_hand",
            round: frame.round,
            declaredItemIds: rawDefDeclared,
            declaredItemModes: defModes,
            alreadyActivatedItemIds:
              (frame.modifiers["activatedItemIds"] as readonly PossessionId[] | undefined) ?? [],
          },
          context,
        );
        if (!validated.ok) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        const activeIds = [...normalizeProvinceActiveDefenders(state, livingDefenders, requestedActive, context)];
        const activeSet = new Set<string>(activeIds);
        const inactiveIds = livingDefenders.filter((id) => !activeSet.has(id));
        const existingSnaps =
          (frame.modifiers["combatItemSnapshots"] as readonly CombatItemBonusSnapshot[] | undefined) ?? [];

        const nextFrame: OperativeCombatFrame = {
          ...frame,
          activeDefenderIds: activeIds,
          inactiveDefenderIds: inactiveIds,
          posture: { ...frame.posture, breakOffAttempt },
          modifiers: {
            ...frame.modifiers,
            declaredDefenderItemIds: [...new Set([...declaredDefenderItems, ...rawDefDeclared])],
            declaredItemModes: { ...existingModes, ...validated.resolvedModes },
            combatItemSnapshots: [...existingSnaps, ...validated.snapshots],
          },
          returnStage: "resolve_round",
        };
        return { state, step: { kind: "continue", frame: nextFrame } };
      }

      // RC2-P2-6: Reject duplicate item IDs and verify owner is a living defender
      const seenDefItems = new Set<PossessionId>();
      const livingDefSet = new Set<string>(livingDefenders);
      const defDeclared: PossessionId[] = [];
      for (const pid of rawDefDeclared) {
        if (seenDefItems.has(pid)) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        seenDefItems.add(pid);
        const pos = board.possessions[pid];
        if (
          pos === undefined ||
          pos.zone !== "owned" ||
          pos.ownerOperativeId === null ||
          !livingDefSet.has(pos.ownerOperativeId)
        ) {
          return { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } };
        }
        defDeclared.push(pid);
      }

      // Enforce disabled operatives are forced inactive; RUL-02 allows any 1 surviving defender Active even at Combat 0
      const activeSet = new Set(
        requestedActive.filter((id) => livingDefenders.includes(id) && !board.operatives[id]?.disabledThisPhase),
      );
      if (activeSet.size === 0) {
        const firstNonDisabled = livingDefenders.find((id) => !board.operatives[id]?.disabledThisPhase);
        if (firstNonDisabled !== undefined) activeSet.add(firstNonDisabled);
      }
      const activeIds = [...activeSet].sort(compareOrdinal);
      const inactiveIds = livingDefenders.filter((id) => !activeSet.has(id)).sort(compareOrdinal);

      const nextFrame: OperativeCombatFrame = {
        ...frame,
        activeDefenderIds: activeIds,
        inactiveDefenderIds: inactiveIds,
        posture: { ...frame.posture, breakOffAttempt },
        modifiers: {
          ...frame.modifiers,
          declaredDefenderItemIds: [...new Set([...declaredDefenderItems, ...defDeclared])],
          declaredItemModes: { ...existingModes, ...defModes },
        },
        returnStage: "resolve_round",
      };
      return { state, step: { kind: "continue", frame: nextFrame } };
    }
  }

  // Stage 2b: ERR-17 Resolve disabled sole combatant (defender OR attacker)
  if (frame.returnStage === "resolve_disabled" && input.kind === "action" && input.action.kind === "opcombat.resolveDisabled") {
    const explicitTarget = frame.modifiers["disabledResolveTargetId"] as OperativeId | undefined;
    const targetId =
      explicitTarget ??
      frame.defenderIds.find((id) => board.operatives[id]?.disabledThisPhase) ??
      frame.attackerIds.find((id) => board.operatives[id]?.disabledThisPhase);
    const victorRole =
      (frame.modifiers["disabledResolveVictorRole"] as Role | undefined) ??
      frame.attackerRole ??
      oppositeRole(frame.defenderRole);
    const choice = (input.action.payload["choice"] as "capture" | "kill" | undefined) ?? "capture";
    const resolvedDisabledAttacker =
      targetId !== undefined &&
      frame.source === "operatives" &&
      frame.attackerIds.includes(targetId);
    let nextState = state;
    if (targetId !== undefined) {
      if (choice === "kill") {
        const disposed = disposeOperativeEquipment(nextState, targetId, "killed", context);
        nextState = disposed.state;
        const b2 = requireBoard(nextState);
        if (isProvince && b2.operatives[targetId]?.isSubstitute === true) {
          nextState = retireProvinceSubstitute(nextState, targetId);
        } else {
          nextState = clearDanglingPrisonerGuards({
            ...nextState,
            board: {
              ...b2,
              operatives: {
                ...b2.operatives,
                [targetId]: {
                  ...b2.operatives[targetId]!,
                  lane: "eliminated",
                  environId: null,
                  detected: false,
                  transportId: null,
                  guardedById: null,
                },
              },
            },
          });
        }
      } else {
        const captor = victorRole;
        const disposed = disposeOperativeEquipment(nextState, targetId, "captured", context, { captorRole: captor });
        nextState = disposed.state;
        const preferredGuards = captor === frame.defenderRole ? frame.defenderIds : frame.attackerIds;
        const guardId = findCaptorGuardId(nextState, frame.environId, captor, preferredGuards);
        const b2 = requireBoard(nextState);
        nextState = clearDanglingPrisonerGuards({
          ...nextState,
          board: {
            ...b2,
            operatives: {
              ...b2.operatives,
              [targetId]: {
                ...b2.operatives[targetId]!,
                lane: "prisoner",
                detected: false,
                guardedById: guardId,
              },
            },
          },
        });
      }
      // Disabled sole attacker kill OR capture neutralizes all attackers -> negate same-combat captures!
      if (resolvedDisabledAttacker && frame.combatCaptiveIds.length > 0) {
        const confiscatedByCaptive =
          (frame.modifiers["confiscatedByCaptive"] as Readonly<Record<string, readonly PossessionId[]>> | undefined) ??
          {};
        nextState = negateCombatCaptures(
          nextState,
          frame.combatCaptiveIds,
          frame.environId,
          confiscatedByCaptive,
        );
      }
    }
    return finishCombat(nextState, { resolvedDisabled: choice, targetId });
  }

  // Stage 3: Resolve Combat Round
  if (frame.returnStage === "resolve_round") {
    let nextState = state;
    const mode = frame.weaponMode ?? "hand_to_hand";
    const objective = frame.objective ?? "kill";
    const breakOffAttempt = (frame.posture?.["breakOffAttempt"] as "none" | "inactive_only" | "all" | undefined) ?? "none";

    // Activate any newly declared single-use/per_use combat items (R2-P3: support non-first modes like bodyguard_bot absorb_wounds)
    let defenderAbsorbedWounds = 0;
    let attackerAbsorbedWounds = 0;
    const declaredModeByItem =
      (frame.modifiers["declaredItemModes"] as Readonly<Record<string, string>> | undefined) ?? {};
    const existingSnapshots =
      (frame.modifiers["combatItemSnapshots"] as readonly CombatItemBonusSnapshot[] | undefined) ?? [];
    const previouslyActivated = new Set<PossessionId>(
      (frame.modifiers["activatedItemIds"] as readonly PossessionId[] | undefined) ?? [],
    );
    const nextActivatedIds: PossessionId[] = [...previouslyActivated];
    const currentPhaseRaw = isProvince ? activationPhaseOf(state.phase) : "search";
    const activationPhase: "movement" | "search" | "mission" =
      currentPhaseRaw === "none" ? "search" : currentPhaseRaw;

    for (const posId of [...declaredAttackerItems, ...declaredDefenderItems]) {
      const pos = requireBoard(nextState).possessions[posId];
      if (pos === undefined || pos.ownerOperativeId === null) continue;
      if (isProvince ? !isOperableOwnedPossession(pos) : pos.zone !== "owned") continue;
      if (pos.declaredInContext === frame.frameId || previouslyActivated.has(posId)) continue;
      const def = context.campaign.possessions.possessions.find((p) => p.id === posId);
      if (def === undefined) continue;
      const requestedModeId = declaredModeByItem[posId];
      // RC2-P2-2: Never auto-fire BOTH modes or sacrifice a single_use mode (e.g. bodyguard_bot absorb_wounds)
      // unless explicitly chosen via `declaredItemModes[posId]`.
      const candidateModes =
        requestedModeId !== undefined
          ? def.modes.filter((m) => m.id === requestedModeId)
          : def.modes.filter((m) => m.trigger === "on_character_combat" || (isProvince && m.trigger === "passive"));
      const nonSacrificeModes = candidateModes.filter((m) => m.durability.kind !== "single_use");
      const modesToTry =
        requestedModeId !== undefined
          ? candidateModes
          : nonSacrificeModes.length > 0
            ? [nonSacrificeModes[0]!]
            : candidateModes.slice(0, 1);
      const ownerRole = requireBoard(nextState).operatives[pos.ownerOperativeId]?.role ?? frame.defenderRole;
      for (const combatModeDef of modesToTry) {
        const checkCtx = {
          trigger: combatModeDef.trigger,
          activeTurnRole: state.activeTurnRole ?? frame.defenderRole,
          currentPhase: activationPhase,
          evalContext: {
            ruleContext: context,
            actorRole: ownerRole,
            environId: frame.environId,
            combatMode: mode,
          },
        };
        if (
          !canActivatePossessionMode(nextState, posId, combatModeDef.id, checkCtx, {
            ...(isProvince ? { skipWhenRecheck: true } : {}),
          }).ok
        ) {
          continue;
        }
        const act = activatePossessionMode(nextState, posId, combatModeDef.id, checkCtx, {
          contextTag: frame.frameId,
          ...(isProvince ? { skipPersistingStatModifiers: true, skipWhenRecheck: true } : {}),
        });
        nextState = act.state;
        nextActivatedIds.push(posId);
        for (const se of act.sideEffects) {
          if (se.kind === "absorb_wounds") {
            if (ownerRole === frame.defenderRole) {
              defenderAbsorbedWounds += se.count;
            } else {
              attackerAbsorbedWounds += se.count;
            }
          }
        }
        // Always stop after activating one mode per item per round
        break;
      }
    }

    const activeRoundSnapshots = existingSnapshots.filter(
      (s) => s.expiresAfterRound === null || s.expiresAfterRound >= frame.round,
    );

    // W3 Post-posture mental-creature immunity check (0 break-off rolls, 0 combat rolls!)
    if (
      isProvince &&
      (frame.source === "creature" || frame.source === "security_drones") &&
      creatureDef?.attackStat === "intelligence" &&
      activeRoundSnapshots.some((s) => s.side === "defender" && s.immuneToMentalCreatures)
    ) {
      return finishCombat(nextState, { skipped: "immune_to_mental_creatures" }, declaredModeByItem);
    }

    // Check Break-Off before rolling round (RUL-06)
    const preProfile = buildOperativeCombatProfile(
      nextState,
      {
        source: frame.source,
        environId: frame.environId,
        attackerRole: frame.attackerRole,
        attackerIds: frame.attackerIds,
        defenderIds: frame.defenderIds,
        activeDefenderIds: frame.activeDefenderIds,
        mode,
        objective,
        round: frame.round,
        failedActiveBreakOff: false,
        attackerDeclaredItemIds: declaredAttackerItems,
        defenderDeclaredItemIds: declaredDefenderItems,
        combatItemSnapshots: activeRoundSnapshots,
        ...(frame.modifiers["resolvedSquadProfile"] !== undefined
          ? { resolvedSquadProfile: frame.modifiers["resolvedSquadProfile"] }
          : {}),
        creatureId,
        creatureWounds,
        speciesId,
      },
      context,
    );

    let failedActiveBreakOff = false;
    let remainingActive = [...frame.activeDefenderIds];
    let remainingInactive = [...frame.inactiveDefenderIds];
    const breakOffAllowed =
      creatureDef?.breakOff === "never"
        ? false
        : creatureDef?.breakOff === "not_first_round"
          ? frame.round > 1
          : true;

    if (breakOffAllowed && breakOffAttempt !== "none") {
      const breakMod = creatureDef?.breakOffModifier ?? 0;
      const roll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: roll.next };
      const inactiveSucceeded = roll.value <= preProfile.breakInactiveThreshold + breakMod;
      const activeSucceeded = roll.value <= preProfile.breakActiveThreshold + breakMod;

      if (breakOffAttempt === "inactive_only") {
        if (inactiveSucceeded) {
          remainingInactive = [];
        }
      } else if (breakOffAttempt === "all") {
        if (inactiveSucceeded) {
          remainingInactive = [];
        }
        if (activeSucceeded) {
          remainingActive = [];
        } else {
          // RUL-06: Failed Active Break-Off shifts +1 col on THIS immediate round
          failedActiveBreakOff = true;
        }
      }

      const ev = appendDomainEvent(nextState, "opcombat.break_off", frame.defenderRole, "public", {
        attempt: breakOffAttempt,
        roll: roll.value,
        failedActiveBreakOff,
        escapedActive: remainingActive.length === 0,
      });
      nextState = ev.state;

      if (remainingActive.length === 0 && remainingInactive.length === 0) {
        return finishCombat(nextState, { brokenOff: true, round: frame.round }, declaredModeByItem);
      }
    }

    // Recompute round profile with failedActiveBreakOff shift
    const profile = buildOperativeCombatProfile(
      nextState,
      {
        source: frame.source,
        environId: frame.environId,
        attackerRole: frame.attackerRole,
        attackerIds: frame.attackerIds,
        defenderIds: frame.defenderIds,
        activeDefenderIds: remainingActive,
        mode,
        objective,
        round: frame.round,
        failedActiveBreakOff,
        attackerDeclaredItemIds: declaredAttackerItems,
        defenderDeclaredItemIds: declaredDefenderItems,
        combatItemSnapshots: activeRoundSnapshots,
        ...(frame.modifiers["resolvedSquadProfile"] !== undefined
          ? { resolvedSquadProfile: frame.modifiers["resolvedSquadProfile"] }
          : {}),
        creatureId,
        creatureWounds,
        speciesId,
      },
      context,
    );

    const frameWithActivated: OperativeCombatFrame = isProvince
      ? {
          ...frame,
          modifiers: {
            ...frame.modifiers,
            activatedItemIds: nextActivatedIds,
          },
        }
      : frame;

    // Roll Attacker die (or 2 dice for creatures with attackDicePerRound === 2)
    const attackDiceCount = creatureDef?.attackDicePerRound ?? 1;
    let totalDefWounds = creatureDef?.autoWoundsPerRound ?? 0;
    let totalCaptures = 0;
    let lastAttRoll = 1;
    for (let d = 0; d < attackDiceCount; d += 1) {
      const attRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: attRoll.next };
      lastAttRoll = attRoll.value;
      const cell = lookupOperativeCrtCell(
        profile.finalColumn,
        attRoll.value,
        context.ruleset.config.tableOverrides,
      );
      const scaled = applyShieldAndMode(cell.defenderWounds, profile.defenderShieldReduction, mode);
      totalDefWounds += scaled.finalWounds;
      if (objective === "capture" && cell.defenderCapture) {
        totalCaptures += 1;
      }
    }

    // Roll Defender die (if defenders can fight back)
    let totalAttWounds = 0;
    let lastDefRoll: number | undefined;
    if (creatureDef?.defendersCanFightBack !== false) {
      const defRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: defRoll.next };
      lastDefRoll = defRoll.value;
      const cell = lookupOperativeCrtCell(
        profile.finalColumn,
        defRoll.value,
        context.ruleset.config.tableOverrides,
      );
      const scaled = applyShieldAndMode(cell.attackerWounds, profile.attackerShieldReduction, mode);
      totalAttWounds += scaled.finalWounds;
      if (objective === "capture" && cell.attackerCapture) {
        totalCaptures += 1;
      }
    }

    // Apply absorb_wounds (e.g., bodyguard_bot Mode 3)
    totalDefWounds = Math.max(0, totalDefWounds - defenderAbsorbedWounds);
    totalAttWounds = Math.max(0, totalAttWounds - attackerAbsorbedWounds);

    // R2-P1-9: Wire opcombat.allocateWounds when multiple active defenders must allocate >= 1 wound
    if (totalDefWounds > 0 && remainingActive.length > 1) {
      const promptAlloc = allocateId(nextState, "prompt", "prm_opcombat_wounds");
      const prompt: DecisionPrompt = {
        promptId: promptAlloc.id,
        role: frame.defenderRole,
        kind: "opcombat.allocateWounds",
        context: {
          frameId: frame.frameId,
          environId: frame.environId,
          round: frame.round,
          targetOperativeIds: remainingActive,
          requiredWounds: totalDefWounds,
        },
      };
      const waitingFrame: OperativeCombatFrame = {
        ...frameWithActivated,
        activeDefenderIds: remainingActive,
        inactiveDefenderIds: remainingInactive,
        rolls: { attacker: lastAttRoll, ...(lastDefRoll !== undefined ? { defender: lastDefRoll } : {}) },
        modifiers: {
          ...frameWithActivated.modifiers,
          pendingRoundOutcome: {
            totalDefWounds,
            totalAttWounds,
            totalCaptures,
            columnLabel: profile.finalColumnLabel,
            lastAttRoll,
            ...(lastDefRoll !== undefined ? { lastDefRoll } : {}),
          },
        },
        returnStage: "allocate_wounds",
      };
      const rolledEv = appendDomainEvent(promptAlloc.state, "opcombat.rolled", frame.attackerRole, "public", {
        environId: frame.environId,
        round: frame.round,
        mode: frame.weaponMode,
        objective: frame.objective ?? "kill",
        attackerRole: frame.attackerRole,
        defenderRole: frame.defenderRole,
        source: frame.source,
        creatureId: creatureDef?.id ?? null,
        column: profile.finalColumnLabel,
        attackerRoll: lastAttRoll,
        defenderRoll: lastDefRoll ?? null,
        defenderWounds: totalDefWounds,
        attackerWounds: totalAttWounds,
        captures: totalCaptures,
      });
      return {
        state: rolledEv.state,
        step: { kind: "await", frame: waitingFrame, decision: { mode: "single", prompt } },
      };
    }

    return finalizeCombatRound(
      nextState,
      frameWithActivated,
      remainingActive,
      remainingInactive,
      totalDefWounds,
      totalAttWounds,
      totalCaptures,
      profile.finalColumnLabel,
      lastAttRoll,
      lastDefRoll,
      undefined,
      creatureDef,
      speciesDef,
      creatureWounds,
      context,
      finishCombat,
    );
  }

  // Stage 3b: Receive `opcombat.allocateWounds` and finish round
  if (
    frame.returnStage === "allocate_wounds" &&
    input.kind === "action" &&
    input.action.kind === "opcombat.allocateWounds"
  ) {
    const pending = frame.modifiers["pendingRoundOutcome"] as
      | {
          readonly totalDefWounds: number;
          readonly totalAttWounds: number;
          readonly totalCaptures: number;
          readonly columnLabel: string;
          readonly lastAttRoll: number;
          readonly lastDefRoll?: number;
        }
      | undefined;
    if (pending === undefined) {
      return finishCombat(state, { completed: true });
    }
    const allocations = input.action.payload["allocations"] as Readonly<Record<string, number>> | undefined;
    return finalizeCombatRound(
      state,
      frame,
      frame.activeDefenderIds,
      frame.inactiveDefenderIds,
      pending.totalDefWounds,
      pending.totalAttWounds,
      pending.totalCaptures,
      pending.columnLabel,
      pending.lastAttRoll,
      pending.lastDefRoll,
      allocations,
      creatureDef,
      speciesDef,
      creatureWounds,
      context,
      finishCombat,
    );
  }

  return finishCombat(state, { completed: true });
};

function buildEnduranceDeltaMap(
  snapshots: readonly CombatItemBonusSnapshot[],
  side: "attacker" | "defender",
  participantIds: readonly EntityId[],
  round: number,
): Readonly<Record<EntityId, number>> {
  const result: Record<EntityId, number> = {};
  const active = snapshots.filter(
    (s) => s.side === side && (s.expiresAfterRound === null || s.expiresAfterRound >= round),
  );
  let forceDelta = 0;
  for (const s of active) {
    forceDelta += s.forceStatDeltas.endurance ?? 0;
    const ownerDelta = s.ownerStatDeltas.endurance ?? 0;
    if (ownerDelta !== 0) {
      result[s.ownerOperativeId] = (result[s.ownerOperativeId] ?? 0) + ownerDelta;
    }
  }
  if (forceDelta !== 0) {
    for (const id of participantIds) {
      result[id] = (result[id] ?? 0) + forceDelta;
    }
  }
  return result;
}

function finalizeCombatRound(
  initialState: GameState,
  frame: OperativeCombatFrame,
  remainingActive: readonly OperativeId[],
  remainingInactive: readonly OperativeId[],
  totalDefWounds: number,
  totalAttWounds: number,
  totalCaptures: number,
  columnLabel: string,
  lastAttRoll: number,
  lastDefRoll: number | undefined,
  defenderAllocations: Readonly<Record<string, number>> | undefined,
  creatureDef: CreatureDef | undefined,
  speciesDef: ReturnType<typeof findSpeciesDef>,
  creatureWounds: number,
  context: RuleContext,
  finishCombat: (
    curState: GameState,
    payload: Readonly<Record<string, unknown>>,
  ) => { readonly state: GameState; readonly step: ReturnType<FrameHandler<"operative_combat">>["step"] },
): { readonly state: GameState; readonly step: ReturnType<FrameHandler<"operative_combat">>["step"] } {
  let nextState = initialState;
  const isProvince = requireBoard(nextState).province !== undefined;
  const objective = frame.objective ?? "kill";
  const allSnapshots =
    (frame.modifiers["combatItemSnapshots"] as readonly CombatItemBonusSnapshot[] | undefined) ?? [];
  const defEnduranceDelta = isProvince
    ? buildEnduranceDeltaMap(allSnapshots, "defender", remainingActive, frame.round)
    : undefined;
  const attEnduranceDelta = isProvince
    ? buildEnduranceDeltaMap(allSnapshots, "attacker", frame.attackerIds, frame.round)
    : undefined;

  // Apply wounds to Defenders FIRST (before capture selection)
  const defWoundRes = applyWoundsToOperatives(
    nextState,
    remainingActive,
    totalDefWounds,
    defenderAllocations,
    context,
    defEnduranceDelta,
  );
  nextState = defWoundRes.state;

  // Apply wounds to Attackers (operatives / creature / squad / residents)
  let attackersEliminated = false;
  let nextCreatureWounds = creatureWounds;
  let survivingAttackerIds: readonly string[] = frame.attackerIds;

  if (frame.source === "operatives") {
    // R2-P2-8: Only living attackers can absorb wounds
    const currentLivingAtt = frame.attackerIds.filter((id) => {
      if (isProvince) {
        const part = resolveCombatParticipant(nextState, id, context);
        return part !== null && part.alive;
      }
      const o = requireBoard(nextState).operatives[id];
      return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
    });
    const attWoundRes = applyWoundsToOperatives(
      nextState,
      currentLivingAtt,
      totalAttWounds,
      undefined,
      context,
      attEnduranceDelta,
    );
    nextState = attWoundRes.state;
    const livingAttAfter = currentLivingAtt.filter((id) => {
      if (isProvince) {
        const part = resolveCombatParticipant(nextState, id, context);
        return part !== null && part.alive;
      }
      const o = requireBoard(nextState).operatives[id];
      return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
    });
    survivingAttackerIds = livingAttAfter;
    attackersEliminated = livingAttAfter.length === 0;
  } else if (frame.source === "creature" || frame.source === "security_drones") {
    if (creatureDef?.selfWoundColumn !== undefined) {
      const selfRoll = rollDieRouted(nextState.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: selfRoll.next };
      totalAttWounds += lookupOperativeCrtCell(
        creatureDef.selfWoundColumn,
        selfRoll.value,
        context.ruleset.config.tableOverrides,
      ).attackerWounds;
    }
    nextCreatureWounds += totalAttWounds;
    if (creatureDef !== undefined) {
      const stats = computeCreatureEffectiveStats(
        creatureDef,
        frame.round,
        nextCreatureWounds,
        remainingActive,
        nextState,
        context,
      );
      attackersEliminated = nextCreatureWounds >= stats.endurance;
    }
  } else if (frame.source === "squad" && frame.attackerRole !== null) {
    // Squad endurance check (military units are immune to Squad losses)
    // R2-P2-9: Pass real leader flag to lookupSquadProfile!
    const resolvedSquad = frame.modifiers["resolvedSquadProfile"] as { readonly endurance: number } | undefined;
    let squadEndurance: number;
    if (resolvedSquad !== undefined) {
      squadEndurance = resolvedSquad.endurance;
    } else {
      const curBoard = requireBoard(nextState);
      const units = getUnitsInEnviron(curBoard, frame.environId, frame.attackerRole);
      const hasLeader =
        frame.modifiers["hasLeaderBonus"] === true ||
        getOperativesInEnviron(curBoard, frame.environId, frame.attackerRole, "military_stack").some((o) => {
          const c = findCharacterDef(context.campaign, o.characterDefId ?? o.id);
          return c !== undefined && !o.disabledThisPhase && getEffectiveOperativeStat(o, c, "leadership") >= 1;
        });
      if (isProvince && context.ruleset.config.variantFlags.unitDependentSquadGeneration === true) {
        const candidates: SquadGeneratorCandidate[] = [];
        for (let idx = 0; idx < units.length; idx++) {
          const u = units[idx]!;
          const tmpl = findUnitTemplateDef(context.campaign, u.templateId);
          if (tmpl === undefined) continue;
          const eff = resolveEffectiveUnitTemplate(tmpl, "province");
          candidates.push({
            unitId: u.id,
            environCombat: eff.environCombat,
            spaceCombat: eff.spaceCombat,
            ...(eff.unitClass !== undefined ? { unitClass: eff.unitClass } : {}),
            status: u.status,
            hasStackedLeader: hasLeader,
            creationOrdinal: u.creationOrdinal ?? idx,
          });
        }
        const eo03 = resolveUnitDependentSquadProfile(
          {
            source: "search",
            candidates,
            ...(context.ruleset.config.tableOverrides !== undefined
              ? { tableOverrides: context.ruleset.config.tableOverrides }
              : {}),
          },
          resolveVariants(context.ruleset.config),
        );
        squadEndurance = eo03.skipped ? 0 : eo03.endurance;
      } else {
        let milStr = 0;
        for (const u of units) {
          milStr += findUnitTemplateDef(context.campaign, u.templateId)?.environCombat ?? 0;
        }
        squadEndurance = lookupSquadProfile(
          Math.max(1, milStr),
          hasLeader,
          context.ruleset.config.tableOverrides,
        ).endurance;
      }
    }
    nextCreatureWounds += totalAttWounds;
    attackersEliminated = nextCreatureWounds >= squadEndurance;
  } else if (frame.source === "hostile_residents" && speciesDef !== undefined) {
    nextCreatureWounds += totalAttWounds;
    attackersEliminated = nextCreatureWounds >= speciesDef.endurance;
  }

  // Apply captures from surviving Active Defenders (up to 2/round)
  const newCaptives: OperativeId[] = [...frame.combatCaptiveIds];
  const prevConfiscated =
    (frame.modifiers["confiscatedByCaptive"] as Readonly<Record<string, readonly PossessionId[]>> | undefined) ??
    {};
  const nextConfiscated: Record<string, readonly PossessionId[]> = { ...prevConfiscated };

  if (objective === "capture" && totalCaptures > 0 && !attackersEliminated) {
    const survivingActive = remainingActive.filter((id) => {
      if (isProvince) {
        const part = resolveCombatParticipant(nextState, id, context);
        return part !== null && part.alive;
      }
      const o = requireBoard(nextState).operatives[id];
      return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
    });
    const pool = [...survivingActive];
    const captor = frame.attackerRole ?? oppositeRole(frame.defenderRole);
    for (let c = 0; c < totalCaptures && pool.length > 0; c += 1) {
      const draw = nextIntRouted(nextState.rng, 0, pool.length - 1, { legacyStream: "dice", v3Domain: "combat" });
      nextState = { ...nextState, rng: draw.next };
      const [picked] = pool.splice(draw.value, 1);
      if (picked === undefined) break;

      // Summoned sovereigns are permanently removed on capture (never placed in prisoner lane)
      if (isProvince && requireBoard(nextState).operatives[picked] === undefined) {
        nextState = eliminateOrRemoveProvinceSovereign(nextState, picked);
        continue;
      }

      // Record owned possessions before capture disposal so same-combat negation can restore them (R2-P3)
      const ownedBefore = Object.values(requireBoard(nextState).possessions)
        .filter((p) => p.zone === "owned" && p.ownerOperativeId === picked)
        .map((p) => p.id)
        .sort(compareOrdinal);
      if (ownedBefore.length > 0) {
        nextConfiscated[picked] = ownedBefore;
      }
      const disposed = disposeOperativeEquipment(nextState, picked, "captured", context, {
        captorRole: captor,
      });
      nextState = disposed.state;
      // R2-P1-8: Assign captor guard on combat capture
      const guardId = findCaptorGuardId(nextState, frame.environId, captor, survivingAttackerIds);
      const b2 = requireBoard(nextState);
      nextState = clearDanglingPrisonerGuards({
        ...nextState,
        board: {
          ...b2,
          operatives: {
            ...b2.operatives,
            [picked]: {
              ...b2.operatives[picked]!,
              lane: "prisoner",
              detected: false,
              guardedById: guardId,
            },
          },
        },
      });
      newCaptives.push(picked);
    }
  }

  // Same-combat capture negation: if attackers eliminated in ANY round of this combat, negate ALL captures & return confiscated gear!
  if (attackersEliminated && newCaptives.length > 0) {
    nextState = negateCombatCaptures(nextState, newCaptives, frame.environId, nextConfiscated);
  }

  // Creature onDefeated / onSurvivesRound hooks
  if ((frame.source === "creature" || frame.source === "security_drones") && creatureDef !== undefined) {
    const effects = attackersEliminated ? creatureDef.onDefeated
      : creatureDef.onSurvivesRound?.find(h => h.round === frame.round)?.effects;
    if (effects?.length) {
      const groupId = frame.modifiers["groupId"];
      const outcome = executeEffects(effects, nextState, {
        ruleContext: context, actorRole: frame.defenderRole, environId: frame.environId,
        ...(typeof groupId === "string" && { groupId }),
      });
      nextState = outcome.state;
      for (const effect of outcome.sideEffects) {
        if (effect.kind !== "bonus_draws_delta" || !effect.groupId) continue;
        const board = requireBoard(nextState);
        const group = board.missionGroups[effect.groupId];
        if (!group) continue;
        nextState = { ...nextState, board: { ...board, missionGroups: { ...board.missionGroups,
          [group.id]: { ...group, bonusDrawDelta: accumulateGroupBonusDrawDelta(group.bonusDrawDelta, effect.delta) },
        } } };
      }
    }
  }

  // R2-P2-1: Expire combat_round modifiers at end of round
  const roundExp = expireModifiersForPhase(nextState, ["combat_round"], {
    ruleContext: context,
    actorRole: frame.defenderRole,
    environId: frame.environId,
  });
  nextState = roundExp.state;

  // W3: Expire single_use snapshots at end of round & recheck endurance survival
  const survivingSnapshots = isProvince
    ? allSnapshots.filter((s) => s.expiresAfterRound === null || s.expiresAfterRound > frame.round)
    : allSnapshots;
  if (isProvince && survivingSnapshots.length < allSnapshots.length) {
    const nextDefEndurance = buildEnduranceDeltaMap(survivingSnapshots, "defender", remainingActive, frame.round + 1);
    const recheckDef = recheckFrozenEnduranceSurvival(nextState, remainingActive, context, nextDefEndurance);
    nextState = recheckDef.state;
    if (frame.source === "operatives") {
      const nextAttEndurance = buildEnduranceDeltaMap(survivingSnapshots, "attacker", survivingAttackerIds, frame.round + 1);
      const recheckAtt = recheckFrozenEnduranceSurvival(nextState, survivingAttackerIds, context, nextAttEndurance);
      nextState = recheckAtt.state;
      survivingAttackerIds = survivingAttackerIds.filter((id) => {
        const part = resolveCombatParticipant(nextState, id, context);
        return part !== null && part.alive;
      });
      if (survivingAttackerIds.length === 0) {
        attackersEliminated = true;
        if (newCaptives.length > 0) {
          nextState = negateCombatCaptures(nextState, newCaptives, frame.environId, nextConfiscated);
        }
      }
    }
  }

  const roundEv = appendDomainEvent(nextState, "opcombat.round_resolved", frame.attackerRole, "public", {
    environId: frame.environId,
    round: frame.round,
    mode: frame.weaponMode,
    objective,
    attackerRole: frame.attackerRole,
    defenderRole: frame.defenderRole,
    source: frame.source,
    creatureId: creatureDef?.id ?? null,
    column: columnLabel,
    attackerRoll: lastAttRoll,
    defenderRoll: lastDefRoll ?? null,
    defenderWounds: totalDefWounds,
    attackerWounds: totalAttWounds,
    captures: attackersEliminated ? 0 : totalCaptures,
    attackersEliminated,
  });
  nextState = roundEv.state;

  // Check combat termination
  const stillStandingDefenders = [...remainingActive, ...remainingInactive].filter((id) => {
    if (isProvince) {
      const part = resolveCombatParticipant(nextState, id, context);
      return part !== null && part.alive;
    }
    const o = requireBoard(nextState).operatives[id];
    return o !== undefined && o.lane !== "eliminated" && o.lane !== "prisoner";
  });
  const hitMaxRounds = (creatureDef?.maxRounds !== undefined && frame.round >= creatureDef.maxRounds) ||
    (isProvince && frame.round >= MAX_ENCOUNTER_ROUNDS);

  if (attackersEliminated || stillStandingDefenders.length === 0 || hitMaxRounds) {
    return finishCombat(nextState, {
      rounds: frame.round,
      attackersEliminated,
      defendersRemaining: stillStandingDefenders.length,
      captives: attackersEliminated ? [] : newCaptives,
    });
  }

  // Continue to next round (R2-P2-8: prune eliminated attackers!)
  const { pendingRoundOutcome: _omit, ...restModifiers } = frame.modifiers;
  const nextRoundFrame: OperativeCombatFrame = {
    ...frame,
    attackerIds: survivingAttackerIds,
    defenderIds: stillStandingDefenders,
    activeDefenderIds: stillStandingDefenders,
    inactiveDefenderIds: [],
    round: frame.round + 1,
    ...(isProvince && { itemResponseResolvedThisRound: false }),
    modifiers: {
      ...restModifiers,
      ...(isProvince ? { combatItemSnapshots: survivingSnapshots } : {}),
      creatureWounds: nextCreatureWounds,
      confiscatedByCaptive: nextConfiscated,
    },
    rolls: { attacker: lastAttRoll, ...(lastDefRoll !== undefined ? { defender: lastDefRoll } : {}) },
    combatCaptiveIds: newCaptives,
    returnStage: "posture",
  };
  return {
    state: nextState,
    step: { kind: "continue", frame: nextRoundFrame },
  };
}
