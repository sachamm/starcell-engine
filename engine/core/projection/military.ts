import type { UnitTemplateDef } from "../campaign.js";
import { compareOrdinal } from "../canonical.js";
import type { RevealGrant, RevealGrantExpiry } from "../events.js";
import type { EntityId, EnvironId, Role, UnitId, UnitTemplateId } from "../ids.js";
import type { StarSystemBoardState, UnitState } from "../state.js";
import type {
  ObservedConcealedStack,
  ObservedMilitaryEntry,
  ObservedRevealedUnit,
} from "./types.js";

export interface MilitaryProjectionOptions {
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
  readonly keepMobileRevealed?: boolean;
  readonly currentTurn?: number;
  readonly revealGrants?: readonly RevealGrant[];
}

export interface RevealGrantActiveOptions {
  readonly currentTurn?: number;
  readonly keepMobileRevealed?: boolean;
  readonly units?: Readonly<Record<UnitId, UnitState>>;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
}

export type RevealExpiryTrigger =
  | { readonly kind: "end_of_combat"; readonly combatId: EntityId }
  | { readonly kind: "end_of_search"; readonly searchId: EntityId }
  | { readonly kind: "end_of_turn"; readonly turn: number };

/**
 * Returns true iff `grant` is an `end_of_turn` grant whose expiry turn is strictly earlier
 * than `options.currentTurn` and which is NOT explicitly preserved by `keepMobileRevealed`
 * for a mobile unit template.
 */
export function isRevealGrantExpired(
  grant: RevealGrant,
  options?: RevealGrantActiveOptions,
): boolean {
  if (grant.expiry.kind !== "end_of_turn") {
    return false;
  }
  if (
    options?.keepMobileRevealed === true &&
    options.units !== undefined &&
    Object.hasOwn(options.units, grant.targetEntityId)
  ) {
    const unit = options.units[grant.targetEntityId];
    if (unit !== null && typeof unit === "object" && !Array.isArray(unit)) {
      const template = options.unitTemplatesById?.get(unit.templateId);
      if (template?.mobile === true) {
        return false;
      }
    }
  }
  // Fail closed for turn-limited grants when no valid current turn is supplied (#3).
  if (options?.currentTurn === undefined || !Number.isSafeInteger(options.currentTurn)) {
    return true;
  }
  return grant.expiry.turn < options.currentTurn;
}

/**
 * Returns true iff at least one active, non-expired RevealGrant authorizes `viewerRole`
 * to inspect `entityId`.
 */
export function hasActiveRevealGrant(
  grants: readonly RevealGrant[] | undefined,
  entityId: EntityId,
  viewerRole: Role,
  options?: RevealGrantActiveOptions,
): boolean {
  if (grants === undefined || grants.length === 0) {
    return false;
  }
  return grants.some(
    (g) =>
      g.targetEntityId === entityId &&
      g.viewerRole === viewerRole &&
      !isRevealGrantExpired(g, options),
  );
}

export interface ExpireRevealGrantsOptions {
  readonly keepMobileRevealed?: boolean;
  readonly units?: Readonly<Record<UnitId, UnitState>>;
  readonly unitTemplatesById?: ReadonlyMap<UnitTemplateId, UnitTemplateDef>;
}

/**
 * Expires only the grants matching `trigger`. Overlapping grants (e.g., combat + end_of_turn)
 * remain active independently so reconcealment occurs only after the final applicable grant expires.
 *
 * When `options.keepMobileRevealed` is true, existing grants for previously revealed mobile units
 * persist across expiry triggers (never exposing unrevealed units or non-mobile units).
 */
export function expireRevealGrants(
  grants: readonly RevealGrant[],
  trigger: RevealExpiryTrigger,
  options?: ExpireRevealGrantsOptions,
): RevealGrant[] {
  return grants.filter((grant) => {
    if (!doesExpiryMatch(grant.expiry, trigger)) {
      return true;
    }
    if (options?.keepMobileRevealed === true && options.units !== undefined) {
      const unit = options.units[grant.targetEntityId];
      if (unit !== undefined) {
        const template = options.unitTemplatesById?.get(unit.templateId);
        if (template?.mobile === true) {
          return true;
        }
      }
    }
    return false;
  });
}

function doesExpiryMatch(expiry: RevealGrantExpiry, trigger: RevealExpiryTrigger): boolean {
  if (expiry.kind === "permanent") {
    return false;
  }
  if (expiry.kind === "end_of_combat" && trigger.kind === "end_of_combat") {
    return expiry.combatId === trigger.combatId;
  }
  if (expiry.kind === "end_of_search" && trigger.kind === "end_of_search") {
    return expiry.searchId === trigger.searchId;
  }
  if (expiry.kind === "end_of_turn" && trigger.kind === "end_of_turn") {
    return expiry.turn <= trigger.turn;
  }
  return false;
}

export function isUnitVisibleToViewer(
  unit: UnitState,
  viewerRole: Role,
  template: UnitTemplateDef | undefined,
  options: MilitaryProjectionOptions,
): boolean {
  if (unit.role === viewerRole) {
    return true;
  }
  if (unit.revealed) {
    return true;
  }
  if (
    hasActiveRevealGrant(options.revealGrants, unit.id, viewerRole, {
      ...(options.currentTurn !== undefined ? { currentTurn: options.currentTurn } : {}),
      ...(options.keepMobileRevealed !== undefined
        ? { keepMobileRevealed: options.keepMobileRevealed }
        : {}),
      units: { [unit.id]: unit },
      ...(options.unitTemplatesById !== undefined
        ? { unitTemplatesById: options.unitTemplatesById }
        : {}),
    })
  ) {
    return true;
  }
  // If template explicitly marks hiddenStrength: false, unit is publicly visible.
  // If template is omitted in minimal test fixtures, default to concealed for enemy units.
  if (template !== undefined && !template.hiddenStrength) {
    return true;
  }
  return false;
}

/**
 * Collects the set of enemy unit IDs that are currently concealed from `viewerRole`.
 */
export function collectConcealedEnemyUnitIds(
  board: StarSystemBoardState | undefined,
  viewerRole: Role,
  options: MilitaryProjectionOptions = {},
): ReadonlySet<EntityId> {
  const concealed = new Set<EntityId>();
  if (board === undefined) {
    return concealed;
  }
  for (const unit of Object.values(board.units)) {
    if (unit.role === viewerRole) {
      continue;
    }
    const template = options.unitTemplatesById?.get(unit.templateId);
    if (!isUnitVisibleToViewer(unit, viewerRole, template, options)) {
      concealed.add(unit.id);
    }
  }
  return concealed;
}

/**
 * Projects on-map military units in `environId` for `viewerRole`:
 * - Friendly units and revealed enemy units project as `revealed_unit` sorted by ordinal unitId.
 * - Unrevealed enemy units aggregate into a single `concealed_stack` per role without leaking
 *   individual unit IDs, templates, or strengths.
 */
export function projectEnvironMilitary(
  board: StarSystemBoardState,
  environId: EnvironId,
  viewerRole: Role,
  options: MilitaryProjectionOptions = {},
): ObservedMilitaryEntry[] {
  const revealed: ObservedRevealedUnit[] = [];
  const concealedCounts = new Map<Role, number>();

  const unitsInEnviron: UnitState[] = [];
  for (const unit of Object.values(board.units)) {
    if (unit.status === "on_map" && unit.environId === environId) {
      unitsInEnviron.push(unit);
    }
  }
  unitsInEnviron.sort((a, b) => compareOrdinal(a.id, b.id));

  for (const unit of unitsInEnviron) {
    const template = options.unitTemplatesById?.get(unit.templateId);
    if (isUnitVisibleToViewer(unit, viewerRole, template, options)) {
      // Only disclose the lifetime of this viewer's temporary inspection.
      const grants = unit.role !== viewerRole && !unit.revealed && (template?.hiddenStrength ?? true) &&
          !(options.keepMobileRevealed && template?.mobile)
        ? options.revealGrants?.filter(g => g.targetEntityId === unit.id && g.viewerRole === viewerRole) : undefined;
      const throughTurn = grants && !grants.some(g => g.expiry.kind === "permanent")
        ? Math.max(...grants.flatMap(g => g.expiry.kind === "end_of_turn" ? [g.expiry.turn] : [])) : undefined;
      revealed.push({
        ...(throughTurn !== undefined && Number.isFinite(throughTurn) && { revealedThroughTurn: throughTurn }),
        kind: "revealed_unit",
        unitId: unit.id,
        templateId: unit.templateId,
        role: unit.role,
        environCombat: template?.environCombat ?? 0,
        mobile: template?.mobile ?? false,
      });
    } else {
      concealedCounts.set(unit.role, (concealedCounts.get(unit.role) ?? 0) + 1);
    }
  }

  const concealed: ObservedConcealedStack[] = [];
  for (const role of ["insurgent", "hegemony"] as const) {
    const count = concealedCounts.get(role);
    if (count !== undefined && count > 0) {
      concealed.push({
        kind: "concealed_stack",
        environId,
        role,
        count,
      });
    }
  }

  return [...revealed, ...concealed];
}
