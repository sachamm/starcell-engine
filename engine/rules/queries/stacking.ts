import type { EnvironId, Role } from "../../core/ids.js";

export interface StackingUnit {
  readonly id: string;
  readonly role: Role;
  readonly status: string;
  readonly environId: EnvironId | null;
  readonly unitClass?: string;
  readonly carrierUnitId?: string | null;
  readonly loadedGroundUnitIds?: readonly string[];
}

export function computeEnvironStackingUsage(
  units: readonly StackingUnit[] | Readonly<Record<string, StackingUnit>>, environId: EnvironId, role: Role,
): number {
  const roster: readonly StackingUnit[] = Object.values(units);
  const present = roster.filter(u => u.role === role && u.status === "on_map" && u.environId === environId);
  const carriers = new Set(present.map(u => u.id));
  const cargo = new Set(present.flatMap(u => u.loadedGroundUnitIds ?? []));
  for (const unit of roster) {
    if (unit.role === role && unit.status === "loaded_cargo" &&
        (unit.environId === environId || (unit.carrierUnitId && carriers.has(unit.carrierUnitId)))) cargo.add(unit.id);
  }
  return present.filter(u => u.unitClass !== "specialist_ambush").length + cargo.size;
}
