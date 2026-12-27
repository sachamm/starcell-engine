import type { CampaignManifest, RollTableRow } from "../core/campaign.js";

/**
 * Browser-safe campaign validation entry point (WS-0B frozen contract stub;
 * full 11-schema Ajv 2020-12 browser validation implemented in WS-1).
 * Must remain 100% free of `node:*` imports (verified by tsconfig.sim.json and check:boundaries).
 */

export interface ValidationSuccess<T> {
  readonly ok: true;
  readonly value: T;
}

export interface ValidationFailure {
  readonly ok: false;
  readonly errors: readonly string[];
}

export type ValidationResult<T> = ValidationSuccess<T> | ValidationFailure;

/**
 * Validates that a d6 `roll_table` partitions faces 1..6 exactly once with no gaps or overlaps.
 */
export function validateRollTablePartition(rows: readonly RollTableRow[]): ValidationResult<readonly RollTableRow[]> {
  const covered = new Set<number>();
  const errors: string[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (!Number.isInteger(row.from) || !Number.isInteger(row.to) || row.from < 1 || row.to > 6 || row.from > row.to) {
      errors.push(`rows[${i}]: invalid range [${row.from}, ${row.to}] (must satisfy 1 <= from <= to <= 6).`);
      continue;
    }
    for (let face = row.from; face <= row.to; face += 1) {
      if (covered.has(face)) {
        errors.push(`rows[${i}]: overlapping d6 face ${face}.`);
      }
      covered.add(face);
    }
  }

  for (let face = 1; face <= 6; face += 1) {
    if (!covered.has(face)) {
      errors.push(`roll_table is missing d6 face ${face}.`);
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: rows };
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

export function validateCampaignManifestShape(data: unknown): ValidationResult<CampaignManifest> {
  if (data === null || typeof data !== "object") {
    return { ok: false, errors: ["Manifest must be a JSON object."] };
  }
  const obj = data as Record<string, unknown>;
  const errors: string[] = [];
  for (const field of ["schemaVersion", "id", "name", "version", "engineVersion", "license", "defaultPlayerRole"]) {
    if (typeof obj[field] !== "string" || (obj[field] as string).length === 0) {
      errors.push(`/${field}: required non-empty string.`);
    }
  }
  if (!Array.isArray(obj["playableRoles"]) || obj["playableRoles"].length === 0) {
    errors.push("/playableRoles: required non-empty array.");
  }
  if (obj["paths"] === null || typeof obj["paths"] !== "object") {
    errors.push("/paths: required object.");
  } else {
    for (const [key, val] of Object.entries(obj["paths"] as Record<string, unknown>)) {
      if (typeof val === "string" && !isSafeCampaignRelativePath(val)) {
        errors.push(`/paths/${key}: "${val}" must be a safe forward-slash relative path.`);
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: data as CampaignManifest };
}
