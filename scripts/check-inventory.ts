import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_DECISION_KINDS,
  TIER1_DECISION_KINDS,
  TIER2_DECISION_KINDS,
  TIER3_DECISION_KINDS,
} from "../engine/core/decisions.js";
import * as rulesQueries from "../engine/rules/queries/index.js";
import { TIER2_QUERY_NAMES } from "../engine/rules/queries/province-queries.js";
import { ALL_VARIANT_IDS, VARIANT_CATALOG, type VariantId } from "../engine/rules/variants/catalog.js";

export type InventoryTier = "star_system" | "province" | "galactic";
export type VerificationStatus = "verified" | "planned" | "in_progress";

export interface InventoryRuleEntry {
  readonly requirementId: string;
  readonly tier: InventoryTier;
  readonly profile: "standard" | "relocatable_extension" | "fixed_baseline" | "optional_balance" | "extended_overhaul";
  readonly subsystem: string;
  readonly summary: string;
  readonly preconditions: string;
  readonly transition: string;
  readonly exceptions: string;
  readonly observability: string;
  readonly testIds: readonly string[];
  readonly verificationStatus: VerificationStatus;
}

export interface InventoryDecisionKindEntry {
  readonly requirementId: string;
  readonly decisionKind: string;
  readonly tier: InventoryTier;
  readonly subsystem: string;
  readonly surface: "map" | "slideover" | "inspect" | "bar";
  readonly testIds?: readonly string[];
  readonly verificationStatus: VerificationStatus;
}

export interface InventoryQueryEntry {
  readonly requirementId: string;
  readonly queryName: string;
  readonly tier: InventoryTier;
  readonly subsystem: string;
  readonly testIds?: readonly string[];
  readonly verificationStatus: VerificationStatus;
}

export interface InventoryVariantEntry {
  readonly requirementId: string;
  readonly variantId: string;
  readonly flag: string;
  readonly profile: readonly ("optional_balance" | "extended_overhaul")[];
  readonly applicableTiers: readonly InventoryTier[];
  readonly summary: string;
  readonly testIds?: readonly string[];
  readonly verificationStatus: VerificationStatus;
}

export interface InventoryErrataEntry {
  readonly requirementId: string;
  readonly errataId: string;
  readonly applicableTiers: readonly InventoryTier[];
  readonly summary: string;
  readonly testIds?: readonly string[];
  readonly verificationStatus: VerificationStatus;
}

export interface RequirementsInventory {
  readonly schemaVersion: string;
  readonly generatedForPhase: string;
  readonly counts: {
    readonly tier1DecisionKinds: number;
    readonly tier2DecisionKinds: number;
    readonly tier3DecisionKinds: number;
    readonly totalDecisionKinds: number;
    readonly tier1Queries: number;
    readonly tier2Queries: number;
    readonly tier3Queries: number;
    readonly totalQueries: number;
    readonly variants: number;
    readonly errata: number;
  };
  readonly rules: readonly InventoryRuleEntry[];
  readonly decisionKinds: readonly InventoryDecisionKindEntry[];
  readonly queries: readonly InventoryQueryEntry[];
  readonly variants: readonly InventoryVariantEntry[];
  readonly errata: readonly InventoryErrataEntry[];
}

export interface InventoryCheckOptions {
  readonly verifyTestPaths?: boolean;
}

export interface InventoryCheckResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly summary: {
    readonly totalRequirementIds: number;
    readonly rules: number;
    readonly decisionKinds: { readonly t1: number; readonly t2: number; readonly t3: number; readonly total: number };
    readonly queries: { readonly t1: number; readonly t2: number; readonly t3: number; readonly total: number };
    readonly variants: number;
    readonly errata: number;
  };
}

const VALID_TIERS = new Set<string>(["star_system", "province", "galactic"]);
const VALID_STATUSES = new Set<string>(["verified", "planned", "in_progress"]);
const VALID_SURFACES = new Set<string>(["map", "slideover", "inspect", "bar"]);
const VALID_RULE_PROFILES = new Set<string>([
  "standard",
  "relocatable_extension",
  "fixed_baseline",
  "optional_balance",
  "extended_overhaul",
]);
const VALID_VARIANT_PROFILES = new Set<string>(["optional_balance", "extended_overhaul"]);
const KNOWN_TIER1_QUERY_NAMES = new Set<string>(Object.keys(rulesQueries.createRulesQuerySet()));
const KNOWN_TIER2_QUERY_NAMES = new Set<string>(TIER2_QUERY_NAMES);
const KNOWN_TIER3_QUERY_NAMES = new Set<string>([
  "previewTaxation",
  "explainUpkeepObligations",
  "explainStrategicAssignment",
  "previewAtrocityBacklash",
  "explainGalacticVictory",
]);

function isValidEnumString(value: unknown, allowed: ReadonlySet<string>): value is string {
  return typeof value === "string" && allowed.has(value);
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const item of setA) {
    if (!setB.has(item)) return false;
  }
  return true;
}

function validateOptionalTestIds(
  testIds: unknown,
  verificationStatus: unknown,
  label: string,
  kindLabel: string,
  errors: string[],
): void {
  if (testIds === undefined) {
    return;
  }
  if (
    !Array.isArray(testIds) ||
    testIds.some((t) => typeof t !== "string" || t.trim().length === 0)
  ) {
    errors.push(`${label}: testIds must be an array of non-empty strings.`);
    return;
  }
  if (verificationStatus === "verified" && testIds.length === 0) {
    errors.push(`${label}: verified ${kindLabel} must list at least one testId.`);
  }
}

export function validateRequirementsInventory(data: unknown): InventoryCheckResult {
  const errors: string[] = [];

  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return {
      ok: false,
      errors: ["Inventory root must be a JSON object."],
      summary: {
        totalRequirementIds: 0,
        rules: 0,
        decisionKinds: { t1: 0, t2: 0, t3: 0, total: 0 },
        queries: { t1: 0, t2: 0, t3: 0, total: 0 },
        variants: 0,
        errata: 0,
      },
    };
  }

  const inv = data as Partial<RequirementsInventory>;
  if (typeof inv.schemaVersion !== "string" || inv.schemaVersion.trim().length === 0) {
    errors.push("Missing or invalid top-level schemaVersion.");
  }
  if (typeof inv.generatedForPhase !== "string" || inv.generatedForPhase.trim().length === 0) {
    errors.push("Missing or invalid top-level generatedForPhase.");
  }
  if (inv.counts === null || typeof inv.counts !== "object" || Array.isArray(inv.counts)) {
    errors.push("Missing or invalid top-level counts object.");
  }
  if (!Array.isArray(inv.rules) || inv.rules.length === 0) {
    errors.push("rules must be a non-empty array.");
  }
  if (!Array.isArray(inv.decisionKinds)) {
    errors.push("decisionKinds must be an array.");
  }
  if (!Array.isArray(inv.queries)) {
    errors.push("queries must be an array.");
  }
  if (!Array.isArray(inv.variants)) {
    errors.push("variants must be an array.");
  }
  if (!Array.isArray(inv.errata)) {
    errors.push("errata must be an array.");
  }

  const seenReqIds = new Set<string>();
  const registerReqId = (id: unknown, label: string): void => {
    if (typeof id !== "string" || id.trim().length === 0) {
      errors.push(`${label}: requirementId must be a non-empty string.`);
      return;
    }
    if (seenReqIds.has(id)) {
      errors.push(`${label}: duplicate requirementId "${id}".`);
      return;
    }
    seenReqIds.add(id);
  };

  const rules = Array.isArray(inv.rules) ? inv.rules : [];
  for (let i = 0; i < rules.length; i += 1) {
    const r = rules[i] as Partial<InventoryRuleEntry>;
    const label = `rules[${i}]`;
    registerReqId(r.requirementId, label);
    if (!isValidEnumString(r.tier, VALID_TIERS)) {
      errors.push(`${label}: invalid tier "${String(r.tier)}".`);
    }
    if (!isValidEnumString(r.profile, VALID_RULE_PROFILES)) {
      errors.push(`${label}: invalid profile "${String(r.profile)}".`);
    }
    if (typeof r.subsystem !== "string" || r.subsystem.trim().length === 0) {
      errors.push(`${label}: missing subsystem.`);
    }
    if (typeof r.summary !== "string" || r.summary.trim().length === 0) {
      errors.push(`${label}: missing summary.`);
    }
    if (typeof r.preconditions !== "string" || r.preconditions.trim().length === 0) {
      errors.push(`${label}: missing preconditions.`);
    }
    if (typeof r.transition !== "string" || r.transition.trim().length === 0) {
      errors.push(`${label}: missing transition.`);
    }
    if (typeof r.exceptions !== "string" || r.exceptions.trim().length === 0) {
      errors.push(`${label}: missing exceptions.`);
    }
    if (typeof r.observability !== "string" || r.observability.trim().length === 0) {
      errors.push(`${label}: missing observability.`);
    }
    if (
      !Array.isArray(r.testIds) ||
      r.testIds.some((t) => typeof t !== "string" || t.trim().length === 0)
    ) {
      errors.push(`${label}: testIds must be an array of non-empty strings.`);
    } else if (r.verificationStatus === "verified" && r.testIds.length === 0) {
      errors.push(`${label}: verified rule must list at least one testId.`);
    }
    if (!isValidEnumString(r.verificationStatus, VALID_STATUSES)) {
      errors.push(`${label}: invalid verificationStatus "${String(r.verificationStatus)}".`);
    }
  }

  const decisionKinds = Array.isArray(inv.decisionKinds) ? inv.decisionKinds : [];
  const seenDecisionKinds = new Set<string>();
  const tier1Decisions: string[] = [];
  const tier2Decisions: string[] = [];
  const tier3Decisions: string[] = [];
  let t1Dec = 0;
  let t2Dec = 0;
  let t3Dec = 0;
  for (let i = 0; i < decisionKinds.length; i += 1) {
    const d = decisionKinds[i] as Partial<InventoryDecisionKindEntry>;
    const label = `decisionKinds[${i}]`;
    registerReqId(d.requirementId, label);
    if (typeof d.decisionKind !== "string" || d.decisionKind.trim().length === 0) {
      errors.push(`${label}: missing decisionKind.`);
    } else if (seenDecisionKinds.has(d.decisionKind)) {
      errors.push(`${label}: duplicate decisionKind "${d.decisionKind}".`);
    } else {
      seenDecisionKinds.add(d.decisionKind);
    }
    if (typeof d.subsystem !== "string" || d.subsystem.trim().length === 0) {
      errors.push(`${label}: missing subsystem.`);
    }
    if (!isValidEnumString(d.surface, VALID_SURFACES)) {
      errors.push(`${label}: invalid surface "${String(d.surface)}".`);
    }
    validateOptionalTestIds(d.testIds, d.verificationStatus, label, "decisionKind", errors);
    if (!isValidEnumString(d.verificationStatus, VALID_STATUSES)) {
      errors.push(`${label}: invalid verificationStatus "${String(d.verificationStatus)}".`);
    }
    if (d.tier === "star_system") {
      t1Dec += 1;
      if (typeof d.decisionKind === "string") {
        tier1Decisions.push(d.decisionKind);
      }
    } else if (d.tier === "province") {
      t2Dec += 1;
      if (typeof d.decisionKind === "string") {
        tier2Decisions.push(d.decisionKind);
      }
    } else if (d.tier === "galactic") {
      t3Dec += 1;
      if (typeof d.decisionKind === "string") {
        tier3Decisions.push(d.decisionKind);
      }
    } else {
      errors.push(`${label}: invalid tier "${String(d.tier)}".`);
    }
  }

  // Exact count checks for DecisionKinds: 39 + 27 + 18 = 84
  if (t1Dec !== 39) errors.push(`Expected 39 Tier 1 decisionKinds, found ${t1Dec}.`);
  if (t2Dec !== 27) errors.push(`Expected 27 Tier 2 decisionKinds, found ${t2Dec}.`);
  if (t3Dec !== 18) errors.push(`Expected 18 Tier 3 decisionKinds, found ${t3Dec}.`);
  if (decisionKinds.length !== 84) {
    errors.push(`Expected 84 total decisionKinds, found ${decisionKinds.length}.`);
  }

  // Exact 84/84 1:1 parity between inventory decisionKinds and engine ALL_DECISION_KINDS
  if (ALL_DECISION_KINDS.length !== 84) {
    errors.push(`Engine ALL_DECISION_KINDS expected 84 entries, found ${ALL_DECISION_KINDS.length}.`);
  }
  if (TIER1_DECISION_KINDS.length !== 39) {
    errors.push(`Engine TIER1_DECISION_KINDS expected 39 entries, found ${TIER1_DECISION_KINDS.length}.`);
  }
  if (TIER2_DECISION_KINDS.length !== 27) {
    errors.push(`Engine TIER2_DECISION_KINDS expected 27 entries, found ${TIER2_DECISION_KINDS.length}.`);
  }
  if (TIER3_DECISION_KINDS.length !== 18) {
    errors.push(`Engine TIER3_DECISION_KINDS expected 18 entries, found ${TIER3_DECISION_KINDS.length}.`);
  }

  const engineAllKindSet = new Set<string>(ALL_DECISION_KINDS);
  for (const k of ALL_DECISION_KINDS) {
    if (!seenDecisionKinds.has(k)) {
      errors.push(`Inventory decisionKinds is missing engine ALL_DECISION_KINDS entry "${k}".`);
    }
  }
  for (const k of seenDecisionKinds) {
    if (!engineAllKindSet.has(k)) {
      errors.push(`Inventory decisionKinds contains "${k}" which is not in engine ALL_DECISION_KINDS.`);
    }
  }

  const engineTier1Set = new Set<string>(TIER1_DECISION_KINDS);
  const invTier1Set = new Set<string>(tier1Decisions);
  for (const k of TIER1_DECISION_KINDS) {
    if (!invTier1Set.has(k)) {
      errors.push(`Tier 1 decisionKinds is missing engine TIER1_DECISION_KINDS entry "${k}".`);
    }
  }
  for (const k of tier1Decisions) {
    if (!engineTier1Set.has(k)) {
      errors.push(`Tier 1 decisionKinds contains "${k}" which is not in engine TIER1_DECISION_KINDS.`);
    }
  }

  const engineTier2Set = new Set<string>(TIER2_DECISION_KINDS);
  const invTier2Set = new Set<string>(tier2Decisions);
  for (const k of TIER2_DECISION_KINDS) {
    if (!invTier2Set.has(k)) {
      errors.push(`Tier 2 decisionKinds is missing engine TIER2_DECISION_KINDS entry "${k}".`);
    }
  }
  for (const k of tier2Decisions) {
    if (!engineTier2Set.has(k)) {
      errors.push(`Tier 2 decisionKinds contains "${k}" which is not in engine TIER2_DECISION_KINDS.`);
    }
  }

  const engineTier3Set = new Set<string>(TIER3_DECISION_KINDS);
  const invTier3Set = new Set<string>(tier3Decisions);
  for (const k of TIER3_DECISION_KINDS) {
    if (!invTier3Set.has(k)) {
      errors.push(`Tier 3 decisionKinds is missing engine TIER3_DECISION_KINDS entry "${k}".`);
    }
  }
  for (const k of tier3Decisions) {
    if (!engineTier3Set.has(k)) {
      errors.push(`Tier 3 decisionKinds contains "${k}" which is not in engine TIER3_DECISION_KINDS.`);
    }
  }

  const queries = Array.isArray(inv.queries) ? inv.queries : [];
  const seenQueries = new Set<string>();
  const tier1QueryNames: string[] = [];
  const tier2QueryNames: string[] = [];
  const tier3QueryNames: string[] = [];
  let t1Q = 0;
  let t2Q = 0;
  let t3Q = 0;
  for (let i = 0; i < queries.length; i += 1) {
    const q = queries[i] as Partial<InventoryQueryEntry>;
    const label = `queries[${i}]`;
    registerReqId(q.requirementId, label);
    if (typeof q.queryName !== "string" || q.queryName.trim().length === 0) {
      errors.push(`${label}: missing queryName.`);
    } else if (seenQueries.has(q.queryName)) {
      errors.push(`${label}: duplicate queryName "${q.queryName}".`);
    } else {
      seenQueries.add(q.queryName);
    }
    if (typeof q.subsystem !== "string" || q.subsystem.trim().length === 0) {
      errors.push(`${label}: missing subsystem.`);
    }
    validateOptionalTestIds(q.testIds, q.verificationStatus, label, "query", errors);
    if (!isValidEnumString(q.verificationStatus, VALID_STATUSES)) {
      errors.push(`${label}: invalid verificationStatus "${String(q.verificationStatus)}".`);
    }
    if (q.tier === "star_system") {
      t1Q += 1;
      if (typeof q.queryName === "string") tier1QueryNames.push(q.queryName);
    } else if (q.tier === "province") {
      t2Q += 1;
      if (typeof q.queryName === "string") tier2QueryNames.push(q.queryName);
    } else if (q.tier === "galactic") {
      t3Q += 1;
      if (typeof q.queryName === "string") tier3QueryNames.push(q.queryName);
    } else {
      errors.push(`${label}: invalid tier "${String(q.tier)}".`);
    }
  }

  // Exact count & known-name checks for pure queries: 18 + 11 + 5 = 34
  if (t1Q !== 18) errors.push(`Expected 18 Tier 1 queries, found ${t1Q}.`);
  if (t2Q !== 11) errors.push(`Expected 11 Tier 2 queries, found ${t2Q}.`);
  if (t3Q !== 5) errors.push(`Expected 5 Tier 3 queries, found ${t3Q}.`);
  if (queries.length !== 34) {
    errors.push(`Expected 34 total queries, found ${queries.length}.`);
  }
  const invT1Queries = new Set(tier1QueryNames);
  for (const name of KNOWN_TIER1_QUERY_NAMES) {
    if (!invT1Queries.has(name)) {
      errors.push(`Tier 1 queries is missing known RulesQuerySet method "${name}".`);
    }
  }
  for (const name of tier1QueryNames) {
    if (!KNOWN_TIER1_QUERY_NAMES.has(name)) {
      errors.push(`Tier 1 queries contains unknown queryName "${name}" (not in RulesQuerySet).`);
    }
  }
  const invT2Queries = new Set(tier2QueryNames);
  for (const name of KNOWN_TIER2_QUERY_NAMES) {
    if (!invT2Queries.has(name)) {
      errors.push(`Tier 2 queries is missing known TIER2_QUERY_NAMES entry "${name}".`);
    }
  }
  for (const name of tier2QueryNames) {
    if (!KNOWN_TIER2_QUERY_NAMES.has(name)) {
      errors.push(`Tier 2 queries contains unknown queryName "${name}" (not in TIER2_QUERY_NAMES).`);
    }
  }
  const invT3Queries = new Set(tier3QueryNames);
  for (const name of KNOWN_TIER3_QUERY_NAMES) {
    if (!invT3Queries.has(name)) {
      errors.push(`Tier 3 queries is missing known Galactic query "${name}".`);
    }
  }
  for (const name of tier3QueryNames) {
    if (!KNOWN_TIER3_QUERY_NAMES.has(name)) {
      errors.push(`Tier 3 queries contains unknown queryName "${name}".`);
    }
  }

  // Exact 34/34 1:1 parity (global + per-tier) between inventory queries and engine/rules/queries/index.ts exports
  const engineQueryNames = rulesQueries.ALL_QUERY_NAMES;
  if (engineQueryNames.length !== 34) {
    errors.push(`Engine ALL_QUERY_NAMES expected 34 entries, found ${engineQueryNames.length}.`);
  }
  const engineQueryNameSet = new Set<string>(engineQueryNames);
  const exportedQueryRecord = rulesQueries as unknown as Record<string, unknown>;
  for (const qName of engineQueryNames) {
    if (!seenQueries.has(qName)) {
      errors.push(`Inventory queries is missing engine ALL_QUERY_NAMES entry "${qName}".`);
    }
    if (typeof exportedQueryRecord[qName] !== "function") {
      errors.push(`engine/rules/queries/index.ts does not export function "${qName}".`);
    }
  }
  for (const qName of seenQueries) {
    if (!engineQueryNameSet.has(qName)) {
      errors.push(`Inventory queries contains "${qName}" which is not in engine ALL_QUERY_NAMES.`);
    }
    if (typeof exportedQueryRecord[qName] !== "function") {
      errors.push(`engine/rules/queries/index.ts is missing exported query function "${qName}".`);
    }
  }

  const checkTierQueryParity = (
    tierLabel: string,
    engineList: readonly string[],
    invList: readonly string[],
  ): void => {
    const eSet = new Set<string>(engineList);
    const iSet = new Set<string>(invList);
    for (const qName of engineList) {
      if (!iSet.has(qName)) errors.push(`${tierLabel} queries is missing engine query "${qName}".`);
    }
    for (const qName of invList) {
      if (!eSet.has(qName)) errors.push(`${tierLabel} queries contains "${qName}" not in engine ${tierLabel} queries.`);
    }
  };
  checkTierQueryParity("Tier 1", rulesQueries.TIER1_QUERY_NAMES, tier1QueryNames);
  checkTierQueryParity("Tier 2", rulesQueries.TIER2_QUERY_NAMES, tier2QueryNames);
  checkTierQueryParity("Tier 3", rulesQueries.GALACTIC_QUERY_NAMES, tier3QueryNames);

  const variants = Array.isArray(inv.variants) ? inv.variants : [];
  const seenVariantIds = new Set<string>();
  const seenVariantFlags = new Set<string>();
  const knownVariantIdSet = new Set<string>(ALL_VARIANT_IDS);
  for (let i = 0; i < variants.length; i += 1) {
    const v = variants[i] as Partial<InventoryVariantEntry>;
    const label = `variants[${i}]`;
    registerReqId(v.requirementId, label);
    if (typeof v.variantId !== "string" || !/^VAR-(?:OB|EO)-\d{2}$/.test(v.variantId)) {
      errors.push(`${label}: invalid variantId "${String(v.variantId)}".`);
    } else if (!knownVariantIdSet.has(v.variantId)) {
      errors.push(`${label}: unknown variantId "${v.variantId}" (not in VARIANT_CATALOG).`);
    } else if (seenVariantIds.has(v.variantId)) {
      errors.push(`${label}: duplicate variantId "${v.variantId}".`);
    } else {
      seenVariantIds.add(v.variantId);
    }
    if (typeof v.flag !== "string" || v.flag.trim().length === 0) {
      errors.push(`${label}: missing flag.`);
    } else if (seenVariantFlags.has(v.flag)) {
      errors.push(`${label}: duplicate variant flag "${v.flag}".`);
    } else {
      seenVariantFlags.add(v.flag);
    }
    if (
      !Array.isArray(v.profile) ||
      v.profile.length === 0 ||
      v.profile.some((p) => typeof p !== "string" || !VALID_VARIANT_PROFILES.has(p))
    ) {
      errors.push(`${label}: profile must be a non-empty array of valid variant profiles.`);
    }
    if (
      !Array.isArray(v.applicableTiers) ||
      v.applicableTiers.length === 0 ||
      v.applicableTiers.some((t) => typeof t !== "string" || !VALID_TIERS.has(t))
    ) {
      errors.push(`${label}: applicableTiers must be a non-empty array of valid tiers.`);
    }
    if (typeof v.summary !== "string" || v.summary.trim().length === 0) {
      errors.push(`${label}: missing summary.`);
    }
    validateOptionalTestIds(v.testIds, v.verificationStatus, label, "variant", errors);
    if (!isValidEnumString(v.verificationStatus, VALID_STATUSES)) {
      errors.push(`${label}: invalid verificationStatus "${String(v.verificationStatus)}".`);
    }
    if (typeof v.variantId === "string" && knownVariantIdSet.has(v.variantId)) {
      const meta = VARIANT_CATALOG[v.variantId as VariantId];
      if (typeof v.flag === "string" && v.flag !== meta.flag) {
        errors.push(`${label}: variant "${v.variantId}" flag "${v.flag}" does not match VARIANT_CATALOG flag "${meta.flag}".`);
      }
      if (Array.isArray(v.profile) && !sameStringSet(v.profile, meta.profiles)) {
        errors.push(`${label}: variant "${v.variantId}" profile does not match VARIANT_CATALOG profiles.`);
      }
      if (Array.isArray(v.applicableTiers) && !sameStringSet(v.applicableTiers, meta.applicableTiers)) {
        errors.push(`${label}: variant "${v.variantId}" applicableTiers does not match VARIANT_CATALOG.`);
      }
    }
  }
  for (const knownId of ALL_VARIANT_IDS) {
    if (!seenVariantIds.has(knownId)) {
      errors.push(`variants is missing VARIANT_CATALOG entry "${knownId}".`);
    }
  }
  if (variants.length !== 19) {
    errors.push(`Expected 19 variants, found ${variants.length}.`);
  }

  const errata = Array.isArray(inv.errata) ? inv.errata : [];
  const seenErrataIds = new Set<string>();
  for (let i = 0; i < errata.length; i += 1) {
    const e = errata[i] as Partial<InventoryErrataEntry>;
    const label = `errata[${i}]`;
    registerReqId(e.requirementId, label);
    if (typeof e.errataId !== "string" || !/^ERR-\d{2}$/.test(e.errataId)) {
      errors.push(`${label}: invalid errataId "${String(e.errataId)}".`);
    } else if (seenErrataIds.has(e.errataId)) {
      errors.push(`${label}: duplicate errataId "${e.errataId}".`);
    } else {
      seenErrataIds.add(e.errataId);
    }
    if (
      !Array.isArray(e.applicableTiers) ||
      e.applicableTiers.length === 0 ||
      e.applicableTiers.some((t) => typeof t !== "string" || !VALID_TIERS.has(t))
    ) {
      errors.push(`${label}: applicableTiers must be a non-empty array of valid tiers.`);
    }
    if (typeof e.summary !== "string" || e.summary.trim().length === 0) {
      errors.push(`${label}: missing summary.`);
    }
    validateOptionalTestIds(e.testIds, e.verificationStatus, label, "errata", errors);
    if (!isValidEnumString(e.verificationStatus, VALID_STATUSES)) {
      errors.push(`${label}: invalid verificationStatus "${String(e.verificationStatus)}".`);
    }
  }
  if (errata.length !== 22) {
    errors.push(`Expected 22 errata items, found ${errata.length}.`);
  }

  // Verify declared counts block matches actuals
  if (inv.counts !== null && typeof inv.counts === "object" && !Array.isArray(inv.counts)) {
    if (inv.counts.tier1DecisionKinds !== t1Dec) errors.push("counts.tier1DecisionKinds mismatch.");
    if (inv.counts.tier2DecisionKinds !== t2Dec) errors.push("counts.tier2DecisionKinds mismatch.");
    if (inv.counts.tier3DecisionKinds !== t3Dec) errors.push("counts.tier3DecisionKinds mismatch.");
    if (inv.counts.totalDecisionKinds !== decisionKinds.length) errors.push("counts.totalDecisionKinds mismatch.");
    if (inv.counts.tier1Queries !== t1Q) errors.push("counts.tier1Queries mismatch.");
    if (inv.counts.tier2Queries !== t2Q) errors.push("counts.tier2Queries mismatch.");
    if (inv.counts.tier3Queries !== t3Q) errors.push("counts.tier3Queries mismatch.");
    if (inv.counts.totalQueries !== queries.length) errors.push("counts.totalQueries mismatch.");
    if (inv.counts.variants !== variants.length) errors.push("counts.variants mismatch.");
    if (inv.counts.errata !== errata.length) errors.push("counts.errata mismatch.");
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      totalRequirementIds: seenReqIds.size,
      rules: rules.length,
      decisionKinds: { t1: t1Dec, t2: t2Dec, t3: t3Dec, total: decisionKinds.length },
      queries: { t1: t1Q, t2: t2Q, t3: t3Q, total: queries.length },
      variants: variants.length,
      errata: errata.length,
    },
  };
}

function verifyInventoryTestPaths(rootDir: string, data: unknown): string[] {
  const errors: string[] = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return errors;
  }
  const resolvedRoot = path.resolve(rootDir);
  const inv = data as Partial<RequirementsInventory>;
  const sections: readonly [string, readonly { readonly requirementId?: unknown; readonly testIds?: unknown }[]][] = [
    ["rules", Array.isArray(inv.rules) ? inv.rules : []],
    ["decisionKinds", Array.isArray(inv.decisionKinds) ? inv.decisionKinds : []],
    ["queries", Array.isArray(inv.queries) ? inv.queries : []],
    ["variants", Array.isArray(inv.variants) ? inv.variants : []],
    ["errata", Array.isArray(inv.errata) ? inv.errata : []],
  ];

  for (const [sectionName, entries] of sections) {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || !Array.isArray(entry.testIds)) {
        continue;
      }
      const idLabel =
        typeof entry.requirementId === "string" && entry.requirementId.trim().length > 0
          ? `${sectionName}[${i}] (${entry.requirementId})`
          : `${sectionName}[${i}]`;
      for (const testId of entry.testIds) {
        if (typeof testId !== "string") {
          continue;
        }
        if (!testId.startsWith("tests/") || !testId.endsWith(".ts")) {
          continue;
        }
        const resolvedPath = path.resolve(resolvedRoot, testId);
        const rel = path.relative(resolvedRoot, resolvedPath);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          errors.push(`${idLabel}: testId "${testId}" escapes repository root.`);
          continue;
        }
        if (!existsSync(resolvedPath) || !statSync(resolvedPath).isFile()) {
          errors.push(`${idLabel}: testId "${testId}" does not resolve to an existing file.`);
        }
      }
    }
  }

  return errors;
}

export function runInventoryCheck(rootDir: string, options?: InventoryCheckOptions): InventoryCheckResult {
  const inventoryPath = path.resolve(rootDir, "docs", "REQUIREMENTS_INVENTORY.json");
  const raw = readFileSync(inventoryPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  const baseResult = validateRequirementsInventory(parsed);
  if (!options?.verifyTestPaths) {
    return baseResult;
  }
  const pathErrors = verifyInventoryTestPaths(rootDir, parsed);
  if (pathErrors.length === 0) {
    return baseResult;
  }
  const combinedErrors = [...baseResult.errors, ...pathErrors];
  return {
    ok: false,
    errors: combinedErrors,
    summary: baseResult.summary,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let verifyTestPaths = false;
  for (const arg of process.argv.slice(2)) {
    if (arg === "--verify-test-paths") {
      verifyTestPaths = true;
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }
  const result = runInventoryCheck(process.cwd(), { verifyTestPaths });
  if (!result.ok) {
    console.error("Requirements inventory check FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  const s = result.summary;
  console.log(
    `Requirements inventory OK (${s.totalRequirementIds} unique IDs: ${s.rules} rules, ${s.decisionKinds.total} decisionKinds [39+27+18], ${s.queries.total} queries [18+11+5], ${s.variants} variants, ${s.errata} errata${verifyTestPaths ? ", test paths verified" : ""}).`,
  );
}
