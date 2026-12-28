import type { PossessionDef } from "../../core/campaign.js";
import type { CombatMode } from "../../core/ids.js";

/** Evaluate only the items each caller has validated for this side. */
export function combatItemModifiers(
  items: readonly { def: PossessionDef; combatAlreadyApplied?: boolean }[],
  combatSide: "attacker" | "defender" | undefined,
  combatMode: CombatMode | undefined,
) {
  let combatBonus = 0;
  let woundReductionBeforeFirefight = 0;
  let residentsScaleNumerator: number | null = null;
  let residentsScaleDenominator: number | null = null;
  let residentsScaleRounding: "down" | "up" = "down";
  let negateCreatureSurprise = false;
  let immuneToMentalCreatures = false;

  for (const { def, combatAlreadyApplied } of items) {
    for (const mode of def.modes) {
      if (mode.trigger !== "on_character_combat" && mode.trigger !== "passive") continue;
      for (const eff of mode.effects) {
        if (eff.kind === "modify_stat") {
          if (
            eff.combatSide !== undefined &&
            eff.combatSide !== "any" &&
            combatSide !== undefined &&
            eff.combatSide !== combatSide
          ) {
            continue;
          }
          if (
            eff.combatModeFilter !== undefined &&
            eff.combatModeFilter !== "any" &&
            combatMode !== undefined &&
            eff.combatModeFilter !== combatMode
          ) {
            continue;
          }
          // R2-P2-1: Avoid double-counting `combat` if already active on owner.activeModifiers.
          // RC2-P2-1: `wound_reduction` is read exclusively from this modifier evaluation (not getEffectiveOperativeStat),
          // so always count static/declared `wound_reduction` (e.g. personal_shield).
          if (eff.stat === "combat" && !combatAlreadyApplied) {
            combatBonus += eff.delta;
          } else if (eff.stat === "wound_reduction") {
            woundReductionBeforeFirefight += eff.delta;
          }
        } else if (eff.kind === "scale_stat" && eff.target === "hostile_residents_combat") {
          residentsScaleNumerator = eff.numerator;
          residentsScaleDenominator = eff.denominator;
          residentsScaleRounding = eff.rounding;
        } else if (eff.kind === "override_rule_flag") {
          if (eff.flag === "negate_creature_surprise") negateCreatureSurprise = true;
          if (eff.flag === "immune_to_mental_creatures") immuneToMentalCreatures = true;
        }
      }
    }
  }

  return {
    combatBonus,
    woundReductionBeforeFirefight,
    residentsScaleNumerator,
    residentsScaleDenominator,
    residentsScaleRounding,
    negateCreatureSurprise,
    immuneToMentalCreatures,
  };
}
