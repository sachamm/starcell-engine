import { deepCloneJson } from "../../../engine/core/canonical.js";
import type {
  DecisionKind,
  DecisionSubmission,
  EventLogEntry,
  ObservedState,
  PresentationBeat,
  PublicCatalog,
  RetainedPlaybackWindow,
  Role,
  RoleView,
  SeatClient,
  SeatResult,
  UndoStatus,
  ViewUpdate,
  ViewVersion,
  VisiblePrompt,
} from "../../../engine/core/client.js";
import type { ObservedStateV2 } from "../../../engine/core/observation.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { ALL_DECISION_KINDS } from "../../../engine/core/decisions.js";

export interface DecisionFixture {
  readonly fixtureId: string;
  readonly kind: DecisionKind;
  readonly role: Role;
  readonly prompt: VisiblePrompt;
  readonly observed: ObservedState;
}

const HEGEMONY_DEFAULT_KINDS = new Set<DecisionKind>([
  "reaction.move",
  "base.detect",
  "base.fire",
  "search.declare",
  "camp.sweep",
  "turn.replaceTransport",
  "event.chooseForce",
  "hq.sweep",
  "galactic.setupArrangeAssignments",
  "galactic.declareTaxation",
  "galactic.payUpkeep",
  "galactic.revealAssignment",
  "galactic.reconstructAssignments",
  "galactic.emergencyMove",
  "galactic.questionPrisoner",
]);

export function createSyntheticPublicCatalog(): PublicCatalog {
  return {
    manifest: {
      schemaVersion: "0.1.0",
      id: "minimal-sandbox",
      name: "Minimal Sandbox",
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
    scenarioId: "scn_spark",
    scenarioName: "Synthetic Spark",
    turnLimit: 6,
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    systems: [
      {
        id: "sys_alpha",
        name: "Alpha System",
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
            ],
          },
        ],
      },
    ],
    speciesProfiles: [
      {
        id: "species_urban",
        name: "Civic Guild",
        combat: 4,
        endurance: 4,
        combatMode: "hand_to_hand",
      },
    ],
    creatures: [],
    factions: [
      {
        role: "insurgent",
        name: "Insurgent Cell",
        pdbRepairParity: "odd",
        unitPoolLimits: { unit_ins_1: 6 },
        theme: { primaryHex: "#F0A43A", accentHex: "#EDF2F5" },
      },
      {
        role: "hegemony",
        name: "Hegemony Directorate",
        pdbRepairParity: "even",
        unitPoolLimits: { unit_heg_1: 6 },
        theme: { primaryHex: "#74B4FF", accentHex: "#EDF2F5" },
      },
    ],
    characters: [],
    units: [],
    missions: [],
    possessions: [],
    transports: [],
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

function buildFixtureForKind(kind: DecisionKind): DecisionFixture {
  const role: Role = HEGEMONY_DEFAULT_KINDS.has(kind) ? "hegemony" : "insurgent";
  const promptId = `prompt_${kind.replaceAll(".", "_")}`;
  const prompt: VisiblePrompt = {
    promptId,
    role,
    kind,
    context: {
      environId: "env_01",
      planetId: "planet_01",
      ...(kind === "loss.allocate" ? { simultaneousBarrier: true, lossCeiling: 2 } : {}),
    },
  };

  const observed: ObservedState = {
    viewerRole: role,
    campaignId: "minimal-sandbox",
    scenarioId: "scn_spark",
    revision: 1,
    viewRevision: 1,
    turn: 1,
    phase: kind.split(".")[0] ?? "ops",
    pendingDecisions: [{ role, kind, promptId }],
    visiblePrompts: [prompt],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    turnContext: {
      turn: 1,
      turnLimit: 6,
      activeTurnRole: "insurgent",
      phase: kind.split(".")[0] ?? "ops",
      intelObjective: { insurgent: false, hegemony: false },
    },
    planets: [
      {
        id: "planet_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01",
            planetId: "planet_01",
            military:
              role === "hegemony"
                ? [
                    {
                      kind: "revealed_unit",
                      unitId: "u_heg_1",
                      templateId: "unit_heg_1",
                      role: "hegemony",
                      environCombat: 2,
                      mobile: true,
                    },
                  ]
                : [
                    {
                      kind: "concealed_stack",
                      environId: "env_01",
                      role: "hegemony",
                      count: 1,
                    },
                  ],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
    deckSummary: {
      drawPileCount: 30,
      discardPileCount: 0,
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

  return {
    fixtureId: `fixture_${kind.replaceAll(".", "_")}`,
    kind,
    role,
    prompt,
    observed,
  };
}

export const DECISION_FIXTURES: Readonly<Record<DecisionKind, DecisionFixture>> = Object.fromEntries(
  ALL_DECISION_KINDS.map((kind) => [kind, buildFixtureForKind(kind)]),
) as Record<DecisionKind, DecisionFixture>;

/**
 * Scripted FakeGameClient implementing bound SeatClient<R> (zero hotseat constructs)
 * for WS-4/WS-5 fixture-driven tests.
 */
export class FakeGameClient<R extends Role> implements SeatClient<R> {
  readonly role: R;
  #viewRevision: number;
  #observed: ObservedState;
  readonly #catalog: PublicCatalog;
  readonly #events: EventLogEntry[] = [];
  readonly #listeners = new Set<(update: ViewUpdate<R>) => void>();
  #undoCheckpoint: { readonly observed: ObservedState; readonly revision: number } | null = null;

  constructor(role: R, initialObserved: ObservedState, catalog: PublicCatalog = createSyntheticPublicCatalog()) {
    this.role = role;
    this.#viewRevision = initialObserved.viewRevision ?? initialObserved.revision;
    this.#observed = deepCloneJson(initialObserved);
    this.#catalog = deepCloneJson(catalog);
  }

  async getView(): Promise<RoleView<R>> {
    return {
      view: { role: this.role, revision: this.#viewRevision },
      observed: deepCloneJson(this.#observed),
      catalog: deepCloneJson(this.#catalog),
    };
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

    this.#undoCheckpoint = { observed: deepCloneJson(this.#observed), revision: this.#viewRevision };
    this.#viewRevision += 1;
    const seq = this.#events.length + 1;
    const entry: EventLogEntry = {
      seq,
      turn: this.#observed.turn,
      phase: this.#observed.phase,
      kind: `action.${cmd.action.kind}`,
      actorRole: this.role,
      causalParentSeq: null,
      summary: `Submitted ${cmd.action.kind}`,
      data: deepCloneJson(cmd.action.payload),
    };
    this.#events.push(entry);

    this.#observed = {
      ...this.#observed,
      revision: this.#viewRevision,
      viewRevision: this.#viewRevision,
      visiblePrompts: activePrompts.filter((p) => p.promptId !== cmd.promptId),
      pendingDecisions: this.#observed.pendingDecisions.filter((d) => d.promptId !== cmd.promptId),
      eventCursor: seq,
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
        beatId: `beat_${seq}`,
        seq,
        kind: entry.kind,
        actorRole: this.role,
        causalParentSeq: null,
        procedureRoot: cmd.action.kind,
        summary: entry.summary,
        detail: deepCloneJson(cmd.action.payload),
        patches: [],
      },
    ];

    const update: ViewUpdate<R> = {
      view: { role: this.role, revision: this.#viewRevision },
      observed: deepCloneJson(this.#observed),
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
    return deepCloneJson(this.#events.filter((e) => e.seq > afterSeq));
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
      return { ok: false, code: "INVALID_ACTION", message: "Action is not valid for the current prompt." };
    }
    const restored = deepCloneJson(this.#undoCheckpoint.observed);
    this.#undoCheckpoint = null;
    this.#viewRevision += 1;
    this.#observed = {
      ...restored,
      revision: this.#viewRevision,
      viewRevision: this.#viewRevision,
      undoStatus: {
        available: false,
        checkpointRevision: null,
        blockedReason: "no_reversible_checkpoint",
        phaseRewindAvailable: false,
        phaseRewindTargetPhase: null,
        phaseRewindBlockedReason: "no_reversible_checkpoint",
      },
    };
    const update: ViewUpdate<R> = {
      view: { role: this.role, revision: this.#viewRevision },
      observed: deepCloneJson(this.#observed),
      beats: [],
    };
    for (const listener of this.#listeners) {
      listener(update);
    }
    return {
      ok: true,
      view: update.view,
      observed: update.observed,
      beats: [],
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
      intelObjective: deepCloneJson(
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
                  ...deepCloneJson(entry),
                  handle: `vh_s_${env.id}_${idx}`,
                  firstObservedSeq: 0,
                }
              : deepCloneJson(entry),
          ),
          operatives: deepCloneJson(env.operatives),
          missionGroups: deepCloneJson(env.missionGroups),
          hasInsurgentCamp: env.hasInsurgentCamp,
          reactionStatus: env.reactionStatus,
        })),
      })),
      deckSummary: obs.deckSummary !== undefined ? deepCloneJson(obs.deckSummary) : null,
      waitingOn: obs.pendingDecisions
        .filter((d) => d.role !== this.role)
        .map((d) => ({ role: d.role, waiting: true as const })),
      hasActiveDecision: (obs.visiblePrompts ?? []).some((p) => p.role === this.role),
      hq: { mode: "disabled" },
      terminalOutcome: obs.terminalOutcome !== undefined ? deepCloneJson(obs.terminalOutcome) : null,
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
}
