/**
 * Authoritative clean-room catalog of all 19 typed RulesetConfig variants
 * (`VAR-OB-01..05` and `VAR-EO-01..14`) and preset profile definitions.
 */

import type { RulesTier, VariantProfile } from "../../core/config.js";

export type OptionalBalanceVariantId =
  | "VAR-OB-01"
  | "VAR-OB-02"
  | "VAR-OB-03"
  | "VAR-OB-04"
  | "VAR-OB-05";

export type ExtendedOverhaulVariantId =
  | "VAR-EO-01"
  | "VAR-EO-02"
  | "VAR-EO-03"
  | "VAR-EO-04"
  | "VAR-EO-05"
  | "VAR-EO-06"
  | "VAR-EO-07"
  | "VAR-EO-08"
  | "VAR-EO-09"
  | "VAR-EO-10"
  | "VAR-EO-11"
  | "VAR-EO-12"
  | "VAR-EO-13"
  | "VAR-EO-14";

export type VariantId = OptionalBalanceVariantId | ExtendedOverhaulVariantId;

export type VariantFlagName =
  | "persistInspectedMobileVisibility"
  | "alternateControlConversion"
  | "rebellionPropagationEligibility"
  | "restrictEmergencyCrossProvinceMove"
  | "disableExposedHqInstantDefeat"
  | "permanentOperativeEliminationWithCappedSubs"
  | "largeBattleCasualtyScaling"
  | "unitDependentSquadGeneration"
  | "diceBasedMissionResolution"
  | "expandedMissionEventsAndAbortShield"
  | "alternateLandingBlockadeEligibility"
  | "shipOffenseInDefensiveEncounters"
  | "unifiedOrbitalBattlesAndPdbParticipation"
  | "alternateHomeworldPropagation"
  | "expandedSovereignActivationAndPolitics"
  | "revisedSecretsAndEvents"
  | "distributedMilitiaRecruitment"
  | "revisedAtrocityTargetingAndDestruction"
  | "graduatedEndgameWithoutInstantVictory";

export type LegacyVariantFlagAlias =
  | "keepMobileRevealed"
  | "rebellionControlIgnoresPdb"
  | "actionResolutionMode";

export type VariantDependency =
  | "province_domino"
  | "strategic_assignments"
  | "hq_enabled"
  | "population_homeworlds";

export type VariantConflict = "standard_bonus_draws";

export type VariantPresetProfile = Exclude<VariantProfile, "standard">;

export interface VariantMetadata {
  readonly id: VariantId;
  readonly flag: VariantFlagName;
  readonly legacyAlias?: LegacyVariantFlagAlias;
  readonly defaultEnabled: false;
  readonly applicableTiers: readonly RulesTier[];
  readonly profiles: readonly VariantPresetProfile[];
  readonly dependencies: readonly VariantDependency[];
  readonly conflicts: readonly VariantConflict[];
  readonly supersedes: readonly VariantId[];
  readonly supersededBy: readonly VariantId[];
  readonly summary: string;
}

export const ALL_VARIANT_IDS: readonly VariantId[] = Object.freeze([
  "VAR-OB-01",
  "VAR-OB-02",
  "VAR-OB-03",
  "VAR-OB-04",
  "VAR-OB-05",
  "VAR-EO-01",
  "VAR-EO-02",
  "VAR-EO-03",
  "VAR-EO-04",
  "VAR-EO-05",
  "VAR-EO-06",
  "VAR-EO-07",
  "VAR-EO-08",
  "VAR-EO-09",
  "VAR-EO-10",
  "VAR-EO-11",
  "VAR-EO-12",
  "VAR-EO-13",
  "VAR-EO-14",
]);

const ALL_TIERS: readonly RulesTier[] = Object.freeze([
  "star_system",
  "province",
  "galactic",
]);
const T2_T3_TIERS: readonly RulesTier[] = Object.freeze(["province", "galactic"]);
const T3_ONLY: readonly RulesTier[] = Object.freeze(["galactic"]);

const PROF_OB: readonly VariantPresetProfile[] = Object.freeze(["optional_balance"]);
const PROF_EO: readonly VariantPresetProfile[] = Object.freeze(["extended_overhaul"]);
const PROF_BOTH: readonly VariantPresetProfile[] = Object.freeze([
  "optional_balance",
  "extended_overhaul",
]);

const NO_DEPS: readonly VariantDependency[] = Object.freeze([]);
const NO_CONFLICTS: readonly VariantConflict[] = Object.freeze([]);
const NO_VARIANTS: readonly VariantId[] = Object.freeze([]);

function defineVariant(meta: VariantMetadata): VariantMetadata {
  return Object.freeze(meta);
}

export const VARIANT_CATALOG: Readonly<Record<VariantId, VariantMetadata>> = Object.freeze({
  "VAR-OB-01": defineVariant({
    id: "VAR-OB-01",
    flag: "persistInspectedMobileVisibility",
    legacyAlias: "keepMobileRevealed",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_OB,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Inspected mobile military units retain revealed visibility across Environ, Orbit, and hyperjumps (suppressing end_of_hyperjump reconcealment) until an explicit reset rule fires.",
  }),
  "VAR-OB-02": defineVariant({
    id: "VAR-OB-02",
    flag: "alternateControlConversion",
    legacyAlias: "rebellionControlIgnoresPdb",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_BOTH,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Converts rebelling planets at the end-of-Hegemony-Player-Turn checkpoint strictly when military presence is insurgent_only across all tiers (PDB up/down ignored; empty planets do not convert).",
  }),
  "VAR-OB-03": defineVariant({
    id: "VAR-OB-03",
    flag: "rebellionPropagationEligibility",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_OB,
    dependencies: Object.freeze<readonly VariantDependency[]>(["province_domino"]),
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Allows Family 2 Start Rebellion Domino to place Unrest (-2) planets into Rebellion (Stop Rebellion remains barred).",
  }),
  "VAR-OB-04": defineVariant({
    id: "VAR-OB-04",
    flag: "restrictEmergencyCrossProvinceMove",
    defaultEnabled: false,
    applicableTiers: T3_ONLY,
    profiles: PROF_OB,
    dependencies: Object.freeze<readonly VariantDependency[]>(["strategic_assignments"]),
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Restricts galactic.emergencyMove cross-province movement strictly to rule-permitted worlds outside the active Strategic Assignment.",
  }),
  "VAR-OB-05": defineVariant({
    id: "VAR-OB-05",
    flag: "disableExposedHqInstantDefeat",
    defaultEnabled: false,
    applicableTiers: T3_ONLY,
    profiles: PROF_OB,
    dependencies: Object.freeze<readonly VariantDependency[]>(["hq_enabled"]),
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: Object.freeze<readonly VariantId[]>(["VAR-EO-14"]),
    summary:
      "Removes the instant_exposed_hq_zero_planets victory predicate and suppresses Permitted Public Inference (b).",
  }),
  "VAR-EO-01": defineVariant({
    id: "VAR-EO-01",
    flag: "permanentOperativeEliminationWithCappedSubs",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Eliminated operatives die permanently and unlock role-capped substitute templates in the recruitable reserve pool (entering play via successful G mission or gain_ally event).",
  }),
  "VAR-EO-02": defineVariant({
    id: "VAR-EO-02",
    flag: "largeBattleCasualtyScaling",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Applies 2× casualty scaling at total participating military strength >= 20 and 3× at >= 40 in both Environ and space combat (multiplicative with Determined Assault).",
  }),
  "VAR-EO-03": defineVariant({
    id: "VAR-EO-03",
    flag: "unitDependentSquadGeneration",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Replaces the standard squad chart and +2 elite bonus with the profile-keyed (E-S) generating-unit squad table across search, random events, and best surviving opposing unit on post-elimination squad attacks.",
  }),
  "VAR-EO-04": defineVariant({
    id: "VAR-EO-04",
    flag: "diceBasedMissionResolution",
    legacyAlias: "actionResolutionMode",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: Object.freeze<readonly VariantConflict[]>(["standard_bonus_draws"]),
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Replaces Action Deck bonus draws with a data-driven 36-row ordered-2d6 table (30 base action cards plus 6 campaign expandedDiceRows) rolling bonus dice in place of bonus draws.",
  }),
  "VAR-EO-05": defineVariant({
    id: "VAR-EO-05",
    flag: "expandedMissionEventsAndAbortShield",
    defaultEnabled: false,
    applicableTiers: ALL_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Enables 3 neutral expanded mission events (gain_ally, find_possession, no_abort_mission) where no_abort_mission grants a per-group mission-duration random-event abort shield absorbing all subsequent random-event aborts.",
  }),
  "VAR-EO-06": defineVariant({
    id: "VAR-EO-06",
    flag: "alternateLandingBlockadeEligibility",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Widens 1-for-1 orbital landing blockers to include intercepted ordinary mobile orbital units of the opposing role while still excluding specialist_ambush and loaded_cargo.",
  }),
  "VAR-EO-07": defineVariant({
    id: "VAR-EO-07",
    flag: "shipOffenseInDefensiveEncounters",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Adds personal transport offense to shields (effectiveShields = shields + offense) when piloted (navigation >= 1) and undamaged in Fleet Detachment defense and orbital personal-ship defensive encounters.",
  }),
  "VAR-EO-08": defineVariant({
    id: "VAR-EO-08",
    flag: "unifiedOrbitalBattlesAndPdbParticipation",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Two-branch unified orbital battle override (max one combat per Orbit Box per segment: mandatory unified fleet battle when intercepted, else optional unified open-fleet battle with defending controlled up PDB aid or optional PDB attack).",
  }),
  "VAR-EO-09": defineVariant({
    id: "VAR-EO-09",
    flag: "alternateHomeworldPropagation",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: Object.freeze<readonly VariantDependency[]>(["population_homeworlds"]),
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Allows substituting a population's homeworld whenever Domino grants shifting two distinct planets of that population.",
  }),
  "VAR-EO-10": defineVariant({
    id: "VAR-EO-10",
    flag: "expandedSovereignActivationAndPolitics",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Allows summoning sovereigns in any control state (triggering Rebellion on Unrest or rebellion_stopped with F2 Stop Rebellion Domino on rebellion/insurgent_controlled), grants ±2 Diplomacy for all summoned sovereigns, and exposes lone summoned sovereigns to post-elimination squad attacks.",
  }),
  "VAR-EO-11": defineVariant({
    id: "VAR-EO-11",
    flag: "revisedSecretsAndEvents",
    defaultEnabled: false,
    applicableTiers: T3_ONLY,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Activates revised Planetary Secret and Galactic Event effect resolution tables.",
  }),
  "VAR-EO-12": defineVariant({
    id: "VAR-EO-12",
    flag: "distributedMilitiaRecruitment",
    defaultEnabled: false,
    applicableTiers: T3_ONLY,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Enables distributed militia deployment across eligible friendly environs for Galactic Resource purchases (Galactic-only scope; excluded from Province).",
  }),
  "VAR-EO-13": defineVariant({
    id: "VAR-EO-13",
    flag: "revisedAtrocityTargetingAndDestruction",
    defaultEnabled: false,
    applicableTiers: T3_ONLY,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Applies revised target eligibility, backlash scaling, and destruction outcomes to galactic.declareAtrocity.",
  }),
  "VAR-EO-14": defineVariant({
    id: "VAR-EO-14",
    flag: "graduatedEndgameWithoutInstantVictory",
    defaultEnabled: false,
    applicableTiers: T3_ONLY,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: Object.freeze<readonly VariantId[]>(["VAR-OB-05"]),
    supersededBy: NO_VARIANTS,
    summary:
      "Disables all instant-victory predicates, suppresses Permitted Public Inference (b), and evaluates outcome via a graduated endgame VP ladder.",
  }),
});

export const VARIANT_CATALOG_LIST: readonly VariantMetadata[] = Object.freeze(
  ALL_VARIANT_IDS.map((id) => VARIANT_CATALOG[id]),
);

export const VARIANT_BY_FLAG: Readonly<Record<VariantFlagName, VariantMetadata>> = Object.freeze(
  Object.fromEntries(
    VARIANT_CATALOG_LIST.map((entry) => [entry.flag, entry]),
  ) as Record<VariantFlagName, VariantMetadata>,
);

export const VARIANT_PROFILE_PRESETS: Readonly<
  Record<VariantProfile, readonly VariantId[]>
> = Object.freeze({
  standard: Object.freeze([]),
  optional_balance: Object.freeze(
    ALL_VARIANT_IDS.filter((id) => VARIANT_CATALOG[id].profiles.includes("optional_balance")),
  ),
  extended_overhaul: Object.freeze(
    ALL_VARIANT_IDS.filter((id) => VARIANT_CATALOG[id].profiles.includes("extended_overhaul")),
  ),
});

/**
 * Expands a preset VariantProfile into its ordered list of VariantIds.
 * When `tier` is provided, filters to variants applicable to that RulesTier.
 */
export function expandVariantProfile(
  profile: VariantProfile,
  tier?: RulesTier,
): readonly VariantId[] {
  const preset = VARIANT_PROFILE_PRESETS[profile];
  if (tier === undefined) {
    return preset;
  }
  return Object.freeze(
    preset.filter((id) => VARIANT_CATALOG[id].applicableTiers.includes(tier)),
  );
}
