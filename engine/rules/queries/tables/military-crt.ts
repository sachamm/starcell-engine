import type { RuleTableMap } from "../../../core/config.js";
import type { ActionDeckSection, PdbLevel, Role } from "../../../core/ids.js";

export interface MilitaryCrtCell {
  readonly attackerLoss: number;
  readonly defenderLoss: number;
}

export const MILITARY_CRT_COLUMNS = [
  "1-6*",
  "1-5",
  "1-4",
  "1-3",
  "1-2",
  "1-1",
  "2-1",
  "3-1",
  "4-1",
  "5-1",
  "6-1*",
] as const;

export type MilitaryCrtColumnKey = (typeof MILITARY_CRT_COLUMNS)[number];

function parseCrtCell(token: string): MilitaryCrtCell {
  const parts = token.split("/");
  if (parts.length !== 2) {
    throw new RangeError(`Invalid military CRT cell "${token}".`);
  }
  const attackerLoss = Number(parts[0]);
  const defenderLoss = Number(parts[1]);
  if (!Number.isInteger(attackerLoss) || !Number.isInteger(defenderLoss)) {
    throw new RangeError(`Invalid numeric military CRT cell "${token}".`);
  }
  return Object.freeze({ attackerLoss, defenderLoss });
}

/**
 * Official 66-cell Military Combat Results Table.
 * Rows = die 1..6, Columns = 1-6* .. 6-1*.
 */
export const DEFAULT_MILITARY_CRT: readonly (readonly MilitaryCrtCell[])[] = Object.freeze([
  ["8/0", "7/0", "6/0", "5/0", "5/0", "4/0", "3/1", "3/2", "2/2", "2/3", "1/4"].map(parseCrtCell),
  ["7/0", "6/0", "5/0", "5/0", "4/0", "3/1", "2/2", "2/3", "1/3", "1/4", "1/5"].map(parseCrtCell),
  ["7/0", "5/0", "5/0", "4/0", "3/1", "2/1", "2/2", "2/3", "1/4", "1/4", "1/5"].map(parseCrtCell),
  ["6/0", "5/0", "4/1", "3/1", "3/1", "2/2", "1/3", "1/3", "1/4", "0/5", "0/6"].map(parseCrtCell),
  ["5/1", "4/1", "4/1", "3/1", "2/2", "1/2", "1/3", "0/4", "0/5", "0/6", "0/7"].map(parseCrtCell),
  ["4/1", "4/1", "3/1", "3/2", "1/2", "0/3", "0/4", "0/5", "0/6", "0/7", "0/8"].map(parseCrtCell),
]);

/**
 * Computes unshifted Military CRT column index (clamped [1-5 .. 5-1] => indices [1 .. 9]),
 * rounding strictly in the Defender's favor.
 */
export function computeUnshiftedMilitaryColumnIndex(
  attackerStrength: number,
  defenderStrength: number,
): number {
  return computeUnshiftedMilitaryColumnIndexBigInt(BigInt(attackerStrength), BigInt(defenderStrength));
}

export function computeUnshiftedMilitaryColumnIndexBigInt(attacker: bigint, defender: bigint): number {
  if (attacker <= 0n || defender <= 0n) {
    throw new RangeError("Military combat requires positive strength on both sides.");
  }
  const ratio = attacker >= defender ? attacker / defender : (defender + attacker - 1n) / attacker;
  const offset = Number(ratio > 5n ? 5n : ratio) - 1;
  return attacker >= defender ? 5 + offset : 5 - offset;
}

export function clampMilitaryColumnBigInt(column: bigint): number {
  return Number(column < 0n ? 0n : column > 10n ? 10n : column);
}

export type MilitaryCrtProfile = "province_strict" | "legacy";

function lookupOverrideCell(
  tableOverrides: Partial<RuleTableMap> | undefined,
  colIndex: number,
  die: number,
  profile: MilitaryCrtProfile,
): MilitaryCrtCell | null {
  const overrides = tableOverrides?.["militaryCrt"];
  if (!overrides) return null;
  const key = MILITARY_CRT_COLUMNS[colIndex]!;
  const column = overrides[key];
  const raw = overrides[key + ":" + die] ?? (column && typeof column === "object"
    ? (column as Record<string, unknown>)[String(die)] : undefined);
  if (raw === undefined) return null;
  const strict = profile === "province_strict";
  if (typeof raw === "string" && strict && !/^\d+\/\d+$/.test(raw)) {
    throw new RangeError("Expected unsigned military CRT losses.");
  }
  const cell = typeof raw === "string" ? parseCrtCell(raw) : raw as Partial<MilitaryCrtCell> | null;
  const attackerLoss = cell?.attackerLoss;
  const defenderLoss = cell?.defenderLoss;
  if (strict && ![attackerLoss, defenderLoss].every(
    n => n !== undefined && Number.isInteger(n) && n >= 0 && n <= 20,
  )) throw new RangeError("Military CRT losses must be integers in [0, 20].");
  if (typeof attackerLoss !== "number" || typeof defenderLoss !== "number") return null;
  return Object.freeze({ attackerLoss, defenderLoss });
}

export function lookupMilitaryCrtCell(
  colIndex: number,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
  profile: MilitaryCrtProfile = "legacy",
): MilitaryCrtCell {
  if (!Number.isInteger(die) || die < 1 || die > 6) {
    throw new RangeError(`Military CRT die must be an integer in [1, 6], got ${die}.`);
  }
  const clampedCol = Math.max(0, Math.min(MILITARY_CRT_COLUMNS.length - 1, colIndex));
  const override = lookupOverrideCell(tableOverrides, clampedCol, die, profile);
  if (override !== null) {
    return override;
  }
  return DEFAULT_MILITARY_CRT[die - 1]![clampedCol]!;
}

export interface MilitaryCombatProfileInput {
  readonly attackerRole: Role;
  readonly attackerStrength: number | bigint;
  readonly defenderStrength: number | bigint;
  readonly attackerLeaderRating: number | bigint;
  readonly defenderLeaderRating: number | bigint;
  readonly insurgentMatchesEnvironType: boolean;
  readonly environActionSection: ActionDeckSection;
  readonly hegemonyHasElite?: boolean;
  readonly hegemonyHasLeader: boolean;
  readonly isRebellionCombat: boolean;
  readonly insurgentHasLeader: boolean;
  readonly extraShift?: number;
}

export interface MilitaryCombatProfile {
  readonly baseColumnIndex: number;
  readonly baseColumnKey: MilitaryCrtColumnKey;
  readonly finalColumnIndex: number;
  readonly finalColumnKey: MilitaryCrtColumnKey;
  readonly totalShift: number;
  readonly shifts: readonly { readonly label: string; readonly delta: number }[];
}

export function buildMilitaryCombatProfile(
  input: MilitaryCombatProfileInput,
): MilitaryCombatProfile {
  const baseColumnIndex = computeUnshiftedMilitaryColumnIndexBigInt(
    BigInt(input.attackerStrength),
    BigInt(input.defenderStrength),
  );
  const shifts: { readonly label: string; readonly delta: number }[] = [];
  let totalShift = 0;

  const leadership = BigInt(input.attackerLeaderRating) - BigInt(input.defenderLeaderRating);
  const leaderShift = Number(leadership);
  if (leaderShift !== 0) {
    shifts.push({ label: "Leadership differential", delta: leaderShift });
  }

  const insurgentDir = input.attackerRole === "insurgent" ? 1 : -1;
  if (input.insurgentMatchesEnvironType) {
    totalShift += insurgentDir;
    shifts.push({ label: "Insurgent environ affinity", delta: insurgentDir });
  }

  if (input.environActionSection === "special" && !input.hegemonyHasLeader && !input.hegemonyHasElite) {
    totalShift += insurgentDir;
    shifts.push({ label: "Special environ without Hegemony leader", delta: insurgentDir });
  }

  if (input.isRebellionCombat && !input.insurgentHasLeader) {
    totalShift += 1;
    shifts.push({ label: "Rebellion combat without Insurgent leader", delta: 1 });
  }

  if (input.extraShift !== undefined && input.extraShift !== 0) {
    totalShift += input.extraShift;
    shifts.push({ label: "Modifier column shift", delta: input.extraShift });
  }

  const exactShift = leadership + BigInt(totalShift);
  const finalColumnIndex = clampMilitaryColumnBigInt(BigInt(baseColumnIndex) + exactShift);

  return Object.freeze({
    baseColumnIndex,
    baseColumnKey: MILITARY_CRT_COLUMNS[baseColumnIndex]!,
    finalColumnIndex,
    finalColumnKey: MILITARY_CRT_COLUMNS[finalColumnIndex]!,
    totalShift: Number(exactShift),
    shifts: Object.freeze(shifts),
  });
}

export type DefenseBaseDamageEffect = "none" | "flip_down" | "flip_down_and_reduce";

export interface DefenseFireResolution {
  readonly columnIndex: number;
  readonly columnKey: MilitaryCrtColumnKey;
  readonly movingUnitLosses: number;
  readonly returnBaseDamage: number;
  readonly baseDamageEffect: DefenseBaseDamageEffect;
  readonly resultingBaseLevel: PdbLevel;
  readonly resultingBaseStatus: "up" | "down";
}

export function resolveDefenseBaseDamageEffect(
  returnBaseDamage: number,
  tableOverrides?: Partial<RuleTableMap>,
): DefenseBaseDamageEffect {
  const overrides = tableOverrides?.["defenseBaseDamage"];
  if (overrides !== undefined) {
    const key = returnBaseDamage >= 3 ? "3+" : String(returnBaseDamage);
    const raw = overrides[key] ?? overrides[String(returnBaseDamage)];
    if (raw === "none" || raw === "flip_down" || raw === "flip_down_and_reduce") {
      return raw;
    }
  }
  if (returnBaseDamage <= 1) return "none";
  if (returnBaseDamage === 2) return "flip_down";
  return "flip_down_and_reduce";
}

export function getDefenseFireColumnIndex(baseLevel: PdbLevel): number | null {
  if (baseLevel === 1) return 5; // 1-1
  if (baseLevel === 2) return 7; // 3-1
  return null;
}

export function resolveDefenseFireRoll(
  baseLevel: PdbLevel,
  die: number,
  tableOverrides?: Partial<RuleTableMap>,
): DefenseFireResolution {
  const colIndex = getDefenseFireColumnIndex(baseLevel);
  if (colIndex === null) {
    throw new RangeError("Defense base fire requires a Level 1 or Level 2 base.");
  }
  const cell = lookupMilitaryCrtCell(colIndex, die, tableOverrides);
  const baseDamageEffect = resolveDefenseBaseDamageEffect(cell.attackerLoss, tableOverrides);
  const resultingBaseStatus = baseDamageEffect === "none" ? "up" : "down";
  const resultingBaseLevel = (
    baseDamageEffect === "flip_down_and_reduce" ? Math.max(0, baseLevel - 1) : baseLevel
  ) as PdbLevel;

  return Object.freeze({
    columnIndex: colIndex,
    columnKey: MILITARY_CRT_COLUMNS[colIndex]!,
    movingUnitLosses: cell.defenderLoss,
    returnBaseDamage: cell.attackerLoss,
    baseDamageEffect,
    resultingBaseLevel,
    resultingBaseStatus,
  });
}
