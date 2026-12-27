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
import type { Role, ScenarioId } from "../engine/core/ids.js";
import { checkStateInvariants } from "../engine/core/invariants.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import type { LegalActionSet } from "../engine/rules/legal/types.js";
import { createStarSystemSession } from "../engine/rules/star-system.js";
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

export interface SoakCoverageReport {
  readonly mode: "fixture" | "live";
  readonly coverageStatus: "not_measured_fixture_mode" | "measured";
  readonly shard: number;
  readonly shards: number;
  readonly gamesCompleted: number;
  readonly seedPrefix: string;
  readonly decisionKindsCovered: number;
  readonly decisionKindsTotal: number;
  /**
   * Populated strictly from live simulation events in `--live-mode`.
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
    seedPrefix: options.seed,
    decisionKindsCovered: seenDecisionKinds.size,
    decisionKindsTotal: ALL_DECISION_KINDS.length,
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
  let withheldUnitsExercised = false;
  let gamesCompleted = 0;
  let invariantViolations = 0;
  let faults = 0;
  const faultMessages: string[] = [];

  for (let g = 0; g < options.games; g += 1) {
    const globalGameIndex = options.shard * options.games + g;
    const scenarioId = scenarios[globalGameIndex % scenarios.length]!;
    const gameSeed = `${options.seed}:shard${options.shard}of${options.shards}:game${g}:${scenarioId}`;

    try {
      const session = createStarSystemSession(campaign, scenarioId, gameSeed);
      const insAgent: StarSystemAgent =
        g % 3 === 0
          ? new StarSystemHeuristicAgent({ role: "insurgent", seed: `${gameSeed}:ins` })
          : new RandomLegalAgent({
              role: "insurgent",
              policy: g % 3 === 1 ? "aggressive" : "chaotic",
              seed: `${gameSeed}:ins`,
            });
      const hegAgent: StarSystemAgent =
        g % 2 === 0
          ? new StarSystemHeuristicAgent({ role: "hegemony", seed: `${gameSeed}:heg` })
          : new RandomLegalAgent({
              role: "hegemony",
              policy: g % 4 === 1 ? "aggressive" : "uniform",
              seed: `${gameSeed}:heg`,
            });

      const clients: Record<Role, SeatClient<Role>> = {
        insurgent: session.insurgentClient as SeatClient<Role>,
        hegemony: session.hegemonyClient as SeatClient<Role>,
      };
      const agents: Record<Role, StarSystemAgent> = {
        insurgent: insAgent,
        hegemony: hegAgent,
      };

      const maxDecisions = 600;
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

  return {
    mode: "live",
    coverageStatus: "measured",
    shard: options.shard,
    shards: options.shards,
    gamesCompleted,
    seedPrefix: options.seed,
    decisionKindsCovered: seenDecisionKinds.size,
    decisionKindsTotal: ALL_DECISION_KINDS.length,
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
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const opts = parseSoakArgs(process.argv.slice(2));
  const report = opts.fixtureMode ? runFixtureSoak(opts) : await runLiveSoak(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Soak (${report.mode}-mode, coverage=${report.coverageStatus}): shard ${report.shard}/${report.shards}, ` +
        `games=${report.gamesCompleted}/${opts.games}, decisionKinds=${report.decisionKindsCovered}/${report.decisionKindsTotal}, ` +
        `events=${report.eventsCovered.length}, abortProfiles=${report.abortProfilesCovered.length}, ` +
        `possessionModes=${report.possessionModesCovered.length}, creatureBehaviors=${report.creatureBehaviorsExercised.length}, ` +
        `withheldUnits=${String(report.withheldUnitsExercised)}, controlTransitions=${report.controlTransitionsCovered.length}, ` +
        `invariantViolations=${report.invariantViolations}, faults=${report.faults}.`,
    );
    if (report.faultMessages.length > 0) {
      for (const msg of report.faultMessages) {
        console.error(`  FAULT: ${msg}`);
      }
    }
  }
  if (report.faults > 0 || report.invariantViolations > 0) {
    process.exit(1);
  }
}
