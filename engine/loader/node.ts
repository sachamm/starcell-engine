import { canonicalStringify } from "../core/canonical.js";
import path from "node:path";
import type { CampaignManifest, CampaignPack } from "../core/campaign.js";
import {
  discoverJsonFilesDeterministic,
  readJsonFileSafe,
  resolveContainedNoSymlinks,
} from "./fs-utils.js";
import {
  type ValidationResult,
  validateCampaignManifestShape,
  validateCampaignPack,
} from "./validate.js";

/**
 * Node.js filesystem loader for Starcell Engine campaign packs.
 * Discovers JSON files deterministically (ASCII-sorted), rejects symlinks and path traversal,
 * merges multi-file domain directories, and delegates all validation to the browser-safe validator.
 */

function mergeArrayDomainFiles(
  rootDir: string,
  relPath: string,
  arrayKey: string,
): { readonly ok: true; readonly data: Record<string, unknown> } | { readonly ok: false; readonly errors: readonly string[] } {
  const discovered = discoverJsonFilesDeterministic(rootDir, relPath);
  if (!discovered.ok) {
    return { ok: false, errors: [`${relPath}: ${discovered.error}`] };
  }

  const merged: unknown[] = [];
  const errors: string[] = [];

  for (const file of discovered.files) {
    const parsed = readJsonFileSafe(file);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    const obj = parsed.data;
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push(`${path.relative(rootDir, file).replaceAll("\\", "/")}: expected JSON object.`);
      continue;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length !== 1 || !Array.isArray(rec[arrayKey])) {
      // Pass through single-file payloads directly so schema validation reports exact property errors
      if (discovered.files.length === 1) {
        return { ok: true, data: rec };
      }
      errors.push(
        `${path.relative(rootDir, file).replaceAll("\\", "/")}: expected object with array property "${arrayKey}".`,
      );
      continue;
    }
    merged.push(...(rec[arrayKey] as unknown[]));
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, data: { [arrayKey]: merged } };
}

function mergePossessionsFiles(
  rootDir: string,
  relPath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly errors: readonly string[] } {
  const discovered = discoverJsonFilesDeterministic(rootDir, relPath);
  if (!discovered.ok) {
    return { ok: false, errors: [`${relPath}: ${discovered.error}`] };
  }

  if (discovered.files.length === 1) {
    const parsed = readJsonFileSafe(discovered.files[0]!);
    if (!parsed.ok) {
      return { ok: false, errors: [parsed.error] };
    }
    return { ok: true, data: parsed.data };
  }

  const possessions: unknown[] = [];
  const transports: unknown[] = [];
  const errors: string[] = [];
  const allowedPossessionKeys = new Set(["possessions", "transports"]);

  for (const file of discovered.files) {
    const relFile = path.relative(rootDir, file).replaceAll("\\", "/");
    const parsed = readJsonFileSafe(file);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    const obj = parsed.data;
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push(`${relFile}: expected JSON object.`);
      continue;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) {
      errors.push(`${relFile}: possessions fragment must define "possessions" and/or "transports".`);
      continue;
    }
    let fragmentValid = true;
    for (const key of keys) {
      if (!allowedPossessionKeys.has(key)) {
        errors.push(`${relFile}: unexpected top-level property "${key}" in possessions fragment.`);
        fragmentValid = false;
      }
    }
    if (rec["possessions"] !== undefined && !Array.isArray(rec["possessions"])) {
      errors.push(`${relFile}: property "possessions" must be an array.`);
      fragmentValid = false;
    }
    if (rec["transports"] !== undefined && !Array.isArray(rec["transports"])) {
      errors.push(`${relFile}: property "transports" must be an array.`);
      fragmentValid = false;
    }
    if (!fragmentValid) {
      continue;
    }
    if (Array.isArray(rec["possessions"])) {
      possessions.push(...(rec["possessions"] as unknown[]));
    }
    if (Array.isArray(rec["transports"])) {
      transports.push(...(rec["transports"] as unknown[]));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, data: { possessions, transports } };
}

function loadMultiArrayDomainFiles(
  rootDir: string,
  relPath: string,
  domainLabel: string,
  requiredArrayKey: string,
  optionalArrayKeys: readonly string[],
  singletonKey?: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly errors: readonly string[] } {
  const discovered = discoverJsonFilesDeterministic(rootDir, relPath);
  if (!discovered.ok) {
    return { ok: false, errors: [`${relPath}: ${discovered.error}`] };
  }

  if (discovered.files.length === 1) {
    const parsed = readJsonFileSafe(discovered.files[0]!);
    if (!parsed.ok) {
      return { ok: false, errors: [parsed.error] };
    }
    return { ok: true, data: parsed.data };
  }

  const allowedKeys = new Set([requiredArrayKey, ...optionalArrayKeys, singletonKey]);
  let singleton: unknown;
  const buckets = new Map<string, unknown[]>();
  buckets.set(requiredArrayKey, []);
  const presentOptional = new Set<string>();
  const errors: string[] = [];

  for (const file of discovered.files) {
    const relFile = path.relative(rootDir, file).replaceAll("\\", "/");
    const parsed = readJsonFileSafe(file);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    const obj = parsed.data;
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push(`${relFile}: expected JSON object.`);
      continue;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) {
      errors.push(`${relFile}: ${domainLabel} fragment must define at least one valid property.`);
      continue;
    }
    let fragmentValid = true;
    for (const key of keys) {
      if (!allowedKeys.has(key)) {
        errors.push(`${relFile}: unexpected top-level property "${key}" in ${domainLabel} fragment.`);
        fragmentValid = false;
      } else if (key !== singletonKey && !Array.isArray(rec[key])) {
        errors.push(`${relFile}: property "${key}" must be an array.`);
        fragmentValid = false;
      }
    }
    if (!fragmentValid) {
      continue;
    }
    for (const key of keys) {
      if (key === singletonKey) {
        if (singleton !== undefined && canonicalStringify(singleton) !== canonicalStringify(rec[key])) {
          errors.push(`${relFile}: conflicting duplicate ${key}.`);
        }
        singleton = rec[key];
        continue;
      }
      if (key !== requiredArrayKey) {
        presentOptional.add(key);
      }
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = [];
        buckets.set(key, bucket);
      }
      bucket.push(...(rec[key] as unknown[]));
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const out: Record<string, unknown> = {
    ...(singletonKey && singleton !== undefined ? { [singletonKey]: singleton } : {}),
    [requiredArrayKey]: buckets.get(requiredArrayKey) ?? [],
  };
  for (const optKey of optionalArrayKeys) {
    if (presentOptional.has(optKey)) {
      out[optKey] = buckets.get(optKey) ?? [];
    }
  }
  return { ok: true, data: out };
}

function loadCharactersFiles(
  rootDir: string,
  relPath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly errors: readonly string[] } {
  return loadMultiArrayDomainFiles(
    rootDir, relPath, "characters", "characters", ["sovereigns", "substituteTemplates"], "substituteCapsByRole",
  );
}

function loadEventsFiles(
  rootDir: string,
  relPath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly errors: readonly string[] } {
  return loadMultiArrayDomainFiles(rootDir, relPath, "events", "actionCards", [
    "expandedDiceRows",
    "galacticEvents",
    "planetarySecrets",
    "strategicAssignments",
  ]);
}

function loadGalaxyFiles(
  rootDir: string,
  relPath: string,
): { readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly errors: readonly string[] } {
  const discovered = discoverJsonFilesDeterministic(rootDir, relPath);
  if (!discovered.ok) {
    return { ok: false, errors: [`${relPath}: ${discovered.error}`] };
  }

  if (discovered.files.length === 1) {
    const parsed = readJsonFileSafe(discovered.files[0]!);
    if (!parsed.ok) {
      return { ok: false, errors: [parsed.error] };
    }
    return { ok: true, data: parsed.data };
  }

  const systems: unknown[] = [];
  const speciesProfiles: unknown[] = [];
  const creatures: unknown[] = [];
  let sentryFallbacks: unknown = undefined;
  let sentryFallbacksSource: string | null = null;

  let hasProvinces = false;
  const provinces: unknown[] = [];
  let hasProvincePolygons = false;
  const provincePolygons = Object.create(null) as Record<string, unknown>;
  const provincePolygonSources = new Map<string, string>();
  let hasPopulationHomeworlds = false;
  const populationHomeworlds = Object.create(null) as Record<string, unknown>;
  const populationHomeworldSources = new Map<string, string>();
  let hasStrategicAssignments = false;
  const strategicAssignments: unknown[] = [];

  const errors: string[] = [];
  const allowedGalaxyKeys = new Set([
    "systems",
    "speciesProfiles",
    "creatures",
    "sentryFallbacks",
    "provinces",
    "provincePolygons",
    "populationHomeworlds",
    "strategicAssignments",
  ]);

  for (const file of discovered.files) {
    const relFile = path.relative(rootDir, file).replaceAll("\\", "/");
    const parsed = readJsonFileSafe(file);
    if (!parsed.ok) {
      errors.push(parsed.error);
      continue;
    }
    const obj = parsed.data;
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push(`${relFile}: expected JSON object.`);
      continue;
    }
    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) {
      errors.push(`${relFile}: galaxy fragment must define at least one valid galaxy property.`);
      continue;
    }
    let fragmentValid = true;
    for (const key of keys) {
      if (!allowedGalaxyKeys.has(key)) {
        errors.push(`${relFile}: unexpected top-level property "${key}" in galaxy fragment.`);
        fragmentValid = false;
      }
    }
    for (const arrKey of ["systems", "speciesProfiles", "creatures", "provinces", "strategicAssignments"] as const) {
      if (rec[arrKey] !== undefined && !Array.isArray(rec[arrKey])) {
        errors.push(`${relFile}: property "${arrKey}" must be an array.`);
        fragmentValid = false;
      }
    }
    if (rec["sentryFallbacks"] !== undefined) {
      const sf = rec["sentryFallbacks"];
      if (sf === null || typeof sf !== "object" || Array.isArray(sf)) {
        errors.push(`${relFile}: property "sentryFallbacks" must be an object.`);
        fragmentValid = false;
      } else if (sentryFallbacksSource !== null) {
        errors.push(
          `${relFile}: conflicting duplicate singleton "sentryFallbacks" (already defined in "${sentryFallbacksSource}").`,
        );
        fragmentValid = false;
      }
    }
    for (const mapKey of ["provincePolygons", "populationHomeworlds"] as const) {
      if (rec[mapKey] !== undefined) {
        const val = rec[mapKey];
        if (val === null || typeof val !== "object" || Array.isArray(val)) {
          errors.push(`${relFile}: property "${mapKey}" must be an object.`);
          fragmentValid = false;
        }
      }
    }
    if (!fragmentValid) {
      continue;
    }
    if (Array.isArray(rec["systems"])) {
      systems.push(...(rec["systems"] as unknown[]));
    }
    if (Array.isArray(rec["speciesProfiles"])) {
      speciesProfiles.push(...(rec["speciesProfiles"] as unknown[]));
    }
    if (Array.isArray(rec["creatures"])) {
      creatures.push(...(rec["creatures"] as unknown[]));
    }
    if (rec["sentryFallbacks"] !== undefined) {
      sentryFallbacks = rec["sentryFallbacks"];
      sentryFallbacksSource = relFile;
    }
    if (Array.isArray(rec["provinces"])) {
      hasProvinces = true;
      provinces.push(...(rec["provinces"] as unknown[]));
    }
    if (Array.isArray(rec["strategicAssignments"])) {
      hasStrategicAssignments = true;
      strategicAssignments.push(...(rec["strategicAssignments"] as unknown[]));
    }
    if (rec["provincePolygons"] !== undefined) {
      hasProvincePolygons = true;
      const mapObj = rec["provincePolygons"] as Record<string, unknown>;
      for (const [k, v] of Object.entries(mapObj)) {
        const prev = provincePolygonSources.get(k);
        if (prev !== undefined) {
          errors.push(
            `${relFile}: duplicate provincePolygons key "${k}" (already defined in "${prev}").`,
          );
        } else {
          provincePolygonSources.set(k, relFile);
          provincePolygons[k] = v;
        }
      }
    }
    if (rec["populationHomeworlds"] !== undefined) {
      hasPopulationHomeworlds = true;
      const mapObj = rec["populationHomeworlds"] as Record<string, unknown>;
      for (const [k, v] of Object.entries(mapObj)) {
        const prev = populationHomeworldSources.get(k);
        if (prev !== undefined) {
          errors.push(
            `${relFile}: duplicate populationHomeworlds key "${k}" (already defined in "${prev}").`,
          );
        } else {
          populationHomeworldSources.set(k, relFile);
          populationHomeworlds[k] = v;
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const out: Record<string, unknown> = { systems, speciesProfiles, creatures, sentryFallbacks };
  if (hasProvinces) {
    out["provinces"] = provinces;
  }
  if (hasProvincePolygons) {
    out["provincePolygons"] = provincePolygons;
  }
  if (hasPopulationHomeworlds) {
    out["populationHomeworlds"] = populationHomeworlds;
  }
  if (hasStrategicAssignments) {
    out["strategicAssignments"] = strategicAssignments;
  }
  return { ok: true, data: out };
}

export function loadManifestFromDirNode(campaignDir: string): ValidationResult<CampaignManifest> {
  const resolvedRoot = path.resolve(campaignDir);
  const manifestRes = resolveContainedNoSymlinks(resolvedRoot, "campaign.json");
  if (!manifestRes.ok) {
    return { ok: false, errors: [manifestRes.error] };
  }
  const parsed = readJsonFileSafe(manifestRes.absPath);
  if (!parsed.ok) {
    return { ok: false, errors: [parsed.error] };
  }
  return validateCampaignManifestShape(parsed.data);
}

export function loadCampaignPackFromDir(campaignDir: string): ValidationResult<CampaignPack> {
  const resolvedRoot = path.resolve(campaignDir);
  const manifestRes = loadManifestFromDirNode(resolvedRoot);
  if (!manifestRes.ok) {
    return manifestRes;
  }

  const manifest = manifestRes.value;
  const loadErrors: string[] = [];

  const galaxyRes = loadGalaxyFiles(resolvedRoot, manifest.paths.galaxy);
  if (!galaxyRes.ok) loadErrors.push(...galaxyRes.errors);

  const factionsRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.factions, "factions");
  if (!factionsRes.ok) loadErrors.push(...factionsRes.errors);

  const charactersRes = loadCharactersFiles(resolvedRoot, manifest.paths.characters);
  if (!charactersRes.ok) loadErrors.push(...charactersRes.errors);

  const unitsRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.units, "units");
  if (!unitsRes.ok) loadErrors.push(...unitsRes.errors);

  const missionsRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.missions, "missions");
  if (!missionsRes.ok) loadErrors.push(...missionsRes.errors);

  const eventsRes = loadEventsFiles(resolvedRoot, manifest.paths.events);
  if (!eventsRes.ok) loadErrors.push(...eventsRes.errors);

  const scenariosRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.scenarios, "scenarios");
  if (!scenariosRes.ok) loadErrors.push(...scenariosRes.errors);

  let possessionsData: unknown = undefined;
  if (manifest.paths.possessions !== undefined) {
    const posRes = mergePossessionsFiles(resolvedRoot, manifest.paths.possessions);
    if (!posRes.ok) {
      loadErrors.push(...posRes.errors);
    } else {
      possessionsData = posRes.data;
    }
  }

  let themeTokensData: unknown = undefined;
  const themeTokensRel = `${(manifest.paths.assets ?? "assets").replace(/\/+$/, "")}/ui/theme-tokens.json`;
  const themeRes = resolveContainedNoSymlinks(resolvedRoot, themeTokensRel);
  if (themeRes.ok) {
    const parsedTheme = readJsonFileSafe(themeRes.absPath);
    if (!parsedTheme.ok) {
      loadErrors.push(parsedTheme.error);
    } else {
      themeTokensData = parsedTheme.data;
    }
  } else if (!themeRes.error.startsWith("Path does not exist:")) {
    loadErrors.push(themeRes.error);
  }

  if (loadErrors.length > 0) {
    return { ok: false, errors: loadErrors };
  }

  return validateCampaignPack({
    manifest,
    galaxy: galaxyRes.ok ? galaxyRes.data : undefined,
    factions: factionsRes.ok ? factionsRes.data : undefined,
    characters: charactersRes.ok ? charactersRes.data : undefined,
    units: unitsRes.ok ? unitsRes.data : undefined,
    missions: missionsRes.ok ? missionsRes.data : undefined,
    events: eventsRes.ok ? eventsRes.data : undefined,
    ...(possessionsData !== undefined ? { possessions: possessionsData } : {}),
    scenarios: scenariosRes.ok ? scenariosRes.data : undefined,
    ...(themeTokensData !== undefined ? { themeTokens: themeTokensData } : {}),
  });
}
