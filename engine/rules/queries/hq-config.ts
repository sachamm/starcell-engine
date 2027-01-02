import type { RulesetConfig } from "../../core/config.js";

export type HqTier = "province" | "galactic";

export const DEFAULT_HQ_CONCEALMENT_MODIFIER = 2;

export const HQ_RELOCATION_COST_BY_TIER: Readonly<Record<HqTier, number>> = Object.freeze({
  province: 2,
  galactic: 4,
});

export const HQ_COOLDOWN_DEFAULTS_BY_TIER: Readonly<
  Record<HqTier, { readonly normal: number; readonly interrupted: number }>
> = Object.freeze({
  province: Object.freeze({ normal: 4, interrupted: 2 }),
  galactic: Object.freeze({ normal: 8, interrupted: 4 }),
});

export function getHqRelocationCost(tier: HqTier): number {
  return HQ_RELOCATION_COST_BY_TIER[tier];
}

export function getHqCooldownConfig(
  tier: HqTier,
  config?: Partial<
    Pick<
      RulesetConfig,
      | "hqConcealmentModifier"
      | "hqRelocationCooldownPlayerTurns"
      | "hqRelocationInterruptionCooldownPlayerTurns"
    >
  >,
): {
  readonly concealmentModifier: number;
  readonly normalCooldown: number;
  readonly interruptedCooldown: number;
} {
  const defaults = HQ_COOLDOWN_DEFAULTS_BY_TIER[tier];
  return Object.freeze({
    concealmentModifier:
      config?.hqConcealmentModifier ?? DEFAULT_HQ_CONCEALMENT_MODIFIER,
    normalCooldown:
      config?.hqRelocationCooldownPlayerTurns ?? defaults.normal,
    interruptedCooldown:
      config?.hqRelocationInterruptionCooldownPlayerTurns ?? defaults.interrupted,
  });
}
