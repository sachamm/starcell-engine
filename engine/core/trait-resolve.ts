import type { Effect, MissionDef, OperativeTraitDef, StatKey, TriggerTiming } from "./campaign.js";
import type { RulesTier } from "./config.js";
import type { CombatMode } from "./ids.js";
import { evaluateObservedCondition, type ObservedConditionContext } from "./observed-conditions.js";

type StatEffect = Extract<Effect, { kind: "modify_stat" }>;
export type TraitFilter = Pick<StatEffect,
  "stat" | "missionCodeFilter" | "combatSide" | "combatModeFilter" | "searcherKinds" | "includeBoostableTraits"
> & { readonly delta?: number; readonly appliesTo?: "owner" | "owner_force" };

export interface TraitParticipant {
  readonly id: string;
  readonly traits?: readonly OperativeTraitDef[];
  readonly activeModifiers?: readonly TraitFilter[];
  readonly context?: Partial<ObservedConditionContext>;
  readonly baseStat?: number;
}

export interface TraitEvaluationInput extends ObservedConditionContext {
  readonly participants: readonly TraitParticipant[];
  readonly tier: RulesTier;
  readonly trigger: TriggerTiming;
  readonly stat: StatKey;
  readonly appliesTo?: "owner" | "owner_force";
  readonly locationScope?: MissionDef["locationScope"];
  readonly combatSide?: "attacker" | "defender";
  readonly combatMode?: CombatMode;
  readonly searcherKind?: "military" | "operative";
  readonly multipleSearchers?: boolean;
}

function matches(filter: TraitFilter, input: TraitEvaluationInput): boolean {
  return filter.stat === input.stat &&
    (!filter.appliesTo || !input.appliesTo || filter.appliesTo === input.appliesTo) &&
    (!filter.missionCodeFilter || (!!input.missionCode && filter.missionCodeFilter.includes(input.missionCode))) &&
    (!filter.searcherKinds || (!!input.searcherKind && filter.searcherKinds.includes(input.searcherKind))) &&
    (!filter.combatSide || filter.combatSide === "any" || filter.combatSide === input.combatSide) &&
    (!filter.combatModeFilter || filter.combatModeFilter === "any" || filter.combatModeFilter === input.combatMode);
}

/** Returns only trait contributions. The caller applies persisted modifiers separately. */
export function evaluateOperativeTraits(input: TraitEvaluationInput):
  | { readonly delta: number; readonly exact: true }
  | { readonly delta: number; readonly exact: false; readonly reason: "hidden_trait_condition" } {
  let delta = 0;
  let exact = true;
  if (input.tier !== "province" || (input.locationScope === "orbit_prisoner" && input.stat === "mission_bonus_draws")) {
    return { delta, exact: true };
  }
  const seen = new Set<string>();
  for (const op of input.participants) {
    if (seen.has(op.id)) continue;
    seen.add(op.id);
    const boosts = op.activeModifiers?.filter(m => m.includeBoostableTraits && matches(m, input)).length ?? 0;
    const traits = new Set<string>();
    for (const trait of op.traits ?? []) {
      if (trait.trigger !== input.trigger || traits.has(trait.id)) continue;
      traits.add(trait.id);
      const applies = trait.when ? evaluateObservedCondition(trait.when, { ...input, ...op.context }) : true;
      if (!applies) continue;
      for (const effect of trait.effects) {
        if (effect.kind !== "modify_stat" || !matches(effect, input) ||
            (input.multipleSearchers && effect.appliesAgainstMultipleSearchers === false) ||
            (effect.requireBasePositive && (op.baseStat ?? 0) <= 0)) continue;
        if (applies === "unknown") {
          exact = false;
          continue;
        }
        delta += effect.delta;
        if (trait.boostable && effect.delta > 0) delta += Math.min(boosts, effect.delta);
      }
    }
  }
  return exact ? { delta, exact: true } : { delta, exact: false, reason: "hidden_trait_condition" };
}
