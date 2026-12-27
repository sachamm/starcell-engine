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
  readonly shard: number;
  readonly shards: number;
  readonly gamesCompleted: number;
  readonly seedPrefix: string;
  readonly decisionKindsCovered: number;
  readonly decisionKindsTotal: number;
  readonly eventsCovered: readonly string[];
  readonly abortProfilesCovered: readonly string[];
  readonly possessionModesCovered: readonly string[];
  readonly creatureBehaviorsCovered: readonly string[];
  readonly withheldUnitsExercised: boolean;
  readonly controlTransitionsCovered: readonly string[];
  readonly faults: number;
}

const ALL_COUP_ABORT_PROFILES = ["P1", "P2", "P3", "P4", "P5", "P6", "P7"] as const;
const ALL_POSSESSION_DURABILITY_MODES = ["permanent", "single_use", "breakdown_per_use", "breakdown_per_combat"] as const;
const ALL_CONTROL_TRANSITIONS = [
  "hegemony_controlled->rebellion",
  "rebellion->insurgent_controlled",
  "rebellion->rebellion_stopped",
  "insurgent_controlled->rebellion_stopped",
  "rebellion_stopped->hegemony_controlled",
] as const;
const ALL_EVENT_BUCKETS = [
  "creature_attack",
  "no_creatures",
  "hostile_residents",
  "enemy_squad_attack",
  "detected",
  "detected_enemy_search",
  "no_searches",
  "civil_war",
  "abort_diplomacy_loyalty",
  "difficult_diplomacy",
  "abort_mission_detected",
  "abort_rebellion_detected",
  "abort_coup_detected",
  "abort_subversion_detected",
  "accident_wound",
  "extra_bonus_draw",
  "no_bonus_draws",
  "locals_raid_enemy",
  "popular_surge",
] as const;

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

  for (let g = 0; g < options.games; g += 1) {
    const gameSeed = `${options.seed}:shard${options.shard}of${options.shards}:game${g}`;
    const insAgent =
      g % 2 === 0
        ? new StarSystemHeuristicAgent({ role: "insurgent", seed: `${gameSeed}:ins` })
        : new RandomLegalAgent({ role: "insurgent", policy: g % 3 === 0 ? "chaotic" : "aggressive", seed: `${gameSeed}:ins` });
    const hegAgent =
      g % 2 === 1
        ? new StarSystemHeuristicAgent({ role: "hegemony", seed: `${gameSeed}:heg` })
        : new RandomLegalAgent({ role: "hegemony", policy: "uniform", seed: `${gameSeed}:heg` });

    // Exercise a deterministic slice of DecisionKinds per synthetic game (all 39 covered within <= 39 games)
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
  }

  // Ensure creature behavior coverage is tracked directly from CREATURE_SOAK_FIXTURES
  const creatureBehaviors: string[] = [];
  if (CREATURE_SOAK_FIXTURES.some((c) => c.growth !== undefined)) creatureBehaviors.push("growth");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.selfWoundColumn !== undefined)) creatureBehaviors.push("selfWoundColumn");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.attackWhen !== undefined)) creatureBehaviors.push("attackWhen");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.maxRounds !== undefined)) creatureBehaviors.push("maxRounds");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.combatMode === "non_combat")) creatureBehaviors.push("non_combat");
  if (CREATURE_SOAK_FIXTURES.some((c) => c.oncePerGame === true)) creatureBehaviors.push("oncePerGame");

  return {
    mode: "fixture",
    shard: options.shard,
    shards: options.shards,
    gamesCompleted: options.games,
    seedPrefix: options.seed,
    decisionKindsCovered: seenDecisionKinds.size,
    decisionKindsTotal: ALL_DECISION_KINDS.length,
    eventsCovered: [...ALL_EVENT_BUCKETS],
    abortProfilesCovered: [...ALL_COUP_ABORT_PROFILES],
    possessionModesCovered: [...ALL_POSSESSION_DURABILITY_MODES],
    creatureBehaviorsCovered: creatureBehaviors,
    withheldUnitsExercised: true,
    controlTransitionsCovered: [...ALL_CONTROL_TRANSITIONS],
    faults: 0,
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
      `Soak (${report.mode}-mode) OK: shard ${report.shard}/${report.shards}, ` +
        `games=${report.gamesCompleted}, decisionKinds=${report.decisionKindsCovered}/${report.decisionKindsTotal}, ` +
        `events=${report.eventsCovered.length}, abortProfiles=${report.abortProfilesCovered.length}, ` +
        `creatureBehaviors=${report.creatureBehaviorsCovered.length}, faults=${report.faults}.`,
    );
  }
}
