export const SQUAD_TIERS = ["1", "2", "3-4", "5-7", "8-11", "12+"] as const;
export type SquadTierKey = (typeof SQUAD_TIERS)[number];

export interface SquadProfile {
  readonly combat: number;
  readonly endurance: number;
}

/**
 * Independent 6-tier Squad Chart oracle.
 */
export const SQUAD_CHART_ORACLE: Readonly<Record<SquadTierKey, SquadProfile>> = {
  "1": { combat: 4, endurance: 4 },
  "2": { combat: 6, endurance: 4 },
  "3-4": { combat: 8, endurance: 6 },
  "5-7": { combat: 10, endurance: 6 },
  "8-11": { combat: 12, endurance: 8 },
  "12+": { combat: 14, endurance: 8 },
};

export function strengthToSquadTier(totalMilitaryStrength: number): SquadTierKey {
  if (!Number.isInteger(totalMilitaryStrength) || totalMilitaryStrength < 1) {
    throw new RangeError("Squad generation requires positive military strength >= 1.");
  }
  if (totalMilitaryStrength === 1) return "1";
  if (totalMilitaryStrength === 2) return "2";
  if (totalMilitaryStrength <= 4) return "3-4";
  if (totalMilitaryStrength <= 7) return "5-7";
  if (totalMilitaryStrength <= 11) return "8-11";
  return "12+";
}

export function evaluateSquadOracle(
  totalMilitaryStrength: number,
  hasLeaderStacked = false,
  overrides?: Readonly<Record<string, SquadProfile>>,
): SquadProfile & { readonly tier: SquadTierKey } {
  const tier = strengthToSquadTier(totalMilitaryStrength);
  const base = overrides?.[tier] ?? SQUAD_CHART_ORACLE[tier];
  return {
    tier,
    combat: base.combat,
    endurance: base.endurance + (hasLeaderStacked ? 2 : 0),
  };
}
