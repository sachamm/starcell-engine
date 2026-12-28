import type { CharacterDef, StatKey } from "./campaign.js";
import type { CombatMode, MissionCode } from "./ids.js";

export interface CombatStatModifier {
  readonly stat: StatKey;
  readonly delta: number;
  readonly combatSide?: "attacker" | "defender" | "any";
  readonly combatModeFilter?: CombatMode | "any";
}

interface StatModifier extends CombatStatModifier {
  readonly searcherKinds?: readonly ("military" | "operative")[];
  readonly missionCodeFilter?: readonly MissionCode[];
}

export function getBaseStat(charDef: CharacterDef, stat: StatKey): number {
  switch (stat) {
    case "combat":
      return charDef.combat;
    case "endurance":
      return charDef.endurance;
    case "intelligence":
      return charDef.intelligence;
    case "leadership":
      return charDef.leadership;
    case "diplomacy":
      return charDef.diplomacy;
    case "navigation":
      return charDef.navigation;
    default:
      return 0;
  }
}

export function getEffectiveOperativeStat(
  op: {
    readonly wounds: number;
    readonly activeModifiers: readonly StatModifier[];
  },
  characterOrBase: CharacterDef | number,
  stat: StatKey,
  options?: {
    readonly combatSide?: "attacker" | "defender";
    readonly combatMode?: "hand_to_hand" | "firefight";
    readonly searcherKind?: "military" | "operative";
    readonly missionCode?: MissionCode;
  },
): number {
  let base = typeof characterOrBase === "number" ? characterOrBase : getBaseStat(characterOrBase, stat);
  if (stat === "combat") {
    // Effective Combat Order: Math.max(0, baseCombat - wounds) + possessionCombatBonus
    base = Math.max(0, base - op.wounds);
  }
  let bonus = 0;
  for (const mod of op.activeModifiers) {
    if (mod.stat !== stat) continue;
    if (
      mod.combatSide !== undefined &&
      mod.combatSide !== "any" &&
      options?.combatSide !== undefined &&
      mod.combatSide !== options.combatSide
    ) {
      continue;
    }
    if (
      mod.combatModeFilter !== undefined &&
      mod.combatModeFilter !== "any" &&
      options?.combatMode !== undefined &&
      mod.combatModeFilter !== options.combatMode
    ) {
      continue;
    }
    if (
      mod.searcherKinds !== undefined &&
      options?.searcherKind !== undefined &&
      !mod.searcherKinds.includes(options.searcherKind)
    ) {
      continue;
    }
    if (
      mod.missionCodeFilter !== undefined &&
      options?.missionCode !== undefined &&
      !mod.missionCodeFilter.includes(options.missionCode)
    ) {
      continue;
    }
    bonus += mod.delta;
  }
  return Math.max(0, base + bonus);
}
