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

export type AliasFn = (id: EntityId, kind: "unit" | "group" | "operative" | "transport" | "scope" | "drift" | "reinforcement") => EntityId;

export interface MilitaryProjectionOptions {
  readonly isProvince?: boolean;
  readonly aliasFn?: AliasFn;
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
  | { readonly kind: "end_of_hyperjump"; readonly transitId: EntityId }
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
  if (expiry.kind === "end_of_hyperjump" && trigger.kind === "end_of_hyperjump") {
    return expiry.transitId === trigger.transitId;
  }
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
  const unitsInEnviron: UnitState[] = [];
  for (const unit of Object.values(board.units)) {
    if (unit.status === "on_map" && unit.environId === environId) {
      unitsInEnviron.push(unit);
    }
  }
  const isProvince = options.isProvince ?? board.province !== undefined;
  const carriers = new Set(unitsInEnviron.map(u => u.id));
  const cargo = isProvince && carriers.size ? Object.values(board.units).filter(u =>
    u.status === "loaded_cargo" && u.carrierUnitId && carriers.has(u.carrierUnitId)) : [];
  return projectMilitaryEntries(unitsInEnviron, environId, viewerRole, { ...options, isProvince }, cargo);
}

export function resolveTemporaryRevealScopes(
  unit: UnitState, viewerRole: Role, options: MilitaryProjectionOptions,
) {
  const template = options.unitTemplatesById?.get(unit.templateId);
  if (unit.role === viewerRole || unit.revealed || template?.hiddenStrength === false ||
      (options.keepMobileRevealed && template?.mobile)) return {};
  const grants = options.revealGrants?.filter(g => g.targetEntityId === unit.id && g.viewerRole === viewerRole) ?? [];
  if (grants.some(g => g.expiry.kind === "permanent")) return {};
  const scopes: {
    revealedThroughTurn?: number;
    revealedThroughHyperjumpTransitId?: EntityId;
    revealedThroughSearchScopeId?: EntityId;
    revealedThroughCombatScopeId?: EntityId;
  } = {};
  const alias = (id: EntityId) => options.aliasFn?.(id, "scope") ?? id;
  for (const { expiry } of grants) {
    if (expiry.kind === "end_of_turn") {
      if (!Number.isFinite(expiry.turn)) continue;
      if (options.isProvince && (options.currentTurn === undefined || !Number.isSafeInteger(options.currentTurn) ||
          expiry.turn < options.currentTurn)) continue;
      scopes.revealedThroughTurn = Math.max(scopes.revealedThroughTurn ?? -Infinity, expiry.turn);
    } else if (options.isProvince) {
      if (expiry.kind === "end_of_hyperjump") scopes.revealedThroughHyperjumpTransitId = alias(expiry.transitId);
      if (expiry.kind === "end_of_search") scopes.revealedThroughSearchScopeId = alias(expiry.searchId);
      if (expiry.kind === "end_of_combat") scopes.revealedThroughCombatScopeId = alias(expiry.combatId);
    }
  }
  return scopes;
}

export function projectMilitaryEntries(
  units: UnitState[], environId: EnvironId, viewerRole: Role, options: MilitaryProjectionOptions,
  cargoOnly: readonly UnitState[] = [],
): ObservedMilitaryEntry[] {
  const revealed: ObservedRevealedUnit[] = [];
  const concealedCounts = new Map<Role, number>();
  const concealedCargoGroups = new Map<
    Role,
    { readonly carrierHandle: string; readonly cargoUnitIds: readonly UnitId[] }[]
  >();
  const ordered = [...units].sort(options.isProvince
    ? (a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)
    : (a, b) => compareOrdinal(a.id, b.id));
  const cargoSource = cargoOnly.length
    ? [...cargoOnly].sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))
    : ordered;
  for (const unit of ordered) {
    const template = options.unitTemplatesById?.get(unit.templateId);
    if (isUnitVisibleToViewer(unit, viewerRole, template, options)) {
      const status = unit.status;
      const cargo = options.isProvince
        ? cargoSource.filter(u => u.carrierUnitId === unit.id && isUnitVisibleToViewer(u, viewerRole,
            options.unitTemplatesById?.get(u.templateId), options)).map(u => options.aliasFn?.(u.id, "unit") ?? u.id)
        : [];
      revealed.push({
        ...resolveTemporaryRevealScopes(unit, viewerRole, options),
        ...(options.isProvince && {
          ...(unit.creationOrdinal !== undefined && { creationRank: revealed.length }),
          ...(unit.environAffinity !== undefined && { environAffinity: unit.environAffinity }),
          ...(template?.spaceCombat !== undefined && { spaceCombat: template.spaceCombat }),
          ...((status === "on_map" || status === "in_orbit" || status === "in_drift" || status === "loaded_cargo") && { status }),
          ...(cargo.length && { loadedGroundUnitIds: cargo }),
        }),
        kind: "revealed_unit",
        unitId: options.aliasFn?.(unit.id, "unit") ?? unit.id,
        templateId: unit.templateId,
        role: unit.role,
        environCombat: template?.environCombat ?? 0,
        mobile: template?.mobile ?? false,
      });
    } else {
      concealedCounts.set(unit.role, (concealedCounts.get(unit.role) ?? 0) + 1);
      if (options.isProvince) {
        const visibleCargo = cargoSource
          .filter(
            (u) =>
              u.status === "loaded_cargo" &&
              u.carrierUnitId === unit.id &&
              isUnitVisibleToViewer(u, viewerRole, options.unitTemplatesById?.get(u.templateId), options),
          )
          .map((u) => options.aliasFn?.(u.id, "unit") ?? u.id);
        if (visibleCargo.length > 0) {
          const list = concealedCargoGroups.get(unit.role) ?? [];
          list.push({ carrierHandle: String(list.length), cargoUnitIds: visibleCargo });
          concealedCargoGroups.set(unit.role, list);
        }
      }
    }
  }

  const concealed: ObservedConcealedStack[] = [];
  for (const role of ["insurgent", "hegemony"] as const) {
    const count = concealedCounts.get(role);
    if (count !== undefined && count > 0) {
      const cargoGroups = concealedCargoGroups.get(role);
      concealed.push({
        kind: "concealed_stack",
        environId,
        role,
        count,
        ...(cargoGroups !== undefined && cargoGroups.length > 0 ? { cargoGroups } : {}),
      });
    }
  }

  return [...revealed, ...concealed];
}
