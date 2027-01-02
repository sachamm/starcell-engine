export type HyperjumpCell = "1" | "-" | "2" | "1D" | "2D" | "2E";

// Entries are indexed by the adjusted die, with the two ends saturated.
export const HYPERJUMP_TABLE = Object.freeze([
  "1", "-", "-", "-", "1", "-", "2", "1", "2", "1D", "2D", "2E",
] as const);

export function lookupHyperjumpCell(adjustedDie: number | bigint): HyperjumpCell {
  const value = BigInt(adjustedDie);
  return HYPERJUMP_TABLE[value <= 1n ? 0 : value >= 12n ? 11 : Number(value) - 1]!;
}

export function resolveHyperjumpRoll(difficulty: number | bigint, navigation: number | bigint, die?: number) {
  const deficit = BigInt(difficulty) - BigInt(navigation);
  if (deficit < 0n) return { cell: "-" as const, consumesRng: false };
  if (die === undefined || !Number.isInteger(die) || die < 1 || die > 6) throw new RangeError("Expected a d6 roll.");
  return { cell: lookupHyperjumpCell(deficit + BigInt(die)), consumesRng: true };
}

export interface HyperjumpUnit {
  readonly spaceCombat: number;
  readonly navigationRating?: number;
  readonly unitClass?: string;
  readonly mobile?: boolean;
  readonly spaceCapable?: boolean;
  readonly status?: string;
}

export function computeMilitaryHyperjumpProfile<T extends HyperjumpUnit>(
  units: readonly T[], spaceLeaderPresent: boolean, useConcealedNav2: boolean,
) {
  const mobile = units.filter(u => u.mobile !== false && u.spaceCapable !== false && u.status !== "loaded_cargo");
  const ordinary = mobile.filter(u => u.unitClass !== "specialist_ambush");
  const allSpecialists = ordinary.length === 0;
  const eligibleLossUnits = allSpecialists ? mobile : ordinary;
  if (!eligibleLossUnits.length) throw new RangeError("A jump requires at least one mobile unit.");
  const baseNav = useConcealedNav2 ? 2 : Math.min(...eligibleLossUnits.map(unit => {
    if (!allSpecialists) return unit.spaceCombat;
    if (unit.navigationRating === undefined) throw new RangeError("Missing specialist navigation.");
    return unit.navigationRating;
  }));
  const stackPenalty = Math.max(0, ordinary.length - (spaceLeaderPresent ? 4 : 3));
  return {
    baseNav, stackPenalty, effectiveNavigation: BigInt(baseNav) - BigInt(stackPenalty),
    eligibleLossUnits, allSpecialists, lossD: 1, lossE: Math.ceil(eligibleLossUnits.length / 2),
  };
}
