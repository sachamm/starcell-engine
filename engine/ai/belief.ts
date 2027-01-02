import { compareOrdinal } from "../core/canonical.js";
import type { ObservedState, PublicCatalog, Role } from "../core/client.js";
import type { EnvironId } from "../core/ids.js";
import {
  resolveEffectiveProvincePoolLimit,
  resolveEffectiveUnitTemplate,
} from "../core/unit-resolve.js";

/**
 * Public belief estimate for a concealed opponent military stack in a single Environ.
 * Derived strictly from ObservedState + PublicCatalog (never peeks at hidden GameState).
 */
export interface ConcealedStackEstimate {
  readonly environId: EnvironId;
  readonly count: number;
  readonly expectedStrength: number;
  readonly minStrength: number;
  readonly maxStrength: number;
  readonly lastObservedTurn: number;
}

export interface ConcealedStackBeliefSnapshot {
  readonly observerRole: Role;
  readonly estimates: readonly ConcealedStackEstimate[];
}

interface HiddenStrengthPrior {
  readonly minUnitStrength: number;
  readonly maxUnitStrength: number;
  readonly meanUnitStrength: number;
}

function computeHiddenStrengthPrior(observerRole: Role, catalog: PublicCatalog): HiddenStrengthPrior {
  const opponentRole: Role = observerRole === "insurgent" ? "hegemony" : "insurgent";
  const isProvince = catalog.ruleset.tier === "province";
  const hiddenTemplates = isProvince
    ? catalog.units
        .filter((u) => u.role === opponentRole && u.availableTiers.includes("province"))
        .map((u) => resolveEffectiveUnitTemplate(u, "province"))
        .filter((u) => u.hiddenStrength)
    : catalog.units.filter(
        (u) => u.role === opponentRole && u.hiddenStrength && u.availableTiers.includes(catalog.ruleset.tier),
      );

  if (hiddenTemplates.length === 0) {
    // Default Star System mobile prior (patrol=1, line=3 => mean=2)
    return {
      minUnitStrength: 1,
      maxUnitStrength: 3,
      meanUnitStrength: 2,
    };
  }

  let minUnitStrength = Number.POSITIVE_INFINITY;
  let maxUnitStrength = Number.NEGATIVE_INFINITY;
  let totalStrength = 0;
  let totalWeight = 0;

  const opponentFaction = catalog.factions.find((f) => f.role === opponentRole);

  for (const tpl of hiddenTemplates) {
    let poolLimit: number | undefined;
    if (isProvince) {
      poolLimit = resolveEffectiveProvincePoolLimit(catalog, opponentRole, tpl.id);
      // Non-strict packs treat omitted pool limit as Infinity (> 0); explicit <= 0 is excluded.
      if ((poolLimit ?? Number.POSITIVE_INFINITY) <= 0) {
        continue;
      }
    } else {
      const hasExplicitLimit =
        opponentFaction !== undefined && Object.hasOwn(opponentFaction.unitPoolLimits, tpl.id);
      poolLimit = hasExplicitLimit ? opponentFaction.unitPoolLimits[tpl.id] : undefined;
      // L-P2-11: Exclude zero-capacity templates from hidden-strength prior min/max/mean
      if (poolLimit !== undefined && poolLimit <= 0) {
        continue;
      }
    }
    if (tpl.environCombat < minUnitStrength) {
      minUnitStrength = tpl.environCombat;
    }
    if (tpl.environCombat > maxUnitStrength) {
      maxUnitStrength = tpl.environCombat;
    }
    const weight = poolLimit !== undefined ? poolLimit : 1;
    totalStrength += tpl.environCombat * weight;
    totalWeight += weight;
  }

  if (totalWeight === 0) {
    return {
      minUnitStrength: 1,
      maxUnitStrength: 3,
      meanUnitStrength: 2,
    };
  }

  return {
    minUnitStrength: Number.isFinite(minUnitStrength) ? minUnitStrength : 1,
    maxUnitStrength: Number.isFinite(maxUnitStrength) ? maxUnitStrength : 3,
    meanUnitStrength: totalStrength / totalWeight,
  };
}

/**
 * Deterministic public belief tracker for concealed opponent military stacks.
 */
export class ConcealedStackBeliefTracker {
  readonly #observerRole: Role;
  #estimates = new Map<EnvironId, ConcealedStackEstimate>();

  constructor(observerRole: Role) {
    this.#observerRole = observerRole;
  }

  update(observed: ObservedState, catalog: PublicCatalog): void {
    const prior = computeHiddenStrengthPrior(this.#observerRole, catalog);
    const opponentRole: Role = this.#observerRole === "insurgent" ? "hegemony" : "insurgent";
    const activeEnvirons = new Set<EnvironId>();

    // Optional public lastKnown hints (disclosed facts from prior reveals in the same Environ)
    // Filter by opponent role when present and deterministically select latest (observedSeq, observedTurn)
    const lastKnownStrengthByEnviron = new Map<
      EnvironId,
      { readonly strength: number; readonly seq: number; readonly turn: number }
    >();
    for (const snap of observed.lastKnown ?? []) {
      const factRole = snap.disclosedFacts["role"];
      if (factRole !== undefined && factRole !== opponentRole) {
        continue;
      }
      const strength = snap.disclosedFacts["revealedStrength"];
      if (
        snap.observedEnviron !== null &&
        typeof strength === "number" &&
        Number.isFinite(strength) &&
        strength >= 0
      ) {
        const prev = lastKnownStrengthByEnviron.get(snap.observedEnviron);
        const isNewer =
          prev === undefined ||
          snap.observedSeq > prev.seq ||
          (snap.observedSeq === prev.seq && snap.observedTurn > prev.turn);
        if (isNewer) {
          lastKnownStrengthByEnviron.set(snap.observedEnviron, {
            strength,
            seq: snap.observedSeq,
            turn: snap.observedTurn,
          });
        }
      }
    }

    for (const planet of observed.planets ?? []) {
      for (const environ of planet.environs) {
        let concealedCount = 0;
        for (const entry of environ.military) {
          if (entry.kind === "concealed_stack" && entry.role === opponentRole) {
            concealedCount += entry.count;
          }
        }
        if (concealedCount <= 0) {
          continue;
        }
        activeEnvirons.add(environ.id);

        const minStrength = concealedCount * prior.minUnitStrength;
        const maxStrength = concealedCount * prior.maxUnitStrength;
        const priorExpected = concealedCount * prior.meanUnitStrength;

        // Blend public prior with lastKnown disclosed strength if still bounded by [min, max]
        const hintEntry = lastKnownStrengthByEnviron.get(environ.id);
        let expectedStrength = priorExpected;
        if (hintEntry !== undefined && hintEntry.strength >= minStrength && hintEntry.strength <= maxStrength) {
          expectedStrength = priorExpected * 0.5 + hintEntry.strength * 0.5;
        }

        this.#estimates.set(environ.id, {
          environId: environ.id,
          count: concealedCount,
          expectedStrength,
          minStrength,
          maxStrength,
          lastObservedTurn: observed.turn,
        });
      }
    }

    for (const environId of [...this.#estimates.keys()]) {
      if (!activeEnvirons.has(environId)) {
        this.#estimates.delete(environId);
      }
    }
  }

  estimateStackStrength(environId: EnvironId): ConcealedStackEstimate | null {
    return this.#estimates.get(environId) ?? null;
  }

  getAllEstimates(): readonly ConcealedStackEstimate[] {
    return [...this.#estimates.values()].sort((a, b) => compareOrdinal(a.environId, b.environId));
  }

  snapshot(): ConcealedStackBeliefSnapshot {
    return {
      observerRole: this.#observerRole,
      estimates: this.getAllEstimates(),
    };
  }

  clear(): void {
    this.#estimates.clear();
  }

  restore(snapshot: ConcealedStackBeliefSnapshot): void {
    if (snapshot.observerRole !== this.#observerRole) {
      throw new RangeError(
        `Cannot restore belief snapshot for role "${snapshot.observerRole}" into "${this.#observerRole}" tracker.`,
      );
    }
    this.#estimates = new Map();
    for (const est of snapshot.estimates) {
      this.#estimates.set(est.environId, { ...est });
    }
  }
}
