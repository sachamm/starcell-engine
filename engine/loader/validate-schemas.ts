import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import campaignManifestSchema from "../../schemas/campaign-manifest.schema.json" with { type: "json" };
import charactersSchema from "../../schemas/characters.schema.json" with { type: "json" };
import commonSchema from "../../schemas/common.schema.json" with { type: "json" };
import effectsSchema from "../../schemas/effects.schema.json" with { type: "json" };
import eventsSchema from "../../schemas/events.schema.json" with { type: "json" };
import factionsSchema from "../../schemas/factions.schema.json" with { type: "json" };
import galaxySchema from "../../schemas/galaxy.schema.json" with { type: "json" };
import missionsSchema from "../../schemas/missions.schema.json" with { type: "json" };
import possessionsSchema from "../../schemas/possessions.schema.json" with { type: "json" };
import scenariosSchema from "../../schemas/scenarios.schema.json" with { type: "json" };
import themeTokensSchema from "../../schemas/theme-tokens.schema.json" with { type: "json" };
import unitsSchema from "../../schemas/units.schema.json" with { type: "json" };

/**
 * Browser-safe Ajv 2020-12 schema registry for all 12 Starcell Engine JSON schemas.
 * Zero `node:*` imports (verified by tsconfig.sim.json and check:boundaries).
 */

export const SCHEMA_IDS = {
  common: "https://github.com/sachamm/starcell-engine/schemas/common.schema.json",
  effects: "https://github.com/sachamm/starcell-engine/schemas/effects.schema.json",
  campaignManifest: "https://github.com/sachamm/starcell-engine/schemas/campaign-manifest.schema.json",
  galaxy: "https://github.com/sachamm/starcell-engine/schemas/galaxy.schema.json",
  factions: "https://github.com/sachamm/starcell-engine/schemas/factions.schema.json",
  characters: "https://github.com/sachamm/starcell-engine/schemas/characters.schema.json",
  units: "https://github.com/sachamm/starcell-engine/schemas/units.schema.json",
  missions: "https://github.com/sachamm/starcell-engine/schemas/missions.schema.json",
  events: "https://github.com/sachamm/starcell-engine/schemas/events.schema.json",
  possessions: "https://github.com/sachamm/starcell-engine/schemas/possessions.schema.json",
  scenarios: "https://github.com/sachamm/starcell-engine/schemas/scenarios.schema.json",
  themeTokens: "https://github.com/sachamm/starcell-engine/schemas/theme-tokens.schema.json",
} as const;

export type CampaignSchemaKey = Exclude<keyof typeof SCHEMA_IDS, "common" | "effects">;

interface CompiledSchemaRegistry {
  readonly ajv: Ajv2020;
  readonly validators: Readonly<Record<CampaignSchemaKey, ValidateFunction>>;
}

let cachedRegistry: CompiledSchemaRegistry | null = null;

function getRegistry(): CompiledSchemaRegistry {
  if (cachedRegistry !== null) {
    return cachedRegistry;
  }

  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addSchema(commonSchema);
  ajv.addSchema(effectsSchema);
  ajv.addSchema(campaignManifestSchema);
  ajv.addSchema(galaxySchema);
  ajv.addSchema(factionsSchema);
  ajv.addSchema(charactersSchema);
  ajv.addSchema(unitsSchema);
  ajv.addSchema(missionsSchema);
  ajv.addSchema(eventsSchema);
  ajv.addSchema(possessionsSchema);
  ajv.addSchema(scenariosSchema);
  ajv.addSchema(themeTokensSchema);

  const compileById = (id: string): ValidateFunction => {
    const fn = ajv.getSchema(id);
    if (fn === undefined) {
      throw new Error(`Failed to resolve compiled schema "${id}".`);
    }
    return fn;
  };

  cachedRegistry = {
    ajv,
    validators: {
      campaignManifest: compileById(SCHEMA_IDS.campaignManifest),
      galaxy: compileById(SCHEMA_IDS.galaxy),
      factions: compileById(SCHEMA_IDS.factions),
      characters: compileById(SCHEMA_IDS.characters),
      units: compileById(SCHEMA_IDS.units),
      missions: compileById(SCHEMA_IDS.missions),
      events: compileById(SCHEMA_IDS.events),
      possessions: compileById(SCHEMA_IDS.possessions),
      scenarios: compileById(SCHEMA_IDS.scenarios),
      themeTokens: compileById(SCHEMA_IDS.themeTokens),
    },
  };

  return cachedRegistry;
}

export function formatAjvErrors(
  prefix: string,
  errors: readonly ErrorObject[] | null | undefined,
): string[] {
  if (!errors || errors.length === 0) {
    return [`${prefix}: schema validation error`];
  }
  const formatted = errors.map((err) => {
    const instancePath = err.instancePath.length > 0 ? err.instancePath : "/";
    const detail = err.message ?? "schema validation error";
    return prefix.length > 0 ? `${prefix}${instancePath}: ${detail}` : `${instancePath}: ${detail}`;
  });
  return Array.from(new Set(formatted)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function validateAgainstSchema(
  schemaKey: CampaignSchemaKey,
  data: unknown,
  errorPrefix = "",
): readonly string[] {
  const validator = getRegistry().validators[schemaKey];
  const ok = validator(data);
  if (ok) {
    return [];
  }
  return formatAjvErrors(errorPrefix, validator.errors);
}
