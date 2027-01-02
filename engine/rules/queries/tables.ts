import { actorRelativeLoyalty } from "../../core/loyalty.js";
import { DEFAULT_DETECTION_TABLE, type DetectionOutcomeCode as DetectionOutcome } from "./tables/detection.js";
import { DEFAULT_MILITARY_CRT, computeUnshiftedMilitaryColumnIndexBigInt } from "./tables/military-crt.js";
import { lookupSquadProfile as squadProfile } from "./tables/squad.js";
import type { BonusDrawFormula, CreatureDef, MissionDef, StatKey } from "../../core/campaign.js";
import type { RulesetConfig, RuleTableMap } from "../../core/config.js";
import type {
  ActualController,
  CombatMode,
  LoyaltyLevel,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  Role,
} from "../../core/ids.js";
import { evaluatePlanetActualController } from "../../core/planet-control.js";
import type { Fraction } from "./types.js";

// --- Fraction Helpers ---

export function gcd(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

export function makeFraction(numerator: number, denominator: number): Fraction {
  if (denominator <= 0) {
    return { numerator: 0, denominator: 1 };
  }
  if (numerator <= 0) {
    return { numerator: 0, denominator: 1 };
  }
  if (numerator >= denominator) {
    return { numerator: 1, denominator: 1 };
  }
  const d = gcd(numerator, denominator);
  return { numerator: numerator / d, denominator: denominator / d };
}

export function fractionToPercentage(f: Fraction): number {
  if (f.denominator <= 0) {
    return 0;
  }
  return Math.round((f.numerator / f.denominator) * 1000) / 10;
}

// --- Loyalty & Planet Control Matrix (SS-TBL-CTL) ---

export * from "../../core/loyalty.js";

/**
 * Official 32-state Planet Control Matrix (SS-TBL-CTL), delegating to the single shared evaluator.
 */
export function computeActualController(
  controlState: PlanetControlState,
  pdbStatus: PdbStatus,
  hegemonyMilCount: number,
  insurgentMilCount: number,
  config?: RulesetConfig,
): ActualController {
  return evaluatePlanetActualController(
    controlState,
    pdbStatus,
    hegemonyMilCount > 0,
    insurgentMilCount > 0,
    config,
  );
}

// --- BonusDrawFormula Evaluator (Appendix A.1) ---

export interface BonusDrawEvalContext {
  readonly role: Role;
  readonly isCamp: boolean;
  readonly groupSize: number;
  readonly loyalty: LoyaltyLevel;
  readonly coupRating: number | null;
  readonly maxGroupStat: (stat: StatKey) => number;
  readonly evasion?: number;
  readonly transportOffense?: number;
  readonly extraBonusDraws?: number;
}

function assertNever(value: never): never {
  throw new RangeError("Unsupported bonus draw term: " + JSON.stringify(value));
}

export function evaluateBonusDrawFormula(formula: BonusDrawFormula, ctx: BonusDrawEvalContext): number {
  return Math.max(0, evaluateBonusDrawFormulaRaw(formula, ctx));
}

export function evaluateBonusDrawFormulaRaw(
  formula: BonusDrawFormula,
  ctx: BonusDrawEvalContext,
): number {
  if (ctx.isCamp) {
    return 0;
  }
  let total = 0;
  for (const term of formula.terms) {
    switch (term.kind) {
      case "constant":
        total += term.value;
        break;
      case "max_group_stat":
        total += ctx.maxGroupStat(term.stat) * term.coefficient;
        break;
      case "extra_operatives":
        total += Math.max(0, ctx.groupSize - 1) * term.coefficient;
        break;
      case "actor_relative_loyalty":
        total += actorRelativeLoyalty(ctx.loyalty, ctx.role) * term.coefficient;
        break;
      case "environ_coup_rating":
        total += (ctx.coupRating ?? 0) * term.coefficient;
        break;
      case "evasion_plus_transport_offense":
        total += (ctx.evasion ?? ctx.maxGroupStat("evasion")) + (ctx.transportOffense ?? 0);
        break;
      default:
        assertNever(term);
    }
  }
  total += ctx.extraBonusDraws ?? 0;
  return total;
}

export function resolveEffectiveMissionMinLetters(
  missionDef: Pick<MissionDef, "code" | "minLetters">,
  loyalty: LoyaltyLevel | null,
): number {
  if (missionDef.code === "E" && loyalty === 0) {
    return Math.max(2, missionDef.minLetters);
  }
  return missionDef.minLetters;
}

export interface EffectiveMissionBonusDrawsInput {
  readonly formula: BonusDrawFormula;
  readonly ctx: BonusDrawEvalContext;
  readonly bonusDrawDelta?: number;
  readonly traitBonusDraws?: number;
  readonly homeworldRoyaltyDrawDelta?: number;
  readonly sovereignDiplomacyDrawDelta?: number;
  readonly bonusDrawsBlocked?: boolean;
  readonly maxBonusDraws?: number;
}

export function resolveEffectiveMissionBonusDraws(input: EffectiveMissionBonusDrawsInput): number {
  if (input.bonusDrawsBlocked === true) {
    return 0;
  }
  const extra =
    (input.ctx.extraBonusDraws ?? 0) +
    (input.bonusDrawDelta ?? 0) +
    (input.traitBonusDraws ?? 0) +
    (input.homeworldRoyaltyDrawDelta ?? 0) +
    (input.sovereignDiplomacyDrawDelta ?? 0);
  const raw = evaluateBonusDrawFormulaRaw(input.formula, {
    ...input.ctx,
    extraBonusDraws: extra,
  });
  const ceiling = Math.min(64, input.maxBonusDraws ?? 64);
  return Math.max(0, Math.min(ceiling, raw));
}

// --- Search Table (SS-TBL-SRC, 40 cells) ---

export * from "./tables/search.js";

// --- Operative Combat Results Table (SS-TBL-OPC, 60 cells + 20 break-off) ---

export interface OperativeCombatCell {
  readonly leftWounds: number;
  readonly leftCapture: boolean;
  readonly rightWounds: number;
  readonly rightCapture: boolean;
}

export const OPC_COLUMN_LABELS = [
  "<=-7",
  "-6..-4",
  "-3..-2",
  "-1",
  "0",
  "+1",
  "+2..+3",
  "+4..+6",
  "+7..+10",
  ">=+11",
] as const;

export const OPC_BREAK_ACTIVE: readonly number[] = [4, 4, 3, 3, 3, 2, 2, 2, 2, 1];
export const OPC_BREAK_INACTIVE: readonly number[] = [6, 6, 5, 5, 4, 4, 4, 3, 3, 3];

function cell(
  leftWounds: number,
  leftCapture: boolean,
  rightWounds: number,
  rightCapture: boolean,
): OperativeCombatCell {
  return { leftWounds, leftCapture, rightWounds, rightCapture };
}

/**
 * 6 rows (die 1..6) x 10 columns (<= -7 through >= +11).
 * Includes ERR-03 exact capture marks in column +7..+10 (index 8).
 */
export const OPERATIVE_CRT: readonly (readonly OperativeCombatCell[])[] = [
  // Die 1: 4/0, 3/0, 3/0, 2/0, 2/0, 2*/0, 2/0, 1/1, 1/1*, 1/2
  [
    cell(4, false, 0, false),
    cell(3, false, 0, false),
    cell(3, false, 0, false),
    cell(2, false, 0, false),
    cell(2, false, 0, false),
    cell(2, true, 0, false),
    cell(2, false, 0, false),
    cell(1, false, 1, false),
    cell(1, false, 1, true),
    cell(1, false, 2, false),
  ],
  // Die 2: 4/0, 3/0, 2/0, 2*/0, 2*/0, 1/0, 1*/1, 1*/1, 1*/2, 0/2
  [
    cell(4, false, 0, false),
    cell(3, false, 0, false),
    cell(2, false, 0, false),
    cell(2, true, 0, false),
    cell(2, true, 0, false),
    cell(1, false, 0, false),
    cell(1, true, 1, false),
    cell(1, true, 1, false),
    cell(1, true, 2, false),
    cell(0, false, 2, false),
  ],
  // Die 3: 3/0, 3*/0, 2/0, 2/0, 1/0*, 1/1, 1/1, 1/1*, 0/2*, 0/3
  [
    cell(3, false, 0, false),
    cell(3, true, 0, false),
    cell(2, false, 0, false),
    cell(2, false, 0, false),
    cell(1, false, 0, true),
    cell(1, false, 1, false),
    cell(1, false, 1, false),
    cell(1, false, 1, true),
    cell(0, false, 2, true),
    cell(0, false, 3, false),
  ],
  // Die 4: 3/0, 2/0, 2*/0, 1/1*, 1/1, 1/1*, 0/1*, 0/2*, 0/3, 0/3
  [
    cell(3, false, 0, false),
    cell(2, false, 0, false),
    cell(2, true, 0, false),
    cell(1, false, 1, true),
    cell(1, false, 1, false),
    cell(1, false, 1, true),
    cell(0, false, 1, true),
    cell(0, false, 2, true),
    cell(0, false, 3, false),
    cell(0, false, 3, false),
  ],
  // Die 5: 2/0, 2/0, 1/1, 1/1, 0/1, 0/1, 0/2*, 0*/2, 0/3*, 0/4
  [
    cell(2, false, 0, false),
    cell(2, false, 0, false),
    cell(1, false, 1, false),
    cell(1, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 2, true),
    cell(0, true, 2, false),
    cell(0, false, 3, true),
    cell(0, false, 4, false),
  ],
  // Die 6: 2/1, 1/1, 0/1, 0/1, 0/2, 0/2, 0/2, 0/3, 0/3, 0/4
  [
    cell(2, false, 1, false),
    cell(1, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 1, false),
    cell(0, false, 2, false),
    cell(0, false, 2, false),
    cell(0, false, 2, false),
    cell(0, false, 3, false),
    cell(0, false, 3, false),
    cell(0, false, 4, false),
  ],
];

export function scaleResidentCombatBigInt(
  combat: number | bigint,
  numerator: number | bigint,
  denominator: number | bigint,
  rounding: "up" | "down",
): bigint {
  const c = BigInt(combat);
  const den = BigInt(denominator);
  if (den <= 0n) return c;
  const num = c * BigInt(numerator);
  if (num <= 0n) return 1n;
  const scaled = rounding === "up" ? (num + den - 1n) / den : num / den;
  return scaled < 1n ? 1n : scaled;
}

export function scaleResidentCombat(
  combat: number,
  numerator: number,
  denominator: number,
  rounding: "up" | "down",
): number {
  return Number(scaleResidentCombatBigInt(combat, numerator, denominator, rounding));
}

export function computeEffectiveCreatureCombatBigInt(
  creature: Pick<
    CreatureDef,
    | "combat"
    | "growth"
    | "woundsReduceStrength"
    | "woundsIgnoredForStrength"
    | "strengthDeltaPerWound"
    | "strengthReducedByGroupStat"
  >,
  round: number | undefined,
  creatureWounds: number | undefined,
  maxGroupStat: number | bigint = 0n,
): bigint {
  let eff = BigInt(creature.combat);
  if (
    creature.growth !== undefined &&
    round !== undefined &&
    round >= creature.growth.fromRound
  ) {
    const steps = BigInt(
      Math.floor((round - creature.growth.fromRound) / Math.max(1, creature.growth.everyRounds)) + 1,
    );
    eff += steps * BigInt(creature.growth.strength);
  }
  if (creature.woundsReduceStrength === true && creatureWounds !== undefined) {
    const ignored = creature.woundsIgnoredForStrength ?? 0;
    const effectiveWounds = BigInt(Math.max(0, creatureWounds - ignored));
    const delta = BigInt(creature.strengthDeltaPerWound ?? -1);
    eff += effectiveWounds * delta;
  }
  if (eff < 0n) eff = 0n;
  if (creature.strengthReducedByGroupStat !== undefined) {
    eff -= BigInt(maxGroupStat);
    if (eff < 0n) eff = 0n;
  }
  return eff;
}

export function operativeDiffBaseColumnBigInt(diff: bigint): number {
  if (diff <= -7n) return 0;
  if (diff <= -4n) return 1;
  if (diff <= -2n) return 2;
  if (diff === -1n) return 3;
  if (diff === 0n) return 4;
  if (diff === 1n) return 5;
  if (diff <= 3n) return 6;
  if (diff <= 6n) return 7;
  if (diff <= 10n) return 8;
  return 9;
}

export function operativeDiffBaseColumn(diff: number): number {
  if (diff <= -7) return 0;
  if (diff <= -4) return 1;
  if (diff <= -2) return 2;
  if (diff === -1) return 3;
  if (diff === 0) return 4;
  if (diff === 1) return 5;
  if (diff <= 3) return 6;
  if (diff <= 6) return 7;
  if (diff <= 10) return 8;
  return 9;
}

export function clampOpcColumn(col: number): number {
  return Math.max(0, Math.min(9, Math.trunc(col)));
}

function parseOverrideOpcSide(token: string): { readonly wounds: number; readonly capture: boolean } | null {
  const capture = token.endsWith("*");
  const num = Number(capture ? token.slice(0, -1) : token);
  if (!Number.isInteger(num) || num < 0) return null;
  return { wounds: num, capture };
}

function parseOverrideOpcCell(token: string): OperativeCombatCell | null {
  const parts = token.split("/");
  if (parts.length !== 2) return null;
  const left = parseOverrideOpcSide(parts[0]!);
  const right = parseOverrideOpcSide(parts[1]!);
  if (left === null || right === null) return null;
  return {
    leftWounds: left.wounds,
    leftCapture: left.capture,
    rightWounds: right.wounds,
    rightCapture: right.capture,
  };
}

export function lookupOperativeCrt(
  colIndex: number,
  dieRoll: number,
  tableOverrides?: Partial<RuleTableMap>,
): OperativeCombatCell {
  const clampedCol = clampOpcColumn(colIndex);
  const clampedDie = Math.max(1, Math.min(6, Math.trunc(dieRoll)));
  const overrides = tableOverrides?.["operativeCrt"];
  if (overrides !== undefined) {
    const colKey = OPC_COLUMN_LABELS[clampedCol]!;
    const rawFlat = overrides[`${colKey}:${clampedDie}`];
    if (typeof rawFlat === "string") {
      const parsed = parseOverrideOpcCell(rawFlat);
      if (parsed !== null) return parsed;
    }
    const colObj = overrides[colKey];
    if (colObj !== null && typeof colObj === "object") {
      const rawNested = (colObj as Record<string, unknown>)[String(clampedDie)];
      if (typeof rawNested === "string") {
        const parsed = parseOverrideOpcCell(rawNested);
        if (parsed !== null) return parsed;
      }
    }
  }
  return OPERATIVE_CRT[clampedDie - 1]![clampedCol]!;
}

export function lookupBreakOffThresholdsBrowser(
  colIndex: number,
  tableOverrides?: Partial<RuleTableMap>,
): { readonly active: number; readonly inactive: number } {
  const clampedCol = clampOpcColumn(colIndex);
  const colKey = OPC_COLUMN_LABELS[clampedCol]!;
  let active = OPC_BREAK_ACTIVE[clampedCol]!;
  let inactive = OPC_BREAK_INACTIVE[clampedCol]!;
  const overrides = tableOverrides?.["operativeBreakOff"];
  if (overrides !== undefined) {
    const rawActive = overrides[`active:${colKey}`];
    const rawInactive = overrides[`inactive:${colKey}`];
    if (typeof rawActive === "number" && Number.isInteger(rawActive)) active = rawActive;
    if (typeof rawInactive === "number" && Number.isInteger(rawInactive)) inactive = rawInactive;
    const colObj = overrides[colKey];
    if (colObj !== null && typeof colObj === "object") {
      const rec = colObj as Record<string, unknown>;
      if (typeof rec["active"] === "number" && Number.isInteger(rec["active"])) active = rec["active"];
      if (typeof rec["inactive"] === "number" && Number.isInteger(rec["inactive"])) inactive = rec["inactive"];
    }
  }
  return { active, inactive };
}

/**
 * Applies shield reduction BEFORE firefight x2 doubling (v5 §2.4 #4).
 */
export function applyShieldAndMode(
  rawWounds: number,
  shieldReduction: number,
  mode: CombatMode,
): { readonly finalWounds: number; readonly afterShield: number; readonly explanation: string } {
  const afterShield = Math.max(0, rawWounds - Math.max(0, shieldReduction));
  const finalWounds = mode === "firefight" ? afterShield * 2 : afterShield;
  if (shieldReduction > 0 && mode === "firefight") {
    return {
      finalWounds,
      afterShield,
      explanation: `Table ${rawWounds} -> shield -${shieldReduction} = ${afterShield} -> firefight x2 = ${finalWounds}`,
    };
  }
  if (shieldReduction > 0) {
    return {
      finalWounds,
      afterShield,
      explanation: `Table ${rawWounds} -> shield -${shieldReduction} = ${afterShield}`,
    };
  }
  if (mode === "firefight") {
    return {
      finalWounds,
      afterShield,
      explanation: `Table ${rawWounds} -> firefight x2 = ${finalWounds}`,
    };
  }
  return {
    finalWounds,
    afterShield,
    explanation: `Table ${rawWounds} = ${finalWounds}`,
  };
}

// --- Squad Chart (SS-TBL-SQD, 6 tiers) ---

export interface SquadProfile {
  readonly combat: number;
  readonly endurance: number;
}

export function lookupSquadProfile(
  militaryStrength: number,
  hasLeaderStacked: boolean,
  tableOverrides?: Partial<RuleTableMap>,
  hegemonyHasElite = false,
): SquadProfile {
  const { combat, endurance } = squadProfile(Math.max(1, militaryStrength), hasLeaderStacked, tableOverrides, hegemonyHasElite);
  return { combat, endurance };
}

export {
  DETECTION_COLUMNS as DETECTION_COLUMN_LABELS,
  computeTransportEvasion as computeEvasionRating,
  evasionToColumnIndex as evasionBaseColumn,
  type DetectionOutcomeCode as DetectionOutcome,
} from "./tables/detection.js";

export const DETECTION_TABLE: readonly (readonly DetectionOutcome[])[] = DEFAULT_DETECTION_TABLE.map(row => row.map(cell => cell.outcome));

export function lookupDetectionOutcome(
  colIndex: number,
  dieRoll: number,
  effectiveBaseLevel: PdbLevel,
): DetectionOutcome {
  const clampedCol = Math.max(0, Math.min(7, Math.trunc(colIndex)));
  const clampedRow = Math.max(0, Math.min(5, Math.trunc(dieRoll) - 1));
  const raw = DETECTION_TABLE[clampedRow]![clampedCol]!;
  if (effectiveBaseLevel === 0 && (raw === "Dd" || raw === "E")) {
    return "D";
  }
  return raw;
}

export { MILITARY_CRT_COLUMNS as MILITARY_COLUMN_LABELS } from "./tables/military-crt.js";
export const MILITARY_CRT: readonly (readonly (readonly [number, number])[])[] = DEFAULT_MILITARY_CRT.map(row =>
  row.map(cell => [cell.attackerLoss, cell.defenderLoss] as const));

export function militaryOddsBaseColumn(attackerStrength: number | bigint, defenderStrength: number | bigint): number {
  if (defenderStrength <= 0) return 9;
  if (attackerStrength <= 0) return 1;
  return computeUnshiftedMilitaryColumnIndexBigInt(BigInt(attackerStrength), BigInt(defenderStrength));
}

export function clampMilitaryColumn(col: number): number {
  return Math.max(0, Math.min(10, Math.trunc(col)));
}
