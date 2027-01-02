import type { ProvinceStateSlice } from "../../core/state.js";
import type { RuleContext, RulesKernel } from "../contracts.js";
import { createInitialProvinceClock } from "./fsm.js";
import { composeProvinceKernel } from "./kernel.js";

import type { GameState, EnvironState, PlanetState, UnitState } from "../../core/state.js";
import { createRngForTier, shuffleRouted } from "../../core/rng-adapter.js";
import { resolveEffectiveProvincePoolLimit, resolveEffectiveUnitTemplate, templateSupportsEnvironType } from "../../core/unit-resolve.js";
import { compileRuleset, computeCanonicalFingerprint } from "../compile.js";
import { createInitialHqState } from "../hq/relocatable.js";
import type { CreateStarSystemGameParams } from "../setup.js";
import type { PendingPurchaseBatch, ProvinceBoard, ProvincePlanetState, SovereignRuntimeState } from "./types.js";

export interface ProvinceSession {
  readonly kernel: RulesKernel;
  readonly province: ProvinceStateSlice;
}

export interface CreateProvinceGameParams extends CreateStarSystemGameParams {
  /** Optional runtime placements for scenarios with pre-established camps. */
  readonly startingCampEnvironIds?: readonly string[];
}

export function createProvinceInitialState(params: CreateProvinceGameParams): GameState & { readonly board: ProvinceBoard } {
  const { campaign, scenarioId, seed } = params;
  const scenario = campaign.scenarios.find(s => s.id === scenarioId);
  if (!scenario?.provinceSetup) throw new Error("Missing Province scenario setup.");
  const config = params.rulesetConfig ?? scenario.ruleset;
  if (config.tier !== "province") throw new Error("Expected Province rules.");
  const rules = compileRuleset(config);
  const planets: Record<string, PlanetState> = {};
  const environs: Record<string, EnvironState> = {};
  const provincePlanets: Record<string, ProvincePlanetState> = {};
  const late = scenario.setupMode === "late_uprising";
  for (const system of campaign.galaxy.systems) {
    if (!scenario.activeSystemIds.includes(system.id)) continue;
    for (const p of system.planets) {
      const override = scenario.planetOverrides?.[p.id];
      const planet: PlanetState = {
        id: p.id, loyalty: override?.loyalty ?? (late ? p.lateStart : p.earlyStart),
        controlState: override?.controlState ?? (late && p.lateStartInsurgentControlled ? "insurgent_controlled" : "hegemony_controlled"),
        pdbLevel: override?.pdbLevel ?? p.defaultPdbLevel, pdbStatus: override?.pdbStatus ?? "up",
        coupMarker: false, popularSurgeEnvironId: null, environIds: p.environs.map(e => e.id),
      };
      planets[p.id] = planet;
      provincePlanets[p.id] = {
        ...planet, planetId: p.id, systemId: system.id, provinceId: system.provinceId ?? system.id,
        isProvincialCapital: !!p.isProvincialCapital || !!campaign.galaxy.provinces?.some(x => x.capitalPlanetId === p.id),
        isCentralGovernmentSeat: !!p.isCentralGovernmentSeat, starFaringPopulations: p.starFaringPopulations ?? [],
        sovereignId: p.sovereignId ?? null, orbitalRescueUsedThisPhase: false, pdbTemporarilySuppressed: false,
      };
      for (const e of p.environs) environs[e.id] = {
        id: e.id, planetId: p.id, hasInsurgentCamp: false, campUsableTurn: null,
        reactionEligible: false, reactionUsed: false, missionPhaseFlags: {
          blockEnemySearch: false, blockCreatures: false, blockBonusDraws: false,
          extraBonusDraws: 0, usedFirstIgnoreEventTagsByGroup: {},
        },
      };
    }
  }
  for (const id of params.startingCampEnvironIds ?? []) {
    if (!Object.hasOwn(environs, id)) throw new Error("Inactive starting camp site.");
    environs[id] = { ...environs[id]!, hasInsurgentCamp: true, campUsableTurn: 1 };
  }
  if (scenario.reinforcements.some(r => r.trigger.kind !== "on_turns" || r.alternateIfPdbRepairedUnitTemplateId !== undefined)) {
    throw new Error("Unsupported Province reinforcement.");
  }
  if (!Object.values(planets).some(p => p.controlState === "insurgent_controlled" || p.controlState === "rebellion")) {
    const policy = scenario.provinceSetup.insurgentZeroControlledStartPolicy;
    if (policy === "reject" || (policy === "designated_planets" &&
        !scenario.startingInsurgentDeploymentPlanetIds?.some(id => planets[id]))) {
      throw new Error("No legal Insurgent starting planet.");
    }
  }
  const pool: Record<string, number> = {};
  for (const t of campaign.units) {
    const limit = resolveEffectiveProvincePoolLimit(campaign, t.role, t.id);
    if (limit && t.availableTiers.includes("province")) pool[t.id] = limit;
  }
  let nextEntitySeq = 1;
  const units: Record<string, UnitState> = {};
  const pendingPurchases: PendingPurchaseBatch[] = [];
  for (const role of ["hegemony", "insurgent"] as const) {
    const unitIds: string[] = [];
    for (const entry of scenario.startingForces[role].units) {
      const raw = campaign.units.find(t => t.id === entry.unitTemplateId && t.role === role);
      if (!raw || !Number.isSafeInteger(entry.count) || entry.count < 0 || entry.count > (pool[raw.id] ?? 0) ||
          entry.count > 10000) throw new Error("Invalid Province starting force.");
      const t = resolveEffectiveUnitTemplate(raw, "province");
      const affinity = entry.environType ?? t.purchasableEnvironTypes?.[0] ?? t.environAffinity;
      if (((t.purchasableEnvironTypes?.length ?? 0) > 1 && !entry.environType) ||
          (affinity && !templateSupportsEnvironType(t, affinity))) throw new Error("Invalid starting affinity.");
      if (!entry.count) continue;
      pool[t.id] = pool[t.id]! - entry.count;
      for (let n = 0; n < entry.count; n++) {
        const id = `unit_${role}_${nextEntitySeq}`;
        units[id] = {
          id, role, templateId: t.id, creationOrdinal: nextEntitySeq++, status: "pool",
          ...(affinity && { environAffinity: affinity }), environId: null, originEnvironId: null,
          movedThisSegment: false, reactedThisSegment: false, revealed: !t.hiddenStrength,
        };
        unitIds.push(id);
      }
    }
    if (unitIds.length) pendingPurchases.push({ id: `batch_${nextEntitySeq++}`, role, source: "setup_fp", fixed: true, unitIds });
  }
  const sovereigns: Record<string, SovereignRuntimeState> = {};
  for (const s of campaign.sovereigns ?? []) {
    if (!scenario.activeSovereignIds?.includes(s.id)) continue;
    const homeEnvironId = s.homeEnvironId ?? planets[s.homePlanetId]?.environIds[0];
    if (!homeEnvironId) throw new Error("Missing sovereign home site.");
    sovereigns[s.id] = {
      ...s.sovereignConfig, sovereignId: s.id, provinceId: s.provinceId, homePlanetId: s.homePlanetId,
      homeEnvironId, status: "unsummoned", controller: null, location: { kind: "environ", environId: homeEnvironId },
      movedThisTurn: false, performedActiveActionThisTurn: false, wounds: 0, detected: false,
      ...(s.homePopulationId && { homePopulationId: s.homePopulationId }),
      ...(s.spaceLeadership !== undefined && { spaceLeadership: s.spaceLeadership }),
      localRecruitmentBonus: s.sovereignConfig.localRecruitmentBonus ?? 0,
      activated: false, activeRole: null, capturedOrRemoved: false, assassinated: false, currentMilitaryUnitId: null,
    };
  }
  const clock = createInitialProvinceClock();
  const forcePointsByRole = scenario.startingForcePoints ?? { insurgent: 0, hegemony: 0 };
  const counters = () => ({ hq: 1, mod: 1, reveal: 1, reinf: 1 });
  const emptyCounts = () => ({ insurgent: {}, hegemony: {} });
  const board: ProvinceBoard = {
    activeTurnPhase: clock.phase, turnLimit: scenario.turnLimit, planets, environs, units,
    operatives: {}, possessions: {}, transports: {}, missionGroups: {}, outcome: null,
    startingOperativeCountByRole: {
      insurgent: scenario.startingForces.insurgent.operativeIds.length,
      hegemony: scenario.startingForces.hegemony.operativeIds.length,
    },
    publicEliminatedUnitCountsByTemplate: emptyCounts(), publicEliminatedUnitCountsByAffinity: emptyCounts(),
    publicScheduledReinforcementsDeliveredByTemplate: emptyCounts(), publicScheduledReinforcementsDeliveredByAffinity: emptyCounts(),
    intelObjective: { insurgent: false, hegemony: false }, queuedReinforcements: [],
    oncePerGameCreaturesUsed: [], itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    allocators: { nextPromptSeq: 1, nextEventSeq: 1, nextFrameSeq: 2, nextGrantSeq: 1, nextEntitySeq,
      nextPrivateEntitySeqByRole: { insurgent: counters(), hegemony: counters() },
      nextPrivateFrameSeqByRole: { insurgent: 1, hegemony: 1 } },
    province: {
      clock, planets: provincePlanets, sovereigns, spaceUnits: {}, spaceOperatives: {},
      hqMode: rules.hqMode, allowStationaryOrbitalInterception: !!config.allowStationaryOrbitalInterception,
      capitalLossLocksPdbPosture: !!config.corrections.capitalLossLocksPdbPosture,
      hq: createInitialHqState({ mode: rules.hqMode, tier: "province", config, startingPrivateBalance: forcePointsByRole.insurgent }),
      economy: { forcePointsByRole, purchasedCaps: emptyCounts(), pdbUpgradesThisTurn: {},
        poolRemainingByTemplate: pool, unitPoolRemaining: pool, pendingOffMapReinforcements: [],
        pendingPurchases, dueReinforcements: [], deferredReinforcements: [] },
      orbits: Object.fromEntries(Object.keys(planets).map(id => [id, {
        uninterceptedIdsByRole: { hegemony: [], insurgent: [] }, interceptionStack: null, pdbTemporarilySuppressed: false,
      }])),
      driftStacks: {}, cargoByCarrier: {}, pendingDominoQueue: [], pendingOffMapEntryByRole: {},
      committedEntryOrders: [], committedPersonalEntryOrders: [], concealedNav2DeclaredThisSegment: null,
      openFleetBattleFoughtPlanetIds: [], driftRecoveryEligibleStackIds: [], blockingLedgerByPlanet: {},
      preMoveLedger: { loadedPairKeys: [], unloadedPairKeysAtBoundary: [], visitedTransferTargetsByOperative: {} },
      resolvingMissionEnvironId: null, interceptionConsumedUnitIdsThisTurn: [], attackedPdbUnitIdsThisTurn: [],
    },
  };
  const deck = shuffleRouted(createRngForTier("province", seed), campaign.events.map(c => c.id),
    { legacyStream: "deck", v3Domain: "action_deck" });
  return {
    campaignId: campaign.manifest.id, scenarioId, revision: 0, turn: 1, phase: clock.phase, rng: deck.next,
    pendingDecisions: [], secretBase: { locationId: null, revealed: false }, actionLog: [], board,
    viewRevisions: { insurgent: 0, hegemony: 0 }, activeTurnRole: clock.activeRole,
    frameStack: [{ kind: "province_setup_stage", frameId: "province_setup_1" }], activeDecisionWindow: null,
    events: [], revealGrants: [], lastKnownByRole: { insurgent: [], hegemony: [] },
    actionDeck: { drawPile: deck.value, discardPile: [], resolving: [], reservedBonusBatches: {} },
    rulesFingerprint: rules.fingerprint, campaignFingerprint: computeCanonicalFingerprint(campaign),
  };
}

export function createProvinceSession(context: RuleContext): ProvinceSession {
  return {
    kernel: composeProvinceKernel(context),
    province: { clock: createInitialProvinceClock() },
  };
}
