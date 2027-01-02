/**
 * Phase 3.0 `determinize(obs, rules, particle, rng): SimState` & `projectSimStateForSide`.
 *
 * Supports Tier 1 (`star_system`), Tier 2 (`province`), Tier 3 (`galactic`), and all
 * `hqMode`s (`disabled`, `fixed_baseline`, `relocatable_extension` including
 * `unobservedRelocationDebits`).
 *
 * Guarantees Projection Consistency:
 * `projectSimStateForSide(determinize(obs, rules, particle, rng), obs.viewerRole, rules)`
 * deep-equals `obs` on all observable fields for every sampled `BeliefParticle`.
 */

import { deepCloneJson } from "../../core/canonical.js";
import { projectPromptContext } from "../../core/projection/prompt-allowlist.js";
import type { UnitTemplateDef, VictoryScheduleDef } from "../../core/campaign.js";
import type { HqMode } from "../../core/config.js";
import type { EnvironId, PlanetId, Role, UnitId, UnitTemplateId } from "../../core/ids.js";
import {
  buildManifestOrderMaps,
  toObservedStateV2,
  type ObservedConcealedStackV2,
  type ObservedEnvironV2,
  type ObservedHqViewV2,
  type ObservedHqTransitViewV2,
  type ObservedTransit,
  type ObservationEvent,
  type ObservedMilitaryEntryV2,
  type ObservedPlanetV2,
  type ObservedStateV2,
} from "../../core/observation.js";
import { resolveCharacterDef } from "../../core/character-resolve.js";
import { resolveEffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { applyProvinceFpDelta } from "../queries/economy.js";
import { HQ_IMMUTABLE_FACT_CAP } from "../queries/hq-facts.js";
import { getHqRelocationCost } from "../queries/hq-config.js";
import { determinizeProvinceConcealedStacks, resolveRecurringTurnFpAndRoutes } from "./province-determinize.js";
import type {
  AgentRng,
  BeliefParticle,
  PublicRules,
  RulesDeckState,
  RulesEnvironState,
  RulesHqState,
  RulesPlanetState,
  RulesProvinceState,
  RulesState,
  RulesUnitState,
  SimState,
} from "./types.js";

type ObservedState = Parameters<typeof toObservedStateV2>[0];
type ObservedRevealedUnit = Extract<ObservedMilitaryEntryV2, { kind: "revealed_unit" }>;
type Op = ObservedEnvironV2["operatives"][number] & { readonly inoperativePossessionIds?: readonly string[] };
type Group = ObservedEnvironV2["missionGroups"][number] & { readonly creationOrdinal?: number };
type EconomyView = NonNullable<ObservedStateV2["economy"]> & {
  readonly currentTurnAccrualByRole?: RulesProvinceState["currentTurnAccrualByRole"];
};
type ProvinceView = ObservedStateV2 & Pick<RulesProvinceState,
  "currentTurnAccrualByRole" | "hqSearchGroupsUsedThisPhase" | "searchersConsumedThisPhase" |
  "closedHqSweepEnvironIds" | "concealedNav2DeclaredThisSegment"> & { readonly economy?: EconomyView };

function computeMaxFeasibleLossRemoval(strengths: readonly number[], ceiling: number): number {
  const reachable = new Uint8Array(ceiling + 1);
  reachable[0] = 1;
  let best = 0;
  for (const strength of strengths) {
    if (strength <= 0) continue;
    for (let n = ceiling; n >= strength; n--) {
      if (reachable[n - strength]) {
        reachable[n] = 1;
        best = Math.max(n, best);
      }
    }
  }
  return best;
}

// Copy only named fields, retaining the wire distinction between absent and null.
function pick<T, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of keys) if (value[key] !== undefined) out[key] = deepCloneJson(value[key]);
  return out;
}

function projectSimOperative(op: Op, viewerRole: Role, possessionCountsVisible: boolean): Op {
  const visible = pick(op, ["id", "role", "characterDefId", "isSubstitute", "environId", "lane",
    "wounds", "detected", "actedThisTurn", "disabledThisPhase", "transportId", "transportDamaged",
    "transportPendingNonRepairableReturnAtCheckpoint", "guardedById"]);
  if (op.role === viewerRole) return Object.assign(visible, pick(op, ["statModifiers", "ownedPossessionIds",
    "possessionCount", "inoperativePossessionIds", "possessionModeUsesThisPhase"]));
  return Object.assign(visible, { ownedPossessionIds: null, possessionCount: possessionCountsVisible ? op.possessionCount : null });
}

function projectSimMissionGroup(group: Group, viewerRole: Role) {
  const visible = pick(group, ["id", "role", "missionDefId", "sovereignIds", "searchedThisPhase",
    "environId", "missionCode", "memberIds", "isCamp", "accumulatedLetters", "bonusDrawDelta", "aborted"]);
  if (group.role === viewerRole) Object.assign(visible, pick(group, ["targetOperativeId", "declaredPossessionIds"]));
  return visible;
}

function projectGroups(groups: readonly Group[], role: Role) {
  return groups.slice().sort((a, b) => (a.creationOrdinal ?? a.creationRank ?? 0) -
    (b.creationOrdinal ?? b.creationRank ?? 0)).map((group, creationRank) => {
    const visible = projectSimMissionGroup(group, role);
    if (group.creationOrdinal !== undefined || group.creationRank !== undefined) Object.assign(visible, { creationRank });
    return visible;
  });
}

function resolveFactionResourceCap(factions: PublicRules["catalog"]["factions"], role: Role) {
  const cap = factions.find(f => f.role === role)?.resourceCap;
  return cap !== undefined && Number.isSafeInteger(cap) && cap >= 0 ? cap : role === "insurgent" ? 199 : 99;
}

function provinceBalance(obs: ProvinceView, rules: PublicRules, particle: BeliefParticle, role: Role,
  publicEvents: readonly ObservationEvent[] = []) {
  const visible = obs.economy?.forcePointsByRole[role];
  if (visible !== undefined) return visible;
  if (role === "insurgent" && obs.hq.mode !== "disabled" && obs.hq.role === role &&
      obs.hq.privateBalance !== null) return obs.hq.privateBalance;
  if (obs.phase === "control_checkpoint_cooldown" || obs.phase === "game_over") return 0;
  const cap = resolveFactionResourceCap(rules.catalog.factions, role);
  const frozen = obs.currentTurnAccrualByRole?.[role] ?? obs.economy?.currentTurnAccrualByRole?.[role];
  const income = frozen ?? (rules.catalog.provinceSetup && !obs.phase.startsWith("setup")
    ? resolveRecurringTurnFpAndRoutes(role, obs.turn, rules.catalog, obs).fp : 0);
  const initial = applyProvinceFpDelta(0, income, cap);
  if (role !== "insurgent" || obs.hq.mode !== "relocatable_extension") return initial;

  // A compacted hypothesis has already replayed each public spend and adjustment
  // at its own floor/cap. Never apply a sampled debit to that balance twice.
  const table = particle.currentTurnTreasuryByHypothesis;
  const cost = getHqRelocationCost("province");
  const count = particle.currentTurnRelocationCount ?? Math.floor((particle.unobservedRelocationDebits ?? 0) / cost);
  if (table?.gameTurn === obs.turn) {
    const balance = table.balanceByRelocationCount[table.relocationBoundaryCrossed ? count : 0];
    if (balance !== undefined) return applyProvinceFpDelta(0, balance, cap);
  }
  // Without a compacted balance, replay a complete, viewer-authorized turn
  // prefix. Apply the debit once between the movement and post-init phases.
  let balance = initial;
  let debit = particle.unobservedRelocationDebits ?? count * cost;
  const early = new Set(["reinforcements_and_fp", "active_healing", "interplanetary_movement",
    "stationary_interception", "space_combat", "hq_transit_init"]);
  const events = publicEvents.filter(e => e.turn === obs.turn && e.seq <= obs.obsSeq).sort((a, b) => a.seq - b.seq);
  for (const { body, kind, phase } of events) {
    if (debit && (!early.has(phase) || body["activeTurnRole"] === "hegemony")) {
      balance = applyProvinceFpDelta(balance, -debit, cap);
      debit = 0;
    }
    if (body["role"] !== role) continue;
    if (kind === "resource.public_adjustment" && body["currency"] === "force_points" &&
        typeof body["delta"] === "number" && Number.isSafeInteger(body["delta"])) {
      balance = applyProvinceFpDelta(balance, body["delta"], cap);
    } else if (body["source"] === "off_map_fp" && typeof body["fpSpent"] === "number" &&
        Number.isSafeInteger(body["fpSpent"]) && body["fpSpent"] >= 0) {
      balance = applyProvinceFpDelta(balance, -body["fpSpent"], cap);
    }
  }
  return applyProvinceFpDelta(balance, -debit, cap);
}

type Site = { readonly environId: string; readonly planetId: string; readonly eligible: boolean };
type ProvinceHq = RulesHqState & {
  readonly ownerFactFields?: readonly string[];
  readonly inTransitDetail?: ObservedHqTransitViewV2 | null;
  readonly inTransit?: ObservedHqTransitViewV2 | null;
};

function provinceHq(obs: ProvinceView, particle: BeliefParticle, sites: readonly Site[], rng: AgentRng,
  insurgentPrivateBalance: number): ProvinceHq {
  const h = obs.hq;
  const common = {
    mode: h.mode, insurgentPrivateBalance, inTransitDestinationEnvironId: null, inTransitDestinationPlanetId: null,
    departureDetected: false, cooldownRemainingPlayerTurns: 0, locationEnvironId: null, locationPlanetId: null,
    hqRevealed: false, excludedPlanetIds: [], immutableFacts: [], unobservedRelocationDebits: 0,
  };
  if (h.mode === "disabled") return { ...common, exists: false, destroyed: false };
  const immutableFacts = (h.immutableFacts ?? []).map(f => pick(f, ["id", "kind", "turn", "playerTurnOrdinal",
    "planetId", "environId", "publicSearchStrength", "text"]));
  if (immutableFacts.length > HQ_IMMUTABLE_FACT_CAP) throw new RangeError("HQ fact window exceeds its public bound");
  const base = { ...common, immutableFacts, excludedPlanetIds: h.excludedPlanetIds?.slice() ?? [],
    destroyed: h.destroyed, exists: h.role === "insurgent" ? !h.destroyed : h.hqExists,
    ...pick(h, ["nextFactSeq"]), unobservedRelocationDebits: particle.unobservedRelocationDebits ??
      (particle.currentTurnRelocationCount ?? 0) * getHqRelocationCost("province") };
  if (h.role === "insurgent") {
    const tr = h.inTransitDetail ?? h.inTransit;
    return { ...base, ownerFactFields: Object.keys(h), ...pick(h, ["inTransitDetail", "inTransit", "locationEnvironId", "locationPlanetId",
      "hqRevealed", "cooldownRemainingPlayerTurns", "inTransitDestinationPlanetId"]),
      inTransitDestinationEnvironId: tr?.destinationEnvironId ?? (h.inTransitDestinationPlanetId ? particle.hqInTransitDestinationEnvironId ?? null : null),
      inTransitCourierPilotId: tr?.pilotId ?? tr?.courierOperativeId ?? null,
      inTransitCourierTransportId: tr?.transportId ?? tr?.courierTransportId ?? null,
      departureDetected: tr?.departureDetected ?? false,
      courierAlreadyDetected: tr?.courierAlreadyDetected ?? tr?.alreadyDetected ?? false,
      attemptBreakOffOnArrival: tr?.attemptBreakOffOnArrival ?? false,
      interruptedPendingCheckpoint: tr?.interruptedPendingCheckpoint ?? false };
  }
  if (!base.exists || base.destroyed) return base;
  const excluded = new Set(h.excludedPlanetIds);
  // Negative sweeps can miss. A confirmation only fixes the location until
  // another relocation opportunity, and transport sightings alone prove no HQ.
  let confirmed = h.mode === "fixed_baseline" ? h.disclosedLocationEnvironId : null;
  for (const fact of immutableFacts) {
    if (fact.kind === "planet_excluded" && fact.planetId) excluded.add(fact.planetId);
    if (fact.kind === "hq_confirmed" && fact.environId &&
        (h.mode === "fixed_baseline" || fact.playerTurnOrdinal === obs.playerTurnOrdinal)) confirmed = fact.environId;
  }
  const valid = sites.filter(s => s.eligible && !excluded.has(s.planetId));
  const matches = (id?: string | null, planet?: string | null) =>
    valid.filter(s => (!id || s.environId === id) && (!planet || s.planetId === planet));
  const relocating = h.mode === "relocatable_extension" &&
    (particle.hqInTransitDestinationEnvironId || particle.hqInTransitDestinationPlanetId);
  const destinations = relocating ? matches(particle.hqInTransitDestinationEnvironId,
    particle.hqInTransitDestinationPlanetId) : [];
  const pinned = confirmed ? matches(confirmed) : matches(particle.hqLocationEnvironId, particle.hqLocationPlanetId);
  const possible = pinned.length ? pinned : valid;
  const origins = possible.filter(s => destinations.length !== 1 || s !== destinations[0]);
  const candidates = origins.length ? origins : possible;
  const site = candidates.length > 1 ? candidates[rng.nextInt(candidates.length)] : candidates[0];
  const dest = destinations.find(s => s !== site);
  return { ...base, locationEnvironId: site?.environId ?? null, locationPlanetId: site?.planetId ?? null,
    hqRevealed: confirmed != null || (h.mode === "relocatable_extension" && !!particle.hqRevealed),
    cooldownRemainingPlayerTurns: particle.hqCooldownRemainingPlayerTurns ?? 0,
    ...(dest && { inTransitDestinationEnvironId: dest.environId, inTransitDestinationPlanetId: dest.planetId,
      inTransitCourierPilotId: particle.hqInTransitCourierPilotId ?? null,
      inTransitCourierTransportId: particle.hqInTransitCourierTransportId ?? null,
      departureDetected: !!particle.hqDepartureDetected, courierAlreadyDetected: !!particle.hqCourierAlreadyDetected,
      attemptBreakOffOnArrival: !!particle.hqAttemptBreakOffOnArrival,
      interruptedPendingCheckpoint: !!particle.hqInterruptedPendingCheckpoint }) };
}

// The wire format omits optional fields independently. Remember presence and
// public pool visibility, never a snapshot to return in place of live state.
type Province = RulesProvinceState & Pick<ObservedStateV2,
  "oncePerGameCreaturesUsed" | "archivedHqFacts" | "replayFloorObsSeq" |
  "ownerUnplacedOrOffMapFixedCounts" | "ownerUnplacedFixedAffinities" |
  "publicEliminatedUnitCountsByAffinity" | "publicScheduledReinforcementsDeliveredByAffinity"> & {
  readonly fields: readonly string[];
  readonly frozenPools?: Readonly<Record<string, number>>;
  readonly visiblePools?: readonly string[];
  readonly visibleBalances?: readonly string[];
  readonly economyAccrual?: boolean;
  readonly pendingOffMapReinforcements?: EconomyView["pendingOffMapReinforcements"];
  readonly stacks: Record<string, ObservedConcealedStackV2>;
};

function provinceState(obs: ProvinceView, rules: PublicRules, unitPoolRemaining: Record<string, number>): Province {
  const turnSlot = obs.turnSlot === 2 || (!obs.turnSlot && obs.activeTurnRole === "hegemony") ? 2 : 1;
  const strategicStage = obs.phase.startsWith("setup") ? "setup" : obs.phase.startsWith("control_checkpoint")
    ? "control_checkpoint" : obs.phase === "reinforcements_and_fp" ? "reinforcements" :
      obs.phase === "game_over" ? "game_over" : "player_turn";
  const roster = obs.pendingOffMapRoster;
  const empty = { operativeIds: [], transportIds: [] };
  const orbitGroups = deepCloneJson(obs.orbits ?? {});
  for (const box of Object.values(orbitGroups)) for (const group of box.missionGroups) {
    if (group.creationRank !== undefined) Object.assign(group, { creationOrdinal: group.creationRank });
  }
  const combat = obs.operativeCombatContinuation;
  return {
    fields: Object.keys(obs), stacks: {},
    clock: { turnSlot, strategicStage, playerTurnOrdinal: obs.playerTurnOrdinal ?? (obs.turn - 1) * 2 + turnSlot,
      activeRole: obs.activeTurnRole, phase: obs.phase as Province["clock"]["phase"],
      segment: strategicStage === "player_turn" ? obs.activeTurnRole + "_turn" : strategicStage },
    orbits: orbitGroups, driftStacks: deepCloneJson(obs.driftStacks ?? []),
    sovereigns: deepCloneJson(obs.sovereigns ?? []),
    ...pick(obs, ["retiredSubstituteCountByRole", "publicEliminatedUnitCountsByTemplate",
      "publicScheduledReinforcementsDeliveredByTemplate", "publicEliminatedUnitCountsByAffinity",
      "publicScheduledReinforcementsDeliveredByAffinity", "oncePerGameCreaturesUsed", "archivedHqFacts",
      "replayFloorObsSeq", "ownerUnplacedOrOffMapFixedCounts", "ownerUnplacedFixedAffinities",
      "inoperativePossessionIds", "itemRespondOptOutsByRole", "disclosedPossessionsByRole",
      "searchContinuation", "operativeCombatContinuation", "missionSelectionContinuation"]),
    concealedNav2DeclaredThisSegment: obs.concealedNav2DeclaredThisSegment ??
      (typeof obs.optionContext?.["concealedNav2DeclaredThisSegment"] === "boolean"
        ? obs.optionContext["concealedNav2DeclaredThisSegment"] : null),
    hqSearchGroupsUsedThisPhase: obs.hqSearchGroupsUsedThisPhase ?? (obs.resolvedSearchKeys ?? [])
      .filter(k => k.includes("::hq_sweep::")).map(k => k.replace("::hq_sweep::", "::")),
    searchersConsumedThisPhase: obs.searchersConsumedThisPhase ?? obs.consumedSearcherIds ?? [],
    ...(obs.closedHqSweepEnvironIds !== undefined
      ? { closedHqSweepEnvironIds: [...obs.closedHqSweepEnvironIds] }
      : {}),
    ...(combat && pick(combat, ["consecutiveNonProgressRounds", "frozenParticipantBonuses"])),
    ...(roster && { pendingOffMapRoster: deepCloneJson({ insurgent: roster.insurgent ?? empty, hegemony: roster.hegemony ?? empty }) }),
    ...(obs.pendingOffMapEntryByRole && { pendingOffMapEntryByRole:
      deepCloneJson(obs.pendingOffMapEntryByRole) as NonNullable<Province["pendingOffMapEntryByRole"]> }),
    ...(obs.hq.mode !== "disabled" && pick(obs.hq, ["nextFactSeq"])),
    ...pick(rules.catalog, ["provinceSetup"]),
    unitPoolRemaining: { ...obs.economy?.poolRemainingByTemplate, ...unitPoolRemaining },
    // A published pool may be frozen at its pre-purchase value.
    frozenPools: Object.fromEntries(Object.entries(obs.economy?.poolRemainingByTemplate ?? {})
      .filter(([id, count]) => unitPoolRemaining[id] !== undefined && unitPoolRemaining[id] !== count)),
    currentTurnAccrualByRole: obs.currentTurnAccrualByRole ?? obs.economy?.currentTurnAccrualByRole ?? {},
    ...(obs.economy && { ...pick(obs.economy, ["purchasedCaps", "pdbUpgradesThisTurn", "pendingOffMapReinforcements"]),
      visiblePools: Object.keys(obs.economy.poolRemainingByTemplate),
      visibleBalances: Object.keys(obs.economy.forcePointsByRole), economyAccrual: !!obs.economy.currentTurnAccrualByRole }),
  };
}

function confiscations(obs: ProvinceView, holders: readonly Op[]) {
  const combat = obs.operativeCombatContinuation;
  const entries: Record<string, NonNullable<RulesState["combatConfiscations"]>[string]> = {};
  const disclosed = obs.disclosedPossessionsByRole?.[obs.viewerRole] ?? [];
  const unavailable = new Set(disclosed.filter(d => d.disposition !== "held").map(d => d.possessionId));
  const metadata = combat?.confiscatedOwnerMetadata;
  for (const id of combat?.combatCaptiveIds ?? []) {
    const op = holders.find(o => o.id === id);
    const own = op?.role === obs.viewerRole || (!op && metadata?.[id] !== undefined);
    const owner = own ? metadata?.[id] : undefined;
    const ids = owner?.ownedPossessionIds ?? combat?.confiscatedByCaptive?.[id] ??
      disclosed.filter(d => d.disposition === "confiscated" && d.lastKnownOwnerOrCaptorId === id).map(d => d.possessionId);
    if (!ids.length && !owner) continue;
    for (const pid of ids) unavailable.add(pid);
    const ownerMetadata = Object.fromEntries(ids.map(pid => {
      const nested = owner as { ownerMetadata?: Record<string, unknown> } | undefined;
      const detail = nested?.ownerMetadata?.[pid] ?? metadata?.[pid] ?? owner;
      const record = detail as { inoperative?: boolean; usedThisPhaseCount?: Record<string, number> } | undefined;
      return [pid, { inoperative: record?.inoperative ?? (obs.inoperativePossessionIds?.includes(pid) ||
          disclosed.some(d => d.possessionId === pid && d.inoperative)),
        usedThisPhaseCount: record?.usedThisPhaseCount ?? op?.possessionModeUsesThisPhase?.[pid] ?? {} }];
    }));
    entries[id] = { ownedPossessionIds: ids.slice(), possessionCount: owner?.possessionCount ?? ids.length,
      ...(own && { ownerMetadata: deepCloneJson(ownerMetadata) }) };
  }
  return { entries, unavailable };
}

function buildProvinceUnits(obs: ProvinceView, province: Province, templates: Map<string, UnitTemplateDef>,
  assignments: Record<string, string[]>, units: Record<string, RulesUnitState>) {
  let seq = 0;
  const location = (key: string, entries: readonly ObservedMilitaryEntryV2[], place: Partial<RulesUnitState>) => {
    const ids: string[] = [];
    const targets = obs.optionContext?.["eligibleTargetIds"];
    const disclosed = obs.activeDecisionKind === "missions.chooseTarget" && obs.optionContext?.["targetKind"] === "unit" &&
      obs.optionContext["environId"] === place.environId && Array.isArray(targets)
      ? targets.filter((id): id is string => typeof id === "string" &&
        !entries.some(e => e.kind === "revealed_unit" && e.unitId === id)) : [];
    for (const entry of entries) {
      if (entry.kind === "revealed_unit") {
        const t = templates.get(entry.templateId)!;
        const temporary = entry.revealedThroughTurn !== undefined || entry.revealedThroughCombatScopeId !== undefined ||
          entry.revealedThroughSearchScopeId !== undefined || entry.revealedThroughHyperjumpTransitId !== undefined;
        units[entry.unitId] = {
          id: entry.unitId, environId: "", ...place,
          ...pick(entry, ["templateId", "role", "environCombat", "mobile", "spaceCombat", "environAffinity",
            "status", "loadedGroundUnitIds", "creationRank", "revealedThroughTurn", "revealedThroughCombatScopeId",
            "revealedThroughHyperjumpTransitId", "revealedThroughSearchScopeId"]),
          ...pick(t, ["unitClass"]), ...(entry.creationRank !== undefined && { creationOrdinal: entry.creationRank }),
          revealed: !t.hiddenStrength || (entry.role !== obs.viewerRole && !temporary),
        };
        ids.push(entry.unitId);
      } else {
        const stackKey = key + entry.role;
        province.stacks[stackKey] = deepCloneJson(entry);
        const choices = assignments[stackKey]!;
        for (const [index, templateId] of choices.entries()) {
          const t = templates.get(templateId)!;
          const id = disclosed.shift() ?? "sim_c_" + entry.role + "_" + ++seq;
          const cargo = entry.cargoGroups?.[index];
          units[id] = { id, templateId, environId: "", ...place, role: entry.role, revealed: false,
            environCombat: t.environCombat, mobile: t.mobile, spaceCombat: t.spaceCombat,
            ...pick(t, ["environAffinity", "unitClass"]), creationOrdinal: entries.length + index,
            concealedHandle: entry.handle, concealedFirstObservedSeq: entry.firstObservedSeq,
            ...(cargo && { loadedGroundUnitIds: cargo.cargoUnitIds.slice() }) };
          ids.push(id);
        }
      }
    }
    for (const id of ids) for (const cargo of units[id]!.loadedGroundUnitIds ?? []) {
      units[cargo] = { ...units[cargo]!, carrierUnitId: id };
    }
    return ids;
  };
  const surface = new Map<string, string[]>();
  for (const planet of obs.planets) for (const env of planet.environs) {
    surface.set(env.id, location(env.id + "::", env.military, { environId: env.id, planetId: planet.id }));
  }
  for (const box of Object.values(province.orbits)) {
    location("orbit:" + box.planetId + ":", box.military, { planetId: box.planetId, orbitalStackKind: "unintercepted" });
    const stack = box.interceptionStack;
    if (stack?.unitCount) location("orbit_interception:" + box.planetId + ":", [{
      kind: "concealed_stack", role: stack.role, count: stack.unitCount, handle: stack.stackHandle ?? "",
      firstObservedSeq: obs.obsSeq, environId: box.planetId,
    }], { planetId: box.planetId, orbitalStackKind: "interception" });
  }
  for (const d of province.driftStacks) location("drift:" + d.id + ":", d.military, { driftSystemId: d.systemId });
  return surface;
}

function projectProvinceMilitary(state: RulesState, viewer: Role, key: string, locationId: string,
  units: readonly RulesUnitState[]): ObservedMilitaryEntryV2[] {
  const p = state.province as Province;
  const result: ObservedMilitaryEntryV2[] = [];
  const hidden: RulesUnitState[] = [];
  for (const u of units.slice().sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0))) {
    const own = u.role === viewer;
    const temporary = (u.revealedThroughTurn ?? -1) >= state.turn || u.revealedThroughCombatScopeId ||
      u.revealedThroughHyperjumpTransitId || u.revealedThroughSearchScopeId;
    if (!own && !u.revealed && !temporary) {
      hidden.push(u);
      continue;
    }
    const entry: ObservedRevealedUnit = { kind: "revealed_unit", unitId: u.id, role: u.role,
      templateId: u.templateId, environCombat: u.environCombat, mobile: u.mobile };
    Object.assign(entry, pick(u, ["environAffinity", "spaceCombat", "status", "loadedGroundUnitIds"]));
    if (u.creationOrdinal !== undefined || u.creationRank !== undefined) Object.assign(entry, { creationRank: result.length });
    if (!own && !u.revealed) Object.assign(entry, pick(u, ["revealedThroughTurn", "revealedThroughCombatScopeId",
      "revealedThroughHyperjumpTransitId", "revealedThroughSearchScopeId"]));
    result.push(entry);
  }
  const first = hidden[0];
  if (first) {
    const source = p.stacks?.[key + first.role];
    const stack: ObservedConcealedStackV2 = { kind: "concealed_stack", role: first.role, count: hidden.length,
      environId: source?.environId ?? locationId, firstObservedSeq: first.concealedFirstObservedSeq ?? state.obsSeq,
      handle: first.concealedHandle ?? "h_" + first.role + "_" + state.obsSeq + "_" + key };
    if (source) Object.assign(stack, pick(source, ["hasAttachedMilitaryUnits", "cargoGroups"]));
    result.push(stack);
  }
  return result;
}

function projectProvince(state: RulesState, role: Role, counts: boolean): Partial<ProvinceView> {
  const p = state.province as Province;
  const original = state.viewerRole === role;
  const has = (field: string) => p.fields?.includes(field) ?? true;
  const ops = (list: readonly Op[]) => list.map(op => projectSimOperative(op, role, counts));
  const select = <T>(map: Partial<Record<Role, T>>) => map[role] === undefined ? {} : { [role]: deepCloneJson(map[role]) };
  const all = Object.values(state.units);
  const out: Partial<ProvinceView> = {};
  Object.assign(out, pick(p, ["retiredSubstituteCountByRole", "oncePerGameCreaturesUsed",
    "publicEliminatedUnitCountsByTemplate", "publicScheduledReinforcementsDeliveredByTemplate",
    "publicEliminatedUnitCountsByAffinity", "publicScheduledReinforcementsDeliveredByAffinity",
    "searchContinuation", "archivedHqFacts"]));
  if (has("turnSlot")) Object.assign(out, { turnSlot: p.clock.turnSlot });
  if (has("playerTurnOrdinal")) Object.assign(out, { playerTurnOrdinal: p.clock.playerTurnOrdinal });
  if (has("sovereigns")) Object.assign(out, pick(p, ["sovereigns"]));
  if (has("orbits")) Object.assign(out, { orbits: Object.fromEntries(Object.entries(p.orbits).map(([id, box]) => {
    const units = all.filter(u => u.planetId === box.planetId && u.orbitalStackKind === "unintercepted");
    return [id, Object.assign(pick(box, ["planetId", "transports", "interceptionStack"]), {
      military: projectProvinceMilitary(state, role, "orbit:" + id + ":", id, units),
      operatives: ops(box.operatives), missionGroups: projectGroups(box.missionGroups, role),
    })];
  })) });
  if (has("driftStacks")) Object.assign(out, { driftStacks: p.driftStacks.map(box =>
    Object.assign(pick(box, ["id", "systemId", "role", "driftState", "enteredPlayerTurnOrdinal", "transports"]), {
      operatives: ops(box.operatives),
      military: projectProvinceMilitary(state, role, "drift:" + box.id + ":", box.id,
        all.filter(u => u.driftSystemId === box.systemId && u.role === box.role &&
          box.military.some(e => e.kind === "revealed_unit" ? e.unitId === u.id : e.handle === u.concealedHandle))),
    })) });
  if (state.withheldRebels) Object.assign(out, { withheldUnits: state.withheldRebels.slice()
    .sort((a, b) => (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0)).map((u, creationRank) =>
      Object.assign(pick(u, ["templateId", "role", "environAffinity"]), {
        unitId: u.id, originEnvironId: u.environId || null, creationRank,
      })) });
  if (original) {
    Object.assign(out, pick(p, ["ownerUnplacedOrOffMapFixedCounts", "ownerUnplacedFixedAffinities", "replayFloorObsSeq"]));
    for (const k of ["concealedNav2DeclaredThisSegment", "hqSearchGroupsUsedThisPhase", "searchersConsumedThisPhase",
      "closedHqSweepEnvironIds", "currentTurnAccrualByRole"] as const) if (has(k)) Object.assign(out, pick(p, [k]));
  }
  if (p.inoperativePossessionIds) Object.assign(out, { inoperativePossessionIds: original ? p.inoperativePossessionIds.slice() : [] });
  if (p.itemRespondOptOutsByRole) Object.assign(out, { itemRespondOptOutsByRole: select(p.itemRespondOptOutsByRole) });
  if (p.pendingOffMapRoster && (original || p.pendingOffMapRoster[role]?.operativeIds.length ||
    p.pendingOffMapRoster[role]?.transportIds.length)) Object.assign(out, { pendingOffMapRoster: select(p.pendingOffMapRoster) });
  if (p.pendingOffMapEntryByRole?.[role]) Object.assign(out, { pendingOffMapEntryByRole: select(p.pendingOffMapEntryByRole) });
  if (p.disclosedPossessionsByRole) Object.assign(out, { disclosedPossessionsByRole: {
    insurgent: role === "insurgent" ? deepCloneJson(p.disclosedPossessionsByRole.insurgent) : [],
    hegemony: role === "hegemony" ? deepCloneJson(p.disclosedPossessionsByRole.hegemony) : [],
  } });
  const mission = p.missionSelectionContinuation;
  if (role === state.activeTurnRole && mission !== undefined) {
    Object.assign(out, { missionSelectionContinuation: mission && pick(mission, ["stage", "selectedEnvironId",
      "remainingEnvironIds", "completedEnvironIds", "assignRetryCount", "eligibleEnvironIds", "eligibleOperativeIds",
      "usableCampEnvironIds", "eligibleMissionCodes", "eligibleCampMissionCodes", "excludedMissionCodes",
      "missionCodesByEnviron", "activeOperativesLteStartingCount", "reservePoolNonEmpty", "planetId", "environId",
      "missionDefId", "groupId", "targetKind", "eligibleTargetIds", "remainingDominoCount"]) });
  }
  const combat = p.operativeCombatContinuation;
  if (combat !== undefined) {
    const visible = combat && pick(combat, ["combatScopeId", "source", "environId", "attackerRole", "defenderRole",
      "round", "weaponMode", "objective", "creatureId", "creatureWounds", "consecutiveNonProgressRounds",
      "frozenParticipantBonuses", "combatCaptiveIds", "activeDefenderIds", "inactiveDefenderIds", "returnStage"]);
    if (visible && combat) {
      if (combat.source !== "squad") Object.assign(visible, pick(combat, ["attackerIds"]));
      if (combat.source === "squad" && combat.resolvedSquadProfile) Object.assign(visible, {
        resolvedSquadProfile: pick(combat.resolvedSquadProfile, ["combat", "endurance"]),
      });
      if (original) Object.assign(visible, pick(combat, ["confiscatedOwnerMetadata", "confiscatedByCaptive"]));
    }
    Object.assign(out, { operativeCombatContinuation: visible });
  }
  if (has("economy")) {
    const fp = state.economy.forcePointsByRole;
    const visible = original ? p.visibleBalances : undefined;
    const forcePointsByRole = Object.fromEntries(Object.entries(fp).filter(([r]) => visible ? visible.includes(r) :
      r === role || (r === "insurgent" && state.hq.mode !== "relocatable_extension")));
    const poolRemainingByTemplate = Object.fromEntries(Object.entries(p.unitPoolRemaining ?? {}).filter(([id]) =>
      original && p.visiblePools ? p.visiblePools.includes(id) : state.unitTemplates?.some(t => t.id === id && t.role === role)));
    if (original && p.frozenPools) Object.assign(poolRemainingByTemplate, p.frozenPools);
    const economy = Object.assign({ forcePointsByRole, poolRemainingByTemplate }, pick(p, ["pdbUpgradesThisTurn"]));
    if (p.purchasedCaps) Object.assign(economy, { purchasedCaps: select(p.purchasedCaps) });
    if (p.economyAccrual && p.currentTurnAccrualByRole) Object.assign(economy, { currentTurnAccrualByRole: select(p.currentTurnAccrualByRole) });
    if (original) Object.assign(economy, pick(p, ["pendingOffMapReinforcements"]));
    Object.assign(out, { economy });
  }
  return out;
}

function projectTransit(state: RulesState, viewer: Role, counts: boolean): ObservedTransit | null {
  const tr = state.transit as (NonNullable<RulesState["transit"]> & Partial<Omit<ObservedTransit, "units">> &
    { hasPassengers?: boolean; visibleUnitIds?: readonly string[] | null }) | null;
  if (!tr || (state.activeDecisionOwnerRole !== viewer && !(state.province && state.viewerRole === viewer))) return null;
  const own = viewer === (tr.moverRole ?? state.activeTurnRole);
  const view: ObservedTransit = { planetId: tr.planetId, destinationEnvironId: tr.destinationEnvironId, cohortCount: tr.units.length };
  Object.assign(view, pick(tr, ["detection", "moverRole", "parentContinuationKind", "origin", "destination",
    "hasEscorts", "cargoGroups"]));
  if (tr.loadedCargoUnits) Object.assign(view, { loadedCargoUnits: tr.loadedCargoUnits.map((u, creationRank) => {
    const visible = pick(u, ["kind", "unitId", "templateId", "role", "environCombat", "mobile", "spaceCombat",
      "status", "environAffinity", "revealedThroughTurn", "revealedThroughHyperjumpTransitId",
      "revealedThroughSearchScopeId", "revealedThroughCombatScopeId"]);
    if (u.creationRank !== undefined) Object.assign(visible, { creationRank });
    return visible;
  }) });
  const original = state.province && viewer === state.viewerRole;
  if (original ? tr.visibleUnitIds != null : own) {
    const units = original ? tr.units.filter(u => tr.visibleUnitIds?.includes(u.id)) : tr.units;
    Object.assign(view, { units: units.map(u => pick(u, ["id", "templateId", "environAffinity", "loadedGroundUnitIds"])) });
  }
  if ((own || tr.detection || (original && tr.hasPassengers)) && tr.hasPassengers !== false) {
    Object.assign(view, { passengers: tr.passengers.map(op => projectSimOperative(op, viewer, counts)) });
  }
  return view;
}

const DEFAULT_VICTORY_SCHEDULE: VictoryScheduleDef = {
  vpThreshold: 12,
  insurgentControlledPlanet: 9,
  rebellionPlanet: 6,
  unrestNonRebellionPlanet: 3,
  patrioticPlanet: -2,
  killedEnemyOperative: 1,
  killedFriendlyOperative: -1,
  capturedEnemyOperative: 2,
  capturedFriendlyOperative: -2,
  insurgentIntelObjective: 1,
  hegemonyIntelObjective: -1,
};

function resolveVictorySchedule(rules: PublicRules): VictoryScheduleDef {
  const sched = rules.catalog.victorySchedule as Partial<VictoryScheduleDef> | undefined;
  if (sched !== undefined && typeof sched.vpThreshold === "number") {
    return deepCloneJson(sched as VictoryScheduleDef);
  }
  return {
    ...DEFAULT_VICTORY_SCHEDULE,
    ...(rules.ruleset.tier === "galactic" ? { vpThreshold: 26 } : {}),
  };
}
function isObservedStateV2(obs: ObservedState | ObservedStateV2): obs is ObservedStateV2 {
  return "obsSeq" in obs && "hq" in obs && !("actionCount" in obs);
}

function normalizeObserved(
  obs: ObservedState | ObservedStateV2,
  rules: PublicRules,
): ObservedStateV2 {
  if (isObservedStateV2(obs)) {
    return obs;
  }
  return toObservedStateV2(obs, {
    obsSeq: obs.viewRevision ?? 0,
    tier: rules.ruleset.tier,
    hqMode: rules.ruleset.hqMode ?? "disabled",
    orderMaps: buildManifestOrderMaps(rules.catalog),
  });
}

function pickTemplateForRole(
  role: Role,
  templatesByRole: Readonly<Record<Role, readonly UnitTemplateDef[]>>,
  rng: AgentRng,
): { readonly id: UnitTemplateId; readonly environCombat: number; readonly mobile: boolean } {
  const candidates = templatesByRole[role];
  if (candidates.length === 0) {
    return {
      id: `${role}_generic_unit`,
      environCombat: 2,
      mobile: true,
    };
  }
  const picked = candidates[rng.nextInt(candidates.length)]!;
  return {
    id: picked.id,
    environCombat: picked.environCombat,
    mobile: picked.mobile,
  };
}

/**
 * Determinizes a viewer's `ObservedStateV2` (or Phase 1 `ObservedState`) + `BeliefParticle`
 * into a branded `SimState` suitable for fast multi-step forward-model rollouts.
 */
export function determinize(
  obsInput: ObservedState | ObservedStateV2,
  rules: PublicRules,
  ...args: [particle: BeliefParticle, rng: AgentRng, publicEvents?: readonly ObservationEvent[]] |
    [rng: AgentRng, particle?: BeliefParticle, publicEvents?: readonly ObservationEvent[]]
): SimState {
  const rng = "nextInt" in args[0] ? args[0] : args[1] as AgentRng;
  const particle: BeliefParticle = "nextInt" in args[0] ? (args[1] as BeliefParticle | undefined) ?? {} : args[0];
  const obs: ProvinceView = normalizeObserved(obsInput, rules);
  const hqMode: HqMode = rules.ruleset.hqMode ?? obs.hq.mode;

  const isProvince = rules.ruleset.tier === "province";
  // Pre-contract snapshots have no physical inventory or tier declarations.
  const hasInventory = isProvince && (rules.catalog.factions.length > 0 ||
    rules.catalog.units.some(t => t.availableTiers !== undefined));
  // Earlier transit observations omitted the mover. They still consume the
  // same physical inventory as the current wire representation.
  const solverView = obs.transit && !obs.transit.moverRole && obs.transit.cohortCount
    ? { ...obs, transit: { ...obs.transit, moverRole: obs.activeTurnRole } } : obs;
  const solved = hasInventory ? determinizeProvinceConcealedStacks(solverView, rules.catalog, particle.concealedUnits,
    rules.ruleset.corrections.cargoCapacityPolicy) : undefined;
  if (solved && !solved.ok) throw new RangeError(solved.code + ": " + solved.reason);
  const province = isProvince ? provinceState(obs, rules, solved?.remainingPhysicalPool ?? {}) : undefined;
  const templateMap = new Map<UnitTemplateId, UnitTemplateDef>();
  const templatesByRole: Record<Role, UnitTemplateDef[]> = {
    insurgent: [],
    hegemony: [],
  };
  for (const raw of rules.catalog.units) {
    const tpl = resolveEffectiveUnitTemplate(raw, rules.ruleset.tier);
    templateMap.set(tpl.id, tpl);
    templatesByRole[tpl.role].push(tpl);
  }

  // Public environ, planet taxation, and operative intelligence metadata from PublicCatalog
  const environMetaById = new Map<
    string,
    {
      readonly size?: number;
      readonly coupRating?: number | null;
      readonly hidingCapacity?: number;
      readonly searchModifier?: number;
      readonly environType?: string;
      readonly actionSection?: "urban" | "wild" | "special";
      readonly isHqEligible?: boolean;
    }
  >();
  const planetMetaById = new Map<
    string,
    {
      readonly provinceId?: string;
      readonly taxValue?: number;
      readonly isProvincialCapital?: boolean;
      readonly isFirstProvinceCapital?: boolean;
      readonly isCentralGovernmentSeat?: boolean;
      readonly taxScheduleSlot?: number;
    }
  >();
  const provinceById = new Map(
    (rules.catalog.provinces ?? []).map((pr) => [pr.id, pr] as const),
  );
  for (const sys of rules.catalog.systems) {
    const sysRec = sys as unknown as Record<string, unknown>;
    const sysProvinceId = typeof sysRec["provinceId"] === "string" ? sysRec["provinceId"] : undefined;
    for (const pDef of sys.planets) {
      const pRec = pDef as unknown as Record<string, unknown>;
      const provinceId =
        typeof pRec["provinceId"] === "string" ? pRec["provinceId"] : sysProvinceId;
      const provDef = provinceId !== undefined ? provinceById.get(provinceId) : undefined;
      const taxScheduleSlot =
        provDef?.taxScheduleSlot ?? (typeof pRec["taxScheduleSlot"] === "number" ? pRec["taxScheduleSlot"] : undefined);
      const isProvincialCapital =
        typeof pRec["isProvincialCapital"] === "boolean"
          ? pRec["isProvincialCapital"]
          : provDef !== undefined
            ? provDef.capitalPlanetId === pDef.id
            : undefined;
      planetMetaById.set(pDef.id, {
        ...(provinceId !== undefined ? { provinceId } : {}),
        ...(typeof pRec["taxValue"] === "number" ? { taxValue: pRec["taxValue"] } : {}),
        ...(isProvincialCapital !== undefined ? { isProvincialCapital } : {}),
        ...(typeof pRec["isFirstProvinceCapital"] === "boolean"
          ? { isFirstProvinceCapital: pRec["isFirstProvinceCapital"] }
          : {}),
        ...(typeof pRec["isCentralGovernmentSeat"] === "boolean"
          ? { isCentralGovernmentSeat: pRec["isCentralGovernmentSeat"] }
          : {}),
        ...(taxScheduleSlot !== undefined ? { taxScheduleSlot } : {}),
      });
      for (const eDef of pDef.environs) {
        const eRec = eDef as unknown as Record<string, unknown>;
        const rawSection = eRec["actionSection"];
        const actionSection =
          rawSection === "urban" || rawSection === "wild" || rawSection === "special"
            ? rawSection
            : undefined;
        environMetaById.set(eDef.id, {
          environType: eDef.environType,
          coupRating: eDef.coupRating ?? null,
          ...(typeof eDef.size === "number" ? { size: eDef.size } : {}),
          ...(typeof eDef.hidingCapacity === "number"
            ? { hidingCapacity: eDef.hidingCapacity }
            : {}),
          ...(typeof eDef.searchModifier === "number"
            ? { searchModifier: eDef.searchModifier }
            : {}),
          ...(actionSection !== undefined ? { actionSection } : {}),
          isHqEligible: !sys.hqForbidden && !rules.catalog.populationHomeworldIds?.includes(pDef.id) &&
            eDef.isHqEligible !== false,
        });
      }
    }
  }
  const operativeIntelligenceById: Record<string, number> = {};
  const operativeStatsById: Record<
    string,
    {
      readonly combat: number;
      readonly endurance: number;
      readonly intelligence: number;
      readonly diplomacy?: number;
      readonly leadership?: number;
    }
  > = {};
  const characters = province && rules.catalog.substituteTemplates?.length
    ? [...rules.catalog.characters, ...rules.catalog.substituteTemplates] : rules.catalog.characters;
  const pilotNavigationById = Object.fromEntries(characters.map(c => [c.id, c.navigation]));
  for (const ch of rules.catalog.characters) {
    if (typeof ch.intelligence === "number") {
      operativeIntelligenceById[ch.id] = ch.intelligence;
    }
    if (typeof ch.combat === "number" && typeof ch.endurance === "number") {
      operativeStatsById[ch.id] = {
        combat: ch.combat,
        diplomacy: ch.diplomacy ?? 0,
        endurance: ch.endurance,
        intelligence: typeof ch.intelligence === "number" ? ch.intelligence : 1,
        ...(typeof ch.leadership === "number" ? { leadership: ch.leadership } : {}),
      };
    }
  }

  const actionCardLettersById: Record<
    string,
    {
      readonly urban: readonly string[];
      readonly special: readonly string[];
      readonly wild: readonly string[];
    }
  > = {};
  for (const card of rules.catalog.actionCards ?? []) {
    actionCardLettersById[card.id] = {
      urban: card.urban.letters,
      special: card.special.letters,
      wild: card.wild.letters,
    };
  }
  const missionDefsByKey: Record<
    string,
    {
      readonly minLetters: number;
      readonly maxLetters: number;
      readonly bonusDrawFormula?: import("../../core/campaign.js").BonusDrawFormula;
      readonly multiLetterBehavior: "immediate_single" | "bank_or_continue";
      readonly onFailureEffects?: readonly import("../../core/campaign.js").Effect[];
      readonly outcomesByLetterCount: Readonly<
        Record<string, readonly import("../../core/campaign.js").Effect[]>
      >;
    }
  > = {};
  for (const mDef of rules.catalog.missions ?? []) {
    missionDefsByKey[`${mDef.role}:${mDef.code}`] = {
      minLetters: mDef.minLetters,
      maxLetters: mDef.maxLetters,
      ...(mDef.bonusDrawFormula?.terms ? { bonusDrawFormula: deepCloneJson(mDef.bonusDrawFormula) } : {}),
      multiLetterBehavior: mDef.multiLetterBehavior,
      ...(isProvince && mDef.onAbortEffects && { onAbortEffects: mDef.onAbortEffects }),
      ...(mDef.onFailureEffects && { onFailureEffects: mDef.onFailureEffects }),
      outcomesByLetterCount: mDef.outcomesByLetterCount,
    };
  }

  const planetOrder: PlanetId[] = [];
  const planets: Record<PlanetId, RulesPlanetState> = {};
  const environs: Record<EnvironId, RulesEnvironState> = {};
  const units: Record<UnitId, RulesUnitState> = {};
  const allEnvironPlanetPairs: { readonly environId: EnvironId; readonly planetId: PlanetId; readonly eligible: boolean }[] = [];

  const surface = province && solved ? buildProvinceUnits(obs, province, templateMap, solved.assignmentsByStackKey, units) : undefined;
  let syntheticUnitSeq = 1;

  for (const planet of obs.planets) {
    planetOrder.push(planet.id);
    const environIds: EnvironId[] = [];

    for (const env of planet.environs) {
      environIds.push(env.id);
      const unitIds = surface?.get(env.id) ?? [];

      const eligible = obs.activeDecisionKind === "missions.chooseTarget" &&
        obs.optionContext?.["targetKind"] !== "operative" && obs.optionContext?.["targetKind"] !== "prisoner" &&
        obs.optionContext?.["environId"] === env.id ? obs.optionContext["eligibleTargetIds"] : null;
      const disclosed = Array.isArray(eligible) ? eligible.filter((id): id is string =>
        typeof id === "string" && !env.military.some(m => m.kind === "revealed_unit" && m.unitId === id)) : [];
      if (!surface) for (const mil of env.military) {
        if (mil.kind === "revealed_unit") {
          unitIds.push(mil.unitId);
          const tpl = templateMap.get(mil.templateId);
          const temporary = mil.revealedThroughTurn !== undefined && mil.role !== obs.viewerRole &&
            !(mil.mobile && (rules.ruleset.variantFlags.keepMobileRevealed ||
              rules.ruleset.variantFlags.persistInspectedMobileVisibility));
          const isPubliclyRevealed = !temporary && (mil.role !== obs.viewerRole || (tpl !== undefined && !tpl.hiddenStrength));
          units[mil.unitId] = {
            id: mil.unitId,
            templateId: mil.templateId,
            ...(tpl?.environAffinity ? { environAffinity: tpl.environAffinity } : {}),
            role: mil.role,
            environId: env.id,
            environCombat: mil.environCombat,
            mobile: mil.mobile,
            revealed: isPubliclyRevealed,
            ...(temporary && { revealedThroughTurn: mil.revealedThroughTurn }),
          };
        } else {
          const stackKey = `${env.id}::${mil.role}`;
          const pinned = particle.concealedUnits?.[stackKey];
          for (let i = 0; i < mil.count; i += 1) {
            const pinnedTplId = pinned?.[i];
            const tpl =
              pinnedTplId !== undefined
                ? (templateMap.get(pinnedTplId) ?? {
                    id: pinnedTplId,
                    environCombat: 2,
                    mobile: true,
                  })
                : pickTemplateForRole(mil.role, templatesByRole, rng);
            const synthId: UnitId = (mil.role !== obs.activeTurnRole ? disclosed.shift() : undefined) ?? `sim_c_${mil.role}_${syntheticUnitSeq}`;
            syntheticUnitSeq += 1;
            unitIds.push(synthId);
            const affinity = templateMap.get(tpl.id)?.environAffinity;
            units[synthId] = {
              id: synthId,
              templateId: tpl.id,
              ...(affinity ? { environAffinity: affinity } : {}),
              role: mil.role,
              environId: env.id,
              environCombat: tpl.environCombat,
              mobile: tpl.mobile,
              revealed: false,
              concealedHandle: mil.handle,
              concealedFirstObservedSeq: mil.firstObservedSeq,
            };
          }
        }
      }

      const envMeta = environMetaById.get(env.id);
      allEnvironPlanetPairs.push({ environId: env.id, planetId: planet.id, eligible: envMeta?.isHqEligible !== false });
      environs[env.id] = {
        id: env.id,
        planetId: planet.id,
        unitIds,
        operatives: deepCloneJson(env.operatives),
        missionGroups: deepCloneJson(province ? env.missionGroups.map(g => ({ ...g,
          ...(g.creationRank !== undefined && { creationOrdinal: g.creationRank }) })) : env.missionGroups),
        hasInsurgentCamp: env.hasInsurgentCamp,
        ...(env.hasInsurgentCamp && env.campUsableTurn != null && { campUsableTurn: env.campUsableTurn }),
        reactionStatus: env.reactionStatus,
        coupRating: envMeta?.coupRating ?? null,
        ...(envMeta?.size !== undefined ? { size: envMeta.size } : {}),
        ...(envMeta?.hidingCapacity !== undefined
          ? { hidingCapacity: envMeta.hidingCapacity }
          : {}),
        ...(envMeta?.searchModifier !== undefined
          ? { searchModifier: envMeta.searchModifier }
          : {}),
        ...(envMeta?.environType ? { environType: envMeta.environType } : {}),
        ...(envMeta?.actionSection !== undefined
          ? { actionSection: envMeta.actionSection }
          : {}),
        ...(envMeta?.isHqEligible !== undefined ? { isHqEligible: envMeta.isHqEligible } : {}),
      };
    }

    const pMeta = planetMetaById.get(planet.id);
    planets[planet.id] = {
      id: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environIds,
      ...(pMeta?.provinceId !== undefined ? { provinceId: pMeta.provinceId } : {}),
      ...(pMeta?.taxValue !== undefined ? { taxValue: pMeta.taxValue } : {}),
      ...(pMeta?.isProvincialCapital !== undefined
        ? { isProvincialCapital: pMeta.isProvincialCapital }
        : {}),
      ...(pMeta?.isFirstProvinceCapital !== undefined
        ? { isFirstProvinceCapital: pMeta.isFirstProvinceCapital }
        : {}),
      ...(pMeta?.isCentralGovernmentSeat !== undefined
        ? { isCentralGovernmentSeat: pMeta.isCentralGovernmentSeat }
        : {}),
      isStarFaringHomeworld: rules.catalog.populationHomeworldIds?.includes(planet.id) ?? false,
      ...(pMeta?.taxScheduleSlot !== undefined ? { taxScheduleSlot: pMeta.taxScheduleSlot } : {}),
    };
  }

  const hq = province ? provinceHq(obs, particle, allEnvironPlanetPairs, rng,
    provinceBalance(obs, rules, particle, "insurgent", args[2])) : buildDeterminizedHq(obs, hqMode, particle, allEnvironPlanetPairs, rng);

  let deck: RulesDeckState | null = null;
  if (obs.deckSummary !== null) {
    const drawCount = obs.deckSummary.drawPileCount;
    const drawPile = (particle.actionDeckOrder ?? []).slice(0, drawCount);
    const total = drawCount + obs.deckSummary.discardPileCount + obs.deckSummary.resolvingCount +
      obs.deckSummary.reservedBonusCount;
    if (drawPile.length < total) {
      const ids = (rules.catalog.actionCards ?? []).map(card => card.id);
      const pinned = new Set(drawPile);
      let pool = ids.filter(id => !pinned.has(id));
      while (drawPile.length < total) {
        if (ids.length === 0) {
          drawPile.push(`sim_card_${drawPile.length + 1}`);
          continue;
        }
        // Draw without replacement until every catalog card has been used.
        if (pool.length === 0) pool = [...ids];
        const index = rng.nextInt(pool.length);
        drawPile.push(pool[index]!);
        pool[index] = pool[pool.length - 1]!;
        pool.pop();
      }
    }
    deck = {
      drawPile: drawPile.slice(0, drawCount),
      outsideDrawPile: drawPile.slice(drawCount),
      discardPileCount: obs.deckSummary.discardPileCount,
      resolvingCount: obs.deckSummary.resolvingCount,
      reservedBonusCount: obs.deckSummary.reservedBonusCount,
    };
  }

  // Infer a resolving card only from public tags. Never copy the host's deck order.
  const item = obs.itemResponseContext;
  const option = obs.optionContext;
  const force = obs.activeDecisionKind === "event.chooseForce" ? obs.operativeCombatContext : null;
  let pendingMissionCard = (obs.activeDecisionKind?.startsWith("opcombat.") || obs.activeDecisionKind === "search.respond" ||
    item?.["triggerKey"] === "combat:round_gt_1") && obs.viewerRole === obs.activeTurnRole
    ? obs.missionDraw?.interruptedCardId : undefined;
  const eventTarget = (!province || !option?.["continuationStage"] || option["continuationStage"] === "event") &&
    obs.activeDecisionKind === "missions.chooseTarget" && option && !option["groupId"] &&
    option["targetKind"] !== "operative" && option["targetKind"] !== "prisoner";
  if (force || eventTarget || option?.["eventId"] || (item?.["trigger"] === "on_action_card_drawn" && Array.isArray(item["eventTags"]))) {
    const env = environs[String(force?.["environId"] ?? option?.["environId"] ?? item?.["environId"])];
    const tags = item?.["eventTags"];
    const candidates = rules.catalog.actionCards?.filter(card => {
      const event = card[env?.actionSection ?? "urban"].event;
      if (force) return event.effects.some(e => e.kind === "found_attack" && e.attackers === "non_phasing_choice");
      if (eventTarget) return event.effects.some(e => e.kind === "eliminate_enemy_units" ||
        (e.kind === "choose_one" && e.options.some(o => o.effects.some(child => child.kind === "eliminate_enemy_units"))));
      if (option?.["eventId"]) return event.id === option["eventId"];
      return Array.isArray(tags) && event.tags.length === tags.length && event.tags.every(tag => tags.includes(tag));
    }) ?? [];
    if (candidates.length) {
      pendingMissionCard = candidates[candidates.length === 1 ? 0 : rng.nextInt(candidates.length)]!.id;
    }
  }
  if (pendingMissionCard && deck && deck.resolvingCount && deck.outsideDrawPile[0] !== pendingMissionCard) {
    const drawPile = [...deck.drawPile];
    const outsideDrawPile = [...deck.outsideDrawPile];
    const index = drawPile.indexOf(pendingMissionCard);
    if (index >= 0) drawPile[index] = outsideDrawPile[0]!;
    const outsideIndex = outsideDrawPile.indexOf(pendingMissionCard);
    if (outsideIndex > 0) outsideDrawPile[outsideIndex] = outsideDrawPile[0]!;
    outsideDrawPile[0] = pendingMissionCard;
    deck = { ...deck, drawPile, outsideDrawPile };
  }
  const resolvedTurnSlot: 1 | 2 | 3 | 4 =
    obs.turnSlot ?? (obs.activeTurnRole === "insurgent" ? 1 : 2);
  const resolvedPlayerTurnOrdinal =
    obs.playerTurnOrdinal ?? Math.max(1, (obs.turn - 1) * 4 + resolvedTurnSlot);

  const galactic =
    obs.tier === "galactic"
      ? {
          turnSlot: resolvedTurnSlot,
          playerTurnOrdinal: resolvedPlayerTurnOrdinal,
          activeAssignmentCardId: particle.strategicAssignmentQueue?.[0] ?? null,
          assignmentQueue: particle.strategicAssignmentQueue
            ? [...particle.strategicAssignmentQueue]
            : [],
          planetarySecrets: particle.planetarySecrets ? { ...particle.planetarySecrets } : {},
        }
      : null;

  // Sample hidden holdings for their simulated owners, which keeps them out of the draw pool.
  // Projection conceals the sampled identities from the original viewer again.
  const boxes = [...Object.values(province?.orbits ?? {}), ...(province?.driftStacks ?? [])];
  const holders = [...boxes.flatMap(b => b.operatives), ...Object.values(environs).flatMap(e => e.operatives), ...(obs.transit?.passengers ?? [])];
  const captured = confiscations(obs, holders);
  const held = new Set([...holders.flatMap(o => o.ownedPossessionIds ?? []), ...captured.unavailable]);
  if (province) for (const op of holders) {
    const def = resolveCharacterDef(rules.catalog, op);
    if (!def) continue;
    pilotNavigationById[op.id] = def.navigation;
    operativeIntelligenceById[op.id] = def.intelligence;
    operativeStatsById[op.id] = pick(def, ["combat", "endurance", "intelligence", "diplomacy", "leadership", "navigation"]);
  }
  const pool = rules.catalog.possessions.map(p => p.id).filter(id => !held.has(id)).sort();
  // A pinned particle limits hidden holdings to the items it marks as out of the deck.
  const hiddenPool = particle.availablePossessionIds
    ? pool.filter(id => !particle.availablePossessionIds!.includes(id)) : pool;
  const sample = rng.fork("hidden-possessions");
  const sampledHoldings = new Map<string, string[]>();
  for (const item of province?.disclosedPossessionsByRole?.[obs.viewerRole] ?? []) {
    if (item.disposition !== "held" || held.has(item.possessionId)) continue;
    const index = hiddenPool.indexOf(item.possessionId);
    if (index >= 0) hiddenPool.splice(index, 1);
    const owner = item.lastKnownOwnerOrCaptorId;
    if (owner && holders.some(op => op.id === owner)) sampledHoldings.set(owner,
      [...(sampledHoldings.get(owner) ?? []), item.possessionId]);
    else captured.unavailable.add(item.possessionId);
  }
  for (const op of holders) {
    const hidden = (op.possessionCount ?? 0) - (sampledHoldings.get(op.id)?.length ?? op.ownedPossessionIds?.length ?? 0);
    for (let i = 0; i < hidden && hiddenPool.length; i++) {
      const picked = hiddenPool.splice(sample.nextInt(hiddenPool.length), 1)[0]!;
      sampledHoldings.set(op.id, [...(sampledHoldings.get(op.id) ?? op.ownedPossessionIds ?? []), picked]);
    }
  }
  const withSampledHoldings = <T extends (typeof holders)[number]>(op: T): T => {
    const ownedPossessionIds = sampledHoldings.get(op.id);
    return ownedPossessionIds ? { ...op, ownedPossessionIds } : op;
  };
  if (sampledHoldings.size) {
    for (const id of Object.keys(environs)) {
      environs[id] = { ...environs[id]!, operatives: environs[id]!.operatives.map(withSampledHoldings) };
    }
  }
  for (const box of boxes) Object.assign(box, { operatives: box.operatives.map(withSampledHoldings) });
  const unavailablePossessionIds = [...captured.unavailable, ...(particle.availablePossessionIds ? hiddenPool : [])];
  const deployed = new Set(holders.map(op => province ? op.characterDefId ?? op.id : op.id));
  for (const roster of Object.values(province?.pendingOffMapRoster ?? {})) {
    for (const id of roster.operativeIds) deployed.add(id);
  }
  // The public roster does not distinguish reserves from unseen or eliminated characters.
  const roster = rules.catalog.scenarioOperativeIds;
  const reserveOperatives = (["insurgent", "hegemony"] as const).flatMap(role => {
    const pinned = particle.reserveOperativeIdsByRole?.[role];
    const pool = rules.catalog.characters.filter(op => op.role === role && !deployed.has(op.id) &&
      (!roster || roster.includes(op.id)) && (!pinned || pinned.includes(op.id))
    ).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const ordinaryEliminated = (obs.eliminatedOperativesByRole?.[role] ?? 0) -
      (province?.retiredSubstituteCountByRole?.[role] ?? 0);
    if (!pinned && ordinaryEliminated > 0) {
      const sample = rng.fork("reserves:" + role);
      for (let i = 0; i < ordinaryEliminated && pool.length; i++) {
        pool.splice(sample.nextInt(pool.length), 1);
      }
    }
    return pool;
  });
  const crossing = obs.transit;
  const mover = crossing?.moverRole ?? obs.activeTurnRole;
  const mobile = templatesByRole[mover].filter(t => t.mobile);
  const transitRng = rng.fork("defense-fire");
  const transit = crossing ? {
    ...(province && pick(crossing, ["moverRole", "origin", "destination", "parentContinuationKind", "loadedCargoUnits",
      "cargoGroups", "hasEscorts"])),
    ...(province && { hasPassengers: crossing.passengers !== undefined, visibleUnitIds: crossing.units?.map(u => u.id) ?? null }),
    planetId: crossing.planetId, destinationEnvironId: crossing.destinationEnvironId,
    ...(crossing.detection && { detection: crossing.detection }),
    passengers: deepCloneJson(crossing.passengers ?? []).map(withSampledHoldings),
    units: Array.from({ length: crossing.cohortCount }, (_, i) => {
      const known = crossing.units?.[i];
      const hiddenIndex = i - (crossing.units?.length ?? 0);
      const id = known?.templateId ?? solved?.assignmentsByStackKey["transit:__transit__:" + mover]?.[hiddenIndex];
      const cargo = crossing.cargoGroups?.[hiddenIndex];
      const template = id ? templateMap.get(id) :
        mobile.length ? mobile[transitRng.nextInt(mobile.length)] : undefined;
      return { id: known?.id ?? "sim_transit_" + i, templateId: template?.id ?? "unknown",
        role: mover, environId: crossing.destinationEnvironId,
        ...(province && known && pick(known, ["loadedGroundUnitIds", "environAffinity"])),
        ...(province && !known && cargo && { loadedGroundUnitIds: cargo.cargoUnitIds.slice() }),
        ...(province && template && { spaceCombat: template.spaceCombat, ...pick(template, ["unitClass"]) }),
        environCombat: template?.environCombat ?? 1, mobile: true, revealed: false };
    }),
  } : null;
  let pendingCombatLosses: RulesState["pendingCombatLosses"];
  const lossCeiling = obs.lossContext?.["opposingLossCeiling"];
  const lossEnv = obs.lossContext?.["environId"];
  if (obs.activeDecisionKind === "loss.allocate" && obs.lossContext?.["context"] === "military_combat" &&
      typeof lossCeiling === "number" && lossCeiling > 0 && typeof lossEnv === "string") {
    const role = obs.viewerRole === "insurgent" ? "hegemony" : "insurgent";
    const opposing = Object.values(units).filter(u => u.role === role && u.environId === lossEnv);
    const eligibleUnitStrengths = Object.fromEntries(opposing.map(u => [u.id, u.environCombat]));
    const maxFeasibleRemoval = computeMaxFeasibleLossRemoval(Object.values(eligibleUnitStrengths), lossCeiling);
    if (maxFeasibleRemoval) pendingCombatLosses = { selected: [], remaining: [{ role, context: {
      context: "military_combat", environId: lossEnv, eligibleUnitIds: opposing.map(u => u.id),
      eligibleUnitStrengths, lossCeiling, maxFeasibleRemoval,
    } }] };
  }
  const state: RulesState = {
    ...(province && { province, characters,
      sovereignDefs: rules.catalog.sovereigns ?? [], combatConfiscations: captured.entries,
      ...(obs.withheldUnits && { withheldRebels: obs.withheldUnits.map(u => {
        const t = templateMap.get(u.templateId)!;
        return { id: u.unitId, templateId: u.templateId, role: u.role, environId: u.originEnvironId ?? "",
          status: "withheld", ...pick(u, ["environAffinity"]), creationOrdinal: u.creationRank,
          mobile: t.mobile, environCombat: t.environCombat, spaceCombat: t.spaceCombat, revealed: true };
      }) }) }),
    ...(pendingCombatLosses && { pendingCombatLosses }),
    ruleset: rules.ruleset,
    optionalDetection: rules.ruleset.corrections.detectionDeclineMode === "optional_decline_clears_on_departure",
    ...(obs.transit !== undefined && { transit }),
    reserveOperatives,
    campaignId: obs.campaignId,
    scenarioId: obs.scenarioId,
    tier: obs.tier,
    viewerRole: obs.viewerRole,
    obsSeq: obs.obsSeq,
    turn: obs.turn,
    turnLimit: obs.turnLimit,
    phase: obs.phase,
    activeTurnRole: obs.activeTurnRole,
    intelObjective: {
      insurgent: obs.intelObjective.insurgent,
      hegemony: obs.intelObjective.hegemony,
    },
    ...(obs.eliminatedOperativesByRole !== undefined
      ? {
          eliminatedOperativesByRole: {
            insurgent: obs.eliminatedOperativesByRole.insurgent,
            hegemony: obs.eliminatedOperativesByRole.hegemony,
          },
        }
      : {}),
    ...(obs.movedOperativeIds !== undefined ? { movedOperativeIds: [...obs.movedOperativeIds] } : {}),
    ...(pendingMissionCard && { pendingMissionCard }),
    ...(obs.searchResponseContext !== undefined ? { searchResponseContext: deepCloneJson(obs.searchResponseContext) } : {}),
    ...(obs.rebellion !== undefined ? { rebellion: deepCloneJson(obs.rebellion) } : {}),
    ...(obs.campSweepContext !== undefined ? { campSweepContext: deepCloneJson(obs.campSweepContext) } : {}),
    ...(obs.prisonerContext !== undefined ? { prisonerContext: deepCloneJson(obs.prisonerContext) } : {}),
    ...(obs.bonusOrderContext !== undefined ? { bonusOrderContext: deepCloneJson(obs.bonusOrderContext) } : {}),
    ...(obs.lossContext !== undefined ? { lossContext: deepCloneJson(obs.lossContext) } : {}),
    ...(obs.optionContext !== undefined ? { optionContext: deepCloneJson(obs.optionContext) } : {}),
    ...(obs.rewardContext !== undefined ? { rewardContext: deepCloneJson(obs.rewardContext) } : {}),
    ...(obs.leaderContext !== undefined ? { leaderContext: deepCloneJson(obs.leaderContext) } : {}),
    ...(obs.itemResponseContext !== undefined ? { itemResponseContext: deepCloneJson(obs.itemResponseContext) } : {}),
    ...(obs.reorganizationContext !== undefined ? { reorganizationContext: deepCloneJson(obs.reorganizationContext) } : {}),
    ...(obs.reactionContext !== undefined ? { reactionContext: deepCloneJson(obs.reactionContext) } : {}),
    ...(obs.operativeCombatContext !== undefined ? { operativeCombatContext: deepCloneJson(obs.operativeCombatContext) } : {}),
    ...(obs.eventOptOuts && { eventOptOuts: [...obs.eventOptOuts] }),
    ...(obs.missionEventHistory && { missionEventHistory: [...obs.missionEventHistory] }),
    ...(obs.missionDraw !== undefined ? { missionDraw: province ? deepCloneJson(obs.missionDraw) : obs.missionDraw && { environId: obs.missionDraw.environId,
      ...(obs.missionDraw.drawnPlanetLoyalty !== undefined && { drawnPlanetLoyalty: obs.missionDraw.drawnPlanetLoyalty }),
      drawCount: obs.missionDraw.drawCount, drawLimit: obs.missionDraw.drawLimit } } : {}),
    ...(obs.movedUnitIds !== undefined ? { movedUnitIds: [...obs.movedUnitIds] } : {}),
    ...(obs.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...obs.resolvedCombatEnvironIds] }
      : {}),
    ...(obs.phasingDeclinedCombatEnvironIds !== undefined
      ? { phasingDeclinedCombatEnvironIds: [...obs.phasingDeclinedCombatEnvironIds] }
      : {}),
    ...(obs.setupPool && { setupPool: deepCloneJson(obs.setupPool) }),
    ...(obs.consumedSearcherIds && { consumedSearcherIds: [...obs.consumedSearcherIds] }),
    ...(obs.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...obs.resolvedSearchKeys] }
      : {}),
    ...(obs.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: obs.taxationResolvedThisTurn }
      : {}),
    ...(Object.keys(operativeIntelligenceById).length > 0
      ? { operativeIntelligenceById }
      : {}),
    ...(rules.catalog.actionCards && { cardEvents: rules.catalog.actionCards }),
    unitTemplates: province ? Array.from(templateMap.values()) : rules.catalog.units,
    encounterSystems: rules.catalog.systems,
    ...(rules.catalog.sentryFallbacks && { sentryFallbacks: rules.catalog.sentryFallbacks }),
    transports: rules.catalog.transports,
    unavailablePossessionIds,
    possessionClassification: rules.ruleset.corrections.possessionClassification,
    possessions: rules.catalog.possessions,
    creatures: rules.catalog.creatures, speciesProfiles: rules.catalog.speciesProfiles,
    ...(Object.keys(operativeStatsById).length > 0 ? { operativeStatsById } : {}),
    transportStatsById: Object.fromEntries(rules.catalog.transports.map(t => [t.id, {
      maneuver: t.maneuver, ignorePilotNavCap: t.ignorePilotNavCap ?? false,
    }])),
    pilotNavigationById,
    variantFlags: deepCloneJson(rules.ruleset.variantFlags),
    ...(rules.ruleset.tableOverrides !== undefined
      ? { tableOverrides: deepCloneJson(rules.ruleset.tableOverrides) }
      : {}),
    ...(rules.ruleset.variantFlags.persistInspectedMobileVisibility === true
      ? { persistInspectedMobileVisibility: true }
      : {}),
    ...(Object.keys(actionCardLettersById).length > 0 ? { actionCardLettersById } : {}),
    ...(Object.keys(missionDefsByKey).length > 0 ? { missionDefsByKey } : {}),
    planetOrder,
    planets,
    environs,
    units,
    deck,
    waitingOn: obs.waitingOn.map((w) => ({ role: w.role, waiting: true as const })),
    hasActiveDecision: obs.hasActiveDecision,
    ...(obs.activeDecisionKind !== undefined || obs.activeDecisionOrdinal !== undefined
      ? {
          activeDecisionOwnerRole: obs.viewerRole,
          ...(obs.activeDecisionKind !== undefined
            ? { activeDecisionKind: obs.activeDecisionKind }
            : {}),
          ...(obs.activeDecisionOrdinal !== undefined
            ? { activeDecisionOrdinal: obs.activeDecisionOrdinal }
            : {}),
        }
      : {}),
    hq,
    economy: {
      resourcesByRole: {
        insurgent: province ? 0 : hq.insurgentPrivateBalance,
        hegemony: 0,
      },
      forcePointsByRole: {
        insurgent: province ? hq.insurgentPrivateBalance : 0,
        hegemony: province ? provinceBalance(obs, rules, particle, "hegemony", args[2]) : 0,
      },
    },
    galactic,
    victorySchedule: resolveVictorySchedule(rules),
    ...(rules.catalog.victoryConditionAst && {
      victoryConditionAst: deepCloneJson(rules.catalog.victoryConditionAst),
      initialLoyaltyByPlanet: { ...rules.catalog.initialLoyaltyByPlanet },
    }),
    ...(rules.catalog.instantVictory !== undefined
      ? { instantVictory: deepCloneJson(rules.catalog.instantVictory) }
      : {}),
    terminalOutcome: obs.terminalOutcome ? deepCloneJson(obs.terminalOutcome) : null,
  };

  return state as SimState;
}

function buildDeterminizedHq(
  obs: ObservedStateV2,
  hqMode: HqMode,
  particle: BeliefParticle,
  allEnvirons: readonly { readonly environId: EnvironId; readonly planetId: PlanetId; readonly eligible: boolean }[],
  rng: AgentRng,
): RulesHqState {
  const obsHq = obs.hq;
  if (hqMode === "disabled" || obsHq.mode === "disabled") {
    return {
      mode: "disabled",
      exists: false,
      destroyed: false,
      locationEnvironId: null,
      locationPlanetId: null,
      hqRevealed: false,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      departureDetected: false,
      cooldownRemainingPlayerTurns: 0,
      excludedPlanetIds: [],
      immutableFacts: [],
      insurgentPrivateBalance: 0,
      unobservedRelocationDebits: 0,
    };
  }

  if (obsHq.role === "insurgent") {
    const debits = particle.unobservedRelocationDebits ?? 0;
    const baseBal = obsHq.privateBalance ?? 0;
    return {
      mode: obsHq.mode,
      exists: !obsHq.destroyed,
      destroyed: obsHq.destroyed,
      locationEnvironId: obsHq.locationEnvironId,
      locationPlanetId: obsHq.locationPlanetId,
      hqRevealed: obsHq.hqRevealed,
      inTransitDestinationEnvironId: particle.hqInTransitDestinationEnvironId ?? null,
      inTransitDestinationPlanetId: obsHq.inTransitDestinationPlanetId,
      departureDetected: false,
      cooldownRemainingPlayerTurns: obsHq.cooldownRemainingPlayerTurns,
      excludedPlanetIds: [],
      immutableFacts: [],
      insurgentPrivateBalance: baseBal,
      unobservedRelocationDebits: debits,
    };
  }

  // Hegemony viewer
  const excludedSet = new Set<string>(obsHq.excludedPlanetIds);
  const eligibleCandidates = allEnvirons.filter((e) => e.eligible && !excludedSet.has(e.planetId) &&
    (particle.hqLocationPlanetId == null || particle.hqLocationPlanetId === e.planetId));

  let sampledEnvId: EnvironId | null = particle.hqLocationEnvironId ?? null;
  let sampledPlanetId: PlanetId | null = particle.hqLocationPlanetId ?? null;

  if (obsHq.mode === "fixed_baseline" && obsHq.disclosedLocationEnvironId !== null) {
    sampledEnvId = obsHq.disclosedLocationEnvironId;
    const found = allEnvirons.find((e) => e.environId === sampledEnvId);
    sampledPlanetId = found?.planetId ?? sampledPlanetId;
  } else if (sampledEnvId === null && eligibleCandidates.length > 0) {
    const chosen = eligibleCandidates[rng.nextInt(eligibleCandidates.length)]!;
    sampledEnvId = chosen.environId;
    sampledPlanetId = chosen.planetId;
  } else if (sampledEnvId !== null && sampledPlanetId === null) {
    const found = allEnvirons.find((e) => e.environId === sampledEnvId);
    sampledPlanetId = found?.planetId ?? null;
  }

  const unobservedDebits = particle.unobservedRelocationDebits ?? 0;
  // This path is only reached by legacy tiers.
  const basePrivateBalance = obs.tier === "galactic" ? 12 : 6;

  if (obsHq.mode === "fixed_baseline") {
    return {
      mode: "fixed_baseline",
      exists: obsHq.hqExists,
      destroyed: obsHq.destroyed,
      locationEnvironId: sampledEnvId,
      locationPlanetId: sampledPlanetId,
      hqRevealed: obsHq.disclosedLocationEnvironId !== null,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      departureDetected: false,
      cooldownRemainingPlayerTurns: 0,
      excludedPlanetIds: [...obsHq.excludedPlanetIds],
      immutableFacts: [],
      insurgentPrivateBalance: Math.max(0, basePrivateBalance - unobservedDebits),
      unobservedRelocationDebits: unobservedDebits,
    };
  }

  // relocatable_extension (Hegemony viewer)
  return {
    mode: "relocatable_extension",
    exists: obsHq.hqExists,
    destroyed: obsHq.destroyed,
    locationEnvironId: sampledEnvId,
    locationPlanetId: sampledPlanetId,
    hqRevealed: particle.hqRevealed ?? false,
    inTransitDestinationEnvironId: particle.hqInTransitDestinationEnvironId ?? null,
    inTransitDestinationPlanetId: particle.hqInTransitDestinationPlanetId ?? null,
    departureDetected: false,
    cooldownRemainingPlayerTurns: particle.hqCooldownRemainingPlayerTurns ?? 0,
    excludedPlanetIds: [...obsHq.excludedPlanetIds],
    immutableFacts: deepCloneJson(obsHq.immutableFacts),
    insurgentPrivateBalance: Math.max(0, basePrivateBalance - unobservedDebits),
    unobservedRelocationDebits: unobservedDebits,
  };
}

/**
 * Projects a `RulesState` / `SimState` back into `ObservedStateV2` for `viewerRole`.
 * Used to verify the Projection Consistency Property:
 * `projectSimStateForSide(determinize(obs, rules, particle, rng), obs.viewerRole, rules)`
 * deep-equals `obs` on all observable fields.
 */
export function projectSimStateForSide(
  state: RulesState,
  viewerRole: Role,
  rules?: PublicRules,
): ObservedStateV2 & { readonly decisionTargetId?: string } {
  const possessionCountsVisible = rules?.ruleset.visibility.possessionCountsVisible ??
    (state.province ? state.ruleset?.visibility.possessionCountsVisible : false) ?? false;
  const province = state.province;
  const prompt = (kind: NonNullable<RulesState["activeDecisionKind"]>, raw: Readonly<Record<string, unknown>>) =>
    projectPromptContext(kind, raw, { isProvince: !!province, viewerRole, activeTurnRole: state.activeTurnRole });
  const planets: ObservedPlanetV2[] = state.planetOrder.map((planetId) => {
    const planet = state.planets[planetId]!;
    const environs: ObservedEnvironV2[] = planet.environIds.map((envId) => {
      const env = state.environs[envId]!;
      const revealed: ObservedRevealedUnit[] = [];
      const concealedByRole = new Map<
        Role,
        { count: number; handle: string; firstObservedSeq: number }
      >();

      if (!province) for (const unitId of env.unitIds) {
        const unit = state.units[unitId];
        if (unit === undefined) {
          continue;
        }
        if (unit.role === viewerRole || unit.revealed || (unit.revealedThroughTurn ?? -1) >= state.turn) {
          revealed.push({
            kind: "revealed_unit",
            unitId: unit.id,
            ...(unit.role !== viewerRole && !unit.revealed && unit.revealedThroughTurn !== undefined &&
              { revealedThroughTurn: unit.revealedThroughTurn }),
            templateId: unit.templateId,
            role: unit.role,
            environCombat: unit.environCombat,
            mobile: unit.mobile,
          });
        } else {
          const existing = concealedByRole.get(unit.role);
          if (existing === undefined) {
            concealedByRole.set(unit.role, {
              count: 1,
              handle: unit.concealedHandle ?? `h_${unit.role}_${state.obsSeq}`,
              firstObservedSeq: unit.concealedFirstObservedSeq ?? state.obsSeq,
            });
          } else {
            existing.count += 1;
          }
        }
      }

      const concealed: ObservedConcealedStackV2[] = [...concealedByRole.entries()]
        .map(([role, info]) => ({
          kind: "concealed_stack" as const,
          handle: info.handle,
          firstObservedSeq: info.firstObservedSeq,
          environId: env.id,
          role,
          count: info.count,
        }))
        .sort((a, b) => a.firstObservedSeq - b.firstObservedSeq);

      const military = province ? projectProvinceMilitary(state, viewerRole, env.id + "::", env.id,
        env.unitIds.flatMap(id => state.units[id] ?? [])) : [...revealed, ...concealed];

      return {
        id: env.id,
        planetId: env.planetId,
        military,
        operatives: env.operatives.map(op => projectSimOperative(op, viewerRole, possessionCountsVisible)),
        missionGroups: projectGroups(env.missionGroups, viewerRole),
        hasInsurgentCamp: env.hasInsurgentCamp,
        ...(env.hasInsurgentCamp && env.campUsableTurn != null && { campUsableTurn: env.campUsableTurn }),
        reactionStatus: env.reactionStatus,
      };
    });

    return {
      id: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environs,
    };
  });

  let hq: ObservedHqViewV2;
  if (state.hq.mode === "disabled") {
    hq = { mode: "disabled" };
  } else if (viewerRole === "insurgent") {
    hq = {
      mode: state.hq.mode,
      role: "insurgent",
      locationEnvironId: state.hq.locationEnvironId,
      locationPlanetId: state.hq.locationPlanetId,
      hqRevealed: state.hq.hqRevealed,
      destroyed: state.hq.destroyed,
      inTransitDestinationPlanetId: state.hq.inTransitDestinationPlanetId,
      cooldownRemainingPlayerTurns: state.hq.cooldownRemainingPlayerTurns,
      privateBalance: state.hq.insurgentPrivateBalance,
    };
  } else if (state.hq.mode === "fixed_baseline") {
    hq = {
      mode: "fixed_baseline",
      role: "hegemony",
      hqExists: state.hq.exists,
      destroyed: state.hq.destroyed,
      disclosedLocationEnvironId: state.hq.hqRevealed ? state.hq.locationEnvironId : null,
      excludedPlanetIds: [...state.hq.excludedPlanetIds],
    };
  } else {
    hq = {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: state.hq.exists,
      destroyed: state.hq.destroyed,
      excludedPlanetIds: [...state.hq.excludedPlanetIds],
      immutableFacts: deepCloneJson(state.hq.immutableFacts),
    };
  }

  if (province && hq.mode !== "disabled") {
    const internal: ProvinceHq = state.hq;
    Object.assign(hq, pick(internal, ["nextFactSeq"]));
    if (internal.ownerFactFields?.includes("immutableFacts") || internal.immutableFacts.length ||
        (!internal.ownerFactFields && internal.nextFactSeq !== undefined)) Object.assign(hq, pick(internal, ["immutableFacts"]));
    if (hq.role === "insurgent") {
      if (internal.ownerFactFields?.includes("excludedPlanetIds") || internal.excludedPlanetIds.length ||
          (!internal.ownerFactFields && internal.nextFactSeq !== undefined)) Object.assign(hq, pick(internal, ["excludedPlanetIds"]));
      Object.assign(hq, { privateBalance: state.economy.forcePointsByRole.insurgent });
      if (internal.inTransitDestinationEnvironId && internal.inTransitDestinationPlanetId &&
          (internal.inTransit || internal.inTransitDetail || !internal.ownerFactFields || internal.nextFactSeq !== undefined)) {
        const detail = internal.inTransitDetail ?? internal.inTransit;
        const transit = detail ? pick(detail, ["originEnvironId", "originPlanetId", "destinationEnvironId",
          "destinationPlanetId", "pilotId", "transportId", "courierOperativeId", "courierTransportId", "initiatedTurn",
          "initiationTurn", "initiationPlayerTurnOrdinal", "departureDetected", "previouslyRevealed",
          "courierDamagedOnDeparture", "alreadyDetected", "courierAlreadyDetected", "courierEvasion", "courierNav",
          "courierTransportOffense", "courierTransportShields", "attemptBreakOffOnDeparture", "attemptBreakOffOnArrival",
          "interruptedPendingCheckpoint"]) : {
          originEnvironId: internal.locationEnvironId, originPlanetId: internal.locationPlanetId,
          destinationEnvironId: internal.inTransitDestinationEnvironId,
          destinationPlanetId: internal.inTransitDestinationPlanetId,
          pilotId: internal.inTransitCourierPilotId, transportId: internal.inTransitCourierTransportId,
          departureDetected: internal.departureDetected, courierAlreadyDetected: internal.courierAlreadyDetected,
          attemptBreakOffOnArrival: internal.attemptBreakOffOnArrival,
          interruptedPendingCheckpoint: internal.interruptedPendingCheckpoint,
        };
        Object.assign(hq, internal.inTransit ? { inTransit: transit } : { inTransitDetail: transit });
      } else if (internal.inTransitDetail !== undefined) Object.assign(hq, { inTransitDetail: null });
      else if (internal.inTransit !== undefined) Object.assign(hq, { inTransit: null });
    }
  }
  return {
    ...(province && projectProvince(state, viewerRole, possessionCountsVisible)),
    viewerRole,
    campaignId: state.campaignId,
    scenarioId: state.scenarioId,
    tier: state.tier,
    obsSeq: state.obsSeq,
    turn: state.turn,
    phase: state.phase,
    activeTurnRole: state.activeTurnRole,
    turnLimit: state.turnLimit,
    ...(state.galactic !== null
      ? {
          turnSlot: state.galactic.turnSlot,
          playerTurnOrdinal: state.galactic.playerTurnOrdinal,
        }
      : {}),
    intelObjective: {
      insurgent: state.intelObjective.insurgent,
      hegemony: state.intelObjective.hegemony,
    },
    ...(state.eliminatedOperativesByRole !== undefined
      ? {
          eliminatedOperativesByRole: {
            insurgent: state.eliminatedOperativesByRole.insurgent,
            hegemony: state.eliminatedOperativesByRole.hegemony,
          },
        }
      : {}),
    ...(state.movedOperativeIds !== undefined ? {
      movedOperativeIds: state.movedOperativeIds.filter(id =>
        (province && viewerRole === state.viewerRole) ||
        planets.some(p => p.environs.some(e => e.operatives.some(op => op.role === viewerRole && op.id === id)))),
    } : {}),
    ...(state.searchResponseContext !== undefined ? {
      searchResponseContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.searchResponseContext ? prompt(state.activeDecisionKind, state.searchResponseContext) : null,
    } : {}),
    ...(state.rebellion !== undefined ? {
      rebellion: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.rebellion ? deepCloneJson(viewerRole === "insurgent" ? state.rebellion : {
          planetId: state.rebellion.planetId, placements: [], battles: state.rebellion.battles, inCombat: true,
        }) : null,
    } : {}),
    ...(state.campSweepContext !== undefined ? {
      campSweepContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.campSweepContext ? prompt(state.activeDecisionKind, state.campSweepContext) : null,
    } : {}),
    ...(state.prisonerContext !== undefined ? {
      prisonerContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.prisonerContext ? prompt(state.activeDecisionKind, state.prisonerContext) : null,
    } : {}),
    ...(state.bonusOrderContext !== undefined ? {
      bonusOrderContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.bonusOrderContext ? prompt(state.activeDecisionKind, state.bonusOrderContext) : null,
    } : {}),
    ...(state.transit !== undefined && { transit: projectTransit(state, viewerRole, possessionCountsVisible) }),
    ...(state.lossContext !== undefined ? {
      lossContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.lossContext ? prompt(state.activeDecisionKind, state.lossContext) : null,
    } : {}),
    ...(state.optionContext !== undefined ? {
      optionContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.optionContext ? prompt(state.activeDecisionKind,
          !province && state.pendingEffectChoice?.stage === "outcome" && viewerRole !== state.activeTurnRole
            ? { environId: state.optionContext["environId"], options: state.optionContext["options"] }
            : state.optionContext) : null,
    } : {}),
    ...(state.rewardContext !== undefined ? {
      rewardContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.rewardContext ? prompt(state.activeDecisionKind, state.rewardContext) : null,
    } : {}),
    ...(state.leaderContext !== undefined ? {
      leaderContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.leaderContext ? prompt(state.activeDecisionKind, state.leaderContext) : null,
    } : {}),
    ...(state.itemResponseContext !== undefined ? {
      itemResponseContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.itemResponseContext ? prompt(state.activeDecisionKind, state.itemResponseContext) : null,
    } : {}),
    ...(state.reorganizationContext !== undefined ? {
      reorganizationContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.reorganizationContext ? prompt(state.activeDecisionKind, state.reorganizationContext) : null,
    } : {}),
    ...(state.reactionContext !== undefined ? {
      reactionContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.reactionContext ? prompt(province ? "reaction.move" : state.activeDecisionKind, state.reactionContext) : null,
    } : {}),
    ...(state.operativeCombatContext !== undefined ? {
      operativeCombatContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.operativeCombatContext ? prompt(state.activeDecisionKind, state.operativeCombatContext) : null,
    } : {}),
    ...(state.eventOptOuts && { eventOptOuts:
      viewerRole === "insurgent" ? [...state.eventOptOuts] : [] }),
    ...(state.missionEventHistory && { missionEventHistory:
      viewerRole === state.activeTurnRole ? [...state.missionEventHistory] : [] }),
    ...(state.missionDraw !== undefined ? {
      missionDraw: viewerRole === state.activeTurnRole && state.missionDraw ? { ...state.missionDraw,
        ...((state.activeDecisionKind?.startsWith("opcombat.") || state.activeDecisionKind === "search.respond" ||
          state.itemResponseContext?.["triggerKey"] === "combat:round_gt_1") && state.pendingMissionCard &&
          { interruptedCardId: state.pendingMissionCard }) } : null,
    } : {}),
    ...(state.movedUnitIds !== undefined
      ? {
          movedUnitIds: state.movedUnitIds.filter((uid) => (province && viewerRole === state.viewerRole) || state.units[uid]?.role === viewerRole),
        }
      : {}),
    ...(state.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...state.resolvedCombatEnvironIds] }
      : {}),
    ...(state.phasingDeclinedCombatEnvironIds !== undefined
      ? { phasingDeclinedCombatEnvironIds: [...state.phasingDeclinedCombatEnvironIds] }
      : {}),
    ...(state.setupPool && { setupPool: viewerRole === state.viewerRole ? deepCloneJson(state.setupPool) : [] }),
    ...(state.consumedSearcherIds && { consumedSearcherIds: state.consumedSearcherIds.filter(id =>
      (province && viewerRole === state.viewerRole) || Object.values(state.environs).some(e => e.operatives.some(op => op.id === id && op.role === viewerRole))) }),
    ...(state.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...state.resolvedSearchKeys] }
      : {}),
    ...(state.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: state.taxationResolvedThisTurn }
      : {}),
    planets,
    deckSummary:
      state.deck !== null
        ? {
            drawPileCount: state.deck.drawPile.length,
            discardPileCount: state.deck.discardPileCount,
            resolvingCount: state.deck.resolvingCount,
            reservedBonusCount: state.deck.reservedBonusCount,
          }
        : null,
    waitingOn: state.waitingOn.map((w) => ({ role: w.role, waiting: true as const })),
    hasActiveDecision: state.hasActiveDecision,
    ...(state.activeDecisionOwnerRole === viewerRole
      ? {
          ...(state.orderedCombatEnvironId ? { decisionTargetId: state.orderedCombatEnvironId } : {}),
          ...(state.pendingBankGroupIds?.length ? { decisionTargetId: state.pendingBankGroupIds[0]! } : {}),
          ...(state.activeDecisionKind !== undefined
            ? { activeDecisionKind: state.activeDecisionKind }
            : {}),
          ...(state.activeDecisionOrdinal !== undefined
            ? { activeDecisionOrdinal: state.activeDecisionOrdinal }
            : {}),
        }
      : {}),
    hq,
    terminalOutcome: state.terminalOutcome ? deepCloneJson(state.terminalOutcome) : null,
  };
}
