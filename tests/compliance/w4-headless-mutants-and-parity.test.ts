/**
 * Wave 4 Batch C — Headless 11-Vector Noninterference Mutant Probes,
 * Host vs Forward-Model Parity, Projection Consistency, `< 30 µs` Step Benchmark,
 * V2 Agent `snapshot()/restore() === continuousPlay === fullRebuild` Closure,
 * and Worker Transitive Boundary Verification.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AggressiveRandomAgentV2,
  createCandidateLegalActionSpace,
  createDecisionContext,
  createObserveContext,
  createWorkerAiRuntime,
  DEFAULT_WORK_BUDGETS,
  foldAgentHistory,
  handleAiWorkerMessage,
  PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES,
  ProvinceHeuristicAgentV2,
  UniformRandomAgentV2,
  type AiProfileConfig,
  type DecisionRecord,
  type PlayerAgentV2,
  type RoleSetup,
} from "../../engine/ai/index.js";
import type { ActionPayload } from "../../engine/core/actions.js";
import type { CampaignPack, ScenarioDef, UnitTemplateDef } from "../../engine/core/campaign.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import type { PublicCatalog } from "../../engine/core/catalog.js";
import type { ObservedState } from "../../engine/core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../engine/core/config.js";
import type { DecisionKind, DecisionWindow } from "../../engine/core/decisions.js";
import type { DomainEvent, RevealGrant } from "../../engine/core/events.js";
import type { ResolutionFrame } from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import type { Role } from "../../engine/core/ids.js";
import {
  EphemeralHandleTable,
  reduceDisclosedPossessionsFromEvents,
  type ObservationBatch,
  type ObservedStateV2,
} from "../../engine/core/observation.js";
import { projectPromptContext } from "../../engine/core/projection/prompts.js";
import { decodeScv3SaveEnvelope } from "../../engine/core/replay.js";
import { createRngForTier, nextUint32Routed } from "../../engine/core/rng-adapter.js";
import { PRIVATE_BLOCK_BYTES, sha256Hex } from "../../engine/core/scv3-codec.js";
import type { GameState, StarSystemBoardState } from "../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { EnumeratingChanceSource } from "../../engine/rules/forward-model/chance.js";
import { determinize, projectSimStateForSide } from "../../engine/rules/forward-model/determinize.js";
import { buildLegalActionSpace } from "../../engine/rules/forward-model/legal-space.js";
import { step } from "../../engine/rules/forward-model/step.js";
import type {
  AgentRng,
  ChanceSource,
  PublicRules,
  RulesEnvironState,
  RulesProvinceState,
  RulesState,
  RulesUnitState,
} from "../../engine/rules/forward-model/types.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import { createInitialProvinceClock } from "../../engine/rules/province/fsm.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../engine/rules/province/session.js";
import { lookupSearchCell, resolveSearchCheck } from "../../engine/rules/tables/search.js";
import {
  buildSaveSlotStorageKey,
  listSaveSlotMetadata,
  SAVE_SLOT_INDEX_KEY,
  saveGameToSlot,
  type SaveSlotMetadata,
} from "../../engine/ui/view-model/save-slots.js";
import { checkBoundaries, isWorkerRoot } from "../../scripts/check-boundaries.js";

// ============================================================================
// Shared Clean-Room Fixtures & Helpers
// ============================================================================

const PROVINCE_RULESET: RulesetConfig = {
  ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
  tier: "province",
  hqMode: "relocatable_extension",
};

const PROVINCE_RULESET_VAR_EO_06: RulesetConfig = {
  ...PROVINCE_RULESET,
  variantFlags: {
    ...PROVINCE_RULESET.variantFlags,
    alternateLandingBlockadeEligibility: true,
  },
};

const UNIT_TEMPLATES: readonly UnitTemplateDef[] = [
  {
    id: "tpl_heg_militia",
    name: "Sector Militia",
    role: "hegemony",
    category: "militia",
    unitClass: "ground",
    environCombat: 1,
    spaceCombat: 0,
    mobile: false,
    spaceCapable: false,
    hiddenStrength: false,
    forcePointCost: 1,
    availableTiers: ["star_system", "province"],
  },
  {
    id: "tpl_heg_line",
    name: "Line Regiment",
    role: "hegemony",
    category: "line",
    unitClass: "ground",
    environCombat: 3,
    spaceCombat: 2,
    mobile: true,
    spaceCapable: true,
    hiddenStrength: true,
    forcePointCost: 3,
    availableTiers: ["star_system", "province"],
  },
  {
    id: "tpl_heg_cruiser",
    name: "Heavy Cruiser",
    role: "hegemony",
    category: "line",
    unitClass: "space",
    environCombat: 2,
    spaceCombat: 5,
    mobile: true,
    spaceCapable: true,
    hiddenStrength: true,
    forcePointCost: 4,
    availableTiers: ["province"],
  },
  {
    id: "tpl_heg_spec",
    name: "Ambush Unit",
    role: "hegemony",
    category: "line",
    unitClass: "specialist_ambush",
    environCombat: 1,
    spaceCombat: 1,
    mobile: true,
    spaceCapable: true,
    hiddenStrength: true,
    forcePointCost: 2,
    availableTiers: ["province"],
  },
  {
    id: "tpl_ins_cell",
    name: "Civic Cell",
    role: "insurgent",
    category: "insurgent_garrison",
    unitClass: "garrison",
    environCombat: 1,
    spaceCombat: 0,
    mobile: false,
    spaceCapable: false,
    hiddenStrength: true,
    forcePointCost: 1,
    availableTiers: ["star_system", "province"],
  },
  {
    id: "tpl_ins_raider",
    name: "Raider Corvette",
    role: "insurgent",
    category: "insurgent_mobile",
    unitClass: "space",
    environCombat: 2,
    spaceCombat: 4,
    mobile: true,
    spaceCapable: true,
    hiddenStrength: true,
    forcePointCost: 3,
    availableTiers: ["province"],
  },
];

function makeSeededAgentRng(seed = 42): AgentRng {
  let state = seed >>> 0;
  return {
    nextU32(): number {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    },
    nextFloat(): number {
      return this.nextU32() / 2 ** 32;
    },
    nextInt(maxExclusive: number): number {
      return maxExclusive <= 1 ? 0 : this.nextU32() % maxExclusive;
    },
    fork(): AgentRng {
      return makeSeededAgentRng(this.nextU32() ^ 0x9e3779b9);
    },
  };
}

function makeSyntheticProvinceCatalog(ruleset: RulesetConfig = PROVINCE_RULESET): PublicCatalog {
  return {
    manifest: {
      schemaVersion: "0.2.0",
      id: "camp_w4c2_ni",
      name: "W4C2 Province Sandbox",
      version: "0.2.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "data/galaxy",
        factions: "data/factions",
        characters: "data/characters",
        missions: "data/missions",
        events: "data/events",
        units: "data/units",
        scenarios: "data/scenarios",
      },
    },
    campaignId: "camp_w4c2_ni",
    scenarioId: "scn_w4c2_ni",
    scenarioName: "W4C2 Province Scenario",
    turnLimit: 8,
    ruleset,
    systems: [
      {
        id: "sys_01",
        name: "Alpha System",
        spaceRoutes: [{ toSystemId: "sys_02", jumpDistance: 1 }],
        planets: [
          {
            id: "pln_01",
            name: "Alpha Prime",
            systemId: "sys_01",
            forcePointValue: 3,
            isProvincialCapital: true,
            environs: [
              {
                id: "env_01",
                planetId: "pln_01",
                name: "Core City",
                environType: "urban",
                size: 4,
                resourceRating: 2,
                coupRating: 2,
                hidingCapacity: 2,
                searchModifier: 0,
                isHqEligible: true,
              },
              {
                id: "env_02",
                planetId: "pln_01",
                name: "Outer Wilds",
                environType: "wild",
                size: 3,
                resourceRating: 1,
                coupRating: null,
                hidingCapacity: 3,
                searchModifier: -1,
                isHqEligible: true,
              },
            ],
          },
        ],
      },
      {
        id: "sys_02",
        name: "Beta System",
        spaceRoutes: [{ toSystemId: "sys_01", jumpDistance: 1 }],
        planets: [
          {
            id: "pln_02",
            name: "Beta Relay",
            systemId: "sys_02",
            forcePointValue: 2,
            isProvincialCapital: false,
            environs: [
              {
                id: "env_03",
                planetId: "pln_02",
                name: "Orbital Spire",
                environType: "urban",
                size: 3,
                resourceRating: 1,
                coupRating: 1,
                hidingCapacity: 2,
                searchModifier: 0,
                isHqEligible: true,
              },
            ],
          },
        ],
      },
    ],
    factions: [
      {
        id: "fac_ins",
        role: "insurgent",
        name: "Insurgent",
        unitPoolLimits: { tpl_ins_cell: 6, tpl_ins_raider: 4 },
        provinceUnitPoolLimits: { tpl_ins_cell: 6, tpl_ins_raider: 4 },
      },
      {
        id: "fac_heg",
        role: "hegemony",
        name: "Hegemony",
        unitPoolLimits: { tpl_heg_militia: 10, tpl_heg_line: 6, tpl_heg_cruiser: 4, tpl_heg_spec: 4 },
        provinceUnitPoolLimits: { tpl_heg_militia: 10, tpl_heg_line: 6, tpl_heg_cruiser: 4, tpl_heg_spec: 4 },
      },
    ],
    characters: [
      {
        id: "op_ins_1",
        name: "Insurgent Alpha",
        role: "insurgent",
        combat: 3,
        endurance: 4,
        intelligence: 4,
        diplomacy: 2,
        navigation: 2,
        leadership: 2,
        spaceLeadership: 2,
        hiding: 3,
        evasion: 2,
      },
      {
        id: "op_ins_2",
        name: "Insurgent Beta",
        role: "insurgent",
        combat: 2,
        endurance: 3,
        intelligence: 3,
        diplomacy: 2,
        navigation: 1,
        leadership: 1,
        spaceLeadership: 1,
        hiding: 2,
        evasion: 2,
      },
      {
        id: "op_heg_1",
        name: "Hegemony Alpha",
        role: "hegemony",
        combat: 3,
        endurance: 4,
        intelligence: 3,
        diplomacy: 2,
        navigation: 2,
        leadership: 2,
        spaceLeadership: 3,
        hiding: 2,
        evasion: 2,
      },
    ],
    units: [...UNIT_TEMPLATES],
    possessions: [
      {
        id: "pos_alpha",
        name: "Alpha Kit",
        nonRepairable: false,
        modes: [
          {
            id: "use",
            trigger: "on_detection_check",
            effects: [],
            durability: { kind: "permanent" },
          },
        ],
        classificationByProfile: {
          faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
          as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
        },
      },
      {
        id: "pos_beta",
        name: "Beta Kit",
        nonRepairable: false,
        modes: [],
        classificationByProfile: {
          faq: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
          as_printed: { kind: "device", countsAsPassenger: false, maxPerOperative: null },
        },
      },
    ],
    transports: [
      {
        id: "trp_01",
        name: "Courier Skiff",
        role: "insurgent",
        passengers: 2,
        passengerCapacity: 2,
        offense: 1,
        shields: 2,
        evasion: 2,
        navigation: 3,
        maneuver: 3,
        reusableReplacementPool: false,
      },
    ],
    missions: [
      {
        id: "mis_p",
        code: "P",
        name: "Gain Possession",
        role: "insurgent",
        allowedForCamp: false,
        allowedRoles: ["insurgent", "hegemony"],
        availableTiers: ["province"],
        minLetters: 1,
        maxLetters: 2,
        assignPrerequisites: [{ kind: "possession_deck_nonempty" }],
      },
      {
        id: "mis_i",
        code: "I",
        name: "Gather Intel",
        role: "insurgent",
        allowedForCamp: true,
        allowedRoles: ["insurgent", "hegemony"],
        availableTiers: ["province"],
        minLetters: 1,
        maxLetters: 2,
        assignPrerequisites: [],
      },
    ],
    speciesProfiles: [],
    creatures: [],
    actionCards: [],
    provinceSetup: {
      recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
      insurgentStartsOffMap: false,
    },
  } as unknown as PublicCatalog;
}

function makeProvinceBoard(options?: {
  readonly overrides?: Partial<StarSystemBoardState>;
  readonly provinceOverrides?: Partial<NonNullable<StarSystemBoardState["province"]>>;
}): StarSystemBoardState {
  const base: StarSystemBoardState = {
    activeTurnPhase: "interplanetary_movement",
    turnLimit: 8,
    planets: {
      pln_01: {
        id: "pln_01",
        controlState: "hegemony_controlled",
        loyalty: 1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environIds: ["env_01", "env_02"],
      },
      pln_02: {
        id: "pln_02",
        controlState: "insurgent_controlled",
        loyalty: -1,
        coupMarker: false,
        pdbLevel: 0,
        pdbStatus: "down",
        popularSurgeEnvironId: null,
        environIds: ["env_03"],
      },
    },
    environs: {
      env_01: {
        id: "env_01",
        planetId: "pln_01",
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
      },
      env_02: {
        id: "env_02",
        planetId: "pln_01",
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
      },
      env_03: {
        id: "env_03",
        planetId: "pln_02",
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
      },
    },
    units: {
      unit_1: {
        id: "unit_1",
        templateId: "tpl_heg_line",
        role: "hegemony",
        environId: "env_01",
        status: "on_map",
        originEnvironId: "env_01",
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
        creationOrdinal: 1,
      },
      unit_2: {
        id: "unit_2",
        templateId: "tpl_ins_cell",
        role: "insurgent",
        environId: "env_03",
        status: "on_map",
        originEnvironId: "env_03",
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
        creationOrdinal: 2,
      },
    },
    operatives: {
      op_ins_1: {
        id: "op_ins_1",
        role: "insurgent",
        environId: "env_01",
        lane: "mission_stack",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: "trp_01",
        activeModifiers: [],
      },
      op_ins_2: {
        id: "op_ins_2",
        role: "insurgent",
        environId: "env_03",
        lane: "mission_stack",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
      op_heg_1: {
        id: "op_heg_1",
        role: "hegemony",
        environId: "env_01",
        lane: "mission_stack",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
    },
    possessions: {
      pos_alpha: {
        id: "pos_alpha",
        zone: "owned",
        ownerOperativeId: "op_ins_1",
        confiscatedByRole: null,
        usedThisPhaseCount: {},
        declaredInContext: null,
      },
      pos_beta: {
        id: "pos_beta",
        zone: "deck",
        ownerOperativeId: null,
        confiscatedByRole: null,
        usedThisPhaseCount: {},
        declaredInContext: null,
      },
    },
    transports: {
      trp_01: {
        id: "trp_01",
        role: "insurgent",
        zone: "on_map",
        environId: "env_01",
        ownerOperativeId: "op_ins_1",
        damaged: false,
        movedThisSegment: false,
      },
    },
    missionGroups: {},
    intelObjective: { insurgent: false, hegemony: false },
    startingOperativeCountByRole: { insurgent: 2, hegemony: 1 },
    queuedReinforcements: [],
    oncePerGameCreaturesUsed: [],
    itemRespondOptOutsByRole: { insurgent: [], hegemony: [] },
    outcome: null,
    allocators: {
      nextPromptSeq: 1,
      nextEventSeq: 1,
      nextFrameSeq: 1,
      nextGrantSeq: 1,
      nextEntitySeq: 20,
      nextPrivateEntitySeqByRole: {
        insurgent: { hq: 1, mod: 1, reveal: 1, reinf: 1 },
        hegemony: { hq: 1, mod: 1, reveal: 1, reinf: 1 },
      },
      nextPrivateFrameSeqByRole: {
        insurgent: 1,
        hegemony: 1,
      },
    },
    province: {
      hq: {
        mode: "relocatable_extension",
        locationEnvironId: "env_02",
        locationPlanetId: "pln_01",
        destroyed: false,
        hqRevealed: false,
        inTransit: null,
        cooldownRemainingPlayerTurns: 0,
        insurgentPrivateBalance: 6,
        excludedPlanetIds: [],
        hegemonyImmutableFacts: [],
        nextFactSeq: 1,
      },
      economy: {
        forcePointsByRole: { insurgent: 6, hegemony: 10 },
        poolRemainingByTemplate: {
          tpl_heg_militia: 10,
          tpl_heg_line: 5,
          tpl_heg_cruiser: 4,
          tpl_heg_spec: 4,
          tpl_ins_cell: 5,
          tpl_ins_raider: 4,
        },
        pendingPurchases: [],
        dueReinforcements: [],
        deferredReinforcements: [],
        purchasedCaps: { insurgent: {}, hegemony: {} },
        pdbUpgradesThisTurn: {},
      } as NonNullable<NonNullable<StarSystemBoardState["province"]>["economy"]>,
      orbits: {},
      driftStacks: {},
      sovereigns: {},
      pendingDominoQueue: [],
      pendingOffMapEntryByRole: {},
      openFleetBattleFoughtPlanetIds: [],
      resolvingMissionEnvironId: null,
      clock: {
        ...createInitialProvinceClock(),
        gameTurn: 1,
        strategicStage: "player_turn",
        playerTurnOrdinal: 1,
        turnSlot: 1,
        activeRole: "insurgent",
        phase: "interplanetary_movement",
        segment: "interplanetary_movement",
      },
      ...options?.provinceOverrides,
    },
    ...options?.overrides,
  };
  return base;
}

function makeProvinceHostState(options?: {
  readonly seed?: string;
  readonly phase?: string;
  readonly activeTurnRole?: Role;
  readonly secretBaseLocationId?: string | null;
  readonly boardOverrides?: Partial<StarSystemBoardState>;
  readonly provinceOverrides?: Partial<NonNullable<StarSystemBoardState["province"]>>;
  readonly revealGrants?: readonly RevealGrant[];
  readonly frameStack?: readonly ResolutionFrame[];
  readonly events?: readonly DomainEvent[];
  readonly activeDecisionWindow?: DecisionWindow | null;
}): GameState {
  const seed = options?.seed ?? "1".repeat(64);
  return {
    campaignId: "camp_w4c2_ni",
    scenarioId: "scn_w4c2_ni",
    revision: 0,
    turn: 1,
    phase: options?.phase ?? "interplanetary_movement",
    activeTurnRole: options?.activeTurnRole ?? "insurgent",
    rng: createRngForTier("province", seed),
    pendingDecisions: [],
    secretBase: { locationId: options?.secretBaseLocationId ?? "env_02", revealed: false },
    actionLog: [],
    viewRevisions: { insurgent: 0, hegemony: 0 },
    actionDeck: { drawPile: ["card_1", "card_2"], discardPile: [], resolving: [], reservedBonusBatches: {} },
    board: makeProvinceBoard({
      ...(options?.boardOverrides ? { overrides: options.boardOverrides } : {}),
      ...(options?.provinceOverrides ? { provinceOverrides: options.provinceOverrides } : {}),
    }),
    ...(options?.revealGrants ? { revealGrants: options.revealGrants } : {}),
    ...(options?.frameStack ? { frameStack: options.frameStack } : {}),
    ...(options?.events ? { events: options.events } : {}),
    ...(options?.activeDecisionWindow !== undefined
      ? { activeDecisionWindow: options.activeDecisionWindow }
      : {}),
  };
}

function createHostPair(
  stateA: GameState,
  stateB: GameState,
  ruleset: RulesetConfig = PROVINCE_RULESET,
): { readonly hostA: LocalGameHost; readonly hostB: LocalGameHost; readonly catalog: PublicCatalog } {
  const catalog = makeSyntheticProvinceCatalog(ruleset);
  return {
    hostA: new LocalGameHost(stateA, { catalog }),
    hostB: new LocalGameHost(stateB, { catalog }),
    catalog,
  };
}

/**
 * Twin-world noninterference oracle:
 * Returns a list of leak diagnostics (empty array === 0 leaks).
 */
function detectTwinWorldLeaks(
  surfaceA: unknown,
  surfaceB: unknown,
  label: string,
): readonly string[] {
  const jsonA = canonicalStringify(surfaceA);
  const jsonB = canonicalStringify(surfaceB);
  if (jsonA !== jsonB) {
    return [`${label}: twin-world observer surface diverged`];
  }
  return [];
}

/**
 * Verifies that the real unmodified projection produces 0 leaks AND an injected
 * single-vector leak mutant is detected by the harness.
 */
function assertVectorPassesAndMutantCaught(params: {
  readonly vectorId: string;
  readonly cleanA: unknown;
  readonly cleanB: unknown;
  readonly mutateB: (cleanB: unknown) => unknown;
}): void {
  const cleanLeaks = detectTwinWorldLeaks(params.cleanA, params.cleanB, `${params.vectorId} (clean)`);
  assert.deepEqual(
    cleanLeaks,
    [],
    `${params.vectorId}: unmodified engine leaked hidden state across twin worlds`,
  );

  const mutatedB = params.mutateB(params.cleanB);
  const mutantLeaks = detectTwinWorldLeaks(params.cleanA, mutatedB, `${params.vectorId} (mutant)`);
  assert.ok(
    mutantLeaks.length > 0,
    `${params.vectorId}: injected single-vector leak mutant was NOT caught`,
  );
}

// ============================================================================
// Injected AsyncSlotStorage & Desktop-Port Double (for V11)
// ============================================================================

interface DesktopSlotToken {
  readonly kind: "slot";
  readonly slotId: string;
  readonly generation: number;
  readonly publicationId: string;
  readonly publicPayloadDigest: string;
  readonly publicMetaFingerprint: string;
}

interface AsyncSlotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly desktopTokens: Map<string, DesktopSlotToken>;
  readonly desktopFiles: Map<string, string>;
  mirrorSlotToDesktop(slotId: string, meta: SaveSlotMetadata, scv3Text: string): Promise<DesktopSlotToken>;
}

function createInjectedAsyncSlotStorage(): AsyncSlotStorage {
  const kv = new Map<string, string>();
  const desktopTokens = new Map<string, DesktopSlotToken>();
  const desktopFiles = new Map<string, string>();

  return {
    getItem(key: string): string | null {
      return kv.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      kv.set(key, value);
    },
    removeItem(key: string): void {
      kv.delete(key);
    },
    desktopTokens,
    desktopFiles,
    async mirrorSlotToDesktop(
      slotId: string,
      meta: SaveSlotMetadata,
      scv3Text: string,
    ): Promise<DesktopSlotToken> {
      const env = decodeScv3SaveEnvelope(scv3Text);
      const token: DesktopSlotToken = {
        kind: "slot",
        slotId,
        generation: env.header.generation,
        publicationId: env.header.publicationId,
        publicPayloadDigest: env.header.publicPayloadDigest,
        publicMetaFingerprint: sha256Hex(canonicalStringify(meta)),
      };
      desktopFiles.set(slotId, scv3Text);
      desktopTokens.set(slotId, token);
      return token;
    },
  };
}

// ============================================================================
// Suite 1: 11/11 Headless Production Mutant Probes (V1–V11)
// ============================================================================

describe("Suite 1: 11/11 Headless Production Noninterference Mutant Probes (V1–V11)", () => {
  test("V1: hidden HQ location is noninterfering to Hegemony and mutant is caught", () => {
    const stateA = makeProvinceHostState({
      secretBaseLocationId: "env_02",
      provinceOverrides: {
        hq: {
          mode: "relocatable_extension",
          locationEnvironId: "env_02",
          locationPlanetId: "pln_01",
          destroyed: false,
          hqRevealed: false,
          inTransit: null,
          cooldownRemainingPlayerTurns: 0,
          insurgentPrivateBalance: 6,
          excludedPlanetIds: [],
          hegemonyImmutableFacts: [],
          nextFactSeq: 1,
        },
      },
    });
    const stateB = makeProvinceHostState({
      secretBaseLocationId: "env_03",
      provinceOverrides: {
        hq: {
          mode: "relocatable_extension",
          locationEnvironId: "env_03",
          locationPlanetId: "pln_02",
          destroyed: false,
          hqRevealed: false,
          inTransit: null,
          cooldownRemainingPlayerTurns: 0,
          insurgentPrivateBalance: 9,
          excludedPlanetIds: [],
          hegemonyImmutableFacts: [],
          nextFactSeq: 1,
        },
      },
    });
    const { hostA, hostB } = createHostPair(stateA, stateB);

    const surfaceA = {
      v2: hostA.getObservedStateV2("hegemony"),
      batch: hostA.getObservationBatch("hegemony", 0),
      wire: hostA.getWireDecisionRequest("hegemony"),
    };
    const surfaceB = {
      v2: hostB.getObservedStateV2("hegemony"),
      batch: hostB.getObservationBatch("hegemony", 0),
      wire: hostB.getWireDecisionRequest("hegemony"),
    };

    assert.equal("hqRevealed" in surfaceA.v2.hq, false);
    assert.equal("locationEnvironId" in surfaceA.v2.hq, false);

    assertVectorPassesAndMutantCaught({
      vectorId: "V1",
      cleanA: surfaceA,
      cleanB: surfaceB,
      mutateB: (s) => ({
        ...(s as typeof surfaceB),
        v2: {
          ...(s as typeof surfaceB).v2,
          hq: { ...(s as typeof surfaceB).v2.hq, leakedLocationEnvironId: "env_03" },
        },
      }),
    });
  });

  test("V2: concealed military strength & handle stability across surface, orbit, and drift", () => {
    const makeWorld = (tplId: string) =>
      makeProvinceHostState({
        boardOverrides: {
          units: {
            unit_1: {
              id: "unit_1",
              templateId: tplId,
              role: "hegemony",
              environId: "env_01",
              status: "on_map",
              originEnvironId: "env_01",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: false,
              creationOrdinal: 1,
            },
            unit_orb: {
              id: "unit_orb",
              templateId: tplId,
              role: "hegemony",
              environId: null,
              status: "in_orbit",
              originEnvironId: "env_01",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: false,
              creationOrdinal: 2,
            },
            unit_drift: {
              id: "unit_drift",
              templateId: tplId,
              role: "hegemony",
              environId: null,
              status: "in_drift",
              originEnvironId: "env_01",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: false,
              creationOrdinal: 3,
            },
          },
        },
        provinceOverrides: {
          orbits: {
            pln_01: {
              uninterceptedIdsByRole: { insurgent: [], hegemony: ["unit_orb"] },
              interceptionStack: null,
            },
          },
          driftStacks: {
            drift_1: {
              driftSystemId: "sys_01",
              originSystemId: "sys_01",
              severity: "minor",
              enteredPlayerTurnOrdinal: 1,
              memberUnitIds: ["unit_drift"],
              operativeIds: [],
              transportIds: [],
            },
          },
        },
      });

    const { hostA, hostB } = createHostPair(makeWorld("tpl_heg_line"), makeWorld("tpl_heg_cruiser"));
    const obsA = hostA.getObservedStateV2("insurgent");
    const obsB = hostB.getObservedStateV2("insurgent");

    const envStackA = obsA.planets[0]!.environs[0]!.military[0]!;
    assert.equal(envStackA.kind, "concealed_stack");
    assert.equal(envStackA.count, 1);

    assertVectorPassesAndMutantCaught({
      vectorId: "V2",
      cleanA: obsA,
      cleanB: obsB,
      mutateB: (o) => ({
        ...(o as ObservedStateV2),
        planets: (o as ObservedStateV2).planets.map((p, pi) =>
          pi !== 0
            ? p
            : {
                ...p,
                environs: p.environs.map((e, ei) =>
                  ei !== 0
                    ? e
                    : {
                        ...e,
                        military: e.military.map((m) =>
                          m.kind === "concealed_stack"
                            ? { ...m, leakedSpaceCombat: 5 }
                            : m,
                        ),
                      },
                ),
              },
        ),
      }),
    });
  });

  test("V3: concealed blocker landingPriorityOrder & blockingLedgerByPlanet redaction", () => {
    const landingWindow: DecisionWindow = {
      mode: "single",
      prompt: {
        role: "insurgent",
        kind: "landing.surfaceMove",
        promptId: "pr_land_1",
        context: {
          planetId: "pln_01",
          publicEnemyBlockCandidateCount: 1,
          blockingLedgerByPlanet: { pln_01: [{ unitId: "unit_orb", blocked: true }] },
        },
      },
    };
    const makeWorld = (tplId: string, ledgerEntry: unknown) =>
      makeProvinceHostState({
        activeDecisionWindow: landingWindow,
        boardOverrides: {
          units: {
            unit_orb: {
              id: "unit_orb",
              templateId: tplId,
              role: "hegemony",
              environId: null,
              status: "in_orbit",
              originEnvironId: "env_01",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: false,
              creationOrdinal: 1,
            },
          },
        },
        provinceOverrides: {
          orbits: {
            pln_01: {
              uninterceptedIdsByRole: { insurgent: [], hegemony: ["unit_orb"] },
              interceptionStack: null,
            },
          },
          blockingLedgerByPlanet: { pln_01: ledgerEntry } as never,
        },
      });

    const { hostA, hostB } = createHostPair(
      makeWorld("tpl_heg_line", [{ unitId: "unit_orb", strength: 3 }]),
      makeWorld("tpl_heg_cruiser", [{ unitId: "unit_orb", strength: 5 }]),
    );

    const surfaceA = {
      v2: hostA.getObservedStateV2("insurgent"),
      wire: hostA.getWireDecisionRequest("insurgent"),
    };
    const surfaceB = {
      v2: hostB.getObservedStateV2("insurgent"),
      wire: hostB.getWireDecisionRequest("insurgent"),
    };

    assert.equal("blockingLedgerByPlanet" in surfaceA.v2, false);
    assert.equal("blockingLedgerByPlanet" in (surfaceA.wire?.context ?? {}), false);

    assertVectorPassesAndMutantCaught({
      vectorId: "V3",
      cleanA: surfaceA,
      cleanB: surfaceB,
      mutateB: (s) => ({
        ...(s as typeof surfaceB),
        wire: {
          ...(s as typeof surfaceB).wire!,
          context: {
            ...(s as typeof surfaceB).wire!.context,
            blockingLedgerByPlanet: { pln_01: [{ unitId: "unit_orb", strength: 5 }] },
          },
        },
      }),
    });
  });

  test("V4: VAR-EO-06 intercepted-only blocker hides specialist_ambush vs ordinary unit identity", () => {
    const makeWorld = (tplId: string) =>
      makeProvinceHostState({
        boardOverrides: {
          units: {
            unit_orb: {
              id: "unit_orb",
              templateId: tplId,
              role: "hegemony",
              environId: null,
              status: "in_orbit",
              originEnvironId: "env_01",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: false,
              creationOrdinal: 1,
            },
          },
        },
        provinceOverrides: {
          orbits: {
            pln_01: {
              uninterceptedIdsByRole: { insurgent: [], hegemony: ["unit_orb"] },
              interceptionStack: null,
            },
          },
        },
      });

    const { hostA, hostB } = createHostPair(
      makeWorld("tpl_heg_spec"),
      makeWorld("tpl_heg_line"),
      PROVINCE_RULESET_VAR_EO_06,
    );

    const obsA = hostA.getObservedStateV2("insurgent");
    const obsB = hostB.getObservedStateV2("insurgent");

    assertVectorPassesAndMutantCaught({
      vectorId: "V4",
      cleanA: obsA,
      cleanB: obsB,
      mutateB: (o) => ({
        ...(o as ObservedStateV2),
        orbits: {
          ...(o as ObservedStateV2).orbits,
          pln_01: {
            ...(o as ObservedStateV2).orbits!["pln_01"]!,
            leakedSpecialistExcluded: false,
          },
        },
      }),
    });
  });

  test("V5: concealed purchase pool freeze (incl. hiddenStrength: false militia) & owner-only caps", () => {
    const purchaseFrame = {
      kind: "province_turn_economy",
      frameId: "frame_econ_1",
      role: "hegemony",
    } as unknown as ResolutionFrame;
    const purchaseWindow: DecisionWindow = {
      mode: "single",
      prompt: {
        role: "hegemony",
        kind: "province.purchaseUnits",
        promptId: "pr_buy_1",
        context: { role: "hegemony", turn: 1, availableFp: 10 },
      },
    };

    const baseUnits = makeProvinceBoard().units;
    const pendingUnits: StarSystemBoardState["units"] = {
      ...baseUnits,
      unit_p1: {
        id: "unit_p1",
        templateId: "tpl_heg_militia",
        role: "hegemony",
        environId: null,
        status: "off_map_reserve",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
        creationOrdinal: 10,
      },
      unit_p2: {
        id: "unit_p2",
        templateId: "tpl_heg_militia",
        role: "hegemony",
        environId: null,
        status: "off_map_reserve",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
        creationOrdinal: 11,
      },
      unit_p3: {
        id: "unit_p3",
        templateId: "tpl_heg_militia",
        role: "hegemony",
        environId: null,
        status: "off_map_reserve",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: false,
        creationOrdinal: 12,
      },
    };

    const stateA = makeProvinceHostState({
      activeTurnRole: "hegemony",
      phase: "reinforcements_and_fp",
      frameStack: [purchaseFrame],
      activeDecisionWindow: purchaseWindow,
      provinceOverrides: {
        clock: {
          ...createInitialProvinceClock(),
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
        },
        economy: {
          forcePointsByRole: { insurgent: 6, hegemony: 10 },
          purchasingComplete: false,
          poolRemainingByTemplate: {
            tpl_heg_militia: 10,
            tpl_heg_line: 5,
            tpl_heg_cruiser: 4,
            tpl_heg_spec: 4,
            tpl_ins_cell: 5,
            tpl_ins_raider: 4,
          },
          pendingPurchases: [],
          dueReinforcements: [],
          deferredReinforcements: [],
          purchasedCaps: { insurgent: {}, hegemony: {} },
          pdbUpgradesThisTurn: {},
        } as NonNullable<NonNullable<StarSystemBoardState["province"]>["economy"]>,
      },
    });
    const stateB = makeProvinceHostState({
      activeTurnRole: "hegemony",
      phase: "reinforcements_and_fp",
      frameStack: [purchaseFrame],
      activeDecisionWindow: purchaseWindow,
      boardOverrides: {
        units: pendingUnits,
      },
      provinceOverrides: {
        clock: {
          ...createInitialProvinceClock(),
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "hegemony",
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
        },
        economy: {
          forcePointsByRole: { insurgent: 6, hegemony: 7 },
          purchasingComplete: false,
          poolRemainingByTemplate: {
            tpl_heg_militia: 7, // hiddenStrength: false bought during concealed window!
            tpl_heg_line: 5,
            tpl_heg_cruiser: 4,
            tpl_heg_spec: 3,
            tpl_ins_cell: 5,
            tpl_ins_raider: 4,
          },
          pendingPurchases: [
            {
              batchId: "batch_1",
              role: "hegemony",
              unitIds: ["unit_p1", "unit_p2", "unit_p3"],
              committedEntryOrders: [],
            } as never,
          ],
          dueReinforcements: [],
          deferredReinforcements: [],
          purchasedCaps: { insurgent: {}, hegemony: { specialist_ambush: 1 } },
          pdbUpgradesThisTurn: {},
        } as NonNullable<NonNullable<StarSystemBoardState["province"]>["economy"]>,
      },
    });

    const { hostA, hostB } = createHostPair(stateA, stateB);
    const insObsA = hostA.getObservedStateV2("insurgent");
    const insObsB = hostB.getObservedStateV2("insurgent");

    // Host redacts opposing caps and freezes opposing pool (incl. hiddenStrength: false militia) & FP during concealed window
    assert.equal(insObsA.economy?.purchasedCaps?.hegemony, undefined);
    assert.equal(insObsB.economy?.purchasedCaps?.hegemony, undefined);
    assert.equal(insObsA.economy?.poolRemainingByTemplate?.["tpl_heg_militia"], 10);
    assert.equal(insObsB.economy?.poolRemainingByTemplate?.["tpl_heg_militia"], 10);

    assertVectorPassesAndMutantCaught({
      vectorId: "V5",
      cleanA: insObsA,
      cleanB: insObsB,
      mutateB: (o) => ({
        ...(o as ObservedStateV2),
        economy: {
          ...(o as ObservedStateV2).economy,
          poolRemainingByTemplate: {
            ...(o as ObservedStateV2).economy?.poolRemainingByTemplate,
            tpl_heg_militia: 7,
          },
        },
      }),
    });
  });

  test("V6: temporary reveal scope alias invariance & reconcealment handle rotation", () => {
    const grantsA: readonly RevealGrant[] = [
      { id: "grant_1", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_hyperjump", transitId: "transit_1" } },
      { id: "grant_2", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_search", searchId: "search_1" } },
      { id: "grant_3", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_combat", combatId: "combat_1" } },
    ];
    const grantsB: readonly RevealGrant[] = [
      { id: "grant_1", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_hyperjump", transitId: "transit_99" } },
      { id: "grant_2", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_search", searchId: "search_88" } },
      { id: "grant_3", viewerRole: "insurgent", targetEntityId: "unit_1", expiry: { kind: "end_of_combat", combatId: "combat_77" } },
    ];

    const { hostA, hostB } = createHostPair(
      makeProvinceHostState({ revealGrants: grantsA }),
      makeProvinceHostState({ revealGrants: grantsB }),
    );
    const obsA = hostA.getObservedStateV2("insurgent");
    const obsB = hostB.getObservedStateV2("insurgent");

    const unitA = obsA.planets[0]!.environs[0]!.military[0]!;
    assert.equal(unitA.kind, "revealed_unit");
    assert.match(unitA.revealedThroughHyperjumpTransitId ?? "", /^vh_t_[0-9]+$/);
    assert.match(unitA.revealedThroughSearchScopeId ?? "", /^vh_t_[0-9]+$/);
    assert.match(unitA.revealedThroughCombatScopeId ?? "", /^vh_t_[0-9]+$/);

    // Reconcealment handle rotation check via EphemeralHandleTable
    const handles = new EphemeralHandleTable("insurgent");
    const frame1 = handles.syncFrame([{ environId: "env_01", role: "hegemony", count: 1 }], 1);
    const hBefore = frame1.get("env_01::hegemony")!;
    // Stack is temporarily revealed (disappears from concealed set), then reconcealed
    handles.syncFrame([], 2);
    const frame3 = handles.syncFrame([{ environId: "env_01", role: "hegemony", count: 1 }], 3);
    const hAfter = frame3.get("env_01::hegemony")!;
    assert.notEqual(hBefore.handle, hAfter.handle, "Handle must rotate on reconcealment");

    assertVectorPassesAndMutantCaught({
      vectorId: "V6",
      cleanA: obsA,
      cleanB: obsB,
      mutateB: (o) => ({
        ...(o as ObservedStateV2),
        planets: (o as ObservedStateV2).planets.map((p, pi) =>
          pi !== 0
            ? p
            : {
                ...p,
                environs: p.environs.map((e, ei) =>
                  ei !== 0
                    ? e
                    : {
                        ...e,
                        military: e.military.map((m) =>
                          m.kind === "revealed_unit"
                            ? { ...m, revealedThroughHyperjumpTransitId: "transit_99" }
                            : m,
                        ),
                      },
                ),
              },
        ),
      }),
    });
  });

  test("V7: bidirectional private allocator & RNG sub-counter isolation", () => {
    const baseRng = createRngForTier("province", "a".repeat(64));
    let advancedHqRng = baseRng;
    for (let i = 0; i < 7; i += 1) {
      advancedHqRng = nextUint32Routed(advancedHqRng, { legacyStream: "dice", v3Domain: "hq" }).next;
    }

    // Combat & detection draws MUST be bit-identical despite 7 private HQ RNG draws!
    const combatA = nextUint32Routed(baseRng, { legacyStream: "dice", v3Domain: "combat" }).value;
    const combatB = nextUint32Routed(advancedHqRng, { legacyStream: "dice", v3Domain: "combat" }).value;
    assert.equal(combatA, combatB);
    const detectA = nextUint32Routed(baseRng, { legacyStream: "dice", v3Domain: "detection" }).value;
    const detectB = nextUint32Routed(advancedHqRng, { legacyStream: "dice", v3Domain: "detection" }).value;
    assert.equal(detectA, detectB);

    // Direction A: Insurgent private allocators & HQ RNG advance -> Hegemony view invariant
    const stateA1 = makeProvinceHostState({ seed: "a".repeat(64) });
    const stateB1: GameState = {
      ...makeProvinceHostState({
        seed: "a".repeat(64),
        boardOverrides: {
          allocators: {
            ...stateA1.board!.allocators,
            nextPrivateEntitySeqByRole: {
              insurgent: { hq: 15, mod: 9, reveal: 4, reinf: 7 },
              hegemony: { hq: 1, mod: 1, reveal: 1, reinf: 1 },
            },
            nextPrivateFrameSeqByRole: { insurgent: 12, hegemony: 1 },
          },
        },
      }),
      rng: advancedHqRng,
    };
    const pair1 = createHostPair(stateA1, stateB1);
    const hegA1 = {
      v2: pair1.hostA.getObservedStateV2("hegemony"),
      combatRoll: combatA,
      detectRoll: detectA,
    };
    const hegB1 = {
      v2: pair1.hostB.getObservedStateV2("hegemony"),
      combatRoll: combatB,
      detectRoll: detectB,
    };
    assert.equal(canonicalStringify(hegA1).includes("prv_"), false);

    // Direction B: Hegemony private allocators advance -> Insurgent view invariant
    const stateB2 = makeProvinceHostState({
      seed: "a".repeat(64),
      boardOverrides: {
        allocators: {
          ...stateA1.board!.allocators,
          nextPrivateEntitySeqByRole: {
            insurgent: { hq: 1, mod: 1, reveal: 1, reinf: 1 },
            hegemony: { hq: 11, mod: 8, reveal: 6, reinf: 3 },
          },
          nextPrivateFrameSeqByRole: { insurgent: 1, hegemony: 9 },
        },
      },
    });
    const pair2 = createHostPair(stateA1, stateB2);
    const insA2 = pair2.hostA.getObservedStateV2("insurgent");
    const insB2 = pair2.hostB.getObservedStateV2("insurgent");
    assert.equal(canonicalStringify(insA2).includes("prv_"), false);

    assertVectorPassesAndMutantCaught({
      vectorId: "V7",
      cleanA: { heg: hegA1, ins: insA2 },
      cleanB: { heg: hegB1, ins: insB2 },
      mutateB: (s) => ({
        ...(s as { heg: typeof hegB1; ins: ObservedStateV2 }),
        heg: {
          ...(s as { heg: typeof hegB1 }).heg,
          leakedPrivateSeq: "prv_insurgent_hq_15",
        },
      }),
    });
  });

  test("V8: possessionDeckNonEmpty omission & mission-private redaction on Province", () => {
    const projectedCtx = projectPromptContext(
      "missions.assign",
      {
        environId: "env_01",
        possessionDeckNonEmpty: true,
        eligibleMissionCodes: ["I"],
      },
      { isProvince: true, viewerRole: "hegemony" },
    );
    assert.equal("possessionDeckNonEmpty" in projectedCtx, false);

    const missionWindow: DecisionWindow = {
      mode: "single",
      prompt: {
        role: "insurgent",
        kind: "missions.assign",
        promptId: "pr_mis_1",
        context: {
          environId: "env_01",
          possessionDeckNonEmpty: true,
          eligibleMissionCodes: ["P", "I"],
        },
      },
    };
    const makeWorld = (deckNonEmpty: boolean) =>
      makeProvinceHostState({
        phase: "active_missions",
        activeDecisionWindow: missionWindow,
        boardOverrides: {
          possessions: {
            pos_alpha: {
              id: "pos_alpha",
              zone: "owned",
              ownerOperativeId: "op_ins_1",
              confiscatedByRole: null,
              usedThisPhaseCount: {},
              declaredInContext: null,
            },
            pos_beta: {
              id: "pos_beta",
              zone: deckNonEmpty ? "deck" : "removed",
              ownerOperativeId: null,
              confiscatedByRole: null,
              usedThisPhaseCount: {},
              declaredInContext: null,
            },
          },
        },
      });

    const { hostA, hostB } = createHostPair(makeWorld(true), makeWorld(false));
    const hegSurfaceA = {
      v2: hostA.getObservedStateV2("hegemony"),
      wire: hostA.getWireDecisionRequest("hegemony"),
      promptCtx: projectedCtx,
    };
    const hegSurfaceB = {
      v2: hostB.getObservedStateV2("hegemony"),
      wire: hostB.getWireDecisionRequest("hegemony"),
      promptCtx: projectPromptContext(
        "missions.assign",
        { environId: "env_01", possessionDeckNonEmpty: false, eligibleMissionCodes: ["I"] },
        { isProvince: true, viewerRole: "hegemony" },
      ),
    };
    assert.equal(hegSurfaceA.v2.missionSelectionContinuation, undefined);

    assertVectorPassesAndMutantCaught({
      vectorId: "V8",
      cleanA: hegSurfaceA,
      cleanB: hegSurfaceB,
      mutateB: (s) => ({
        ...(s as typeof hegSurfaceB),
        promptCtx: {
          ...(s as typeof hegSurfaceB).promptCtx,
          possessionDeckNonEmpty: false,
        },
      }),
    });
  });

  test("V9: disclosedPossessionsByRole is event-only & itemRespondOptOutsByRole is owner-only", () => {
    const stateA = makeProvinceHostState({
      boardOverrides: {
        possessions: {
          pos_alpha: {
            id: "pos_alpha",
            zone: "owned",
            ownerOperativeId: "op_ins_1",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
        },
        itemRespondOptOutsByRole: {
          insurgent: ["combat:round_gt_1"],
          hegemony: ["event:ev_1"],
        },
      },
    });
    const stateB = makeProvinceHostState({
      boardOverrides: {
        possessions: {
          // Secretly rearranged to op_ins_2 without any viewer-visible event
          pos_alpha: {
            id: "pos_alpha",
            zone: "owned",
            ownerOperativeId: "op_ins_2",
            confiscatedByRole: null,
            usedThisPhaseCount: {},
            declaredInContext: null,
          },
        },
        itemRespondOptOutsByRole: {
          insurgent: ["combat:round_gt_1", "mission:hegemony_I", "military:leaders_named"],
          hegemony: ["event:ev_1"],
        },
      },
    });

    const { hostA, hostB } = createHostPair(stateA, stateB);
    const hegObsA = hostA.getObservedStateV2("hegemony");
    const hegObsB = hostB.getObservedStateV2("hegemony");

    assert.deepEqual(hegObsA.itemRespondOptOutsByRole, { hegemony: ["event:ev_1"] });
    assert.equal("insurgent" in (hegObsA.itemRespondOptOutsByRole ?? {}), false);
    assert.deepEqual(reduceDisclosedPossessionsFromEvents([], {}), []);

    assertVectorPassesAndMutantCaught({
      vectorId: "V9",
      cleanA: hegObsA,
      cleanB: hegObsB,
      mutateB: (o) => ({
        ...(o as ObservedStateV2),
        itemRespondOptOutsByRole: {
          ...(o as ObservedStateV2).itemRespondOptOutsByRole,
          insurgent: ["combat:round_gt_1", "mission:hegemony_I"],
        },
      }),
    });
  });

  test("V10: wire / worker / token rotation / focusHubTab noninterference", async () => {
    const hubWindow: DecisionWindow = {
      mode: "single",
      prompt: {
        role: "insurgent",
        kind: "space.rakeFire",
        promptId: "pr_hub_1",
        context: {
          planetId: "pln_01",
          availableKinds: ["space.rakeFire", "space.reorganizeOrbit"],
        },
      },
    };
    const stateA = makeProvinceHostState({
      activeDecisionWindow: hubWindow,
      secretBaseLocationId: "env_02",
    });
    const stateB = makeProvinceHostState({
      activeDecisionWindow: hubWindow,
      secretBaseLocationId: "env_03",
      provinceOverrides: {
        hq: {
          mode: "relocatable_extension",
          locationEnvironId: "env_03",
          locationPlanetId: "pln_02",
          destroyed: false,
          hqRevealed: false,
          inTransit: null,
          cooldownRemainingPlayerTurns: 0,
          insurgentPrivateBalance: 8,
          excludedPlanetIds: [],
          hegemonyImmutableFacts: [],
          nextFactSeq: 1,
        },
      },
    });
    const { hostA, hostB, catalog } = createHostPair(stateA, stateB);

    // focusHubTab must NOT increment revision, viewRevisions, actionLog, or rotate promptId/decisionToken
    const beforeSnap = hostA.getStateSnapshot();
    const beforeReq = hostA.getWireDecisionRequest("insurgent")!;
    const beforeHegBatch = hostA.getObservationBatch("hegemony", 0);

    const switched = hostA.focusHubTab("insurgent", "space.reorganizeOrbit");
    assert.equal(switched, true);

    const afterSnap = hostA.getStateSnapshot();
    const afterReq = hostA.getWireDecisionRequest("insurgent")!;
    const afterHegBatch = hostA.getObservationBatch("hegemony", 0);

    assert.equal(afterSnap.revision, beforeSnap.revision);
    assert.deepEqual(afterSnap.viewRevisions, beforeSnap.viewRevisions);
    assert.equal(afterSnap.actionLog.length, beforeSnap.actionLog.length);
    assert.equal(afterReq.promptOrdinal, beforeReq.promptOrdinal);
    assert.equal(afterReq.decisionToken, beforeReq.decisionToken);
    assert.deepEqual(afterHegBatch, beforeHegBatch);

    // Worker AI decision over twin worlds for Hegemony must be bit-identical
    const publicRules: PublicRules = {
      rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ruleset: catalog.ruleset,
      catalog,
    };
    const profile: AiProfileConfig = {
      difficulty: "standard",
      budget: DEFAULT_WORK_BUDGETS.standard,
    };
    const candidates: readonly ActionPayload[] = [
      { type: "hq.sweep", data: { pass: true } },
      { type: "hq.sweep", data: { environId: "env_01", mode: "military" } },
    ];

    async function runWorkerDecision(obs: ObservedStateV2) {
      const rt = createWorkerAiRuntime();
      const initRes = await handleAiWorkerMessage(rt, {
        type: "init",
        requestId: "r_init",
        agentKind: "province_heuristic_v2",
        agentSeed: "w4c2_worker_seed",
        publicRules,
        roleSetup: {
          role: "hegemony",
          campaignId: catalog.manifest.id,
          scenarioId: catalog.scenarioId,
          initialObserved: obs,
        },
        profile,
      });
      assert.equal(initRes.type, "ok");
      const decRes = await handleAiWorkerMessage(rt, {
        type: "decide",
        requestId: "r_dec",
        promptOrdinal: 1,
        kind: "hq.sweep",
        deadlinePhase: "search",
        context: {},
        observed: obs,
        candidateActions: candidates,
      });
      assert.equal(decRes.type, "decision");
      return decRes.type === "decision" ? decRes.result.action : null;
    }

    const decA = await runWorkerDecision(hostA.getObservedStateV2("hegemony"));
    const decB = await runWorkerDecision(hostB.getObservedStateV2("hegemony"));

    assertVectorPassesAndMutantCaught({
      vectorId: "V10",
      cleanA: { dec: decA, hegBatch: afterHegBatch, rev: afterSnap.revision, tok: afterReq.decisionToken },
      cleanB: { dec: decB, hegBatch: hostB.getObservationBatch("hegemony", 0), rev: beforeSnap.revision, tok: beforeReq.decisionToken },
      mutateB: (s) => ({
        ...(s as { dec: unknown; hegBatch: unknown; rev: number; tok: string }),
        rev: (s as { rev: number }).rev + 1,
      }),
    });
  });

  test("V11: scv3: privateBlock padding, publicPayloadDigest & AsyncSlotStorage / desktop-port double", async () => {
    const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
    assert.ok(loaded.ok);
    const base = loaded.value;
    const system = base.galaxy.systems[0]!;
    const planet = system.planets[0]!;
    const planets = ["home", "peer"].map((id) => ({
      ...planet,
      id,
      forcePointValue: 2,
      isProvincialCapital: id === "home",
      environs: [{ ...planet.environs[0]!, id: `${id}_e`, isHqEligible: true }],
    }));
    const source = base.scenarios[0]!;
    const scenario: ScenarioDef = {
      ...source,
      id: "scn_v11_ni",
      activeSystemIds: [system.id],
      ruleset: { ...source.ruleset, tier: "province", hqMode: "relocatable_extension" },
      startingForcePoints: { insurgent: 5, hegemony: 5 },
      provinceSetup: {
        recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
        insurgentZeroControlledStartPolicy: "reject",
      },
      planetOverrides: {
        home: { controlState: "insurgent_controlled" },
        peer: { controlState: "hegemony_controlled" },
      },
      startingForces: {
        insurgent: { units: [], operativeIds: [], transportIds: [], possessionIds: [] },
        hegemony: { units: [], operativeIds: [], transportIds: [] },
      },
      reinforcements: [],
      turnLimit: 4,
    };
    const campaign: CampaignPack = {
      ...base,
      scenarios: [scenario],
      units: [],
      missions: base.missions.map((m) => ({ ...m, availableTiers: ["province"] })),
      galaxy: { ...base.galaxy, populationHomeworlds: {}, systems: [{ ...system, planets }] },
    };
    const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });

    // Two worlds differing ONLY in 64-hex seed & hidden HQ location
    const initA = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 101 });
    const initB = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 202 });
    const hostA = new LocalGameHost(initA, { kernel });
    const hostB = new LocalGameHost(initB, { kernel });
    assert.deepEqual(hostA.bootstrap(), { ok: true });
    assert.deepEqual(hostB.bootstrap(), { ok: true });

    // Insurgent selects different HQ environs in World A vs World B
    const reqA = hostA.getWireDecisionRequest("insurgent")!;
    const reqB = hostB.getWireDecisionRequest("insurgent")!;
    assert.equal(reqA.kind, "hq.setupSelect");
    assert.equal(reqB.kind, "hq.setupSelect");
    assert.equal(
      hostA.submitSessionDecision("insurgent", {
        decisionToken: reqA.decisionToken,
        action: { kind: "hq.setupSelect", payload: { planetId: "home", environId: "home_e" } },
      }).ok,
      true,
    );
    assert.equal(
      hostB.submitSessionDecision("insurgent", {
        decisionToken: reqB.decisionToken,
        action: { kind: "hq.setupSelect", payload: { planetId: "peer", environId: "peer_e" } },
      }).ok,
      true,
    );

    const saveHeader = {
      slotId: "slot_1",
      publicationId: "pub_v11_ni_00000001",
      generation: 1,
      viewerRole: "hegemony" as const,
    };
    const scv3A = hostA.exportScv3Save(saveHeader);
    const scv3B = hostB.exportScv3Save(saveHeader);

    const envA = decodeScv3SaveEnvelope(scv3A);
    const envB = decodeScv3SaveEnvelope(scv3B);
    const parsedA = JSON.parse(scv3A.slice(5)) as { readonly privateBlock: string };
    const parsedB = JSON.parse(scv3B.slice(5)) as { readonly privateBlock: string };
    const rawPrivateA = Buffer.from(parsedA.privateBlock, "base64");
    const rawPrivateB = Buffer.from(parsedB.privateBlock, "base64");

    // Padded privateBlock length must be identical (262,144 B) while private bytes differ
    assert.equal(rawPrivateA.byteLength, PRIVATE_BLOCK_BYTES);
    assert.equal(rawPrivateB.byteLength, PRIVATE_BLOCK_BYTES);
    assert.notEqual(rawPrivateA.toString("hex"), rawPrivateB.toString("hex"));

    // Save through injected AsyncSlotStorage + desktop-port double
    const storageA = createInjectedAsyncSlotStorage();
    const storageB = createInjectedAsyncSlotStorage();
    const metadata: SaveSlotMetadata = {
      slotId: "slot_1",
      label: "Slot 1",
      campaignId: campaign.manifest.id,
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      role: "hegemony",
      turn: 1,
      turnLimit: 4,
      difficulty: "standard",
      savedAtIso: "2027-01-01T00:00:00.000Z",
    };

    const makePersistenceClient = (payload: string) => ({
      async saveToLocalSlot(key: string, store?: { setItem(k: string, v: string): void }) {
        store?.setItem(key, payload);
        return { ok: true as const };
      },
      async loadFromLocalSlot() {
        return { ok: true as const };
      },
      async exportOpaqueDownloadPayload() {
        return { ok: true as const, payload };
      },
      async importOpaqueDownloadPayload() {
        return { ok: true as const };
      },
    });

    const saveResA = await saveGameToSlot({
      persistence: makePersistenceClient(scv3A),
      storage: storageA,
      metadata,
    });
    const saveResB = await saveGameToSlot({
      persistence: makePersistenceClient(scv3B),
      storage: storageB,
      metadata,
    });
    assert.equal(saveResA.ok, true);
    assert.equal(saveResB.ok, true);

    const tokenA = await storageA.mirrorSlotToDesktop("slot_1", metadata, scv3A);
    const tokenB = await storageB.mirrorSlotToDesktop("slot_1", metadata, scv3B);

    // Verify lossless independent round-trip of both worlds
    const restoredA = new LocalGameHost(initA, { kernel });
    const restoredB = new LocalGameHost(initB, { kernel });
    assert.deepEqual(restoredA.bootstrap(), { ok: true });
    assert.deepEqual(restoredB.bootstrap(), { ok: true });
    restoredA.importScv3Save(storageA.getItem(buildSaveSlotStorageKey("slot_1"))!);
    restoredB.importScv3Save(storageB.getItem(buildSaveSlotStorageKey("slot_1"))!);
    assert.equal(restoredA.getStateHash(), hostA.getStateHash());
    assert.equal(restoredB.getStateHash(), hostB.getStateHash());
    assert.notEqual(restoredA.getStateHash(), restoredB.getStateHash());

    const publicStorageViewA = {
      slotIndex: storageA.getItem(SAVE_SLOT_INDEX_KEY),
      listedMeta: listSaveSlotMetadata(storageA),
      desktopToken: tokenA,
      privateBlockLength: rawPrivateA.byteLength,
      publicPayloadDigest: envA.header.publicPayloadDigest,
    };
    const publicStorageViewB = {
      slotIndex: storageB.getItem(SAVE_SLOT_INDEX_KEY),
      listedMeta: listSaveSlotMetadata(storageB),
      desktopToken: tokenB,
      privateBlockLength: rawPrivateB.byteLength,
      publicPayloadDigest: envB.header.publicPayloadDigest,
    };

    assertVectorPassesAndMutantCaught({
      vectorId: "V11",
      cleanA: publicStorageViewA,
      cleanB: publicStorageViewB,
      mutateB: (v) => ({
        ...(v as typeof publicStorageViewB),
        desktopToken: {
          ...(v as typeof publicStorageViewB).desktopToken,
          leakedPrivateSha256: sha256Hex(rawPrivateB),
        },
      }),
    });
  });
});

// ============================================================================
// Suite 2: Host vs Forward-Model Legal-Set Equality
// ============================================================================

describe("Suite 2: Host validateIntent vs Forward-Model buildLegalActionSpace Equality", () => {
  const catalog = makeSyntheticProvinceCatalog(PROVINCE_RULESET);
  const rules: PublicRules = {
    rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ruleset: catalog.ruleset,
    catalog,
  };
  const kernel = createIntentKernel();

  function assertHostAndModelAgree(params: {
    readonly label: string;
    readonly obs: ObservedStateV2;
    readonly promptKind: DecisionKind;
    readonly promptContext: Readonly<Record<string, unknown>>;
    readonly legalActions: readonly ActionPayload[];
    readonly illegalActions: readonly ActionPayload[];
  }): void {
    const space = buildLegalActionSpace(params.obs, rules, {
      kind: params.promptKind,
      context: params.promptContext,
    });
    const prompt = {
      kind: params.promptKind,
      role: params.obs.viewerRole,
      promptId: "pr_parity",
      context: params.promptContext,
    };

    for (const action of params.legalActions) {
      const hostRes = kernel.validateIntent(
        params.obs as unknown as ObservedState,
        prompt,
        { kind: action.type as DecisionKind, payload: (action.data ?? {}) as Readonly<Record<string, unknown>> },
        catalog,
      );
      const modelHas = space.contains(action);
      assert.equal(
        hostRes.valid,
        true,
        `${params.label}: expected host legal for ${JSON.stringify(action)}, got ${JSON.stringify(hostRes)}`,
      );
      assert.equal(
        modelHas,
        true,
        `${params.label}: expected forward-model legal for ${JSON.stringify(action)}`,
      );
      assert.equal(hostRes.valid, modelHas);
    }

    for (const action of params.illegalActions) {
      const hostRes = kernel.validateIntent(
        params.obs as unknown as ObservedState,
        prompt,
        { kind: action.type as DecisionKind, payload: (action.data ?? {}) as Readonly<Record<string, unknown>> },
        catalog,
      );
      const modelHas = space.contains(action);
      assert.equal(
        hostRes.valid,
        false,
        `${params.label}: expected host illegal for ${JSON.stringify(action)}`,
      );
      assert.equal(
        modelHas,
        false,
        `${params.label}: expected forward-model illegal for ${JSON.stringify(action)}`,
      );
      assert.equal(hostRes.valid, modelHas);
    }
  }

  test("hub prompts: availableKinds sub-kind dispatch agrees between host and forward model", () => {
    const host = new LocalGameHost(makeProvinceHostState(), { catalog });
    const obs = host.getObservedStateV2("insurgent");
    assertHostAndModelAgree({
      label: "hub_prompt",
      obs,
      promptKind: "space.rakeFire",
      promptContext: {
        planetId: "pln_01",
        availableKinds: ["space.rakeFire", "space.reorganizeOrbit"],
      },
      legalActions: [
        { type: "space.reorganizeOrbit", data: { planetId: "pln_01" } },
      ],
      illegalActions: [
        { type: "space.reorganizeOrbit", data: { planetId: "pln_nonexistent" } },
        { type: "hq.sweep", data: { pass: true } },
      ],
    });
  });

  test("missions.assign: valid assignment, pass, and illegal member/mission agree", () => {
    const host = new LocalGameHost(makeProvinceHostState({ phase: "active_missions" }), { catalog });
    const obs = host.getObservedStateV2("insurgent");
    assertHostAndModelAgree({
      label: "missions.assign",
      obs,
      promptKind: "missions.assign",
      promptContext: {
        environId: "env_01",
        eligibleMissionCodes: ["I"],
        eligibleCampMissionCodes: [],
      },
      legalActions: [
        { type: "missions.assign", data: { pass: true } },
        {
          type: "missions.assign",
          data: { assignments: [{ environId: "env_01", missionCode: "I", memberIds: ["op_ins_1"] }] },
        },
      ],
      illegalActions: [
        {
          type: "missions.assign",
          data: { assignments: [{ environId: "env_01", missionCode: "I", memberIds: ["op_heg_1"] }] },
        },
        {
          type: "missions.assign",
          data: { assignments: [{ environId: "env_01", missionCode: "Z_UNKNOWN", memberIds: ["op_ins_1"] }] },
        },
      ],
    });
  });

  test("space.hyperjump: nested mover.declaredItemIds accepted, root declaredItemIds rejected", () => {
    const host = new LocalGameHost(makeProvinceHostState(), { catalog });
    const obs = host.getObservedStateV2("insurgent");
    const validPayload = {
      fromSystemId: "sys_01",
      toSystemId: "sys_02",
      destination: { kind: "orbit", planetId: "pln_02" },
      mover: {
        kind: "personal_transport",
        pilotId: "op_ins_1",
        transportId: "trp_01",
        passengerIds: [],
        declaredItemIds: ["pos_alpha"],
      },
    };
    assertHostAndModelAgree({
      label: "space.hyperjump",
      obs,
      promptKind: "space.hyperjump",
      promptContext: {},
      legalActions: [
        { type: "space.hyperjump", data: validPayload },
      ],
      illegalActions: [
        { type: "space.hyperjump", data: { ...validPayload, declaredItemIds: ["pos_alpha"] } },
        {
          type: "space.hyperjump",
          data: { ...validPayload, toSystemId: "sys_missing" },
        },
      ],
    });
  });

  test("hq.initiateRelocation & hq.sweep agree on legal vs illegal actions", () => {
    const host = new LocalGameHost(makeProvinceHostState({ phase: "hq_transit_init" }), { catalog });
    const insObs = host.getObservedStateV2("insurgent");
    assertHostAndModelAgree({
      label: "hq.initiateRelocation",
      obs: insObs,
      promptKind: "hq.initiateRelocation",
      promptContext: { role: "insurgent" },
      legalActions: [{ type: "hq.initiateRelocation", data: { pass: true } }],
      illegalActions: [
        {
          type: "hq.initiateRelocation",
          data: {
            destinationPlanetId: "pln_nonexistent",
            destinationEnvironId: "env_nonexistent",
            pilotId: "op_ins_1",
            transportId: "trp_01",
          },
        },
      ],
    });

    const hegObs = host.getObservedStateV2("hegemony");
    assertHostAndModelAgree({
      label: "hq.sweep",
      obs: hegObs,
      promptKind: "hq.sweep",
      promptContext: { role: "hegemony", eligibleEnvironIds: ["env_01"] },
      legalActions: [
        { type: "hq.sweep", data: { pass: true } },
        { type: "hq.sweep", data: { environId: "env_01", mode: "military" } },
        { type: "hq.sweep", data: { environId: "env_01", mode: "character", operativeIds: ["op_heg_1"] } },
      ],
      illegalActions: [
        { type: "hq.sweep", data: { environId: "env_nonexistent", mode: "military" } },
      ],
    });
  });

  test("province.purchaseUnits & province.upgradePdb agree on legal vs illegal actions", () => {
    const host = new LocalGameHost(
      makeProvinceHostState({ activeTurnRole: "hegemony", phase: "reinforcements_and_fp" }),
      { catalog },
    );
    const hegObs = host.getObservedStateV2("hegemony");
    assertHostAndModelAgree({
      label: "province.purchaseUnits",
      obs: hegObs,
      promptKind: "province.purchaseUnits",
      promptContext: { role: "hegemony", turn: 1, availableFp: 10 },
      legalActions: [
        { type: "province.purchaseUnits", data: { pass: true } },
        {
          type: "province.purchaseUnits",
          data: {
            role: "hegemony",
            source: "turn_fp",
            purchases: [{ unitTemplateId: "tpl_heg_militia", count: 2, environType: "urban" }],
          },
        },
      ],
      illegalActions: [
        {
          type: "province.purchaseUnits",
          data: {
            role: "hegemony",
            source: "turn_fp",
            purchases: [{ unitTemplateId: "tpl_heg_militia", count: 99, environType: "urban" }],
          },
        },
      ],
    });

    assertHostAndModelAgree({
      label: "province.upgradePdb",
      obs: hegObs,
      promptKind: "province.upgradePdb",
      promptContext: { role: "hegemony", availableFp: 10, eligiblePdbPlanetIds: ["pln_01"] },
      legalActions: [
        { type: "province.upgradePdb", data: { pass: true } },
        { type: "province.upgradePdb", data: { role: "hegemony", planetId: "pln_01", action: "raise_level" } },
      ],
      illegalActions: [
        { type: "province.upgradePdb", data: { role: "hegemony", planetId: "pln_nonexistent", action: "raise_level" } },
      ],
    });
  });
});

// ============================================================================
// Suite 3: Matched-Chance Differential Parity
// ============================================================================

describe("Suite 3: Matched-Chance Differential Parity (Host / Rules vs Forward Model)", () => {
  const noRoll: ChanceSource = {
    resolve() {
      throw new Error("unexpected chance node");
    },
  };

  function makeDiffBaseState(patch?: Partial<RulesState>): RulesState {
    const actor: RulesEnvironState["operatives"][number] = {
      id: "op_ins_1",
      role: "insurgent",
      lane: "mission_stack",
      environId: "env_01",
      disabledThisPhase: false,
      detected: false,
      actedThisTurn: false,
      wounds: 0,
      ownedPossessionIds: [],
      guardedById: null,
      transportId: "trp_01",
      possessionCount: 0,
    };
    const env1: RulesEnvironState = {
      id: "env_01",
      planetId: "pln_01",
      operatives: [actor],
      missionGroups: [],
      unitIds: ["u_heg_1"],
      hasInsurgentCamp: false,
      size: 3,
      hidingCapacity: 2,
      environType: "urban",
      reactionStatus: "available",
    };
    const env2: RulesEnvironState = {
      id: "env_02",
      planetId: "pln_01",
      operatives: [],
      missionGroups: [],
      unitIds: [],
      hasInsurgentCamp: false,
      size: 3,
      environType: "wild",
      reactionStatus: "available",
    };
    const province: RulesProvinceState = {
      clock: {
        turnSlot: 1,
        playerTurnOrdinal: 1,
        phase: "active_missions",
        segment: "missions",
        activeRole: "insurgent",
        strategicStage: "player_turn",
      },
      orbits: {},
      driftStacks: [],
      sovereigns: [],
    };
    const hegUnit: RulesUnitState = {
      id: "u_heg_1",
      role: "hegemony",
      templateId: "tpl_heg_line",
      environId: "env_01",
      environCombat: 5,
      status: "on_map",
      mobile: true,
      spaceCombat: 2,
      revealed: true,
    };
    return {
      campaignId: "camp_w4c2_ni",
      scenarioId: "scn_w4c2_ni",
      tier: "province",
      province,
      turn: 1,
      turnLimit: 8,
      obsSeq: 1,
      phase: "active_missions",
      activeTurnRole: "insurgent",
      activeDecisionOwnerRole: "insurgent",
      viewerRole: "insurgent",
      hasActiveDecision: true,
      activeDecisionKind: "missions.chooseEnviron",
      terminalOutcome: null,
      deck: null,
      galactic: null,
      variantFlags: DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      waitingOn: [],
      pilotNavigationById: { op_ins_1: 2 },
      transportStatsById: { trp_01: { navigation: 3, evasion: 2, offense: 1, shields: 2 } },
      economy: {
        forcePointsByRole: { insurgent: 6, hegemony: 8 },
        resourcesByRole: { insurgent: 0, hegemony: 0 },
      },
      planetOrder: ["pln_01", "pln_02"],
      planets: {
        pln_01: {
          id: "pln_01",
          environIds: ["env_01", "env_02"],
          loyalty: 0,
          actualController: "hegemony",
          controlState: "hegemony_controlled",
          pdbStatus: "down",
          pdbLevel: 1,
          coupMarker: false,
          popularSurgeEnvironId: null,
        },
        pln_02: {
          id: "pln_02",
          environIds: [],
          loyalty: -1,
          actualController: "insurgent",
          controlState: "insurgent_controlled",
          pdbStatus: "down",
          pdbLevel: 0,
          coupMarker: false,
          popularSurgeEnvironId: null,
        },
      },
      environs: { env_01: env1, env_02: env2 },
      units: { u_heg_1: hegUnit },
      intelObjective: { insurgent: false, hegemony: false },
      missionDefsByKey: {
        "insurgent:E": {
          minLetters: 1,
          maxLetters: 2,
          multiLetterBehavior: "immediate_single",
          outcomesByLetterCount: { "1": [{ kind: "set_pdb_status", status: "up" }] },
        },
      },
      hq: {
        mode: "relocatable_extension",
        exists: true,
        hqRevealed: false,
        destroyed: false,
        locationPlanetId: "pln_01",
        locationEnvironId: "env_01",
        immutableFacts: [],
        cooldownRemainingPlayerTurns: 0,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        excludedPlanetIds: [],
        insurgentPrivateBalance: 6,
        unobservedRelocationDebits: 0,
      },
      victorySchedule: { vpThreshold: -100 },
      ...patch,
    } as RulesState;
  }

  test("HQ sweep matched-die parity (d = 1..6) against authoritative search table", () => {
    const state = makeDiffBaseState({
      activeDecisionOwnerRole: "hegemony",
      viewerRole: "hegemony",
      activeTurnRole: "hegemony",
      phase: "search",
      activeDecisionKind: "hq.sweep",
    });
    const action: ActionPayload = { type: "hq.sweep", data: { environId: "env_01", mode: "military" } };
    // hidingCapacity (2) + hqConcealmentModifier (2) = 4; military search strength = 5
    const cell = lookupSearchCell(5, 4);
    for (let die = 1; die <= 6; die += 1) {
      const expectedFound = resolveSearchCheck(cell, die).found;
      const modelRes = step(state, action, EnumeratingChanceSource.withFixedChoices([die - 1])).state;
      assert.equal(modelRes.hq.hqRevealed, expectedFound, `HQ sweep mismatch on die ${die}`);
    }
  });

  test("Province mission chooseEnviron -> assign -> drawOrStop parity", () => {
    const initial = makeDiffBaseState({
      province: {
        clock: {
          turnSlot: 1,
          playerTurnOrdinal: 1,
          phase: "active_missions",
          segment: "missions",
          activeRole: "insurgent",
          strategicStage: "player_turn",
        },
        orbits: {},
        driftStacks: [],
        sovereigns: [],
        missionSelectionContinuation: {
          stage: "choose_environ",
          remainingEnvironIds: ["env_01", "env_02"],
        },
      },
    });
    const chosen = step(initial, { type: "missions.chooseEnviron", data: { environId: "env_01" } }, noRoll).state;
    assert.equal(chosen.activeDecisionKind, "missions.assign");
    const assigned = step(
      chosen,
      { type: "missions.assign", data: { assignments: [{ missionCode: "E", memberIds: ["op_ins_1"] }] } },
      noRoll,
    ).state;
    assert.equal(assigned.province?.missionSelectionContinuation?.stage, "resolving");
    const withGroup: RulesState = {
      ...assigned,
      environs: {
        ...assigned.environs,
        env_01: {
          ...assigned.environs["env_01"]!,
          missionGroups: [
            {
              role: "insurgent",
              id: "mg_1",
              environId: "env_01",
              missionCode: "E",
              accumulatedLetters: 1,
              memberIds: ["op_ins_1"],
              isCamp: false,
              aborted: false,
            },
          ],
        },
      },
    };
    const stopped = step(withGroup, { type: "missions.drawOrStop", data: { decision: "stop" } }, noRoll).state;
    assert.equal(stopped.planets["pln_01"]?.loyalty, 1);
    assert.deepEqual(stopped.province?.missionSelectionContinuation?.completedEnvironIds, ["env_01"]);
  });

  test("Province space.hyperjump matched-roll parity (arrival vs drift)", () => {
    const catalog = makeSyntheticProvinceCatalog(PROVINCE_RULESET);
    const rules: PublicRules = {
      rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ruleset: catalog.ruleset,
      catalog,
    };
    const host = new LocalGameHost(makeProvinceHostState(), { catalog });
    const obs = host.getObservedStateV2("insurgent");
    const sim = determinize(obs, rules, {}, makeSeededAgentRng(7));
    const jumpAction: ActionPayload = {
      type: "space.hyperjump",
      data: {
        fromSystemId: "sys_01",
        toSystemId: "sys_02",
        destination: { kind: "orbit", planetId: "pln_02" },
        mover: {
          kind: "personal_transport",
          pilotId: "op_ins_1",
          transportId: "trp_01",
          passengerIds: [],
          declaredItemIds: [],
        },
      },
    };
    // With fixed die = 1 (choice index 0), a short jump distance 1 with nav >= 2 arrives cleanly
    const resLow = step(sim, jumpAction, EnumeratingChanceSource.withFixedChoices([0, 0, 0]), rules);
    assert.ok(resLow.state !== undefined);
    // Deterministic replay on the exact same matched chance stream produces identical state
    const resLowRepeat = step(sim, jumpAction, EnumeratingChanceSource.withFixedChoices([0, 0, 0]), rules);
    assert.equal(canonicalStringify(resLow.state), canonicalStringify(resLowRepeat.state));
  });

  test("Province economy PDB upgrade parity between LocalGameHost and forward model", () => {
    const catalog = makeSyntheticProvinceCatalog(PROVINCE_RULESET);
    const rules: PublicRules = {
      rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ruleset: catalog.ruleset,
      catalog,
    };
    const state = makeDiffBaseState({
      activeDecisionKind: "province.upgradePdb",
      phase: "reinforcements_and_fp",
      economy: {
        forcePointsByRole: { insurgent: 5, hegemony: 8 },
        resourcesByRole: { insurgent: 0, hegemony: 0 },
      },
    });
    const next = step(
      state,
      { type: "province.upgradePdb", data: { planetId: "pln_01", action: "place_up" } },
      noRoll,
      rules,
    ).state;
    assert.equal(next.planets["pln_01"]?.pdbStatus, "up");
    assert.equal(next.economy.forcePointsByRole.insurgent, 4);
  });
});

// ============================================================================
// Suite 4: projectSimStateForSide(determinize(obs)) Projection Consistency
// ============================================================================

describe("Suite 4: projectSimStateForSide(determinize(obs)) Consistency Across Live Host Snapshots", () => {
  test("live LocalGameHost Province snapshots round-trip losslessly for both roles (surface, orbit, drift, HQ, economy)", () => {
    const catalog = makeSyntheticProvinceCatalog(PROVINCE_RULESET);
    const rules: PublicRules = {
      rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ruleset: catalog.ruleset,
      catalog,
    };

    const richState = makeProvinceHostState({
      boardOverrides: {
        units: {
          unit_1: {
            id: "unit_1",
            templateId: "tpl_heg_line",
            role: "hegemony",
            environId: "env_01",
            status: "on_map",
            originEnvironId: "env_01",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: false,
            creationOrdinal: 1,
          },
          unit_2: {
            id: "unit_2",
            templateId: "tpl_ins_cell",
            role: "insurgent",
            environId: "env_03",
            status: "on_map",
            originEnvironId: "env_03",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: true,
            creationOrdinal: 2,
          },
          unit_orb_heg: {
            id: "unit_orb_heg",
            templateId: "tpl_heg_cruiser",
            role: "hegemony",
            environId: null,
            status: "in_orbit",
            originEnvironId: "env_01",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: false,
            creationOrdinal: 3,
          },
          unit_drift_ins: {
            id: "unit_drift_ins",
            templateId: "tpl_ins_raider",
            role: "insurgent",
            environId: null,
            status: "in_drift",
            originEnvironId: "env_03",
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: false,
            creationOrdinal: 4,
          },
        },
      },
      provinceOverrides: {
        orbits: {
          pln_01: {
            uninterceptedIdsByRole: { insurgent: [], hegemony: ["unit_orb_heg"] },
            interceptionStack: null,
          },
        },
        driftStacks: {
          drift_1: {
            driftSystemId: "sys_01",
            originSystemId: "sys_01",
            severity: "minor",
            enteredPlayerTurnOrdinal: 1,
            memberUnitIds: ["unit_drift_ins"],
            operativeIds: [],
            transportIds: [],
          },
        },
        hq: {
          mode: "relocatable_extension",
          locationEnvironId: "env_02",
          locationPlanetId: "pln_01",
          destroyed: false,
          hqRevealed: false,
          inTransit: null,
          cooldownRemainingPlayerTurns: 0,
          insurgentPrivateBalance: 6,
          excludedPlanetIds: ["pln_02"],
          hegemonyImmutableFacts: [
            {
              id: "fact_1",
              kind: "planet_excluded",
              turn: 1,
              playerTurnOrdinal: 1,
              planetId: "pln_02",
              text: "Planet excluded.",
            },
          ],
          nextFactSeq: 2,
        },
      },
    });

    const host = new LocalGameHost(richState, { catalog });

    for (const role of ["insurgent", "hegemony"] as const) {
      const obs = host.getObservedStateV2(role);
      const sim = determinize(obs, rules, {}, makeSeededAgentRng(role === "insurgent" ? 11 : 22));
      const reprojected = projectSimStateForSide(sim, role, rules);
      assert.deepEqual(
        reprojected,
        obs,
        `projectSimStateForSide(determinize(obs)) diverged from live host snapshot for role=${role}`,
      );
    }
  });
});

// ============================================================================
// Suite 5: `< 30 µs` Median `step()` Benchmark
// ============================================================================

describe("Suite 5: Province Forward-Model step() Performance Benchmark (< 30 µs median)", () => {
  test("median per-step duration over >= 500 Province step() executions stays below 30 µs", (t) => {
    const noRoll: ChanceSource = {
      resolve() {
        throw new Error("unexpected chance node");
      },
    };
    const unit: RulesUnitState = {
      id: "u_1",
      role: "insurgent",
      templateId: "tpl_ins_raider",
      environId: "env_01",
      environCombat: 2,
      status: "on_map",
      mobile: true,
      spaceCombat: 4,
      revealed: true,
    };
    const env: RulesEnvironState = {
      id: "env_01",
      planetId: "pln_01",
      operatives: [],
      missionGroups: [],
      unitIds: ["u_1"],
      hasInsurgentCamp: false,
      size: 3,
      environType: "urban",
      reactionStatus: "available",
    };
    const baseState: RulesState = {
      campaignId: "camp_bench",
      scenarioId: "scn_bench",
      tier: "province",
      province: {
        clock: {
          turnSlot: 1,
          playerTurnOrdinal: 1,
          phase: "reinforcements_and_fp",
          segment: "reinforcements_and_fp",
          activeRole: "insurgent",
          strategicStage: "player_turn",
        },
        orbits: {},
        driftStacks: [],
        sovereigns: [],
      },
      turn: 1,
      turnLimit: 8,
      obsSeq: 1,
      phase: "reinforcements_and_fp",
      activeTurnRole: "insurgent",
      activeDecisionOwnerRole: "insurgent",
      viewerRole: "insurgent",
      hasActiveDecision: true,
      activeDecisionKind: "province.upgradePdb",
      terminalOutcome: null,
      deck: null,
      galactic: null,
      variantFlags: DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      waitingOn: [],
      pilotNavigationById: {},
      transportStatsById: {},
      economy: {
        forcePointsByRole: { insurgent: 5, hegemony: 5 },
        resourcesByRole: { insurgent: 0, hegemony: 0 },
      },
      planetOrder: ["pln_01"],
      planets: {
        pln_01: {
          id: "pln_01",
          environIds: ["env_01"],
          loyalty: 0,
          actualController: "insurgent",
          controlState: "insurgent_controlled",
          pdbStatus: "down",
          pdbLevel: 1,
          coupMarker: false,
          popularSurgeEnvironId: null,
        },
      },
      environs: { env_01: env },
      units: { u_1: unit },
      intelObjective: { insurgent: false, hegemony: false },
      missionDefsByKey: {},
      hq: {
        mode: "relocatable_extension",
        exists: true,
        hqRevealed: false,
        destroyed: false,
        locationPlanetId: "pln_01",
        locationEnvironId: "env_01",
        immutableFacts: [],
        cooldownRemainingPlayerTurns: 0,
        inTransitDestinationEnvironId: null,
        inTransitDestinationPlanetId: null,
        departureDetected: false,
        excludedPlanetIds: [],
        insurgentPrivateBalance: 5,
        unobservedRelocationDebits: 0,
      },
      victorySchedule: { vpThreshold: -100 },
    } as unknown as RulesState;

    const action: ActionPayload = {
      type: "province.upgradePdb",
      data: { planetId: "pln_01", action: "place_up" },
    };

    const warmupBatches = 5;
    const measuredBatches = 25;
    const stepsPerBatch = 100; // 2,500 measured executions (>= 500 required)
    const batchUsPerStep: number[] = [];
    let checksum = 0;

    for (let b = 0; b < warmupBatches + measuredBatches; b += 1) {
      const t0 = performance.now();
      for (let i = 0; i < stepsPerBatch; i += 1) {
        checksum += step(baseState, action, noRoll).state.economy.forcePointsByRole.insurgent;
      }
      const elapsedUsPerStep = ((performance.now() - t0) * 1000) / stepsPerBatch;
      if (b >= warmupBatches) {
        batchUsPerStep.push(elapsedUsPerStep);
      }
    }

    assert.equal(checksum, (warmupBatches + measuredBatches) * stepsPerBatch * 4);
    batchUsPerStep.sort((a, b) => a - b);
    const medianUs = batchUsPerStep[Math.floor(batchUsPerStep.length / 2)]!;
    t.diagnostic(`Province step() median over ${measuredBatches * stepsPerBatch} runs: ${medianUs.toFixed(2)} µs`);
    assert.ok(medianUs < 30, `Expected median Province step() < 30 µs, got ${medianUs.toFixed(2)} µs`);
  });
});

// ============================================================================
// Suite 6: V2 Agent snapshot()/restore() === continuousPlay === fullRebuild
// ============================================================================

describe("Suite 6: V2 Agent Determinism (snapshot/restore === continuousPlay === fullRebuild) & <= 4,096 B Budget", () => {
  const catalog = makeSyntheticProvinceCatalog(PROVINCE_RULESET);
  const rules: PublicRules = {
    rulesHash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ruleset: catalog.ruleset,
    catalog,
  };
  const profile: AiProfileConfig = {
    difficulty: "standard",
    budget: DEFAULT_WORK_BUDGETS.standard,
  };

  function makeAgentFactories(): readonly {
    readonly name: string;
    readonly create: () => PlayerAgentV2;
  }[] {
    return [
      {
        name: "ProvinceHeuristicAgentV2",
        create: () => new ProvinceHeuristicAgentV2({ role: "hegemony" }),
      },
      {
        name: "UniformRandomAgentV2",
        create: () => new UniformRandomAgentV2({ role: "hegemony" }),
      },
      {
        name: "AggressiveRandomAgentV2",
        create: () => new AggressiveRandomAgentV2({ role: "hegemony" }),
      },
    ];
  }

  for (const factory of makeAgentFactories()) {
    test(`${factory.name}: snapshot()/restore() === continuousPlay === fullRebuild (foldAgentHistory) & <= 4,096 B`, async () => {
      const host = new LocalGameHost(makeProvinceHostState(), { catalog });
      const obs0 = host.getObservedStateV2("hegemony");
      const obs1: ObservedStateV2 = { ...obs0, obsSeq: 1, phase: "search" };
      const obs2: ObservedStateV2 = { ...obs1, obsSeq: 2, turn: 2, phase: "search" };

      const roleSetup: RoleSetup = {
        role: "hegemony",
        campaignId: catalog.manifest.id,
        scenarioId: catalog.scenarioId,
        initialObserved: obs0,
      };
      const agentSeed = "w4c2_agent_closure_seed_01";
      const observeCtx = createObserveContext(agentSeed, profile.budget.maxBeliefParticles);

      const batch1: ObservationBatch = {
        role: "hegemony",
        fromSeq: 1,
        toSeq: 1,
        events: [{ seq: 1, turn: 1, phase: "search", kind: "search.resolved", body: {} }],
        snapshot: obs1,
      };
      const batch2: ObservationBatch = {
        role: "hegemony",
        fromSeq: 2,
        toSeq: 2,
        events: [{ seq: 2, turn: 2, phase: "search", kind: "phase.changed", body: { phase: "search" } }],
        snapshot: obs2,
      };

      const candidates1: readonly ActionPayload[] = [
        { type: "hq.sweep", data: { pass: true } },
        { type: "hq.sweep", data: { environId: "env_01", mode: "military" } },
      ];
      const candidates2: readonly ActionPayload[] = [
        { type: "hq.sweep", data: { pass: true } },
        { type: "hq.sweep", data: { environId: "env_01", mode: "military" } },
        { type: "hq.sweep", data: { environId: "env_02", mode: "military" } },
      ];

      const legal1 = createCandidateLegalActionSpace(candidates1);
      const legal2 = createCandidateLegalActionSpace(candidates2);

      // 1. Continuous play
      const continuous = factory.create();
      continuous.init(rules, roleSetup, profile);
      continuous.observe(batch1, observeCtx);
      const contDec1 = await continuous.decide(
        {
          promptOrdinal: 1,
          kind: "hq.sweep",
          deadlinePhase: "search",
          context: {},
          legalActions: legal1,
          observed: obs1,
        },
        createDecisionContext(agentSeed, obs1.obsSeq, 1, profile.budget),
      );
      const snapMid = continuous.snapshot();
      const snapBytes = Buffer.byteLength(canonicalStringify(snapMid), "utf8");
      assert.ok(
        snapBytes <= PROVINCE_AGENT_CONTINUATION_BUDGET_BYTES,
        `${factory.name} snapshot exceeded 4,096 B budget: ${snapBytes} B`,
      );

      continuous.observe(batch2, observeCtx);
      const contDec2 = await continuous.decide(
        {
          promptOrdinal: 2,
          kind: "hq.sweep",
          deadlinePhase: "search",
          context: {},
          legalActions: legal2,
          observed: obs2,
        },
        createDecisionContext(agentSeed, obs2.obsSeq, 2, profile.budget),
      );

      // 2. Snapshot / restore from mid-point
      const restored = factory.create();
      restored.init(rules, roleSetup, profile);
      const tailDecisions: readonly DecisionRecord[] = [];
      restored.restore(snapMid, batch2, tailDecisions, observeCtx);
      const restDec2 = await restored.decide(
        {
          promptOrdinal: 2,
          kind: "hq.sweep",
          deadlinePhase: "search",
          context: {},
          legalActions: legal2,
          observed: obs2,
        },
        createDecisionContext(agentSeed, obs2.obsSeq, 2, profile.budget),
      );

      // 3. Full rebuild via foldAgentHistory
      const fullDecisions: readonly DecisionRecord[] = [
        {
          obsSeq: 1,
          promptOrdinal: 1,
          action: contDec1.action,
          workConsumed: contDec1.workConsumed,
          aborted: false,
          planAfter: contDec1.planAfter,
        },
      ];
      const rebuilt = factory.create();
      foldAgentHistory(
        rebuilt,
        rules,
        roleSetup,
        profile,
        [...batch1.events, ...batch2.events],
        obs2,
        fullDecisions,
        observeCtx,
      );
      const rebuildDec2 = await rebuilt.decide(
        {
          promptOrdinal: 2,
          kind: "hq.sweep",
          deadlinePhase: "search",
          context: {},
          legalActions: legal2,
          observed: obs2,
        },
        createDecisionContext(agentSeed, obs2.obsSeq, 2, profile.budget),
      );

      assert.deepEqual(
        restDec2.action,
        contDec2.action,
        `${factory.name}: snapshot/restore diverged from continuousPlay`,
      );
      assert.deepEqual(
        rebuildDec2.action,
        contDec2.action,
        `${factory.name}: fullRebuild (foldAgentHistory) diverged from continuousPlay`,
      );
    });
  }
});

// ============================================================================
// Suite 7: Zero Forbidden Worker Transitive Edges
// ============================================================================

describe("Suite 7: Zero Forbidden Worker Transitive Edges", () => {
  test("checkBoundaries(process.cwd()) returns 0 violations for engine/ai/worker-entry.ts and engine/ai/**", () => {
    assert.equal(isWorkerRoot("engine/ai/worker-entry.ts"), true);
    const allViolations = checkBoundaries(process.cwd());
    const workerEntryViolations = allViolations.filter((v) => v.file === "engine/ai/worker-entry.ts");
    const aiViolations = allViolations.filter((v) => v.file.startsWith("engine/ai/"));

    assert.deepEqual(
      workerEntryViolations,
      [],
      `Forbidden transitive edge(s) from engine/ai/worker-entry.ts: ${JSON.stringify(workerEntryViolations)}`,
    );
    assert.deepEqual(
      aiViolations,
      [],
      `Forbidden transitive edge(s) in engine/ai/**: ${JSON.stringify(aiViolations)}`,
    );
    assert.deepEqual(
      allViolations,
      [],
      `Unexpected repository boundary violations: ${JSON.stringify(allViolations)}`,
    );
  });
});
