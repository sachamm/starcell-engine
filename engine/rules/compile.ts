import { lookupMilitaryCrtCell } from "./queries/tables/military-crt.js";
import { lookupOperativeCrtCell, lookupBreakOffThresholds } from "./tables/operative-crt.js";
import { lookupSquadProfile } from "./queries/tables/squad.js";
import { canonicalStringify, deepCloneJson } from "../core/canonical.js";
import type {
  CompiledRuleset,
  HqMode,
  RulesCapabilities,
  RulesetConfig,
} from "../core/config.js";
import { resolveVariants, type VariantResolutionOptions } from "./variants/resolver.js";

export class RulesCompilationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RulesCompilationError";
    this.code = code;
  }
}

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function encodeUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >>> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(
        0xe0 | (code >>> 12),
        0x80 | ((code >>> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >>> 18),
        0x80 | ((code >>> 12) & 0x3f),
        0x80 | ((code >>> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/**
 * Pure ES2023 SHA-256 hex digest (zero Node/DOM dependencies).
 */
export function sha256HexPure(input: string): string {
  const data = encodeUtf8(input);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;

  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = (rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Computes a deterministic canonical fingerprint for any JSON-serializable ruleset payload.
 */
export function computeCanonicalFingerprint(value: unknown): string {
  return sha256HexPure(canonicalStringify(value));
}

const STAR_SYSTEM_CAPABILITIES: RulesCapabilities = Object.freeze({
  spaceMovement: false,
  spaceCombat: false,
  forcePointEconomy: false,
  secretBaseRelocation: false,
  provincialEvents: false,
  galacticAtrocity: false,
});

function buildTierCapabilities(
  config: RulesetConfig,
  hqMode: HqMode,
): RulesCapabilities {
  if (config.tier === "star_system") {
    return STAR_SYSTEM_CAPABILITIES;
  }
  const base: RulesCapabilities =
    config.tier === "province"
      ? {
          spaceMovement: true,
          spaceCombat: true,
          forcePointEconomy: true,
          secretBaseRelocation: hqMode === "relocatable_extension",
          provincialEvents: false,
          galacticAtrocity: false,
        }
      : {
          spaceMovement: true,
          spaceCombat: true,
          forcePointEconomy: true,
          secretBaseRelocation: hqMode === "relocatable_extension",
          provincialEvents: true,
          galacticAtrocity: true,
        };

  if (config.capabilities === undefined) {
    return Object.freeze(base);
  }
  return Object.freeze({
    spaceMovement: config.capabilities.spaceMovement ?? base.spaceMovement,
    spaceCombat: config.capabilities.spaceCombat ?? base.spaceCombat,
    forcePointEconomy: config.capabilities.forcePointEconomy ?? base.forcePointEconomy,
    secretBaseRelocation: config.capabilities.secretBaseRelocation ?? base.secretBaseRelocation,
    provincialEvents: config.capabilities.provincialEvents ?? base.provincialEvents,
    galacticAtrocity: config.capabilities.galacticAtrocity ?? base.galacticAtrocity,
  });
}

/**
 * Compiles and validates a serializable RulesetConfig into an immutable ResolvedRuleset
 * across all three tiers (`star_system`, `province`, `galactic`), integrating typed
 * variant resolution (`resolveVariants`) and exposing `hqMode` + tier capabilities.
 */
export function compileRuleset(
  config: RulesetConfig,
  options?: VariantResolutionOptions,
): CompiledRuleset {
  if (config.schemaVersion !== 1) {
    throw new RulesCompilationError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `Unsupported ruleset schemaVersion: ${String(config.schemaVersion)}.`,
    );
  }
  if (
    config.tier !== "star_system" &&
    config.tier !== "province" &&
    config.tier !== "galactic"
  ) {
    throw new RulesCompilationError(
      "UNSUPPORTED_TIER",
      `Unsupported rules tier "${String(config.tier)}".`,
    );
  }
  if (config.baseline !== "official_2e") {
    throw new RulesCompilationError(
      "UNSUPPORTED_BASELINE",
      `Unsupported rules baseline "${String(config.baseline)}".`,
    );
  }
  if (config.tier === "province") {
    const issue = provinceConfigDiagnostics(config)[0];
    if (issue) throw new RulesCompilationError(issue.code, issue.message);
  }
  if (config.tier === "star_system") {
    if (config.variantFlags.actionResolutionMode === "dice_table") {
      throw new RulesCompilationError(
        "UNSUPPORTED_ACTION_RESOLUTION_MODE",
        `Dice-based mission resolution is not yet wired in star_system mission handlers.`,
      );
    }
    // R-P2-12: Reject unwired Phase 2 variant profiles, HQ modes, and variant flags in star_system tier
    if (config.variantProfile !== undefined && config.variantProfile !== "standard") {
      throw new RulesCompilationError(
        "UNSUPPORTED_VARIANT",
        `Variant profile "${config.variantProfile}" is not wired in Phase 1 star_system tier.`,
      );
    }
    if (config.hqMode !== undefined && config.hqMode !== "disabled") {
      throw new RulesCompilationError(
        "UNSUPPORTED_VARIANT",
        `HQ mode "${config.hqMode}" is not wired in Phase 1 star_system tier.`,
      );
    }
    const UNWIRED_VARIANT_FLAGS = [
      "persistInspectedMobileVisibility",
      "rebellionPropagationEligibility",
      "restrictEmergencyCrossProvinceMove",
      "disableExposedHqInstantDefeat",
      "permanentOperativeEliminationWithCappedSubs",
      "largeBattleCasualtyScaling",
      "unitDependentSquadGeneration",
      "diceBasedMissionResolution",
      "expandedMissionEventsAndAbortShield",
      "alternateLandingBlockadeEligibility",
      "shipOffenseInDefensiveEncounters",
      "unifiedOrbitalBattlesAndPdbParticipation",
      "alternateHomeworldPropagation",
      "expandedSovereignActivationAndPolitics",
      "revisedSecretsAndEvents",
      "distributedMilitiaRecruitment",
      "revisedAtrocityTargetingAndDestruction",
      "graduatedEndgameWithoutInstantVictory",
    ] as const;
    for (const flagName of UNWIRED_VARIANT_FLAGS) {
      if (config.variantFlags[flagName] === true) {
        throw new RulesCompilationError(
          "UNSUPPORTED_VARIANT",
          `Variant flag "${flagName}" is not wired in Phase 1 star_system tier.`,
        );
      }
    }
    if (config.visibility.undetectedOperativeVisibility === "hidden_from_opponent") {
      throw new RulesCompilationError(
        "UNSUPPORTED_VISIBILITY_MODE",
        `Visibility mode "hidden_from_opponent" is not supported on star_system tier (use "public_untargetable").`,
      );
    }
    if (config.visibility.missionAssignmentsVisible === false) {
      throw new RulesCompilationError(
        "UNSUPPORTED_MISSION_VISIBILITY",
        `missionAssignmentsVisible=false is not supported on star_system tier.`,
      );
    }
    if (config.capabilities !== undefined) {
      const capEntries = Object.entries(config.capabilities) as [
        keyof RulesCapabilities,
        boolean | undefined,
      ][];
      for (const [capName, enabled] of capEntries) {
        if (enabled === true) {
          throw new RulesCompilationError(
            "UNSUPPORTED_CAPABILITY",
            `Phase 2 capability "${capName}" cannot be enabled in star_system tier.`,
          );
        }
      }
    }
  }

  const resolvedVariants = resolveVariants(config, options);
  if (!resolvedVariants.valid) {
    const errMessages = resolvedVariants.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => `${d.code}: ${d.message}`)
      .join("; ");
    throw new RulesCompilationError(
      "INVALID_VARIANT_CONFIGURATION",
      `Invalid variant configuration: ${errMessages}`,
    );
  }
  if (config.tier === "star_system" && resolvedVariants.suppressions.suppressStandardBonusDraws) {
    throw new RulesCompilationError(
      "UNSUPPORTED_ACTION_RESOLUTION_MODE",
      `Dice-based mission resolution (VAR-EO-04) is not yet wired in star_system mission handlers; disable diceBasedMissionResolution explicitly when compiling star_system.`,
    );
  }

  const hqMode: HqMode = resolvedVariants.hqMode;
  const capabilities = buildTierCapabilities(config, hqMode);
  const normalizedConfig = deepCloneJson(config);
  const variantsSummary = Object.freeze({
    profile: resolvedVariants.profile,
    tier: resolvedVariants.tier,
    hqMode: resolvedVariants.hqMode,
    activeIds: resolvedVariants.activeIds,
    supersededIds: resolvedVariants.supersededIds,
    inapplicableIds: resolvedVariants.inapplicableIds,
    flags: resolvedVariants.flags,
    suppressions: Object.freeze({ ...resolvedVariants.suppressions }),
    valid: resolvedVariants.valid,
  });

  const fingerprint = computeCanonicalFingerprint({
    config: fingerprintConfig(normalizedConfig),
    capabilities,
    hqMode,
    activeVariants: variantsSummary.activeIds,
  });

  return Object.freeze({
    config: Object.freeze(normalizedConfig),
    capabilities,
    hqMode,
    variants: variantsSummary,
    fingerprint,
  });
}


// Keep the legacy payload unchanged when additive settings merely spell out defaults.
function fingerprintConfig(config: RulesetConfig): RulesetConfig {
  if (config.tier === "province") return config;
  const result = { ...config, corrections: { ...config.corrections } };
  if (result.allowStationaryOrbitalInterception === false) delete result.allowStationaryOrbitalInterception;
  if (result.purchaseDeploymentMode === "tier_source_specific") delete result.purchaseDeploymentMode;
  const standard = result.corrections.clarificationProfile !== "strict_baseline";
  const defaults: Partial<RulesetConfig["corrections"]> = {
    clarificationProfile: "standard",
    enforceSingleOrbitalRescuePerOrbit: standard,
    damagedShipCanDescendOrbitToEnviron: standard,
    driftAllowsMaintenanceActions: standard,
    orbitalLandingBlocking: standard,
    orbitalReactionBlockingAndRaking: standard,
    uncontrolledPdbAttackAllowed: standard,
    pdbSuppressionMode: standard ? "temporary_suppress" : "immediate_down",
    allowDirectDescentFromInterplanetary: true,
    capitalLossLocksPdbPosture: config.tier === "galactic",
    cargoCapacityPolicy: "one_non_mobile_per_mobile",
  };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (result.corrections[key] === defaults[key]) Reflect.deleteProperty(result.corrections, key);
  }
  return result;
}

export function provinceConfigDiagnostics(config: RulesetConfig) {
  const errors: { code: string; message: string }[] = [];
  const add = (code: string, message: string) => errors.push({ code, message });
  for (const key of ["provincialEvents", "galacticAtrocity"] as const) {
    if (config.capabilities?.[key]) add("UNSUPPORTED_CAPABILITY", key + " cannot be enabled in province.");
  }
  if (config.visibility.undetectedOperativeVisibility === "hidden_from_opponent")
    add("UNSUPPORTED_VISIBILITY_MODE", "Province cannot use hidden_from_opponent.");
  if (!config.visibility.missionAssignmentsVisible)
    add("UNSUPPORTED_MISSION_VISIBILITY", "Province requires missionAssignmentsVisible.");
  if (config.variantProfile && config.variantProfile !== "standard")
    add("UNSUPPORTED_VARIANT", "Unwired Province profile " + config.variantProfile);
  for (const [key, value] of Object.entries(config.variantFlags)) {
    if (
      !["rebellionControlIgnoresPdb", "alternateControlConversion", "persistInspectedMobileVisibility",
        "largeBattleCasualtyScaling", "unitDependentSquadGeneration", "alternateLandingBlockadeEligibility",
        "shipOffenseInDefensiveEncounters", "unifiedOrbitalBattlesAndPdbParticipation"].includes(key) &&
      (value === true || value === "dice_table")
    )
      add("UNSUPPORTED_VARIANT", "Unwired Province variant " + key);
  }
  const tables = config.tableOverrides;
  for (let col = 0; col <= 10; col++) {
    if (col < 10) {
      const { active, inactive } = lookupBreakOffThresholds(col, tables);
      if (active > inactive)
        add("INVALID_BREAK_OFF", "operativeBreakOff active must be <= inactive at column " + col);
    }
    for (let die = 1; die <= 6; die++) {
      try {
        lookupMilitaryCrtCell(col, die, tables, "province_strict");
      } catch (e) {
        add("INVALID_MILITARY_CRT", "militaryCrt " + col + "/" + die + ": " + String(e));
      }
      if (col === 10) continue;
      try {
        const cell = lookupOperativeCrtCell(col, die, tables);
        if (Math.max(cell.attackerWounds, cell.defenderWounds) > 10)
          add("INVALID_OPERATIVE_CRT", "operativeCrt wounds exceed 10 at " + col + "/" + die);
      } catch (e) {
        add("INVALID_OPERATIVE_CRT", String(e));
      }
    }
  }
  for (const strength of [1, 2, 3, 5, 8, 12]) {
    const squad = lookupSquadProfile(strength, false, tables);
    if (
      squad.endurance > 62 ||
      squad.endurance < 0 ||
      !Number.isSafeInteger(squad.combat) ||
      squad.combat < 0 ||
      BigInt(squad.combat) + 2n > BigInt(Number.MAX_SAFE_INTEGER)
    )
      add("INVALID_SQUAD", "Unsafe squad combat or endurance + 2 exceeds 64 at " + squad.tierKey);
  }
  return errors;
}
