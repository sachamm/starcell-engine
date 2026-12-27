import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";
import type { CampaignManifest } from "../core/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Works from both source (engine/loader) and compiled output (dist/engine/loader)
const REPO_ROOT = path.basename(path.resolve(__dirname, "..", "..")) === "dist"
  ? path.resolve(__dirname, "..", "..", "..")
  : path.resolve(__dirname, "..", "..");

const MANIFEST_SCHEMA_PATH = path.join(REPO_ROOT, "schemas", "campaign-manifest.schema.json");

export interface ManifestValidationSuccess {
  readonly ok: true;
  readonly manifest: CampaignManifest;
}

export interface ManifestValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type ManifestValidationResult = ManifestValidationSuccess | ManifestValidationFailure;

let cachedValidator: ((data: unknown) => boolean) & { errors?: ErrorObject[] | null } | null = null;

function getManifestValidator(): ((data: unknown) => boolean) & { errors?: ErrorObject[] | null } {
  if (cachedValidator !== null) {
    return cachedValidator;
  }
  const rawSchema = JSON.parse(readFileSync(MANIFEST_SCHEMA_PATH, "utf8")) as Record<string, unknown>;
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  cachedValidator = ajv.compile(rawSchema);
  return cachedValidator;
}

function isContainedRelativePath(rootDir: string, relPath: string): boolean {
  if (relPath.length === 0 || path.isAbsolute(relPath)) {
    return false;
  }
  // Reject Windows drive prefixes or backslashes to keep manifests cross-platform
  if (relPath.includes("\\") || /^[a-zA-Z]:/.test(relPath)) {
    return false;
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function validateCampaignManifest(
  data: unknown,
  campaignRootDir?: string,
): ManifestValidationResult {
  const validate = getManifestValidator();
  const valid = validate(data);
  if (!valid) {
    const errors = (validate.errors ?? []).map((err) => {
      const loc = err.instancePath.length > 0 ? err.instancePath : "/";
      return `${loc}: ${err.message ?? "schema validation error"}`;
    });
    return { ok: false, errors };
  }

  const manifest = data as CampaignManifest;
  const pathErrors: string[] = [];

  if (!manifest.playableRoles.includes(manifest.defaultPlayerRole)) {
    pathErrors.push(
      `/defaultPlayerRole: "${manifest.defaultPlayerRole}" must be listed in playableRoles.`,
    );
  }

  const rootCheckDir = campaignRootDir ?? "/virtual-campaign-root";
  for (const [key, value] of Object.entries(manifest.paths)) {
    if (typeof value === "string" && !isContainedRelativePath(rootCheckDir, value)) {
      pathErrors.push(
        `/paths/${key}: "${value}" must be a safe, forward-slash relative path inside the campaign root.`,
      );
    }
  }

  if (pathErrors.length > 0) {
    return { ok: false, errors: pathErrors };
  }

  return { ok: true, manifest };
}

export function loadCampaignManifestFromDir(campaignDir: string): ManifestValidationResult {
  const manifestPath = path.join(path.resolve(campaignDir), "campaign.json");
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`Could not read ${manifestPath}: ${message}`] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`Invalid JSON in ${manifestPath}: ${message}`] };
  }

  return validateCampaignManifest(parsed, campaignDir);
}
