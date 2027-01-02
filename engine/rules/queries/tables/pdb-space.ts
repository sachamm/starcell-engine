import type { PdbLevel, PdbStatus } from "../../../core/ids.js";

export const PDB_DEFENSE = Object.freeze([1, 4, 8] as const);
export const PDB_AID_SHIFT = Object.freeze([0, -1, -3] as const);
export const PDB_RAKING_COLUMN = Object.freeze([null, 6, 8] as const);

export function lookupPdbSpaceProfile(level: PdbLevel, status: PdbStatus, controlled: boolean) {
  const active = status === "up" && controlled;
  return {
    defense: PDB_DEFENSE[level],
    defenseShift: active ? 0 : 2,
    aidShift: active ? PDB_AID_SHIFT[level] : 0,
    rakingColumn: active ? PDB_RAKING_COLUMN[level] : null,
  };
}

export function resolvePdbSpaceDamage(
  level: PdbLevel, status: PdbStatus, damage: bigint | number,
  mode: "temporary_suppress" | "immediate_down" = "temporary_suppress",
) {
  const hits = BigInt(damage);
  if (hits < 0n) throw new RangeError("Negative PDB damage.");
  const breached = status === "up" && hits >= 2n;
  const loss = status === "down" ? hits / 3n : breached ? (hits - 2n) / 3n : 0n;
  return {
    nextLevel: (loss >= BigInt(level) ? 0 : level - Number(loss)) as PdbLevel,
    nextStatus: breached && mode === "immediate_down" ? "down" as const : status,
    suppressed: breached && mode === "temporary_suppress",
  };
}
