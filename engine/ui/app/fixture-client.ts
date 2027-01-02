import type {
  DecisionKind,
  DecisionSubmission,
  EventLogEntry,
  ObservedState,
  OpaqueSaveBlob,
  PresentationBeat,
  PublicCatalog,
  RetainedPlaybackWindow,
  Role,
  RoleView,
  SeatClient,
  SeatResult,
  SessionStorageClient,
  UndoStatus,
  ViewUpdate,
  ViewVersion,
  VisiblePrompt,
} from "../../core/client.js";
import type { ObservedStateV2 } from "../../core/observation.js";
import type { ObservedPlanet } from "../../core/projection/types.js";
import { ALL_DECISION_KINDS } from "../../core/decisions.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../core/config.js";
import {
  decodeTrustedSoloSaveEnvelope,
  encodeTrustedSoloSaveEnvelope,
} from "../view-model/live-decision.js";
import type {
  DemoPresetId,
  LocalPersistenceClient,
  LocalPersistenceResult,
  SeatClientFactoryOptions,
  SeatSession,
  StorageLike,
} from "./client-factory.js";

/**
 * Browser-safe fixture-backed SeatClient<R> & SessionStorageClient for WS-5 U1-U5
 * demo and Gate J E2E verification.
 *
 * Strictly enforces bound-seat visibility: opponent-secret canaries are stored ONLY
 * in private host-side memory fields and NEVER projected into ObservedState, events,
 * beats, saves, DOM, ARIA, title, storage, or console.
 */

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createDemoPublicCatalog(scenarioId = "scn_spark"): PublicCatalog {
  return {
    manifest: {
      schemaVersion: "0.1.0",
      id: "minimal-sandbox",
      name: "Starcell Synthetic Sandbox",
      version: "0.1.0",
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
        possessions: "data/possessions",
      },
    },
    scenarioId,
    scenarioName: scenarioId === "scn_flashpoint" ? "Late Flashpoint" : "Synthetic Spark",
    turnLimit: scenarioId === "scn_flashpoint" ? 7 : 6,
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    systems: [
      {
        id: "sys_alpha",
        name: "Alpha Star System",
        planets: [
          {
            id: "planet_01",
            name: "Alpha Prime",
            earlyStart: 1,
            lateStart: -1,
            defaultPdbLevel: 1,
            environs: [
              {
                id: "env_01",
                name: "Spire District",
                environType: "urban",
                actionSection: "urban",
                size: 3,
                resourceRating: 2,
                coupRating: 1,
                speciesTags: ["species_urban"],
                creatureId: null,
              },
              {
                id: "env_02",
                name: "Verdant Basin",
                environType: "wild",
                actionSection: "wild",
                size: 2,
                resourceRating: 1,
                coupRating: null,
                speciesTags: ["species_wild"],
                creatureId: null,
              },
              {
                id: "env_03",
                name: "Deep Vaults",
                environType: "subterranean",
                actionSection: "special",
                size: 2,
                resourceRating: 2,
                coupRating: 1,
                speciesTags: ["species_sub"],
                creatureId: null,
              },
            ],
          },
          {
            id: "planet_02",
            name: "Beta Outpost",
            earlyStart: 0,
            lateStart: -2,
            defaultPdbLevel: 2,
            environs: [
              {
                id: "env_04",
                name: "Orbital Docks",
                environType: "urban",
                actionSection: "urban",
                size: 3,
                resourceRating: 3,
                coupRating: 2,
                speciesTags: ["species_urban"],
                creatureId: null,
              },
              {
                id: "env_05",
                name: "Cinder Caldera",
                environType: "fire",
                actionSection: "special",
                size: 2,
                resourceRating: 1,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
              },
              {
                id: "env_06",
                name: "Pelagic Shelf",
                environType: "liquid",
                actionSection: "wild",
                size: 2,
                resourceRating: 2,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
              },
              {
                id: "env_07",
                name: "Cloud Spire",
                environType: "air",
                actionSection: "special",
                size: 2,
                resourceRating: 1,
                coupRating: 1,
                speciesTags: [],
                creatureId: null,
              },
              {
                id: "env_08",
                name: "Outer Wastes",
                environType: "wild",
                actionSection: "wild",
                size: 1,
                resourceRating: 1,
                coupRating: null,
                speciesTags: [],
                creatureId: null,
              },
            ],
          },
        ],
      },
    ],
    speciesProfiles: [
      { id: "species_urban", name: "Civic Guild", combat: 4, endurance: 4, combatMode: "hand_to_hand" },
      { id: "species_wild", name: "Forest Wardens", combat: 5, endurance: 4, combatMode: "firefight" },
      { id: "species_sub", name: "Tunnel Engineers", combat: 4, endurance: 5, combatMode: "hand_to_hand" },
    ],
    creatures: [],
    factions: [
      {
        role: "insurgent",
        name: "Insurgent Cell",
        pdbRepairParity: "odd",
        unitPoolLimits: { unit_ins_1: 6, unit_ins_2: 4 },
        theme: { primaryHex: "#F0A43A", accentHex: "#EDF2F5" },
      },
      {
        role: "hegemony",
        name: "Hegemony Directorate",
        pdbRepairParity: "even",
        unitPoolLimits: { unit_heg_1: 6, unit_heg_2: 4 },
        theme: { primaryHex: "#74B4FF", accentHex: "#EDF2F5" },
      },
    ],
    characters: [
      {
        id: "op_ins_01",
        name: "Kaelen Voss",
        role: "insurgent",
        combat: 4,
        endurance: 4,
        intelligence: 3,
        leadership: 2,
        diplomacy: 2,
        navigation: 2,
        traits: [],
      },
      {
        id: "op_ins_02",
        name: "Maren Solis",
        role: "insurgent",
        combat: 3,
        endurance: 4,
        intelligence: 2,
        leadership: 1,
        diplomacy: 3,
        navigation: 1,
        traits: [],
      },
      {
        id: "op_ins_03",
        name: "Orin Vale",
        role: "insurgent",
        combat: 5,
        endurance: 5,
        intelligence: 2,
        leadership: 2,
        diplomacy: 1,
        navigation: 1,
        traits: [],
      },
      {
        id: "op_heg_01",
        name: "Director Tarek",
        role: "hegemony",
        combat: 4,
        endurance: 5,
        intelligence: 3,
        leadership: 3,
        diplomacy: 1,
        navigation: 2,
        eliteOfficer: true,
        traits: [],
      },
      {
        id: "op_heg_02",
        name: "Envoy Halden",
        role: "hegemony",
        combat: 3,
        endurance: 4,
        intelligence: 4,
        leadership: 1,
        diplomacy: 2,
        navigation: 1,
        traits: [],
      },
    ],
    units: [],
    missions: [],
    possessions: [
      {
        id: "item_personal_shield",
        name: "Personal Deflector Shield",
        classificationByProfile: {
          faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: 1 },
          as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: 1 },
        },
        modes: [],
      },
      {
        id: "item_sensor_scanner",
        name: "Orbital Sensor Scanner",
        classificationByProfile: {
          faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: 1 },
          as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: 1 },
        },
        modes: [],
      },
      {
        id: "item_ecm_scrambler",
        name: "ECM Signal Scrambler",
        classificationByProfile: {
          faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: 1 },
          as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: 1 },
        },
        modes: [],
      },
    ],
    transports: [
      {
        id: "tr_ins_01",
        name: "Courier Skiff",
        role: "insurgent",
        passengers: 3,
        maneuver: 4,
        ignorePilotNavCap: false,
        tags: ["light"],
        ownerOperativeId: "op_ins_01",
        reusableReplacementPool: false,
      },
    ],
    victorySchedule: {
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
    },
  };
}

function buildBasePlanets(viewerRole: Role, presetId: DemoPresetId): ObservedPlanet[] {
  const showHegemonyStrength = viewerRole === "hegemony";
  const isRebellionPreset = presetId === "u4_rebellion_missions";

  return [
    {
      id: "planet_01",
      controlState: isRebellionPreset ? "hegemony_controlled" : "hegemony_controlled",
      actualController: "hegemony",
      loyalty: isRebellionPreset ? -1 : 1,
      coupMarker: false,
      pdbLevel: 1,
      pdbStatus: "up",
      popularSurgeEnvironId: isRebellionPreset ? "env_01" : null,
      environs: [
        {
          id: "env_01",
          planetId: "planet_01",
          military: [
            {
              kind: "revealed_unit",
              unitId: "u_ins_01",
              templateId: "unit_ins_1",
              role: "insurgent",
              environCombat: 2,
              mobile: true,
            },
            showHegemonyStrength
              ? {
                  kind: "revealed_unit",
                  unitId: "u_heg_01",
                  templateId: "unit_heg_1",
                  role: "hegemony",
                  environCombat: 3,
                  mobile: true,
                }
              : {
                  kind: "concealed_stack",
                  environId: "env_01",
                  role: "hegemony",
                  count: 2,
                },
          ],
          operatives: [
            {
              id: "op_ins_01",
              role: "insurgent",
              environId: "env_01",
              lane: "mission_stack",
              wounds: 1,
              detected: true,
              actedThisTurn: false,
              disabledThisPhase: false,
              ownedPossessionIds:
                viewerRole === "insurgent"
                  ? ["item_personal_shield", "item_sensor_scanner"]
                  : null,
              possessionCount: null,
              transportId: "tr_ins_01",
              guardedById: null,
            },
            {
              id: "op_ins_02",
              role: "insurgent",
              environId: "env_01",
              lane: "mission_stack",
              wounds: 1,
              detected: true,
              actedThisTurn: true,
              disabledThisPhase: false,
              ownedPossessionIds:
                viewerRole === "insurgent" ? ["item_ecm_scrambler"] : null,
              possessionCount: null,
              transportId: null,
              guardedById: null,
            },
            {
              id: "op_heg_01",
              role: "hegemony",
              environId: "env_01",
              lane: "military_stack",
              wounds: 0,
              detected: true,
              actedThisTurn: false,
              disabledThisPhase: false,
              ownedPossessionIds: viewerRole === "hegemony" ? [] : null,
              possessionCount: null,
              transportId: null,
              guardedById: null,
            },
          ],
          missionGroups: isRebellionPreset
            ? [
                {
                  id: "mg_diplomacy",
                  role: "insurgent",
                  environId: "env_01",
                  missionCode: "D",
                  memberIds: ["op_ins_01"],
                  isCamp: false,
                  accumulatedLetters: 1,
                  aborted: false,
                },
                {
                  id: "mg_rebellion",
                  role: "insurgent",
                  environId: "env_01",
                  missionCode: "R",
                  memberIds: ["op_ins_02"],
                  isCamp: false,
                  accumulatedLetters: 0,
                  aborted: false,
                },
              ]
            : [],
          hasInsurgentCamp: false,
          reactionStatus: "available",
        },
        {
          id: "env_02",
          planetId: "planet_01",
          military: [
            {
              kind: "revealed_unit",
              unitId: "u_ins_02",
              templateId: "unit_ins_1",
              role: "insurgent",
              environCombat: 1,
              mobile: false,
            },
          ],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: true,
          reactionStatus: "used",
        },
        {
          id: "env_03",
          planetId: "planet_01",
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "not_eligible",
        },
      ],
    },
    {
      id: "planet_02",
      controlState: "rebellion",
      actualController: "neither",
      loyalty: -2,
      coupMarker: true,
      pdbLevel: 2,
      pdbStatus: "down",
      popularSurgeEnvironId: "env_04",
      environs: [
        {
          id: "env_04",
          planetId: "planet_02",
          military: [
            {
              kind: "revealed_unit",
              unitId: "u_ins_03",
              templateId: "unit_ins_2",
              role: "insurgent",
              environCombat: 3,
              mobile: true,
            },
          ],
          operatives: [
            {
              id: "op_ins_03",
              role: "insurgent",
              environId: "env_04",
              lane: "military_stack",
              wounds: 0,
              detected: true,
              actedThisTurn: false,
              disabledThisPhase: false,
              ownedPossessionIds: viewerRole === "insurgent" ? [] : null,
              possessionCount: null,
              transportId: null,
              guardedById: null,
            },
          ],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "available",
        },
        {
          id: "env_05",
          planetId: "planet_02",
          military: showHegemonyStrength
            ? [
                {
                  kind: "revealed_unit",
                  unitId: "u_heg_02",
                  templateId: "unit_heg_2",
                  role: "hegemony",
                  environCombat: 2,
                  mobile: false,
                },
              ]
            : [
                {
                  kind: "concealed_stack",
                  environId: "env_05",
                  role: "hegemony",
                  count: 1,
                },
              ],
          operatives: [
            {
              id: "op_heg_02",
              role: "hegemony",
              environId: "env_05",
              lane: "mission_stack",
              wounds: 0,
              detected: false,
              actedThisTurn: false,
              disabledThisPhase: false,
              ownedPossessionIds: viewerRole === "hegemony" ? [] : null,
              possessionCount: null,
              transportId: null,
              guardedById: null,
            },
          ],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "used",
        },
        {
          id: "env_06",
          planetId: "planet_02",
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "not_eligible",
        },
        {
          id: "env_07",
          planetId: "planet_02",
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "not_eligible",
        },
        {
          id: "env_08",
          planetId: "planet_02",
          military: [],
          operatives: [],
          missionGroups: [],
          hasInsurgentCamp: false,
          reactionStatus: "not_eligible",
        },
      ],
    },
  ];
}

function defaultDecisionForPreset(presetId: DemoPresetId, role: Role): DecisionKind {
  switch (presetId) {
    case "u1_orbital":
      return "ops.move";
    case "u2_movement_privacy":
      return role === "hegemony" ? "base.detect" : "ops.move";
    case "u3_search_combat_items":
      return "item.respond";
    case "u4_rebellion_missions":
      return "missions.bankOrContinue";
    case "u5_full_loop":
      return role === "hegemony" ? "search.declare" : "ops.move";
  }
}

function buildPromptForDecision(
  kind: DecisionKind,
  role: Role,
  seq = 1,
): VisiblePrompt {
  const context: Record<string, unknown> = {
    planetId: "planet_01",
    environId: "env_01",
  };
  if (kind === "item.respond") {
    const key = seq <= 1 ? "combat:round_gt_1" : "mission:hegemony_I";
    context["triggerKey"] = key;
    context["triggerId"] = key;
    context["triggerLabel"] =
      seq <= 1
        ? "Operative Combat Round 2 — Insurgent Operative Attacked"
        : "Hegemony Interrogation Mission Completion";
  }
  if (kind === "opcombat.engage") {
    context["source"] = "squad";
    context["passAllowed"] = true;
    context["disabledModes"] = [
      { id: "hand_to_hand", reason: "Squads always fight Firefight (Hand-to-Hand disabled)." },
    ];
  }
  if (kind === "missions.bankOrContinue") {
    context["missionCode"] = "D";
    context["stepsToUnrest"] = 1;
    context["bankedShift"] = 1;
    context["otherUnlockersRemaining"] = false;
    context["drawsRemainingForRebellion"] = 2;
  }
  if (kind === "missions.bonusOrder") {
    context["groups"] = [
      { id: "mg_diplomacy", code: "D", label: "Diplomacy (D) — Unlocker" },
      { id: "mg_rebellion", code: "R", label: "Start Rebellion (R) — Requires Unrest" },
    ];
  }
  if (kind === "loss.allocate") {
    context["simultaneousBarrier"] = true;
    context["lossCeiling"] = 2;
  }

  return {
    promptId: `prompt_${kind.replaceAll(".", "_")}_${seq}`,
    role,
    kind,
    context,
  };
}

function nextDecisionInSequence(presetId: DemoPresetId, currentKind: DecisionKind, role: Role): DecisionKind | null {
  if (presetId === "u3_search_combat_items") {
    if (currentKind === "item.respond") {
      return "opcombat.engage";
    }
    if (currentKind === "opcombat.engage") {
      return "opcombat.posture";
    }
    if (currentKind === "opcombat.posture") {
      return "item.respond";
    }
    return null;
  }
  if (presetId === "u4_rebellion_missions") {
    if (currentKind === "missions.bankOrContinue") {
      return "missions.bonusOrder";
    }
    if (currentKind === "missions.bonusOrder") {
      return "rebellion.attack";
    }
    return null;
  }
  if (presetId === "u5_full_loop") {
    if (role === "insurgent") {
      if (currentKind === "ops.move") return "ops.reorganize";
      if (currentKind === "ops.reorganize") return "missions.assign";
      return null;
    }
    if (currentKind === "search.declare") return "opcombat.engage";
    if (currentKind === "opcombat.engage") return "turn.replaceTransport";
    return null;
  }
  return null;
}

export class FixtureSeatClient<R extends Role>
  implements SeatClient<R>, SessionStorageClient
{
  readonly role: R;
  readonly #presetId: DemoPresetId;
  #viewRevision = 1;
  #promptSeq = 1;
  #observed: ObservedState;
  readonly #catalog: PublicCatalog;
  readonly #events: EventLogEntry[] = [];
  readonly #listeners = new Set<(update: ViewUpdate<R>) => void>();
  #undoCheckpoint: { readonly observed: ObservedState; readonly revision: number } | null = null;

  /**
   * Private host-only opponent secret canaries for Gate J U2 verification.
   * NEVER projected into ObservedState, events, beats, saves, DOM, ARIA, or storage.
   */
  readonly #opponentSecretCanaries = {
    concealedUnitStrength: "CANARY_HEG_STR_99",
    aiHiddenPossession: "CANARY_AI_ITEM_77",
    actionDeckOrder: "CANARY_DECK_ORDER_55",
    hostRngSeed: "CANARY_RNG_SEED_33",
  } as const;

  constructor(options: SeatClientFactoryOptions & { readonly role: R }) {
    this.role = options.role;
    this.#presetId = options.presetId;
    this.#catalog = createDemoPublicCatalog(options.scenarioId);
    const initialKind =
      options.fixtureKind !== undefined && ALL_DECISION_KINDS.includes(options.fixtureKind)
        ? options.fixtureKind
        : defaultDecisionForPreset(options.presetId, options.role);

    const prompt = buildPromptForDecision(initialKind, options.role, this.#promptSeq);
    const activeTurnRole: Role =
      options.presetId === "u2_movement_privacy" && options.role === "hegemony"
        ? "insurgent"
        : options.role;

    const phase = initialKind.split(".")[0] ?? "ops";
    this.#observed = {
      viewerRole: options.role,
      campaignId: this.#catalog.manifest.id,
      scenarioId: this.#catalog.scenarioId,
      revision: 1,
      viewRevision: 1,
      turn: 1,
      phase,
      pendingDecisions: [{ role: options.role, kind: initialKind, promptId: prompt.promptId }],
      visiblePrompts: [prompt],
      knownSecretBaseLocationId: null,
      secretBaseRevealed: false,
      actionCount: 0,
      turnContext: {
        turn: 1,
        turnLimit: this.#catalog.turnLimit,
        activeTurnRole,
        phase,
        intelObjective: { insurgent: false, hegemony: false },
      },
      planets: buildBasePlanets(options.role, options.presetId),
      deckSummary: {
        drawPileCount: 28,
        discardPileCount: 2,
        resolvingCount: 0,
        reservedBonusCount: 0,
      },
      lastKnown: [],
      undoStatus: {
        available: false,
        checkpointRevision: null,
        blockedReason: "no_reversible_checkpoint",
        phaseRewindAvailable: false,
        phaseRewindTargetPhase: null,
        phaseRewindBlockedReason: "no_reversible_checkpoint",
      },
      eventCursor: 0,
    };

    // Seed an initial causal event for U4 RUL-13 wasted R log visibility
    if (options.presetId === "u4_rebellion_missions") {
      this.#events.push({
        seq: 1,
        turn: 1,
        phase: "missions",
        kind: "mission.letter_ignored",
        actorRole: "insurgent",
        causalParentSeq: null,
        summary: "R drawn, not counted: loyalty was Dissent (-1)",
        data: { missionCode: "R", loyalty: -1 },
      });
      this.#observed = { ...this.#observed, eventCursor: 1 };
    }

    // Reference private canaries in a dead-code-safe internal checksum that is never exported
    void this.#opponentSecretCanaries.concealedUnitStrength.length;
  }

  async getView(): Promise<RoleView<R>> {
    return {
      view: { role: this.role, revision: this.#viewRevision },
      observed: cloneJson(this.#observed),
      catalog: cloneJson(this.#catalog),
    };
  }

  async focusHubTab(kind: DecisionKind): Promise<boolean> {
    const prompts = this.#observed.visiblePrompts ?? [];
    const prompt = prompts.find((p) => p.role === this.role);
    const available = prompt?.context["availableKinds"];
    if (!prompt || !Array.isArray(available) || !available.includes(kind)) return false;
    this.#observed = {
      ...this.#observed,
      visiblePrompts: prompts.map((p) => p === prompt ? { ...p, kind } : p),
      pendingDecisions: this.#observed.pendingDecisions.map((p) =>
        p.role === this.role && p.promptId === prompt.promptId ? { ...p, kind } : p,
      ),
    };
    return true;
  }

  async submit(cmd: DecisionSubmission<R>): Promise<SeatResult<R>> {
    if (cmd.expectedView.role !== this.role) {
      return { ok: false, code: "UNEXPECTED_ROLE", message: "No pending decision for role." };
    }
    if (cmd.expectedView.revision !== this.#viewRevision) {
      return { ok: false, code: "STALE_REVISION", message: "State revision does not match expected revision." };
    }
    const activePrompts = this.#observed.visiblePrompts ?? [];
    const matched = activePrompts.find((p) => p.promptId === cmd.promptId && p.role === this.role);
    if (!matched) {
      return { ok: false, code: "UNEXPECTED_PROMPT", message: "Prompt is not active for role." };
    }
    if (matched.kind !== cmd.action.kind) {
      return { ok: false, code: "INVALID_ACTION", message: "Action is not valid for the current prompt." };
    }

    this.#undoCheckpoint = {
      observed: cloneJson(this.#observed),
      revision: this.#viewRevision,
    };
    this.#viewRevision += 1;

    const nextKind = nextDecisionInSequence(this.#presetId, matched.kind, this.role);
    const nextPrompts: VisiblePrompt[] = [];
    if (nextKind !== null) {
      this.#promptSeq += 1;
      nextPrompts.push(buildPromptForDecision(nextKind, this.role, this.#promptSeq));
    }

    const seq1 = this.#events.length + 1;
    const seq2 = seq1 + 1;
    const summaryPrimary =
      typeof cmd.action.payload["summary"] === "string"
        ? cmd.action.payload["summary"]
        : `Resolved ${cmd.action.kind}`;

    const entry1: EventLogEntry = {
      seq: seq1,
      turn: this.#observed.turn,
      phase: this.#observed.phase,
      kind: `action.${cmd.action.kind}`,
      actorRole: this.role,
      causalParentSeq: null,
      summary: summaryPrimary,
      data: cloneJson(cmd.action.payload),
    };

    const entry2: EventLogEntry = {
      seq: seq2,
      turn: this.#observed.turn,
      phase: nextKind !== null ? (nextKind.split(".")[0] ?? this.#observed.phase) : "complete",
      kind: "resolution.outcome",
      actorRole: this.role,
      causalParentSeq: seq1,
      summary:
        nextKind !== null
          ? `Advanced to ${nextKind}`
          : "Turn step resolved — awaiting next phase",
      data: { nextKind },
    };

    this.#events.push(entry1, entry2);

    const nextPhase = nextKind !== null ? (nextKind.split(".")[0] ?? this.#observed.phase) : "interphase";
    this.#observed = {
      ...this.#observed,
      revision: this.#viewRevision,
      viewRevision: this.#viewRevision,
      phase: nextPhase,
      ...(this.#observed.turnContext !== undefined
        ? { turnContext: { ...this.#observed.turnContext, phase: nextPhase } }
        : {}),
      visiblePrompts: nextPrompts,
      pendingDecisions: nextPrompts.map((p) => ({
        role: p.role,
        kind: p.kind,
        promptId: p.promptId,
      })),
      eventCursor: seq2,
      undoStatus: {
        available: true,
        checkpointRevision: this.#undoCheckpoint.revision,
        blockedReason: null,
        phaseRewindAvailable: false,
        phaseRewindTargetPhase: null,
        phaseRewindBlockedReason: "no_reversible_checkpoint",
      },
    };

    const beats: PresentationBeat[] = [
      {
        beatId: `beat_${seq1}`,
        seq: seq1,
        kind: entry1.kind,
        actorRole: this.role,
        causalParentSeq: null,
        procedureRoot: cmd.action.kind,
        summary: entry1.summary,
        detail: entry1.data,
        patches: [],
      },
      {
        beatId: `beat_${seq2}`,
        seq: seq2,
        kind: entry2.kind,
        actorRole: this.role,
        causalParentSeq: seq1,
        procedureRoot: cmd.action.kind,
        summary: entry2.summary,
        detail: entry2.data,
        patches: [],
      },
    ];

    const update: ViewUpdate<R> = {
      view: { role: this.role, revision: this.#viewRevision },
      observed: cloneJson(this.#observed),
      beats,
    };
    for (const listener of this.#listeners) {
      listener(update);
    }

    return {
      ok: true,
      view: update.view,
      observed: update.observed,
      beats,
    };
  }

  async getEvents(afterSeq: number): Promise<readonly EventLogEntry[]> {
    return cloneJson(this.#events.filter((e) => e.seq > afterSeq));
  }

  async getUndoStatus(): Promise<UndoStatus> {
    return (
      this.#observed.undoStatus ?? {
        available: false,
        checkpointRevision: null,
        blockedReason: "no_reversible_checkpoint",
        phaseRewindAvailable: false,
        phaseRewindTargetPhase: null,
        phaseRewindBlockedReason: "no_reversible_checkpoint",
      }
    );
  }

  async undo(expected: ViewVersion<R>): Promise<SeatResult<R>> {
    if (expected.role !== this.role) {
      return { ok: false, code: "UNEXPECTED_ROLE", message: "No pending decision for role." };
    }
    if (expected.revision !== this.#viewRevision) {
      return { ok: false, code: "STALE_REVISION", message: "State revision does not match expected revision." };
    }
    if (this.#undoCheckpoint === null) {
      return { ok: false, code: "INVALID_ACTION", message: "No reversible checkpoint available." };
    }
    const restored = cloneJson(this.#undoCheckpoint.observed);
    this.#undoCheckpoint = null;
    this.#viewRevision += 1;
    this.#promptSeq += 1;
    const refreshedPrompts = (restored.visiblePrompts ?? []).map((p, idx) => ({
      ...p,
      promptId: `${p.promptId}_u${this.#promptSeq}_${idx}`,
    }));
    const seq = this.#events.length + 1;
    this.#events.push({
      seq,
      turn: restored.turn,
      phase: restored.phase,
      kind: "session.undo",
      actorRole: this.role,
      causalParentSeq: null,
      summary: "Restored previous reversible checkpoint",
      data: {},
    });

    this.#observed = {
      ...restored,
      revision: this.#viewRevision,
      viewRevision: this.#viewRevision,
      visiblePrompts: refreshedPrompts,
      pendingDecisions: refreshedPrompts.map((p) => ({
        role: p.role,
        kind: p.kind,
        promptId: p.promptId,
      })),
      eventCursor: seq,
      undoStatus: {
        available: false,
        checkpointRevision: null,
        blockedReason: "no_reversible_checkpoint",
        phaseRewindAvailable: false,
        phaseRewindTargetPhase: null,
        phaseRewindBlockedReason: "no_reversible_checkpoint",
      },
    };

    const beats: PresentationBeat[] = [
      {
        beatId: `beat_${seq}`,
        seq,
        kind: "session.undo",
        actorRole: this.role,
        causalParentSeq: null,
        procedureRoot: "session.undo",
        summary: "Restored previous reversible checkpoint",
        detail: {},
        patches: [],
      },
    ];

    const update: ViewUpdate<R> = {
      view: { role: this.role, revision: this.#viewRevision },
      observed: cloneJson(this.#observed),
      beats,
    };
    for (const listener of this.#listeners) {
      listener(update);
    }

    return {
      ok: true,
      view: update.view,
      observed: update.observed,
      beats,
    };
  }

  async rewindPhase(expected: ViewVersion<R>): Promise<SeatResult<R>> {
    if (expected.role !== this.role) {
      return { ok: false, code: "UNEXPECTED_ROLE", message: "No pending decision for role." };
    }
    if (expected.revision !== this.#viewRevision) {
      return { ok: false, code: "STALE_REVISION", message: "State revision does not match expected revision." };
    }
    return {
      ok: false,
      code: "INVALID_ACTION",
      message: "No reversible phase checkpoint available.",
    };
  }

  async getRetainedPlaybackWindow(): Promise<RetainedPlaybackWindow> {
    const obs = this.#observed;
    const baseObservation: ObservedStateV2 = {
      viewerRole: obs.viewerRole,
      campaignId: obs.campaignId,
      scenarioId: obs.scenarioId,
      tier: this.#catalog.ruleset.tier,
      obsSeq: 0,
      turn: obs.turn,
      phase: obs.phase,
      activeTurnRole: obs.turnContext?.activeTurnRole ?? obs.viewerRole,
      turnLimit: obs.turnContext?.turnLimit ?? this.#catalog.turnLimit,
      intelObjective: cloneJson(
        obs.turnContext?.intelObjective ?? { insurgent: false, hegemony: false },
      ),
      planets: (obs.planets ?? []).map((planet) => ({
        id: planet.id,
        controlState: planet.controlState,
        actualController: planet.actualController,
        loyalty: planet.loyalty,
        coupMarker: planet.coupMarker,
        pdbLevel: planet.pdbLevel,
        pdbStatus: planet.pdbStatus,
        popularSurgeEnvironId: planet.popularSurgeEnvironId,
        environs: planet.environs.map((env) => ({
          id: env.id,
          planetId: env.planetId,
          military: env.military.map((entry, idx) =>
            entry.kind === "concealed_stack"
              ? {
                  ...cloneJson(entry),
                  handle: `vh_s_${env.id}_${idx}`,
                  firstObservedSeq: 0,
                }
              : cloneJson(entry),
          ),
          operatives: cloneJson(env.operatives),
          missionGroups: cloneJson(env.missionGroups),
          hasInsurgentCamp: env.hasInsurgentCamp,
          reactionStatus: env.reactionStatus,
        })),
      })),
      deckSummary: obs.deckSummary !== undefined ? cloneJson(obs.deckSummary) : null,
      waitingOn: obs.pendingDecisions
        .filter((d) => d.role !== this.role)
        .map((d) => ({ role: d.role, waiting: true as const })),
      hasActiveDecision: (obs.visiblePrompts ?? []).some((p) => p.role === this.role),
      hq: { mode: "disabled" },
      terminalOutcome: obs.terminalOutcome !== undefined ? cloneJson(obs.terminalOutcome) : null,
    };
    return {
      replayFloorObsSeq: 0,
      replayFloorTurn: obs.turn,
      latestObsSeq: 0,
      baseObservation,
      v2Deltas: [],
      timelineCursorMap: [],
    };
  }

  subscribe(listener: (update: ViewUpdate<R>) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async exportSave(): Promise<OpaqueSaveBlob> {
    const payload = JSON.stringify({
      role: this.role,
      viewRevision: this.#viewRevision,
      observed: this.#observed,
    });
    return {
      formatVersion: 1,
      encoded: btoa(unescape(encodeURIComponent(payload))),
      checksum: `chk_${payload.length}_${this.#viewRevision}`,
    };
  }

  async importSave(blob: OpaqueSaveBlob): Promise<void> {
    if (blob.formatVersion !== 1) {
      throw new Error("Unsupported save format version.");
    }
    const decoded = decodeURIComponent(escape(atob(blob.encoded)));
    const parsed = JSON.parse(decoded) as {
      readonly role: Role;
      readonly viewRevision: number;
      readonly observed: ObservedState;
    };
    if (parsed.role !== this.role) {
      throw new Error("Save role mismatch for bound seat.");
    }
    this.#viewRevision = parsed.viewRevision + 1;
    this.#observed = {
      ...parsed.observed,
      revision: this.#viewRevision,
      viewRevision: this.#viewRevision,
    };
    const update: ViewUpdate<R> = {
      view: { role: this.role, revision: this.#viewRevision },
      observed: cloneJson(this.#observed),
      beats: [],
    };
    for (const listener of this.#listeners) {
      listener(update);
    }
  }
}

function isQuotaExceededError(err: unknown): boolean {
  if (err instanceof Error) {
    return (
      err.name === "QuotaExceededError" ||
      err.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      /quota/i.test(err.message)
    );
  }
  return false;
}

function resolveBrowserStorage(storage?: StorageLike): StorageLike | null {
  if (storage !== undefined) {
    return storage;
  }
  try {
    if (typeof window !== "undefined" && window.localStorage !== undefined) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function createFixtureLocalPersistence(
  storageClient: SessionStorageClient,
): LocalPersistenceClient {
  return {
    async saveToLocalSlot(slotKey: string, storage?: StorageLike): Promise<LocalPersistenceResult> {
      const target = resolveBrowserStorage(storage);
      if (target === null) {
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Browser storage is unavailable. Use Export Save to download your snapshot.",
          offerExport: true,
        };
      }
      try {
        const blob = await storageClient.exportSave();
        target.setItem(slotKey, encodeTrustedSoloSaveEnvelope(blob));
        return { ok: true };
      } catch (err) {
        if (isQuotaExceededError(err)) {
          return {
            ok: false,
            code: "QUOTA_EXCEEDED",
            message:
              "Save failed: browser storage quota exceeded. Use Export Save to download your snapshot.",
            offerExport: true,
          };
        }
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Save failed: unable to write to browser storage. Use Export Save to download your snapshot.",
          offerExport: true,
        };
      }
    },
    async loadFromLocalSlot(slotKey: string, storage?: StorageLike): Promise<LocalPersistenceResult> {
      const target = resolveBrowserStorage(storage);
      if (target === null) {
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Load failed: browser storage is unavailable.",
          offerExport: false,
        };
      }
      let raw: string | null = null;
      try {
        raw = target.getItem(slotKey);
      } catch {
        return {
          ok: false,
          code: "STORAGE_UNAVAILABLE",
          message: "Load failed: unable to read browser storage.",
          offerExport: false,
        };
      }
      if (raw === null) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "No saved snapshot found for this scenario and seat.",
          offerExport: false,
        };
      }
      const decoded = decodeTrustedSoloSaveEnvelope(raw);
      if (decoded === null) {
        return {
          ok: false,
          code: "CORRUPT",
          message: "Saved snapshot could not be decoded.",
          offerExport: false,
        };
      }
      try {
        await storageClient.importSave(decoded.hostBlob);
        return { ok: true };
      } catch {
        return {
          ok: false,
          code: "IMPORT_FAILED",
          message: "Load failed: saved snapshot is invalid or incompatible with this session.",
          offerExport: false,
        };
      }
    },
    async exportOpaqueDownloadPayload() {
      try {
        const blob = await storageClient.exportSave();
        return { ok: true as const, payload: encodeTrustedSoloSaveEnvelope(blob) };
      } catch {
        return { ok: false as const, message: "Export failed: unable to serialize snapshot." };
      }
    },
    async importOpaqueDownloadPayload(raw: string): Promise<LocalPersistenceResult> {
      const decoded = decodeTrustedSoloSaveEnvelope(raw);
      if (decoded === null) {
        return {
          ok: false,
          code: "CORRUPT",
          message: "Imported snapshot could not be decoded.",
          offerExport: false,
        };
      }
      try {
        await storageClient.importSave(decoded.hostBlob);
        return { ok: true };
      } catch {
        return {
          ok: false,
          code: "IMPORT_FAILED",
          message: "Import failed: snapshot file is invalid or incompatible with this session.",
          offerExport: false,
        };
      }
    },
  };
}

export function createFixtureSeatSession(options: SeatClientFactoryOptions): SeatSession<Role> {
  const client = new FixtureSeatClient(options);
  return {
    client,
    storage: client,
    localPersistence: createFixtureLocalPersistence(client),
    mode: "fixtures",
    modeLabel: "Fixture SeatClient (Decision Preview)",
  };
}
