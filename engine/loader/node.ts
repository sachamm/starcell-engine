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
  const errors: string[] = [];
  const allowedGalaxyKeys = new Set(["systems", "speciesProfiles", "creatures", "sentryFallbacks"]);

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
    for (const arrKey of ["systems", "speciesProfiles", "creatures"] as const) {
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
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    data: { systems, speciesProfiles, creatures, sentryFallbacks },
  };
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

  const charactersRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.characters, "characters");
  if (!charactersRes.ok) loadErrors.push(...charactersRes.errors);

  const unitsRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.units, "units");
  if (!unitsRes.ok) loadErrors.push(...unitsRes.errors);

  const missionsRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.missions, "missions");
  if (!missionsRes.ok) loadErrors.push(...missionsRes.errors);

  const eventsRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.events, "actionCards");
  if (!eventsRes.ok) loadErrors.push(...eventsRes.errors);

  const scenariosRes = mergeArrayDomainFiles(resolvedRoot, manifest.paths.scenarios, "scenarios");
  if (!scenariosRes.ok) loadErrors.push(...scenariosRes.errors);

  let possessionsData: unknown = { possessions: [], transports: [] };
  if (manifest.paths.possessions !== undefined) {
    const posRes = mergePossessionsFiles(resolvedRoot, manifest.paths.possessions);
    if (!posRes.ok) {
      loadErrors.push(...posRes.errors);
    } else {
      possessionsData = posRes.data;
    }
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
    possessions: possessionsData,
    scenarios: scenariosRes.ok ? scenariosRes.data : undefined,
  });
}
