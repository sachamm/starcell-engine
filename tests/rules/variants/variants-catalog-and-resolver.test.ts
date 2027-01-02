import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  type RulesTier,
  type RulesetConfig,
} from "../../../engine/core/config.js";
import {
  ALL_VARIANT_IDS,
  VARIANT_BY_FLAG,
  VARIANT_CATALOG,
  VARIANT_CATALOG_LIST,
  VARIANT_PROFILE_PRESETS,
  expandVariantProfile,
  isVariantActive,
  resolveVariants,
  type VariantId,
} from "../../../engine/rules/variants/index.js";

function makeConfig(overrides: Partial<RulesetConfig> = {}): RulesetConfig {
  return {
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    ...overrides,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      ...(overrides.variantFlags ?? {}),
    },
  };
}

test("VARIANT_CATALOG defines all 19 typed variants with complete metadata", () => {
  assert.equal(ALL_VARIANT_IDS.length, 19);
  assert.equal(VARIANT_CATALOG_LIST.length, 19);

  const uniqueFlags = new Set(VARIANT_CATALOG_LIST.map((v) => v.flag));
  assert.equal(uniqueFlags.size, 19);

  for (const id of ALL_VARIANT_IDS) {
    const meta = VARIANT_CATALOG[id];
    assert.equal(meta.id, id);
    assert.equal(meta.defaultEnabled, false);
    assert.ok(meta.applicableTiers.length >= 1);
    assert.ok(meta.profiles.length >= 1);
    assert.ok(meta.summary.length > 10);
    assert.equal(VARIANT_BY_FLAG[meta.flag].id, id);
  }

  // VAR-OB-02 belongs to both optional_balance and extended_overhaul
  assert.deepEqual(VARIANT_CATALOG["VAR-OB-02"].profiles, [
    "optional_balance",
    "extended_overhaul",
  ]);
  // VAR-EO-14 supersedes VAR-OB-05
  assert.deepEqual(VARIANT_CATALOG["VAR-EO-14"].supersedes, ["VAR-OB-05"]);
  assert.deepEqual(VARIANT_CATALOG["VAR-OB-05"].supersededBy, ["VAR-EO-14"]);
  // VAR-EO-08 is non-conflicting with interception stacks
  assert.deepEqual(VARIANT_CATALOG["VAR-EO-08"].conflicts, []);
  // VAR-EO-12 is Galactic-only (excluded from Province)
  assert.deepEqual(VARIANT_CATALOG["VAR-EO-12"].applicableTiers, ["galactic"]);
  // VAR-OB-02 is unified with legacy alias rebellionControlIgnoresPdb
  assert.equal(VARIANT_CATALOG["VAR-OB-02"].legacyAlias, "rebellionControlIgnoresPdb");
});

test("Preset profile expansion produces exact membership per tier", () => {
  assert.deepEqual(VARIANT_PROFILE_PRESETS.standard, []);
  assert.deepEqual(VARIANT_PROFILE_PRESETS.optional_balance, [
    "VAR-OB-01",
    "VAR-OB-02",
    "VAR-OB-03",
    "VAR-OB-04",
    "VAR-OB-05",
  ]);
  assert.equal(VARIANT_PROFILE_PRESETS.extended_overhaul.length, 15);
  assert.ok(VARIANT_PROFILE_PRESETS.extended_overhaul.includes("VAR-OB-02"));

  assert.deepEqual(expandVariantProfile("optional_balance", "star_system"), [
    "VAR-OB-01",
    "VAR-OB-02",
  ]);
  assert.deepEqual(expandVariantProfile("optional_balance", "province"), [
    "VAR-OB-01",
    "VAR-OB-02",
    "VAR-OB-03",
  ]);
  assert.deepEqual(expandVariantProfile("optional_balance", "galactic"), [
    "VAR-OB-01",
    "VAR-OB-02",
    "VAR-OB-03",
    "VAR-OB-04",
    "VAR-OB-05",
  ]);

  assert.deepEqual(expandVariantProfile("extended_overhaul", "star_system"), [
    "VAR-OB-02",
    "VAR-EO-01",
    "VAR-EO-02",
    "VAR-EO-03",
    "VAR-EO-04",
    "VAR-EO-05",
  ]);
  // Province has 11 extended_overhaul variants (VAR-OB-02 + VAR-EO-01..10; VAR-EO-12 is Galactic-only)
  assert.deepEqual(expandVariantProfile("extended_overhaul", "province"), [
    "VAR-OB-02",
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
  ]);
});

test("resolveVariants baseline standard profile disables all 19 variants and suppressions", () => {
  const resolved = resolveVariants(makeConfig({ tier: "galactic" }));
  assert.equal(resolved.valid, true);
  assert.equal(resolved.profile, "standard");
  assert.deepEqual(resolved.activeIds, []);
  assert.deepEqual(resolved.supersededIds, []);
  assert.equal(resolved.suppressions.suppressExposedHqInstantDefeat, false);
  assert.equal(resolved.suppressions.suppressPermittedPublicInferenceB, false);
  assert.equal(resolved.suppressions.suppressAllInstantVictories, false);
  assert.equal(resolved.suppressions.useUnifiedOrbitalBattle, false);
  assert.equal(resolved.suppressions.suppressStandardBonusDraws, false);
});

test("resolveVariants enforces tier applicability (info for profile, error for explicit toggle)", () => {
  // Profile on star_system skips T2/T3 variants cleanly with info diagnostics
  const profileT1 = resolveVariants(
    makeConfig({ tier: "star_system", variantProfile: "optional_balance" }),
  );
  assert.equal(profileT1.valid, true);
  assert.deepEqual(profileT1.activeIds, ["VAR-OB-01", "VAR-OB-02"]);
  assert.deepEqual(profileT1.inapplicableIds, ["VAR-OB-03", "VAR-OB-04", "VAR-OB-05"]);
  assert.ok(
    profileT1.diagnostics.every((d) => d.code === "TIER_INAPPLICABLE" && d.severity === "info"),
  );

  // Explicit toggle of T3-only variant on star_system is an error
  const explicitBadTier = resolveVariants(
    makeConfig({
      tier: "star_system",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        restrictEmergencyCrossProvinceMove: true,
      },
    }),
  );
  assert.equal(explicitBadTier.valid, false);
  assert.equal(explicitBadTier.active["VAR-OB-04"], false);
  assert.ok(
    explicitBadTier.diagnostics.some(
      (d) =>
        d.code === "TIER_INAPPLICABLE" &&
        d.severity === "error" &&
        d.variantId === "VAR-OB-04",
    ),
  );
});

test("resolveVariants enforces hqMode !== disabled guard for VAR-OB-05", () => {
  const explicitBlocked = resolveVariants(
    makeConfig({
      tier: "galactic",
      hqMode: "disabled",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        disableExposedHqInstantDefeat: true,
      },
    }),
  );
  assert.equal(explicitBlocked.valid, false);
  assert.equal(explicitBlocked.active["VAR-OB-05"], false);
  assert.equal(explicitBlocked.suppressions.suppressExposedHqInstantDefeat, false);
  assert.ok(
    explicitBlocked.diagnostics.some(
      (d) => d.code === "HQ_MODE_DISABLED" && d.severity === "error" && d.variantId === "VAR-OB-05",
    ),
  );

  const enabledFixed = resolveVariants(
    makeConfig({
      tier: "galactic",
      hqMode: "fixed_baseline",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        disableExposedHqInstantDefeat: true,
      },
    }),
  );
  assert.equal(enabledFixed.valid, true);
  assert.equal(enabledFixed.active["VAR-OB-05"], true);
  assert.equal(enabledFixed.suppressions.suppressExposedHqInstantDefeat, true);
  assert.equal(enabledFixed.suppressions.suppressPermittedPublicInferenceB, true);
  assert.equal(enabledFixed.suppressions.suppressAllInstantVictories, false);
});

test("resolveVariants enforces VAR-EO-14 superseding VAR-OB-05", () => {
  const resolved = resolveVariants(
    makeConfig({
      tier: "galactic",
      hqMode: "relocatable_extension",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        disableExposedHqInstantDefeat: true,
        graduatedEndgameWithoutInstantVictory: true,
      },
    }),
  );

  assert.equal(resolved.valid, true);
  assert.equal(resolved.active["VAR-EO-14"], true);
  assert.equal(resolved.active["VAR-OB-05"], false);
  assert.deepEqual(resolved.supersededIds, ["VAR-OB-05"]);
  assert.equal(resolved.suppressions.suppressExposedHqInstantDefeat, true);
  assert.equal(resolved.suppressions.suppressPermittedPublicInferenceB, true);
  assert.equal(resolved.suppressions.suppressAllInstantVictories, true);
  assert.ok(
    resolved.diagnostics.some(
      (d) =>
        d.code === "SUPERSEDED_VARIANT" &&
        d.variantId === "VAR-OB-05" &&
        d.relatedVariantId === "VAR-EO-14",
    ),
  );
});

test("resolveVariants allows VAR-EO-08 alongside stationary interception and restricts VAR-EO-12 to Galactic", () => {
  const withStationary = resolveVariants(
    makeConfig({
      tier: "province",
      allowStationaryOrbitalInterception: true,
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        unifiedOrbitalBattlesAndPdbParticipation: true,
      },
    }),
  );
  assert.equal(withStationary.valid, true);
  assert.equal(withStationary.active["VAR-EO-08"], true);
  assert.equal(withStationary.suppressions.useUnifiedOrbitalBattle, true);

  const withoutStationary = resolveVariants(
    makeConfig({
      tier: "province",
      allowStationaryOrbitalInterception: false,
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        unifiedOrbitalBattlesAndPdbParticipation: true,
      },
    }),
  );
  assert.equal(withoutStationary.valid, true);
  assert.equal(withoutStationary.active["VAR-EO-08"], true);
  assert.equal(withoutStationary.suppressions.useUnifiedOrbitalBattle, true);

  // Explicit VAR-EO-12 on Province is rejected as TIER_INAPPLICABLE
  const varEo12Province = resolveVariants(
    makeConfig({
      tier: "province",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        distributedMilitiaRecruitment: true,
      },
    }),
  );
  assert.equal(varEo12Province.valid, false);
  assert.equal(varEo12Province.active["VAR-EO-12"], false);
  assert.ok(
    varEo12Province.diagnostics.some(
      (d) =>
        d.code === "TIER_INAPPLICABLE" &&
        d.severity === "error" &&
        d.variantId === "VAR-EO-12",
    ),
  );
});

test("resolveVariants checks populationHomeworlds dependency for VAR-EO-09", () => {
  const missingDep = resolveVariants(
    makeConfig({
      tier: "province",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        alternateHomeworldPropagation: true,
      },
    }),
    { hasPopulationHomeworlds: false },
  );
  assert.equal(missingDep.valid, false);
  assert.equal(missingDep.active["VAR-EO-09"], false);
  assert.ok(
    missingDep.diagnostics.some(
      (d) => d.code === "MISSING_DEPENDENCY" && d.variantId === "VAR-EO-09",
    ),
  );
});

test("resolveVariants supports legacy Phase 1 flag aliases and explicit profile opt-outs", () => {
  const legacy = resolveVariants(
    makeConfig({
      tier: "star_system",
      variantFlags: {
        keepMobileRevealed: true,
        rebellionControlIgnoresPdb: true,
        actionResolutionMode: "dice_table",
      },
    }),
  );
  assert.equal(legacy.valid, true);
  assert.equal(isVariantActive(legacy, "VAR-OB-01"), true);
  // VAR-OB-02 unifies legacy rebellionControlIgnoresPdb: true across all tiers
  assert.equal(isVariantActive(legacy, "VAR-OB-02"), true);
  assert.equal(isVariantActive(legacy, "VAR-EO-04"), true);
  assert.equal(legacy.suppressions.suppressStandardBonusDraws, true);

  // Explicit legacy true + canonical false is an invalid configuration conflict
  const conflictingAlias = resolveVariants(
    makeConfig({
      tier: "star_system",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: true,
        alternateControlConversion: false,
        actionResolutionMode: "card_deck",
      },
    }),
  );
  assert.equal(conflictingAlias.valid, false);
  assert.ok(
    conflictingAlias.diagnostics.some(
      (d) =>
        d.code === "CONFLICTING_LEGACY_ALIAS" &&
        d.severity === "error" &&
        d.variantId === "VAR-OB-02",
    ),
  );

  // Mandatory legacy false means "not requested / unset" (profile still enables VAR-OB-02)
  const profileWithLegacyFalse = resolveVariants(
    makeConfig({
      tier: "province",
      variantProfile: "optional_balance",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
      },
    }),
  );
  assert.equal(profileWithLegacyFalse.valid, true);
  assert.equal(profileWithLegacyFalse.active["VAR-OB-02"], true);

  // Explicit false overrides profile preset
  const optOut = resolveVariants(
    makeConfig({
      tier: "galactic",
      variantProfile: "optional_balance",
      variantFlags: {
        keepMobileRevealed: false,
        rebellionControlIgnoresPdb: false,
        actionResolutionMode: "card_deck",
        alternateControlConversion: false,
      },
    }),
  );
  assert.equal(optOut.valid, true);
  assert.equal(optOut.active["VAR-OB-02"], false);
  assert.equal(optOut.active["VAR-OB-01"], true);
});

test("Property: resolveVariants is deterministic across all profiles and tiers", () => {
  const tiers: readonly RulesTier[] = ["star_system", "province", "galactic"];
  const profiles = ["standard", "optional_balance", "extended_overhaul"] as const;

  for (const tier of tiers) {
    for (const variantProfile of profiles) {
      const cfg = makeConfig({ tier, variantProfile });
      const r1 = resolveVariants(cfg);
      const r2 = resolveVariants(cfg);
      assert.deepEqual(r1, r2);
      // Every active variant must be applicable to the current tier
      for (const id of r1.activeIds) {
        assert.ok(
          VARIANT_CATALOG[id].applicableTiers.includes(tier),
          `Active variant ${id} must be applicable to ${tier}`,
        );
      }
      // Every active flag matches active map
      for (const id of ALL_VARIANT_IDS as readonly VariantId[]) {
        assert.equal(r1.flags[VARIANT_CATALOG[id].flag], r1.active[id]);
      }
    }
  }
});
