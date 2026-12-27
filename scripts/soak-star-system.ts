import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RandomLegalAgent,
  StarSystemHeuristicAgent,
  type StarSystemAgent,
} from "../engine/ai/index.js";
import type { CampaignPack } from "../engine/core/campaign.js";
import type { SeatClient } from "../engine/core/client.js";
import { ALL_DECISION_KINDS, type DecisionKind } from "../engine/core/decisions.js";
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

export function parseSoakArgs(argv: readonly string[]): SoakCliOptions {
  let games = 100;
  let shard = 0;
  let shards = 1;
  let seed = "starcell-soak-v1";
  let fixtureMode = true;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--games" && argv[i + 1] !== undefined) {
      games = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--shard" && argv[i + 1] !== undefined) {
      shard = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--shards" && argv[i + 1] !== undefined) {
      shards = Number.parseInt(argv[++i]!, 10);
    } else if (arg === "--seed" && argv[i + 1] !== undefined) {
      seed = argv[++i]!;
    } else if (arg === "--fixture-mode") {
      fixtureMode = true;
    } else if (arg === "--live-mode") {
      fixtureMode = false;
    } else if (arg === "--json") {
      json = true;
    }
  }

  if (!Number.isInteger(games) || games < 1) {
    throw new RangeError(`--games must be a positive integer (got ${games}).`);
  }
  if (!Number.isInteger(shards) || shards < 1) {
    throw new RangeError(`--shards must be a positive integer (got ${shards}).`);
  }
  if (!Number.isInteger(shard) || shard < 0 || shard >= shards) {
    throw new RangeError(`--shard must be in [0, ${shards - 1}] (got ${shard}).`);
  }

  return { games, shard, shards, seed, fixtureMode, json };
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

      const kind = ALL_DECISION_KINDS[(options.shard * options.games + g) % ALL_DECISION_KINDS.length]!;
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
    decisionKindsTotal: ALL_DECISION_KINDS.length,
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
          const hasMultiRound = roundCount >= 2;
          const hasNonCombatEffect =
            evts.some((e) => e.kind === "transport.damaged" || e.kind === "creature.non_combat_encounter") ||
            finalSnap.board?.transports["tr_ins_explorer"]?.damaged === true;
          const hasOncePerGame = finalSnap.board?.oncePerGameCreaturesUsed.includes(creature.id) === true;

          if (creature.growth !== undefined && hasMultiRound) creatureBehaviorsExercised.add("growth");
          if (creature.selfWoundColumn !== undefined && hasCombatRound) creatureBehaviorsExercised.add("selfWoundColumn");
          if (creature.attackWhen !== undefined && hasCombatRound) creatureBehaviorsExercised.add("attackWhen");
          if (creature.maxRounds !== undefined && roundCount >= creature.maxRounds) {
            creatureBehaviorsExercised.add("maxRounds");
          }
          if (creature.combatMode === "non_combat" && hasNonCombatEffect) creatureBehaviorsExercised.add("non_combat");
          if (creature.oncePerGame === true && hasOncePerGame) creatureBehaviorsExercised.add("oncePerGame");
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
      for (const evt of finalSnap.events ?? []) {
        eventsCovered.add(evt.kind);
        if (evt.kind === "planet.control_transition") {
          const from = String(evt.payload["from"] ?? "?");
          const to = String(evt.payload["to"] ?? "?");
          controlTransitionsCovered.add(`${from}->${to}`);
        } else if (evt.kind === "mission.aborted" || evt.kind.includes("abort")) {
          const reason = String(evt.payload["reason"] ?? evt.payload["profile"] ?? evt.kind);
          abortProfilesCovered.add(reason);
        } else if (evt.kind.startsWith("possession.") || evt.kind.includes("item")) {
          const mode = String(evt.payload["mode"] ?? evt.payload["disposal"] ?? evt.kind);
          possessionModesCovered.add(mode);
        } else if (evt.kind.includes("withheld")) {
          withheldUnitsExercised = true;
        } else if (evt.kind.includes("creature")) {
          const creatureId = evt.payload["creatureId"];
          if (typeof creatureId === "string") {
            const cDef = creaturesById.get(creatureId);
            if (cDef !== undefined) {
              if (cDef.growth !== undefined) creatureBehaviorsExercised.add("growth");
              if (cDef.selfWoundColumn !== undefined) creatureBehaviorsExercised.add("selfWoundColumn");
              if (cDef.attackWhen !== undefined) creatureBehaviorsExercised.add("attackWhen");
              if (cDef.maxRounds !== undefined) creatureBehaviorsExercised.add("maxRounds");
              if (cDef.combatMode === "non_combat") creatureBehaviorsExercised.add("non_combat");
              if (cDef.oncePerGame === true) creatureBehaviorsExercised.add("oncePerGame");
            }
          }
          creatureBehaviorsExercised.add(evt.kind);
        }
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
    decisionKindsTotal: ALL_DECISION_KINDS.length,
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

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const opts = parseSoakArgs(process.argv.slice(2));
  const startedAt = Date.now();
  const report = opts.fixtureMode ? runFixtureSoak(opts) : await runLiveSoak(opts);
  const elapsedMs = Date.now() - startedAt;

  if (opts.json) {
    console.log(JSON.stringify({ ...report, elapsedMs }, null, 2));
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
