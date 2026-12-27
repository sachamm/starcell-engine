/**
 * Phase 3.0 Public-Only `LegalActionSpace` reconstructible strictly from
 * `(ObservedStateV2, PublicRules)` without ever inspecting authoritative `GameState`.
 *
 * Guarantees V4 noninterference: legal actions, categories, and canonical ordering
 * depend ONLY on publicly observable state and manifest declaration order.
 */

import type { ActionPayload } from "../../core/actions.js";
import { canonicalStringify } from "../../core/canonical.js";
import type { LegalActionSet } from "../legal/types.js";
import type {
  ActionCategorySummary,
  AgentRng,
  LegalActionSpace,
  ObservedStateV2,
  PublicRules,
} from "./types.js";

/**
 * Constructs a `LegalActionSpace` from an ordered list of canonical `ActionPayload`s.
 */
export function createLegalActionSpace(actions: readonly ActionPayload[]): LegalActionSpace {
  const unique: ActionPayload[] = [];
  const keySet = new Set<string>();
  for (const action of actions) {
    const key = canonicalStringify(action);
    if (!keySet.has(key)) {
      keySet.add(key);
      unique.push(action);
    }
  }

  return {
    enumerate(limit?: number): readonly ActionPayload[] {
      if (limit === undefined) {
        return unique;
      }
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError("limit must be a non-negative integer.");
      }
      return unique.slice(0, limit);
    },

    contains(action: ActionPayload): boolean {
      return keySet.has(canonicalStringify(action));
    },

    sample(rng: AgentRng): ActionPayload {
      if (unique.length === 0) {
        throw new RangeError("Cannot sample from an empty LegalActionSpace.");
      }
      const idx = rng.nextInt(unique.length);
      return unique[idx]!;
    },

    categories(): readonly ActionCategorySummary[] {
      const counts = new Map<string, number>();
      const order: string[] = [];
      for (const action of unique) {
        const cat = action.type;
        if (!counts.has(cat)) {
          order.push(cat);
          counts.set(cat, 1);
        } else {
          counts.set(cat, counts.get(cat)! + 1);
        }
      }
      return order.map((category) => ({
        category,
        count: counts.get(category)!,
      }));
    },
  };
}

/**
 * Reconstructs the public-only `LegalActionSpace` strictly from `(obs, rules)`.
 *
 * Canonical ordering follows `obs.planets` and `planet.environs` (manifest declaration order),
 * NEVER sorting public entities by ID string (preserving R4 ID-Renaming Invariance).
 *
 * For `hq.sweep` in `relocatable_extension`, enumerates ALL publicly HQ-eligible environs
 * where Hegemony has eligible searchers — completely independent of actual HQ location (V4).
 */
export function buildLegalActionSpace(
  obs: ObservedStateV2,
  rules: PublicRules,
): LegalActionSpace {
  if (obs.terminalOutcome !== null) {
    return createLegalActionSpace([]);
  }

  const actions: ActionPayload[] = [];
  const role = obs.viewerRole;
  const hqMode = rules.ruleset.hqMode ?? "disabled";

  // Build manifest-ordered environ list from ObservedStateV2 (already manifest-ordered).
  const allEnvirons = obs.planets.flatMap((p) => p.environs);

  // 1. Movement micro-actions for viewer's own revealed units
  if (obs.phase === "movement" || obs.phase === "surface_movement_and_landings" || obs.phase === "interplanetary_movement") {
    for (const srcEnv of allEnvirons) {
      const ownUnits = srcEnv.military.filter(
        (m) => m.kind === "revealed_unit" && m.role === role,
      );
      if (ownUnits.length === 0) {
        continue;
      }
      for (const unit of ownUnits) {
        if (unit.kind !== "revealed_unit") {
          continue;
        }
        for (const dstEnv of allEnvirons) {
          if (dstEnv.id === srcEnv.id) {
            continue;
          }
          actions.push({
            type: "ops.move",
            data: {
              unitId: unit.unitId,
              fromEnvironId: srcEnv.id,
              toEnvironId: dstEnv.id,
            },
          });
        }
      }
    }
  }

  // 2. Military combat declarations where both sides have presence in an environ
  if (obs.phase === "military_combat" || obs.phase === "environ_military_combat") {
    for (const env of allEnvirons) {
      const hasOwn = env.military.some((m) => m.role === role);
      const hasEnemy = env.military.some((m) => m.role !== role);
      if (hasOwn && hasEnemy) {
        actions.push({
          type: "combat.declare",
          data: { environId: env.id },
        });
      }
    }
  }

  // 3. Search & Public-Legality HQ Sweep (strictly public eligibility — V4 noninterference)
  if (obs.phase === "search" || obs.phase === "opposing_search") {
    for (const env of allEnvirons) {
      const hasOwnMilitary = env.military.some((m) => m.role === role);
      const hasOwnOperative = env.operatives.some((o) => o.role === role && o.lane !== "eliminated");
      const hasDetectedEnemyOp = env.operatives.some(
        (o) => o.role !== role && o.detected && o.lane !== "eliminated",
      );

      if ((hasOwnMilitary || hasOwnOperative) && hasDetectedEnemyOp) {
        actions.push({
          type: "search.declare",
          data: { environId: env.id, searchType: hasOwnOperative ? "operative" : "military" },
        });
      }

      // Public-legality HQ Sweep: legal in EVERY publicly HQ-eligible environ where Hegemony
      // has eligible searchers, regardless of whether HQ is actually there or previously swept.
      if (
        role === "hegemony" &&
        hqMode === "relocatable_extension" &&
        (hasOwnMilitary || hasOwnOperative)
      ) {
        actions.push({
          type: "hq.sweep",
          data: { environId: env.id, mode: hasOwnOperative ? "character" : "military" },
        });
      }
    }
  }

  // 4. Relocatable HQ Initiation (Insurgent only, Character Movement, public/owner-private eligibility)
  if (
    role === "insurgent" &&
    hqMode === "relocatable_extension" &&
    (obs.phase === "character_movement" || obs.phase === "hq_transit_init") &&
    obs.hq.mode === "relocatable_extension" &&
    obs.hq.role === "insurgent" &&
    !obs.hq.destroyed &&
    obs.hq.cooldownRemainingPlayerTurns === 0 &&
    obs.hq.inTransitDestinationPlanetId === null
  ) {
    const cost = obs.tier === "galactic" ? 4 : 2;
    const balance = obs.hq.privateBalance ?? cost;
    if (balance >= cost) {
      for (const env of allEnvirons) {
        const hasHegemonyMilitary = env.military.some((m) => m.role === "hegemony");
        if (!hasHegemonyMilitary && env.id !== obs.hq.locationEnvironId) {
          actions.push({
            type: "hq.initiateRelocation",
            data: { destinationEnvironId: env.id, destinationPlanetId: env.planetId },
          });
        }
      }
    }
  }

  // 5. Tier 3 Taxation (Hegemony only during resource_administration)
  if (role === "hegemony" && obs.tier === "galactic" && obs.phase === "resource_administration") {
    for (const rate of ["full", "reduced", "waived"] as const) {
      actions.push({
        type: "galactic.declareTaxation",
        data: { taxRate: rate },
      });
    }
  }

  // 6. Always allow passing / advancing phase
  actions.push({
    type: "advance_phase",
    data: { fromPhase: obs.phase },
  });

  return createLegalActionSpace(actions);
}

/**
 * Wraps a Phase 1 `LegalActionSet` into a V2 `LegalActionSpace`.
 */
export function wrapLegacyLegalActionSet(legal: LegalActionSet): LegalActionSpace {
  if (legal.mode === "enumerated") {
    const payloads: ActionPayload[] = legal.actions.map((a) => ({
      type: a.kind,
      data: a.payload,
    }));
    return createLegalActionSpace(payloads);
  }
  // For composed builders, provide a minimal commit-only snapshot if immediately committable.
  const built = legal.builder.build({});
  if (built !== null) {
    return createLegalActionSpace([{ type: built.kind, data: built.payload }]);
  }
  return createLegalActionSpace([]);
}
