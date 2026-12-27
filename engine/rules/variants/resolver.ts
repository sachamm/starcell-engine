/**
 * Deterministic variant resolver enforcing preset expansion, tier applicability,
 * dependency checks, conflict detection, supersession (`VAR-EO-14` > `VAR-OB-05`),
 * and explicit suppression flags.
 */

import type {
  HqMode,
  RulesTier,
  RulesetConfig,
  VariantProfile,
} from "../../core/config.js";
import {
  ALL_VARIANT_IDS,
  VARIANT_CATALOG,
  VARIANT_PROFILE_PRESETS,
  type VariantFlagName,
  type VariantId,
} from "./catalog.js";

export type VariantDiagnosticSeverity = "info" | "warning" | "error";

export type VariantDiagnosticCode =
  | "TIER_INAPPLICABLE"
  | "MISSING_DEPENDENCY"
  | "HQ_MODE_DISABLED"
  | "CONFLICT_SEPARATE_INTERCEPTION_STACKS"
  | "SUPERSEDED_VARIANT"
  | "LEGACY_FLAG_ALIAS";

export interface VariantDiagnostic {
  readonly code: VariantDiagnosticCode;
  readonly severity: VariantDiagnosticSeverity;
  readonly variantId: VariantId;
  readonly message: string;
  readonly relatedVariantId?: VariantId;
}

export interface VariantResolutionOptions {
  /**
   * Whether the loaded campaign pack defines `populationHomeworlds` (required by `VAR-EO-09`).
   * Defaults to `true` when not explicitly specified.
   */
  readonly hasPopulationHomeworlds?: boolean;
}

export interface VariantSuppressions {
  readonly suppressExposedHqInstantDefeat: boolean;
  readonly suppressPermittedPublicInferenceB: boolean;
  readonly suppressAllInstantVictories: boolean;
  readonly suppressSeparateInterceptionStacks: boolean;
  readonly suppressStandardBonusDraws: boolean;
}

export interface ResolvedVariants {
  readonly profile: VariantProfile;
  readonly tier: RulesTier;
  readonly hqMode: HqMode;
  readonly requested: Readonly<Record<VariantId, boolean>>;
  readonly active: Readonly<Record<VariantId, boolean>>;
  readonly activeIds: readonly VariantId[];
  readonly supersededIds: readonly VariantId[];
  readonly inapplicableIds: readonly VariantId[];
  readonly flags: Readonly<Record<VariantFlagName, boolean>>;
  readonly suppressions: VariantSuppressions;
  readonly diagnostics: readonly VariantDiagnostic[];
  readonly valid: boolean;
}

function resolveEffectiveHqMode(config: RulesetConfig): HqMode {
  if (config.hqMode !== undefined) {
    return config.hqMode;
  }
  return config.tier === "galactic" ? "fixed_baseline" : "disabled";
}

function readExplicitVariantToggle(
  config: RulesetConfig,
  variantId: VariantId,
): { readonly value: boolean | undefined; readonly viaLegacyAlias: boolean } {
  const meta = VARIANT_CATALOG[variantId];
  const explicit = config.variantFlags[meta.flag];
  if (explicit !== undefined) {
    return { value: explicit, viaLegacyAlias: false };
  }
  if (meta.legacyAlias === "keepMobileRevealed" && config.variantFlags.keepMobileRevealed) {
    return { value: true, viaLegacyAlias: true };
  }
  if (
    meta.legacyAlias === "rebellionControlIgnoresPdb" &&
    config.variantFlags.rebellionControlIgnoresPdb
  ) {
    return { value: true, viaLegacyAlias: true };
  }
  if (
    meta.legacyAlias === "actionResolutionMode" &&
    config.variantFlags.actionResolutionMode === "dice_table"
  ) {
    return { value: true, viaLegacyAlias: true };
  }
  return { value: undefined, viaLegacyAlias: false };
}

/**
 * Deterministically resolves all 19 typed variants from a `RulesetConfig`.
 *
 * Resolution rules:
 * 1. Expands `config.variantProfile` (default `"standard"`) and overlays explicit `config.variantFlags`.
 * 2. Enforces tier applicability (explicitly toggling an inapplicable variant is an error;
 *    profile-inherited inapplicable variants are skipped with an `"info"` diagnostic).
 * 3. Enforces `hqMode !== "disabled"` guard for `VAR-OB-05`.
 * 4. Enforces `populationHomeworlds` dependency for `VAR-EO-09`.
 * 5. Enforces `VAR-EO-08` conflict with separate interception stacks
 *    (`allowStationaryOrbitalInterception === true`).
 * 6. Enforces `VAR-EO-14` superseding `VAR-OB-05`.
 * 7. Computes explicit suppression flags (`suppressExposedHqInstantDefeat`,
 *    `suppressPermittedPublicInferenceB`, `suppressAllInstantVictories`,
 *    `suppressSeparateInterceptionStacks`, `suppressStandardBonusDraws`).
 */
export function resolveVariants(
  config: RulesetConfig,
  options: VariantResolutionOptions = {},
): ResolvedVariants {
  const profile: VariantProfile = config.variantProfile ?? "standard";
  const tier: RulesTier = config.tier;
  const hqMode: HqMode = resolveEffectiveHqMode(config);
  const hasPopulationHomeworlds = options.hasPopulationHomeworlds ?? true;
  const profileSet = new Set<VariantId>(VARIANT_PROFILE_PRESETS[profile]);

  const requested = {} as Record<VariantId, boolean>;
  const active = {} as Record<VariantId, boolean>;
  const explicitRequested = new Set<VariantId>();
  const diagnostics: VariantDiagnostic[] = [];
  const inapplicableIds: VariantId[] = [];
  const supersededIds: VariantId[] = [];

  // Step 1: Collect requested flags (profile baseline + explicit overrides/legacy aliases)
  for (const id of ALL_VARIANT_IDS) {
    const fromProfile = profileSet.has(id);
    const { value: explicit, viaLegacyAlias } = readExplicitVariantToggle(config, id);

    if (viaLegacyAlias) {
      diagnostics.push(
        Object.freeze({
          code: "LEGACY_FLAG_ALIAS",
          severity: "info",
          variantId: id,
          message: `Variant ${id} (${VARIANT_CATALOG[id].flag}) activated via legacy flag "${VARIANT_CATALOG[id].legacyAlias}".`,
        }),
      );
    }

    const isRequested = explicit !== undefined ? explicit : fromProfile;
    requested[id] = isRequested;
    active[id] = isRequested;

    if (explicit === true) {
      explicitRequested.add(id);
    }
  }

  // Step 2: Tier applicability & dependency guards
  for (const id of ALL_VARIANT_IDS) {
    if (!active[id]) {
      continue;
    }
    const meta = VARIANT_CATALOG[id];
    const isExplicit = explicitRequested.has(id);

    if (!meta.applicableTiers.includes(tier)) {
      active[id] = false;
      inapplicableIds.push(id);
      diagnostics.push(
        Object.freeze({
          code: "TIER_INAPPLICABLE",
          severity: isExplicit ? "error" : "info",
          variantId: id,
          message: `Variant ${id} (${meta.flag}) applies to [${meta.applicableTiers.join(", ")}] and cannot be active on tier "${tier}".`,
        }),
      );
      continue;
    }

    if (meta.dependencies.includes("hq_enabled") && hqMode === "disabled") {
      active[id] = false;
      diagnostics.push(
        Object.freeze({
          code: "HQ_MODE_DISABLED",
          severity: isExplicit ? "error" : "warning",
          variantId: id,
          message: `Variant ${id} (${meta.flag}) requires hqMode !== "disabled".`,
        }),
      );
      continue;
    }

    if (meta.dependencies.includes("population_homeworlds") && !hasPopulationHomeworlds) {
      active[id] = false;
      diagnostics.push(
        Object.freeze({
          code: "MISSING_DEPENDENCY",
          severity: "error",
          variantId: id,
          message: `Variant ${id} (${meta.flag}) requires campaign populationHomeworlds data.`,
        }),
      );
      continue;
    }
  }

  // Step 3: Conflict check (VAR-EO-08 conflicts with separate interception stacks)
  if (active["VAR-EO-08"] && config.allowStationaryOrbitalInterception === true) {
    diagnostics.push(
      Object.freeze({
        code: "CONFLICT_SEPARATE_INTERCEPTION_STACKS",
        severity: "error",
        variantId: "VAR-EO-08",
        message:
          "Variant VAR-EO-08 (unifiedOrbitalBattlesAndPdbParticipation) conflicts with separate interception stacks (allowStationaryOrbitalInterception=true).",
      }),
    );
  }

  // Step 4: Supersession (VAR-EO-14 supersedes VAR-OB-05)
  for (const id of ALL_VARIANT_IDS) {
    if (!active[id]) {
      continue;
    }
    const meta = VARIANT_CATALOG[id];
    for (const targetId of meta.supersedes) {
      if (active[targetId]) {
        active[targetId] = false;
        supersededIds.push(targetId);
        const targetMeta = VARIANT_CATALOG[targetId];
        const msg: string = `Variant ${targetId} (${targetMeta.flag}) is superseded by ${id} (${meta.flag}).`;
        diagnostics.push(
          Object.freeze<VariantDiagnostic>({
            code: "SUPERSEDED_VARIANT",
            severity: "info",
            variantId: targetId,
            relatedVariantId: id,
            message: msg,
          }),
        );
      }
    }
  }

  const activeIds = Object.freeze(ALL_VARIANT_IDS.filter((id) => active[id]));
  const flagsBuilder: Record<string, boolean> = {};
  for (const id of ALL_VARIANT_IDS) {
    flagsBuilder[VARIANT_CATALOG[id].flag] = active[id];
  }
  const flags = Object.freeze(flagsBuilder) as Readonly<Record<VariantFlagName, boolean>>;

  const suppressions: VariantSuppressions = Object.freeze({
    suppressExposedHqInstantDefeat: active["VAR-OB-05"] || active["VAR-EO-14"],
    suppressPermittedPublicInferenceB: active["VAR-OB-05"] || active["VAR-EO-14"],
    suppressAllInstantVictories: active["VAR-EO-14"],
    suppressSeparateInterceptionStacks: active["VAR-EO-08"],
    suppressStandardBonusDraws: active["VAR-EO-04"],
  });

  const valid = !diagnostics.some((d) => d.severity === "error");

  return Object.freeze({
    profile,
    tier,
    hqMode,
    requested: Object.freeze(requested),
    active: Object.freeze(active),
    activeIds,
    supersededIds: Object.freeze(supersededIds),
    inapplicableIds: Object.freeze(inapplicableIds),
    flags: Object.freeze(flags),
    suppressions,
    diagnostics: Object.freeze(diagnostics),
    valid,
  });
}

/**
 * Convenience helper to test whether a specific variant is active.
 */
export function isVariantActive(
  resolvedOrConfig: ResolvedVariants | RulesetConfig,
  variantId: VariantId,
): boolean {
  if ("active" in resolvedOrConfig) {
    return resolvedOrConfig.active[variantId];
  }
  return resolveVariants(resolvedOrConfig).active[variantId];
}
