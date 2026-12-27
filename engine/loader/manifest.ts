import type { CampaignManifest } from "../core/types.js";
import { isContainedRelativePath } from "./fs-utils.js";
import { loadManifestFromDirNode } from "./node.js";
import { validateCampaignManifestShape } from "./validate.js";

/**
 * Backwards-compatible manifest validation & loading exports.
 * Delegates schema/semantic validation to browser-safe `validate.ts` and
 * filesystem reads to symlink-safe `node.ts`.
 */

export interface ManifestValidationSuccess {
  readonly ok: true;
  readonly manifest: CampaignManifest;
}

export interface ManifestValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type ManifestValidationResult = ManifestValidationSuccess | ManifestValidationFailure;

export function validateCampaignManifest(
  data: unknown,
  campaignRootDir?: string,
): ManifestValidationResult {
  const result = validateCampaignManifestShape(data);
  if (!result.ok) {
    return result;
  }

  if (campaignRootDir !== undefined) {
    const pathErrors: string[] = [];
    for (const [key, value] of Object.entries(result.value.paths)) {
      if (typeof value === "string" && !isContainedRelativePath(campaignRootDir, value)) {
        pathErrors.push(
          `/paths/${key}: "${value}" must be a safe, forward-slash relative path inside the campaign root.`,
        );
      }
    }
    if (pathErrors.length > 0) {
      return { ok: false, errors: pathErrors };
    }
  }

  return { ok: true, manifest: result.value };
}

export function loadCampaignManifestFromDir(campaignDir: string): ManifestValidationResult {
  const result = loadManifestFromDirNode(campaignDir);
  if (!result.ok) {
    return result;
  }
  return { ok: true, manifest: result.value };
}
