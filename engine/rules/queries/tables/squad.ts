import type { RuleTableMap } from "../../../core/config.js";

export interface SquadProfile {
  readonly tierKey: SquadTierKey;
  readonly combat: number;
  readonly endurance: number;
  readonly hasLeaderBonus: boolean;
}

export const SQUAD_TIERS = ["1", "2", "3-4", "5-7", "8-11", "12+"] as const;
export type SquadTierKey = (typeof SQUAD_TIERS)[number];

export const DEFAULT_SQUAD_CHART: Readonly<
  Record<SquadTierKey, { readonly combat: number; readonly endurance: number }>
> = Object.freeze({
  "1": Object.freeze({ combat: 4, endurance: 4 }),
  "2": Object.freeze({ combat: 6, endurance: 4 }),
  "3-4": Object.freeze({ combat: 8, endurance: 6 }),
  "5-7": Object.freeze({ combat: 10, endurance: 6 }),
  "8-11": Object.freeze({ combat: 12, endurance: 8 }),
  "12+": Object.freeze({ combat: 14, endurance: 8 }),
});

export function strengthToSquadTier(strength: number): SquadTierKey {
  if (strength <= 0) {
    throw new RangeError(`Squad generation requires military strength >= 1, got ${strength}.`);
  }
  if (strength === 1) return "1";
  if (strength === 2) return "2";
  if (strength <= 4) return "3-4";
  if (strength <= 7) return "5-7";
  if (strength <= 11) return "8-11";
  return "12+";
}

/**
 * Resolves Squad Combat & Endurance from surviving military strength (+2 Endurance with leader).
 */
export function lookupSquadProfile(
  militaryStrength: number,
  hasLeader: boolean,
  tableOverrides?: Partial<RuleTableMap>,
  hegemonyHasElite = false,
): SquadProfile {
  const tierKey = strengthToSquadTier(militaryStrength);
  const base = DEFAULT_SQUAD_CHART[tierKey];
  let combat = base.combat;
  let endurance = base.endurance;

  const overrides = tableOverrides?.["squad"];
  if (overrides !== undefined) {
    const raw = overrides[tierKey];
    if (typeof raw === "string") {
      const parts = raw.split("/");
      if (parts.length === 2) {
        const c = Number(parts[0]);
        const e = Number(parts[1]);
        if (Number.isInteger(c) && Number.isInteger(e)) {
          combat = c;
          endurance = e;
        }
      }
    } else if (raw !== null && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      if (typeof rec["combat"] === "number" && Number.isInteger(rec["combat"])) {
        combat = rec["combat"];
      }
      if (typeof rec["endurance"] === "number" && Number.isInteger(rec["endurance"])) {
        endurance = rec["endurance"];
      }
    }
  }

  return Object.freeze({
    tierKey,
    combat: combat + (hegemonyHasElite ? 2 : 0),
    endurance: endurance + (hasLeader ? 2 : 0),
    hasLeaderBonus: hasLeader,
  });
}

export const UNIT_SQUAD_CHART: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  "1-0": [4, 4], "2-1": [5, 4], "3-2": [6, 6], "1-2": [6, 6],
  "4-3": [7, 6], "2-3": [7, 6], "3-4": [8, 8], "4-4": [10, 8],
  "4-5": [10, 10], "5-4": [12, 8],
});

export function lookupUnitSquadProfile(environCombat: number, spaceCombat: number, hasLeader = false) {
  const profile = UNIT_SQUAD_CHART[environCombat + "-" + spaceCombat];
  if (!profile) return null;
  return { combat: profile[0], endurance: profile[1] + (hasLeader ? 2 : 0) };
}
