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

export const UNSAFE_PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const MAX_CAMPAIGN_JSON_DEPTH = 128;

/**
 * Iteratively scans a JSON-like value for unsafe own property keys
 * (`__proto__`, `constructor`, `prototype`) and pathological nesting depth,
 * avoiding call-stack overflow on deeply nested malformed input.
 */
export function findUnsafePrototypeKeys(value: unknown, prefix = ""): string[] {
  const errors: string[] = [];
  const seen = new WeakSet<object>();
  let depthExceeded = false;

  const stack: { readonly node: unknown; readonly currentPath: string; readonly depth: number }[] = [
    { node: value, currentPath: "", depth: 0 },
  ];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { node, currentPath, depth } = frame;

    if (node === null || typeof node !== "object") {
      continue;
    }
    if (depth > MAX_CAMPAIGN_JSON_DEPTH) {
      if (!depthExceeded) {
        depthExceeded = true;
        const loc = currentPath.length > 0 ? currentPath : "/";
        errors.push(
          prefix.length > 0
            ? `${prefix}${loc}: maximum nesting depth (${MAX_CAMPAIGN_JSON_DEPTH}) exceeded.`
            : `${loc}: maximum nesting depth (${MAX_CAMPAIGN_JSON_DEPTH}) exceeded.`,
        );
      }
      continue;
    }
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({
          node: node[i],
          currentPath: `${currentPath}/${i}`,
          depth: depth + 1,
        });
      }
      continue;
    }

    const rec = node as Record<string, unknown>;
    const ownKeys = Object.getOwnPropertyNames(rec);
    for (let i = ownKeys.length - 1; i >= 0; i -= 1) {
      const key = ownKeys[i]!;
      const nextPath = currentPath.length > 0 ? `${currentPath}/${key}` : `/${key}`;
      if (UNSAFE_PROTOTYPE_KEYS.has(key)) {
        errors.push(
          prefix.length > 0
            ? `${prefix}${nextPath}: forbidden prototype key "${key}".`
            : `${nextPath}: forbidden prototype key "${key}".`,
        );
      }
      stack.push({
        node: rec[key],
        currentPath: nextPath,
        depth: depth + 1,
      });
    }
  }

  return Array.from(new Set(errors)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function validateAgainstSchema(
  schemaKey: CampaignSchemaKey,
  data: unknown,
  errorPrefix = "",
): readonly string[] {
  const protoAndDepthErrors = findUnsafePrototypeKeys(data, errorPrefix);
  if (protoAndDepthErrors.some((e) => e.includes("maximum nesting depth"))) {
    // Skip recursive Ajv traversal when input exceeds safe depth limit
    return protoAndDepthErrors;
  }
  const validator = getRegistry().validators[schemaKey];
  const ok = validator(data);
  if (ok && protoAndDepthErrors.length === 0) {
    return [];
  }
  const schemaErrors = ok ? [] : formatAjvErrors(errorPrefix, validator.errors);
  return Array.from(new Set([...protoAndDepthErrors, ...schemaErrors])).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}
