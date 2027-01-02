import type {
  ActionCardDef,
  CampaignManifest,
  CampaignPack,
  CharacterDef,
  FactionsDef,
  GalacticEventDef,
  GalaxyDef,
  MissionDef,
  PlanetarySecretDef,
  PossessionsCatalogDef,
  RollTableRow,
  ScenarioDef,
  SovereignDef,
  StrategicAssignmentDef,
  UnitTemplateDef,
} from "../core/campaign.js";
import {
  checkRollTablePartition,
  filterActionCardLettersForTier,
  validateCampaignReferentialIntegrity,
} from "./validate-integrity.js";
import { SCHEMA_IDS, validateAgainstSchema } from "./validate-schemas.js";

/**
 * Browser-safe campaign validation entry point (exported via `./loader/validate`).
 * Compiles and validates all 11 Starcell JSON Schema Draft 2020-12 contracts plus
 * referential integrity, roll_table 1..6 partitioning, ignore_event tag checks,
 * and tier filtering.
 *
 * Must remain 100% free of `node:*` imports (verified by tsconfig.sim.json and check:boundaries).
 */

export { filterActionCardLettersForTier, SCHEMA_IDS, validateAgainstSchema };

export const SUPPORTED_SCHEMA_VERSIONS = ["0.1.0", "0.2.0"] as const;
export type SupportedSchemaVersion = (typeof SUPPORTED_SCHEMA_VERSIONS)[number];

/**
 * Browser-safe validation for `assets/ui/theme-tokens.json` against `schemas/theme-tokens.schema.json`.
 */
export function validateThemeTokens(
  data: unknown,
): ValidationResult<Readonly<Record<string, string>>> {
  const errors = validateAgainstSchema("themeTokens", data, "themeTokens");
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: data as Readonly<Record<string, string>> };
}

export interface ValidationSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

export interface RawCampaignPackInput {
  readonly manifest: unknown;
  readonly galaxy: unknown;
  readonly factions: unknown;
  readonly characters: unknown;
  readonly units: unknown;
  readonly missions: unknown;
  readonly events: unknown;
  readonly possessions?: unknown;
  readonly scenarios: unknown;
  readonly themeTokens?: unknown;
}

/**
 * Validates that a d6 `roll_table` partitions faces 1..6 exactly once with no gaps or overlaps.
 */
export function validateRollTablePartition(rows: readonly RollTableRow[]): ValidationResult<readonly RollTableRow[]> {
  const result = checkRollTablePartition(rows);
  return result.ok ? { ok: true, value: rows } : { ok: false, errors: result.errors };
}

export function isSafeCampaignRelativePath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\")) {
    return false;
  }
  if (/^[a-zA-Z]:/.test(relPath)) {
    return false;
  }
  const segments = relPath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

/**
 * Browser-safe full Ajv 2020-12 manifest validation + semantic path & role checks.
 */
export function validateCampaignManifestShape(data: unknown): ValidationResult<CampaignManifest> {
  const schemaErrors = validateAgainstSchema("campaignManifest", data);
  if (schemaErrors.length > 0) {
    return { ok: false, errors: schemaErrors };
  }

  const manifest = data as CampaignManifest;
  const semanticErrors: string[] = [];

  if (!manifest.playableRoles.includes(manifest.defaultPlayerRole)) {
    semanticErrors.push(
      `/defaultPlayerRole: "${manifest.defaultPlayerRole}" must be listed in playableRoles.`,
    );
  }

  if (manifest.schemaVersion === "0.2.0" && manifest.paths.possessions === undefined) {
    semanticErrors.push('/paths/possessions: required when schemaVersion is "0.2.0".');
  }

  for (const [key, value] of Object.entries(manifest.paths)) {
    if (typeof value === "string" && !isSafeCampaignRelativePath(value)) {
      semanticErrors.push(
        `/paths/${key}: "${value}" must be a safe, forward-slash relative path inside the campaign root.`,
      );
    }
  }

  if (semanticErrors.length > 0) {
    return { ok: false, errors: semanticErrors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
  }

  return { ok: true, value: manifest };
}

/**
 * Browser-safe end-to-end validation of a complete campaign pack (schema + referential integrity).
 */
export function validateCampaignPack(input: RawCampaignPackInput): ValidationResult<CampaignPack> {
  const errors: string[] = [];

  const manifestRes = validateCampaignManifestShape(input.manifest);
  if (!manifestRes.ok) {
    for (const err of manifestRes.errors) {
      errors.push(`manifest${err}`);
    }
  }

  // L-P2-5: Default possessions ONLY when a 0.1.0 manifest omits paths.possessions
  // and the caller omitted `input.possessions` (never when null or declared).
  const allowDefaultPossessions =
    manifestRes.ok &&
    manifestRes.value.schemaVersion === "0.1.0" &&
    manifestRes.value.paths.possessions === undefined;

  let possessionsInput: unknown = input.possessions;
  if (possessionsInput === undefined) {
    if (allowDefaultPossessions) {
      possessionsInput = { possessions: [], transports: [] };
    } else if (manifestRes.ok) {
      errors.push(
        'possessions: catalog is required when manifest declares paths.possessions (or uses schemaVersion "0.2.0").',
      );
    }
  }

  errors.push(...validateAgainstSchema("galaxy", input.galaxy, "galaxy"));
  errors.push(...validateAgainstSchema("factions", input.factions, "factions"));
  errors.push(...validateAgainstSchema("characters", input.characters, "characters"));
  errors.push(...validateAgainstSchema("units", input.units, "units"));
  errors.push(...validateAgainstSchema("missions", input.missions, "missions"));
  errors.push(...validateAgainstSchema("events", input.events, "events"));
  if (possessionsInput !== undefined) {
    errors.push(...validateAgainstSchema("possessions", possessionsInput, "possessions"));
  }
  errors.push(...validateAgainstSchema("scenarios", input.scenarios, "scenarios"));
  if (input.themeTokens !== undefined) {
    const themeRes = validateThemeTokens(input.themeTokens);
    if (!themeRes.ok) {
      errors.push(...themeRes.errors);
    }
  }

  if (errors.length > 0 || !manifestRes.ok) {
    return { ok: false, errors: errors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
  }

  const charactersCatalog = input.characters as Pick<CampaignPack, "substituteTemplates" | "substituteCapsByRole"> & {
    readonly characters: readonly CharacterDef[];
    readonly sovereigns?: readonly SovereignDef[];
  };
  const eventsCatalog = input.events as Pick<CampaignPack, "expandedDiceRows"> & {
    readonly actionCards: readonly ActionCardDef[];
    readonly galacticEvents?: readonly GalacticEventDef[];
    readonly planetarySecrets?: readonly PlanetarySecretDef[];
    readonly strategicAssignments?: readonly StrategicAssignmentDef[];
  };

  const pack: CampaignPack = {
    manifest: manifestRes.value,
    galaxy: input.galaxy as GalaxyDef,
    factions: input.factions as FactionsDef,
    characters: charactersCatalog.characters,
    ...(charactersCatalog.substituteTemplates && { substituteTemplates: charactersCatalog.substituteTemplates }),
    ...(charactersCatalog.substituteCapsByRole && { substituteCapsByRole: charactersCatalog.substituteCapsByRole }),
    ...(eventsCatalog.expandedDiceRows && { expandedDiceRows: eventsCatalog.expandedDiceRows }),
    ...(charactersCatalog.sovereigns !== undefined ? { sovereigns: charactersCatalog.sovereigns } : {}),
    units: (input.units as { readonly units: readonly UnitTemplateDef[] }).units,
    missions: (input.missions as { readonly missions: readonly MissionDef[] }).missions,
    events: eventsCatalog.actionCards,
    ...(eventsCatalog.galacticEvents !== undefined ? { galacticEvents: eventsCatalog.galacticEvents } : {}),
    ...(eventsCatalog.planetarySecrets !== undefined ? { planetarySecrets: eventsCatalog.planetarySecrets } : {}),
    ...(eventsCatalog.strategicAssignments !== undefined
      ? { strategicAssignments: eventsCatalog.strategicAssignments }
      : {}),
    possessions: possessionsInput as PossessionsCatalogDef,
    scenarios: (input.scenarios as { readonly scenarios: readonly ScenarioDef[] }).scenarios,
  };

  const integrityErrors = validateCampaignReferentialIntegrity(pack);
  if (integrityErrors.length > 0) {
    return { ok: false, errors: integrityErrors };
  }

  return { ok: true, value: pack };
}

export { validateScenarioForCampaignLaunch } from "./validate-integrity.js";
