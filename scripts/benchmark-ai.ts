import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  RandomLegalAgent,
  StarSystemHeuristicAgent,
  type StarSystemAgent,
} from "../engine/ai/index.js";
import type { CampaignPack } from "../engine/core/campaign.js";
import type { SeatClient } from "../engine/core/client.js";
import type { Role, ScenarioId } from "../engine/core/ids.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import { createStarSystemSession } from "../engine/rules/star-system.js";

export interface BenchmarkCliOptions {
  readonly games: number;
  readonly seed: string;
  readonly scenario: "both" | ScenarioId;
  readonly json: boolean;
  /**
   * When true, exit non-zero if either side fails the paired-seed strength gate
   * (`heuristicWinRate >= 80%`, `improvementPp >= +25pp`, and 0 incomplete games).
   * Defaults to false (informational reporting mode).
   */
  readonly enforce?: boolean;
}

export interface IncompleteMatchRecord {
  readonly seed: string;
  readonly reason: string;
}

export interface PairingStats {
  readonly pairing: string;
  readonly games: number;
  readonly completedGames: number;
  readonly insurgentWins: number;
  readonly hegemonyWins: number;
  readonly drawsOrIncomplete: number;
  readonly incompleteRecords: readonly IncompleteMatchRecord[];
  readonly instantVictoryWins: number;
  readonly turnLimitWins: number;
  readonly insurgentWinRate: number;
  readonly hegemonyWinRate: number;
  readonly avgInsurgentVp: number;
}

export interface SideBenchmarkSummary {
  readonly role: Role;
  readonly games: number;
  readonly heuristicWins: number;
  readonly randomBaselineWins: number;
  readonly incompletePairedGames: number;
  readonly heuristicWinRate: number;
  readonly randomBaselineWinRate: number;
  readonly improvementPp: number;
  readonly meetsWinRateTarget: boolean;
  readonly meetsImprovementTarget: boolean;
  readonly meetsStrengthGate: boolean;
}

export interface AiBenchmarkReport {
  readonly gamesPerPairing: number;
  readonly seedPrefix: string;
  readonly scenarioFilter: string;
  readonly elapsedMs: number;
  readonly pairings: {
    readonly randomVsRandom: PairingStats;
    readonly heuristicInsurgentVsRandomHegemony: PairingStats;
    readonly randomInsurgentVsHeuristicHegemony: PairingStats;
  };
  readonly sides: {
    readonly insurgent: SideBenchmarkSummary;
    readonly hegemony: SideBenchmarkSummary;
  };
}

const DEFAULT_VALID_SCENARIO_IDS: readonly ScenarioId[] = ["scn_spark", "scn_flashpoint"];

function parseStrictPositiveInt(raw: string, flagName: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new RangeError(`${flagName} must be a canonical positive base-10 integer (got "${raw}").`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RangeError(`${flagName} must be a safe positive integer (got "${raw}").`);
  }
  return parsed;
}

export function parseBenchmarkArgs(
  argv: readonly string[],
  validScenarioIds: readonly ScenarioId[] = DEFAULT_VALID_SCENARIO_IDS,
): BenchmarkCliOptions {
  let games = 200;
  let seed = "1";
  let scenario: "both" | ScenarioId = "both";
  let json = false;
  let enforce = false;

  const validScenarioSet = new Set<string>(["both", ...validScenarioIds]);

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
      games = parseStrictPositiveInt(requireFlagValue(i, "--games"), "--games");
      i += 1;
    } else if (arg === "--seed") {
      seed = requireFlagValue(i, "--seed", true);
      i += 1;
    } else if (arg === "--scenario") {
      const value = requireFlagValue(i, "--scenario");
      if (!validScenarioSet.has(value)) {
        throw new RangeError(
          `Unknown --scenario "${value}" (expected "both" or one of: ${validScenarioIds.join(", ")}).`,
        );
      }
      scenario = value;
      i += 1;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--enforce") {
      enforce = true;
    } else {
      throw new RangeError(`Unknown argument "${arg}".`);
    }
  }

  return { games, seed, scenario, json, enforce };
}

interface SingleMatchOutcome {
  readonly winner: Role | null;
  readonly reason: "instant_victory" | "turn_limit_vp" | "concession" | "incomplete";
  readonly insurgentVp: number;
  readonly failureDetail?: string;
}

async function playHeadlessMatch(
  campaign: CampaignPack,
  scenarioId: ScenarioId,
  gameSeed: string,
  insAgent: StarSystemAgent,
  hegAgent: StarSystemAgent,
): Promise<SingleMatchOutcome> {
  const session = createStarSystemSession(campaign, scenarioId, gameSeed);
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

  while (decisions < maxDecisions) {
    const snap = session.host.getStateSnapshot();
    if (snap.board?.outcome !== null && snap.board?.outcome !== undefined) {
      return {
        winner: snap.board.outcome.winner,
        reason: snap.board.outcome.reason,
        insurgentVp: snap.board.outcome.insurgentVp,
      };
    }

    const win = snap.activeDecisionWindow;
    if (win === null || win === undefined) {
      return {
        winner: null,
        reason: "incomplete",
        insurgentVp: 0,
        failureDetail: `stalled without DecisionWindow at turn=${snap.turn}, phase=${snap.phase}`,
      };
    }

    const activeRoles: Role[] =
      win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);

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
        return {
          winner: null,
          reason: "incomplete",
          insurgentVp: 0,
          failureDetail: `submit failed role=${role} kind=${prompt.kind}: ${res.code}: ${res.message}`,
        };
      }
      if ("awaitingPeer" in res) throw new Error("Expected a resolved local submission.");
      decisions += 1;
    }
  }

  return {
    winner: null,
    reason: "incomplete",
    insurgentVp: 0,
    failureDetail: `exceeded maxDecisions=${maxDecisions}`,
  };
}

export function computeSideBenchmarkSummary(
  role: Role,
  heuristicPairing: PairingStats,
  baselinePairing: PairingStats,
): SideBenchmarkSummary {
  const heuristicWins =
    role === "insurgent" ? heuristicPairing.insurgentWins : heuristicPairing.hegemonyWins;
  const randomBaselineWins =
    role === "insurgent" ? baselinePairing.insurgentWins : baselinePairing.hegemonyWins;
  const heuristicWinRate =
    role === "insurgent" ? heuristicPairing.insurgentWinRate : heuristicPairing.hegemonyWinRate;
  const randomBaselineWinRate =
    role === "insurgent" ? baselinePairing.insurgentWinRate : baselinePairing.hegemonyWinRate;
  const improvementPp = (heuristicWinRate - randomBaselineWinRate) * 100;
  const incompletePairedGames =
    heuristicPairing.drawsOrIncomplete + baselinePairing.drawsOrIncomplete;
  const allComplete = incompletePairedGames === 0;
  const meetsWinRateTarget = allComplete && heuristicWinRate >= 0.8;
  const meetsImprovementTarget = allComplete && improvementPp >= 25;

  return {
    role,
    games: heuristicPairing.games,
    heuristicWins,
    randomBaselineWins,
    incompletePairedGames,
    heuristicWinRate,
    randomBaselineWinRate,
    improvementPp,
    meetsWinRateTarget,
    meetsImprovementTarget,
    meetsStrengthGate: meetsWinRateTarget && meetsImprovementTarget,
  };
}

async function runPairing(
  campaign: CampaignPack,
  pairingName: string,
  options: BenchmarkCliOptions,
  insPolicy: "heuristic" | "random",
  hegPolicy: "heuristic" | "random",
): Promise<PairingStats> {
  const scenarios: readonly ScenarioId[] =
    options.scenario === "both" ? ["scn_spark", "scn_flashpoint"] : [options.scenario];

  let insurgentWins = 0;
  let hegemonyWins = 0;
  let drawsOrIncomplete = 0;
  const incompleteRecords: IncompleteMatchRecord[] = [];
  let instantVictoryWins = 0;
  let turnLimitWins = 0;
  let totalVp = 0;
  let completedGames = 0;

  for (let i = 0; i < options.games; i += 1) {
    const scenarioId = scenarios[i % scenarios.length]!;
    const gameSeed = `bench:${options.seed}:pair:${i}:${scenarioId}`;
    const insSeed = `${gameSeed}:ins`;
    const hegSeed = `${gameSeed}:heg`;

    const insAgent: StarSystemAgent =
      insPolicy === "heuristic"
        ? new StarSystemHeuristicAgent({ role: "insurgent", seed: insSeed, freezeInputs: false })
        : new RandomLegalAgent({ role: "insurgent", policy: "uniform", seed: insSeed, freezeInputs: false });
    const hegAgent: StarSystemAgent =
      hegPolicy === "heuristic"
        ? new StarSystemHeuristicAgent({ role: "hegemony", seed: hegSeed, freezeInputs: false })
        : new RandomLegalAgent({ role: "hegemony", policy: "uniform", seed: hegSeed, freezeInputs: false });

    const outcome = await playHeadlessMatch(campaign, scenarioId, gameSeed, insAgent, hegAgent);
    if (outcome.winner === "insurgent") {
      insurgentWins += 1;
      completedGames += 1;
      totalVp += outcome.insurgentVp;
    } else if (outcome.winner === "hegemony") {
      hegemonyWins += 1;
      completedGames += 1;
      totalVp += outcome.insurgentVp;
    } else {
      drawsOrIncomplete += 1;
      if (incompleteRecords.length < 10) {
        incompleteRecords.push({
          seed: gameSeed,
          reason: outcome.failureDetail ?? "incomplete",
        });
      }
    }

    if (outcome.reason === "instant_victory") {
      instantVictoryWins += 1;
    } else if (outcome.reason === "turn_limit_vp") {
      turnLimitWins += 1;
    }
  }

  return {
    pairing: pairingName,
    games: options.games,
    completedGames,
    insurgentWins,
    hegemonyWins,
    drawsOrIncomplete,
    incompleteRecords,
    instantVictoryWins,
    turnLimitWins,
    insurgentWinRate: insurgentWins / options.games,
    hegemonyWinRate: hegemonyWins / options.games,
    avgInsurgentVp: completedGames > 0 ? totalVp / completedGames : 0,
  };
}

export async function runAiBenchmark(
  options: BenchmarkCliOptions,
  sandboxDir = path.resolve(process.cwd(), "examples/minimal-sandbox"),
): Promise<AiBenchmarkReport> {
  const startedAt = Date.now();
  const loaded = loadCampaignPackFromDir(sandboxDir);
  if (!loaded.ok) {
    throw new Error(`Failed to load minimal-sandbox: ${loaded.errors.join("; ")}`);
  }
  const campaign = loaded.value;

  if (options.scenario !== "both") {
    const knownScenarioIds = new Set(campaign.scenarios.map((s) => s.id));
    if (!knownScenarioIds.has(options.scenario)) {
      throw new RangeError(
        `Unknown scenario "${options.scenario}" in campaign "${campaign.manifest.id}" (available: ${[...knownScenarioIds].sort().join(", ")}).`,
      );
    }
  }

  const randomVsRandom = await runPairing(
    campaign,
    "Random Insurgent vs Random Hegemony",
    options,
    "random",
    "random",
  );
  const heuristicInsurgentVsRandomHegemony = await runPairing(
    campaign,
    "Heuristic Insurgent vs Random Hegemony",
    options,
    "heuristic",
    "random",
  );
  const randomInsurgentVsHeuristicHegemony = await runPairing(
    campaign,
    "Random Insurgent vs Heuristic Hegemony",
    options,
    "random",
    "heuristic",
  );

  return {
    gamesPerPairing: options.games,
    seedPrefix: options.seed,
    scenarioFilter: options.scenario,
    elapsedMs: Date.now() - startedAt,
    pairings: {
      randomVsRandom,
      heuristicInsurgentVsRandomHegemony,
      randomInsurgentVsHeuristicHegemony,
    },
    sides: {
      insurgent: computeSideBenchmarkSummary(
        "insurgent",
        heuristicInsurgentVsRandomHegemony,
        randomVsRandom,
      ),
      hegemony: computeSideBenchmarkSummary(
        "hegemony",
        randomInsurgentVsHeuristicHegemony,
        randomVsRandom,
      ),
    },
  };
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtPp(pp: number): string {
  return `${pp >= 0 ? "+" : ""}${pp.toFixed(1)}pp`;
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let opts: BenchmarkCliOptions;
  try {
    opts = parseBenchmarkArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Invalid arguments: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const report = await runAiBenchmark(opts);
  const gatesPassed =
    report.sides.insurgent.meetsStrengthGate && report.sides.hegemony.meetsStrengthGate;

  if (opts.json) {
    console.log(JSON.stringify({ ...report, enforced: opts.enforce === true, gatesPassed }, null, 2));
  } else {
    console.log(
      `Star System AI Paired-Seed Benchmark (${report.gamesPerPairing} games/pairing, scenario=${report.scenarioFilter}, seed=${report.seedPrefix}, mode=${opts.enforce === true ? "enforce" : "informational"}, ${report.elapsedMs}ms):`,
    );
    for (const p of [
      report.pairings.randomVsRandom,
      report.pairings.heuristicInsurgentVsRandomHegemony,
      report.pairings.randomInsurgentVsHeuristicHegemony,
    ]) {
      console.log(
        `  - ${p.pairing}: Insurgent ${p.insurgentWins}/${p.games} (${fmtPct(p.insurgentWinRate)}), ` +
          `Hegemony ${p.hegemonyWins}/${p.games} (${fmtPct(p.hegemonyWinRate)}), ` +
          `draws/incomplete=${p.drawsOrIncomplete}, instant=${p.instantVictoryWins}, turnLimit=${p.turnLimitWins}, ` +
          `avgInsVP=${p.avgInsurgentVp.toFixed(2)}`,
      );
    }
    for (const side of [report.sides.insurgent, report.sides.hegemony]) {
      console.log(
        `  - ${side.role.toUpperCase()} gate check: heuristic=${fmtPct(side.heuristicWinRate)} ` +
          `(baseline=${fmtPct(side.randomBaselineWinRate)}, delta=${fmtPp(side.improvementPp)}) ` +
          `[>=80%: ${side.meetsWinRateTarget ? "PASS" : "MISS"}, >=+25pp: ${side.meetsImprovementTarget ? "PASS" : "MISS"}]`,
      );
    }
  }

  if (opts.enforce === true && !gatesPassed) {
    console.error(
      "AI strength gate FAILED under --enforce (requires >=80% heuristic win rate, >=+25pp over random baseline, and 0 incomplete matches for both sides).",
    );
    process.exit(1);
  }
}
