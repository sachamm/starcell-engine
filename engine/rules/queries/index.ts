import { evaluateObservedCondition, resolveCharacterDefById } from "./conditions.js";
import type {
  ObservedDriftStackV2,
  ObservedOrbitBoxV2,
  ObservedSovereignV2,
  ObservedStateV2,
} from "../../core/observation.js";
import { buildOrbitalDetectionProfile, resolveOrbitalDetectionRoll } from "./orbital-detection.js";
import { computeEnvironStackingUsage } from "./stacking.js";
import { resolveProvincePossessionDurability } from "./possessions.js";
import {
  binomialAtLeastK,
  computeReshuffleAwareMissionOdds,
  exactFraction,
  hypergeometricAtLeastK,
  normalizeProvinceActiveDefenders,
  provinceLossMultiplier,
  resolveCreatureMaxGroupStat,
  type CreatureGroupStatDefender,
} from "./province-queries.js";
import {
  clampMilitaryColumnBigInt,
  computeUnshiftedMilitaryColumnIndexBigInt,
  lookupMilitaryCrtCell,
  MILITARY_CRT_COLUMNS,
  resolveDefenseBaseDamageEffect,
  type MilitaryCrtProfile,
} from "./tables/military-crt.js";
import { getBaseStat, getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { evaluateOperativeTraits } from "../../core/trait-resolve.js";
import {
  resolveEffectiveUnitTemplate,
  templateSupportsEnvironType,
  unitCanOccupySurface,
} from "../../core/unit-resolve.js";
import type {
  CharacterDef,
  Effect,
  EnvironDef,
  MissionDef,
  PlanetDef,
  PossessionDef,
  SovereignDef,
  StatKey,
  TransportDef,
  UnitTemplateDef,
  VictoryConditionAstDef,
} from "../../core/campaign.js";
import type { ObservedState, Preview, PublicCatalog } from "../../core/client.js";
import type {
  ActualController,
  CreatureId,
  EntityId,
  EnvironId,
  LoyaltyLevel,
  MissionCode,
  OperativeId,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
  PossessionId,
  Role,
  TransportId,
  UnitId,
} from "../../core/ids.js";
import type { ObservedEnviron, ObservedOperative, ObservedPlanet } from "../../core/projection/types.js";
import {
  applyShieldAndMode,
  clampMilitaryColumn,
  clampOpcColumn,
  computeActualController,
  computeEffectiveCreatureCombatBigInt,
  computeEvasionRating,
  DETECTION_COLUMN_LABELS,
  evaluateBonusDrawFormula,
  evasionBaseColumn,
  fractionToPercentage,
  isLoyaltyLocked,
  lookupBreakOffThresholdsBrowser,
  lookupDetectionOutcome,
  lookupOperativeCrt,
  lookupSearchTable,
  lookupSquadProfile,
  MILITARY_COLUMN_LABELS,
  MILITARY_CRT,
  militaryOddsBaseColumn,
  OPC_COLUMN_LABELS,
  operativeDiffBaseColumn,
  operativeDiffBaseColumnBigInt,
  resolveEffectiveMissionBonusDraws,
  resolveEffectiveMissionMinLetters,
  scaleResidentCombat,
  scaleResidentCombatBigInt,
  oppositeRole,
  makeFraction,
} from "./tables.js";
import type {
  BreakOffPreview,
  CheckBreakdown,
  ContinueMissionPreview,
  ControlChangePreview,
  DefenseFirePreview,
  DetectionOddsPreview,
  ExposurePreview,
  Fraction,
  HealingExplanation,
  ItemUsePreview,
  LossAllocationPreview,
  MilitaryCombatPreview,
  MissionEligibilityExplanation,
  MissionSummaryPreview,
  OperativeCombatRoundPreview,
  PlanetControlExplanation,
  RebellionPreview,
  ReorganizationPreview,
  RulesQuerySet,
  SearchOddsPreview,
  Term,
  VictoryExplanation,
} from "./types.js";

/**
 * Browser-safe structural profile provider map.
 * Structurally compatible with `Readonly<ProfileProviders>` from `engine/rules/contracts.ts`
 * without importing `GameState` or any authoritative server-side module.
 */
export type BrowserSafeProfileProviders = Readonly<Record<string, unknown>>;

// --- Lookup helpers over ObservedState + PublicCatalog (zero GameState) ---

function findPlanet(view: ObservedState, planetId: PlanetId): ObservedPlanet | undefined {
  return view.planets?.find((p) => p.id === planetId);
}

function findEnviron(
  view: ObservedState,
  environId: EnvironId,
): { readonly planet: ObservedPlanet; readonly environ: ObservedEnviron } | undefined {
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      if (e.id === environId) return { planet: p, environ: e };
    }
  }
  return undefined;
}

function findPlanetDef(catalog: PublicCatalog, planetId: PlanetId): PlanetDef | undefined {
  for (const s of catalog.systems) {
    for (const p of s.planets) {
      if (p.id === planetId) return p;
    }
  }
  return undefined;
}

function findEnvironDef(catalog: PublicCatalog, environId: EnvironId): EnvironDef | undefined {
  for (const s of catalog.systems) {
    for (const p of s.planets) {
      for (const e of p.environs) {
        if (e.id === environId) return e;
      }
    }
  }
  return undefined;
}

function findChar(catalog: PublicCatalog, id: OperativeId): CharacterDef | undefined {
  return resolveCharacterDefById(catalog, id);
}

function findTransport(catalog: PublicCatalog, id: TransportId): TransportDef | undefined {
  return catalog.transports.find((t) => t.id === id);
}

function findPossession(catalog: PublicCatalog, id: PossessionId): PossessionDef | undefined {
  return catalog.possessions.find((p) => p.id === id);
}

function findUnitTemplate(catalog: PublicCatalog, id: string): UnitTemplateDef | undefined {
  return catalog.units.find((u) => u.id === id);
}

function findMission(catalog: PublicCatalog, code: MissionCode, role: Role): MissionDef | undefined {
  return catalog.missions.find((m) => m.code === code && m.role === role);
}

type ObservedWithProvince = ObservedState &
  Partial<
    Pick<
      ObservedStateV2,
      | "orbits"
      | "driftStacks"
      | "sovereigns"
      | "inoperativePossessionIds"
      | "retiredSubstituteCountByRole"
      | "eliminatedOperativesByRole"
      | "hq"
    >
  > & {
    readonly province?: Partial<
      Pick<
        ObservedStateV2,
        | "orbits"
        | "driftStacks"
        | "sovereigns"
        | "inoperativePossessionIds"
        | "retiredSubstituteCountByRole"
        | "hq"
      >
    >;
  };

function getObservedOrbits(view: ObservedState): Readonly<Record<PlanetId, ObservedOrbitBoxV2>> | undefined {
  const v = view as ObservedWithProvince;
  return v.province?.orbits ?? v.orbits;
}

function getObservedDriftStacks(view: ObservedState): readonly ObservedDriftStackV2[] | undefined {
  const v = view as ObservedWithProvince;
  return v.province?.driftStacks ?? v.driftStacks;
}

function getObservedSovereigns(view: ObservedState): readonly ObservedSovereignV2[] {
  const v = view as ObservedWithProvince;
  const raw = v.province?.sovereigns ?? v.sovereigns;
  if (raw === undefined) return [];
  return Array.isArray(raw)
    ? raw
    : Object.values(raw as unknown as Record<string, ObservedSovereignV2>);
}

function getInoperativePossessionSet(view: ObservedState): ReadonlySet<PossessionId> {
  const v = view as ObservedWithProvince;
  const list = v.province?.inoperativePossessionIds ?? v.inoperativePossessionIds;
  return new Set(list ?? []);
}

function findSovereignDef(catalog: PublicCatalog, id: EntityId): SovereignDef | undefined {
  return catalog.sovereigns?.find((s) => s.id === id);
}

function findOperativeWithLocation(
  view: ObservedState,
  opId: OperativeId,
):
  | { readonly op: ObservedOperative; readonly kind: "surface"; readonly environId: EnvironId }
  | { readonly op: ObservedOperative; readonly kind: "orbit"; readonly planetId: PlanetId; readonly orbit: ObservedOrbitBoxV2 }
  | { readonly op: ObservedOperative; readonly kind: "drift"; readonly driftStack: ObservedDriftStackV2 }
  | undefined {
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      const found = e.operatives.find((o) => o.id === opId);
      if (found !== undefined) return { op: found, kind: "surface", environId: e.id };
    }
  }
  const orbits = getObservedOrbits(view);
  if (orbits !== undefined) {
    for (const [planetId, orbit] of Object.entries(orbits)) {
      const found = orbit.operatives.find((o) => o.id === opId);
      if (found !== undefined) return { op: found, kind: "orbit", planetId, orbit };
    }
  }
  for (const stack of getObservedDriftStacks(view) ?? []) {
    const found = stack.operatives.find((o) => o.id === opId);
    if (found !== undefined) return { op: found, kind: "drift", driftStack: stack };
  }
  return undefined;
}

function getAllObservedOperatives(view: ObservedState): readonly ObservedOperative[] {
  const seen = new Set<OperativeId>();
  const out: ObservedOperative[] = [];
  const push = (op: ObservedOperative) => {
    if (seen.has(op.id)) return;
    seen.add(op.id);
    out.push(op);
  };
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      for (const op of e.operatives) push(op);
    }
  }
  const orbits = getObservedOrbits(view);
  if (orbits !== undefined) {
    for (const orbit of Object.values(orbits)) {
      for (const op of orbit.operatives) push(op);
    }
  }
  for (const stack of getObservedDriftStacks(view) ?? []) {
    for (const op of stack.operatives) push(op);
  }
  return out;
}

function findOperative(view: ObservedState, opId: OperativeId): ObservedOperative | undefined {
  return findOperativeWithLocation(view, opId)?.op;
}

function maxSubsetSumAtMost(weights: readonly number[], ceiling: number): number {
  if (ceiling <= 0 || weights.length === 0) return 0;
  ceiling = Math.min(ceiling, weights.reduce((sum, w) => sum + Math.max(w, 0), 0));
  const dp = new Array<boolean>(ceiling + 1).fill(false);
  dp[0] = true;
  for (const w of weights) {
    if (w <= 0 || w > ceiling) continue;
    for (let s = ceiling; s >= w; s -= 1) {
      if (dp[s - w]) dp[s] = true;
    }
  }
  for (let s = ceiling; s >= 0; s -= 1) {
    if (dp[s]) return s;
  }
  return 0;
}

function isViewerPersonalItem(
  view: ObservedState,
  itemId: PossessionId,
): boolean {
  for (const op of getAllObservedOperatives(view)) {
    if (op.role === view.viewerRole && op.ownedPossessionIds?.includes(itemId)) {
      return true;
    }
  }
  return false;
}

function computeRebellionEnvironFp(
  planet: ObservedPlanet,
  planetDef: PlanetDef | undefined,
): Record<EnvironId, number> {
  const result: Record<EnvironId, number> = {};
  const surgedEnvId = planet.popularSurgeEnvironId;
  for (const env of planet.environs) {
    const envDef = planetDef?.environs.find((e) => e.id === env.id);
    const res = envDef?.resourceRating ?? 0;
    if (surgedEnvId !== null) {
      if (planet.controlState === "rebellion_stopped") {
        // Popular Surge on rebellion_stopped: 1x all Environs!
        result[env.id] = res;
      } else {
        // Popular Surge on hegemony_controlled: 2x surged Environ / 1x others
        result[env.id] = env.id === surgedEnvId ? res * 2 : res;
      }
    } else if (planet.controlState === "rebellion_stopped") {
      result[env.id] = 0;
    } else {
      result[env.id] = res;
    }
  }
  return result;
}

/**
 * Factory creating all 18 shared-formula preview & explanation queries (v5 §5.2).
 * Completely browser-safe: zero `GameState` imports; structurally satisfies `RulesQueryFactory`.
 */
export function createRulesQuerySet(
  _profiles: BrowserSafeProfileProviders = {},
): RulesQuerySet {
  return {
    // 1. previewDetectionOdds
    previewDetectionOdds(view, catalog, params): Preview<DetectionOddsPreview> {
      const planet = findPlanet(view, params.planetId);
      const transport = findTransport(catalog, params.transportId);
      const pilot = findChar(catalog, params.pilotId);
      if (planet === undefined || transport === undefined || pilot === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const pilotOp = findOperative(view, params.pilotId);
      const declared = params.declaredItemIds ?? [];
      const terms: Term[] = [];
      const notes: string[] = [];

      const observed = view as ObservedState & Pick<ObservedStateV2, "orbits"> & {
        readonly province?: Pick<ObservedStateV2, "orbits">;
      };
      if (catalog.ruleset.tier === "province" || observed.province !== undefined) {
        const orbit = (observed.province?.orbits ?? observed.orbits)?.[planet.id];
        const military = orbit?.military ?? planet.orbitMilitary ?? [];
        const crew = [...(orbit?.operatives ?? []), ...planet.environs.flatMap(e => e.operatives)];
        const flight = params as typeof params & { survivorIds?: readonly OperativeId[]; extraColumnShift?: number };
        const pilotView = pilotOp ?? crew.find(op => op.id === params.pilotId);
        const enemy = (pilotView?.role ?? view.viewerRole) === "insurgent" ? "hegemony" : "insurgent";
        if (military.some(entry => entry.role === enemy && entry.kind === "concealed_stack"))
          return { kind: "unknown", reason: "concealed_enemy_units" };
        const hostile = planet.actualController === enemy;
        let scannerPdbShift = 0;
        let ignorePilotNavCap = transport.ignorePilotNavCap === true;
        for (const id of new Set(declared)) {
          const def = findPossession(catalog, id);
          for (const mode of def?.modes ?? []) {
            if (mode.trigger !== "on_detection_check" && mode.trigger !== "passive") continue;
            for (const effect of mode.effects) {
              if (effect.kind === "modify_pdb_level" && effect.effectiveOnly) scannerPdbShift += effect.delta;
              if (effect.kind === "override_rule_flag" && effect.flag === "ignore_pilot_nav_maneuver_cap")
                ignorePilotNavCap = true;
            }
          }
        }
        // The main orbit stack excludes the separately projected interception stack.
        const orbitalUnits = military.flatMap(entry => {
          if (entry.kind !== "revealed_unit" || entry.role !== enemy || entry.status === "loaded_cargo") return [];
          const raw = findUnitTemplate(catalog, entry.templateId);
          const unit = raw && resolveEffectiveUnitTemplate(raw, "province");
          if (unit?.unitClass === "specialist_ambush") return [];
          return [{ unitId: entry.unitId, spaceCombat: unit?.spaceCombat ?? entry.spaceCombat ?? 0, isIntercepting: false }];
        });
        const profile = buildOrbitalDetectionProfile({
          maneuver: transport.maneuver, pilotNavigation: pilot.navigation, ignorePilotNavCap,
          pdbLevel: hostile || planet.pdbStatus === "down" ? planet.pdbLevel : null,
          pdbStatus: hostile ? planet.pdbStatus : "absent",
          alreadyDetected: pilotView?.detected === true || crew.some(op => op.detected && flight.survivorIds?.includes(op.id)),
          scannerMode: catalog.ruleset.corrections.scannerVsLevel0Mode, scannerPdbShift, orbitalUnits,
          extraColumnShift: flight.extraColumnShift ?? 0,
        });
        const counts = { U: 0, D: 0, Dd: 0, E: 0 };
        const faces = profile.skipped ? 1 : 6;
        for (let die = 1; die <= faces; die++) {
          counts[resolveOrbitalDetectionRoll(profile, die, catalog.ruleset.tableOverrides).outcome]++;
        }
        const probability = makeFraction(counts.U, faces);
        return { kind: "exact", value: {
          breakdown: {
            title: "Detection Check", baseLabel: `Evasion ${profile.baseEvasion}`, terms: [...profile.shifts],
            finalColumnOrTarget: profile.skipped ? "Undetected (No Roll)" : profile.finalColumnKey,
            probability, percentage: fractionToPercentage(probability), notes: profile.skipReason ? [profile.skipReason] : [],
          },
          outcomes: { U: probability, D: makeFraction(counts.D, faces),
            Dd: makeFraction(counts.Dd, faces), E: makeFraction(counts.E, faces) },
        } };
      }

      let effectiveBaseLevel: PdbLevel = planet.pdbLevel;
      let scannerShiftRight2 = false;
      for (const itemId of declared) {
        const def = findPossession(catalog, itemId);
        if (def === undefined) continue;
        const isPersonal = isViewerPersonalItem(view, itemId);
        for (const mode of def.modes) {
          if (mode.trigger !== "on_detection_check" && mode.trigger !== "passive") continue;
          for (const eff of mode.effects) {
            if (eff.kind === "modify_pdb_level" && eff.effectiveOnly === true) {
              if (
                planet.pdbLevel === 0 &&
                catalog.ruleset.corrections.scannerVsLevel0Mode === "shift_right_2"
              ) {
                scannerShiftRight2 = true;
                terms.push({
                  label: `${def.name} (scanner shift)`,
                  delta: "+2 cols",
                  sourceId: itemId,
                  privateToViewer: isPersonal,
                });
              } else if (
                planet.pdbLevel === 0 &&
                catalog.ruleset.corrections.scannerVsLevel0Mode === "faq_down"
              ) {
                if (isPersonal) notes.push("Only you can see this");
                const breakdown: CheckBreakdown = {
                  title: "Detection Check",
                  baseLabel: "Effective Level 0 -> Down",
                  terms: [
                    {
                      label: `${def.name} (neutralizes Level 0 base)`,
                      delta: "No check",
                      sourceId: itemId,
                      privateToViewer: isPersonal,
                    },
                  ],
                  finalColumnOrTarget: "Undetected (No Roll)",
                  probability: { numerator: 1, denominator: 1 },
                  percentage: 100,
                  notes,
                };
                return {
                  kind: "exact",
                  value: {
                    breakdown,
                    outcomes: {
                      U: { numerator: 1, denominator: 1 },
                      D: { numerator: 0, denominator: 1 },
                      Dd: { numerator: 0, denominator: 1 },
                      E: { numerator: 0, denominator: 1 },
                    },
                  },
                };
              } else {
                effectiveBaseLevel = Math.max(0, effectiveBaseLevel + eff.delta) as PdbLevel;
                terms.push({
                  label: `${def.name} (effective base level)`,
                  delta: eff.delta,
                  sourceId: itemId,
                  privateToViewer: isPersonal,
                });
              }
              if (isPersonal) notes.push("Only you can see this");
            }
          }
        }
      }

      const evasion = computeEvasionRating(
        transport.maneuver,
        pilot.navigation,
        transport.ignorePilotNavCap === true,
      );
      const baseCol = evasionBaseColumn(evasion);
      let col = baseCol;
      if (effectiveBaseLevel === 2) {
        col -= 2;
        terms.push({ label: "Level 2 Defense Base", delta: -2 });
      }
      if (pilotOp?.detected === true) {
        col -= 1;
        terms.push({ label: "Already Detected", delta: -1 });
      }
      if (scannerShiftRight2) {
        col += 2;
      }
      col = Math.max(0, Math.min(7, col));

      const counts: Record<"U" | "D" | "Dd" | "E", number> = { U: 0, D: 0, Dd: 0, E: 0 };
      for (let d = 1; d <= 6; d += 1) {
        const res = lookupDetectionOutcome(col, d, effectiveBaseLevel);
        counts[res] += 1;
      }

      const uFrac = makeFraction(counts.U, 6);
      const breakdown: CheckBreakdown = {
        title: "Detection Check",
        baseLabel: `Evasion ${evasion} (Col ${DETECTION_COLUMN_LABELS[baseCol] ?? "0"})`,
        terms,
        finalColumnOrTarget: DETECTION_COLUMN_LABELS[col] ?? "0",
        probability: uFrac,
        percentage: fractionToPercentage(uFrac),
        notes,
      };

      return {
        kind: "exact",
        value: {
          breakdown,
          outcomes: {
            U: uFrac,
            D: makeFraction(counts.D, 6),
            Dd: makeFraction(counts.Dd, 6),
            E: makeFraction(counts.E, 6),
          },
        },
      };
    },

    // 2. previewDefenseFire
    previewDefenseFire(view, catalog, params): Preview<DefenseFirePreview> {
      const planet = findPlanet(view, params.planetId);
      if (planet === undefined || planet.pdbStatus !== "up" || planet.pdbLevel === 0) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const col = planet.pdbLevel === 2 ? 7 : 5; // 3-1 for Level 2, 1-1 for Level 1
      const crtProfile: MilitaryCrtProfile =
        catalog.ruleset.tier === "province" ? "province_strict" : "legacy";
      let minLoss = Number.POSITIVE_INFINITY;
      let maxLoss = 0;
      let downCount = 0;
      let dropCount = 0;

      for (let d = 1; d <= 6; d += 1) {
        const cell = lookupMilitaryCrtCell(col, d, catalog.ruleset.tableOverrides, crtProfile);
        if (cell.defenderLoss < minLoss) minLoss = cell.defenderLoss;
        if (cell.defenderLoss > maxLoss) maxLoss = cell.defenderLoss;
        const dmgEffect = resolveDefenseBaseDamageEffect(
          cell.attackerLoss,
          catalog.ruleset.tableOverrides,
        );
        if (dmgEffect === "flip_down" || dmgEffect === "flip_down_and_reduce") downCount += 1;
        if (dmgEffect === "flip_down_and_reduce") dropCount += 1;
      }

      const breakdown: CheckBreakdown = {
        title: "Defense Base Fire",
        baseLabel: `Level ${planet.pdbLevel} Base (${MILITARY_COLUMN_LABELS[col] ?? "1-1"})`,
        terms: [],
        finalColumnOrTarget: MILITARY_COLUMN_LABELS[col] ?? "1-1",
        notes: ["Two-way fire: return fire of 2 flips base Down; 3+ flips Down and reduces level by 1."],
      };

      return {
        kind: "exact",
        value: {
          breakdown,
          expectedUnitLossRange: [minLoss === Number.POSITIVE_INFINITY ? 0 : minLoss, maxLoss],
          baseDownProbability: makeFraction(downCount, 6),
          baseLevelDropProbability: makeFraction(dropCount, 6),
        },
      };
    },

    // 3. previewSearchOdds
    previewSearchOdds(view, catalog, params): Preview<SearchOddsPreview> {
      const loc = findEnviron(view, params.environId);
      const envDef = findEnvironDef(catalog, params.environId);
      if (loc === undefined || envDef === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const { environ, planet } = loc;
      const isProvince = catalog.ruleset.tier === "province";
      const searchingRole: Role =
        view.turnContext !== undefined ? oppositeRole(view.turnContext.activeTurnRole) : "hegemony";
      const hidingRole = oppositeRole(searchingRole);
      const inoperativeSet = getInoperativePossessionSet(view);

      const terms: Term[] = [];
      const notes: string[] = [];
      let hasConcealedMilitary = false;
      let publicBaseSearchStrength = 0;
      let minSearchVal = 0;
      let maxSearchVal = 0;
      let leaderBonus = 0;
      let searcherBonusDelta = params.searcherBonusDelta ?? 0;

      const resolveUnit = (templateId: string) => {
        const tmpl = findUnitTemplate(catalog, templateId);
        if (tmpl === undefined) return undefined;
        return isProvince ? resolveEffectiveUnitTemplate(tmpl, "province") : tmpl;
      };

      if (params.searchType === "military") {
        let revealedOrdinaryCount = 0;
        let revealedOrdinarySum = 0;
        let revealedSpecialistSum = 0;
        let concealedCount = 0;
        for (const entry of environ.military) {
          if (entry.role !== searchingRole) continue;
          if (entry.kind === "revealed_unit") {
            const tmpl = resolveUnit(entry.templateId);
            const effCombat = isProvince ? (tmpl?.environCombat ?? entry.environCombat) : entry.environCombat;
            if (isProvince && tmpl?.unitClass === "specialist_ambush") {
              revealedSpecialistSum += effCombat;
            } else {
              if (!isProvince || effCombat > 0) {
                revealedOrdinaryCount += 1;
                revealedOrdinarySum += effCombat;
              }
            }
          } else {
            hasConcealedMilitary = true;
            concealedCount += entry.count;
          }
        }
        // RC3-P2-1: Include military search leader's leadership rating to match search.ts resolution
        if (params.leaderId !== undefined && params.leaderId !== null) {
          const leaderOp = environ.operatives.find(
            (o) =>
              o.id === params.leaderId &&
              o.role === searchingRole &&
              (o.lane === "mission_stack" || o.lane === "military_stack") &&
              !o.disabledThisPhase,
          );
          const leaderChar = findChar(catalog, params.leaderId);
          if (leaderOp !== undefined && leaderChar !== undefined && leaderChar.leadership >= 1) {
            leaderBonus = leaderOp.statModifiers !== undefined
              ? getEffectiveOperativeStat(
                  { wounds: leaderOp.wounds, activeModifiers: leaderOp.statModifiers },
                  leaderChar,
                  "leadership",
                )
              : leaderChar.leadership;
            terms.push({
              label: `Leader: ${leaderChar.name}`,
              delta: `+${leaderBonus}`,
              sourceId: leaderChar.id,
            });
          }
        }

        if (!hasConcealedMilitary) {
          const milVal =
            isProvince && revealedOrdinaryCount === 0
              ? revealedSpecialistSum
              : revealedOrdinarySum;
          publicBaseSearchStrength = milVal + leaderBonus;
          minSearchVal = publicBaseSearchStrength;
          maxSearchVal = publicBaseSearchStrength;
        } else if (isProvince) {
          const candidates = catalog.units
            .map((t) => resolveEffectiveUnitTemplate(t, "province"))
            .filter(
              (t) =>
                t.role === searchingRole &&
                t.availableTiers.includes("province") &&
                unitCanOccupySurface(t),
            );
          const ordinaryCandidates = candidates.filter(
            (t) => t.unitClass !== "specialist_ambush" && t.environCombat > 0,
          );
          const canConcealedBeSpecialist = candidates.some(
            (t) => t.unitClass === "specialist_ambush",
          );
          const minOrdinary =
            ordinaryCandidates.length > 0
              ? Math.min(...ordinaryCandidates.map((t) => t.environCombat))
              : 1;
          const maxOrdinary =
            ordinaryCandidates.length > 0
              ? Math.max(...ordinaryCandidates.map((t) => t.environCombat))
              : 3;

          if (revealedOrdinaryCount > 0) {
            // Revealed ordinary + concealed specialist contributes 0 extra; concealed ordinary adds min..max
            minSearchVal =
              revealedOrdinarySum +
              (canConcealedBeSpecialist ? 0 : concealedCount * minOrdinary) +
              leaderBonus;
            maxSearchVal = revealedOrdinarySum + concealedCount * maxOrdinary + leaderBonus;
          } else {
            const minUnit = canConcealedBeSpecialist ? Math.min(1, minOrdinary) : minOrdinary;
            minSearchVal = revealedSpecialistSum + concealedCount * minUnit + leaderBonus;
            maxSearchVal =
              ordinaryCandidates.length > 0
                ? Math.max(
                    revealedSpecialistSum + concealedCount,
                    concealedCount * maxOrdinary,
                  ) + leaderBonus
                : revealedSpecialistSum + concealedCount + leaderBonus;
          }
          publicBaseSearchStrength = minSearchVal;
        } else {
          minSearchVal = revealedOrdinarySum + concealedCount + leaderBonus;
          maxSearchVal = revealedOrdinarySum + concealedCount * 3 + leaderBonus;
          publicBaseSearchStrength = minSearchVal;
        }
      } else {
        // RC3-P2-1: Never return fabricated 0% exact odds when operative searcher inputs are missing
        if (params.searcherIds.length === 0) {
          return { kind: "unknown", reason: "not_applicable" };
        }
        const searcherCondCtx = {
          role: searchingRole,
          location: { kind: "environ" as const, environId: params.environId },
          environType: envDef.environType,
          controlState: planet.controlState,
          actualController: planet.actualController,
          loyalty: planet.loyalty,
        };
        const searcherItemIds = new Set<string>();
        for (const id of params.searcherIds) {
          const op = environ.operatives.find((o) => o.id === id);
          const c = findChar(catalog, id);
          if (op !== undefined) {
            for (const pid of op.ownedPossessionIds ?? []) searcherItemIds.add(pid);
          }
          if (c !== undefined) {
            publicBaseSearchStrength +=
              op?.statModifiers !== undefined
                ? getEffectiveOperativeStat(
                    { wounds: op.wounds, activeModifiers: op.statModifiers },
                    c,
                    "intelligence",
                    { searcherKind: "operative" },
                  )
                : c.intelligence;
          }
        }
        if (isProvince && params.declaredSearcherItemIds !== undefined) {
          for (const itemId of new Set(params.declaredSearcherItemIds)) {
            if (inoperativeSet.has(itemId)) continue;
            if (view.viewerRole !== searchingRole || !searcherItemIds.has(itemId)) continue;
            const def = findPossession(catalog, itemId);
            if (def === undefined) continue;
            const isPersonal = isViewerPersonalItem(view, itemId);
            for (const mode of def.modes) {
              if (mode.trigger !== "on_search_attempt" && mode.trigger !== "passive") continue;
              if (mode.when !== undefined) {
                const ok = evaluateObservedCondition(mode.when, searcherCondCtx);
                if (ok !== true) continue;
              }
              let matched = false;
              for (const eff of mode.effects) {
                if (eff.kind !== "modify_stat") continue;
                if (eff.searcherKinds !== undefined && !eff.searcherKinds.includes("operative")) continue;
                if (eff.stat === "intelligence" || eff.stat === "search") {
                  searcherBonusDelta += eff.delta;
                  matched = true;
                  terms.push({
                    label: def.name,
                    delta: eff.delta,
                    sourceId: itemId,
                    privateToViewer: isPersonal,
                  });
                  if (isPersonal) notes.push("Only you can see this");
                }
              }
              if (matched) break;
            }
          }
        }
        minSearchVal = publicBaseSearchStrength + searcherBonusDelta;
        maxSearchVal = minSearchVal;
      }

      if (params.searchType === "military" && searcherBonusDelta !== 0) {
        minSearchVal += searcherBonusDelta;
        maxSearchVal += searcherBonusDelta;
        terms.push({ label: "Searcher bonus", delta: searcherBonusDelta });
      }

      const allHidingOps = environ.operatives.filter(
        (o) => o.role === hidingRole && o.lane === "mission_stack",
      );
      let hidingOps = allHidingOps;
      if (params.targetGroupId !== undefined && params.targetGroupId !== null) {
        const targetGroup = environ.missionGroups.find((g) => g.id === params.targetGroupId);
        if (targetGroup === undefined || targetGroup.memberIds === null) {
          return { kind: "unknown", reason: "unrevealed_target_state" };
        }
        hidingOps = allHidingOps.filter((o) => targetGroup.memberIds!.includes(o.id));
      }
      const hidingItemOwnerMap = new Map<string, OperativeId>();
      for (const op of hidingOps) {
        if (op.ownedPossessionIds !== null) {
          for (const pid of op.ownedPossessionIds) {
            hidingItemOwnerMap.set(pid, op.id);
          }
        }
      }
      const hidingCondCtx = {
        role: hidingRole,
        location: { kind: "environ" as const, environId: params.environId },
        environType: envDef.environType,
        controlState: planet.controlState,
        actualController: planet.actualController,
        loyalty: planet.loyalty,
      };

      const declaredIntBonusByOp = new Map<OperativeId, number>();
      let hidingBonus = 0;
      for (const itemId of new Set(params.declaredItemIds ?? [])) {
        if (inoperativeSet.has(itemId)) continue;
        // FS3-P2-1: Only apply hiding bonuses for items owned by the targeted hiding operatives (never searching-side or unrelated items!)
        const ownerId = hidingItemOwnerMap.get(itemId);
        if (view.viewerRole !== hidingRole || ownerId === undefined) {
          continue;
        }
        const ownerOp = hidingOps.find((o) => o.id === ownerId);
        const def = findPossession(catalog, itemId);
        if (def === undefined) continue;
        const isPersonal = isViewerPersonalItem(view, itemId);
        for (const mode of def.modes) {
          if (mode.trigger !== "on_search_attempt" && mode.trigger !== "passive") continue;
          if (mode.when !== undefined) {
            const ok = evaluateObservedCondition(mode.when, hidingCondCtx);
            if (ok !== true) continue;
          }
          let appliedMode = false;
          for (const eff of mode.effects) {
            if (eff.kind !== "modify_stat") continue;
            if (eff.searcherKinds !== undefined && !eff.searcherKinds.includes(params.searchType)) {
              continue;
            }
            if (eff.stat === "hiding") {
              hidingBonus += eff.delta;
              appliedMode = true;
              terms.push({
                label: def.name,
                delta: eff.delta,
                sourceId: itemId,
                privateToViewer: isPersonal,
              });
              if (isPersonal) notes.push("Only you can see this");
            } else if (eff.stat === "intelligence") {
              const alreadyApplied =
                ownerOp?.statModifiers?.some(
                  (m) => m.stat === "intelligence" && m.ownedPossessionId === itemId,
                ) === true;
              if (!alreadyApplied) {
                declaredIntBonusByOp.set(
                  ownerId,
                  (declaredIntBonusByOp.get(ownerId) ?? 0) + eff.delta,
                );
                appliedMode = true;
                terms.push({
                  label: def.name,
                  delta: eff.delta,
                  sourceId: itemId,
                  privateToViewer: isPersonal,
                });
                if (isPersonal) notes.push("Only you can see this");
              }
            }
          }
          if (appliedMode) break;
        }
      }

      let maxInt = 0;
      for (const op of hidingOps) {
        const c = findChar(catalog, op.id);
        if (c === undefined) continue;
        const baseEffInt =
          op.statModifiers !== undefined
            ? getEffectiveOperativeStat(
                { wounds: op.wounds, activeModifiers: op.statModifiers },
                c,
                "intelligence",
                { searcherKind: params.searchType },
              )
            : c.intelligence;
        const totalInt = Math.max(0, baseEffInt + (declaredIntBonusByOp.get(op.id) ?? 0));
        if (totalInt > maxInt) maxInt = totalInt;
      }

      if (isProvince && hidingOps.length > 0) {
        const traitHiding = evaluateOperativeTraits({
          ...hidingCondCtx,
          tier: "province",
          trigger: "on_search_attempt",
          stat: "hiding",
          searcherKind: params.searchType,
          multipleSearchers: params.searchType === "operative" && params.searcherIds.length > 1,
          participants: hidingOps.map((op) => {
            const c = findChar(catalog, op.id);
            return {
              id: op.id,
              ...(c?.traits !== undefined ? { traits: c.traits } : {}),
              ...(op.statModifiers !== undefined ? { activeModifiers: op.statModifiers } : {}),
            };
          }),
        });
        if (traitHiding.delta !== 0) {
          hidingBonus += traitHiding.delta;
          terms.push({ label: "Operative hiding trait", delta: traitHiding.delta });
        }
      }

      const hidingValue = maxInt + envDef.size - hidingOps.length + hidingBonus;
      const buildSearchPreview = (sv: number, labelSuffix = ""): SearchOddsPreview => {
        const lookup = lookupSearchTable(sv, hidingValue, catalog.ruleset.tableOverrides);
        return {
          breakdown: {
            title: `${params.searchType === "military" ? "Military" : "Operative"} Search`,
            baseLabel: `Search ${sv}${labelSuffix} vs Hiding ${hidingValue}`,
            terms,
            finalColumnOrTarget:
              lookup.cell === null
                ? "Impossible (-)"
                : lookup.cell === "found"
                  ? "Automatic Found"
                  : `Roll <= ${lookup.cell}`,
            probability: lookup.foundProbability,
            percentage: fractionToPercentage(lookup.foundProbability),
            notes,
          },
          foundProbability: lookup.foundProbability,
          consumesRng: lookup.consumesRng,
          publicBaseSearchStrength,
          searcherBonusDelta,
        };
      };

      if (hasConcealedMilitary) {
        const compareFrac = (a: Fraction, b: Fraction): number => {
          const lhs = BigInt(a.numerator) * BigInt(b.denominator);
          const rhs = BigInt(b.numerator) * BigInt(a.denominator);
          return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
        };
        let lowerVal = minSearchVal;
        let upperVal = minSearchVal;
        let lowerPreview = buildSearchPreview(minSearchVal);
        let upperPreview = lowerPreview;
        for (let sv = minSearchVal + 1; sv <= maxSearchVal; sv += 1) {
          const candidate = buildSearchPreview(sv);
          if (compareFrac(candidate.foundProbability, lowerPreview.foundProbability) < 0) {
            lowerVal = sv;
            lowerPreview = candidate;
          }
          if (compareFrac(candidate.foundProbability, upperPreview.foundProbability) > 0) {
            upperVal = sv;
            upperPreview = candidate;
          }
        }
        return {
          kind: "bounded",
          lower: buildSearchPreview(lowerVal),
          upper: buildSearchPreview(upperVal, " (upper)"),
        };
      }

      return { kind: "exact", value: buildSearchPreview(minSearchVal) };
    },

    // 4. previewExposure
    previewExposure(view, _catalog, params): Preview<ExposurePreview> {
      const dest = findEnviron(view, params.destinationEnvironId);
      if (dest === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const { environ } = dest;
      const moverOps = params.operativeIds
        .map((id) => findOperative(view, id))
        .filter((o): o is ObservedOperative => o !== undefined);
      const role = moverOps[0]?.role ?? view.viewerRole;
      const anyMoverDetected = moverOps.some((o) => o.detected);
      const destHasDetectedFriendly = environ.operatives.some(
        (o) => o.role === role && o.lane === "mission_stack" && o.detected,
      );

      // Foot move on same planet clears detected unless joining already-detected friendly mission_stack
      const samePlanet = moverOps.every((op) => {
        if (op.environId === null) return false;
        const src = findEnviron(view, op.environId);
        return src !== undefined && src.planet.id === dest.planet.id;
      });
      const clearsDetected = !params.viaTransport && samePlanet && anyMoverDetected && !destHasDetectedFriendly;
      const contagionRisk =
        destHasDetectedFriendly || (anyMoverDetected && !clearsDetected && environ.operatives.some((o) => o.role === role && o.lane === "mission_stack" && !o.detected));
      const becomesDetected = destHasDetectedFriendly || (anyMoverDetected && !clearsDetected);
      const reactionEligible = becomesDetected || environ.reactionStatus === "available";
      const notes: string[] = [];
      if (clearsDetected) notes.push("Foot movement on same planet clears Detected status.");
      if (contagionRisk) notes.push("Environ-wide contagion: all friendly mission-stack operatives here share Detected status.");

      return {
        kind: "exact",
        value: {
          becomesDetected,
          clearsDetected,
          contagionRisk,
          reactionEligible,
          notes,
        },
      };
    },

    // 5. previewMilitaryCombat
    previewMilitaryCombat(view, catalog, params): Preview<MilitaryCombatPreview> {
      const loc = findEnviron(view, params.environId);
      const envDef = findEnvironDef(catalog, params.environId);
      if (loc === undefined || envDef === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const { environ, planet } = loc;
      const isProvince = catalog.ruleset.tier === "province";
      const crtProfile: MilitaryCrtProfile = isProvince ? "province_strict" : "legacy";
      const defenderRole = oppositeRole(params.attackerRole);
      const determinedAssault =
        isProvince &&
        (params as { readonly determinedAssault?: boolean }).determinedAssault === true;
      const largeBattle =
        isProvince && catalog.ruleset.variantFlags.largeBattleCasualtyScaling === true;

      // Shared specialist-participation helper for both revealed and concealed stacks
      const analyzeSide = (role: Role) => {
        let revealedOrdinaryCount = 0;
        let revealedOrdinaryStrBig = 0n;
        let revealedSpecialistCount = 0;
        let revealedSpecialistStrBig = 0n;
        let revealedHasElite = false;
        let revealedInsHasAffinity = false;
        let concealedCount = 0;

        for (const entry of environ.military) {
          if (entry.role !== role) continue;
          if (entry.kind === "revealed_unit") {
            const rawTpl = findUnitTemplate(catalog, entry.templateId);
            const effTpl =
              rawTpl !== undefined
                ? isProvince
                  ? resolveEffectiveUnitTemplate(rawTpl, "province")
                  : rawTpl
                : undefined;
            const effCombat = isProvince
              ? (effTpl?.environCombat ?? entry.environCombat)
              : entry.environCombat;
            if (role === "insurgent") {
              const aff = entry.environAffinity ?? effTpl?.environAffinity;
              if (aff === envDef.environType) {
                revealedInsHasAffinity = true;
              }
            }
            if (isProvince && effTpl?.unitClass === "specialist_ambush") {
              revealedSpecialistCount += 1;
              revealedSpecialistStrBig += BigInt(Math.max(0, effCombat));
            } else if (!isProvince || effCombat > 0) {
              revealedOrdinaryCount += 1;
              revealedOrdinaryStrBig += BigInt(Math.max(0, effCombat));
              if (isProvince && role === "hegemony" && effTpl?.unitClass === "elite") {
                revealedHasElite = true;
              }
            }
          } else {
            concealedCount += entry.count;
          }
        }

        let minStrBig: bigint;
        let maxStrBig: bigint;
        let canConcealedBeElite = false;
        let canConcealedHaveAffinity = false;
        const canAttack = isProvince
          ? revealedOrdinaryCount > 0 || concealedCount > 0
          : revealedOrdinaryCount + concealedCount > 0;

        if (concealedCount === 0) {
          if (isProvince) {
            const str = revealedOrdinaryCount > 0 ? revealedOrdinaryStrBig : revealedSpecialistStrBig;
            minStrBig = str;
            maxStrBig = str;
          } else {
            minStrBig = revealedOrdinaryStrBig;
            maxStrBig = revealedOrdinaryStrBig;
          }
        } else if (isProvince) {
          const candidates = catalog.units
            .map((t) => resolveEffectiveUnitTemplate(t, "province"))
            .filter(
              (t) =>
                t.role === role &&
                t.availableTiers.includes("province") &&
                unitCanOccupySurface(t),
            );
          const ordinaryCandidates = candidates.filter(
            (t) => t.unitClass !== "specialist_ambush" && t.environCombat > 0,
          );
          const canConcealedBeSpecialist = candidates.some(
            (t) => t.unitClass === "specialist_ambush",
          );
          canConcealedBeElite =
            role === "hegemony" &&
            candidates.some((t) => t.unitClass === "elite" && t.hiddenStrength !== false);
          canConcealedHaveAffinity =
            role === "insurgent" &&
            candidates.some(
              (t) =>
                templateSupportsEnvironType(t, envDef.environType) &&
                (t.environAffinity === envDef.environType ||
                  t.purchasableEnvironTypes?.includes(envDef.environType) === true),
            );
          const minOrdinary =
            ordinaryCandidates.length > 0
              ? Math.min(...ordinaryCandidates.map((t) => t.environCombat))
              : 1;
          const maxOrdinary =
            ordinaryCandidates.length > 0
              ? Math.max(...ordinaryCandidates.map((t) => t.environCombat))
              : 3;

          if (revealedOrdinaryCount > 0) {
            minStrBig = canConcealedBeSpecialist
              ? revealedOrdinaryStrBig
              : revealedOrdinaryStrBig + BigInt(concealedCount) * BigInt(minOrdinary);
            maxStrBig = revealedOrdinaryStrBig + BigInt(concealedCount) * BigInt(maxOrdinary);
          } else {
            const minUnit = canConcealedBeSpecialist ? Math.min(1, minOrdinary) : minOrdinary;
            minStrBig =
              revealedSpecialistStrBig + BigInt(concealedCount) * BigInt(minUnit);
            maxStrBig =
              ordinaryCandidates.length > 0
                ? BigInt(concealedCount) * BigInt(maxOrdinary)
                : revealedSpecialistStrBig + BigInt(concealedCount);
          }
        } else {
          minStrBig = revealedOrdinaryStrBig + BigInt(concealedCount);
          maxStrBig = revealedOrdinaryStrBig + BigInt(concealedCount) * 3n;
        }

        return {
          concealedCount,
          minStrBig,
          maxStrBig,
          revealedHasElite,
          canConcealedBeElite,
          revealedInsHasAffinity,
          canConcealedHaveAffinity,
          canAttack,
        };
      };

      const attSide = analyzeSide(params.attackerRole);
      const defSide = analyzeSide(defenderRole);
      const concealed = attSide.concealedCount > 0 || defSide.concealedCount > 0;

      if (
        attSide.maxStrBig <= 0n ||
        defSide.maxStrBig <= 0n ||
        (isProvince && (!attSide.canAttack || (!concealed && (attSide.minStrBig <= 0n || defSide.minStrBig <= 0n))))
      ) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const resolveLeaderBigInt = (
        leaderId: OperativeId | null | undefined,
        combatSide: "attacker" | "defender",
      ): bigint => {
        if (leaderId === undefined || leaderId === null) return 0n;
        if (!isProvince) {
          return BigInt(findChar(catalog, leaderId)?.leadership ?? 0);
        }
        const sovDef = catalog.sovereigns?.find((s) => s.id === leaderId);
        if (sovDef !== undefined) {
          return BigInt(Math.max(0, sovDef.groundLeadership ?? 0));
        }
        const charDef = findChar(catalog, leaderId);
        if (charDef === undefined) return 0n;
        const base = charDef.groundLeadership ?? charDef.leadership;
        const hasRoyal =
          charDef.royalHomePlanetIds?.includes(planet.id) === true;
        const royaltyBonus = hasRoyal && base > 0 ? 1 : 0;
        const op = findOperative(view, leaderId);
        let modDeltaBig = 0n;
        if (op?.statModifiers !== undefined) {
          for (const mod of op.statModifiers) {
            if (mod.stat !== "leadership") continue;
            if (
              mod.combatSide !== undefined &&
              mod.combatSide !== "any" &&
              mod.combatSide !== combatSide
            ) {
              continue;
            }
            modDeltaBig += BigInt(mod.delta);
          }
        }
        const total = BigInt(base) + BigInt(royaltyBonus) + modDeltaBig;
        return total > 0n ? total : 0n;
      };

      const attLeaderBig = resolveLeaderBigInt(params.attackerLeaderId, "attacker");
      const defLeaderBig = resolveLeaderBigInt(params.defenderLeaderId, "defender");
      const leaderDiffBig = attLeaderBig - defLeaderBig;
      const hegHasLeader =
        (params.attackerRole === "hegemony" &&
          params.attackerLeaderId !== undefined &&
          params.attackerLeaderId !== null) ||
        (defenderRole === "hegemony" &&
          params.defenderLeaderId !== undefined &&
          params.defenderLeaderId !== null);
      const insHasLeader =
        (params.attackerRole === "insurgent" &&
          params.attackerLeaderId !== undefined &&
          params.attackerLeaderId !== null) ||
        (defenderRole === "insurgent" &&
          params.defenderLeaderId !== undefined &&
          params.defenderLeaderId !== null);

      const insSide = params.attackerRole === "insurgent" ? attSide : defSide;
      const hegSide = params.attackerRole === "hegemony" ? attSide : defSide;
      const insHasAffinity = insSide.revealedInsHasAffinity;
      const hegHasElite = isProvince && hegSide.revealedHasElite;

      const hasAttachedSovereignInEnviron = (): boolean => {
        if (!isProvince) return false;
        const sovs = (
          view as {
            readonly sovereigns?: Readonly<
              Record<
                string,
                {
                  readonly status?: string;
                  readonly activated?: boolean;
                  readonly location?:
                    | { readonly kind: "environ"; readonly environId: EnvironId }
                    | { readonly kind: "orbit"; readonly planetId: PlanetId };
                  readonly environId?: EnvironId | null;
                  readonly currentMilitaryUnitId?: UnitId | null;
                  readonly attachedMilitaryUnitId?: UnitId | null;
                }
              >
            >;
          }
        ).sovereigns;
        if (sovs === undefined) return false;
        return Object.values(sovs).some((s) => {
          const isSummoned = s.status === "summoned" || s.activated === true;
          const atEnv =
            (s.location?.kind === "environ" && s.location.environId === params.environId) ||
            s.environId === params.environId;
          const attached =
            (s.currentMilitaryUnitId !== undefined && s.currentMilitaryUnitId !== null) ||
            (s.attachedMilitaryUnitId !== undefined && s.attachedMilitaryUnitId !== null);
          return isSummoned && atEnv && attached;
        });
      };
      const postEliminationSquadRisk =
        environ.operatives.some((o) => o.lane === "military_stack") ||
        hasAttachedSovereignInEnviron();

      const computeShiftBig = (useInsAffinity: boolean, useHegElite: boolean): bigint => {
        let shiftBig = leaderDiffBig;
        const insDir = params.attackerRole === "insurgent" ? 1n : -1n;
        if (useInsAffinity) {
          shiftBig += insDir;
        }
        if (envDef.actionSection === "special" && !hegHasLeader && !useHegElite) {
          shiftBig += insDir;
        }
        if (params.isRebellionCombat === true && !insHasLeader) {
          shiftBig += 1n;
        }
        if (determinedAssault) {
          shiftBig -= 2n;
        }
        return shiftBig;
      };

      const buildPreviewFor = (
        attStrBig: bigint,
        defStrBig: bigint,
        useInsAffinity: boolean,
        useHegElite: boolean,
        overrideRanges?: {
          readonly attackerLossRange: readonly [number, number];
          readonly defenderLossRange: readonly [number, number];
        },
      ): MilitaryCombatPreview => {
        const baseCol = computeUnshiftedMilitaryColumnIndexBigInt(attStrBig, defStrBig);
        const terms: Term[] = [];
        if (leaderDiffBig !== 0n) {
          terms.push({ label: "Leadership Differential", delta: Number(leaderDiffBig) });
        }
        if (useInsAffinity) {
          const d = params.attackerRole === "insurgent" ? 1 : -1;
          terms.push({ label: "Insurgent Environ Affinity", delta: d });
        }
        if (envDef.actionSection === "special" && !hegHasLeader && !useHegElite) {
          const d = params.attackerRole === "insurgent" ? 1 : -1;
          terms.push({ label: "Special Environ (No Hegemony Leader)", delta: d });
        }
        if (params.isRebellionCombat === true && !insHasLeader) {
          terms.push({ label: "Immediate Rebellion Combat (No Leader)", delta: 1 });
        }
        if (determinedAssault) {
          terms.push({ label: "Determined Assault", delta: -2 });
        }

        const shiftBig = computeShiftBig(useInsAffinity, useHegElite);
        const finalCol = clampMilitaryColumnBigInt(BigInt(baseCol) + shiftBig);
        const multiplier = isProvince
          ? provinceLossMultiplier(attStrBig + defStrBig, largeBattle, determinedAssault)
          : 1;

        let attLossMin = Number.POSITIVE_INFINITY;
        let attLossMax = 0;
        let defLossMin = Number.POSITIVE_INFINITY;
        let defLossMax = 0;
        for (let d = 1; d <= 6; d += 1) {
          const cell = lookupMilitaryCrtCell(
            finalCol,
            d,
            catalog.ruleset.tableOverrides,
            crtProfile,
          );
          const al = cell.attackerLoss * multiplier;
          const dl = cell.defenderLoss * multiplier;
          if (al < attLossMin) attLossMin = al;
          if (al > attLossMax) attLossMax = al;
          if (dl < defLossMin) defLossMin = dl;
          if (dl > defLossMax) defLossMax = dl;
        }
        return {
          breakdown: {
            title: "Military Combat",
            baseLabel: `${attStrBig} vs ${defStrBig} (${MILITARY_COLUMN_LABELS[baseCol] ?? "1-1"})`,
            terms,
            finalColumnOrTarget: MILITARY_COLUMN_LABELS[finalCol] ?? "1-1",
            notes: postEliminationSquadRisk
              ? ["Operatives stacked with totally eliminated military face an immediate Enemy Squad."]
              : [],
          },
          attackerLossRange: overrideRanges?.attackerLossRange ?? [
            attLossMin === Number.POSITIVE_INFINITY ? 0 : attLossMin,
            attLossMax,
          ],
          defenderLossRange: overrideRanges?.defenderLossRange ?? [
            defLossMin === Number.POSITIVE_INFINITY ? 0 : defLossMin,
            defLossMax,
          ],
          postEliminationSquadRisk,
        };
      };

      if (concealed) {
        const effAttMin = attSide.minStrBig > 0n ? attSide.minStrBig : 1n;
        const effDefMin = defSide.minStrBig > 0n ? defSide.minStrBig : 1n;
        const minBaseCol = computeUnshiftedMilitaryColumnIndexBigInt(effAttMin, defSide.maxStrBig);
        const maxBaseCol = computeUnshiftedMilitaryColumnIndexBigInt(attSide.maxStrBig, effDefMin);

        const insAffinityStates: readonly boolean[] =
          !insHasAffinity && insSide.canConcealedHaveAffinity ? [false, true] : [insHasAffinity];
        const hegEliteStates: readonly boolean[] =
          isProvince && !hegHasElite && hegSide.canConcealedBeElite ? [false, true] : [hegHasElite];

        const shiftVariants: { readonly shift: bigint; readonly aff: boolean; readonly elite: boolean }[] = [];
        for (const aff of insAffinityStates) {
          for (const elite of hegEliteStates) {
            shiftVariants.push({ shift: computeShiftBig(aff, elite), aff, elite });
          }
        }
        shiftVariants.sort((a, b) => (a.shift < b.shift ? -1 : a.shift > b.shift ? 1 : 0));
        const minShiftVariant = shiftVariants[0]!;
        const maxShiftVariant = shiftVariants[shiftVariants.length - 1]!;

        // Enumerate ALL attainable final shifted columns 0..10 (capturing non-monotone interior overrides!)
        const attainableFinalCols = new Set<number>();
        for (let baseCol = minBaseCol; baseCol <= maxBaseCol; baseCol += 1) {
          for (const sv of shiftVariants) {
            const fc = clampMilitaryColumnBigInt(BigInt(baseCol) + sv.shift);
            if (fc >= 0 && fc < MILITARY_CRT_COLUMNS.length) {
              attainableFinalCols.add(fc);
            }
          }
        }

        // Enumerate ALL attainable VAR-EO-02 / Determined Assault multipliers
        const attainableMultipliers = new Set<number>();
        if (isProvince) {
          const minTotal = effAttMin + effDefMin;
          const maxTotal = attSide.maxStrBig + defSide.maxStrBig;
          attainableMultipliers.add(provinceLossMultiplier(minTotal, largeBattle, determinedAssault));
          attainableMultipliers.add(provinceLossMultiplier(maxTotal, largeBattle, determinedAssault));
          if (largeBattle) {
            if (minTotal < 20n && maxTotal >= 20n) {
              attainableMultipliers.add(provinceLossMultiplier(20n, true, determinedAssault));
            }
            if (minTotal < 40n && maxTotal >= 40n) {
              attainableMultipliers.add(provinceLossMultiplier(40n, true, determinedAssault));
            }
          }
        } else {
          attainableMultipliers.add(1);
        }

        let globalAttMin = Number.POSITIVE_INFINITY;
        let globalAttMax = 0;
        let globalDefMin = Number.POSITIVE_INFINITY;
        let globalDefMax = 0;
        for (const fc of attainableFinalCols) {
          for (let d = 1; d <= 6; d += 1) {
            const cell = lookupMilitaryCrtCell(
              fc,
              d,
              catalog.ruleset.tableOverrides,
              crtProfile,
            );
            for (const mult of attainableMultipliers) {
              const al = cell.attackerLoss * mult;
              const dl = cell.defenderLoss * mult;
              if (al < globalAttMin) globalAttMin = al;
              if (al > globalAttMax) globalAttMax = al;
              if (dl < globalDefMin) globalDefMin = dl;
              if (dl > globalDefMax) globalDefMax = dl;
            }
          }
        }
        const safeAttMin = globalAttMin === Number.POSITIVE_INFINITY ? 0 : globalAttMin;
        const safeDefMin = globalDefMin === Number.POSITIVE_INFINITY ? 0 : globalDefMin;

        const rawLower = buildPreviewFor(
          effAttMin,
          defSide.maxStrBig,
          minShiftVariant.aff,
          minShiftVariant.elite,
        );
        const rawUpper = buildPreviewFor(
          attSide.maxStrBig,
          effDefMin,
          maxShiftVariant.aff,
          maxShiftVariant.elite,
        );

        return {
          kind: "bounded",
          lower: {
            ...rawLower,
            attackerLossRange: [
              Math.min(rawLower.attackerLossRange[0], safeAttMin),
              Math.max(rawLower.attackerLossRange[1], globalAttMax),
            ],
            defenderLossRange: [safeDefMin, rawLower.defenderLossRange[1]],
          },
          upper: {
            ...rawUpper,
            attackerLossRange: [safeAttMin, rawUpper.attackerLossRange[1]],
            defenderLossRange: [
              Math.min(rawUpper.defenderLossRange[0], globalDefMax),
              Math.max(rawUpper.defenderLossRange[1], globalDefMax),
            ],
          },
        };
      }

      return {
        kind: "exact",
        value: buildPreviewFor(attSide.minStrBig, defSide.minStrBig, insHasAffinity, hegHasElite),
      };
    },

    // 6. previewOperativeCombatRound
    previewOperativeCombatRound(view, catalog, params): Preview<OperativeCombatRoundPreview> {
      const loc = findEnviron(view, params.environId);
      if (loc === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const isProvince = catalog.ruleset.tier === "province";
      const inoperativeSet = getInoperativePossessionSet(view);
      const envDef = findEnvironDef(catalog, params.environId);
      const sovStates = getObservedSovereigns(view);
      const activeCombatPrompt = (view.visiblePrompts ?? []).find(
        (p) =>
          (p.kind === "opcombat.posture" || p.kind === "opcombat.engage") &&
          p.context["environId"] === params.environId,
      );
      const promptCtx = activeCombatPrompt?.context;

      const resolvedSource =
        params.source ??
        (typeof promptCtx?.["source"] === "string"
          ? (promptCtx["source"] as
              | "operatives"
              | "squad"
              | "creature"
              | "hostile_residents"
              | "security_drones")
          : "operatives");
      const resolvedCreatureId =
        params.creatureId ??
        (typeof promptCtx?.["creatureId"] === "string"
          ? (promptCtx["creatureId"] as CreatureId)
          : envDef?.creatureId !== null && envDef?.creatureId !== undefined
            ? envDef.creatureId
            : undefined);
      const resolvedCreature =
        resolvedSource === "creature" || resolvedSource === "security_drones"
          ? resolvedCreatureId !== undefined
            ? catalog.creatures.find((cr) => cr.id === resolvedCreatureId)
            : undefined
          : undefined;
      if (
        (resolvedSource === "creature" || resolvedSource === "security_drones") &&
        resolvedCreature === undefined
      ) {
        return { kind: "unknown", reason: "unrevealed_target_state" };
      }

      const promptRound =
        typeof promptCtx?.["round"] === "number" && Number.isFinite(promptCtx["round"])
          ? promptCtx["round"]
          : undefined;
      const round = params.round ?? promptRound;
      if (params.breakOffAttempt !== undefined && params.breakOffAttempt !== "none") {
        const policy = resolvedCreature?.breakOff;
        if (policy === "never") {
          return { kind: "unknown", reason: "not_applicable" };
        }
        if (policy === "not_first_round") {
          if (round === undefined) return { kind: "unknown", reason: "incomplete_draft" };
          if (round <= 1) return { kind: "unknown", reason: "not_applicable" };
        }
      }

      const terms: Term[] = [];
      const notes: string[] = [];

      // Determine defender role and normalize Province active defenders (operatives before sovereigns)
      const firstDefOp =
        params.activeDefenderIds[0] !== undefined
          ? findOperative(view, params.activeDefenderIds[0])
          : undefined;
      const firstDefSov =
        params.activeDefenderIds[0] !== undefined
          ? sovStates.find((s) => s.sovereignId === params.activeDefenderIds[0])
          : undefined;
      const defenderRole: Role =
        firstDefOp?.role ?? firstDefSov?.activeRole ?? view.viewerRole;
      const attackerRole = oppositeRole(defenderRole);

      let effectiveDefenderIds: readonly EntityId[] = params.activeDefenderIds;
      if (isProvince && params.defenderComponents === undefined) {
        const eligibleOpIds = loc.environ.operatives
          .filter(
            (o) =>
              o.role === defenderRole &&
              !o.disabledThisPhase &&
              (o.lane === "mission_stack" || o.lane === "military_stack"),
          )
          .map((o) => o.id);
        const eligibleSovIds = sovStates
          .filter(
            (s) =>
              s.activated &&
              !s.capturedOrRemoved &&
              !s.assassinated &&
              s.activeRole === defenderRole &&
              s.environId === params.environId,
          )
          .map((s) => s.sovereignId);
        if (eligibleOpIds.length > 0 || eligibleSovIds.length > 0) {
          effectiveDefenderIds = normalizeProvinceActiveDefenders(
            params.activeDefenderIds,
            eligibleOpIds,
            eligibleSovIds,
          );
        }
      }

      const attackStat: "combat" | "intelligence" = resolvedCreature?.attackStat ?? "combat";
      let defenderCombatBig = 0n;
      let totalDefenderEndurance: number | null = 0;

      if (params.defenderComponents !== undefined) {
        for (const comp of params.defenderComponents) {
          defenderCombatBig += BigInt(comp);
        }
        totalDefenderEndurance = null;
      } else {
        for (const id of effectiveDefenderIds) {
          const op = findOperative(view, id);
          const c = findChar(catalog, id);
          if (c !== undefined) {
            if (isProvince && op?.disabledThisPhase) continue;
            const effStat =
              op?.statModifiers !== undefined
                ? getEffectiveOperativeStat(
                    { wounds: op.wounds, activeModifiers: op.statModifiers },
                    c,
                    attackStat,
                    { combatSide: "defender", combatMode: params.mode },
                  )
                : attackStat === "combat"
                  ? Math.max(0, c.combat - (op?.wounds ?? 0))
                  : getBaseStat(c, attackStat);
            defenderCombatBig += BigInt(effStat);
            if (totalDefenderEndurance !== null && typeof c.endurance === "number") {
              totalDefenderEndurance += Math.max(0, c.endurance - (op?.wounds ?? 0));
            } else {
              totalDefenderEndurance = null;
            }
            continue;
          }
          const sovDef = findSovereignDef(catalog, id);
          if (sovDef !== undefined) {
            const sovState = sovStates.find((s) => s.sovereignId === id);
            const wounds = sovState?.wounds ?? 0;
            const sovStat =
              attackStat === "combat"
                ? Math.max(0, (sovDef.combat ?? 0) - wounds)
                : 0;
            defenderCombatBig += BigInt(sovStat);
            if (totalDefenderEndurance !== null) {
              totalDefenderEndurance += Math.max(0, (sovDef.endurance ?? 0) - wounds);
            }
          }
        }
        if (effectiveDefenderIds.length === 0) {
          totalDefenderEndurance = null;
        }
      }

      let shieldReduction = 0;
      let itemCombatBonusBig = 0n;
      let negateCreatureSurprise = false;
      let residentScale: Extract<Effect, { kind: "scale_stat" }> | undefined;
      const declaredSet = new Set(params.declaredItemIds ?? []);

      // Iterate in canonical catalog manifest order (ensuring manifest-order last-wins for residentsScale!)
      for (const def of catalog.possessions ?? []) {
        if (!declaredSet.has(def.id) || inoperativeSet.has(def.id)) continue;
        const itemId = def.id;
        const isPersonal = isViewerPersonalItem(view, itemId);
        const ownerOp = loc.environ.operatives.find((o) =>
          o.ownedPossessionIds?.includes(itemId),
        );
        for (const mode of def.modes) {
          if (mode.trigger !== "on_character_combat" && mode.trigger !== "passive") continue;
          for (const eff of mode.effects) {
            if (eff.kind === "modify_stat") {
              if (
                eff.combatSide !== undefined &&
                eff.combatSide !== "any" &&
                eff.combatSide !== "defender"
              ) {
                continue;
              }
              if (
                eff.combatModeFilter !== undefined &&
                eff.combatModeFilter !== "any" &&
                eff.combatModeFilter !== params.mode
              ) {
                continue;
              }
              if (eff.stat === attackStat) {
                const alreadyApplied =
                  ownerOp?.statModifiers?.some(
                    (m) => m.stat === attackStat && m.ownedPossessionId === itemId,
                  ) === true;
                if (!alreadyApplied) {
                  itemCombatBonusBig += BigInt(eff.delta);
                  terms.push({
                    label: def.name,
                    delta: eff.delta,
                    sourceId: itemId,
                    privateToViewer: isPersonal,
                  });
                  if (isPersonal) notes.push("Only you can see this");
                }
              } else if (eff.stat === "wound_reduction") {
                shieldReduction += eff.delta;
                terms.push({
                  label: `${def.name} (shield before firefight x2)`,
                  delta: -eff.delta,
                  sourceId: itemId,
                  privateToViewer: isPersonal,
                });
                if (isPersonal) notes.push("Only you can see this");
              }
            } else if (eff.kind === "scale_stat" && eff.target === "hostile_residents_combat") {
              residentScale = eff;
            } else if (
              eff.kind === "override_rule_flag" &&
              eff.flag === "negate_creature_surprise"
            ) {
              negateCreatureSurprise = true;
            }
          }
        }
      }

      let attackerCombatBigMin = 0n;
      let attackerCombatBigMax = 0n;
      let totalAttackerEndurance: number | null = null;
      let fixedCol: number | undefined;
      let surpriseShift = 0;

      if (params.attackerComponents !== undefined) {
        for (const comp of params.attackerComponents) {
          attackerCombatBigMin += BigInt(comp);
        }
        attackerCombatBigMax = attackerCombatBigMin;
      } else if (resolvedSource === "creature" || resolvedSource === "security_drones") {
        const creature = resolvedCreature!;
        const creatureWounds =
          params.creatureWounds ??
          (typeof promptCtx?.["creatureWounds"] === "number" &&
          Number.isFinite(promptCtx["creatureWounds"])
            ? promptCtx["creatureWounds"]
            : 0);
        const hasSurpriseShift =
          creature.surpriseShift !== undefined && creature.surpriseShift !== 0;
        if (round === 1 && hasSurpriseShift && !negateCreatureSurprise) {
          surpriseShift = creature.surpriseShift!;
          terms.push({ label: "Creature surprise", delta: surpriseShift });
        }
        let maxStatMin = 0;
        let maxStatMax = 0;
        if (creature.strengthReducedByGroupStat !== undefined) {
          const statDefenders: CreatureGroupStatDefender[] = [];
          for (const id of effectiveDefenderIds) {
            const op = loc.environ.operatives.find((o) => o.id === id);
            const c = findChar(catalog, id);
            if (op !== undefined && c !== undefined) {
              statDefenders.push({
                id,
                disabled: op.disabledThisPhase,
                wounds: op.wounds,
                characterDef: c,
                statModifiers: op.statModifiers ?? [],
              });
            }
          }
          const statRes = resolveCreatureMaxGroupStat(
            creature.strengthReducedByGroupStat,
            statDefenders,
            {
              tier: catalog.ruleset.tier,
              role: defenderRole,
              combatMode: params.mode,
              conditionContext: {
                location: { kind: "environ", environId: params.environId },
                ...(envDef !== undefined ? { environType: envDef.environType } : {}),
                controlState: loc.planet.controlState,
                actualController: loc.planet.actualController,
                loyalty: loc.planet.loyalty,
              },
            },
          );
          if (statRes.exact) {
            maxStatMin = statRes.maxStat;
            maxStatMax = statRes.maxStat;
          } else {
            maxStatMin = statRes.minStat;
            maxStatMax = statRes.maxStat;
          }
        }
        // Higher group stat -> lower creature combat; lower group stat -> higher creature combat
        attackerCombatBigMin = computeEffectiveCreatureCombatBigInt(
          creature,
          round,
          creatureWounds,
          maxStatMax,
        );
        attackerCombatBigMax = computeEffectiveCreatureCombatBigInt(
          creature,
          round,
          creatureWounds,
          maxStatMin,
        );
        fixedCol = creature.fixedColumn;
        totalAttackerEndurance = Math.max(0, creature.endurance - creatureWounds);
      } else if (resolvedSource === "hostile_residents") {
        const spId = envDef?.speciesTags[0];
        const species =
          spId !== undefined ? catalog.speciesProfiles.find((s) => s.id === spId) : undefined;
        if (species === undefined) {
          return { kind: "unknown", reason: "unrevealed_target_state" };
        }
        attackerCombatBigMin =
          residentScale === undefined
            ? BigInt(species.combat)
            : scaleResidentCombatBigInt(
                species.combat,
                residentScale.numerator,
                residentScale.denominator,
                residentScale.rounding,
              );
        attackerCombatBigMax = attackerCombatBigMin;
        totalAttackerEndurance = species.endurance;
      } else if (resolvedSource === "squad") {
        let milStr = 0;
        let hegemonyHasElite = false;
        for (const m of loc.environ.military) {
          if (m.role !== attackerRole) continue;
          if (m.kind === "concealed_stack") {
            return { kind: "unknown", reason: "concealed_enemy_units" };
          }
          const rawTmpl = findUnitTemplate(catalog, m.templateId);
          const tmpl =
            rawTmpl !== undefined && isProvince
              ? resolveEffectiveUnitTemplate(rawTmpl, "province")
              : rawTmpl;
          if (isProvince && tmpl?.unitClass === "specialist_ambush") continue;
          if (isProvince && attackerRole === "hegemony" && tmpl?.unitClass === "elite") {
            hegemonyHasElite = true;
          }
          milStr += tmpl?.environCombat ?? 0;
        }
        const hasLeader = loc.environ.operatives.some((op) => {
          if (op.role !== attackerRole || op.lane !== "military_stack" || op.disabledThisPhase) {
            return false;
          }
          const c = findChar(catalog, op.id);
          return c !== undefined && c.leadership >= 1;
        });
        const squad = lookupSquadProfile(
          milStr,
          hasLeader,
          catalog.ruleset.tableOverrides,
          hegemonyHasElite,
        );
        attackerCombatBigMin = BigInt(squad.combat);
        attackerCombatBigMax = attackerCombatBigMin;
        totalAttackerEndurance = squad.endurance;
      } else if (params.attackerIds !== undefined) {
        if (params.attackerIds.length === 0) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        const attackerIdSet = new Set(params.attackerIds);
        let attEnduranceSum: number | null = 0;
        let matchedAnyAttacker = false;
        for (const op of loc.environ.operatives) {
          if (
            !attackerIdSet.has(op.id) ||
            op.role !== attackerRole ||
            op.disabledThisPhase ||
            (op.lane !== "mission_stack" && op.lane !== "military_stack")
          ) {
            continue;
          }
          const c = findChar(catalog, op.id);
          if (c !== undefined) {
            matchedAnyAttacker = true;
            const eff =
              op.statModifiers !== undefined
                ? getEffectiveOperativeStat(
                    { wounds: op.wounds, activeModifiers: op.statModifiers },
                    c,
                    "combat",
                    { combatSide: "attacker", combatMode: params.mode },
                  )
                : Math.max(0, c.combat - op.wounds);
            attackerCombatBigMin += BigInt(eff);
            if (attEnduranceSum !== null && typeof c.endurance === "number") {
              attEnduranceSum += Math.max(0, c.endurance - op.wounds);
            } else {
              attEnduranceSum = null;
            }
          }
        }
        attackerCombatBigMax = attackerCombatBigMin;
        totalAttackerEndurance = matchedAnyAttacker ? attEnduranceSum : null;
      } else {
        let attEnduranceSum: number | null = 0;
        let matchedAnyAttacker = false;
        for (const op of loc.environ.operatives) {
          if (
            op.role === attackerRole &&
            !op.disabledThisPhase &&
            (op.lane === "mission_stack" || op.lane === "military_stack")
          ) {
            const c = findChar(catalog, op.id);
            if (c !== undefined) {
              matchedAnyAttacker = true;
              attackerCombatBigMin += BigInt(Math.max(0, c.combat - op.wounds));
              if (attEnduranceSum !== null && typeof c.endurance === "number") {
                attEnduranceSum += Math.max(0, c.endurance - op.wounds);
              } else {
                attEnduranceSum = null;
              }
            }
          }
        }
        attackerCombatBigMax = attackerCombatBigMin;
        totalAttackerEndurance = matchedAnyAttacker ? attEnduranceSum : null;
      }

      const attackDiceCount = resolvedCreature?.attackDicePerRound ?? 1;
      const defendersCanFightBack = resolvedCreature?.defendersCanFightBack !== false;
      const selfWoundCol =
        resolvedCreature?.selfWoundColumn !== undefined
          ? clampOpcColumn(resolvedCreature.selfWoundColumn)
          : undefined;
      const breakMod = resolvedCreature?.breakOffModifier ?? 0;

      // Exact outcome-space evaluator covering all 8 creature combinations:
      // 6 ** (attackDicePerRound + Number(defendersCanFightBack) + Number(selfWoundColumn !== undefined))
      const evaluateColumnSpace = (col: number) => {
        const atkCells = Array.from({ length: 6 }, (_, i) =>
          lookupOperativeCrt(col, i + 1, catalog.ruleset.tableOverrides),
        );
        const selfCells =
          selfWoundCol !== undefined
            ? Array.from({ length: 6 }, (_, i) =>
                lookupOperativeCrt(selfWoundCol, i + 1, catalog.ruleset.tableOverrides),
              )
            : null;

        let totalOutcomes = 0n;
        let marks = 0n;
        let captures = 0n;
        let attMin = Number.POSITIVE_INFINITY;
        let attMax = 0;
        let defMin = Number.POSITIVE_INFINITY;
        let defMax = 0;

        // Enumerate attack dice tuples (length 1 or 2)
        const attackTuples: { readonly defWounds: number; readonly capMark: boolean }[] = [];
        if (attackDiceCount === 2) {
          for (let a1 = 0; a1 < 6; a1 += 1) {
            const c1 = atkCells[a1]!;
            const w1 = applyShieldAndMode(c1.rightWounds, shieldReduction, params.mode).finalWounds;
            for (let a2 = 0; a2 < 6; a2 += 1) {
              const c2 = atkCells[a2]!;
              const w2 = applyShieldAndMode(c2.rightWounds, shieldReduction, params.mode).finalWounds;
              attackTuples.push({ defWounds: w1 + w2, capMark: c1.rightCapture || c2.rightCapture });
            }
          }
        } else {
          for (let a1 = 0; a1 < 6; a1 += 1) {
            const c1 = atkCells[a1]!;
            const w1 = applyShieldAndMode(c1.rightWounds, shieldReduction, params.mode).finalWounds;
            attackTuples.push({ defWounds: w1, capMark: c1.rightCapture });
          }
        }

        const replyTuples: { readonly attWounds: number; readonly capMark: boolean }[] =
          defendersCanFightBack
            ? atkCells.map((c) => ({
                attWounds: applyShieldAndMode(c.leftWounds, 0, params.mode).finalWounds,
                capMark: c.leftCapture,
              }))
            : [{ attWounds: 0, capMark: false }];

        const selfTuples: readonly number[] =
          selfCells !== null ? selfCells.map((c) => c.leftWounds) : [0];

        for (const atk of attackTuples) {
          if (atk.defWounds < defMin) defMin = atk.defWounds;
          if (atk.defWounds > defMax) defMax = atk.defWounds;
          for (const rep of replyTuples) {
            for (const sw of selfTuples) {
              const totalAttW = rep.attWounds + sw;
              if (totalAttW < attMin) attMin = totalAttW;
              if (totalAttW > attMax) attMax = totalAttW;
              totalOutcomes += 1n;
              if (params.objective === "capture" && (atk.capMark || rep.capMark)) {
                marks += 1n;
                const defenderSurvives =
                  totalDefenderEndurance === null || atk.defWounds < totalDefenderEndurance;
                const attackerSurvives =
                  totalAttackerEndurance === null || totalAttW < totalAttackerEndurance;
                if (defenderSurvives && attackerSurvives) {
                  captures += 1n;
                }
              }
            }
          }
        }
        return {
          totalOutcomes,
          marks,
          captures,
          attMin: attMin === Number.POSITIVE_INFINITY ? 0 : attMin,
          attMax,
          defMin: defMin === Number.POSITIVE_INFINITY ? 0 : defMin,
          defMax,
        };
      };

      const buildRoundPreview = (attackerCombatBig: bigint): OperativeCombatRoundPreview => {
        const diffBig = attackerCombatBig - (defenderCombatBig + itemCombatBonusBig);
        const clampedDiffNum =
          diffBig > BigInt(Number.MAX_SAFE_INTEGER)
            ? Number.MAX_SAFE_INTEGER
            : diffBig < BigInt(Number.MIN_SAFE_INTEGER)
              ? Number.MIN_SAFE_INTEGER
              : Number(diffBig);
        const baseCol =
          fixedCol !== undefined
            ? clampOpcColumn(fixedCol)
            : operativeDiffBaseColumnBigInt(diffBig);
        const roundTerms = [...terms];
        let shift = surpriseShift;
        if (params.objective === "capture") {
          shift -= 2;
          roundTerms.push({ label: "Capture Objective", delta: -2 });
        }
        const preBreakCol = clampOpcColumn(baseCol + shift);

        let attMin = 0;
        let attMax = 0;
        let defMin = 0;
        let defMax = 0;
        let captureMarkProbability: Fraction;
        let captureProbability: Fraction;

        if (params.breakOffAttempt === "all") {
          const activeThreshold = Math.max(
            0,
            Math.min(
              6,
              lookupBreakOffThresholdsBrowser(preBreakCol, catalog.ruleset.tableOverrides).active +
                breakMod,
            ),
          );
          const failFaces = 6 - activeThreshold;
          const successFaces = activeThreshold;
          const shiftedCol = clampOpcColumn(preBreakCol + 1);
          const shifted = evaluateColumnSpace(shiftedCol);
          attMin = successFaces > 0 ? 0 : shifted.attMin;
          attMax = failFaces > 0 ? shifted.attMax : 0;
          defMin = successFaces > 0 ? 0 : shifted.defMin;
          defMax = failFaces > 0 ? shifted.defMax : 0;
          const denom = 6n * shifted.totalOutcomes;
          captureMarkProbability =
            params.objective === "capture"
              ? exactFraction(BigInt(failFaces) * shifted.marks, denom)
              : makeFraction(0, 1);
          captureProbability =
            params.objective === "capture"
              ? exactFraction(BigInt(failFaces) * shifted.captures, denom)
              : makeFraction(0, 1);
        } else {
          const baseEval = evaluateColumnSpace(preBreakCol);
          attMin = baseEval.attMin;
          attMax = baseEval.attMax;
          defMin = baseEval.defMin;
          defMax = baseEval.defMax;
          captureMarkProbability =
            params.objective === "capture"
              ? exactFraction(baseEval.marks, baseEval.totalOutcomes)
              : makeFraction(0, 1);
          captureProbability =
            params.objective === "capture"
              ? exactFraction(baseEval.captures, baseEval.totalOutcomes)
              : makeFraction(0, 1);
        }

        const orderedShieldMath =
          shieldReduction > 0
            ? applyShieldAndMode(3, shieldReduction, params.mode).explanation
            : null;

        return {
          mode: params.mode,
          objective: params.objective,
          breakdown: {
            title: "Operative Combat Round",
            baseLabel: `Diff ${clampedDiffNum >= 0 ? `+${clampedDiffNum}` : clampedDiffNum} (${OPC_COLUMN_LABELS[baseCol] ?? "0"})`,
            terms: roundTerms,
            finalColumnOrTarget: OPC_COLUMN_LABELS[preBreakCol] ?? "0",
            notes,
          },
          orderedShieldMath,
          attackerWoundRange: [attMin, attMax],
          defenderWoundRange: [defMin, defMax],
          captureProbability,
          captureMarkProbability,
        };
      };

      if (attackerCombatBigMin !== attackerCombatBigMax) {
        return {
          kind: "bounded",
          lower: buildRoundPreview(attackerCombatBigMin),
          upper: buildRoundPreview(attackerCombatBigMax),
        };
      }

      return {
        kind: "exact",
        value: buildRoundPreview(attackerCombatBigMin),
      };
    },

    // 7. previewBreakOff (R-P2-10 + W3 Province sovereign/creature/BigInt parity)
    previewBreakOff(view, catalog, params): Preview<BreakOffPreview> {
      const loc = findEnviron(view, params.environId);
      if (loc === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const isProvince = catalog.ruleset.tier === "province";
      const inoperativeSet = getInoperativePossessionSet(view);
      const sovStates = getObservedSovereigns(view);

      const evaluateBreakOffEligibility = (
        policy: "normal" | "never" | "not_first_round" | undefined,
        round: number | undefined,
      ): { readonly allowed: true } | { readonly allowed: false; readonly reason: "not_applicable" | "incomplete_draft" } => {
        if (policy === "never") {
          return { allowed: false, reason: "not_applicable" };
        }
        if (policy === "not_first_round") {
          if (round === undefined) {
            return { allowed: false, reason: "incomplete_draft" };
          }
          if (round <= 1) {
            return { allowed: false, reason: "not_applicable" };
          }
        }
        return { allowed: true };
      };

      const activeCombatPrompt = (view.visiblePrompts ?? []).find(
        (p) =>
          (p.kind === "opcombat.posture" || p.kind === "opcombat.engage") &&
          p.context["environId"] === params.environId,
      );
      const promptCtx = activeCombatPrompt?.context;
      const envDefForCreature = findEnvironDef(catalog, params.environId);
      const preResolvedSource =
        params.source ??
        (typeof promptCtx?.["source"] === "string"
          ? (promptCtx["source"] as
              | "operatives"
              | "squad"
              | "creature"
              | "hostile_residents"
              | "security_drones")
          : params.attackerIds !== undefined
            ? "operatives"
            : undefined);
      const preResolvedCreatureId =
        params.creatureId ??
        (typeof promptCtx?.["creatureId"] === "string"
          ? (promptCtx["creatureId"] as CreatureId)
          : envDefForCreature?.creatureId !== null && envDefForCreature?.creatureId !== undefined
            ? envDefForCreature.creatureId
            : undefined);
      const preResolvedCreature =
        preResolvedSource === "creature" ||
        preResolvedSource === "security_drones" ||
        params.creatureId !== undefined
          ? preResolvedCreatureId !== undefined
            ? catalog.creatures.find((cr) => cr.id === preResolvedCreatureId)
            : undefined
          : undefined;
      const promptBreakOffPolicy = promptCtx?.["breakOffPolicy"];
      const breakOffPolicy: "normal" | "never" | "not_first_round" | undefined =
        preResolvedCreature?.breakOff ??
        (promptBreakOffPolicy === "normal" ||
        promptBreakOffPolicy === "never" ||
        promptBreakOffPolicy === "not_first_round"
          ? promptBreakOffPolicy
          : undefined);
      const promptRound =
        typeof promptCtx?.["round"] === "number" && Number.isFinite(promptCtx["round"])
          ? promptCtx["round"]
          : undefined;
      const eligibilityRound =
        params.round ??
        (preResolvedCreature === undefined ||
        (typeof promptCtx?.["creatureId"] === "string" &&
          promptCtx["creatureId"] === preResolvedCreature.id)
          ? promptRound
          : undefined);
      if (params.attempt !== "none") {
        const elig = evaluateBreakOffEligibility(breakOffPolicy, eligibilityRound);
        if (!elig.allowed) {
          return { kind: "unknown", reason: elig.reason };
        }
      }

      const breakMod = preResolvedCreature?.breakOffModifier ?? 0;
      const clampFaces = (val: number): number => Math.max(0, Math.min(6, val));
      const buildBreakOffValue = (col: number): BreakOffPreview => {
        const thresholds = lookupBreakOffThresholdsBrowser(col, catalog.ruleset.tableOverrides);
        const activeThreshold = params.attempt === "all" ? clampFaces(thresholds.active + breakMod) : null;
        const inactiveThreshold = params.attempt === "none" ? null : clampFaces(thresholds.inactive + breakMod);
        return {
          activeThreshold,
          inactiveThreshold,
          activeProbability: activeThreshold !== null ? makeFraction(activeThreshold, 6) : null,
          inactiveProbability: inactiveThreshold !== null ? makeFraction(inactiveThreshold, 6) : null,
          failedActivePenaltyShift: 1,
        };
      };

      if (typeof params.column === "number" && Number.isFinite(params.column)) {
        return { kind: "exact", value: buildBreakOffValue(clampOpcColumn(params.column)) };
      }

      const hasExplicitInputs =
        params.activeDefenderIds !== undefined ||
        params.attackerIds !== undefined ||
        params.attackerComponents !== undefined ||
        params.defenderComponents !== undefined ||
        params.source !== undefined;
      if (!hasExplicitInputs && promptCtx === undefined) {
        return { kind: "unknown", reason: "incomplete_draft" };
      }

      const requestedDefenderIds: readonly OperativeId[] =
        params.activeDefenderIds ??
        (Array.isArray(promptCtx?.["defenderIds"])
          ? (promptCtx["defenderIds"] as readonly OperativeId[])
          : []);
      if (requestedDefenderIds.length === 0 && params.defenderComponents === undefined) {
        return { kind: "unknown", reason: "incomplete_draft" };
      }

      const mode =
        params.mode ??
        (promptCtx?.["mode"] === "firefight" || promptCtx?.["mode"] === "hand_to_hand"
          ? promptCtx["mode"]
          : "hand_to_hand");
      const objective =
        params.objective ??
        (promptCtx?.["objective"] === "capture" || promptCtx?.["objective"] === "kill"
          ? promptCtx["objective"]
          : "kill");
      const source = preResolvedSource;
      if (source === undefined && params.attackerComponents === undefined) {
        return { kind: "unknown", reason: "incomplete_draft" };
      }

      let attackStat: "combat" | "intelligence" = "combat";
      let surpriseShift = 0;
      let attackerCombatBigMin: bigint | null = null;
      let attackerCombatBigMax: bigint | null = null;
      let fixedCol: number | undefined;
      let resolvedCreature = undefined;

      if (source === "creature" || source === "security_drones") {
        resolvedCreature = preResolvedCreature;
        if (resolvedCreature === undefined) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        attackStat = resolvedCreature.attackStat;
      }

      let defenderRole: Role = view.viewerRole;
      for (const id of requestedDefenderIds) {
        const op = loc.environ.operatives.find((o) => o.id === id);
        if (op !== undefined) {
          defenderRole = op.role;
          break;
        }
        const sov = sovStates.find((s) => s.sovereignId === id);
        if (sov?.activeRole !== null && sov?.activeRole !== undefined) {
          defenderRole = sov.activeRole;
          break;
        }
      }

      let defenderIds: readonly EntityId[] = requestedDefenderIds;
      if (isProvince && params.defenderComponents === undefined) {
        const eligibleOpIds = loc.environ.operatives
          .filter(
            (o) =>
              o.role === defenderRole &&
              !o.disabledThisPhase &&
              (o.lane === "mission_stack" || o.lane === "military_stack"),
          )
          .map((o) => o.id);
        const eligibleSovIds = sovStates
          .filter(
            (s) =>
              s.activated &&
              !s.capturedOrRemoved &&
              !s.assassinated &&
              s.activeRole === defenderRole &&
              s.environId === params.environId,
          )
          .map((s) => s.sovereignId);
        if (eligibleOpIds.length > 0 || eligibleSovIds.length > 0) {
          defenderIds = normalizeProvinceActiveDefenders(
            requestedDefenderIds,
            eligibleOpIds,
            eligibleSovIds,
          );
        }
      }

      let negateCreatureSurprise = false;
      let residentScale: Extract<Effect, { kind: "scale_stat" }> | undefined;
      let defenderCombatBig = 0n;

      if (params.defenderComponents !== undefined) {
        for (const comp of params.defenderComponents) {
          defenderCombatBig += BigInt(comp);
        }
      } else {
        for (const id of defenderIds) {
          const op = loc.environ.operatives.find((o) => o.id === id);
          const c = findChar(catalog, id);
          if (c !== undefined) {
            if (op?.statModifiers === undefined) {
              return { kind: "unknown", reason: "incomplete_draft" };
            }
            defenderRole = op.role;
            if (!op.disabledThisPhase) {
              defenderCombatBig += BigInt(
                getEffectiveOperativeStat(
                  { wounds: op.wounds, activeModifiers: op.statModifiers },
                  c,
                  attackStat,
                  { combatSide: "defender", combatMode: mode },
                ),
              );
            }
            continue;
          }
          const sovDef = findSovereignDef(catalog, id);
          if (sovDef !== undefined) {
            const sovState = sovStates.find((s) => s.sovereignId === id);
            const wounds = sovState?.wounds ?? 0;
            defenderCombatBig += BigInt(
              attackStat === "combat"
                ? Math.max(0, (sovDef.combat ?? 0) - wounds)
                : 0,
            );
            continue;
          }
          return { kind: "unknown", reason: "incomplete_draft" };
        }
      }

      // Iterate in canonical catalog manifest order for last-wins residentsScale
      const declaredSet = new Set(params.declaredItemIds ?? []);
      for (const def of catalog.possessions ?? []) {
        if (!declaredSet.has(def.id) || inoperativeSet.has(def.id)) continue;
        const itemId = def.id;
        for (const m of def.modes) {
          if (m.trigger !== "on_character_combat" && m.trigger !== "passive") continue;
          for (const eff of m.effects) {
            if (
              eff.kind === "modify_stat" &&
              eff.stat === attackStat &&
              (eff.combatSide === undefined || eff.combatSide === "any" || eff.combatSide === "defender") &&
              (eff.combatModeFilter === undefined || eff.combatModeFilter === "any" || eff.combatModeFilter === mode)
            ) {
              const owner = loc.environ.operatives.find((op) => op.ownedPossessionIds?.includes(itemId));
              if (owner?.statModifiers === undefined) return { kind: "unknown", reason: "incomplete_draft" };
              const active = owner.statModifiers.filter((mod) => mod.stat === eff.stat);
              if (active.some((mod) => mod.ownedPossessionId === itemId)) continue;
              if (active.some((mod) => mod.ownedPossessionId === undefined)) {
                return { kind: "unknown", reason: "incomplete_draft" };
              }
              defenderCombatBig += BigInt(eff.delta);
            } else if (eff.kind === "scale_stat" && eff.target === "hostile_residents_combat") {
              residentScale = eff;
            } else if (
              eff.kind === "override_rule_flag" &&
              eff.flag === "negate_creature_surprise"
            ) {
              negateCreatureSurprise = true;
            }
          }
        }
      }

      const enemyRole = oppositeRole(defenderRole);

      if (params.attackerComponents !== undefined) {
        let sum = 0n;
        for (const comp of params.attackerComponents) sum += BigInt(comp);
        attackerCombatBigMin = sum;
        attackerCombatBigMax = sum;
      } else if (source === "squad") {
        const hasConcealedEnemy = loc.environ.military.some(
          (m) => m.kind === "concealed_stack" && m.role === enemyRole && m.count > 0,
        );
        if (hasConcealedEnemy) {
          return { kind: "unknown", reason: "concealed_enemy_units" };
        }
        let milStr = 0;
        let hegemonyHasElite = false;
        for (const m of loc.environ.military) {
          if (m.kind === "revealed_unit" && m.role === enemyRole) {
            const rawTmpl = findUnitTemplate(catalog, m.templateId);
            const tmpl =
              rawTmpl !== undefined && isProvince
                ? resolveEffectiveUnitTemplate(rawTmpl, "province")
                : rawTmpl;
            if (isProvince && tmpl?.unitClass === "specialist_ambush") continue;
            if (isProvince && enemyRole === "hegemony" && tmpl?.unitClass === "elite") {
              hegemonyHasElite = true;
            }
            milStr += m.environCombat;
          }
        }
        if (milStr <= 0) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        const squadCombat = BigInt(
          lookupSquadProfile(milStr, false, catalog.ruleset.tableOverrides, hegemonyHasElite).combat,
        );
        attackerCombatBigMin = squadCombat;
        attackerCombatBigMax = squadCombat;
      } else if (source === "operatives") {
        const attIds: readonly OperativeId[] =
          params.attackerIds ??
          (Array.isArray(promptCtx?.["attackerIds"])
            ? (promptCtx["attackerIds"] as readonly OperativeId[])
            : []);
        if (attIds.length === 0) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        let sum = 0n;
        for (const id of attIds) {
          const op = loc.environ.operatives.find((o) => o.id === id);
          const c = findChar(catalog, id);
          if (op?.statModifiers === undefined || c === undefined) {
            return { kind: "unknown", reason: "incomplete_draft" };
          }
          if (!op.disabledThisPhase) {
            sum += BigInt(
              getEffectiveOperativeStat(
                { wounds: op.wounds, activeModifiers: op.statModifiers },
                c,
                "combat",
                { combatSide: "attacker", combatMode: mode },
              ),
            );
          }
        }
        attackerCombatBigMin = sum;
        attackerCombatBigMax = sum;
      } else if (source === "creature" || source === "security_drones") {
        const creature = resolvedCreature!;
        const promptCreatureId =
          typeof promptCtx?.["creatureId"] === "string"
            ? (promptCtx["creatureId"] as CreatureId)
            : undefined;
        const promptMatchesCreature =
          promptCtx !== undefined && promptCreatureId === creature.id;
        const round =
          params.round ??
          (promptMatchesCreature &&
          typeof promptCtx["round"] === "number" &&
          Number.isFinite(promptCtx["round"])
            ? promptCtx["round"]
            : undefined);
        const creatureWounds =
          params.creatureWounds ??
          (promptMatchesCreature &&
          typeof promptCtx["creatureWounds"] === "number" &&
          Number.isFinite(promptCtx["creatureWounds"])
            ? promptCtx["creatureWounds"]
            : undefined);
        const hasSurpriseShift =
          creature.surpriseShift !== undefined && creature.surpriseShift !== 0;
        if (
          (creature.growth !== undefined || (hasSurpriseShift && !negateCreatureSurprise)) &&
          round === undefined
        ) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        if (creature.woundsReduceStrength === true && creatureWounds === undefined) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        if (round === 1 && hasSurpriseShift && !negateCreatureSurprise) {
          surpriseShift = creature.surpriseShift!;
        }
        let maxStatMin = 0;
        let maxStatMax = 0;
        if (creature.strengthReducedByGroupStat !== undefined) {
          const statDefenders: CreatureGroupStatDefender[] = [];
          for (const id of defenderIds) {
            const op = loc.environ.operatives.find((o) => o.id === id);
            const c = findChar(catalog, id);
            if (op !== undefined && c !== undefined) {
              if (op.statModifiers === undefined) return { kind: "unknown", reason: "incomplete_draft" };
              statDefenders.push({
                id,
                disabled: op.disabledThisPhase,
                wounds: op.wounds,
                characterDef: c,
                statModifiers: op.statModifiers,
              });
            }
          }
          const statRes = resolveCreatureMaxGroupStat(
            creature.strengthReducedByGroupStat,
            statDefenders,
            {
              tier: catalog.ruleset.tier,
              role: defenderRole,
              combatMode: mode,
              conditionContext: {
                location: { kind: "environ", environId: params.environId },
                ...(envDefForCreature !== undefined ? { environType: envDefForCreature.environType } : {}),
                controlState: loc.planet.controlState,
                actualController: loc.planet.actualController,
                loyalty: loc.planet.loyalty,
              },
            },
          );
          if (statRes.exact) {
            maxStatMin = statRes.maxStat;
            maxStatMax = statRes.maxStat;
          } else {
            maxStatMin = statRes.minStat;
            maxStatMax = statRes.maxStat;
          }
        }
        attackerCombatBigMin = computeEffectiveCreatureCombatBigInt(
          creature,
          round,
          creatureWounds,
          maxStatMax,
        );
        attackerCombatBigMax = computeEffectiveCreatureCombatBigInt(
          creature,
          round,
          creatureWounds,
          maxStatMin,
        );
        fixedCol = creature.fixedColumn;
      } else if (source === "hostile_residents") {
        const envDef = findEnvironDef(catalog, params.environId);
        const spId = envDef?.speciesTags[0];
        const species =
          spId !== undefined ? catalog.speciesProfiles.find((s) => s.id === spId) : undefined;
        if (species === undefined) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        const scaled =
          residentScale === undefined
            ? BigInt(species.combat)
            : scaleResidentCombatBigInt(
                species.combat,
                residentScale.numerator,
                residentScale.denominator,
                residentScale.rounding,
              );
        attackerCombatBigMin = scaled;
        attackerCombatBigMax = scaled;
      }

      if (attackerCombatBigMin === null || attackerCombatBigMax === null) {
        return { kind: "unknown", reason: "incomplete_draft" };
      }

      const toCol = (attBig: bigint): number => {
        const diffBig = attBig - defenderCombatBig;
        const baseCol =
          fixedCol !== undefined
            ? clampOpcColumn(fixedCol)
            : operativeDiffBaseColumnBigInt(diffBig);
        const shift = (objective === "capture" ? -2 : 0) + surpriseShift;
        return clampOpcColumn(baseCol + shift);
      };

      const colLo = toCol(attackerCombatBigMin);
      const colHi = toCol(attackerCombatBigMax);
      if (colLo !== colHi) {
        return {
          kind: "bounded",
          lower: buildBreakOffValue(colHi),
          upper: buildBreakOffValue(colLo),
        };
      }
      return { kind: "exact", value: buildBreakOffValue(colLo) };
    },

    // 8. previewMissionSummary
    previewMissionSummary(view, catalog, params): Preview<MissionSummaryPreview> {
      const role = view.turnContext?.activeTurnRole ?? view.viewerRole;
      const missionDef = findMission(catalog, params.missionCode, role);
      if (missionDef === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const rescue = missionDef.locationScope === "orbit_prisoner";
      const loc = params.environId !== undefined ? findEnviron(view, params.environId) : undefined;
      const envDef = params.environId !== undefined ? findEnvironDef(catalog, params.environId) : undefined;
      const planet = loc?.planet ?? (params.planetId !== undefined ? findPlanet(view, params.planetId) : undefined);
      if (!rescue && (loc === undefined || envDef === undefined)) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      if (rescue && planet === undefined && loc === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const isProvince = catalog.ruleset.tier === "province";
      const inoperativeSet = getInoperativePossessionSet(view);
      const terms: Term[] = [];
      const notes: string[] = [];
      let itemBonus = 0;
      for (const itemId of new Set(params.declaredItemIds ?? [])) {
        if (inoperativeSet.has(itemId)) continue;
        const def = findPossession(catalog, itemId);
        if (def === undefined) continue;
        const isPersonal = isViewerPersonalItem(view, itemId);
        for (const mode of def.modes) {
          if (mode.trigger !== "on_declare_mission" && mode.trigger !== "passive") continue;
          let matched = false;
          for (const eff of mode.effects) {
            if (eff.kind === "modify_bonus_draws") {
              itemBonus += eff.delta;
              matched = true;
              terms.push({
                label: def.name,
                delta: eff.delta,
                sourceId: itemId,
                privateToViewer: isPersonal,
              });
              if (isPersonal) notes.push("Only you can see this");
            } else if (
              eff.kind === "modify_stat" &&
              eff.stat === "mission_bonus_draws" &&
              (eff.missionCodeFilter === undefined || eff.missionCodeFilter.includes(params.missionCode))
            ) {
              itemBonus += eff.delta;
              matched = true;
              terms.push({
                label: def.name,
                delta: eff.delta,
                sourceId: itemId,
                privateToViewer: isPersonal,
              });
              if (isPersonal) notes.push("Only you can see this");
            }
          }
          if (matched) break;
        }
      }

      const maxGroupStat = (stat: StatKey): number => {
        let max = 0;
        for (const id of params.memberIds) {
          const c = findChar(catalog, id);
          if (c !== undefined) {
            const v = getBaseStat(c, stat);
            if (v > max) max = v;
          }
        }
        return max;
      };

      let traitBonusDraws = 0;
      if (isProvince && !rescue) {
        const traitResult = evaluateOperativeTraits({
          role,
          missionCode: params.missionCode,
          ...(params.environId !== undefined
            ? { location: { kind: "environ" as const, environId: params.environId } }
            : {}),
          ...(envDef !== undefined ? { environType: envDef.environType } : {}),
          ...(planet !== undefined
            ? {
                controlState: planet.controlState,
                actualController: planet.actualController,
                loyalty: planet.loyalty,
              }
            : {}),
          tier: "province",
          trigger: "on_declare_mission",
          stat: "mission_bonus_draws",
          locationScope: missionDef.locationScope,
          participants: params.memberIds.map((id) => {
            const op = findOperative(view, id);
            const c = findChar(catalog, id);
            return {
              id,
              ...(c?.traits !== undefined ? { traits: c.traits } : {}),
              ...(op?.statModifiers !== undefined ? { activeModifiers: op.statModifiers } : {}),
            };
          }),
        });
        traitBonusDraws = traitResult.delta;
        if (traitBonusDraws !== 0) {
          terms.push({ label: "Operative mission traits", delta: traitBonusDraws });
        }
      }

      const loyalty = planet?.loyalty ?? 0;
      const effectiveMinLetters = resolveEffectiveMissionMinLetters(missionDef, planet?.loyalty ?? null);
      const bonusDraws = resolveEffectiveMissionBonusDraws({
        formula: missionDef.bonusDrawFormula,
        ctx: {
          role,
          isCamp: false,
          groupSize: params.memberIds.length,
          loyalty,
          coupRating: envDef?.coupRating ?? null,
          maxGroupStat,
          extraBonusDraws: itemBonus,
          evasion: params.evasion ?? maxGroupStat("evasion"),
          transportOffense: params.transportOffense ?? 0,
        },
        ...(params.bonusDrawDelta !== undefined ? { bonusDrawDelta: params.bonusDrawDelta } : {}),
        ...(traitBonusDraws !== 0 ? { traitBonusDraws } : {}),
        ...(params.homeworldRoyaltyDrawDelta !== undefined
          ? { homeworldRoyaltyDrawDelta: params.homeworldRoyaltyDrawDelta }
          : {}),
        ...(params.sovereignDiplomacyDrawDelta !== undefined
          ? { sovereignDiplomacyDrawDelta: params.sovereignDiplomacyDrawDelta }
          : {}),
        ...(params.bonusDrawsBlocked !== undefined ? { bonusDrawsBlocked: params.bonusDrawsBlocked } : {}),
        ...(params.maxBonusDraws !== undefined ? { maxBonusDraws: params.maxBonusDraws } : {}),
      });

      const baseDraws = rescue ? 0 : (envDef?.size ?? 0);
      const totalDraws = baseDraws + bonusDraws;
      const dice = catalog.ruleset.variantFlags.actionResolutionMode === "dice_table" ||
        catalog.ruleset.variantFlags.diceBasedMissionResolution === true;
      const cards = catalog.actionCards ?? [];
      const extra = params.expandedDiceRows ?? [];
      const rows = dice ? [...cards, ...extra] : cards;
      const hasDeckComposition = !dice && params.deckComposition !== undefined;
      const knownDeck = hasDeckComposition || (dice ? rows.length === 36 : rows.length > 0);
      const matches = rows.filter(row => rescue
        ? [row.urban, row.special, row.wild].some(section => section.letters.includes(params.missionCode))
        : row[envDef!.actionSection].letters.includes(params.missionCode)).length;
      const probability = (k: number) =>
        hasDeckComposition
          ? computeReshuffleAwareMissionOdds({
              ...params.deckComposition!,
              ordinaryDraws: baseDraws,
              bonusDraws,
              minLetters: k,
            })
          : dice
            ? binomialAtLeastK(totalDraws, matches, k)
            : hypergeometricAtLeastK(rows.length, matches, Math.min(totalDraws, rows.length), k);
      const exactFraction = knownDeck ? probability(effectiveMinLetters) : undefined;
      if (!knownDeck) notes.push("Letter odds require the complete deck or dice table.");

      return {
        kind: "exact",
        value: {
          missionCode: params.missionCode,
          bonusDraws,
          ...(exactFraction && { exactFraction }),
          breakdown: {
            title: `${missionDef.name} (${params.missionCode})`,
            baseLabel: `${baseDraws} base draw(s) + ${bonusDraws} bonus draw(s)`,
            terms,
            finalColumnOrTarget: `${effectiveMinLetters}-${missionDef.maxLetters} ${params.missionCode}`,
            ...(exactFraction && { probability: exactFraction, percentage: fractionToPercentage(exactFraction) }),
            notes,
          },
          singleLetterProbabilities: knownDeck ? [{ letters: 1, probability: probability(1) }] : [],
        },
      };
    },

    // 9. previewContinueMission (v5 §5.2 exact 4 conditional copy branches; U-P2-9)
    previewContinueMission(view, catalog, params): Preview<ContinueMissionPreview> {
      const loc = findEnviron(view, params.environId);
      const envDef = findEnvironDef(catalog, params.environId);
      if (loc === undefined || envDef === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const group = loc.environ.missionGroups.find((g) => g.id === params.groupId);
      if (group === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const bankedShift = group.accumulatedLetters;
      const loyaltyLocked = isLoyaltyLocked(loc.planet.controlState);
      const isInsurgentUnlockerOnUnlockedPlanet =
        group.role === "insurgent" &&
        (group.missionCode === "D" || group.missionCode === "C") &&
        !loyaltyLocked;

      if (!isInsurgentUnlockerOnUnlockedPlanet) {
        const missionDef = findMission(catalog, group.missionCode, group.role);
        const missionName = missionDef?.name ?? group.missionCode;
        const summaryNote =
          loyaltyLocked && (group.missionCode === "D" || group.missionCode === "C")
            ? `Planet loyalty is locked; banking resolves ${missionName} (${group.missionCode}) at ${bankedShift} letter(s).`
            : `Banking now resolves ${missionName} (${group.missionCode}) at ${bankedShift} letter(s); continuing risks more draws for a higher tier.`;
        return {
          kind: "exact",
          value: {
            missionCode: group.missionCode,
            stepsToUnrest: 0,
            bankedShift,
            otherUnlockersRemaining: false,
            drawsRemainingForRebellion: 0,
            summaryNote,
          },
        };
      }

      const loyalty = loc.planet.loyalty ?? 0;
      const stepsToUnrest = Math.max(0, loyalty - -2);
      const otherUnlockersRemaining = loc.environ.missionGroups.some(
        (g) =>
          g.id !== group.id &&
          g.role === group.role &&
          !g.aborted &&
          (g.missionCode === "D" || g.missionCode === "C"),
      );
      const hasStartRebellion = loc.environ.missionGroups.some(
        (g) => g.role === "insurgent" && !g.aborted && g.missionCode === "R",
      );

      let drawsRemainingForRebellion = 0;
      if (hasStartRebellion) {
        // Only the C2 cursor survives reshuffles. A banking prompt belongs to one group.
        const prompts = view.visiblePrompts ?? [];
        const cursor = prompts.find((p) =>
          p.kind === "missions.bankOrContinue" && p.role === group.role &&
          p.context["environId"] === params.environId && p.context["groupId"] === group.id,
        ) ?? prompts.find((p) =>
          p.kind === "missions.drawOrStop" && p.role === group.role &&
          p.context["environId"] === params.environId &&
          (p.context["groupId"] === undefined || p.context["groupId"] === group.id),
        );
        const count = cursor?.context["drawCount"];
        const limit = cursor?.context["drawLimit"];
        if (
          typeof count !== "number" || !Number.isSafeInteger(count) ||
          typeof limit !== "number" || !Number.isSafeInteger(limit) ||
          limit < 1 || count < (cursor?.kind === "missions.bankOrContinue" ? 1 : 0) || count > limit
        ) {
          return { kind: "unknown", reason: "incomplete_draft" };
        }
        drawsRemainingForRebellion = limit - count;
      }

      const remainingAfterBank = Math.max(0, stepsToUnrest - bankedShift);
      let summaryNote: string;
      if (remainingAfterBank === 0 && drawsRemainingForRebellion > 0) {
        summaryNote =
          "Bank now to unlock Start Rebellion. Continuing keeps it locked for now.";
      } else if (remainingAfterBank === 0 && drawsRemainingForRebellion === 0) {
        summaryNote =
          "Bank now to reach Unrest (no draws left to complete Start Rebellion this turn).";
      } else if (otherUnlockersRemaining) {
        summaryNote = `Still ${remainingAfterBank} step(s) short. Coup/Diplomacy could finish the unlock.`;
      } else {
        summaryNote = `Banking now leaves loyalty ${remainingAfterBank} step(s) short. Start Rebellion will stay locked.`;
      }

      return {
        kind: "exact",
        value: {
          missionCode: group.missionCode,
          stepsToUnrest,
          bankedShift,
          otherUnlockersRemaining,
          drawsRemainingForRebellion,
          summaryNote,
        },
      };
    },

    // 10. previewLossAllocation
    previewLossAllocation(view, catalog, params): Preview<LossAllocationPreview> {
      const loc = findEnviron(view, params.environId);
      if (loc === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const isProvince = catalog.ruleset.tier === "province";
      const friendlyUnits = loc.environ.military.filter(
        (m): m is Extract<typeof m, { readonly kind: "revealed_unit" }> =>
          m.kind === "revealed_unit" && m.role === view.viewerRole,
      );
      const isSpecialist = (templateId: string): boolean => {
        if (!isProvince) return false;
        const tpl = findUnitTemplate(catalog, templateId);
        return tpl !== undefined && resolveEffectiveUnitTemplate(tpl, "province").unitClass === "specialist_ambush";
      };
      const effCombatOf = (u: Extract<(typeof loc.environ.military)[number], { readonly kind: "revealed_unit" }>): number => {
        if (!isProvince) return u.environCombat;
        const tpl = findUnitTemplate(catalog, u.templateId);
        return tpl !== undefined ? resolveEffectiveUnitTemplate(tpl, "province").environCombat : u.environCombat;
      };
      const ordinaryUnits = isProvince
        ? friendlyUnits.filter((u) => !isSpecialist(u.templateId) && effCombatOf(u) > 0)
        : friendlyUnits;
      const eligibleUnits = isProvince && ordinaryUnits.length > 0 ? ordinaryUnits : friendlyUnits;
      const eligibleIds = new Set(eligibleUnits.map((u) => u.unitId));

      const weights = eligibleUnits.map((u) => effCombatOf(u));
      const maxFeasibleRemoval = maxSubsetSumAtMost(weights, params.lossCeiling);
      const selectedSet = new Set(params.selectedUnitIds);
      let selectedStrength = 0;
      let selectedExcludedSpecialist = false;
      for (const u of friendlyUnits) {
        if (!selectedSet.has(u.unitId)) continue;
        if (isProvince && ordinaryUnits.length > 0 && !eligibleIds.has(u.unitId)) {
          selectedExcludedSpecialist = true;
          continue;
        }
        selectedStrength += effCombatOf(u);
      }

      let valid = true;
      let reason: string | null = null;
      if (selectedExcludedSpecialist) {
        valid = false;
        reason = "Specialist ambush units cannot soak voluntary losses in a mixed stack.";
      } else if (selectedStrength > params.lossCeiling) {
        valid = false;
        reason = `Selected strength (${selectedStrength}) exceeds loss ceiling (${params.lossCeiling}).`;
      } else if (selectedStrength < maxFeasibleRemoval) {
        valid = false;
        reason = `Must remove maximum feasible strength (${maxFeasibleRemoval}) without exceeding ceiling (${params.lossCeiling}).`;
      }

      return {
        kind: "exact",
        value: {
          lossCeiling: params.lossCeiling,
          maxFeasibleRemoval,
          selectedStrength,
          valid,
          reason,
        },
      };
    },

    // 11. explainPlanetControl (accurately reads popular_surge!)
    explainPlanetControl(view, catalog, planetId): Preview<PlanetControlExplanation> {
      const planet = findPlanet(view, planetId);
      const planetDef = findPlanetDef(catalog, planetId);
      if (planet === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const loyaltyLocked = isLoyaltyLocked(planet.controlState);
      const nextTransitionRequirements: string[] = [];
      if (planet.controlState === "hegemony_controlled") {
        nextTransitionRequirements.push("Shift loyalty to Unrest (-2) and complete Start Rebellion (R).");
      } else if (planet.controlState === "rebellion") {
        nextTransitionRequirements.push(
          (catalog.ruleset.variantFlags.alternateControlConversion ?? catalog.ruleset.variantFlags.rebellionControlIgnoresPdb)
            ? "Only Insurgent military must be present. Defense base status is ignored."
            : "The defense base must be up with no Hegemony military present.",
        );
        nextTransitionRequirements.push("Or Hegemony completes Stop Rebellion (2 R).");
      } else if (planet.controlState === "insurgent_controlled") {
        nextTransitionRequirements.push("Hegemony must complete Stop Rebellion (2 R) to end Insurgent control.");
      } else if (planet.controlState === "rebellion_stopped") {
        nextTransitionRequirements.push(
          "Instant transition to Hegemony Controlled as soon as ONLY Hegemony military occupies the planet (Note 3).",
        );
        nextTransitionRequirements.push("Or Insurgent completes Start Rebellion (R) at Unrest.");
      }

      const nextBaseRepairParity: "odd" | "even" | null =
        planet.actualController === "insurgent" || planet.controlState === "rebellion"
          ? "odd"
          : planet.actualController === "hegemony"
            ? "even"
            : null;

      const yieldByEnv = computeRebellionEnvironFp(planet, planetDef);
      const estimatedRebellionYieldFp = Object.values(yieldByEnv).reduce((a, b) => a + b, 0);

      return {
        kind: "exact",
        value: {
          planetId,
          controlState: planet.controlState,
          actualController: planet.actualController,
          loyalty: planet.loyalty,
          loyaltyLocked,
          nextTransitionRequirements,
          nextBaseRepairParity,
          estimatedRebellionYieldFp,
        },
      };
    },

    // 12. previewRebellion
    previewRebellion(view, catalog, planetId): Preview<RebellionPreview> {
      const planet = findPlanet(view, planetId);
      const planetDef = findPlanetDef(catalog, planetId);
      if (planet === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }

      const environResourceFp = computeRebellionEnvironFp(planet, planetDef);
      const immediateCombatEnvironIds: EnvironId[] = [];
      for (const env of planet.environs) {
        const yieldFp = environResourceFp[env.id] ?? 0;
        const hasHegMil = env.military.some((m) => m.role === "hegemony");
        if (yieldFp > 0 && hasHegMil) {
          immediateCombatEnvironIds.push(env.id);
        }
      }

      return {
        kind: "exact",
        value: {
          planetId,
          popularSurgeActive: planet.popularSurgeEnvironId !== null,
          environResourceFp,
          immediateCombatEnvironIds,
        },
      };
    },

    // 13. previewReorganization
    previewReorganization(view, catalog, params): Preview<ReorganizationPreview> {
      const loc = findEnviron(view, params.environId);
      const envDef = findEnvironDef(catalog, params.environId);
      if (loc === undefined || envDef === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const own = loc.environ.military.filter(m => m.role === view.viewerRole);
      const visible = own.flatMap(m => {
        if (m.kind !== "revealed_unit") return [];
        const unitClass = catalog.ruleset.tier === "province" ? findUnitTemplate(catalog, m.templateId)?.unitClass : undefined;
        return [{ id: m.unitId, role: m.role, status: "on_map", environId: params.environId, ...(unitClass && { unitClass }) }];
      });
      const militaryCount = computeEnvironStackingUsage(visible, params.environId, view.viewerRole) +
        own.reduce((sum, m) => sum + (m.kind === "concealed_stack" ? m.count : 0), 0);
      const stackingLimit = envDef.size;
      const overflowCount = Math.max(0, militaryCount - stackingLimit);
      const missionOps = params.missionStackOperativeIds
        .map((id) => findOperative(view, id))
        .filter((o): o is ObservedOperative => o !== undefined);
      const contagionTriggered =
        missionOps.some((o) => o.detected) && missionOps.some((o) => !o.detected);

      return {
        kind: "exact",
        value: {
          environId: params.environId,
          militaryCount,
          stackingLimit,
          overflowCount,
          contagionTriggered,
        },
      };
    },

    // 14. previewControlChange
    previewControlChange(view, catalog, params): Preview<ControlChangePreview> {
      const planet = findPlanet(view, params.planetId);
      if (planet === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      let hegCount = 0;
      let insCount = 0;
      for (const env of planet.environs) {
        for (const m of env.military) {
          const n = m.kind === "revealed_unit" ? 1 : m.count;
          if (m.role === "hegemony") hegCount += n;
          else insCount += n;
        }
      }
      const beforeController: ActualController = planet.actualController;
      const nextControlState =
        (params.actionSummary["controlState"] as PlanetControlState | undefined) ?? planet.controlState;
      const nextPdbStatus =
        (params.actionSummary["pdbStatus"] as PdbStatus | undefined) ?? planet.pdbStatus;
      const nextHeg = hegCount + Number(params.actionSummary["hegemonyMilitaryDelta"] ?? 0);
      const nextIns = insCount + Number(params.actionSummary["insurgentMilitaryDelta"] ?? 0);

      const afterController = computeActualController(
        nextControlState,
        nextPdbStatus,
        Math.max(0, nextHeg),
        Math.max(0, nextIns),
        catalog.ruleset,
      );
      const notes: string[] = [];
      if (beforeController !== afterController) {
        notes.push(`Planet control changes from ${beforeController} to ${afterController}.`);
      }

      return {
        kind: "exact",
        value: {
          planetId: params.planetId,
          beforeController,
          afterController,
          notes,
        },
      };
    },

    // 15. previewItemUse
    previewItemUse(view, catalog, params): Preview<ItemUsePreview> {
      const def = findPossession(catalog, params.possessionId);
      if (def === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const mode = def.modes.find((m) => m.id === params.modeId);
      if (mode === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const privateToViewer = isViewerPersonalItem(view, params.possessionId);
      const breakdownProbability: Fraction | null =
        mode.durability.kind === "breakdown"
          ? makeFraction(mode.durability.failOn.length, 6)
          : null;
      const inoperative = catalog.ruleset.tier === "province" && resolveProvincePossessionDurability(def, mode.durability, true).inoperative;
      const durabilityNote =
        mode.durability.kind === "single_use"
          ? "Single use (returns to deck)."
          : mode.durability.kind === "breakdown"
            ? `${inoperative ? "Becomes inoperative" : "Breaks down"} on ${mode.durability.failOn.join(",")} (${mode.durability.rollCadence}).`
            : "Permanent.";

      return {
        kind: "exact",
        value: {
          possessionId: params.possessionId,
          modeId: params.modeId,
          privateToViewer,
          breakdownProbability,
          summary: `${def.name} — ${mode.label}. ${durabilityNote}${privateToViewer ? " Only you can see this." : ""}`,
        },
      };
    },

    // 16. explainMissionEligibility
    explainMissionEligibility(view, catalog, params): Preview<MissionEligibilityExplanation> {
      const loc = findEnviron(view, params.environId);
      const envDef = findEnvironDef(catalog, params.environId);
      if (loc === undefined || envDef === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const role = view.turnContext?.activeTurnRole ?? view.viewerRole;
      const missionDef = findMission(catalog, params.missionCode, role);
      const reasons: string[] = [];

      if (missionDef === undefined) {
        reasons.push(`Mission ${params.missionCode} is not available to ${role}.`);
      } else {
        if (!missionDef.availableTiers.includes(catalog.ruleset.tier)) {
          reasons.push(`Mission ${params.missionCode} is not available in ${catalog.ruleset.tier} tier.`);
        }
        if (
          loc.environ.missionGroups.some(
            (g) => g.role === role && g.missionCode === params.missionCode && !g.aborted,
          )
        ) {
          reasons.push(`Mission ${params.missionCode} is already assigned in this Environ.`);
        }
        if (params.memberIds.length === 0) {
          reasons.push("Requires at least 1 mission-stack operative.");
        }
        for (const id of params.memberIds) {
          const op = loc.environ.operatives.find((o) => o.id === id);
          if (op === undefined || op.role !== role || op.lane !== "mission_stack") {
            reasons.push(`Operative ${id} is not in this Environ's mission stack.`);
          } else if (op.disabledThisPhase) {
            reasons.push(`Operative ${id} is disabled this phase.`);
          }
        }
        if (params.missionCode === "C" && envDef.coupRating === null) {
          reasons.push("Environ has no Coup Rating.");
        }
        if (params.missionCode === "C" && loc.planet.coupMarker) {
          reasons.push("Planet already has a permanent Coup marker.");
        }
        if (
          params.missionCode === "R" &&
          role === "insurgent" &&
          (loc.planet.controlState === "rebellion" || loc.planet.controlState === "insurgent_controlled")
        ) {
          reasons.push("Planet is already in rebellion or insurgent controlled.");
        }
        if (
          params.missionCode === "R" &&
          role === "hegemony" &&
          loc.planet.controlState !== "rebellion" &&
          loc.planet.controlState !== "insurgent_controlled"
        ) {
          reasons.push("Stop Rebellion requires a planet in rebellion or insurgent controlled.");
        }
      }

      return {
        kind: "exact",
        value: {
          missionCode: params.missionCode,
          eligible: reasons.length === 0,
          reasons,
        },
      };
    },

    // 17. explainHealing (ERR-21 prisoner natural healing + active start-of-turn healing incl. orbit & drift)
    explainHealing(view, catalog, operativeId): Preview<HealingExplanation> {
      const located = findOperativeWithLocation(view, operativeId);
      if (located === undefined) {
        return { kind: "unknown", reason: "not_applicable" };
      }
      const { op } = located;
      if (op.wounds <= 0) {
        return {
          kind: "exact",
          value: {
            operativeId,
            eligibleForNaturalHealing: false,
            eligibleForActiveHealing: false,
            reason: "Operative has no wounds.",
          },
        };
      }
      const eligibleForNaturalHealing =
        op.lane !== "eliminated" && op.lane !== "reserve" && !op.actedThisTurn;

      const inoperativeSet = getInoperativePossessionSet(view);
      const hasTurnStartHealSource = (allies: readonly ObservedOperative[]): boolean => {
        for (const ally of allies) {
          const c = findChar(catalog, ally.id);
          if (
            c?.traits?.some(
              (t) =>
                t.trigger === "turn_start" &&
                t.effects.some((e) => e.kind === "heal_operatives"),
            )
          ) {
            return true;
          }
          if (
            ally.ownedPossessionIds?.some(
              (pid) =>
                !inoperativeSet.has(pid) &&
                findPossession(catalog, pid)?.modes.some(
                  (m) =>
                    m.trigger === "turn_start" &&
                    m.effects.some((e) => e.kind === "heal_operatives"),
                ),
            )
          ) {
            return true;
          }
        }
        return false;
      };

      let eligibleForActiveHealing = false;
      if (op.lane === "military_stack" || op.lane === "mission_stack") {
        if (located.kind === "surface") {
          const loc = findEnviron(view, located.environId);
          if (loc !== undefined) {
            eligibleForActiveHealing = hasTurnStartHealSource(
              loc.environ.operatives.filter((o) => o.role === op.role && o.lane === op.lane),
            );
          }
        } else if (located.kind === "orbit") {
          eligibleForActiveHealing = hasTurnStartHealSource(
            located.orbit.operatives.filter((o) => o.role === op.role && o.lane === op.lane),
          );
        } else if (located.kind === "drift") {
          const driftAllowed =
            catalog.ruleset.corrections.driftAllowsMaintenanceActions ??
            catalog.ruleset.corrections.clarificationProfile !== "strict_baseline";
          if (driftAllowed) {
            eligibleForActiveHealing = hasTurnStartHealSource(
              located.driftStack.operatives.filter(
                (o) =>
                  o.role === op.role &&
                  (o.lane === "military_stack" || o.lane === "mission_stack"),
              ),
            );
          }
        }
      }

      const reason =
        op.lane === "prisoner"
          ? eligibleForNaturalHealing
            ? "Wounded prisoner heals naturally at end of owning player's turn (ERR-21)."
            : "Prisoner acted this turn and cannot heal naturally."
          : eligibleForNaturalHealing
            ? "Heals naturally at end of turn if idle."
            : "Acted this turn: won't heal naturally.";

      return {
        kind: "exact",
        value: {
          operativeId,
          eligibleForNaturalHealing,
          eligibleForActiveHealing,
          reason,
        },
      };
    },

    // 18. explainVictory (Province AST sole authority + orbital/drifting prisoners; Tier 1 unchanged)
    explainVictory(view, catalog): Preview<VictoryExplanation> {
      const planets = view.planets ?? [];
      let insControlled = 0;
      let hegControlled = 0;
      for (const p of planets) {
        if (p.actualController === "insurgent") insControlled += 1;
        if (p.actualController === "hegemony") hegControlled += 1;
      }

      const ast: VictoryConditionAstDef | undefined = catalog.victoryConditionAst;
      if (catalog.ruleset.tier === "province" && ast !== undefined) {
        const v2 = view as ObservedWithProvince;
        const allOps = getAllObservedOperatives(view);
        const retired = v2.province?.retiredSubstituteCountByRole ?? v2.retiredSubstituteCountByRole;
        const elimCounts = view.eliminatedOperativeCountsByRole ?? v2.eliminatedOperativesByRole;
        const terminal = view.terminalOutcome;
        const vpThreshold =
          ast.endOfGameScoring?.deadlineScoreThreshold?.minScore ??
          ast.runningTerritorialSchedule?.threshold ??
          0;

        if (terminal?.terminalScoreContributions !== undefined) {
          return {
            kind: "exact",
            value: {
              ...(terminal.winningPredicateId !== undefined
                ? { winningPredicateId: terminal.winningPredicateId }
                : {}),
              insurgentVp: terminal.finalVp.insurgent,
              contributions: terminal.terminalScoreContributions,
              vpThreshold,
              turn: view.turnContext?.turn ?? view.turn,
              turnLimit: view.turnContext?.turnLimit ?? catalog.turnLimit,
              insurgentInstantVictoryStatus: [
                `Insurgent-controlled planets: ${insControlled}/${planets.length}`,
              ],
              hegemonyInstantVictoryStatus: [
                `Hegemony-controlled planets: ${hegControlled}/${planets.length}`,
              ],
            },
          };
        }

        const homeworldPlanetIds = new Set(
          Object.values(catalog.populationHomeworlds ?? {}).flat(),
        );
        const firstCapitalId = catalog.provinces?.[0]?.capitalPlanetId;
        const capitalIds = new Set((catalog.provinces ?? []).map((pr) => pr.capitalPlanetId));

        let worldsBig = 0n;
        let captivesBig = 0n;
        let lossesBig = 0n;
        let intelligenceBig = 0n;
        let totalInsBig = 0n;

        const scoreTerritory = (
          subset: readonly ObservedPlanet[],
          role: Role,
          weights?: NonNullable<VictoryConditionAstDef["runningTerritorialSchedule"]>["weights"],
        ): bigint =>
          subset.reduce((sum, x) => {
            if (x.actualController !== role) return sum;
            if (!weights) return sum + 1n;
            const def = findPlanetDef(catalog, x.id);
            const w = def?.isCentralGovernmentSeat
              ? weights.centralSeat
              : firstCapitalId === x.id
                ? weights.firstProvinceCapital
                : (def?.isProvincialCapital ?? capitalIds.has(x.id))
                  ? weights.otherCapital
                  : homeworldPlanetIds.has(x.id)
                    ? weights.starFaringHomeworld
                    : weights.standardPlanet;
            return sum + BigInt(w);
          }, 0n);

        for (const entry of ast.endOfGameScoring?.schedules ?? []) {
          if (entry.scoringRole !== "insurgent") continue;
          const { subject, metric } = entry;
          const subset =
            subject.kind === "named_planet_ids"
              ? planets.filter((p) => subject.planetIds.includes(p.id))
              : planets;
          const targetRole: Role = "role" in subject ? subject.role : "hegemony";
          let count = 0n;
          switch (metric) {
            case "planets_in_control_state":
              count = BigInt(subset.filter((p) => entry.controlStates?.includes(p.controlState)).length);
              break;
            case "planets_at_loyalty":
              count = BigInt(
                subset.filter(
                  (p) =>
                    p.loyalty === entry.loyalty &&
                    !entry.excludeControlStates?.includes(p.controlState),
                ).length,
              );
              break;
            case "controlled_planets_weighted":
              count = scoreTerritory(
                subset,
                "insurgent",
                entry.planetClassWeights ?? ast.runningTerritorialSchedule?.weights,
              );
              break;
            case "named_planet_subset_controlled":
              count = scoreTerritory(subset, "insurgent");
              break;
            case "rebellions_active":
              count = BigInt(subset.filter((p) => p.controlState === "rebellion").length);
              break;
            case "political_loyalty_delta":
              count = subset.reduce((sum, p) => {
                const init = catalog.initialLoyaltyByPlanet?.[p.id];
                if (p.loyalty === null || init === undefined) return sum;
                return sum + BigInt(p.loyalty - init) * -1n;
              }, 0n);
              break;
            case "operatives_captured":
              count = BigInt(
                allOps.filter((o) => o.role === targetRole && o.lane === "prisoner").length,
              );
              break;
            case "operatives_eliminated": {
              const elimCount =
                elimCounts !== undefined
                  ? (elimCounts[targetRole] ?? 0)
                  : allOps.filter((o) => o.role === targetRole && o.lane === "eliminated").length +
                    (retired?.[targetRole] ?? 0);
              count = BigInt(elimCount);
              break;
            }
            case "intel_mission_vp_capped": {
              const intelRole: Role = "role" in subject ? subject.role : "insurgent";
              count = view.turnContext?.intelObjective[intelRole] ? 1n : 0n;
              break;
            }
            case "hq_revealed_status": {
              const hqView = v2.province?.hq ?? v2.hq;
              const hqRevealed =
                hqView !== undefined && "hqRevealed" in hqView ? hqView.hqRevealed : false;
              count = catalog.ruleset.hqMode !== "disabled" && hqRevealed ? 1n : 0n;
              break;
            }
          }
          const raw = count * BigInt(entry.weight);
          const cap = entry.cap === undefined ? undefined : BigInt(entry.cap);
          const clamped = cap === undefined ? raw : raw < -cap ? -cap : raw > cap ? cap : raw;
          totalInsBig += clamped;
          if (metric === "operatives_captured") captivesBig += clamped;
          else if (metric === "operatives_eliminated") lossesBig += clamped;
          else if (metric === "intel_mission_vp_capped") intelligenceBig += clamped;
          else worldsBig += clamped;
        }

        return {
          kind: "exact",
          value: {
            ...(terminal?.winningPredicateId !== undefined
              ? { winningPredicateId: terminal.winningPredicateId }
              : {}),
            insurgentVp: Number(totalInsBig),
            contributions: {
              worlds: Number(worldsBig),
              captives: Number(captivesBig),
              losses: Number(lossesBig),
              intelligence: Number(intelligenceBig),
            },
            vpThreshold,
            turn: view.turnContext?.turn ?? view.turn,
            turnLimit: view.turnContext?.turnLimit ?? catalog.turnLimit,
            insurgentInstantVictoryStatus: [
              `Insurgent-controlled planets: ${insControlled}/${planets.length}`,
            ],
            hegemonyInstantVictoryStatus: [
              `Hegemony-controlled planets: ${hegControlled}/${planets.length}`,
            ],
          },
        };
      }

      const sched = catalog.victorySchedule;
      let worlds = 0;
      let captives = 0;
      let losses = 0;
      let intelligence = 0;
      const elimCounts = view.eliminatedOperativeCountsByRole;

      for (const p of planets) {
        if (p.controlState === "insurgent_controlled") {
          worlds += sched.insurgentControlledPlanet;
        } else if (p.controlState === "rebellion") {
          worlds += sched.rebellionPlanet;
        } else if (p.loyalty === -2) {
          worlds += sched.unrestNonRebellionPlanet;
        } else if (p.loyalty === 2) {
          worlds += sched.patrioticPlanet;
        }

        for (const e of p.environs) {
          for (const o of e.operatives) {
            if (o.lane === "prisoner") {
              captives +=
                o.role === "hegemony"
                  ? sched.capturedEnemyOperative
                  : sched.capturedFriendlyOperative;
            } else if (elimCounts === undefined && o.lane === "eliminated") {
              losses +=
                o.role === "hegemony"
                  ? sched.killedEnemyOperative
                  : sched.killedFriendlyOperative;
            }
          }
        }
      }

      if (elimCounts !== undefined) {
        losses += (elimCounts.hegemony ?? 0) * sched.killedEnemyOperative;
        losses += (elimCounts.insurgent ?? 0) * sched.killedFriendlyOperative;
      }

      if (view.turnContext?.intelObjective.insurgent) {
        intelligence += sched.insurgentIntelObjective;
      }
      if (view.turnContext?.intelObjective.hegemony) {
        intelligence += sched.hegemonyIntelObjective;
      }

      return {
        kind: "exact",
        value: {
          insurgentVp: worlds + captives + losses + intelligence,
          contributions: { worlds, captives, losses, intelligence },
          vpThreshold: sched.vpThreshold,
          turn: view.turnContext?.turn ?? view.turn,
          turnLimit: view.turnContext?.turnLimit ?? catalog.turnLimit,
          insurgentInstantVictoryStatus: [
            `Insurgent-controlled planets: ${insControlled}/${planets.length}`,
          ],
          hegemonyInstantVictoryStatus: [
            `Hegemony-controlled planets: ${hegControlled}/${planets.length}`,
          ],
        },
      };
    },
  };
}

const DEFAULT_TIER1_QUERIES: RulesQuerySet = createRulesQuerySet();

export const previewDetectionOdds: RulesQuerySet["previewDetectionOdds"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewDetectionOdds(view, catalog, params);

export const previewDefenseFire: RulesQuerySet["previewDefenseFire"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewDefenseFire(view, catalog, params);

export const previewSearchOdds: RulesQuerySet["previewSearchOdds"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewSearchOdds(view, catalog, params);

export const previewExposure: RulesQuerySet["previewExposure"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewExposure(view, catalog, params);

export const previewMilitaryCombat: RulesQuerySet["previewMilitaryCombat"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewMilitaryCombat(view, catalog, params);

export const previewOperativeCombatRound: RulesQuerySet["previewOperativeCombatRound"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewOperativeCombatRound(view, catalog, params);

export const previewBreakOff: RulesQuerySet["previewBreakOff"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewBreakOff(view, catalog, params);

export const previewMissionSummary: RulesQuerySet["previewMissionSummary"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewMissionSummary(view, catalog, params);

export const previewContinueMission: RulesQuerySet["previewContinueMission"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewContinueMission(view, catalog, params);

export const previewLossAllocation: RulesQuerySet["previewLossAllocation"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewLossAllocation(view, catalog, params);

export const explainPlanetControl: RulesQuerySet["explainPlanetControl"] = (
  view,
  catalog,
  planetId,
) => DEFAULT_TIER1_QUERIES.explainPlanetControl(view, catalog, planetId);

export const previewRebellion: RulesQuerySet["previewRebellion"] = (
  view,
  catalog,
  planetId,
) => DEFAULT_TIER1_QUERIES.previewRebellion(view, catalog, planetId);

export const previewReorganization: RulesQuerySet["previewReorganization"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewReorganization(view, catalog, params);

export const previewControlChange: RulesQuerySet["previewControlChange"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewControlChange(view, catalog, params);

export const previewItemUse: RulesQuerySet["previewItemUse"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.previewItemUse(view, catalog, params);

export const explainMissionEligibility: RulesQuerySet["explainMissionEligibility"] = (
  view,
  catalog,
  params,
) => DEFAULT_TIER1_QUERIES.explainMissionEligibility(view, catalog, params);

export const explainHealing: RulesQuerySet["explainHealing"] = (
  view,
  catalog,
  operativeId,
) => DEFAULT_TIER1_QUERIES.explainHealing(view, catalog, operativeId);

export const explainVictory: RulesQuerySet["explainVictory"] = (view, catalog) =>
  DEFAULT_TIER1_QUERIES.explainVictory(view, catalog);

export { clampLoyalty } from "./tables.js";
export * from "./tables.js";
export * from "./reference-tables.js";
export * from "./types.js";
export * from "./province-queries.js";
export * from "./galactic-queries.js";
export * from "./conditions.js";
export * from "./province-phases.js";
export * from "./economy.js";
export * from "./stacking.js";
export * from "./possessions.js";
export * from "./hq-config.js";
export * from "./hq-facts.js";
export * from "./tables/pdb-space.js";
export * from "./tables/hyperjump.js";
export * from "./tables/military-crt.js";
export * from "./tables/detection.js";
export { lookupUnitSquadProfile, UNIT_SQUAD_CHART, SQUAD_TIERS, DEFAULT_SQUAD_CHART, strengthToSquadTier } from "./tables/squad.js";
