import type { CampaignPack } from "../core/campaign.js";
import { compareOrdinal } from "../core/canonical.js";
import type { RulesetConfig } from "../core/config.js";
import type {
  CardId,
  EnvironId,
  LoyaltyLevel,
  OperativeId,
  PdbLevel,
  PdbStatus,
  PlanetControlState,
  PlanetId,
  PossessionId,
  Role,
  ScenarioId,
  TransportId,
  UnitId,
} from "../core/ids.js";
import { createRng } from "../core/rng.js";
import { shuffleRouted } from "../core/rng-adapter.js";
import type {
  DeckZonesState,
  EnvironState,
  GameState,
  OperativeState,
  PlanetState,
  PossessionState,
  StarSystemBoardState,
  TransportState,
  UnitState,
} from "../core/state.js";
import {
  compileRuleset,
  computeCanonicalFingerprint,
  RulesCompilationError,
} from "./compile.js";
import {
  findCharacterDef,
  findScenarioDef,
  findUnitTemplate,
  getControlledPlanetIds,
} from "./politics/state-helpers.js";

export interface CreateStarSystemGameParams {
  readonly campaign: CampaignPack;
  readonly scenarioId: ScenarioId;
  readonly seed: string | number;
  readonly rulesetConfig?: RulesetConfig;
}

/**
 * Initializes a deterministic Phase 1 Star System GameState from a CampaignPack and ScenarioDef.
 * - Compiles ruleset via `compileRuleset`.
 * - Initializes planets using `early_uprising`/`late_uprising`/`lateStartInsurgentControlled` + `planetOverrides`.
 * - Shuffles action deck and possession deck using `xoshiro128ss-v1` `"deck"` stream.
 * - Flags sides controlling 0 planets at start so their operatives/transports enter `"from space"` on Turn 1.
 * - Begins in `"setup"` phase with Hegemony placing forces first, then Insurgent.
 */
export function createStarSystemGameState(
  params: CreateStarSystemGameParams,
): GameState {
  const { campaign, scenarioId, seed } = params;
  const scenario = findScenarioDef(campaign, scenarioId);
  const effectiveConfig = params.rulesetConfig ?? scenario.ruleset;
  if (effectiveConfig.tier !== "star_system") {
    throw new RulesCompilationError(
      "UNSUPPORTED_TIER",
      `createStarSystemGameState only supports tier "star_system" (received "${effectiveConfig.tier}").`,
    );
  }
  const resolvedRuleset = compileRuleset(effectiveConfig);
  const campaignFingerprint = computeCanonicalFingerprint(campaign);

  let rng = createRng(seed);

  // 1. Initialize planets and environs for active systems
  const activeSystemSet = new Set(scenario.activeSystemIds);
  const planets: Record<PlanetId, PlanetState> = {};
  const environs: Record<EnvironId, EnvironState> = {};

  const activeSystems = [...campaign.galaxy.systems]
    .filter((s) => activeSystemSet.has(s.id))
    .sort((a, b) => compareOrdinal(a.id, b.id));

  for (const sys of activeSystems) {
    const sortedPlanets = [...sys.planets].sort((a, b) => compareOrdinal(a.id, b.id));
    for (const pDef of sortedPlanets) {
      const override = scenario.planetOverrides?.[pDef.id];
      const baseLoyalty: LoyaltyLevel =
        scenario.setupMode === "early_uprising" ? pDef.earlyStart : pDef.lateStart;
      const baseControl: PlanetControlState =
        scenario.setupMode === "late_uprising" && pDef.lateStartInsurgentControlled === true
          ? "insurgent_controlled"
          : "hegemony_controlled";

      const loyalty: LoyaltyLevel = override?.loyalty ?? baseLoyalty;
      const controlState: PlanetControlState = override?.controlState ?? baseControl;
      const pdbLevel: PdbLevel = override?.pdbLevel ?? pDef.defaultPdbLevel;
      const pdbStatus: PdbStatus = override?.pdbStatus ?? "up";

      const sortedEnvirons = [...pDef.environs].sort((a, b) => compareOrdinal(a.id, b.id));
      const environIds: EnvironId[] = [];
      for (const eDef of sortedEnvirons) {
        environIds.push(eDef.id);
        environs[eDef.id] = {
          id: eDef.id,
          planetId: pDef.id,
          hasInsurgentCamp: false,
          campUsableTurn: null,
          reactionEligible: false,
          reactionUsed: false,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            usedFirstIgnoreEventTagsByGroup: {},
          },
        };
      }

      planets[pDef.id] = {
        id: pDef.id,
        controlState,
        loyalty,
        coupMarker: false,
        pdbLevel,
        pdbStatus,
        popularSurgeEnvironId: null,
        environIds,
      };
    }
  }

  // 2. Initialize starting military units (in pool until setup.placeForces places them)
  // L-P1-1: Guard startingForces counts against non-safe/excessive integers and faction unitPoolLimits BEFORE allocation
  const MAX_STARTING_UNITS = 10_000;
  let nextEntitySeq = 1;
  const units: Record<UnitId, UnitState> = {};
  const createStartingUnits = (
    role: Role,
    entries: readonly { readonly unitTemplateId: string; readonly count: number }[],
  ): void => {
    const factionDef = campaign.factions.factions.find((f) => f.role === role);
    const poolLimits = factionDef?.unitPoolLimits;
    const aggregatedByTemplate = new Map<string, number>();
    let totalCount = 0;

    for (const entry of entries) {
      if (
        typeof entry.count !== "number" ||
        !Number.isSafeInteger(entry.count) ||
        entry.count < 0 ||
        entry.count > MAX_STARTING_UNITS
      ) {
        throw new Error(
          `Invalid starting unit count ${String(entry.count)} for template "${entry.unitTemplateId}" (${role}) in scenario "${scenarioId}".`,
        );
      }
      totalCount += entry.count;
      if (totalCount > MAX_STARTING_UNITS) {
        throw new Error(
          `Total starting unit count (${totalCount}) exceeds maximum allowed (${MAX_STARTING_UNITS}) for ${role} in scenario "${scenarioId}".`,
        );
      }
      const nextAgg = (aggregatedByTemplate.get(entry.unitTemplateId) ?? 0) + entry.count;
      aggregatedByTemplate.set(entry.unitTemplateId, nextAgg);
      if (
        poolLimits !== undefined &&
        Object.hasOwn(poolLimits, entry.unitTemplateId)
      ) {
        const limit = poolLimits[entry.unitTemplateId]!;
        if (nextAgg > limit) {
          throw new Error(
            `Starting force count (${nextAgg}) for unit template "${entry.unitTemplateId}" (${role}) exceeds faction unitPoolLimits (${limit}).`,
          );
        }
      }
    }

    const sorted = [...entries].sort((a, b) =>
      compareOrdinal(a.unitTemplateId, b.unitTemplateId),
    );
    for (const entry of sorted) {
      const tpl = findUnitTemplate(campaign, entry.unitTemplateId);
      const revealed = tpl?.hiddenStrength === true ? false : true;
      for (let i = 0; i < entry.count; i += 1) {
        const unitId = `unit_${role}_${nextEntitySeq}`;
        nextEntitySeq += 1;
        units[unitId] = {
          id: unitId,
          templateId: entry.unitTemplateId,
          role,
          environId: null,
          status: "pool",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed,
        };
      }
    }
  };
  createStartingUnits("hegemony", scenario.startingForces.hegemony.units);
  createStartingUnits("insurgent", scenario.startingForces.insurgent.units);

  // 3. Determine starting planet control per role (0 controlled planets => "from space" on Turn 1)
  const tempBoardForControl: StarSystemBoardState = {
    activeTurnPhase: "setup",
    turnLimit: scenario.turnLimit,
    planets,
    environs,
    units,
    operatives: {},
    possessions: {},
    transports: {},
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: {
      hegemony: scenario.startingForces.hegemony.operativeIds.length,
      insurgent: scenario.startingForces.insurgent.operativeIds.length,
    },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextPromptSeq: 1,
      nextEventSeq: 1,
      nextFrameSeq: 1,
      nextGrantSeq: 1,
      nextEntitySeq,
    },
  };

  const hegemonyControlledPlanets = getControlledPlanetIds(
    tempBoardForControl,
    "hegemony",
    resolvedRuleset.config,
  );
  const insurgentControlledPlanets = getControlledPlanetIds(
    tempBoardForControl,
    "insurgent",
    resolvedRuleset.config,
  );
  const hegemonyHasPlanet = hegemonyControlledPlanets.length > 0;
  const insurgentHasPlanet = insurgentControlledPlanets.length > 0;
  const defaultEnvironByRole: Record<Role, EnvironId | null> = {
    hegemony:
      hegemonyControlledPlanets[0] !== undefined
        ? (planets[hegemonyControlledPlanets[0]]?.environIds[0] ?? null)
        : null,
    insurgent:
      insurgentControlledPlanets[0] !== undefined
        ? (planets[insurgentControlledPlanets[0]]?.environIds[0] ?? null)
        : null,
  };

  // 4. Initialize operatives (active + reserve)
  const operatives: Record<OperativeId, OperativeState> = {};
  const activeOpIds = new Set<OperativeId>([
    ...scenario.startingForces.hegemony.operativeIds,
    ...scenario.startingForces.insurgent.operativeIds,
  ]);
  const reserveOpIds = new Set<OperativeId>(scenario.reserveOperativeIds ?? []);

  const addOperative = (opId: OperativeId, isReserve: boolean): void => {
    const def = findCharacterDef(campaign, opId);
    if (def === undefined) {
      throw new Error(`Operative "${opId}" referenced by scenario "${scenarioId}" not found.`);
    }
    const roleHasPlanet = def.role === "hegemony" ? hegemonyHasPlanet : insurgentHasPlanet;
    const lane: OperativeState["lane"] = isReserve
      ? "reserve"
      : roleHasPlanet
        ? "mission_stack"
        : "in_transit"; // "from space" Turn 1 entry flag
    operatives[opId] = {
      id: opId,
      role: def.role,
      environId: lane === "mission_stack" ? defaultEnvironByRole[def.role] : null,
      lane,
      wounds: 0,
      detected: false,
      actedThisTurn: false,
      disabledThisPhase: false,
      movedThisSegment: false,
      guardedById: null,
      transportId: null,
      activeModifiers: [],
    };
  };

  for (const opId of [...activeOpIds].sort(compareOrdinal)) {
    addOperative(opId, false);
  }
  for (const opId of [...reserveOpIds].sort(compareOrdinal)) {
    if (!activeOpIds.has(opId)) {
      addOperative(opId, true);
    }
  }

  // 5. Initialize transports (starting + deck)
  // L-P2-4: Reject duplicate starting transport IDs and contradictory/multiple transports assigned to the same operative
  const transportDefsById = new Map(
    campaign.possessions.transports.map((t) => [t.id, t]),
  );
  const startingTransportSet = new Set<TransportId>();
  const startingTransportRoleById = new Map<TransportId, Role>();
  const registerStartingTransports = (role: Role, ids: readonly TransportId[]): void => {
    for (const tid of ids) {
      if (startingTransportSet.has(tid)) {
        throw new Error(
          `Duplicate starting transport ID "${tid}" in scenario "${scenarioId}".`,
        );
      }
      const tDef = transportDefsById.get(tid);
      if (tDef === undefined) {
        throw new Error(
          `Unknown starting transport ID "${tid}" referenced by scenario "${scenarioId}".`,
        );
      }
      if (tDef.role !== role) {
        throw new Error(
          `Starting transport "${tid}" has role "${tDef.role}" but is assigned to "${role}" in scenario "${scenarioId}".`,
        );
      }
      startingTransportSet.add(tid);
      startingTransportRoleById.set(tid, role);
    }
  };
  registerStartingTransports("hegemony", scenario.startingForces.hegemony.transportIds);
  registerStartingTransports("insurgent", scenario.startingForces.insurgent.transportIds);

  const transports: Record<TransportId, TransportState> = {};
  const assignedTransportByOperative = new Map<OperativeId, TransportId>();
  for (const tDef of [...campaign.possessions.transports].sort((a, b) =>
    compareOrdinal(a.id, b.id),
  )) {
    const isStarting = startingTransportSet.has(tDef.id);
    const roleHasPlanet = tDef.role === "hegemony" ? hegemonyHasPlanet : insurgentHasPlanet;
    if (
      isStarting &&
      tDef.ownerOperativeId !== undefined &&
      tDef.exclusivePilotId !== undefined &&
      tDef.ownerOperativeId !== tDef.exclusivePilotId
    ) {
      throw new Error(
        `Starting transport "${tDef.id}" has contradictory ownerOperativeId ("${tDef.ownerOperativeId}") and exclusivePilotId ("${tDef.exclusivePilotId}").`,
      );
    }
    const candidateOwnerId = tDef.ownerOperativeId ?? tDef.exclusivePilotId;
    const ownerOpId =
      isStarting &&
      candidateOwnerId !== undefined &&
      operatives[candidateOwnerId] !== undefined
        ? candidateOwnerId
        : null;

    if (ownerOpId !== null) {
      const op = operatives[ownerOpId]!;
      if (op.role !== tDef.role) {
        throw new Error(
          `Starting transport "${tDef.id}" (${tDef.role}) cannot be assigned to operative "${ownerOpId}" (${op.role}).`,
        );
      }
      const existingTid = assignedTransportByOperative.get(ownerOpId);
      if (existingTid !== undefined) {
        throw new Error(
          `Multiple starting transports ("${existingTid}", "${tDef.id}") assigned to operative "${ownerOpId}".`,
        );
      }
      assignedTransportByOperative.set(ownerOpId, tDef.id);
    }

    const zone: TransportState["zone"] = !isStarting
      ? "deck"
      : roleHasPlanet
        ? "on_map"
        : "in_transit";

    transports[tDef.id] = {
      id: tDef.id,
      role: tDef.role,
      zone,
      environId: zone === "on_map" ? defaultEnvironByRole[tDef.role] : null,
      ownerOperativeId: ownerOpId,
      damaged: false,
      movedThisSegment: false,
    };

    if (ownerOpId !== null) {
      const op = operatives[ownerOpId]!;
      operatives[ownerOpId] = { ...op, transportId: tDef.id };
    }
  }

  // 6. Initialize possessions (starting + shuffled deck via "deck" stream)
  const startingPossessionSet = new Set<PossessionId>(
    scenario.startingForces.insurgent.possessionIds,
  );
  const possessions: Record<PossessionId, PossessionState> = {};
  const allPossessionIds = [...campaign.possessions.possessions]
    .map((p) => p.id)
    .sort(compareOrdinal);
  const deckPossessionIds = allPossessionIds.filter((id) => !startingPossessionSet.has(id));
  const shuffledPossessionDeck = shuffleRouted(rng, deckPossessionIds, { legacyStream: "deck", v3Domain: "setup" });
  rng = shuffledPossessionDeck.next;

  const startingInsurgentOps = [...scenario.startingForces.insurgent.operativeIds].sort(
    compareOrdinal,
  );
  let startingPosIdx = 0;
  for (const posId of allPossessionIds) {
    const isStartingOwned = startingPossessionSet.has(posId);
    const ownerOperativeId =
      isStartingOwned && startingInsurgentOps.length > 0
        ? startingInsurgentOps[startingPosIdx++ % startingInsurgentOps.length]!
        : null;
    possessions[posId] = {
      id: posId,
      zone: isStartingOwned ? "owned" : "deck",
      ownerOperativeId,
      confiscatedByRole: null,
      usedThisPhaseCount: {},
      declaredInContext: null,
    };
  }

  // 7. Initialize & shuffle Action Deck via "deck" stream
  const sortedCardIds: CardId[] = [...campaign.events]
    .map((c) => c.id)
    .sort(compareOrdinal);
  const shuffledCards = shuffleRouted(rng, sortedCardIds, { legacyStream: "deck", v3Domain: "action_deck" });
  rng = shuffledCards.next;

  const actionDeck: DeckZonesState = {
    drawPile: shuffledCards.value,
    discardPile: [],
    resolving: [],
    reservedBonusBatches: {},
  };

  // Touch setup stream with 0-cost deterministic invariant check (setup stream remains ready for randomized setup)
  const board: StarSystemBoardState = {
    ...tempBoardForControl,
    operatives,
    possessions,
    transports,
    allocators: {
      ...tempBoardForControl.allocators,
      nextEntitySeq,
    },
  };

  return {
    campaignId: campaign.manifest.id,
    scenarioId: scenario.id,
    revision: 0,
    turn: 1,
    phase: "setup",
    rng,
    pendingDecisions: [],
    secretBase: { locationId: null, revealed: false },
    actionLog: [],
    board,
    viewRevisions: { insurgent: 0, hegemony: 0 },
    activeTurnRole: "hegemony", // Hegemony places starting forces first in setup
    frameStack: [],
    activeDecisionWindow: null,
    events: [],
    revealGrants: [],
    lastKnownByRole: { insurgent: [], hegemony: [] },
    actionDeck,
    rulesFingerprint: resolvedRuleset.fingerprint,
    campaignFingerprint,
  };
}
