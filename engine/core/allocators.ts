/**
 * Pure ES2023 centralized generated-ID parsing and checked safe-integer allocator helpers.
 * Zero Node.js or DOM imports so `tsconfig.sim.json` compiles cleanly.
 */

import type { Role } from "./ids.js";

export const RESERVED_ALIAS_PREFIX = "vh_";
export const MAX_PUBLIC_ENTITY_SEQ = 999_999_999;
export const MAX_ALIAS_ORDINAL = 99_999_999;

export const GENERATED_PRIVATE_ENTITY_ID_RE =
  /^prv_(insurgent|hegemony)_(hq|mod|reveal|reinf)_(0|[1-9][0-9]*)$/;
export const GENERATED_PRIVATE_FRAME_ID_RE =
  /^prv_frame_(insurgent|hegemony)_(0|[1-9][0-9]*)$/;

export type PrivateEntitySubKind = "hq" | "mod" | "reveal" | "reinf";

export type PrivateAllocatedId =
  | { readonly kind: "entity"; readonly role: Role; readonly subKind: PrivateEntitySubKind; readonly seq: number | null }
  | { readonly kind: "frame"; readonly role: Role; readonly seq: number | null };

function privateSequence(digits: string): number | null {
  const seq = Number(digits);
  return Number.isSafeInteger(seq) && seq >= 0 && seq <= MAX_PUBLIC_ENTITY_SEQ ? seq : null;
}

export function parsePrivateAllocatedId(id: string): PrivateAllocatedId | null {
  const entity = GENERATED_PRIVATE_ENTITY_ID_RE.exec(id);
  if (entity !== null) {
    return {
      kind: "entity",
      role: entity[1] as Role,
      subKind: entity[2] as PrivateEntitySubKind,
      seq: privateSequence(entity[3]!),
    };
  }
  const frame = GENERATED_PRIVATE_FRAME_ID_RE.exec(id);
  return frame === null
    ? null
    : { kind: "frame", role: frame[1] as Role, seq: privateSequence(frame[2]!) };
}

export const GENERATED_ENTITY_ID_RE =
  /^(?:unit(?:_(?:insurgent|hegemony))?|u_subvert|grp_(?:insurgent|hegemony)|mg|sub_[A-Za-z0-9_]+|drift|batch|domino|reinf|mod|reveal_(?:target|subvert))_([0-9]+)$/;

export const GENERATED_PROMPT_ID_RE =
  /^(?:prompt(?:_undo)?|prm_[a-zA-Z0-9_]+)_([0-9]+)$/;

export const GENERATED_FRAME_ID_RE =
  /^(?:frame|phase_prompt|stab|move|reaction|mil_combat|search|search_evt|mission_env|mission_card|mission_group_res|mission_cleanup|bonus_batch|rebellion_spawn|reb_mil_combat|reb_combat_seq|loss_combat|loss_transit|squad_combat|opcombat|opcombat_found|opcombat_creature|opcombat_residents|detect|detect_dep|detect_arr|def_fire_dep|def_fire_arr|react_detect|stack_overflow|province_(?:setup|econ|drift|offmap|move|intercept|interrupt|space_combat|landing|repair|sov|domino|hq_transit|checkpoint)|rewind)_([0-9]+)$/;

export const GENERATED_GRANT_ID_RE = /^grant_([0-9]+)$/;

export const GENERATED_EVENT_ID_RE = /^evt_(?:(?:undo|rewind)_)?([0-9]+)$/;

export type ParsedAllocatedIdSuffix =
  | { readonly matched: false }
  | { readonly matched: true; readonly seq: number | null };

/**
 * Parses the numeric suffix of a generated ID using the centralized regex.
 * Distinguishes non-matching IDs from matching IDs whose numeric suffix overflows
 * `Number.MAX_SAFE_INTEGER` (returns `{ matched: true, seq: null }` on overflow).
 */
export function parseAllocatedIdSuffix(id: string, regex: RegExp): ParsedAllocatedIdSuffix {
  const m = regex.exec(id);
  if (m === null) {
    return { matched: false };
  }
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n < 0) {
    return { matched: true, seq: null };
  }
  return { matched: true, seq: n };
}

/**
 * Increments a non-negative safe integer by 1, throwing `RangeError` if the input is
 * invalid or incrementing would overflow `Number.MAX_SAFE_INTEGER`.
 */
export function checkedIncrementSafeInt(value: number, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value >= Number.MAX_SAFE_INTEGER
  ) {
    throw new RangeError(`Safe integer overflow or invalid counter for ${label}: ${String(value)}.`);
  }
  return value + 1;
}
