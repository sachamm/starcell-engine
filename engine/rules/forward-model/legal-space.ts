/**
 * Phase 3.0 Public-Only `LegalActionSpace` reconstructible strictly from
 * `(ObservedStateV2, PublicRules, activePrompt?)` without ever inspecting authoritative `GameState`.
 *
 * Guarantees V4 noninterference: legal actions, categories, and canonical ordering
 * depend ONLY on publicly observable state and manifest declaration order.
 */

import type { ActionPayload, GameAction } from "../../core/actions.js";
import { canonicalStringify, compareOrdinal, deepCloneJson } from "../../core/canonical.js";
import type { WireDecisionRequest } from "../../core/session.js";
import type { ActionBuilder, LegalActionSet } from "../legal/types.js";
import type {
  ActionCategorySummary,
  AgentRng,
  LegalActionSpace,
  ObservedStateV2,
  PublicRules,
} from "./types.js";

export type ActivePromptHint = Pick<WireDecisionRequest, "kind" | "context">;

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

function enumerateTaxationActions(
  obs: ObservedStateV2,
  rules: PublicRules,
  promptContext?: Readonly<Record<string, unknown>>,
): ActionPayload[] {
  if (obs.turn <= 1 || obs.taxationResolvedThisTurn === true) {
    return [];
  }

  const obsPlanetById = new Map(obs.planets.map((p) => [p.id, p] as const));
  interface ProvInfo {
    readonly provinceId: string;
    readonly taxScheduleSlot: number | null;
    readonly planets: {
      readonly planetId: string;
      readonly isProvincialCapital: boolean;
      readonly isCentralGovernmentSeat: boolean;
    }[];
  }
  const provincesById = new Map<string, ProvInfo>();
  const provinceOrder: string[] = [];

  for (const sys of rules.catalog.systems) {
    const sysRec = sys as unknown as Record<string, unknown>;
    const sysProvId = typeof sysRec["provinceId"] === "string" ? sysRec["provinceId"] : undefined;
    for (const pDef of sys.planets) {
      const pRec = pDef as unknown as Record<string, unknown>;
      const provId = typeof pRec["provinceId"] === "string" ? pRec["provinceId"] : sysProvId;
      if (provId === undefined) continue;
      let info = provincesById.get(provId);
      if (info === undefined) {
        info = {
          provinceId: provId,
          taxScheduleSlot:
            typeof pRec["taxScheduleSlot"] === "number" ? pRec["taxScheduleSlot"] : null,
          planets: [],
        };
        provincesById.set(provId, info);
        provinceOrder.push(provId);
      } else if (info.taxScheduleSlot === null && typeof pRec["taxScheduleSlot"] === "number") {
        info = { ...info, taxScheduleSlot: pRec["taxScheduleSlot"] };
        provincesById.set(provId, info);
      }
      info.planets.push({
        planetId: pDef.id,
        isProvincialCapital: pRec["isProvincialCapital"] === true,
        isCentralGovernmentSeat: pRec["isCentralGovernmentSeat"] === true,
      });
    }
  }

  const out: ActionPayload[] = [];
  if (provinceOrder.length === 0) {
    for (const rate of ["full", "reduced", "waived"] as const) {
      const ratesByPlanetId: Record<string, "full" | "reduced" | "waived"> = {};
      for (const p of obs.planets) {
        ratesByPlanetId[p.id] = rate;
      }
      out.push({
        type: "galactic.declareTaxation",
        data: { taxRate: rate, ratesByPlanetId },
      });
    }
    return out;
  }

  // Compute scheduled slot matching getScheduledTaxSlotForTurn(): slots[(turn - 2) % slots.length]
  const distinctSlots = Array.from(
    new Set(
      [...provincesById.values()]
        .map((p) => p.taxScheduleSlot)
        .filter((s): s is number => s !== null),
    ),
  ).sort((a, b) => a - b);
  const scheduledSlot =
    distinctSlots.length > 0 ? distinctSlots[(obs.turn - 2) % distinctSlots.length]! : null;
  const pinnedProvId =
    typeof promptContext?.["provinceId"] === "string" ? promptContext["provinceId"] : undefined;

  for (const provId of provinceOrder) {
    if (pinnedProvId !== undefined && provId !== pinnedProvId) continue;
    const info = provincesById.get(provId)!;
    if (scheduledSlot !== null && info.taxScheduleSlot !== null && info.taxScheduleSlot !== scheduledSlot) {
      continue;
    }
    // Exclude provinces whose Provincial Capital is lost
    const capLost = info.planets.some((p) => {
      if (!p.isProvincialCapital) return false;
      const obsP = obsPlanetById.get(p.planetId);
      return obsP === undefined || obsP.controlState === "destroyed" || obsP.actualController !== "hegemony";
    });
    if (capLost) continue;

    for (const rate of ["full", "reduced", "waived"] as const) {
      const ratesByPlanetId: Record<string, "full" | "reduced" | "waived"> = {};
      for (const p of info.planets) {
        const obsP = obsPlanetById.get(p.planetId);
        if (obsP !== undefined && obsP.controlState === "destroyed") continue;
        ratesByPlanetId[p.planetId] = p.isCentralGovernmentSeat ? "waived" : rate;
      }
      out.push({
        type: "galactic.declareTaxation",
        data: {
          provinceId: provId,
          taxRate: rate,
          ratesByPlanetId,
        },
      });
    }
  }

  return out;
}

/**
 * Reconstructs the public-only `LegalActionSpace` strictly from `(obs, rules, activePrompt?)`.
 *
 * - Canonical ordering follows `obs.planets` and `planet.environs` (manifest declaration order),
 *   NEVER sorting public entities by ID string (preserving R4 ID-Renaming Invariance).
 * - When `activePrompt` is supplied (live authoritative decision contract), emits ONLY actions
 *   matching that `DecisionKind` and authoritative payload contract — NEVER emitting synthetic
 *   `advance_phase` actions.
 * - For `hq.sweep` in `relocatable_extension`, enumerates ALL publicly HQ-eligible environs
 *   where Hegemony has eligible searchers — completely independent of actual HQ location (V4).
 */
export function buildLegalActionSpace(
  obs: ObservedStateV2,
  rules: PublicRules,
  activePrompt?: ActivePromptHint | null,
): LegalActionSpace {
  if (obs.terminalOutcome !== null) {
    return createLegalActionSpace([]);
  }

  const actions: ActionPayload[] = [];
  const role = obs.viewerRole;
  const hqMode = rules.ruleset.hqMode ?? "disabled";
  const allEnvirons = obs.planets.flatMap((p) => p.environs);

  // -------------------------------------------------------------------------
  // Authoritative Active-Prompt Mode (matches live IntentKernel contracts)
  // -------------------------------------------------------------------------
  if (activePrompt !== undefined && activePrompt !== null) {
    const ctx = activePrompt.context;
    switch (activePrompt.kind) {
      case "setup.placeForces": {
        const controlledPlanetIds = new Set(
          obs.planets.filter((p) => p.actualController === role).map((p) => p.id),
        );
        const eligibleEnvirons =
          controlledPlanetIds.size > 0
            ? allEnvirons.filter((e) => controlledPlanetIds.has(e.planetId))
            : allEnvirons;
        for (const env of eligibleEnvirons) {
          actions.push({
            type: "setup.placeForces",
            data: {
              place_starting_forces: env.id,
              planetId: env.planetId,
              environId: env.id,
            },
          });
        }
        if (actions.length === 0) {
          actions.push({ type: "setup.placeForces", data: {} });
        }
        return createLegalActionSpace(actions);
      }

      case "setup.assignPossessions": {
        actions.push({ type: "setup.assignPossessions", data: {} });
        return createLegalActionSpace(actions);
      }

      case "ops.begin_movement": {
        actions.push({ type: "ops.begin_movement", data: { pass: true } });
        return createLegalActionSpace(actions);
      }

      case "ops.move": {
        const movedSet = new Set<string>(obs.movedUnitIds ?? []);
        if (Array.isArray(ctx["movedEntityIds"])) {
          for (const id of ctx["movedEntityIds"]) {
            if (typeof id === "string") movedSet.add(id);
          }
        }
        for (const srcEnv of allEnvirons) {
          const ownUnits = srcEnv.military.filter(
            (m) =>
              m.kind === "revealed_unit" &&
              m.role === role &&
              m.mobile &&
              !movedSet.has(m.unitId),
          );
          for (const unit of ownUnits) {
            if (unit.kind !== "revealed_unit") continue;
            for (const dstEnv of allEnvirons) {
              if (dstEnv.id === srcEnv.id || dstEnv.planetId !== srcEnv.planetId) continue;
              actions.push({
                type: "ops.move",
                data: {
                  unitId: unit.unitId,
                  originEnvironId: srcEnv.id,
                  destinationEnvironId: dstEnv.id,
                  escortUnitIds: [unit.unitId],
                  cohortIds: [unit.unitId],
                  mode: "military_escort",
                },
              });
            }
          }
        }
        actions.push({ type: "ops.move", data: { pass: true } });
        return createLegalActionSpace(actions);
      }

      case "combat.declare": {
        const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : undefined;
        actions.push({
          type: "combat.declare",
          data: { attack: true, ...(envId !== undefined ? { environId: envId } : {}) },
        });
        actions.push({
          type: "combat.declare",
          data: { attack: false, ...(envId !== undefined ? { environId: envId } : {}) },
        });
        return createLegalActionSpace(actions);
      }

      case "combat.order": {
        const eligibleIds = Array.isArray(ctx["eligibleEnvironIds"])
          ? (ctx["eligibleEnvironIds"] as readonly string[])
          : Array.isArray(ctx["remainingEnvironIds"])
            ? (ctx["remainingEnvironIds"] as readonly string[])
            : allEnvirons.map((e) => e.id);
        for (const environId of eligibleIds) {
          actions.push({ type: "combat.order", data: { environId } });
        }
        return createLegalActionSpace(actions);
      }

      case "search.declare": {
        const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : undefined;
        const remaining = Array.isArray(ctx["remainingSearchTypes"])
          ? (ctx["remainingSearchTypes"] as readonly string[])
          : ["operative", "military"];
        for (const st of remaining) {
          actions.push({
            type: "search.declare",
            data: { searchType: st, ...(envId !== undefined ? { environId: envId } : {}) },
          });
        }
        actions.push({
          type: "search.declare",
          data: { pass: true, ...(envId !== undefined ? { environId: envId } : {}) },
        });
        return createLegalActionSpace(actions);
      }

      case "hq.sweep": {
        if (role === "hegemony" && hqMode === "relocatable_extension") {
          for (const env of allEnvirons) {
            const hasOwnMilitary = env.military.some((m) => m.role === "hegemony");
            const hasOwnOperative = env.operatives.some(
              (o) => o.role === "hegemony" && o.lane !== "eliminated",
            );
            if (hasOwnMilitary || hasOwnOperative) {
              actions.push({
                type: "hq.sweep",
                data: { environId: env.id, mode: hasOwnOperative ? "character" : "military" },
              });
            }
          }
        }
        actions.push({ type: "hq.sweep", data: { pass: true } });
        return createLegalActionSpace(actions);
      }

      case "hq.initiateRelocation": {
        if (
          role === "insurgent" &&
          hqMode === "relocatable_extension" &&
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
        actions.push({ type: "hq.initiateRelocation", data: { pass: true } });
        return createLegalActionSpace(actions);
      }

      case "stack.overflow":
      case "loss.allocateTransit":
      case "loss.allocate": {
        const maxFeasible =
          typeof ctx["maxFeasibleRemoval"] === "number" ? ctx["maxFeasibleRemoval"] : 0;
        const eligibleUnitIds = Array.isArray(ctx["eligibleUnitIds"])
          ? (ctx["eligibleUnitIds"] as readonly string[])
          : [];
        const contextKind =
          typeof ctx["context"] === "string"
            ? ctx["context"]
            : activePrompt.kind === "stack.overflow"
              ? "stack_overflow"
              : activePrompt.kind === "loss.allocateTransit"
                ? "defense_fire"
                : "military_combat";

        if (eligibleUnitIds.length === 0 || maxFeasible <= 0) {
          actions.push({ type: activePrompt.kind, data: { unitIds: [] } });
          return createLegalActionSpace(actions);
        }

        const weights = new Map<string, number>();
        for (const uid of eligibleUnitIds) {
          if (contextKind === "stack_overflow") {
            weights.set(uid, 1);
          } else {
            let weight = 1;
            for (const env of allEnvirons) {
              const found = env.military.find(
                (m) => m.kind === "revealed_unit" && m.unitId === uid,
              );
              if (found !== undefined && found.kind === "revealed_unit") {
                weight = found.environCombat;
                break;
              }
            }
            weights.set(uid, weight);
          }
        }

        const subsets: (readonly string[])[] = [];
        const chosen: string[] = [];
        const dfs = (idx: number, sum: number): void => {
          if (subsets.length >= 16) return;
          if (sum === maxFeasible) {
            subsets.push([...chosen]);
            return;
          }
          if (sum > maxFeasible || idx >= eligibleUnitIds.length) return;
          const uid = eligibleUnitIds[idx]!;
          const w = weights.get(uid) ?? 1;
          chosen.push(uid);
          dfs(idx + 1, sum + w);
          chosen.pop();
          dfs(idx + 1, sum);
        };
        dfs(0, 0);

        for (const sub of subsets) {
          actions.push({ type: activePrompt.kind, data: { unitIds: sub } });
        }
        if (actions.length === 0) {
          actions.push({ type: activePrompt.kind, data: { unitIds: [] } });
        }
        return createLegalActionSpace(actions);
      }

      case "base.detect": {
        actions.push({ type: "base.detect", data: { attempt: true } });
        return createLegalActionSpace(actions);
      }

      case "base.fire": {
        actions.push({ type: "base.fire", data: { fire: true } });
        actions.push({ type: "base.fire", data: { fire: false } });
        return createLegalActionSpace(actions);
      }

      case "search.respond": {
        actions.push({ type: "search.respond", data: { engage: true } });
        actions.push({ type: "search.respond", data: { engage: false } });
        return createLegalActionSpace(actions);
      }

      case "opcombat.engage": {
        actions.push({
          type: "opcombat.engage",
          data: { engage: true, mode: "firefight", objective: "capture" },
        });
        actions.push({
          type: "opcombat.engage",
          data: { engage: true, mode: "firefight", objective: "kill" },
        });
        actions.push({ type: "opcombat.engage", data: { engage: false } });
        return createLegalActionSpace(actions);
      }

      case "opcombat.posture": {
        actions.push({ type: "opcombat.posture", data: { withdraw: false } });
        actions.push({ type: "opcombat.posture", data: { withdraw: true } });
        return createLegalActionSpace(actions);
      }

      case "opcombat.resolveDisabled": {
        actions.push({ type: "opcombat.resolveDisabled", data: { outcome: "capture" } });
        actions.push({ type: "opcombat.resolveDisabled", data: { outcome: "kill" } });
        return createLegalActionSpace(actions);
      }

      case "galactic.declareTaxation": {
        actions.push(...enumerateTaxationActions(obs, rules, ctx));
        return createLegalActionSpace(actions);
      }

      default: {
        actions.push({ type: activePrompt.kind, data: { pass: true } });
        return createLegalActionSpace(actions);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Headless Forward-Model Rollout Mode (phase-driven, no bound wire prompt)
  // -------------------------------------------------------------------------
  // 1. Movement micro-actions for viewer's own revealed unmoved mobile units
  if (
    obs.phase === "movement" ||
    obs.phase === "surface_movement_and_landings" ||
    obs.phase === "interplanetary_movement"
  ) {
    const movedSet = new Set<string>(obs.movedUnitIds ?? []);
    for (const srcEnv of allEnvirons) {
      const ownUnits = srcEnv.military.filter(
        (m) =>
          m.kind === "revealed_unit" &&
          m.role === role &&
          m.mobile &&
          !movedSet.has(m.unitId),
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
              originEnvironId: srcEnv.id,
              destinationEnvironId: dstEnv.id,
              escortUnitIds: [unit.unitId],
              cohortIds: [unit.unitId],
              mode: "military_escort",
            },
          });
        }
      }
    }
  }

  // 2. Military combat declarations where both sides have presence in an unresolved environ
  if (obs.phase === "military_combat" || obs.phase === "environ_military_combat") {
    const resolvedCombats = new Set<string>(obs.resolvedCombatEnvironIds ?? []);
    for (const env of allEnvirons) {
      if (resolvedCombats.has(env.id)) continue;
      const hasOwn = env.military.some((m) => m.role === role);
      const hasEnemy = env.military.some((m) => m.role !== role);
      if (hasOwn && hasEnemy) {
        actions.push({
          type: "combat.declare",
          data: { environId: env.id, attack: true },
        });
      }
    }
  }

  // 3. Search & Public-Legality HQ Sweep (strictly public eligibility — V4 noninterference)
  if (obs.phase === "search" || obs.phase === "opposing_search") {
    const resolvedSearches = new Set<string>(obs.resolvedSearchKeys ?? []);
    for (const env of allEnvirons) {
      const hasOwnMilitary = env.military.some((m) => m.role === role);
      const hasOwnOperative = env.operatives.some((o) => o.role === role && o.lane !== "eliminated");
      const hasDetectedEnemyOp = env.operatives.some(
        (o) => o.role !== role && o.detected && o.lane !== "eliminated",
      );

      if ((hasOwnMilitary || hasOwnOperative) && hasDetectedEnemyOp) {
        const searchType = hasOwnOperative ? "operative" : "military";
        if (!resolvedSearches.has(`${env.id}::${searchType}`)) {
          actions.push({
            type: "search.declare",
            data: { environId: env.id, searchType },
          });
        }
      }

      // Public-legality HQ Sweep: legal in EVERY publicly HQ-eligible environ where Hegemony
      // has eligible searchers, regardless of whether HQ is actually there or previously swept.
      if (
        role === "hegemony" &&
        hqMode === "relocatable_extension" &&
        (hasOwnMilitary || hasOwnOperative)
      ) {
        const mode = hasOwnOperative ? "character" : "military";
        if (!resolvedSearches.has(`${env.id}::hq_sweep::${mode}`)) {
          actions.push({
            type: "hq.sweep",
            data: { environId: env.id, mode },
          });
        }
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

  // 5. Tier 3 Taxation (Hegemony only during resource_administration, Turn >= 2, once per turn)
  if (
    role === "hegemony" &&
    obs.tier === "galactic" &&
    obs.phase === "resource_administration" &&
    obs.turn >= 2 &&
    obs.taxationResolvedThisTurn !== true
  ) {
    actions.push(...enumerateTaxationActions(obs, rules));
  }

  // 6. Phase advancement in headless forward-model rollouts (only when no active authoritative prompt)
  actions.push({
    type: "advance_phase",
    data: { fromPhase: obs.phase },
  });

  return createLegalActionSpace(actions);
}

/**
 * Wraps a Phase 1 `LegalActionSet` (both `enumerated` and composed `ActionBuilder`)
 * into a deterministic V2 `LegalActionSpace` using bounded BFS enumeration.
 */
export function wrapLegacyLegalActionSet(
  legal: LegalActionSet,
  maxComposedCandidates = 64,
  maxVisitedDrafts = 256,
): LegalActionSpace {
  if (legal.mode === "enumerated") {
    const payloads: ActionPayload[] = legal.actions.map((a) => ({
      type: a.kind,
      data: deepCloneJson(a.payload),
    }));
    return createLegalActionSpace(payloads);
  }

  const builder: ActionBuilder = legal.builder;
  const collected: GameAction[] = [];
  const seen = new Set<string>();
  const queue: Readonly<Record<string, unknown>>[] = [{}];
  const visitedDrafts = new Set<string>([canonicalStringify({})]);

  const tryCollect = (draft: Readonly<Record<string, unknown>>): void => {
    if (collected.length >= maxComposedCandidates) return;
    const built = builder.build(draft);
    if (built === null) return;
    const cloned = deepCloneJson(built);
    const key = canonicalStringify(cloned);
    if (!seen.has(key)) {
      seen.add(key);
      collected.push(cloned);
    }
  };

  while (queue.length > 0 && collected.length < maxComposedCandidates) {
    const draft = queue.shift()!;
    const opts = builder.describe(draft);
    if (opts.canCommit) {
      tryCollect(draft);
    }
    const enabled = [...opts.options]
      .filter((entry) => entry.enabled)
      .sort((a, b) => compareOrdinal(a.id, b.id));

    for (const entry of enabled) {
      if (collected.length >= maxComposedCandidates) break;
      const nextDraft: Record<string, unknown> = {
        ...draft,
        [opts.step]: entry.id,
        ...(entry.data ?? {}),
      };
      const draftKey = canonicalStringify(nextDraft);
      if (!visitedDrafts.has(draftKey)) {
        if (visitedDrafts.size >= maxVisitedDrafts) break;
        visitedDrafts.add(draftKey);
        queue.push(nextDraft);
      }
    }
  }

  const payloads: ActionPayload[] = collected.map((a) => ({
    type: a.kind,
    data: a.payload,
  }));
  return createLegalActionSpace(payloads);
}
