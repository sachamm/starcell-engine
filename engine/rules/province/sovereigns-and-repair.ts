import { resolveCharacterDef } from "../../core/character-resolve.js";
import { rollDieRouted } from "../../core/rng-adapter.js";
import type { GameState, MissionGroupState, PossessionState } from "../../core/state.js";
import { resolveEffectiveUnitTemplate, templateSupportsEnvironType, unitCanOccupySurface } from "../../core/unit-resolve.js";
import type { SpecialPurchaseTag } from "../../core/campaign.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import { allocateCreationOrdinal } from "../effects/helpers.js";
import { allocateEntityId, allocateFrameId, findEnvironDef, findPlanetDef, makePrompt } from "../politics/state-helpers.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import type { ProvinceBoard } from "./types.js";
import { createDominoTrigger, enqueueDominoTrigger } from "./domino.js";
import { clampLoyalty } from "../../core/loyalty.js";
import { computeTransportEvasion } from "../queries/tables/detection.js";
import type { EntityId, LoyaltyLevel, OperativeId, PlanetId, PossessionId, Role, TransportId } from "../../core/ids.js";
import type { SovereignRuntimeState } from "./types.js";

// --- 1. Sovereigns (`province.summonSovereign`) ---

export interface SummonSovereignInput {
  readonly sovereign: SovereignRuntimeState;
  readonly role: Role;
  readonly regionalControlledOrRebelliousCount: number;
  readonly currentHomePlanetLoyalty: LoyaltyLevel;
  readonly succeeded?: boolean;
  readonly letters?: number;
  readonly aborted?: boolean;
  readonly environId?: string;
  readonly homeResourceRating?: number;
  readonly homeControlState?: string;
  readonly allowRebellion?: boolean;
  readonly homePopulations?: readonly string[];
  readonly controlledOrRebelliousByPopulation?: Readonly<Record<string, number>>;
}

export interface SummonSovereignResult {
  readonly ok: true;
  readonly sovereign: SovereignRuntimeState;
  readonly beforeLoyalty: LoyaltyLevel;
  readonly afterLoyalty: LoyaltyLevel;
  /** Sovereign summoning NEVER triggers rebellion or domino cascade (RULES_SPEC_T2 §6 / ERR-09). */
  readonly triggersRebellion: false;
  readonly triggersDomino: false;
  readonly immobile: boolean;
  readonly grantBudget: number;
}

export interface ProvinceSpecialError {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export function validateSummonSovereign(
  sovereign: SovereignRuntimeState,
  role: Role,
  regionalControlledOrRebelliousCount: number,
): { readonly ok: true } | ProvinceSpecialError {
  if (sovereign.capturedOrRemoved || sovereign.assassinated) {
    return {
      ok: false,
      code: "SOVEREIGN_UNAVAILABLE",
      message: `Sovereign ${sovereign.sovereignId} has been removed or assassinated.`,
    };
  }
  if (sovereign.activated) {
    return {
      ok: false,
      code: "SOVEREIGN_ALREADY_ACTIVE",
      message: `Sovereign ${sovereign.sovereignId} is already active.`,
    };
  }
  if (!sovereign.alignmentEligibility.includes(role)) {
    return {
      ok: false,
      code: "SOVEREIGN_ALIGNMENT_INELIGIBLE",
      message: `Role ${role} is not eligible to summon sovereign ${sovereign.sovereignId}.`,
    };
  }
  if (regionalControlledOrRebelliousCount < sovereign.activationThreshold) {
    return {
      ok: false,
      code: "SOVEREIGN_THRESHOLD_NOT_MET",
      message: `Regional threshold ${sovereign.activationThreshold} not met (current: ${regionalControlledOrRebelliousCount}).`,
    };
  }
  return { ok: true };
}

export function resolveSummonSovereign(
  input: SummonSovereignInput,
): SummonSovereignResult | ProvinceSpecialError {
  const home = input.sovereign.homePopulationId ??
    (input.homePopulations?.length === 1 ? input.homePopulations[0] : undefined);
  if ((input.sovereign.homeEnvironId && input.environId !== input.sovereign.homeEnvironId) ||
      ((input.homePopulations?.length ?? 0) >= 2 && !home) ||
      (input.homeControlState === "rebellion" && !input.allowRebellion)) {
    return { ok: false, code: "INELIGIBLE_HOME", message: "Invalid sovereign home or control state." };
  }
  const err = validateSummonSovereign(
    input.sovereign,
    input.role,
    Math.max(input.regionalControlledOrRebelliousCount, home ? input.controlledOrRebelliousByPopulation?.[home] ?? 0 : 0),
  );
  if (!err.ok) return err;

  const threshold = input.sovereign.alignmentEligibility.length === 1 ? 1 : 2;
  const succeeded = !input.aborted && (input.letters !== undefined ? input.letters >= threshold : !!input.succeeded);
  const sign = (input.role === "insurgent") === succeeded ? -1 : 1;
  const afterLoyalty = input.homeControlState === "insurgent_controlled" || input.homeControlState === "rebellion"
    ? input.currentHomePlanetLoyalty : clampLoyalty(input.currentHomePlanetLoyalty + sign);

  return Object.freeze({
    ok: true,
    grantBudget: succeeded ? input.homeResourceRating ?? 0 : 0,
    sovereign: !succeeded ? input.sovereign : Object.freeze({
      ...input.sovereign,
      activated: true,
      activeRole: input.role,
    }),
    beforeLoyalty: input.currentHomePlanetLoyalty,
    afterLoyalty,
    triggersRebellion: false,
    triggersDomino: false,
    immobile: (input.sovereign.spaceLeadership ?? 0) <= 0,
  });
}

export function isSovereignEligibleForPreActivationAssassination(
  sovereign: SovereignRuntimeState,
): boolean {
  return !sovereign.activated && !sovereign.capturedOrRemoved && !sovereign.assassinated;
}

export function removeSovereignOnCapture(sovereign: SovereignRuntimeState): SovereignRuntimeState {
  return Object.freeze({
    ...sovereign,
    activated: false,
    activeRole: null,
    capturedOrRemoved: true,
  });
}

// --- 2. Homeworlds & Royalty Bonuses ---

export function sovereignDiplomacyDrawDelta(sovereign: SovereignRuntimeState, role: Role, environId: string, expanded = false): number {
  if (sovereign.assassinated || sovereign.capturedOrRemoved || sovereign.status === "removed" ||
      sovereign.status === "assassinated" || sovereign.homeEnvironId !== environId) return 0;
  if (sovereign.activated || sovereign.status === "summoned") {
    const controller = sovereign.controller ?? sovereign.activeRole;
    return expanded && controller ? (controller === role ? 2 : -2) : 0;
  }
  if (sovereign.alignmentEligibility.length !== 1) return 0;
  return sovereign.alignmentEligibility.includes(role) ? 2 : -2;
}

export interface HomeworldRoyaltyBonusInput {
  readonly missionCode?: import("../../core/ids.js").MissionCode;
  readonly royalHomePlanetIds?: readonly PlanetId[];
  readonly baseLeadership?: number;
  readonly planetId: PlanetId;
  readonly planetSovereignId?: EntityId | null;
  readonly homePlanetIds: readonly PlanetId[];
  readonly royalAffiliationIds?: readonly EntityId[];
}

export interface HomeworldRoyaltyBonusResult {
  readonly isHomeworld: boolean;
  readonly hasRoyalAffiliation: boolean;
  readonly missionDrawDelta: number;
  readonly leadershipBonus: number;
}


export function computeHomeworldRoyaltyBonus(
  input: HomeworldRoyaltyBonusInput,
): HomeworldRoyaltyBonusResult {
  const isHomeworld = input.homePlanetIds.includes(input.planetId);
  const hasRoyalAffiliation = input.royalHomePlanetIds?.includes(input.planetId) ??
    (input.planetSovereignId != null && input.royalAffiliationIds?.includes(input.planetSovereignId) === true);
  const code = input.missionCode ?? "E";
  const missionDrawDelta = code === "E" ? Number(isHomeworld) + Number(hasRoyalAffiliation)
    : ["A", "B", "F", "G", "P", "S", "H"].includes(code) ? Number(isHomeworld || hasRoyalAffiliation)
    : ["C", "D", "I", "R", "T"].includes(code) ? Number(hasRoyalAffiliation) : 0;
  const leadershipBonus = Number(hasRoyalAffiliation && (input.baseLeadership ?? 0) > 0);

  return Object.freeze({
    isHomeworld,
    hasRoyalAffiliation,
    missionDrawDelta,
    leadershipBonus,
  });
}

// --- 3. Possession & Transport Repair (`province.repairPossession`) ---

export interface RepairCheckInput {
  readonly isStartOfMissionPhase: boolean;
  readonly itemId: PossessionId | TransportId;
  readonly itemKind: "possession" | "transport";
  readonly damaged: boolean;
  readonly nonRepairable: boolean;
  readonly itemAlreadyAttemptedThisPhase: boolean;
  readonly repairerId: OperativeId;
  readonly repairerAttemptsThisPhase: number;
  readonly maxAttemptsPerRepairerPerPhase?: number;
  readonly repairerNavigation: number;
  readonly repairerIntelligence: number;
  readonly repairerIsElite: boolean;
  readonly traitBonus?: number;
  readonly autoRepairAllStacked?: boolean;
  readonly repairerKind?: "operative" | "military";
  readonly role?: Role;
  readonly die?: number;
}

export interface RepairCheckResult {
  readonly ok: true;
  readonly checkStat: "navigation" | "intelligence";
  readonly targetNumber: number;
  readonly die: number | null;
  readonly repaired: boolean;
}

/**
 * `province.repairPossession` (RULES_SPEC_T2 §3.4):
 * - Executed strictly at start of Mission Phase.
 * - Uses `navigation` for transports/ships and `intelligence` for possessions/objects.
 * - Enforces per-item cap (1 attempt/phase) and per-repairer cap (default 1 attempt/phase;
 *   automatic repairs ignore the repairer cap).
 * - Rejects non-repairable or undamaged items.
 */
export function resolvePossessionRepair(
  input: RepairCheckInput,
): RepairCheckResult | ProvinceSpecialError {
  if ((input.itemKind === "possession" && input.role === "hegemony") ||
      (input.repairerKind === "military" && (!input.repairerIsElite || input.itemKind !== "transport"))) {
    return { ok: false, code: "INELIGIBLE_REPAIRER", message: "Repairer cannot repair this item." };
  }
  if (!input.isStartOfMissionPhase) {
    return {
      ok: false,
      code: "WRONG_TIMING_WINDOW",
      message: "Possession/transport repair is only legal at the start of the Mission Phase.",
    };
  }
  if (!input.damaged) {
    return {
      ok: false,
      code: "ITEM_NOT_DAMAGED",
      message: `Item ${input.itemId} is not damaged.`,
    };
  }
  if (input.nonRepairable) {
    return {
      ok: false,
      code: "NON_REPAIRABLE_ITEM",
      message: `Item ${input.itemId} is non-repairable.`,
    };
  }
  if (input.itemAlreadyAttemptedThisPhase) {
    return {
      ok: false,
      code: "PER_ITEM_REPAIR_CAP_REACHED",
      message: `Item ${input.itemId} has already had a repair attempt this Mission Phase.`,
    };
  }
  if (input.autoRepairAllStacked) return {
    ok: true, repaired: true, targetNumber: 6, die: null,
    checkStat: input.itemKind === "transport" ? "navigation" : "intelligence",
  };
  const maxPerRepairer = Math.min(1, input.maxAttemptsPerRepairerPerPhase ?? 1);
  if (input.repairerAttemptsThisPhase >= maxPerRepairer) {
    return {
      ok: false,
      code: "PER_REPAIRER_CAP_REACHED",
      message: `Repairer ${input.repairerId} has reached their repair attempt cap for this phase.`,
    };
  }
  if (input.die === undefined || !Number.isInteger(input.die) || input.die < 1 || input.die > 6) {
    return {
      ok: false,
      code: "INVALID_DIE",
      message: `Repair die must be an integer in [1, 6], got ${input.die}.`,
    };
  }

  const checkStat = input.itemKind === "transport" ? "navigation" : "intelligence";
  const baseStat =
    checkStat === "navigation" ? input.repairerNavigation : input.repairerIntelligence;
  const targetNumber = Math.max(0, Math.min(6, baseStat + (input.traitBonus ?? 0)));

  return Object.freeze({
    ok: true,
    checkStat,
    targetNumber,
    die: input.die,
    repaired: input.die <= targetNumber,
  });
}

// --- 4. Orbital Prisoner Rescue (`province.orbitalRescue`) ---

export interface OrbitalRescueInput {
  readonly role: Role;
  readonly planetId: PlanetId;
  readonly orbitalRescueAlreadyUsedOnPlanetThisPhase: boolean;
  readonly hasFriendlyPersonalTransport: boolean;
  readonly pilotOwnsTransport: boolean;
  readonly pilotNavigation: number;
  readonly transportDamaged: boolean;
  readonly passengerCapacity: number;
  readonly passengerIds: readonly OperativeId[];
  readonly friendlyPrisonerInOrbit: boolean;
  readonly maneuver: number;
  readonly ignorePilotNavCap?: boolean;
  readonly transportOffense: number;
  readonly mishapDie?: number;
  readonly enforceSingleOrbitalRescuePerOrbit?: boolean;
  readonly missionSucceeded: boolean;
}

export interface OrbitalRescueResult {
  readonly ok: true;
  readonly drawMode: "bonus_only";
  readonly bonusDraws: number;
  readonly succeeded: boolean;
  readonly mishap: "none" | "damaged" | "destroyed_captured" | "destroyed_killed";
}

export function resolveOrbitalPrisonerRescue(
  input: OrbitalRescueInput,
): OrbitalRescueResult | ProvinceSpecialError {
  if (input.enforceSingleOrbitalRescuePerOrbit !== false && input.orbitalRescueAlreadyUsedOnPlanetThisPhase) {
    return {
      ok: false,
      code: "ORBITAL_RESCUE_CAP_EXCEEDED",
      message: `Orbital Prisoner Rescue is limited to at most 1 attempt per planet (${input.planetId}) per Mission Phase.`,
    };
  }
  if (!input.friendlyPrisonerInOrbit) {
    return {
      ok: false,
      code: "NO_PRISONER_PRESENT",
      message: `No friendly prisoner present at ${input.planetId} for orbital rescue.`,
    };
  }
  if (
    !input.hasFriendlyPersonalTransport ||
    !input.pilotOwnsTransport ||
    input.transportDamaged ||
    input.pilotNavigation < 2
  ) {
    return {
      ok: false,
      code: "INELIGIBLE_RESCUE_TRANSPORT",
      message: "Orbital Prisoner Rescue requires an undamaged friendly personal transport piloted by its owner with navigation >= 2.",
    };
  }
  if (input.passengerIds.length + 2 > input.passengerCapacity) {
    return {
      ok: false,
      code: "TRANSPORT_CAPACITY_EXCEEDED",
      message: `Passenger count (${input.passengerIds.length}) exceeds transport capacity (${input.passengerCapacity}).`,
    };
  }

  const die = input.missionSucceeded ? 1 : input.mishapDie;
  if (die === undefined || !Number.isInteger(die) || die < 1 || die > 6) {
    return { ok: false, code: "INVALID_DIE", message: "A failed rescue requires a mishap die." };
  }
  return {
    ok: true, drawMode: "bonus_only",
    bonusDraws: computeTransportEvasion(input.maneuver, input.pilotNavigation, input.ignorePilotNavCap ?? false) + input.transportOffense,
    succeeded: input.missionSucceeded,
    mishap: die <= 3 ? "none" : die === 4 ? "damaged" : die === 5 ? "destroyed_captured" : "destroyed_killed",
  };
}

export function canMoveSovereign(sovereign: SovereignRuntimeState,
  from: { readonly planetId: PlanetId; readonly environId: string | null },
  to: { readonly planetId: PlanetId; readonly environId: string | null }): boolean {
  return sovereign.activated && !sovereign.capturedOrRemoved && !sovereign.assassinated &&
    (sovereign.spaceLeadership ?? 0) > 0 && from.planetId === sovereign.homePlanetId &&
    to.planetId === sovereign.homePlanetId &&
    ((from.environId === null && to.environId === sovereign.homeEnvironId) ||
     (to.environId === null && from.environId === sovereign.homeEnvironId));
}

interface RepairLedger {
  readonly repairedByThisTurn: readonly string[];
  readonly repairedItemsThisTurn: readonly string[];
}

interface Grant {
  readonly sovereignId: string;
  readonly role: Role;
  readonly environId: string;
}

export type MaintenanceBoard = ProvinceBoard & {
  readonly province: {
    readonly repairLedger?: RepairLedger;
    readonly pendingSovereignGrant?: Grant | null;
  };
};
type RepairItem = PossessionState & { readonly inoperative?: boolean; readonly nonRepairable?: boolean };

export function provinceRepairOptions(board: MaintenanceBoard, context: RuleContext) {
  const role = board.province.clock.activeRole;
  const ledger = board.province.repairLedger;
  const campaign = context.campaign;
  const { corrections } = context.ruleset.config;
  const drift = corrections.driftAllowsMaintenanceActions ?? corrections.clarificationProfile !== "strict_baseline";
  const options: { repairer: { kind: "operative"; operativeId: string } | { kind: "elite_unit"; unitId: string };
    itemId: string; itemKind: "transport" | "possession"; stat: number; automatic: boolean }[] = [];
  const available = (id: string) => !ledger?.repairedItemsThisTurn.includes(id);
  for (const op of Object.values(board.operatives)) {
    if (op.role !== role || op.disabledThisPhase || !["mission_stack", "military_stack"].includes(op.lane) ||
        (op.driftSystemId ? !drift : !op.environId && !op.planetId)) continue;
    const def = resolveCharacterDef(campaign, op);
    if (!def || (!def.autoRepairAllStacked && ledger?.repairedByThisTurn.includes(op.id))) continue;
    const base = { repairer: { kind: "operative" as const, operativeId: op.id }, automatic: !!def.autoRepairAllStacked };
    if (role === "insurgent") for (const item of Object.values(board.possessions) as RepairItem[]) {
      if (!item.inoperative || item.nonRepairable || item.zone !== "owned" || !available(item.id)) continue;
      const owner = item.ownerOperativeId && board.operatives[item.ownerOperativeId];
      if (!owner || owner.disabledThisPhase || owner.role !== role || owner.lane !== op.lane ||
          (owner.id !== op.id && !base.automatic) ||
          owner.environId !== op.environId || owner.planetId !== op.planetId ||
          owner.driftSystemId !== op.driftSystemId || owner.currentMilitaryUnitId !== op.currentMilitaryUnitId) continue;
      const spec = campaign.possessions.possessions.find(p => p.id === item.id);
      if (spec?.lifecycleMode === "repairable" && !spec.nonRepairable)
        options.push({ ...base, itemId: item.id, itemKind: "possession", stat: def.intelligence });
    }
    for (const tr of Object.values(board.transports)) {
      if (tr.role !== role || tr.ownerOperativeId !== op.id || !tr.damaged || tr.nonRepairable ||
          !available(tr.id) || !["on_map", "in_orbit", "in_drift"].includes(tr.zone) ||
          (tr.zone === "in_drift" && !drift) || campaign.possessions.transports.find(t => t.id === tr.id)?.nonRepairable) continue;
      options.push({ ...base, itemId: tr.id, itemKind: "transport", stat: def.navigation });
    }
  }
  for (const unit of Object.values(board.units)) {
    if (unit.role !== role || ledger?.repairedByThisTurn.includes(unit.id) ||
        !["on_map", "in_orbit", "in_drift"].includes(unit.status) || (unit.status === "in_drift" && !drift)) continue;
    const raw = campaign.units.find(t => t.id === unit.templateId);
    const def = raw && resolveEffectiveUnitTemplate(raw, "province");
    if (def?.unitClass !== "elite") continue;
    for (const tr of Object.values(board.transports)) {
      if (tr.role === role && tr.currentMilitaryUnitId === unit.id && tr.damaged && available(tr.id) &&
          tr.zone === unit.status && !tr.nonRepairable && !campaign.possessions.transports.find(t => t.id === tr.id)?.nonRepairable)
        options.push({ repairer: { kind: "elite_unit", unitId: unit.id }, itemId: tr.id, itemKind: "transport",
          stat: def.navigationRating ?? 0, automatic: false });
    }
  }
  return options;
}

const invalid = (state: GameState) => ({ state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } } as const);

export const handleProvinceRepairWindowFrame: FrameHandler<"province_repair_window"> = (state, frame, services, input) => {
  if (state.board?.province?.clock.phase !== "active_missions") return invalid(state);
  const board = state.board as MaintenanceBoard;
  const role = board.province.clock.activeRole;
  const options = provinceRepairOptions(board, services.context);
  const complete = { state, step: { kind: "complete", result: { ...frame, status: "completed", payload: {} } } } as const;
  if (input.kind !== "action") {
    if (!options.length) return complete;
    const result = makePrompt(state, role, "province.repairPossession", {
      eligibleOperativeIds: [...new Set(options.flatMap(o => o.repairer.kind === "operative" ? [o.repairer.operativeId] : []))],
      possessionIds: [...new Set(options.filter(o => o.itemKind === "possession").map(o => o.itemId))],
      canPass: true,
    });
    return { state: result.state, step: { kind: "await", frame, decision: { mode: "single", prompt: result.prompt } } };
  }
  if (input.role !== role || input.action.kind !== "province.repairPossession") return invalid(state);
  const p = input.action.payload;
  if (p["pass"] === true) return complete;
  const actor = p["repairer"] as Record<string, unknown> | undefined;
  const choice = options.find(o => o.itemId === p["itemId"] && o.itemKind === p["itemKind"] &&
    (o.repairer.kind === "operative" ? actor?.["kind"] === "operative" && actor["operativeId"] === o.repairer.operativeId :
      actor?.["kind"] === "elite_unit" && actor["unitId"] === o.repairer.unitId));
  if (!choice) return invalid(state);
  const { itemKind, itemId, repairer, stat, automatic } = choice;
  const repairerId = repairer.kind === "operative" ? repairer.operativeId : repairer.unitId;
  const declared = p["declaredItemIds"] ?? [];
  if (!Array.isArray(declared) || new Set(declared).size !== declared.length ||
      declared.some(id => !automatic || !options.some(o => o.itemKind === "possession" && o.itemId === id &&
        o.repairer.kind === "operative" && o.repairer.operativeId === repairerId))) return invalid(state);
  const attempted = [...new Set<string>([itemId, ...declared])];
  const draw = automatic ? undefined : rollDieRouted(state.rng, 6, { legacyStream: "dice", v3Domain: "combat" });
  const check = resolvePossessionRepair({ repairerId, role, itemId, itemKind, repairerNavigation: stat,
    repairerIntelligence: stat, repairerIsElite: repairer.kind === "elite_unit", autoRepairAllStacked: automatic,
    isStartOfMissionPhase: true, damaged: true, nonRepairable: false, itemAlreadyAttemptedThisPhase: false,
    repairerAttemptsThisPhase: 0, ...(draw && { die: draw.value }) });
  if (!check.ok) return invalid(state);
  const ledger = board.province.repairLedger;
  const repairLedger = { repairedByThisTurn: [...new Set([...ledger?.repairedByThisTurn ?? [], repairerId])],
    repairedItemsThisTurn: [...ledger?.repairedItemsThisTurn ?? [], ...attempted] };
  const possessions: Record<string, RepairItem> = { ...board.possessions };
  const transports = { ...board.transports };
  if (check.repaired) for (const id of attempted) {
    if (itemKind === "transport" && id === itemId) transports[id] = { ...transports[id]!, damaged: false };
    else possessions[id] = { ...possessions[id]!, inoperative: false };
  }
  const next: MaintenanceBoard = { ...board, possessions, transports, province: { ...board.province, repairLedger } };
  return { state: { ...state, rng: draw?.next ?? state.rng, board: next }, step: { kind: "continue", frame } };
};

export function eligibleProvinceSovereign(board: ProvinceBoard, context: RuleContext, role: Role, environId: string) {
  const def = context.campaign.sovereigns?.find(s => s.homeEnvironId === environId);
  if (!def || board.environs[environId]?.planetId !== def.homePlanetId) return;
  const sovereign = board.province.sovereigns[def.id];
  const planet = board.planets[def.homePlanetId];
  if (!sovereign || sovereign.status !== "unsummoned" || sovereign.homeEnvironId !== environId ||
      !sovereign.alignmentEligibility.includes(role) || sovereign.capturedOrRemoved || sovereign.assassinated ||
      !planet || (planet.controlState === "rebellion" &&
        !context.ruleset.config.variantFlags.expandedSovereignActivationAndPolitics)) return;
  const pops = findPlanetDef(context.campaign, def.homePlanetId)?.starFaringPopulations ?? [];
  const homePopulationId = def.homePopulationId ?? (pops.length === 1 ? pops[0] : undefined);
  if (homePopulationId ? !pops.includes(homePopulationId) : pops.length > 1) return;
  let regional = 0, matching = 0;
  for (const p of Object.values(board.province.planets)) {
    const control = board.planets[p.planetId]?.controlState;
    if (control !== "rebellion" && control !== "insurgent_controlled") continue;
    if (p.provinceId === def.provinceId) regional++;
    if (homePopulationId && p.starFaringPopulations.includes(homePopulationId)) matching++;
  }
  if (Math.max(regional, matching) < (sovereign.activationThreshold ?? 2)) return;
  return { ...sovereign, homeEnvironId: environId, ...(homePopulationId && { homePopulationId }),
    spaceLeadership: def.spaceLeadership ?? 0 };
}

export function canAssassinateProvinceSovereign(s: SovereignRuntimeState, role: Role, expanded = false) {
  return !s.capturedOrRemoved && !s.assassinated && (s.status === "unsummoned" ||
    (s.status === "summoned" && s.controller !== role && (expanded || !!s.detected)));
}

// Call only on a terminal mission path. The persisted group marker survives interrupted cleanup.
export function finalizeSummonSovereignOutcome(board: ProvinceBoard, context: RuleContext,
  group: MissionGroupState): MaintenanceBoard {
  const current = board.missionGroups[group.id] as (MissionGroupState & { summonFinalized?: boolean }) | undefined;
  if (!current || current.summonFinalized || current.missionCode !== "E" || group.missionCode !== "E" ||
      group.role !== current.role || group.environId !== current.environId) return board;
  const { role, environId } = group;
  const planetId = board.environs[environId]?.planetId;
  const planet = planetId && board.planets[planetId];
  if (!planet || !planetId) return board;
  const s = eligibleProvinceSovereign(board, context, role, environId);
  const surviving = group.memberIds.some(id => current.memberIds.includes(id) &&
    board.operatives[id]?.role === role && ["mission_stack", "military_stack"].includes(board.operatives[id]!.lane));
  const success = s && !group.aborted && !current.aborted && surviving &&
    group.accumulatedLetters >= (s.alignmentEligibility.length === 1 ? 1 : 2);
  const expanded = context.ruleset.config.variantFlags.expandedSovereignActivationAndPolitics;
  const inactive = planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled";
  const start = success && expanded && !inactive && role === "insurgent" && planet.loyalty === -2;
  const stop = success && expanded && inactive && role === "hegemony";
  const loyalty = inactive && !stop ? planet.loyalty :
    clampLoyalty(planet.loyalty + ((role === "insurgent") === !!success ? -1 : 1));
  const controlState = stop ? "rebellion_stopped" : planet.controlState;
  const finalized = { ...current, summonFinalized: true };
  let next: MaintenanceBoard = { ...board, missionGroups: { ...board.missionGroups, [group.id]: finalized },
    planets: { ...board.planets, [planetId]: { ...planet, loyalty, controlState } },
    province: { ...board.province, planets: { ...board.province.planets,
      [planetId]: { ...board.province.planets[planetId]!, loyalty, controlState } } } };
  if (!success || !s) return next;
  const sovereignId = s.sovereignId;
  const summoned: SovereignRuntimeState = { ...s, status: "summoned", activated: true, activeRole: role,
    controller: role, location: { kind: "environ", environId } };
  next = { ...next, activatedSovereignIds: [...board.activatedSovereignIds ?? [], sovereignId],
    province: { ...next.province, sovereigns: { ...board.province.sovereigns, [sovereignId]: summoned },
      pendingSovereignGrant: { sovereignId, role, environId } } };
  if (start || stop) {
    const { frameId, allocators } = allocateFrameId(next, "domino");
    next = enqueueDominoTrigger({ ...next, allocators }, context,
      { ...createDominoTrigger(next, context, frameId, 2, role, planetId), needsRebellionSpawn: !!start });
  }
  return next;
}


export function applySovereignGrant(board: MaintenanceBoard, context: RuleContext, scenarioId: string,
  purchases: readonly unknown[]): MaintenanceBoard | undefined {
  const grant = board.province.pendingSovereignGrant;
  if (!grant) return;
  const { role, sovereignId, environId } = grant;
  const sovereign = board.province.sovereigns[sovereignId];
  const env = findEnvironDef(context.campaign, environId);
  if (!env || sovereign?.status !== "summoned" || sovereign.controller !== role || sovereign.homeEnvironId !== environId) return;
  const scenario = context.campaign.scenarios.find(s => s.id === scenarioId);
  if (!scenario) return;
  const caps = scenario.specialPurchaseCapsByRole?.[role];
  const economy = board.province.economy;
  const pool = { ...economy.poolRemainingByTemplate };
  const used = { ...economy.purchasedCaps?.[role] };
  const templates = new Map(context.campaign.units.map(t => [t.id, resolveEffectiveUnitTemplate(t, "province")]));
  const units = { ...board.units };
  let capacity = env.size - computeEnvironStackingUsage(Object.values(units).map(u => ({
    ...u, unitClass: templates.get(u.templateId)?.unitClass ?? "ground",
  })), environId, role);
  let budget = BigInt(env.resourceRating);
  let ordinal = allocateCreationOrdinal(board);
  let allocators = board.allocators;
  const seen = new Set<string>();
  for (const raw of purchases) {
    if (!raw || typeof raw !== "object" || !("unitTemplateId" in raw) || !("count" in raw)) return;
    const { unitTemplateId: templateId, count } = raw;
    if (typeof templateId !== "string" || seen.has(templateId) || typeof count !== "number" ||
        !Number.isSafeInteger(count) || count <= 0 || count > (pool[templateId] ?? 0)) return;
    seen.add(templateId);
    const t = templates.get(templateId);
    if (!t || t.role !== role || !t.availableTiers.includes("province") ||
        (t.recruitmentSources && !t.recruitmentSources.includes("sovereign_local")) ||
        !templateSupportsEnvironType(t, env.environType) || !unitCanOccupySurface(t)) return;
    if (role === "insurgent" && (t.unitClass === "elite" ||
        (!env.resourceStarred && t.spaceCombat === 3 && [2, 4].includes(t.environCombat)))) return;
    budget -= BigInt(t.forcePointCost) * BigInt(count);
    if (t.unitClass !== "specialist_ambush") capacity -= count;
    if (budget < 0n || capacity < 0 || count > 250) return;
    const tags: SpecialPurchaseTag[] = [];
    if (t.unitClass === "elite" || t.unitClass === "specialist_ambush") tags.push(t.unitClass);
    if (t.atrocityCapabilities?.length) tags.push("atrocity");
    for (const tag of tags) {
      const cap = tag === "atrocity" && caps?.[tag] === undefined ? 0 : caps?.[tag];
      const total = (used[tag] ?? 0) + count;
      if (cap != null && total > cap) return;
      used[tag] = total;
    }
    pool[templateId] = pool[templateId]! - count;
    for (let i = 0; i < count; i++) {
      const allocated = allocateEntityId({ ...board, allocators }, "unit_" + role);
      allocators = allocated.allocators;
      units[allocated.entityId] = { id: allocated.entityId, role, templateId, environId, status: "on_map",
        environAffinity: env.environType, creationOrdinal: ordinal++, originEnvironId: environId,
        movedThisSegment: false, reactedThisSegment: false, revealed: true };
    }
  }
  return { ...board, units, allocators, province: { ...board.province, pendingSovereignGrant: null,
    economy: { ...economy, poolRemainingByTemplate: pool, unitPoolRemaining: pool,
      purchasedCaps: { ...economy.purchasedCaps, [role]: used } } } };
}

export const handleProvinceSovereignGrantFrame: FrameHandler<"province_sovereign_grant"> = (state, frame, services, input) => {
  if (!state.board?.province) return invalid(state);
  const board = state.board as MaintenanceBoard;
  const grant = board.province.pendingSovereignGrant;
  if (!grant) return invalid(state);
  const { role, sovereignId, environId } = grant;
  if (input.kind !== "action") {
    const result = makePrompt(state, role, "province.summonSovereign",
      { sovereignId, environId, planetId: board.environs[environId]!.planetId, canPass: true });
    return { state: result.state, step: { kind: "await", frame, decision: { mode: "single", prompt: result.prompt } } };
  }
  const p = input.action.payload;
  if (input.role !== role || input.action.kind !== "province.summonSovereign" ||
      p["role"] !== role || p["sovereignId"] !== sovereignId || p["environId"] !== environId ||
      !Array.isArray(p["purchases"])) return invalid(state);
  const next = applySovereignGrant(board, services.context, state.scenarioId, p["purchases"]);
  return next ? { state: { ...state, board: next },
    step: { kind: "complete", result: { ...frame, status: "completed", payload: {} } } } : invalid(state);
};
