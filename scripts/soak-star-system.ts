import path from "node:path";
import { fileURLToPath } from "node:url";
import { RandomLegalAgent, StarSystemHeuristicAgent } from "../engine/ai/index.js";
import { ALL_DECISION_KINDS, type DecisionKind } from "../engine/core/decisions.js";
import type { LegalActionSet } from "../engine/rules/legal/types.js";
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
   * Populated strictly from live simulation events in Wave 3 `--live-mode`.
   * Intentionally empty in `--fixture-mode` so fixture smoke runs never report fake rules coverage.
   */
  readonly eventsCovered: readonly string[];
  readonly abortProfilesCovered: readonly string[];
  readonly possessionModesCovered: readonly string[];
  readonly creatureBehaviorsExercised: readonly string[];
  readonly fixtureCreatureBehaviorsDeclared: readonly string[];
  readonly withheldUnitsExercised: boolean | null;
  readonly controlTransitionsCovered: readonly string[];
  readonly faults: number;
  readonly faultMessages: readonly string[];
}

export function parseSoakArgs(argv: readonly string[]): SoakCliOptions {
  let games = 100;
  let shard = 0;
  let shards = 1;
  let seed = "starcell-soak-v1";
  let fixtureMode = true; // Defaults to fixture-mode until Wave 3 connects live RulesKernel + LocalGameHost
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

  const fixtureCreatureBehaviorsDeclared: string[] = [];
  if (CREATURE_SOAK_FIXTURES.some((c) => c.growth !== undefined)) fixtureCreatureBehaviorsDeclared.push("growth");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.selfWoundColumn !== undefined)) {
    fixtureCreatureBehaviorsDeclared.push("selfWoundColumn");
  }
  if (CREATURE_SOAK_FIXTURES.some((c) => c.attackWhen !== undefined)) {
    fixtureCreatureBehaviorsDeclared.push("attackWhen");
  }
  if (CREATURE_SOAK_FIXTURES.some((c) => c.maxRounds !== undefined)) fixtureCreatureBehaviorsDeclared.push("maxRounds");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.combatMode === "non_combat")) {
    fixtureCreatureBehaviorsDeclared.push("non_combat");
  }
  if (CREATURE_SOAK_FIXTURES.some((c) => c.oncePerGame === true)) fixtureCreatureBehaviorsDeclared.push("oncePerGame");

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
    fixtureCreatureBehaviorsDeclared,
    withheldUnitsExercised: null,
    controlTransitionsCovered: [],
    faults,
    faultMessages,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const opts = parseSoakArgs(process.argv.slice(2));
  if (!opts.fixtureMode) {
    console.error(
      "Live soak mode requires Wave 3 composed RulesKernel + LocalGameHost. Pass --fixture-mode (default in Wave 2).",
    );
    process.exit(2);
  }
  const report = runFixtureSoak(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Soak (${report.mode}-mode, coverage=${report.coverageStatus}): shard ${report.shard}/${report.shards}, ` +
        `games=${report.gamesCompleted}, decisionKinds=${report.decisionKindsCovered}/${report.decisionKindsTotal}, ` +
        `declaredCreatureFixtures=${report.fixtureCreatureBehaviorsDeclared.length}, faults=${report.faults}.`,
    );
  }
  if (report.faults > 0) {
    process.exit(1);
  }
}
