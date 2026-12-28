/**
 * Phase 3.0 V2 Observation Stream (`ObservationEvent`, `ObservationBatch`, `ObservedStateV2`),
 * Ephemeral Handle Rotation, Manifest-Index Canonical Ordering, and Pure `foldObservations`.
 *
 * Strictly browser-safe & AI-safe: never imports authoritative `GameState`, host RNG,
 * `LocalGameHost`, or Node built-ins.
 */

import { deepCloneJson } from "./canonical.js";
import type { PublicCatalog } from "./catalog.js";
import type { HqMode, RulesTier } from "./config.js";
import type { DecisionKind } from "./decisions.js";
import type { EnvironId, PlanetId, Role } from "./ids.js";
import type {
  ObservedDeckSummary,
  ObservedMissionGroup,
  ObservedOperative,
  ObservedRevealedUnit,
  ObservedState,
  ObservedTerminalOutcome,
} from "./projection/types.js";

/**
 * Keys that MUST NEVER appear on V2 observations or wire payloads (OBSERVABILITY_MATRIX §5).
 */
export const FORBIDDEN_V2_OBSERVATION_KEYS = new Set<string>([
  "revision",
  "viewRevision",
  "actionCount",
  "knownSecretBaseLocationId",
  "secretBaseRevealed",
  "rng",
  "actionLog",
  "decisionToken",
]);

/** Military identities remain private to the mover. Detection exposes no item inventory. */
export interface ObservedTransit {
  readonly planetId: PlanetId;
  readonly destinationEnvironId: EnvironId;
  readonly cohortCount: number;
  readonly detection?: {
    readonly leg: "departure" | "arrival" | "intra_planet";
    readonly pilotId: string;
    readonly transportId: string;
    readonly effectivePdbDelta?: number;
    readonly damaged: boolean;
  };
  readonly units?: readonly { id: string; templateId: string }[];
  readonly passengers?: readonly ObservedOperative[];
}

export interface ObservationEvent {
  readonly seq: number;
  readonly turn: number;
  readonly phase: string;
  /** Present ONLY when the causal event was visible to this viewer role. */
  readonly causeSeq?: number;
  readonly kind: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface ObservedConcealedStackV2 {
  readonly kind: "concealed_stack";
  /** Ephemeral viewer-local handle that strictly rotates whenever contact is lost or stack reconceals. */
  readonly handle: string;
  /** Viewer-local obsSeq when this handle was first observed (canonical sort key for hidden entities). */
  readonly firstObservedSeq: number;
  readonly environId: EnvironId;
  readonly role: Role;
  readonly count: number;
}

export type ObservedMilitaryEntryV2 = ObservedRevealedUnit | ObservedConcealedStackV2;

export interface ObservedEnvironV2 {
  readonly id: EnvironId;
  readonly planetId: PlanetId;
  readonly military: readonly ObservedMilitaryEntryV2[];
  readonly operatives: readonly ObservedOperative[];
  readonly missionGroups: readonly ObservedMissionGroup[];
  readonly hasInsurgentCamp: boolean;
  readonly campUsableTurn?: number;
  readonly reactionStatus: "available" | "used" | "not_eligible";
}

export interface ObservedPlanetV2 {
  readonly id: PlanetId;
  readonly controlState: string;
  readonly actualController: string;
  readonly loyalty: number | null;
  readonly coupMarker: boolean;
  readonly pdbLevel: number;
  readonly pdbStatus: string;
  readonly popularSurgeEnvironId: EnvironId | null;
  readonly environs: readonly ObservedEnvironV2[];
}

export interface ObservedPendingOpponentV2 {
  readonly role: Role;
  readonly waiting: true;
}

export interface ObservedHqImmutableFactV2 {
  readonly id: string;
  readonly kind: string;
  readonly turn: number;
  readonly playerTurnOrdinal: number;
  readonly planetId?: PlanetId;
  readonly environId?: EnvironId;
  readonly publicSearchStrength?: number;
  readonly text: string;
}

export type ObservedHqViewV2 =
  | { readonly mode: "disabled" }
  | {
      readonly mode: "fixed_baseline" | "relocatable_extension";
      readonly role: "insurgent";
      readonly locationEnvironId: EnvironId | null;
      readonly locationPlanetId: PlanetId | null;
      readonly hqRevealed: boolean;
      readonly destroyed: boolean;
      readonly inTransitDestinationPlanetId: PlanetId | null;
      readonly cooldownRemainingPlayerTurns: number;
      readonly privateBalance: number | null;
    }
  | {
      readonly mode: "fixed_baseline";
      readonly role: "hegemony";
      readonly hqExists: boolean;
      readonly destroyed: boolean;
      readonly disclosedLocationEnvironId: EnvironId | null;
      readonly excludedPlanetIds: readonly PlanetId[];
    }
  | {
      /**
       * Under `relocatable_extension`, Hegemony NEVER receives a live `hqRevealed` lamp,
       * `knownSecretBaseLocationId`, or Insurgent private RP/FP balance.
       */
      readonly mode: "relocatable_extension";
      readonly role: "hegemony";
      readonly hqExists: boolean;
      readonly destroyed: boolean;
      readonly excludedPlanetIds: readonly PlanetId[];
      readonly immutableFacts: readonly ObservedHqImmutableFactV2[];
    };

export interface RebellionContinuation {
  readonly planetId: string;
  readonly placements: readonly { readonly environId: string; readonly availableFp: number }[];
  readonly battles: readonly string[];
  readonly inCombat?: boolean;
  readonly cleanupEnvironId?: string;
  readonly bonusPending?: boolean;
}

/**
 * Clean V2 role-projected observation snapshot.
 * Strictly omits global `revision`, global `actionCount`, and opponent live HQ flags.
 */
export interface ObservedStateV2 {
  readonly viewerRole: Role;
  readonly campaignId: string;
  readonly scenarioId: string;
  readonly tier: RulesTier;
  readonly obsSeq: number;
  readonly turn: number;
  readonly phase: string;
  readonly activeTurnRole: Role;
  readonly turnLimit: number;
  /** Public intra-turn player slot (`1..4` in Tier 3 Galactic; optional in Tiers 1–2). */
  readonly turnSlot?: 1 | 2 | 3 | 4;
  /** Match-wide monotonic player turn ordinal (`1, 2, 3, ...`; optional in Tiers 1–2). */
  readonly playerTurnOrdinal?: number;
  readonly intelObjective: Readonly<Record<Role, boolean>>;
  /** Public counts of eliminated operatives by role (for exact turn-limit VP parity). */
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
  /** Viewer's own unit IDs that have already moved in the current movement segment. */
  readonly movedUnitIds?: readonly string[];
  readonly movedOperativeIds?: readonly string[];
  readonly searchResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly rebellion?: RebellionContinuation | null;
  readonly campSweepContext?: Readonly<Record<string, unknown>> | null;
  readonly prisonerContext?: Readonly<Record<string, unknown>> | null;
  readonly bonusOrderContext?: Readonly<Record<string, unknown>> | null;
  readonly transit?: ObservedTransit | null;
  readonly lossContext?: Readonly<Record<string, unknown>> | null;
  readonly optionContext?: Readonly<Record<string, unknown>> | null;
  readonly rewardContext?: Readonly<Record<string, unknown>> | null;
  readonly leaderContext?: Readonly<Record<string, unknown>> | null;
  readonly itemResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly reorganizationContext?: Readonly<Record<string, unknown>> | null;
  readonly reactionContext?: Readonly<Record<string, unknown>> | null;
  readonly operativeCombatContext?: Readonly<Record<string, unknown>> | null;
  readonly eventOptOuts?: readonly string[];
  readonly missionEventHistory?: readonly string[];
  readonly missionDraw?: { readonly environId: string; readonly drawCount: number; readonly drawLimit: number; readonly drawnPlanetLoyalty?: number; readonly interruptedCardId?: string } | null;
  /** Environs whose military combat has already been resolved in the current combat phase. */
  readonly resolvedCombatEnvironIds?: readonly string[];
  /** Environs where the phasing side declined combat and the non-phasing side may now attack. */
  readonly phasingDeclinedCombatEnvironIds?: readonly string[];
  /** Search keys (`${environId}::${searchType}` / `${environId}::hq_sweep::${mode}`) already resolved this phase. */
  readonly setupPool?: readonly { readonly id: string; readonly templateId: string }[];
  readonly consumedSearcherIds?: readonly string[];
  readonly resolvedSearchKeys?: readonly string[];
  /** Whether Tier 3 taxation has already been resolved during the current Game Turn. */
  readonly taxationResolvedThisTurn?: boolean;
  readonly planets: readonly ObservedPlanetV2[];
  readonly deckSummary: ObservedDeckSummary | null;
  readonly waitingOn: readonly ObservedPendingOpponentV2[];
  readonly hasActiveDecision: boolean;
  /** Viewer's OWN active decision kind (strictly `null` when viewer does not hold the active prompt). */
  readonly activeDecisionKind?: DecisionKind | null;
  /** Viewer's OWN monotonic prompt ordinal (strictly `null` when viewer does not hold the active prompt). */
  readonly activeDecisionOrdinal?: number | null;
  readonly hq: ObservedHqViewV2;
  readonly terminalOutcome: ObservedTerminalOutcome | null;
}

export interface ObservationBatch {
  readonly role: Role;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly events: readonly ObservationEvent[];
  readonly snapshot: ObservedStateV2;
}

/**
 * Manifest-index lookup tables so public entities ALWAYS sort by manifest declaration
 * index rather than by entity ID strings (R4 ID-Renaming Invariance).
 */
export interface ManifestOrderMaps {
  readonly planetIndex: ReadonlyMap<string, number>;
  readonly environIndex: ReadonlyMap<string, number>;
  readonly unitTemplateIndex: ReadonlyMap<string, number>;
  readonly operativeIndex: ReadonlyMap<string, number>;
}

export function buildManifestOrderMaps(catalog?: PublicCatalog): ManifestOrderMaps {
  const planetIndex = new Map<string, number>();
  const environIndex = new Map<string, number>();
  const unitTemplateIndex = new Map<string, number>();
  const operativeIndex = new Map<string, number>();

  if (catalog !== undefined) {
    let pIdx = 0;
    let eIdx = 0;
    for (const system of catalog.systems) {
      for (const planet of system.planets) {
        if (!planetIndex.has(planet.id)) {
          planetIndex.set(planet.id, pIdx);
          pIdx += 1;
        }
        for (const env of planet.environs) {
          if (!environIndex.has(env.id)) {
            environIndex.set(env.id, eIdx);
            eIdx += 1;
          }
        }
      }
    }
    for (let i = 0; i < catalog.units.length; i += 1) {
      unitTemplateIndex.set(catalog.units[i]!.id, i);
    }
    for (let i = 0; i < catalog.characters.length; i += 1) {
      operativeIndex.set(catalog.characters[i]!.id, i);
    }
  }

  return { planetIndex, environIndex, unitTemplateIndex, operativeIndex };
}

/**
 * Sorts public entities strictly by their manifest declaration index.
 * Preserves original relative order when indices tie or are absent (never compares ID strings).
 */
export function sortByManifestIndex<T>(
  items: readonly T[],
  getKey: (item: T) => string,
  indexMap: ReadonlyMap<string, number>,
): T[] {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      manifestIdx: indexMap.get(getKey(item)) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => {
      if (a.manifestIdx !== b.manifestIdx) {
        return a.manifestIdx - b.manifestIdx;
      }
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

interface ActiveHandleEntry {
  readonly handle: string;
  readonly firstObservedSeq: number;
  readonly lastCount: number;
}

/**
 * Viewer-local ephemeral handle table for concealed stacks.
 * Strictly rotates the handle whenever contact is lost (count drops to 0) or the stack is
 * explicitly marked reconcealed/lost-contact.
 */
export class EphemeralHandleTable {
  readonly #role: Role;
  #nextHandleOrdinal = 1;
  readonly #activeByKey = new Map<string, ActiveHandleEntry>();

  constructor(role: Role) {
    this.#role = role;
  }

  #key(environId: EnvironId, stackRole: Role): string {
    return `${environId}::${stackRole}`;
  }

  /**
   * Synchronizes the set of currently visible concealed stacks for one observation step.
   * Any previously tracked stack missing from `presentKeys` loses contact and will receive
   * a fresh rotated handle if a concealed stack later appears in that environ.
   */
  syncFrame(
    presentStacks: readonly {
      readonly environId: EnvironId;
      readonly role: Role;
      readonly count: number;
      readonly forceRotate?: boolean;
    }[],
    obsSeq: number,
  ): ReadonlyMap<string, { readonly handle: string; readonly firstObservedSeq: number }> {
    const presentKeySet = new Set<string>();
    const result = new Map<string, { readonly handle: string; readonly firstObservedSeq: number }>();

    for (const st of presentStacks) {
      if (st.count <= 0) {
        continue;
      }
      const key = this.#key(st.environId, st.role);
      presentKeySet.add(key);

      const existing = this.#activeByKey.get(key);
      if (existing === undefined || st.forceRotate === true) {
        const prefix = this.#role === "insurgent" ? "ih" : "hh";
        const handle = `${prefix}_stack_${this.#nextHandleOrdinal}`;
        this.#nextHandleOrdinal += 1;
        const entry: ActiveHandleEntry = {
          handle,
          firstObservedSeq: obsSeq,
          lastCount: st.count,
        };
        this.#activeByKey.set(key, entry);
        result.set(key, { handle: entry.handle, firstObservedSeq: entry.firstObservedSeq });
      } else {
        const updated: ActiveHandleEntry = {
          handle: existing.handle,
          firstObservedSeq: existing.firstObservedSeq,
          lastCount: st.count,
        };
        this.#activeByKey.set(key, updated);
        result.set(key, { handle: updated.handle, firstObservedSeq: updated.firstObservedSeq });
      }
    }

    // Drop any key that lost contact (count === 0 or revealed) so future reappearance rotates handle.
    for (const trackedKey of [...this.#activeByKey.keys()]) {
      if (!presentKeySet.has(trackedKey)) {
        this.#activeByKey.delete(trackedKey);
      }
    }

    return result;
  }

  /**
   * Explicitly marks contact lost (e.g., stack revealed or reconcealed) for `(environId, stackRole)`.
   */
  markContactLost(environId: EnvironId, stackRole: Role): void {
    this.#activeByKey.delete(this.#key(environId, stackRole));
  }

  getActiveHandle(environId: EnvironId, stackRole: Role): string | null {
    return this.#activeByKey.get(this.#key(environId, stackRole))?.handle ?? null;
  }

  clone(): EphemeralHandleTable {
    const copy = new EphemeralHandleTable(this.#role);
    copy.#nextHandleOrdinal = this.#nextHandleOrdinal;
    for (const [k, v] of this.#activeByKey.entries()) {
      copy.#activeByKey.set(k, { ...v });
    }
    return copy;
  }

  serialize(): {
    readonly role: Role;
    readonly nextHandleOrdinal: number;
    readonly activeByKey: Readonly<Record<string, ActiveHandleEntry>>;
  } {
    const activeByKey: Record<string, ActiveHandleEntry> = {};
    for (const [k, v] of this.#activeByKey.entries()) {
      activeByKey[k] = { ...v };
    }
    return {
      role: this.#role,
      nextHandleOrdinal: this.#nextHandleOrdinal,
      activeByKey,
    };
  }

  static restore(raw: {
    readonly role: Role;
    readonly nextHandleOrdinal: number;
    readonly activeByKey: Readonly<Record<string, ActiveHandleEntry>>;
  }): EphemeralHandleTable {
    const table = new EphemeralHandleTable(raw.role);
    table.#nextHandleOrdinal = raw.nextHandleOrdinal;
    for (const [k, v] of Object.entries(raw.activeByKey)) {
      table.#activeByKey.set(k, { ...v });
    }
    return table;
  }
}

export interface ToObservedStateV2Options {
  readonly obsSeq: number;
  readonly tier?: RulesTier;
  readonly hqMode?: HqMode;
  readonly hqViewOverride?: ObservedHqViewV2;
  readonly orderMaps?: ManifestOrderMaps;
  readonly handleTable?: EphemeralHandleTable;
  readonly hasActiveDecision?: boolean;
  readonly activeDecisionKind?: DecisionKind | null;
  readonly activeDecisionOrdinal?: number | null;
  readonly turnSlot?: 1 | 2 | 3 | 4;
  readonly playerTurnOrdinal?: number;
  readonly eliminatedOperativesByRole?: Readonly<Record<Role, number>>;
  readonly movedUnitIds?: readonly string[];
  readonly movedOperativeIds?: readonly string[];
  readonly searchResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly rebellion?: RebellionContinuation | null;
  readonly campSweepContext?: Readonly<Record<string, unknown>> | null;
  readonly prisonerContext?: Readonly<Record<string, unknown>> | null;
  readonly bonusOrderContext?: Readonly<Record<string, unknown>> | null;
  readonly transit?: ObservedTransit | null;
  readonly lossContext?: Readonly<Record<string, unknown>> | null;
  readonly optionContext?: Readonly<Record<string, unknown>> | null;
  readonly rewardContext?: Readonly<Record<string, unknown>> | null;
  readonly leaderContext?: Readonly<Record<string, unknown>> | null;
  readonly itemResponseContext?: Readonly<Record<string, unknown>> | null;
  readonly reorganizationContext?: Readonly<Record<string, unknown>> | null;
  readonly reactionContext?: Readonly<Record<string, unknown>> | null;
  readonly operativeCombatContext?: Readonly<Record<string, unknown>> | null;
  readonly eventOptOuts?: readonly string[];
  readonly missionEventHistory?: readonly string[];
  readonly missionDraw?: { readonly environId: string; readonly drawCount: number; readonly drawLimit: number; readonly drawnPlanetLoyalty?: number; readonly interruptedCardId?: string } | null;
  readonly resolvedCombatEnvironIds?: readonly string[];
  readonly setupPool?: readonly { readonly id: string; readonly templateId: string }[];
  readonly consumedSearcherIds?: readonly string[];
  readonly resolvedSearchKeys?: readonly string[];
  readonly taxationResolvedThisTurn?: boolean;
}

/**
 * Projects a Phase 1 `ObservedState` into a strict V2 `ObservedStateV2`:
 * - Strips global `revision`, `viewRevision`, `actionCount`, and opponent live HQ flags.
 * - Orders public entities strictly by manifest declaration index.
 * - Assigns rotating viewer-local ephemeral handles to concealed stacks, sorted by `firstObservedSeq`.
 * - Projects pending opponent decisions solely as `{ role, waiting: true }`.
 */
export function toObservedStateV2(
  legacy: ObservedState,
  options: ToObservedStateV2Options,
): ObservedStateV2 {
  const tier: RulesTier = options.tier ?? "star_system";
  const hqMode: HqMode = options.hqMode ?? "disabled";
  const orderMaps = options.orderMaps ?? buildManifestOrderMaps();
  const handleTable = options.handleTable ?? new EphemeralHandleTable(legacy.viewerRole);

  // Collect all present concealed stacks in this snapshot so handle rotation is atomic per frame.
  const presentStacks: {
    readonly environId: EnvironId;
    readonly role: Role;
    readonly count: number;
  }[] = [];
  for (const planet of legacy.planets ?? []) {
    for (const env of planet.environs) {
      for (const mil of env.military) {
        if (mil.kind === "concealed_stack" && mil.count > 0) {
          presentStacks.push({ environId: mil.environId, role: mil.role, count: mil.count });
        }
      }
    }
  }
  const activeHandles = handleTable.syncFrame(presentStacks, options.obsSeq);

  const orderedPlanets: ObservedPlanetV2[] = sortByManifestIndex(
    legacy.planets ?? [],
    (p) => p.id,
    orderMaps.planetIndex,
  ).map((planet) => {
    const orderedEnvirons: ObservedEnvironV2[] = sortByManifestIndex(
      planet.environs,
      (e) => e.id,
      orderMaps.environIndex,
    ).map((env) => {
      const revealed: ObservedRevealedUnit[] = [];
      const concealed: ObservedConcealedStackV2[] = [];

      for (const mil of env.military) {
        if (mil.kind === "revealed_unit") {
          revealed.push({ ...mil });
        } else if (mil.count > 0) {
          const handleInfo = activeHandles.get(`${mil.environId}::${mil.role}`);
          concealed.push({
            kind: "concealed_stack",
            handle: handleInfo?.handle ?? `h_${mil.role}_${options.obsSeq}`,
            firstObservedSeq: handleInfo?.firstObservedSeq ?? options.obsSeq,
            environId: mil.environId,
            role: mil.role,
            count: mil.count,
          });
        }
      }

      const sortedRevealed = sortByManifestIndex(
        revealed,
        (u) => u.templateId,
        orderMaps.unitTemplateIndex,
      );
      const sortedConcealed = [...concealed].sort(
        (a, b) => a.firstObservedSeq - b.firstObservedSeq,
      );
      const sortedOperatives = sortByManifestIndex(
        env.operatives.map((o) => deepCloneJson(o)),
        (o) => o.id,
        orderMaps.operativeIndex,
      );

      return {
        id: env.id,
        planetId: env.planetId,
        military: [...sortedRevealed, ...sortedConcealed],
        operatives: sortedOperatives,
        missionGroups: env.missionGroups.map((g) => deepCloneJson(g)),
        hasInsurgentCamp: env.hasInsurgentCamp,
        ...(env.campUsableTurn !== undefined && { campUsableTurn: env.campUsableTurn }),
        reactionStatus: env.reactionStatus,
      };
    });

    return {
      id: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environs: orderedEnvirons,
    };
  });

  // Pending opponent decisions: ONLY `{ role, waiting: true }` (no DecisionKind or nesting depth).
  const waitingRoles = new Set<Role>();
  for (const pd of legacy.pendingDecisions) {
    if (pd.role !== legacy.viewerRole) {
      waitingRoles.add(pd.role);
    }
  }
  const waitingOn: ObservedPendingOpponentV2[] = (["insurgent", "hegemony"] as const)
    .filter((r) => waitingRoles.has(r))
    .map((role) => ({ role, waiting: true as const }));

  const hasActiveDecision =
    options.hasActiveDecision ??
    ((legacy.visiblePrompts !== undefined && legacy.visiblePrompts.length > 0) ||
      legacy.pendingDecisions.some((pd) => pd.role === legacy.viewerRole));

  const hq: ObservedHqViewV2 =
    options.hqViewOverride !== undefined
      ? deepCloneJson(options.hqViewOverride)
      : buildDefaultHqView(legacy, hqMode);

  return {
    viewerRole: legacy.viewerRole,
    campaignId: legacy.campaignId,
    scenarioId: legacy.scenarioId,
    tier,
    obsSeq: options.obsSeq,
    turn: legacy.turn,
    phase: legacy.phase,
    activeTurnRole: legacy.turnContext?.activeTurnRole ?? "insurgent",
    turnLimit: legacy.turnContext?.turnLimit ?? 6,
    ...(options.turnSlot !== undefined ? { turnSlot: options.turnSlot } : {}),
    ...(options.playerTurnOrdinal !== undefined
      ? { playerTurnOrdinal: options.playerTurnOrdinal }
      : {}),
    intelObjective: legacy.turnContext
      ? {
          insurgent: legacy.turnContext.intelObjective.insurgent,
          hegemony: legacy.turnContext.intelObjective.hegemony,
        }
      : { insurgent: false, hegemony: false },
    ...(options.eliminatedOperativesByRole !== undefined
      ? {
          eliminatedOperativesByRole: {
            insurgent: options.eliminatedOperativesByRole.insurgent,
            hegemony: options.eliminatedOperativesByRole.hegemony,
          },
        }
      : {}),
    ...(options.movedUnitIds !== undefined ? { movedUnitIds: [...options.movedUnitIds] } : {}),
    ...(options.movedOperativeIds !== undefined ? { movedOperativeIds: [...options.movedOperativeIds] } : {}),
    ...(options.eventOptOuts && { eventOptOuts: [...options.eventOptOuts] }),
    ...(options.missionEventHistory && { missionEventHistory: [...options.missionEventHistory] }),
    ...(options.missionDraw !== undefined ? { missionDraw: options.missionDraw && { ...options.missionDraw } } : {}),
    ...(options.searchResponseContext !== undefined ? { searchResponseContext: deepCloneJson(options.searchResponseContext) } : {}),
    ...(options.rebellion !== undefined ? { rebellion: deepCloneJson(options.rebellion) } : {}),
    ...(options.campSweepContext !== undefined ? { campSweepContext: deepCloneJson(options.campSweepContext) } : {}),
    ...(options.prisonerContext !== undefined ? { prisonerContext: deepCloneJson(options.prisonerContext) } : {}),
    ...(options.bonusOrderContext !== undefined ? { bonusOrderContext: deepCloneJson(options.bonusOrderContext) } : {}),
    ...(options.transit !== undefined ? { transit: deepCloneJson(options.transit) } : {}),
    ...(options.lossContext !== undefined ? { lossContext: deepCloneJson(options.lossContext) } : {}),
    ...(options.optionContext !== undefined ? { optionContext: deepCloneJson(options.optionContext) } : {}),
    ...(options.rewardContext !== undefined ? { rewardContext: deepCloneJson(options.rewardContext) } : {}),
    ...(options.leaderContext !== undefined ? { leaderContext: deepCloneJson(options.leaderContext) } : {}),
    ...(options.itemResponseContext !== undefined ? { itemResponseContext: deepCloneJson(options.itemResponseContext) } : {}),
    ...(options.reorganizationContext !== undefined ? { reorganizationContext: deepCloneJson(options.reorganizationContext) } : {}),
    ...(options.reactionContext !== undefined ? { reactionContext: deepCloneJson(options.reactionContext) } : {}),
    ...(options.operativeCombatContext !== undefined ? { operativeCombatContext: deepCloneJson(options.operativeCombatContext) } : {}),
    ...(options.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...options.resolvedCombatEnvironIds] }
      : {}),
    ...(options.setupPool !== undefined
      ? { setupPool: [...options.setupPool] }
      : {}),
    ...(options.consumedSearcherIds !== undefined
      ? { consumedSearcherIds: [...options.consumedSearcherIds] }
      : {}),
    ...(options.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...options.resolvedSearchKeys] }
      : {}),
    ...(options.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: options.taxationResolvedThisTurn }
      : {}),
    planets: orderedPlanets,
    deckSummary: legacy.deckSummary ? { ...legacy.deckSummary } : null,
    waitingOn,
    hasActiveDecision,
    ...(options.activeDecisionKind !== undefined
      ? { activeDecisionKind: options.activeDecisionKind }
      : {}),
    ...(options.activeDecisionOrdinal !== undefined
      ? { activeDecisionOrdinal: options.activeDecisionOrdinal }
      : {}),
    hq,
    terminalOutcome: legacy.terminalOutcome ? deepCloneJson(legacy.terminalOutcome) : null,
  };
}

function buildDefaultHqView(legacy: ObservedState, hqMode: HqMode): ObservedHqViewV2 {
  if (hqMode === "disabled") {
    return { mode: "disabled" };
  }
  if (legacy.viewerRole === "insurgent") {
    return {
      mode: hqMode,
      role: "insurgent",
      locationEnvironId: legacy.knownSecretBaseLocationId,
      locationPlanetId: null,
      hqRevealed: legacy.secretBaseRevealed,
      destroyed: false,
      inTransitDestinationPlanetId: null,
      cooldownRemainingPlayerTurns: 0,
      privateBalance: null,
    };
  }
  if (hqMode === "fixed_baseline") {
    return {
      mode: "fixed_baseline",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      disclosedLocationEnvironId: legacy.secretBaseRevealed
        ? legacy.knownSecretBaseLocationId
        : null,
      excludedPlanetIds: [],
    };
  }
  // relocatable_extension: Hegemony NEVER receives live hqRevealed or knownSecretBaseLocationId.
  return {
    mode: "relocatable_extension",
    role: "hegemony",
    hqExists: true,
    destroyed: false,
    excludedPlanetIds: [],
    immutableFacts: [],
  };
}

/**
 * Recursively strips any forbidden V2 keys (`revision`, `actionCount`, `decisionToken`, etc.)
 * from an arbitrary JSON payload.
 */
export function stripForbiddenV2Keys<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripForbiddenV2Keys(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_V2_OBSERVATION_KEYS.has(key)) {
      continue;
    }
    if (val !== undefined) {
      out[key] = stripForbiddenV2Keys(val);
    }
  }
  return out as T;
}

function applyObservationPatch(
  state: ObservedStateV2,
  evt: ObservationEvent,
  patch: Partial<ObservedStateV2>,
): ObservedStateV2 {
  return {
    ...state,
    obsSeq: evt.seq,
    turn: evt.turn,
    phase: evt.phase,
    ...(patch.activeTurnRole !== undefined ? { activeTurnRole: patch.activeTurnRole } : {}),
    ...(patch.turnLimit !== undefined ? { turnLimit: patch.turnLimit } : {}),
    ...(patch.turnSlot !== undefined ? { turnSlot: patch.turnSlot } : {}),
    ...(patch.playerTurnOrdinal !== undefined
      ? { playerTurnOrdinal: patch.playerTurnOrdinal }
      : {}),
    ...(patch.intelObjective !== undefined
      ? { intelObjective: deepCloneJson(patch.intelObjective) }
      : {}),
    ...(patch.eliminatedOperativesByRole !== undefined
      ? { eliminatedOperativesByRole: deepCloneJson(patch.eliminatedOperativesByRole) }
      : {}),
    ...(patch.movedUnitIds !== undefined ? { movedUnitIds: [...patch.movedUnitIds] } : {}),
    ...(patch.movedOperativeIds !== undefined ? { movedOperativeIds: [...patch.movedOperativeIds] } : {}),
    ...(patch.eventOptOuts && { eventOptOuts: [...patch.eventOptOuts] }),
    ...(patch.missionEventHistory && { missionEventHistory: [...patch.missionEventHistory] }),
    ...(patch.missionDraw !== undefined ? { missionDraw: patch.missionDraw && { ...patch.missionDraw } } : {}),
    ...(patch.searchResponseContext !== undefined ? { searchResponseContext: deepCloneJson(patch.searchResponseContext) } : {}),
    ...(patch.rebellion !== undefined ? { rebellion: deepCloneJson(patch.rebellion) } : {}),
    ...(patch.campSweepContext !== undefined ? { campSweepContext: deepCloneJson(patch.campSweepContext) } : {}),
    ...(patch.prisonerContext !== undefined ? { prisonerContext: deepCloneJson(patch.prisonerContext) } : {}),
    ...(patch.bonusOrderContext !== undefined ? { bonusOrderContext: deepCloneJson(patch.bonusOrderContext) } : {}),
    ...(patch.transit !== undefined ? { transit: deepCloneJson(patch.transit) } : {}),
    ...(patch.lossContext !== undefined ? { lossContext: deepCloneJson(patch.lossContext) } : {}),
    ...(patch.optionContext !== undefined ? { optionContext: deepCloneJson(patch.optionContext) } : {}),
    ...(patch.rewardContext !== undefined ? { rewardContext: deepCloneJson(patch.rewardContext) } : {}),
    ...(patch.leaderContext !== undefined ? { leaderContext: deepCloneJson(patch.leaderContext) } : {}),
    ...(patch.itemResponseContext !== undefined ? { itemResponseContext: deepCloneJson(patch.itemResponseContext) } : {}),
    ...(patch.reorganizationContext !== undefined ? { reorganizationContext: deepCloneJson(patch.reorganizationContext) } : {}),
    ...(patch.reactionContext !== undefined ? { reactionContext: deepCloneJson(patch.reactionContext) } : {}),
    ...(patch.operativeCombatContext !== undefined ? { operativeCombatContext: deepCloneJson(patch.operativeCombatContext) } : {}),
    ...(patch.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...patch.resolvedCombatEnvironIds] }
      : {}),
    ...(patch.phasingDeclinedCombatEnvironIds !== undefined
      ? { phasingDeclinedCombatEnvironIds: [...patch.phasingDeclinedCombatEnvironIds] }
      : {}),
    ...(patch.setupPool !== undefined
      ? { setupPool: [...patch.setupPool] }
      : {}),
    ...(patch.consumedSearcherIds !== undefined
      ? { consumedSearcherIds: [...patch.consumedSearcherIds] }
      : {}),
    ...(patch.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...patch.resolvedSearchKeys] }
      : {}),
    ...(patch.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: patch.taxationResolvedThisTurn }
      : {}),
    ...(patch.planets !== undefined ? { planets: deepCloneJson(patch.planets) } : {}),
    ...(patch.deckSummary !== undefined
      ? { deckSummary: patch.deckSummary === null ? null : deepCloneJson(patch.deckSummary) }
      : {}),
    ...(patch.waitingOn !== undefined ? { waitingOn: deepCloneJson(patch.waitingOn) } : {}),
    ...(patch.hasActiveDecision !== undefined
      ? { hasActiveDecision: patch.hasActiveDecision }
      : {}),
    ...(patch.activeDecisionKind !== undefined
      ? { activeDecisionKind: patch.activeDecisionKind }
      : {}),
    ...(patch.activeDecisionOrdinal !== undefined
      ? { activeDecisionOrdinal: patch.activeDecisionOrdinal }
      : {}),
    ...(patch.hq !== undefined ? { hq: deepCloneJson(patch.hq) } : {}),
    ...(patch.terminalOutcome !== undefined
      ? {
          terminalOutcome:
            patch.terminalOutcome === null ? null : deepCloneJson(patch.terminalOutcome),
        }
      : {}),
  };
}

/**
 * Pure observation fold: applies a sequence of `ObservationEvent`s onto `base`,
 * guaranteeing `foldObservations(base, events[0..n])` deep-equals `snapshot` on all
 * observable fields.
 */
export function foldObservations(
  base: ObservedStateV2,
  events: readonly ObservationEvent[],
): ObservedStateV2 {
  let state = deepCloneJson(base);

  for (const evt of events) {
    const body = evt.body;
    switch (evt.kind) {
      case "state.init": {
        const snapshot = body["snapshot"] as ObservedStateV2 | undefined;
        if (snapshot !== undefined) {
          state = deepCloneJson(snapshot);
        }
        break;
      }
      case "turn.advanced": {
        state = {
          ...state,
          obsSeq: evt.seq,
          turn: typeof body["turn"] === "number" ? body["turn"] : evt.turn,
          phase: typeof body["phase"] === "string" ? body["phase"] : evt.phase,
          activeTurnRole:
            body["activeTurnRole"] === "insurgent" || body["activeTurnRole"] === "hegemony"
              ? body["activeTurnRole"]
              : state.activeTurnRole,
        };
        break;
      }
      case "phase.changed": {
        state = {
          ...state,
          obsSeq: evt.seq,
          turn: evt.turn,
          phase: typeof body["phase"] === "string" ? body["phase"] : evt.phase,
          activeTurnRole:
            body["activeTurnRole"] === "insurgent" || body["activeTurnRole"] === "hegemony"
              ? body["activeTurnRole"]
              : state.activeTurnRole,
        };
        break;
      }
      case "game.conceded":
      case "game.ended": {
        const patchObj = body["patch"] as Partial<ObservedStateV2> | undefined;
        const patched = patchObj !== undefined ? applyObservationPatch(state, evt, patchObj) : state;
        const outcome =
          (body["terminalOutcome"] as ObservedTerminalOutcome | null | undefined) ??
          patchObj?.terminalOutcome;
        state = {
          ...patched,
          obsSeq: evt.seq,
          turn: evt.turn,
          phase: evt.phase,
          waitingOn: [],
          hasActiveDecision: false,
          ...(patched.activeDecisionKind !== undefined ? { activeDecisionKind: null } : {}),
          ...(patched.activeDecisionOrdinal !== undefined ? { activeDecisionOrdinal: null } : {}),
          terminalOutcome: outcome !== undefined ? deepCloneJson(outcome) : patched.terminalOutcome,
        };
        break;
      }
      case "observation.delta":
      default: {
        // Non-delta role-visible domain events (e.g. search.resolved, combat.resolved)
        // advance `obsSeq` while leaving the folded snapshot state unchanged.
        if (evt.kind !== "observation.delta" && body["patch"] === undefined) {
          state = {
            ...state,
            obsSeq: evt.seq,
            turn: evt.turn,
            phase: evt.phase,
          };
          break;
        }
        const patch = (body["patch"] ?? body) as Partial<ObservedStateV2>;
        state = applyObservationPatch(state, evt, patch);
        break;
      }
    }
  }

  return state;
}

/**
 * Computes a clean, gap-free `ObservationEvent` representing the observable transition
 * from `prev` to `next`, ensuring `foldObservations(prev, [event])` deep-equals `next`.
 */
export function createObservationDeltaEvent(
  prev: ObservedStateV2,
  next: ObservedStateV2,
  seq: number,
  kind = "observation.delta",
  causeSeq?: number,
): ObservationEvent {
  const patch: Record<string, unknown> = {};

  if (prev.activeTurnRole !== next.activeTurnRole) {
    patch["activeTurnRole"] = next.activeTurnRole;
  }
  if (prev.turnLimit !== next.turnLimit) {
    patch["turnLimit"] = next.turnLimit;
  }
  if (prev.turnSlot !== next.turnSlot && next.turnSlot !== undefined) {
    patch["turnSlot"] = next.turnSlot;
  }
  if (prev.playerTurnOrdinal !== next.playerTurnOrdinal && next.playerTurnOrdinal !== undefined) {
    patch["playerTurnOrdinal"] = next.playerTurnOrdinal;
  }
  if (JSON.stringify(prev.intelObjective) !== JSON.stringify(next.intelObjective)) {
    patch["intelObjective"] = deepCloneJson(next.intelObjective);
  }
  if (
    JSON.stringify(prev.eliminatedOperativesByRole) !==
      JSON.stringify(next.eliminatedOperativesByRole) &&
    next.eliminatedOperativesByRole !== undefined
  ) {
    patch["eliminatedOperativesByRole"] = deepCloneJson(next.eliminatedOperativesByRole);
  }
  if (next.movedOperativeIds !== undefined && JSON.stringify(prev.movedOperativeIds) !== JSON.stringify(next.movedOperativeIds)) {
    patch["movedOperativeIds"] = [...next.movedOperativeIds];
  }
  if (next.searchResponseContext !== undefined &&
      JSON.stringify(prev.searchResponseContext) !== JSON.stringify(next.searchResponseContext)) {
    patch["searchResponseContext"] = deepCloneJson(next.searchResponseContext);
  }
  if (next.rebellion !== undefined &&
      JSON.stringify(prev.rebellion) !== JSON.stringify(next.rebellion)) {
    patch["rebellion"] = deepCloneJson(next.rebellion);
  }
  if (next.campSweepContext !== undefined &&
      JSON.stringify(prev.campSweepContext) !== JSON.stringify(next.campSweepContext)) {
    patch["campSweepContext"] = deepCloneJson(next.campSweepContext);
  }
  if (next.prisonerContext !== undefined &&
      JSON.stringify(prev.prisonerContext) !== JSON.stringify(next.prisonerContext)) {
    patch["prisonerContext"] = deepCloneJson(next.prisonerContext);
  }
  if (next.bonusOrderContext !== undefined &&
      JSON.stringify(prev.bonusOrderContext) !== JSON.stringify(next.bonusOrderContext)) {
    patch["bonusOrderContext"] = deepCloneJson(next.bonusOrderContext);
  }
  if (next.transit !== undefined &&
      JSON.stringify(prev.transit) !== JSON.stringify(next.transit)) {
    patch["transit"] = deepCloneJson(next.transit);
  }
  if (next.lossContext !== undefined &&
      JSON.stringify(prev.lossContext) !== JSON.stringify(next.lossContext)) {
    patch["lossContext"] = deepCloneJson(next.lossContext);
  }
  if (next.optionContext !== undefined &&
      JSON.stringify(prev.optionContext) !== JSON.stringify(next.optionContext)) {
    patch["optionContext"] = deepCloneJson(next.optionContext);
  }
  if (next.rewardContext !== undefined &&
      JSON.stringify(prev.rewardContext) !== JSON.stringify(next.rewardContext)) {
    patch["rewardContext"] = deepCloneJson(next.rewardContext);
  }
  if (next.leaderContext !== undefined &&
      JSON.stringify(prev.leaderContext) !== JSON.stringify(next.leaderContext)) {
    patch["leaderContext"] = deepCloneJson(next.leaderContext);
  }
  if (next.itemResponseContext !== undefined &&
      JSON.stringify(prev.itemResponseContext) !== JSON.stringify(next.itemResponseContext)) {
    patch["itemResponseContext"] = deepCloneJson(next.itemResponseContext);
  }
  if (next.reorganizationContext !== undefined &&
      JSON.stringify(prev.reorganizationContext) !== JSON.stringify(next.reorganizationContext)) {
    patch["reorganizationContext"] = deepCloneJson(next.reorganizationContext);
  }
  if (next.reactionContext !== undefined &&
      JSON.stringify(prev.reactionContext) !== JSON.stringify(next.reactionContext)) {
    patch["reactionContext"] = deepCloneJson(next.reactionContext);
  }
  if (next.operativeCombatContext !== undefined &&
      JSON.stringify(prev.operativeCombatContext) !== JSON.stringify(next.operativeCombatContext)) {
    patch["operativeCombatContext"] = deepCloneJson(next.operativeCombatContext);
  }
  if (next.eventOptOuts && JSON.stringify(prev.eventOptOuts) !== JSON.stringify(next.eventOptOuts)) {
    patch["eventOptOuts"] = [...next.eventOptOuts];
  }
  if (next.missionEventHistory && JSON.stringify(prev.missionEventHistory) !== JSON.stringify(next.missionEventHistory)) {
    patch["missionEventHistory"] = [...next.missionEventHistory];
  }
  if (next.missionDraw !== undefined && JSON.stringify(prev.missionDraw) !== JSON.stringify(next.missionDraw)) {
    patch["missionDraw"] = next.missionDraw && { ...next.missionDraw };
  }
  if (
    JSON.stringify(prev.movedUnitIds) !== JSON.stringify(next.movedUnitIds) &&
    next.movedUnitIds !== undefined
  ) {
    patch["movedUnitIds"] = [...next.movedUnitIds];
  }
  if (
    JSON.stringify(prev.resolvedCombatEnvironIds) !== JSON.stringify(next.resolvedCombatEnvironIds) &&
    next.resolvedCombatEnvironIds !== undefined
  ) {
    patch["resolvedCombatEnvironIds"] = [...next.resolvedCombatEnvironIds];
  }
  if (
    JSON.stringify(prev.phasingDeclinedCombatEnvironIds) !==
      JSON.stringify(next.phasingDeclinedCombatEnvironIds) &&
    next.phasingDeclinedCombatEnvironIds !== undefined
  ) {
    patch["phasingDeclinedCombatEnvironIds"] = [...next.phasingDeclinedCombatEnvironIds];
  }
  if (next.setupPool !== undefined && JSON.stringify(prev.setupPool) !== JSON.stringify(next.setupPool)) {
    patch["setupPool"] = [...next.setupPool];
  }
  if (next.consumedSearcherIds !== undefined &&
      JSON.stringify(prev.consumedSearcherIds) !== JSON.stringify(next.consumedSearcherIds)) {
    patch["consumedSearcherIds"] = [...next.consumedSearcherIds];
  }
  if (
    JSON.stringify(prev.resolvedSearchKeys) !== JSON.stringify(next.resolvedSearchKeys) &&
    next.resolvedSearchKeys !== undefined
  ) {
    patch["resolvedSearchKeys"] = [...next.resolvedSearchKeys];
  }
  if (
    prev.taxationResolvedThisTurn !== next.taxationResolvedThisTurn &&
    next.taxationResolvedThisTurn !== undefined
  ) {
    patch["taxationResolvedThisTurn"] = next.taxationResolvedThisTurn;
  }
  if (JSON.stringify(prev.planets) !== JSON.stringify(next.planets)) {
    patch["planets"] = deepCloneJson(next.planets);
  }
  if (JSON.stringify(prev.deckSummary) !== JSON.stringify(next.deckSummary)) {
    patch["deckSummary"] = next.deckSummary === null ? null : deepCloneJson(next.deckSummary);
  }
  if (JSON.stringify(prev.waitingOn) !== JSON.stringify(next.waitingOn)) {
    patch["waitingOn"] = deepCloneJson(next.waitingOn);
  }
  if (prev.hasActiveDecision !== next.hasActiveDecision) {
    patch["hasActiveDecision"] = next.hasActiveDecision;
  }
  if (prev.activeDecisionKind !== next.activeDecisionKind && next.activeDecisionKind !== undefined) {
    patch["activeDecisionKind"] = next.activeDecisionKind;
  }
  if (
    prev.activeDecisionOrdinal !== next.activeDecisionOrdinal &&
    next.activeDecisionOrdinal !== undefined
  ) {
    patch["activeDecisionOrdinal"] = next.activeDecisionOrdinal;
  }
  if (JSON.stringify(prev.hq) !== JSON.stringify(next.hq)) {
    patch["hq"] = deepCloneJson(next.hq);
  }
  if (JSON.stringify(prev.terminalOutcome) !== JSON.stringify(next.terminalOutcome)) {
    patch["terminalOutcome"] =
      next.terminalOutcome === null ? null : deepCloneJson(next.terminalOutcome);
  }

  return {
    seq,
    turn: next.turn,
    phase: next.phase,
    ...(causeSeq !== undefined ? { causeSeq } : {}),
    kind,
    body: { patch },
  };
}
