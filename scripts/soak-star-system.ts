import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RandomLegalAgent,
  StarSystemHeuristicAgent,
  type StarSystemAgent,
} from "../engine/ai/index.js";
import type { CampaignPack } from "../engine/core/campaign.js";
import type { SeatClient } from "../engine/core/client.js";
import { TIER1_DECISION_KINDS, type DecisionKind } from "../engine/core/decisions.js";
import type {
  LossAllocationFrame,
  MilitaryCombatFrame,
  MissionCardFrame,
  OperativeCombatFrame,
  RebellionSpawnFrame,
  SearchFrame,
  StabilizationFrame,
} from "../engine/core/frames.js";
import { LocalGameHost } from "../engine/core/host.js";
import type { Role, ScenarioId } from "../engine/core/ids.js";
import { checkStateInvariants } from "../engine/core/invariants.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { sha256HexPure } from "../engine/rules/compile.js";
import { executeEffects } from "../engine/rules/effects/index.js";
import { runInterphase } from "../engine/rules/interphase.js";
import type { LegalActionSet } from "../engine/rules/legal/types.js";
import { placeWithheldRebellionUnits } from "../engine/rules/movement/begin-movement.js";
import {
  activatePossessionMode,
  detectionPossessionModifier,
  operativeCombatPossessionModifier,
  searchPossessionModifier,
} from "../engine/rules/possessions/index.js";
import { createStarSystemGameState } from "../engine/rules/setup.js";
import {
  buildPublicCatalog,
  createStarSystemKernel,
  createStarSystemSession,
} from "../engine/rules/star-system.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../tests/fixtures/observed/index.js";
import { CREATURE_SOAK_FIXTURES } from "../tests/support/creature-soak-fixtures.js";

export interface SoakCliOptions {
  readonly games: number;
  readonly shard: number;
  readonly shards: number;
  readonly seed: string;
  readonly fixtureMode: boolean;
  readonly json: boolean;
  readonly outJson?: string;
  readonly aggregateDir?: string;
  readonly expectedShards?: number;
  readonly expectedGamesPerShard?: number;
}

export interface SeededFixtureLiveCoverage {
  readonly fixturesRun: number;
  readonly decisionKindsCovered: readonly DecisionKind[];
  readonly abortProfilesCovered: readonly string[];
  readonly possessionModesCovered: readonly string[];
  readonly creatureBehaviorsExercised: readonly string[];
  readonly withheldUnitsExercised: boolean;
  readonly controlTransitionsCovered: readonly string[];
  readonly invariantViolations: number;
  readonly faults: number;
  readonly faultMessages: readonly string[];
}

export interface SoakCoverageReport {
  readonly mode: "fixture" | "live";
  readonly coverageStatus: "not_measured_fixture_mode" | "measured";
  readonly shard: number;
  readonly shards: number;
  readonly gamesCompleted: number;
  readonly scenarioCounts: Readonly<Record<string, number>>;
  readonly matchupCounts: Readonly<Record<string, number>>;
  readonly seedPrefix: string;
  /** Full-game live metrics ONLY (never merged with seeded fixture counts). */
  readonly decisionKindsCovered: number;
  readonly decisionKindsTotal: number;
  readonly fullGameDecisionKinds: readonly DecisionKind[];
  readonly syntheticDecisionKinds?: readonly DecisionKind[];
  /**
   * Populated strictly from full-game live simulation events in `--live-mode`.
   * Intentionally empty in `--fixture-mode` so fixture smoke runs never report fake rules coverage.
   */
  readonly eventsCovered: readonly string[];
  readonly abortProfilesCovered: readonly string[];
  readonly possessionModesCovered: readonly string[];
  readonly creatureBehaviorsExercised: readonly string[];
  readonly fixtureCreatureBehaviorsDeclared: readonly string[];
  readonly withheldUnitsExercised: boolean | null;
  readonly controlTransitionsCovered: readonly string[];
  readonly invariantViolations: number;
  readonly faults: number;
  readonly faultMessages: readonly string[];
  /**
   * Seeded mid-game live-engine coverage fixtures reported strictly separately
   * from full-game live metrics.
   */
  readonly seededFixtureCoverage: SeededFixtureLiveCoverage | null;
}

export const MAX_SOAK_SHARDS = 1024;
const VALID_DECISION_KINDS = new Set<string>(TIER1_DECISION_KINDS);

function parseStrictInt(raw: string, flagName: string, min: number, max?: number): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) {
    throw new RangeError(`${flagName} must be a canonical non-negative base-10 integer (got "${raw}").`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    const bound = max !== undefined ? `[${min}, ${max}]` : `>= ${min}`;
    throw new RangeError(`${flagName} must be a safe integer in ${bound} (got "${raw}").`);
  }
  return parsed;
}

export function parseSoakArgs(argv: readonly string[]): SoakCliOptions {
  let games = 100;
  let shard = 0;
  let shards = 1;
  let seed = "starcell-soak-v1";
  let fixtureMode = true;
  let json = false;
  let outJson: string | undefined;
  let aggregateDir: string | undefined;
  let expectedShards: number | undefined;
  let expectedGamesPerShard: number | undefined;

  let seenFixtureMode = false;
  let seenLiveMode = false;
  let seenRunOnlyFlag = false;

  const requireFlagValue = (index: number, flagName: string, allowSingleDash = false): string => {
    const val = argv[index + 1];
    if (
      val === undefined ||
      val.length === 0 ||
      val.startsWith("--") ||
      (!allowSingleDash && val.startsWith("-"))
    ) {
      throw new RangeError(`Missing value for ${flagName}.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--games") {
      games = parseStrictInt(requireFlagValue(i, "--games"), "--games", 1);
      seenRunOnlyFlag = true;
      i += 1;
    } else if (arg === "--shard") {
      shard = parseStrictInt(requireFlagValue(i, "--shard"), "--shard", 0);
      seenRunOnlyFlag = true;
      i += 1;
    } else if (arg === "--shards") {
      shards = parseStrictInt(requireFlagValue(i, "--shards"), "--shards", 1, MAX_SOAK_SHARDS);
      seenRunOnlyFlag = true;
      i += 1;
    } else if (arg === "--seed") {
      seed = requireFlagValue(i, "--seed", true);
      seenRunOnlyFlag = true;
      i += 1;
    } else if (arg === "--fixture-mode") {
      seenFixtureMode = true;
      fixtureMode = true;
    } else if (arg === "--live-mode") {
      seenLiveMode = true;
      fixtureMode = false;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--out-json") {
      outJson = requireFlagValue(i, "--out-json");
      i += 1;
    } else if (arg === "--aggregate") {
      aggregateDir = requireFlagValue(i, "--aggregate");
      i += 1;
    } else if (arg === "--expected-shards") {
      expectedShards = parseStrictInt(
        requireFlagValue(i, "--expected-shards"),
        "--expected-shards",
        1,
        MAX_SOAK_SHARDS,
      );
      i += 1;
    } else if (arg === "--expected-games-per-shard") {
      expectedGamesPerShard = parseStrictInt(
        requireFlagValue(i, "--expected-games-per-shard"),
        "--expected-games-per-shard",
        1,
      );
      i += 1;
    } else {
      throw new RangeError(`Unknown argument "${arg}".`);
    }
  }

  if (seenFixtureMode && seenLiveMode) {
    throw new RangeError("Conflicting modes: --fixture-mode and --live-mode cannot be combined.");
  }
  if (aggregateDir !== undefined && (seenFixtureMode || seenLiveMode || seenRunOnlyFlag)) {
    throw new RangeError(
      "Conflicting modes: --aggregate cannot be combined with soak execution flags (--live-mode, --fixture-mode, --games, --shard, --shards, --seed).",
    );
  }
  if (
    aggregateDir === undefined &&
    (expectedShards !== undefined || expectedGamesPerShard !== undefined)
  ) {
    throw new RangeError(
      "--expected-shards and --expected-games-per-shard are only valid with --aggregate.",
    );
  }
  if (shard >= shards) {
    throw new RangeError(`--shard must be in [0, ${shards - 1}] (got ${shard}).`);
  }

  return {
    games,
    shard,
    shards,
    seed,
    fixtureMode,
    json,
    ...(outJson !== undefined ? { outJson } : {}),
    ...(aggregateDir !== undefined ? { aggregateDir } : {}),
    ...(expectedShards !== undefined ? { expectedShards } : {}),
    ...(expectedGamesPerShard !== undefined ? { expectedGamesPerShard } : {}),
  };
}

function listDeclaredCreatureBehaviors(): readonly string[] {
  const declared: string[] = [];
  if (CREATURE_SOAK_FIXTURES.some((c) => c.growth !== undefined)) declared.push("growth");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.selfWoundColumn !== undefined)) {
    declared.push("selfWoundColumn");
  }
  if (CREATURE_SOAK_FIXTURES.some((c) => c.attackWhen !== undefined)) {
    declared.push("attackWhen");
  }
  if (CREATURE_SOAK_FIXTURES.some((c) => c.maxRounds !== undefined)) declared.push("maxRounds");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.combatMode === "non_combat")) {
    declared.push("non_combat");
  }
  if (CREATURE_SOAK_FIXTURES.some((c) => c.oncePerGame === true)) declared.push("oncePerGame");
  return declared;
}

export function runFixtureSoak(options: SoakCliOptions): SoakCoverageReport {
  const catalog = createSyntheticPublicCatalog();
  const seenDecisionKinds = new Set<DecisionKind>();
  let gamesCompleted = 0;
  let faults = 0;
  const faultMessages: string[] = [];

  for (let g = 0; g < options.games; g += 1) {
    const gameSeed = `${options.seed}:shard${options.shard}of${options.shards}:game${g}`;
    try {
      const insAgent =
        g % 2 === 0
          ? new StarSystemHeuristicAgent({ role: "insurgent", seed: `${gameSeed}:ins` })
          : new RandomLegalAgent({
              role: "insurgent",
              policy: g % 3 === 0 ? "chaotic" : "aggressive",
              seed: `${gameSeed}:ins`,
            });
      const hegAgent =
        g % 2 === 1
          ? new StarSystemHeuristicAgent({ role: "hegemony", seed: `${gameSeed}:heg` })
          : new RandomLegalAgent({ role: "hegemony", policy: "uniform", seed: `${gameSeed}:heg` });

      const kind = TIER1_DECISION_KINDS[(options.shard * options.games + g) % TIER1_DECISION_KINDS.length]!;
      const fixture = DECISION_FIXTURES[kind];
      const agent = fixture.role === "insurgent" ? insAgent : hegAgent;
      const legal: LegalActionSet = {
        mode: "enumerated",
        actions: [
          { kind, payload: { pass: true } },
          { kind, payload: { environId: "env_01", planetId: "planet_01" } },
        ],
      };

      agent.selectDecision({
        observed: fixture.observed,
        prompt: fixture.prompt,
        legal,
        catalog,
      });
      seenDecisionKinds.add(kind);
      gamesCompleted += 1;
    } catch (err) {
      faults += 1;
      if (faultMessages.length < 10) {
        faultMessages.push(`${gameSeed}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    mode: "fixture",
    coverageStatus: "not_measured_fixture_mode",
    shard: options.shard,
    shards: options.shards,
    gamesCompleted,
    scenarioCounts: {},
    matchupCounts: {},
    seedPrefix: options.seed,
    decisionKindsCovered: seenDecisionKinds.size,
    decisionKindsTotal: TIER1_DECISION_KINDS.length,
    fullGameDecisionKinds: [],
    syntheticDecisionKinds: [...seenDecisionKinds].sort(),
    eventsCovered: [],
    abortProfilesCovered: [],
    possessionModesCovered: [],
    creatureBehaviorsExercised: [],
    fixtureCreatureBehaviorsDeclared: listDeclaredCreatureBehaviors(),
    withheldUnitsExercised: null,
    controlTransitionsCovered: [],
    invariantViolations: 0,
    faults,
    faultMessages,
    seededFixtureCoverage: null,
  };
}

function buildSoakCampaign(sandboxDir: string): CampaignPack {
  const loaded = loadCampaignPackFromDir(sandboxDir);
  if (!loaded.ok) {
    throw new Error(`Failed to load minimal-sandbox: ${loaded.errors.join("; ")}`);
  }
  const base = loaded.value;
  const existingCreatureIds = new Set(base.galaxy.creatures.map((c) => c.id));
  const mergedCreatures = [
    ...base.galaxy.creatures,
    ...CREATURE_SOAK_FIXTURES.filter((c) => !existingCreatureIds.has(c.id)),
  ];
  return {
    ...base,
    galaxy: {
      ...base.galaxy,
      creatures: mergedCreatures,
    },
  };
}

async function driveHostSteps(
  host: LocalGameHost,
  kernel: ReturnType<typeof createStarSystemKernel>,
  maxSteps: number,
  seenDecisionKinds: Set<DecisionKind>,
  seedTag: string,
  onFault: (msg: string) => void,
  onInvariantViolation: (count: number) => void,
): Promise<{ readonly ok: boolean; readonly stepsExecuted: number }> {
  const insClient = host.createSeatClient("insurgent");
  const hegClient = host.createSeatClient("hegemony");
  const clients: Record<Role, SeatClient<Role>> = {
    insurgent: insClient as SeatClient<Role>,
    hegemony: hegClient as SeatClient<Role>,
  };
  const agents: Record<Role, StarSystemAgent> = {
    insurgent: new StarSystemHeuristicAgent({ role: "insurgent", seed: `${seedTag}:ins` }),
    hegemony: new StarSystemHeuristicAgent({ role: "hegemony", seed: `${seedTag}:heg` }),
  };

  let stepsExecuted = 0;
  for (let step = 0; step < maxSteps; step += 1) {
    const snap = host.getStateSnapshot();
    const inv = checkStateInvariants(snap);
    if (!inv.ok) {
      onInvariantViolation(inv.violations.length);
      onFault(
        `${seedTag}: INVARIANT ${inv.violations.map((v) => `${v.code}:${v.message}`).join("; ")}`,
      );
      return { ok: false, stepsExecuted };
    }
    if (snap.board?.outcome !== null && snap.board?.outcome !== undefined) {
      return { ok: true, stepsExecuted };
    }
    const win = snap.activeDecisionWindow;
    if (win === null || win === undefined) {
      return { ok: true, stepsExecuted };
    }
    const roles: Role[] = win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
    for (const role of roles) {
      const rv = await clients[role].getView();
      const prompt = rv.observed.visiblePrompts?.[0];
      if (prompt === undefined) continue;
      const legal = kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
      const action = agents[role].selectDecision({
        observed: rv.observed,
        prompt,
        legal,
        catalog: rv.catalog,
      });
      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: prompt.promptId,
        action,
      });
      if (!res.ok) {
        onFault(`${seedTag}: submit failed kind=${prompt.kind}: ${res.code}: ${res.message}`);
        return { ok: false, stepsExecuted };
      }
      if ("awaitingPeer" in res) throw new Error("Expected a resolved local submission.");
      seenDecisionKinds.add(prompt.kind);
      stepsExecuted += 1;
    }
  }
  return { ok: true, stepsExecuted };
}

/**
 * Runs deterministic seeded mid-game live-engine fixtures through the real composed
 * `RulesKernel` and `LocalGameHost` to exercise advanced creature behaviors, all
 * possession modes, Coup Abort P1-P7, withheld rebellion units, control transitions,
 * and rare DecisionKinds. Reported strictly separately from full-game live metrics.
 */
async function runSeededLiveCoverageFixtures(
  campaign: CampaignPack,
  seedPrefix: string,
): Promise<SeededFixtureLiveCoverage> {
  const scenario = campaign.scenarios.find((s) => s.id === "scn_flashpoint")!;
  const kernel = createStarSystemKernel(campaign, scenario.ruleset);
  const catalog = buildPublicCatalog(campaign, "scn_flashpoint", kernel.context.ruleset.config);
  const services = {
    context: kernel.context,
    profiles: kernel.profiles,
    modifiers: kernel.modifiers,
  };

  const decisionKindsCovered = new Set<DecisionKind>();
  const abortProfilesCovered = new Set<string>();
  const possessionModesCovered = new Set<string>();
  const creatureBehaviorsExercised = new Set<string>();
  const controlTransitionsCovered = new Set<string>();
  let withheldUnitsExercised = false;
  let fixturesRun = 0;
  let invariantViolations = 0;
  let faults = 0;
  const faultMessages: string[] = [];

  const recordFault = (msg: string) => {
    faults += 1;
    if (faultMessages.length < 10) faultMessages.push(msg);
  };
  const recordInvariant = (count: number) => {
    invariantViolations += count;
  };
  const hexSeed = (label: string) => sha256HexPure(`${seedPrefix}:${label}`).slice(0, 32);

  // 1. Advanced Creature Behaviors (all 5 CREATURE_SOAK_FIXTURES via live LocalGameHost)
  for (let i = 0; i < CREATURE_SOAK_FIXTURES.length; i += 1) {
    const creature = CREATURE_SOAK_FIXTURES[i]!;
    fixturesRun += 1;
    try {
      const baseState = createStarSystemGameState({
        campaign,
        scenarioId: "scn_flashpoint",
        seed: hexSeed(`creature:${creature.id}`),
        rulesetConfig: scenario.ruleset,
      });
      const board = baseState.board!;
      const frame: OperativeCombatFrame = {
        kind: "operative_combat",
        frameId: `opc_cr_${i}`,
        source: "creature",
        environId: "env_04",
        attackerRole: null,
        defenderRole: "insurgent",
        attackerIds: [creature.id],
        defenderIds: ["op_ins_01", "op_ins_02"],
        activeDefenderIds: ["op_ins_01"],
        inactiveDefenderIds: ["op_ins_02"],
        round: 1,
        weaponMode: creature.combatMode === "non_combat" ? null : creature.combatMode,
        objective: "kill",
        posture: null,
        modifiers: { creatureId: creature.id },
        rolls: null,
        pendingWoundAllocations: {},
        combatCaptiveIds: [],
        returnStage: creature.combatMode === "non_combat" || creature.oncePerGame === true ? "engage" : "posture",
      };
      const liveState = {
        ...baseState,
        phase: "mission",
        activeTurnRole: "insurgent" as const,
        frameStack: [frame],
        board: {
          ...board,
          activeTurnPhase: "mission" as const,
          operatives: {
            ...board.operatives,
            op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_04", lane: "mission_stack" as const },
            op_ins_02: { ...board.operatives["op_ins_02"]!, environId: "env_04", lane: "mission_stack" as const },
          },
          transports: {
            ...board.transports,
            tr_ins_explorer: { ...board.transports["tr_ins_explorer"]!, zone: "on_map" as const, environId: "env_04", ownerOperativeId: "op_ins_01" },
          },
        },
      };
      const host = new LocalGameHost(liveState, { kernel, catalog, sessionMode: "solo", humanRole: "insurgent" });
      const boot = host.bootstrap();
      if (!boot.ok) {
        recordFault(`creature:${creature.id} bootstrap failed: ${boot.code}: ${boot.message}`);
      } else {
        const driveRes = await driveHostSteps(
          host,
          kernel,
          8,
          decisionKindsCovered,
          `creature:${creature.id}`,
          recordFault,
          recordInvariant,
        );
        if (driveRes.ok) {
          const finalSnap = host.getStateSnapshot();
          const evts = finalSnap.events ?? [];
          const roundCount = evts.filter((e) => e.kind === "opcombat.round_resolved").length;
          const hasCombatRound = roundCount >= 1;
          const hasNonCombatEffect =
            evts.some((e) => e.kind === "transport.damaged" || e.kind === "creature.non_combat_encounter") ||
            finalSnap.board?.transports["tr_ins_explorer"]?.damaged === true;
          const hasOncePerGame = finalSnap.board?.oncePerGameCreaturesUsed.includes(creature.id) === true;

          if (creature.growth !== undefined && roundCount >= creature.growth.fromRound) {
            creatureBehaviorsExercised.add("growth");
          }
          if (creature.selfWoundColumn !== undefined && hasCombatRound) {
            creatureBehaviorsExercised.add("selfWoundColumn");
          }
          if (creature.attackWhen !== undefined && hasCombatRound) {
            creatureBehaviorsExercised.add("attackWhen");
          }
          if (creature.maxRounds !== undefined && roundCount >= creature.maxRounds) {
            creatureBehaviorsExercised.add("maxRounds");
          }
          if (creature.combatMode === "non_combat" && hasNonCombatEffect) {
            creatureBehaviorsExercised.add("non_combat");
          }
          if (creature.oncePerGame === true && hasOncePerGame) {
            creatureBehaviorsExercised.add("oncePerGame");
          }
        }
      }
    } catch (err) {
      recordFault(`creature:${creature.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2. All Possession Modes (all 12 possessions / 21 modes through live engine)
  {
    const baseState = createStarSystemGameState({
      campaign,
      scenarioId: "scn_flashpoint",
      seed: hexSeed("possessions"),
      rulesetConfig: scenario.ruleset,
    });
    const board = baseState.board!;
    for (const posDef of campaign.possessions.possessions) {
      for (const mode of posDef.modes) {
        fixturesRun += 1;
        try {
          const ownedState = {
            ...baseState,
            phase: "mission",
            activeTurnRole: "insurgent" as const,
            board: {
              ...board,
              activeTurnPhase: "mission" as const,
              operatives: {
                ...board.operatives,
                op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, wounds: 1 },
                op_heg_01: { ...board.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const, detected: true },
              },
              possessions: {
                ...board.possessions,
                [posDef.id]: {
                  id: posDef.id,
                  zone: "owned" as const,
                  ownerOperativeId: "op_ins_01",
                  confiscatedByRole: null,
                  usedThisPhaseCount: {},
                  declaredInContext: null,
                },
              },
              transports: {
                ...board.transports,
                tr_ins_explorer: { ...board.transports["tr_ins_explorer"]!, zone: "deck" as const, environId: null, ownerOperativeId: null },
              },
            },
          };

          let verified = false;
          if (mode.trigger === "on_activated_use" || mode.trigger === "turn_start") {
            const act = activatePossessionMode(ownedState, posDef.id, mode.id, {
              trigger: mode.trigger,
              activeTurnRole: "insurgent",
              currentPhase: "mission",
              evalContext: {
                ruleContext: kernel.context,
                actorRole: "insurgent",
                actorOperativeId: "op_ins_01",
                environId: "env_01",
                planetId: "planet_01",
                choices: { chosenStat: "combat" },
              },
            });
            verified = act.events.length > 0 || act.state !== ownedState;
          } else if (mode.trigger === "on_detection_check") {
            const mods = detectionPossessionModifier.evaluate(
              ownedState,
              { declaredItemIds: [posDef.id] },
              kernel.context,
            );
            verified = Number(mods["effectivePdbDelta"] ?? 0) !== 0;
          } else if (mode.trigger === "on_search_attempt") {
            const mods = searchPossessionModifier.evaluate(
              ownedState,
              { searcherKind: "military", declaredItemIds: [posDef.id] },
              kernel.context,
            );
            verified = Number(mods["hidingDelta"] ?? 0) > 0;
          } else if (mode.trigger === "on_character_combat") {
            const mods = operativeCombatPossessionModifier.evaluate(
              ownedState,
              { combatSide: "defender", combatMode: "firefight", declaredItemIds: [posDef.id] },
              kernel.context,
            );
            verified =
              Number(mods["combatBonus"] ?? 0) > 0 ||
              Number(mods["woundReductionBeforeFirefight"] ?? 0) > 0 ||
              typeof mods["residentsScaleNumerator"] === "number" ||
              mode.effects.some((e) => e.kind === "absorb_wounds");
            if (mode.effects.some((e) => e.kind === "absorb_wounds")) {
              const effRes = executeEffects(mode.effects, ownedState, {
                ruleContext: kernel.context,
                actorRole: "insurgent",
                actorOperativeId: "op_ins_01",
                environId: "env_01",
                planetId: "planet_01",
              });
              verified = effRes.sideEffects.length > 0 || effRes.events.length > 0;
            }
          } else {
            const res = executeEffects(mode.effects, ownedState, {
              ruleContext: kernel.context,
              actorRole: "insurgent",
              actorOperativeId: "op_ins_01",
              environId: "env_01",
              planetId: "planet_01",
              eventTags: ["creature", "abort_diplomacy"],
              choices: { chosenStat: "combat" },
            });
            verified = res.events.length > 0 || res.sideEffects.length > 0 || res.state !== ownedState;
          }
          if (verified) {
            possessionModesCovered.add(`${posDef.id}:${mode.id}`);
          } else {
            recordFault(`possession:${posDef.id}:${mode.id}: mode produced no observable effect`);
          }
        } catch (err) {
          recordFault(`possession:${posDef.id}:${mode.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 3. Coup Abort Profiles P1-P7 (all 7 official roll_table profiles)
  {
    const seenProfileIds = new Set<string>();
    const baseState = createStarSystemGameState({
      campaign,
      scenarioId: "scn_flashpoint",
      seed: hexSeed("coup_aborts"),
      rulesetConfig: scenario.ruleset,
    });
    const board = baseState.board!;
    for (const card of campaign.events) {
      for (const sec of ["urban", "special", "wild"] as const) {
        const evt = card[sec].event;
        if (!evt.id.startsWith("abort_coup_detected_") || seenProfileIds.has(evt.id)) {
          continue;
        }
        seenProfileIds.add(evt.id);
        fixturesRun += 1;
        try {
          const coupState = {
            ...baseState,
            board: {
              ...board,
              operatives: {
                ...board.operatives,
                op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const },
              },
              missionGroups: {
                grp_c: {
                  id: "grp_c",
                  role: "insurgent" as const,
                  environId: "env_01",
                  missionCode: "C" as const,
                  memberIds: ["op_ins_01"],
                  isCamp: false,
                  targetOperativeId: null,
                  declaredPossessionIds: [],
                  accumulatedLetters: 0,
                  banked: false,
                  aborted: false,
                  searchedThisPhase: false,
                  completed: false,
                },
              },
            },
          };
          const res = executeEffects(evt.effects, coupState, {
            ruleContext: kernel.context,
            actorRole: "insurgent",
            environId: "env_01",
            planetId: "planet_01",
            groupId: "grp_c",
          });
          if (res.state.board?.missionGroups["grp_c"]?.aborted === true) {
            abortProfilesCovered.add(evt.id);
          }
        } catch (err) {
          recordFault(`coup_abort:${evt.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  // 4. Withheld Rebellion Units & Control Transitions (all 4 canonical transitions)
  {
    fixturesRun += 1;
    try {
      const baseState = createStarSystemGameState({
        campaign,
        scenarioId: "scn_flashpoint",
        seed: hexSeed("control_and_withheld"),
        rulesetConfig: scenario.ruleset,
      });
      const board = baseState.board!;
      // Fill env_05 (size 2) with 2 insurgent units so RebellionSpawnFrame creates withheld units
      const insUnits = Object.values(board.units).filter((u) => u.role === "insurgent");
      const filledUnits = { ...board.units };
      if (insUnits[0] !== undefined) {
        filledUnits[insUnits[0].id] = { ...insUnits[0], status: "on_map", environId: "env_05" };
      }
      if (insUnits[1] !== undefined) {
        filledUnits[insUnits[1].id] = { ...insUnits[1], status: "on_map", environId: "env_05" };
      }

      const spawnFrame: RebellionSpawnFrame = {
        kind: "rebellion_spawn",
        frameId: "reb_soak_1",
        planetId: "planet_01",
        remainingPlacementEnvironIds: ["env_02"],
        withheldUnitIds: [],
        placedCombatEnvironIds: [],
      };
      // Trigger hegemony_controlled -> rebellion
      const sReb = kernel.handlers.rebellion_spawn(
        {
          ...baseState,
          board: {
            ...board,
            units: filledUnits,
            planets: {
              ...board.planets,
              planet_01: { ...board.planets["planet_01"]!, controlState: "hegemony_controlled", loyalty: -2 },
            },
          },
        },
        spawnFrame,
        services,
        { kind: "enter" },
      );
      if (sReb.state.board!.planets["planet_01"]!.controlState === "rebellion") {
        controlTransitionsCovered.add("hegemony_controlled->rebellion");
      }

      // Exercise withheld unit placement strictly back to originating Environ
      const withWithheld = {
        ...sReb.state,
        board: {
          ...sReb.state.board!,
          units: {
            ...sReb.state.board!.units,
            unit_soak_withheld: {
              id: "unit_soak_withheld",
              templateId: "unit_ins_garrison_urban",
              role: "insurgent" as const,
              environId: null,
              status: "withheld" as const,
              originEnvironId: "env_01",
              movedThisSegment: false,
              reactedThisSegment: false,
              revealed: true,
            },
          },
        },
      };
      const placed = placeWithheldRebellionUnits(withWithheld, kernel.context, "insurgent");
      if (placed.board!.units["unit_soak_withheld"]!.status === "on_map") {
        withheldUnitsExercised = true;
      }

      // rebellion -> insurgent_controlled via Interphase Note 1
      const clearedHeg = { ...placed.board!.units };
      for (const [id, u] of Object.entries(clearedHeg)) {
        if (u.role === "hegemony") clearedHeg[id] = { ...u, status: "eliminated", environId: null };
      }
      const interRes = runInterphase(
        {
          ...placed,
          board: {
            ...placed.board!,
            units: clearedHeg,
            planets: {
              ...placed.board!.planets,
              planet_01: { ...placed.board!.planets["planet_01"]!, controlState: "rebellion", pdbStatus: "up" },
            },
          },
        },
        kernel.context,
      );
      if (interRes.state.board!.planets["planet_01"]!.controlState === "insurgent_controlled") {
        controlTransitionsCovered.add("rebellion->insurgent_controlled");
      }

      // rebellion -> rebellion_stopped -> hegemony_controlled (Note 3)
      const stopped = executeEffects([{ kind: "stop_rebellion" }], sReb.state, {
        ruleContext: kernel.context,
        actorRole: "hegemony",
        environId: "env_01",
        planetId: "planet_01",
      });
      if (stopped.state.board!.planets["planet_01"]!.controlState === "rebellion_stopped") {
        controlTransitionsCovered.add("rebellion->rebellion_stopped");
      }
      const hegUnit = Object.values(stopped.state.board!.units).find((u) => u.role === "hegemony")!;
      const onlyHegUnits = { ...stopped.state.board!.units };
      for (const [id, u] of Object.entries(onlyHegUnits)) {
        if (u.role === "insurgent") onlyHegUnits[id] = { ...u, status: "eliminated", environId: null };
      }
      onlyHegUnits[hegUnit.id] = { ...hegUnit, status: "on_map", environId: "env_01" };
      const stabFrame: StabilizationFrame = {
        kind: "stabilization",
        frameId: "stab_soak_1",
        pendingCustodyIds: [],
        pendingTransportReassignments: [],
        pendingStackOverflowEnvironIds: [],
        controlFixpointPending: true,
        instantVictoryCheckPending: false,
      };
      const stabRes = kernel.handlers.stabilization(
        { ...stopped.state, board: { ...stopped.state.board!, units: onlyHegUnits } },
        stabFrame,
        services,
        { kind: "enter" },
      );
      if (stabRes.state.board!.planets["planet_01"]!.controlState === "hegemony_controlled") {
        controlTransitionsCovered.add("rebellion_stopped->hegemony_controlled");
      }
    } catch (err) {
      recordFault(`control_and_withheld: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 5. Seeded Live DecisionKind Coverage (search, combat, loss.allocate, opcombat.resolveDisabled, item.respond)
  const seededHostCases: readonly {
    readonly name: string;
    readonly build: () => LocalGameHost;
  }[] = [
    {
      name: "search_and_respond",
      build: () => {
        const s = createStarSystemGameState({
          campaign,
          scenarioId: "scn_flashpoint",
          seed: hexSeed("dk_search"),
          rulesetConfig: scenario.ruleset,
        });
        const b = s.board!;
        const frame: SearchFrame = {
          kind: "search",
          frameId: "src_soak",
          searchingRole: "hegemony",
          targetEnvironId: "env_01",
          targetGroupId: null,
          remainingSearchTypes: ["military", "operative"],
          chosenOrder: [],
          detachedOperativeIds: [],
          revealedMilitaryGrantIds: [],
          consumedSearcherIds: [],
          returnStage: "choose_order",
        };
        return new LocalGameHost(
          {
            ...s,
            phase: "search",
            activeTurnRole: "insurgent",
            frameStack: [frame],
            board: {
              ...b,
              activeTurnPhase: "search",
              operatives: {
                ...b.operatives,
                op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
                op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" },
              },
              transports: {
                ...b.transports,
                tr_ins_explorer: { ...b.transports["tr_ins_explorer"]!, zone: "on_map", environId: "env_01", ownerOperativeId: "op_ins_01" },
              },
            },
          },
          { kernel, catalog, sessionMode: "solo", humanRole: "insurgent" },
        );
      },
    },
    {
      name: "military_combat_and_loss",
      build: () => {
        const s = createStarSystemGameState({
          campaign,
          scenarioId: "scn_flashpoint",
          seed: hexSeed("dk_mil"),
          rulesetConfig: scenario.ruleset,
        });
        const b = s.board!;
        const insU = Object.values(b.units).find((u) => u.role === "insurgent")!;
        const hegU = Object.values(b.units).find((u) => u.role === "hegemony")!;
        const frame: MilitaryCombatFrame = {
          kind: "military_combat",
          frameId: "mc_soak",
          phasingRole: "insurgent",
          remainingEnvironIds: ["env_01"],
          currentEnvironId: "env_01",
          declarationStage: "phasing_declare",
          attackerRole: null,
          attackerLeaderId: null,
          defenderLeaderId: null,
          revealGrantIds: [],
          frozenInputs: null,
          rolledLosses: null,
        };
        return new LocalGameHost(
          {
            ...s,
            phase: "military_combat",
            activeTurnRole: "insurgent",
            frameStack: [frame],
            board: {
              ...b,
              activeTurnPhase: "military_combat",
              units: {
                ...b.units,
                [insU.id]: { ...insU, status: "on_map", environId: "env_01" },
                [hegU.id]: { ...hegU, status: "on_map", environId: "env_01" },
              },
              operatives: {
                ...b.operatives,
                op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
                op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "military_stack" },
              },
              transports: {
                ...b.transports,
                tr_ins_explorer: { ...b.transports["tr_ins_explorer"]!, zone: "on_map", environId: "env_01", ownerOperativeId: "op_ins_01" },
              },
            },
          },
          { kernel, catalog, sessionMode: "solo", humanRole: "insurgent" },
        );
      },
    },
    {
      name: "disabled_operative_combat",
      build: () => {
        const s = createStarSystemGameState({
          campaign,
          scenarioId: "scn_flashpoint",
          seed: hexSeed("dk_disabled"),
          rulesetConfig: scenario.ruleset,
        });
        const b = s.board!;
        const frame: OperativeCombatFrame = {
          kind: "operative_combat",
          frameId: "opc_soak_dis",
          source: "operatives",
          environId: "env_01",
          attackerRole: "hegemony",
          defenderRole: "insurgent",
          attackerIds: ["op_heg_01"],
          defenderIds: ["op_ins_01"],
          activeDefenderIds: ["op_ins_01"],
          inactiveDefenderIds: [],
          round: 1,
          weaponMode: "hand_to_hand",
          objective: "kill",
          posture: null,
          modifiers: {},
          rolls: null,
          pendingWoundAllocations: {},
          combatCaptiveIds: [],
          returnStage: "posture",
        };
        return new LocalGameHost(
          {
            ...s,
            phase: "search",
            activeTurnRole: "insurgent",
            frameStack: [frame],
            board: {
              ...b,
              activeTurnPhase: "search",
              operatives: {
                ...b.operatives,
                op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack", disabledThisPhase: true },
                op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" },
              },
              transports: {
                ...b.transports,
                tr_ins_explorer: { ...b.transports["tr_ins_explorer"]!, zone: "on_map", environId: "env_01", ownerOperativeId: "op_ins_01" },
              },
            },
          },
          { kernel, catalog, sessionMode: "solo", humanRole: "insurgent" },
        );
      },
    },
    {
      name: "item_respond_abort_diplomacy",
      build: () => {
        const s = createStarSystemGameState({
          campaign,
          scenarioId: "scn_flashpoint",
          seed: hexSeed("dk_item_resp"),
          rulesetConfig: scenario.ruleset,
        });
        const b = s.board!;
        const abortDipCard = campaign.events.find((c) => c.urban.event.id === "abort_diplomacy_loyalty")!;
        const frame: MissionCardFrame = {
          kind: "mission_card",
          frameId: "mc_soak_ir",
          environId: "env_01",
          cardId: abortDipCard.id,
          eventCursor: 0,
          letterCursor: 0,
          processedTargetIds: [],
          pendingMultiGroupCompletionIds: [],
        };
        return new LocalGameHost(
          {
            ...s,
            phase: "mission",
            activeTurnRole: "insurgent",
            frameStack: [frame],
            board: {
              ...b,
              activeTurnPhase: "mission",
              operatives: {
                ...b.operatives,
                op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
              },
              transports: {
                ...b.transports,
                tr_ins_explorer: { ...b.transports["tr_ins_explorer"]!, zone: "on_map", environId: "env_01", ownerOperativeId: "op_ins_01" },
              },
              missionGroups: {
                grp_d: {
                  id: "grp_d",
                  role: "insurgent",
                  environId: "env_01",
                  missionCode: "D",
                  memberIds: ["op_ins_01"],
                  isCamp: false,
                  targetOperativeId: null,
                  declaredPossessionIds: [],
                  accumulatedLetters: 0,
                  banked: false,
                  aborted: false,
                  searchedThisPhase: false,
                  completed: false,
                },
              },
            },
          },
          { kernel, catalog, sessionMode: "solo", humanRole: "insurgent" },
        );
      },
    },
    {
      name: "simultaneous_loss_allocate",
      build: () => {
        const s = createStarSystemGameState({
          campaign,
          scenarioId: "scn_flashpoint",
          seed: hexSeed("dk_loss"),
          rulesetConfig: scenario.ruleset,
        });
        const b = s.board!;
        const insU = Object.values(b.units).find((u) => u.role === "insurgent" && u.templateId === "unit_ins_garrison_subterranean")
          ?? Object.values(b.units).find((u) => u.role === "insurgent")!;
        const hegU = Object.values(b.units).find((u) => u.role === "hegemony" && u.templateId === "unit_heg_militia")
          ?? Object.values(b.units).find((u) => u.role === "hegemony")!;
        const insStr = campaign.units.find((t) => t.id === insU.templateId)?.environCombat ?? 1;
        const hegStr = campaign.units.find((t) => t.id === hegU.templateId)?.environCombat ?? 1;
        const frame: LossAllocationFrame = {
          kind: "loss_allocation",
          frameId: "loss_soak",
          context: "military_combat",
          environId: "env_01",
          eligibleUnitSnapshot: { insurgent: [insU.id], hegemony: [hegU.id] },
          lossCeiling: { insurgent: insStr, hegemony: hegStr },
          maxFeasibleRemoval: { insurgent: insStr, hegemony: hegStr },
          simultaneousSelections: {},
          applied: false,
        };
        return new LocalGameHost(
          {
            ...s,
            phase: "military_combat",
            activeTurnRole: "insurgent",
            frameStack: [frame],
            board: {
              ...b,
              activeTurnPhase: "military_combat",
              units: {
                ...b.units,
                [insU.id]: { ...insU, status: "on_map", environId: "env_01" },
                [hegU.id]: { ...hegU, status: "on_map", environId: "env_01" },
              },
            },
          },
          { kernel, catalog, sessionMode: "solo", humanRole: "insurgent" },
        );
      },
    },
  ];

  for (const hc of seededHostCases) {
    fixturesRun += 1;
    try {
      const host = hc.build();
      const boot = host.bootstrap();
      if (!boot.ok) {
        recordFault(`seeded:${hc.name} bootstrap failed: ${boot.code}: ${boot.message}`);
      } else {
        await driveHostSteps(
          host,
          kernel,
          10,
          decisionKindsCovered,
          `seeded:${hc.name}`,
          recordFault,
          recordInvariant,
        );
      }
    } catch (err) {
      recordFault(`seeded:${hc.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    fixturesRun,
    decisionKindsCovered: [...decisionKindsCovered].sort(),
    abortProfilesCovered: [...abortProfilesCovered].sort(),
    possessionModesCovered: [...possessionModesCovered].sort(),
    creatureBehaviorsExercised: [...creatureBehaviorsExercised].sort(),
    withheldUnitsExercised,
    controlTransitionsCovered: [...controlTransitionsCovered].sort(),
    invariantViolations,
    faults,
    faultMessages,
  };
}

interface MatchupSpec {
  readonly label: string;
  readonly createInsurgent: (seed: string) => StarSystemAgent;
  readonly createHegemony: (seed: string) => StarSystemAgent;
}

const MATCHUP_ROTATION: readonly MatchupSpec[] = [
  {
    label: "heuristic_vs_random_uniform",
    createInsurgent: (seed) => new StarSystemHeuristicAgent({ role: "insurgent", seed }),
    createHegemony: (seed) => new RandomLegalAgent({ role: "hegemony", policy: "uniform", seed }),
  },
  {
    label: "heuristic_vs_random_aggressive",
    createInsurgent: (seed) => new StarSystemHeuristicAgent({ role: "insurgent", seed }),
    createHegemony: (seed) => new RandomLegalAgent({ role: "hegemony", policy: "aggressive", seed }),
  },
  {
    label: "heuristic_vs_random_chaotic",
    createInsurgent: (seed) => new StarSystemHeuristicAgent({ role: "insurgent", seed }),
    createHegemony: (seed) => new RandomLegalAgent({ role: "hegemony", policy: "chaotic", seed }),
  },
  {
    label: "random_uniform_vs_heuristic",
    createInsurgent: (seed) => new RandomLegalAgent({ role: "insurgent", policy: "uniform", seed }),
    createHegemony: (seed) => new StarSystemHeuristicAgent({ role: "hegemony", seed }),
  },
  {
    label: "random_aggressive_vs_heuristic",
    createInsurgent: (seed) => new RandomLegalAgent({ role: "insurgent", policy: "aggressive", seed }),
    createHegemony: (seed) => new StarSystemHeuristicAgent({ role: "hegemony", seed }),
  },
  {
    label: "random_chaotic_vs_heuristic",
    createInsurgent: (seed) => new RandomLegalAgent({ role: "insurgent", policy: "chaotic", seed }),
    createHegemony: (seed) => new StarSystemHeuristicAgent({ role: "hegemony", seed }),
  },
  {
    label: "heuristic_vs_heuristic",
    createInsurgent: (seed) => new StarSystemHeuristicAgent({ role: "insurgent", seed }),
    createHegemony: (seed) => new StarSystemHeuristicAgent({ role: "hegemony", seed }),
  },
  {
    label: "random_aggressive_vs_random_chaotic",
    createInsurgent: (seed) => new RandomLegalAgent({ role: "insurgent", policy: "aggressive", seed }),
    createHegemony: (seed) => new RandomLegalAgent({ role: "hegemony", policy: "chaotic", seed }),
  },
];

export interface ResolvedCreatureEncounterEvidence {
  readonly frameId: string;
  readonly creatureId: string;
  readonly maxResolvedRound: number;
}

/**
 * Derives actually executed creature behavior markers strictly from per-encounter
 * resolved round evidence (never from unrelated combats or unexecuted rounds).
 */
export function collectExecutedCreatureBehaviors(
  encounters: readonly ResolvedCreatureEncounterEvidence[],
  oncePerGameUsedIds: readonly string[],
  nonCombatEncounterOccurred: boolean,
  creaturesById: ReadonlyMap<string, CampaignPack["galaxy"]["creatures"][number]>,
): readonly string[] {
  const executed = new Set<string>();
  if (nonCombatEncounterOccurred) {
    executed.add("non_combat");
  }
  for (const usedId of oncePerGameUsedIds) {
    const cDef = creaturesById.get(usedId);
    if (cDef?.oncePerGame === true) {
      executed.add("oncePerGame");
    }
  }
  for (const enc of encounters) {
    if (enc.maxResolvedRound < 1) {
      continue;
    }
    const cDef = creaturesById.get(enc.creatureId);
    if (cDef === undefined) {
      continue;
    }
    if (cDef.growth !== undefined && enc.maxResolvedRound >= cDef.growth.fromRound) {
      executed.add("growth");
    }
    if (cDef.selfWoundColumn !== undefined) {
      executed.add("selfWoundColumn");
    }
    if (cDef.attackWhen !== undefined) {
      executed.add("attackWhen");
    }
    if (cDef.maxRounds !== undefined && enc.maxResolvedRound >= cDef.maxRounds) {
      executed.add("maxRounds");
    }
  }
  return [...executed].sort();
}

export async function runLiveSoak(
  options: SoakCliOptions,
  sandboxDir = path.resolve(process.cwd(), "examples/minimal-sandbox"),
): Promise<SoakCoverageReport> {
  const campaign = buildSoakCampaign(sandboxDir);
  const creaturesById = new Map(campaign.galaxy.creatures.map((c) => [c.id, c]));
  const scenarios: readonly ScenarioId[] = ["scn_spark", "scn_flashpoint"];

  const seenDecisionKinds = new Set<DecisionKind>();
  const eventsCovered = new Set<string>();
  const abortProfilesCovered = new Set<string>();
  const possessionModesCovered = new Set<string>();
  const creatureBehaviorsExercised = new Set<string>();
  const controlTransitionsCovered = new Set<string>();
  const scenarioCounts: Record<string, number> = {};
  const matchupCounts: Record<string, number> = {};
  let withheldUnitsExercised = false;
  let gamesCompleted = 0;
  let invariantViolations = 0;
  let faults = 0;
  const faultMessages: string[] = [];

  for (let g = 0; g < options.games; g += 1) {
    const globalGameIndex = options.shard * options.games + g;
    const scenarioId = scenarios[globalGameIndex % scenarios.length]!;
    const matchup = MATCHUP_ROTATION[Math.floor(globalGameIndex / scenarios.length) % MATCHUP_ROTATION.length]!;
    const gameSeed = `${options.seed}:shard${options.shard}of${options.shards}:game${g}:${scenarioId}`;
    scenarioCounts[scenarioId] = (scenarioCounts[scenarioId] ?? 0) + 1;
    matchupCounts[matchup.label] = (matchupCounts[matchup.label] ?? 0) + 1;

    try {
      const session = createStarSystemSession(campaign, scenarioId, gameSeed);
      const insAgent = matchup.createInsurgent(`${gameSeed}:ins`);
      const hegAgent = matchup.createHegemony(`${gameSeed}:heg`);

      const clients: Record<Role, SeatClient<Role>> = {
        insurgent: session.insurgentClient as SeatClient<Role>,
        hegemony: session.hegemonyClient as SeatClient<Role>,
      };
      const agents: Record<Role, StarSystemAgent> = {
        insurgent: insAgent,
        hegemony: hegAgent,
      };

      const maxDecisions = 1200;
      let decisions = 0;
      let gameFailed = false;
      // Track actually resolved rounds per distinct creature encounter frameId
      const resolvedCreatureEncounters = new Map<
        string,
        { readonly frameId: string; readonly creatureId: string; maxResolvedRound: number }
      >();

      while (decisions < maxDecisions) {
        const snap = session.host.getStateSnapshot();
        const inv = checkStateInvariants(snap);
        if (!inv.ok) {
          invariantViolations += inv.violations.length;
          faults += 1;
          gameFailed = true;
          if (faultMessages.length < 10) {
            faultMessages.push(
              `${gameSeed} rev=${snap.revision}: INVARIANT ${inv.violations.map((v) => `${v.code}:${v.message}`).join("; ")}`,
            );
          }
          break;
        }

        if (snap.board !== undefined) {
          for (const u of Object.values(snap.board.units)) {
            if (u.status === "withheld") {
              withheldUnitsExercised = true;
            }
          }
          for (const pos of Object.values(snap.board.possessions)) {
            for (const [modeId, count] of Object.entries(pos.usedThisPhaseCount)) {
              if (count > 0) {
                possessionModesCovered.add(`${pos.id}:${modeId}`);
              }
            }
          }
        }

        if (snap.board?.outcome !== null && snap.board?.outcome !== undefined) {
          break;
        }

        const win = snap.activeDecisionWindow;
        if (win === null || win === undefined) {
          faults += 1;
          gameFailed = true;
          if (faultMessages.length < 10) {
            faultMessages.push(
              `${gameSeed}: stalled without DecisionWindow or outcome at turn=${snap.turn}, phase=${snap.phase}`,
            );
          }
          break;
        }

        const activeRoles: Role[] =
          win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
        let submittedAny = false;

        for (const role of activeRoles) {
          const preSnap = session.host.getStateSnapshot();
          const prevEventCount = preSnap.events?.length ?? 0;
          const topFrame = preSnap.frameStack?.[preSnap.frameStack.length - 1];
          const activeCreatureFrame =
            topFrame !== undefined &&
            topFrame.kind === "operative_combat" &&
            (topFrame.source === "creature" || topFrame.source === "security_drones") &&
            typeof topFrame.modifiers["creatureId"] === "string"
              ? { frameId: topFrame.frameId, creatureId: topFrame.modifiers["creatureId"] as string }
              : null;

          const rv = await clients[role].getView();
          const prompt = rv.observed.visiblePrompts?.[0];
          if (prompt === undefined) continue;

          const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
          const action = agents[role].selectDecision({
            observed: rv.observed,
            prompt,
            legal,
            catalog: rv.catalog,
            queries: session.queries,
          });

          const res = await clients[role].submit({
            expectedView: rv.view,
            promptId: prompt.promptId,
            action,
          });
          if (!res.ok) {
            faults += 1;
            gameFailed = true;
            if (faultMessages.length < 10) {
              faultMessages.push(
                `${gameSeed}: submit failed role=${role} kind=${prompt.kind}: ${res.code}: ${res.message}`,
              );
            }
            break;
          }

          if ("awaitingPeer" in res) throw new Error("Expected a resolved local submission.");
          if (activeCreatureFrame !== null) {
            const postEvents = session.host.getStateSnapshot().events ?? [];
            for (let ei = prevEventCount; ei < postEvents.length; ei += 1) {
              const newEvt = postEvents[ei]!;
              if (
                newEvt.kind === "opcombat.round_resolved" &&
                typeof newEvt.payload["round"] === "number" &&
                Number.isInteger(newEvt.payload["round"]) &&
                newEvt.payload["round"] >= 1
              ) {
                const resolvedRound = newEvt.payload["round"];
                const existing = resolvedCreatureEncounters.get(activeCreatureFrame.frameId);
                if (existing === undefined) {
                  resolvedCreatureEncounters.set(activeCreatureFrame.frameId, {
                    frameId: activeCreatureFrame.frameId,
                    creatureId: activeCreatureFrame.creatureId,
                    maxResolvedRound: resolvedRound,
                  });
                } else if (resolvedRound > existing.maxResolvedRound) {
                  existing.maxResolvedRound = resolvedRound;
                }
              }
            }
          }

          seenDecisionKinds.add(prompt.kind);
          decisions += 1;
          submittedAny = true;
        }

        if (gameFailed) break;
        if (!submittedAny) {
          faults += 1;
          gameFailed = true;
          if (faultMessages.length < 10) {
            faultMessages.push(`${gameSeed}: no eligible role submitted in active DecisionWindow.`);
          }
          break;
        }
      }

      const finalSnap = session.host.getStateSnapshot();
      let nonCombatEncounterOccurred = false;
      for (const evt of finalSnap.events ?? []) {
        eventsCovered.add(evt.kind);
        if (evt.kind === "planet.control_transition") {
          const from = evt.payload["from"];
          const to = evt.payload["to"];
          if (typeof from === "string" && typeof to === "string") {
            controlTransitionsCovered.add(`${from}->${to}`);
          }
        } else if (evt.kind === "mission.aborted" || evt.kind.includes("abort")) {
          // L-P2-9: Record ONLY concrete abort profile IDs (never generic event kinds like "mission.aborted")
          const profileId =
            typeof evt.payload["profileId"] === "string"
              ? evt.payload["profileId"]
              : typeof evt.payload["profile"] === "string"
                ? evt.payload["profile"]
                : typeof evt.payload["eventId"] === "string" && evt.payload["eventId"].startsWith("abort_")
                  ? evt.payload["eventId"]
                  : null;
          if (profileId !== null && profileId.length > 0 && profileId !== evt.kind) {
            abortProfilesCovered.add(profileId);
          }
        } else if (evt.kind.startsWith("possession.") || evt.kind.includes("item")) {
          // L-P2-9: Record ONLY concrete `possessionId:modeId` pairs (never generic event kinds)
          const posId = evt.payload["possessionId"];
          const modeId = evt.payload["modeId"];
          if (typeof posId === "string" && posId.length > 0 && typeof modeId === "string" && modeId.length > 0) {
            possessionModesCovered.add(`${posId}:${modeId}`);
          }
        } else if (evt.kind.includes("withheld")) {
          withheldUnitsExercised = true;
        } else if (evt.kind === "creature.non_combat_encounter") {
          nonCombatEncounterOccurred = true;
        }
      }

      // L-P2-9: Credit creature behaviors strictly from per-encounter resolved round evidence
      for (const marker of collectExecutedCreatureBehaviors(
        [...resolvedCreatureEncounters.values()],
        finalSnap.board?.oncePerGameCreaturesUsed ?? [],
        nonCombatEncounterOccurred,
        creaturesById,
      )) {
        creatureBehaviorsExercised.add(marker);
      }

      if (!gameFailed) {
        if (finalSnap.board?.outcome === null || finalSnap.board?.outcome === undefined) {
          faults += 1;
          if (faultMessages.length < 10) {
            faultMessages.push(
              `${gameSeed}: exceeded maxDecisions=${maxDecisions} without terminal outcome (turn=${finalSnap.turn}, phase=${finalSnap.phase})`,
            );
          }
        } else {
          gamesCompleted += 1;
        }
      }
    } catch (err) {
      faults += 1;
      if (faultMessages.length < 10) {
        faultMessages.push(`${gameSeed}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Run seeded mid-game live-engine coverage fixtures strictly separately
  const seededFixtureCoverage = await runSeededLiveCoverageFixtures(
    campaign,
    `${options.seed}:shard${options.shard}of${options.shards}`,
  );

  return {
    mode: "live",
    coverageStatus: "measured",
    shard: options.shard,
    shards: options.shards,
    gamesCompleted,
    scenarioCounts,
    matchupCounts,
    seedPrefix: options.seed,
    decisionKindsCovered: seenDecisionKinds.size,
    decisionKindsTotal: TIER1_DECISION_KINDS.length,
    fullGameDecisionKinds: [...seenDecisionKinds].sort(),
    eventsCovered: [...eventsCovered].sort(),
    abortProfilesCovered: [...abortProfilesCovered].sort(),
    possessionModesCovered: [...possessionModesCovered].sort(),
    creatureBehaviorsExercised: [...creatureBehaviorsExercised].sort(),
    fixtureCreatureBehaviorsDeclared: listDeclaredCreatureBehaviors(),
    withheldUnitsExercised,
    controlTransitionsCovered: [...controlTransitionsCovered].sort(),
    invariantViolations,
    faults,
    faultMessages,
    seededFixtureCoverage,
  };
}

export interface SoakAggregateReport {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly mode: "fixture" | "live" | "mixed";
  readonly seedPrefix: string | null;
  readonly expectedShards: number;
  readonly shardsPresent: readonly number[];
  readonly missingShards: readonly number[];
  readonly duplicateShards: readonly number[];
  readonly totalGamesCompleted: number;
  readonly expectedTotalGames: number | null;
  readonly scenarioCounts: Readonly<Record<string, number>>;
  readonly matchupCounts: Readonly<Record<string, number>>;
  readonly decisionKindsCovered: number;
  readonly decisionKindsTotal: number;
  readonly fullGameDecisionKinds: readonly DecisionKind[];
  readonly eventsCovered: readonly string[];
  readonly abortProfilesCovered: readonly string[];
  readonly possessionModesCovered: readonly string[];
  readonly creatureBehaviorsExercised: readonly string[];
  readonly withheldUnitsExercised: boolean | null;
  readonly controlTransitionsCovered: readonly string[];
  readonly totalInvariantViolations: number;
  readonly totalFaults: number;
  readonly seededFixtureCoverageUnion: SeededFixtureLiveCoverage | null;
}

function isSafeNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isStringArray(v: unknown): v is readonly string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}

function isCountRecord(v: unknown): v is Readonly<Record<string, number>> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return false;
  }
  for (const val of Object.values(v as Record<string, unknown>)) {
    if (!isSafeNonNegativeInt(val)) {
      return false;
    }
  }
  return true;
}

export function validateSoakShardReport(
  raw: unknown,
  sourceLabel: string,
): { readonly ok: true; readonly report: SoakCoverageReport } | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [`${sourceLabel}: shard report must be a JSON object.`] };
  }
  const r = raw as Record<string, unknown>;
  if (r["mode"] !== "fixture" && r["mode"] !== "live") {
    errors.push(`${sourceLabel}: invalid "mode" (expected "fixture" or "live").`);
  }
  if (r["coverageStatus"] !== "not_measured_fixture_mode" && r["coverageStatus"] !== "measured") {
    errors.push(`${sourceLabel}: invalid "coverageStatus".`);
  }
  if (!isSafeNonNegativeInt(r["shard"])) {
    errors.push(`${sourceLabel}: "shard" must be a safe non-negative integer.`);
  }
  if (
    !isSafeNonNegativeInt(r["shards"]) ||
    (r["shards"] as number) < 1 ||
    (r["shards"] as number) > MAX_SOAK_SHARDS
  ) {
    errors.push(`${sourceLabel}: "shards" must be a safe integer in [1, ${MAX_SOAK_SHARDS}].`);
  } else if (isSafeNonNegativeInt(r["shard"]) && (r["shard"] as number) >= (r["shards"] as number)) {
    errors.push(`${sourceLabel}: "shard" (${r["shard"]}) must be < "shards" (${r["shards"]}).`);
  }
  if (typeof r["seedPrefix"] !== "string" || r["seedPrefix"].trim().length === 0) {
    errors.push(`${sourceLabel}: "seedPrefix" must be a non-empty string.`);
  }
  if (!isSafeNonNegativeInt(r["gamesCompleted"])) {
    errors.push(`${sourceLabel}: "gamesCompleted" must be a safe non-negative integer.`);
  }
  if (!isSafeNonNegativeInt(r["invariantViolations"])) {
    errors.push(`${sourceLabel}: "invariantViolations" must be a safe non-negative integer.`);
  }
  if (!isSafeNonNegativeInt(r["faults"])) {
    errors.push(`${sourceLabel}: "faults" must be a safe non-negative integer.`);
  }
  if (!isCountRecord(r["scenarioCounts"])) {
    errors.push(`${sourceLabel}: "scenarioCounts" must be an object of non-negative integers.`);
  }
  if (!isCountRecord(r["matchupCounts"])) {
    errors.push(`${sourceLabel}: "matchupCounts" must be an object of non-negative integers.`);
  }
  for (const arrField of [
    "fullGameDecisionKinds",
    "eventsCovered",
    "abortProfilesCovered",
    "possessionModesCovered",
    "creatureBehaviorsExercised",
    "controlTransitionsCovered",
    "faultMessages",
  ] as const) {
    if (!isStringArray(r[arrField])) {
      errors.push(`${sourceLabel}: "${arrField}" must be an array of strings.`);
    }
  }
  if (isStringArray(r["fullGameDecisionKinds"])) {
    for (const dk of r["fullGameDecisionKinds"]) {
      if (!VALID_DECISION_KINDS.has(dk)) {
        errors.push(`${sourceLabel}: unknown DecisionKind "${dk}" in fullGameDecisionKinds.`);
      }
    }
    if (
      r["mode"] === "live" &&
      isSafeNonNegativeInt(r["decisionKindsCovered"]) &&
      r["decisionKindsCovered"] !== new Set(r["fullGameDecisionKinds"]).size
    ) {
      errors.push(
        `${sourceLabel}: decisionKindsCovered (${r["decisionKindsCovered"]}) does not match fullGameDecisionKinds count (${new Set(r["fullGameDecisionKinds"]).size}).`,
      );
    }
  }
  if (
    r["decisionKindsTotal"] !== undefined &&
    r["decisionKindsTotal"] !== TIER1_DECISION_KINDS.length
  ) {
    errors.push(
      `${sourceLabel}: decisionKindsTotal (${String(r["decisionKindsTotal"])}) must equal ${TIER1_DECISION_KINDS.length}.`,
    );
  }
  if (r["withheldUnitsExercised"] !== null && typeof r["withheldUnitsExercised"] !== "boolean") {
    errors.push(`${sourceLabel}: "withheldUnitsExercised" must be a boolean or null.`);
  }

  const sf = r["seededFixtureCoverage"];
  if (sf !== null) {
    if (sf === undefined || typeof sf !== "object" || Array.isArray(sf)) {
      errors.push(`${sourceLabel}: "seededFixtureCoverage" must be an object or null.`);
    } else {
      const s = sf as Record<string, unknown>;
      if (!isSafeNonNegativeInt(s["fixturesRun"])) {
        errors.push(`${sourceLabel}: seededFixtureCoverage.fixturesRun must be a non-negative integer.`);
      }
      if (!isSafeNonNegativeInt(s["invariantViolations"])) {
        errors.push(`${sourceLabel}: seededFixtureCoverage.invariantViolations must be a non-negative integer.`);
      }
      if (!isSafeNonNegativeInt(s["faults"])) {
        errors.push(`${sourceLabel}: seededFixtureCoverage.faults must be a non-negative integer.`);
      }
      if (typeof s["withheldUnitsExercised"] !== "boolean") {
        errors.push(`${sourceLabel}: seededFixtureCoverage.withheldUnitsExercised must be a boolean.`);
      }
      for (const arrField of [
        "decisionKindsCovered",
        "abortProfilesCovered",
        "possessionModesCovered",
        "creatureBehaviorsExercised",
        "controlTransitionsCovered",
        "faultMessages",
      ] as const) {
        if (!isStringArray(s[arrField])) {
          errors.push(`${sourceLabel}: seededFixtureCoverage.${arrField} must be an array of strings.`);
        }
      }
      if (isStringArray(s["decisionKindsCovered"])) {
        for (const dk of s["decisionKindsCovered"]) {
          if (!VALID_DECISION_KINDS.has(dk)) {
            errors.push(
              `${sourceLabel}: unknown DecisionKind "${dk}" in seededFixtureCoverage.decisionKindsCovered.`,
            );
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, report: raw as SoakCoverageReport };
}

export function aggregateSoakShardReports(
  reports: readonly SoakCoverageReport[],
  options: {
    readonly expectedShards?: number;
    readonly expectedGamesPerShard?: number;
    readonly sourceLabels?: readonly string[];
    readonly preErrors?: readonly string[];
  } = {},
): SoakAggregateReport {
  const errors: string[] = [...(options.preErrors ?? [])];
  const validReports: SoakCoverageReport[] = [];

  for (let i = 0; i < reports.length; i += 1) {
    const label = options.sourceLabels?.[i] ?? `report[${i}]`;
    const checked = validateSoakShardReport(reports[i], label);
    if (!checked.ok) {
      errors.push(...checked.errors);
    } else {
      validReports.push(checked.report);
    }
  }

  const expectedShards = options.expectedShards ?? (validReports[0]?.shards ?? 0);
  if (reports.length === 0 && errors.length === 0) {
    errors.push("No soak shard reports provided for aggregation.");
  }
  const validExpectedShards =
    Number.isSafeInteger(expectedShards) &&
    expectedShards >= 1 &&
    expectedShards <= MAX_SOAK_SHARDS;
  if (!validExpectedShards) {
    errors.push(
      `Invalid expected shard count (${expectedShards}); must be an integer in [1, ${MAX_SOAK_SHARDS}].`,
    );
  }

  const seenShards = new Map<number, number>();
  const modes = new Set<"fixture" | "live">();
  const seedPrefixes = new Set<string>();
  const scenarioCounts: Record<string, number> = {};
  const matchupCounts: Record<string, number> = {};
  const fullGameDecisionKinds = new Set<DecisionKind>();
  const eventsCovered = new Set<string>();
  const abortProfilesCovered = new Set<string>();
  const possessionModesCovered = new Set<string>();
  const creatureBehaviorsExercised = new Set<string>();
  const controlTransitionsCovered = new Set<string>();
  let withheldUnitsExercised: boolean | null = null;
  let totalGamesCompleted = 0;
  let totalInvariantViolations = 0;
  let totalFaults = 0;

  let hasSeededCoverage = false;
  let seededFixturesRun = 0;
  const seededDecisionKinds = new Set<DecisionKind>();
  const seededAbortProfiles = new Set<string>();
  const seededPossessionModes = new Set<string>();
  const seededCreatureBehaviors = new Set<string>();
  const seededControlTransitions = new Set<string>();
  let seededWithheld = false;
  let seededInvariantViolations = 0;
  let seededFaults = 0;
  const seededFaultMessages: string[] = [];

  for (let i = 0; i < validReports.length; i += 1) {
    const r = validReports[i]!;
    modes.add(r.mode);
    seedPrefixes.add(r.seedPrefix);
    if (validExpectedShards && r.shards !== expectedShards) {
      errors.push(
        `Shard ${r.shard} declares shards=${r.shards}, expected ${expectedShards}.`,
      );
    }
    seenShards.set(r.shard, (seenShards.get(r.shard) ?? 0) + 1);
    totalGamesCompleted += r.gamesCompleted;
    if (
      options.expectedGamesPerShard !== undefined &&
      r.gamesCompleted !== options.expectedGamesPerShard
    ) {
      errors.push(
        `Shard ${r.shard} completed ${r.gamesCompleted} games, expected ${options.expectedGamesPerShard}.`,
      );
    }
    totalInvariantViolations += r.invariantViolations;
    totalFaults += r.faults;

    for (const [k, v] of Object.entries(r.scenarioCounts)) {
      scenarioCounts[k] = (scenarioCounts[k] ?? 0) + v;
    }
    for (const [k, v] of Object.entries(r.matchupCounts)) {
      matchupCounts[k] = (matchupCounts[k] ?? 0) + v;
    }
    for (const k of r.fullGameDecisionKinds) fullGameDecisionKinds.add(k);
    for (const e of r.eventsCovered) eventsCovered.add(e);
    for (const a of r.abortProfilesCovered) abortProfilesCovered.add(a);
    for (const p of r.possessionModesCovered) possessionModesCovered.add(p);
    for (const c of r.creatureBehaviorsExercised) creatureBehaviorsExercised.add(c);
    for (const t of r.controlTransitionsCovered) controlTransitionsCovered.add(t);
    if (r.withheldUnitsExercised !== null) {
      withheldUnitsExercised = (withheldUnitsExercised ?? false) || r.withheldUnitsExercised;
    }

    if (r.seededFixtureCoverage !== null) {
      hasSeededCoverage = true;
      const sf = r.seededFixtureCoverage;
      seededFixturesRun += sf.fixturesRun;
      for (const k of sf.decisionKindsCovered) seededDecisionKinds.add(k);
      for (const a of sf.abortProfilesCovered) seededAbortProfiles.add(a);
      for (const p of sf.possessionModesCovered) seededPossessionModes.add(p);
      for (const c of sf.creatureBehaviorsExercised) seededCreatureBehaviors.add(c);
      for (const t of sf.controlTransitionsCovered) seededControlTransitions.add(t);
      seededWithheld = seededWithheld || sf.withheldUnitsExercised;
      seededInvariantViolations += sf.invariantViolations;
      seededFaults += sf.faults;
      for (const m of sf.faultMessages) {
        if (seededFaultMessages.length < 10) seededFaultMessages.push(m);
      }
    }
  }

  if (modes.size > 1) {
    errors.push("Shard reports mix fixture and live modes.");
  }
  if (seedPrefixes.size > 1) {
    errors.push(
      `Shard reports mix inconsistent seedPrefix values: ${[...seedPrefixes].sort().join(", ")}.`,
    );
  }

  const missingShards: number[] = [];
  const duplicateShards: number[] = [];
  if (validExpectedShards) {
    for (let s = 0; s < expectedShards; s += 1) {
      const count = seenShards.get(s) ?? 0;
      if (count === 0) missingShards.push(s);
      if (count > 1) duplicateShards.push(s);
    }
    for (const s of seenShards.keys()) {
      if (s < 0 || s >= expectedShards) {
        errors.push(`Out-of-range shard index ${s} (expected [0, ${expectedShards - 1}]).`);
      }
    }
  }
  if (missingShards.length > 0) {
    errors.push(`Missing soak shard(s): ${missingShards.join(", ")}.`);
  }
  if (duplicateShards.length > 0) {
    errors.push(`Duplicate soak shard(s): ${duplicateShards.join(", ")}.`);
  }

  const expectedTotalGames =
    validExpectedShards && options.expectedGamesPerShard !== undefined
      ? expectedShards * options.expectedGamesPerShard
      : null;
  if (expectedTotalGames !== null && totalGamesCompleted !== expectedTotalGames) {
    errors.push(
      `Total games completed (${totalGamesCompleted}) does not match expected total (${expectedTotalGames}).`,
    );
  }
  if (totalFaults > 0 || seededFaults > 0) {
    errors.push(
      `Soak recorded faults (fullGame=${totalFaults}, seededFixtures=${seededFaults}).`,
    );
  }
  if (totalInvariantViolations > 0 || seededInvariantViolations > 0) {
    errors.push(
      `Soak recorded invariant violations (fullGame=${totalInvariantViolations}, seededFixtures=${seededInvariantViolations}).`,
    );
  }

  const mode: "fixture" | "live" | "mixed" =
    modes.size === 1 ? [...modes][0]! : "mixed";

  return {
    ok: errors.length === 0,
    errors,
    mode,
    seedPrefix: seedPrefixes.size === 1 ? [...seedPrefixes][0]! : null,
    expectedShards,
    shardsPresent: [...seenShards.keys()].sort((a, b) => a - b),
    missingShards,
    duplicateShards,
    totalGamesCompleted,
    expectedTotalGames,
    scenarioCounts,
    matchupCounts,
    decisionKindsCovered: fullGameDecisionKinds.size,
    decisionKindsTotal: TIER1_DECISION_KINDS.length,
    fullGameDecisionKinds: [...fullGameDecisionKinds].sort(),
    eventsCovered: [...eventsCovered].sort(),
    abortProfilesCovered: [...abortProfilesCovered].sort(),
    possessionModesCovered: [...possessionModesCovered].sort(),
    creatureBehaviorsExercised: [...creatureBehaviorsExercised].sort(),
    withheldUnitsExercised,
    controlTransitionsCovered: [...controlTransitionsCovered].sort(),
    totalInvariantViolations,
    totalFaults,
    seededFixtureCoverageUnion: hasSeededCoverage
      ? {
          fixturesRun: seededFixturesRun,
          decisionKindsCovered: [...seededDecisionKinds].sort(),
          abortProfilesCovered: [...seededAbortProfiles].sort(),
          possessionModesCovered: [...seededPossessionModes].sort(),
          creatureBehaviorsExercised: [...seededCreatureBehaviors].sort(),
          withheldUnitsExercised: seededWithheld,
          controlTransitionsCovered: [...seededControlTransitions].sort(),
          invariantViolations: seededInvariantViolations,
          faults: seededFaults,
          faultMessages: seededFaultMessages,
        }
      : null,
  };
}

function collectJsonFilesRecursive(dirPath: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && entry.endsWith(".json")) {
        out.push(full);
      }
    }
  };
  walk(dirPath);
  return out;
}

export function loadAndAggregateSoakDir(
  dirPath: string,
  options: {
    readonly expectedShards?: number;
    readonly expectedGamesPerShard?: number;
    readonly excludeOutPath?: string;
  } = {},
): SoakAggregateReport {
  const resolvedDir = path.resolve(dirPath);
  if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
    return aggregateSoakShardReports([], {
      ...options,
      preErrors: [`Soak artifact directory does not exist: ${dirPath}`],
    });
  }
  const resolvedExclude =
    options.excludeOutPath !== undefined ? path.resolve(options.excludeOutPath) : null;
  const files = collectJsonFilesRecursive(resolvedDir).filter(
    (file) => resolvedExclude === null || path.resolve(file) !== resolvedExclude,
  );
  const reports: SoakCoverageReport[] = [];
  const sourceLabels: string[] = [];
  const parseErrors: string[] = [];
  for (const file of files) {
    const label = path.relative(resolvedDir, file).replaceAll("\\", "/");
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      reports.push(parsed as SoakCoverageReport);
      sourceLabels.push(label);
    } catch (err) {
      parseErrors.push(
        `${label}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  return aggregateSoakShardReports(reports, {
    ...options,
    sourceLabels,
    preErrors: parseErrors,
  });
}

function writeJsonReport(outPath: string, payload: unknown): void {
  const resolved = path.resolve(outPath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let opts: SoakCliOptions;
  try {
    opts = parseSoakArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Invalid arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (opts.aggregateDir !== undefined) {
    const agg = loadAndAggregateSoakDir(opts.aggregateDir, {
      ...(opts.expectedShards !== undefined ? { expectedShards: opts.expectedShards } : {}),
      ...(opts.expectedGamesPerShard !== undefined
        ? { expectedGamesPerShard: opts.expectedGamesPerShard }
        : {}),
      ...(opts.outJson !== undefined ? { excludeOutPath: opts.outJson } : {}),
    });
    if (opts.outJson !== undefined) {
      writeJsonReport(opts.outJson, agg);
    }
    if (opts.json) {
      console.log(JSON.stringify(agg, null, 2));
    } else {
      console.log(
        `Soak Aggregate (${agg.mode}-mode): shards=${agg.shardsPresent.length}/${agg.expectedShards}, ` +
          `games=${agg.totalGamesCompleted}${agg.expectedTotalGames !== null ? `/${agg.expectedTotalGames}` : ""}, ` +
          `decisionKinds=${agg.decisionKindsCovered}/${agg.decisionKindsTotal}, ` +
          `events=${agg.eventsCovered.length}, abortProfiles=${agg.abortProfilesCovered.length}, ` +
          `possessionModes=${agg.possessionModesCovered.length}, creatureBehaviors=${agg.creatureBehaviorsExercised.length}, ` +
          `controlTransitions=${agg.controlTransitionsCovered.length}, ` +
          `invariantViolations=${agg.totalInvariantViolations}, faults=${agg.totalFaults}.`,
      );
      if (agg.seededFixtureCoverageUnion !== null) {
        const sf = agg.seededFixtureCoverageUnion;
        console.log(
          `Seeded-Fixture Union (separate from full-game metrics): fixtures=${sf.fixturesRun}, ` +
            `decisionKinds=${sf.decisionKindsCovered.length}, abortProfiles=${sf.abortProfilesCovered.length}/7, ` +
            `possessionModes=${sf.possessionModesCovered.length}, creatureBehaviors=${sf.creatureBehaviorsExercised.length}, ` +
            `withheldUnits=${String(sf.withheldUnitsExercised)}, controlTransitions=${sf.controlTransitionsCovered.length}, ` +
            `invariantViolations=${sf.invariantViolations}, faults=${sf.faults}.`,
        );
      }
      for (const err of agg.errors) {
        console.error(`  AGGREGATE ERROR: ${err}`);
      }
    }
    if (!agg.ok) {
      process.exit(1);
    }
    process.exit(0);
  }

  const startedAt = Date.now();
  const report = opts.fixtureMode ? runFixtureSoak(opts) : await runLiveSoak(opts);
  const elapsedMs = Date.now() - startedAt;
  const serializedReport = { ...report, elapsedMs };

  if (opts.outJson !== undefined) {
    writeJsonReport(opts.outJson, serializedReport);
  }

  if (opts.json) {
    console.log(JSON.stringify(serializedReport, null, 2));
  } else {
    console.log(
      `Soak (${report.mode}-mode, coverage=${report.coverageStatus}, ${elapsedMs}ms): shard ${report.shard}/${report.shards}, ` +
        `games=${report.gamesCompleted}/${opts.games}, decisionKinds=${report.decisionKindsCovered}/${report.decisionKindsTotal}, ` +
        `events=${report.eventsCovered.length}, abortProfiles=${report.abortProfilesCovered.length}, ` +
        `possessionModes=${report.possessionModesCovered.length}, creatureBehaviors=${report.creatureBehaviorsExercised.length}, ` +
        `withheldUnits=${String(report.withheldUnitsExercised)}, controlTransitions=${report.controlTransitionsCovered.length}, ` +
        `invariantViolations=${report.invariantViolations}, faults=${report.faults}.`,
    );
    if (report.seededFixtureCoverage !== null) {
      const sf = report.seededFixtureCoverage;
      console.log(
        `Seeded-Fixture Live Coverage (separate from full-game metrics): fixtures=${sf.fixturesRun}, ` +
          `decisionKinds=${sf.decisionKindsCovered.length}, abortProfiles=${sf.abortProfilesCovered.length}/7, ` +
          `possessionModes=${sf.possessionModesCovered.length}, creatureBehaviors=${sf.creatureBehaviorsExercised.length}/${report.fixtureCreatureBehaviorsDeclared.length}, ` +
          `withheldUnits=${String(sf.withheldUnitsExercised)}, controlTransitions=${sf.controlTransitionsCovered.length}, ` +
          `invariantViolations=${sf.invariantViolations}, faults=${sf.faults}.`,
      );
      for (const msg of sf.faultMessages) {
        console.error(`  SEEDED FAULT: ${msg}`);
      }
    }
    if (report.faultMessages.length > 0) {
      for (const msg of report.faultMessages) {
        console.error(`  FAULT: ${msg}`);
      }
    }
  }

  const totalFaults = report.faults + (report.seededFixtureCoverage?.faults ?? 0);
  const totalInv = report.invariantViolations + (report.seededFixtureCoverage?.invariantViolations ?? 0);
  if (totalFaults > 0 || totalInv > 0) {
    process.exit(1);
  }
}
