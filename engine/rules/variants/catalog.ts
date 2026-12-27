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

export type VariantConflict =
  | "separate_interception_stacks"
  | "standard_bonus_draws";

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
      "Inspected mobile military units retain revealed visibility across movement until an explicit reset rule fires.",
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
      "Requires insurgent_only military occupation for end-of-Hegemony-Player-Turn conversion and removes the PDB up prerequisite.",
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
      "Expands rebellion propagation eligibility to qualifying secondary star-faring worlds during domino resolution.",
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
      "Eliminated operatives are permanently removed and replaced only up to a capped substitute roster count.",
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
      "Applies scaled casualty table tiers when total participating military combat strength exceeds the large-battle threshold.",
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
      "Generates post-elimination squad attack profiles dynamically from the destroyed source military unit class.",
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
      "Replaces standard Action Deck C3 bonus draws with direct dice-table mission resolution using each mission's checkAttribute.",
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
      "Enables expanded mission event branches and an abort-shield mechanic protecting qualifying mission groups from first abort triggers.",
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
      "Modifies which orbital ship classes qualify to impose 1-for-1 orbital landing blockades.",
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
      "Allows personal transport offensive ratings to contribute during defensive orbital/detection encounters.",
  }),
  "VAR-EO-08": defineVariant({
    id: "VAR-EO-08",
    flag: "unifiedOrbitalBattlesAndPdbParticipation",
    defaultEnabled: false,
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: Object.freeze<readonly VariantConflict[]>(["separate_interception_stacks"]),
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Supersedes separate orbital interception stacks with a single unified orbital battle per orbit including operational PDB participation.",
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
      "Modifies star-faring domino propagation edges originating from or targeting population homeworlds.",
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
      "Expands Sovereign activation control-state eligibility, immediate political loyalty shifts, and pre-activation assassination visibility.",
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
    applicableTiers: T2_T3_TIERS,
    profiles: PROF_EO,
    dependencies: NO_DEPS,
    conflicts: NO_CONFLICTS,
    supersedes: NO_VARIANTS,
    supersededBy: NO_VARIANTS,
    summary:
      "Enables distributed militia deployment across eligible friendly environs for Province FP and Galactic Resource purchases.",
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
