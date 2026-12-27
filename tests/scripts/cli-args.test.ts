import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseBenchmarkArgs } from "../../scripts/benchmark-ai.js";
import { parseLedgerArgs } from "../../scripts/check-compliance-ledger.js";
import {
  aggregateSoakShardReports,
  collectExecutedCreatureBehaviors,
  loadAndAggregateSoakDir,
  parseSoakArgs,
  runLiveSoak,
  type SoakCoverageReport,
} from "../../scripts/soak-star-system.js";
import { CREATURE_SOAK_FIXTURES } from "../support/creature-soak-fixtures.js";

function assertCliFails(
  scriptRel: string,
  args: readonly string[],
  expectedStderrFragment: string,
): void {
  const res = spawnSync(process.execPath, [path.resolve(scriptRel), ...args], {
    encoding: "utf8",
  });
  assert.equal(res.error, undefined, `Subprocess spawn failed: ${String(res.error)}`);
  assert.equal(
    res.status,
    1,
    `Expected ${scriptRel} ${args.join(" ")} to exit with status 1, got ${String(res.status)} (stderr=${res.stderr})`,
  );
  assert.ok(
    res.stderr.includes(expectedStderrFragment),
    `Expected stderr of ${scriptRel} to include "${expectedStderrFragment}", got: ${res.stderr}`,
  );
}

test("L-P2-12: parseSoakArgs rejects unknown flags, missing values, conflicting modes, and non-canonical/unsafe integers", () => {
  const validLive = parseSoakArgs([
    "--live-mode",
    "--games",
    "10",
    "--shard",
    "0",
    "--shards",
    "2",
    "--seed",
    "seed-1",
    "--out-json",
    "out/shard-0.json",
  ]);
  assert.equal(validLive.fixtureMode, false);
  assert.equal(validLive.games, 10);
  assert.equal(validLive.outJson, "out/shard-0.json");

  const validAgg = parseSoakArgs([
    "--aggregate",
    "soak-artifacts",
    "--expected-shards",
    "10",
    "--expected-games-per-shard",
    "100",
    "--out-json",
    "summary.json",
  ]);
  assert.equal(validAgg.aggregateDir, "soak-artifacts");
  assert.equal(validAgg.expectedShards, 10);
  assert.equal(validAgg.expectedGamesPerShard, 100);

  const invalidCases: readonly (readonly string[])[] = [
    ["--unknown-flag"],
    ["positional"],
    ["--games"],
    ["--games", "--json"],
    ["--shard"],
    ["--shards"],
    ["--seed"],
    ["--out-json"],
    ["--aggregate"],
    ["--fixture-mode", "--live-mode"],
    ["--aggregate", "dir", "--live-mode"],
    ["--aggregate", "dir", "--games", "10"],
    ["--expected-shards", "10"],
    ["--expected-games-per-shard", "10"],
    ["--games", "1e3"],
    ["--games", "1.5"],
    ["--games", "-5"],
    ["--games", "0"],
    ["--games", "01"],
    ["--games", "9007199254740992"],
    ["--shards", "1e2"],
    ["--shard", "-1"],
    ["--shard", "2", "--shards", "2"],
    ["--shard", "9007199254740992", "--shards", "10"],
  ];

  for (const args of invalidCases) {
    assert.throws(
      () => parseSoakArgs(args),
      RangeError,
      `Expected parseSoakArgs(${JSON.stringify(args)}) to throw RangeError`,
    );
  }
});

test("L-P2-12: parseBenchmarkArgs rejects unknown flags, missing values, non-canonical/unsafe integers, and unknown scenario IDs", () => {
  const valid = parseBenchmarkArgs([
    "--games",
    "50",
    "--seed",
    "bench-1",
    "--scenario",
    "scn_flashpoint",
    "--json",
    "--enforce",
  ]);
  assert.equal(valid.games, 50);
  assert.equal(valid.scenario, "scn_flashpoint");
  assert.equal(valid.enforce, true);

  const invalidCases: readonly (readonly string[])[] = [
    ["--unknown"],
    ["positional"],
    ["--games"],
    ["--games", "--enforce"],
    ["--seed"],
    ["--scenario"],
    ["--games", "1e3"],
    ["--games", "1.5"],
    ["--games", "-1"],
    ["--games", "0"],
    ["--games", "010"],
    ["--games", "9007199254740992"],
    ["--scenario", "scn_does_not_exist"],
  ];

  for (const args of invalidCases) {
    assert.throws(
      () => parseBenchmarkArgs(args),
      RangeError,
      `Expected parseBenchmarkArgs(${JSON.stringify(args)}) to throw RangeError`,
    );
  }
});

test("L-P2-12: parseLedgerArgs rejects unknown flags, missing values, and unexpected positional arguments", () => {
  assert.deepEqual(parseLedgerArgs(["--strict-engine"]), { strictEngineCoverage: true });
  assert.deepEqual(parseLedgerArgs(["--ledger-dir", "tests/compliance/ledger"]), {
    strictEngineCoverage: false,
    ledgerDirRel: "tests/compliance/ledger",
  });

  const invalidCases: readonly (readonly string[])[] = [
    ["--unknown"],
    ["--strict"],
    ["--ledger-dir"],
    ["--ledger-dir", "--strict-engine"],
    ["extra-positional"],
  ];
  for (const args of invalidCases) {
    assert.throws(
      () => parseLedgerArgs(args),
      RangeError,
      `Expected parseLedgerArgs(${JSON.stringify(args)}) to throw RangeError`,
    );
  }
});

test("L-P2-12: compiled CLI entrypoints exit non-zero on invalid flags, unsafe integers, conflicting modes, and unknown scenarios", () => {
  const cliCases: readonly [string, readonly string[], string][] = [
    ["dist/scripts/soak-star-system.js", ["--unknown"], "Unknown argument"],
    ["dist/scripts/soak-star-system.js", ["--fixture-mode", "--live-mode"], "Conflicting modes"],
    ["dist/scripts/soak-star-system.js", ["--games", "1e3"], "canonical non-negative base-10 integer"],
    ["dist/scripts/soak-star-system.js", ["--games", "9007199254740992"], "safe integer"],
    ["dist/scripts/soak-star-system.js", ["--games"], "Missing value"],
    ["dist/scripts/benchmark-ai.js", ["--unknown"], "Unknown argument"],
    ["dist/scripts/benchmark-ai.js", ["--games", "1.5"], "canonical positive base-10 integer"],
    ["dist/scripts/benchmark-ai.js", ["--scenario", "scn_unknown"], "Unknown --scenario"],
    ["dist/scripts/benchmark-ai.js", ["--seed"], "Missing value"],
    ["dist/scripts/check-compliance-ledger.js", ["--bogus-flag"], "Unknown argument"],
    ["dist/scripts/check-compliance-ledger.js", ["--ledger-dir"], "Missing value"],
  ];

  for (const [scriptRel, args, expectedMsg] of cliCases) {
    assertCliFails(scriptRel, args, expectedMsg);
  }
});

test("L-P2-9 & L-P2-10: soak reports honest coverage (no generic event kinds) and supports --out-json + shard aggregation", async (t) => {
  const report = await runLiveSoak({
    games: 4,
    shard: 0,
    shards: 1,
    seed: "honesty-test-v1",
    fixtureMode: false,
    json: false,
  });

  assert.equal(report.faults, 0);
  assert.equal(report.invariantViolations, 0);
  assert.equal(report.gamesCompleted, 4);

  // Generic event kinds MUST NOT pollute abortProfilesCovered, possessionModesCovered, or creatureBehaviorsExercised
  assert.equal(report.abortProfilesCovered.includes("mission.aborted"), false);
  for (const modeEntry of report.possessionModesCovered) {
    assert.equal(modeEntry.includes(":"), true, `Expected concrete possessionId:modeId pair, got "${modeEntry}"`);
    assert.equal(modeEntry.startsWith("possession."), false);
  }
  const allowedCreatureBehaviors = new Set([
    "growth",
    "selfWoundColumn",
    "attackWhen",
    "maxRounds",
    "non_combat",
    "oncePerGame",
  ]);
  for (const beh of report.creatureBehaviorsExercised) {
    assert.equal(
      allowedCreatureBehaviors.has(beh),
      true,
      `Unexpected generic event kind in creatureBehaviorsExercised: "${beh}"`,
    );
  }

  // CLI --out-json + --aggregate end-to-end across 2 shards
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-soak-agg-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const shardsDir = path.join(tmpDir, "shards");
  const shard0Path = path.join(shardsDir, "shard-0.json");
  const shard1Path = path.join(shardsDir, "shard-1.json");
  const summaryPath = path.join(tmpDir, "summary.json");

  execFileSync(
    process.execPath,
    [
      path.resolve("dist/scripts/soak-star-system.js"),
      "--fixture-mode",
      "--games",
      "5",
      "--shard",
      "0",
      "--shards",
      "2",
      "--seed",
      "agg-test",
      "--out-json",
      shard0Path,
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    process.execPath,
    [
      path.resolve("dist/scripts/soak-star-system.js"),
      "--fixture-mode",
      "--games",
      "5",
      "--shard",
      "1",
      "--shards",
      "2",
      "--seed",
      "agg-test",
      "--out-json",
      shard1Path,
    ],
    { stdio: "pipe" },
  );

  execFileSync(
    process.execPath,
    [
      path.resolve("dist/scripts/soak-star-system.js"),
      "--aggregate",
      shardsDir,
      "--expected-shards",
      "2",
      "--expected-games-per-shard",
      "5",
      "--out-json",
      summaryPath,
    ],
    { stdio: "pipe" },
  );

  const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as {
    ok: boolean;
    totalGamesCompleted: number;
    shardsPresent: number[];
    missingShards: number[];
  };
  assert.equal(summary.ok, true);
  assert.equal(summary.totalGamesCompleted, 10);
  assert.deepEqual(summary.shardsPresent, [0, 1]);
  assert.deepEqual(summary.missingShards, []);

  // Missing shard & duplicate shard detection in aggregateSoakShardReports
  const shard0 = JSON.parse(readFileSync(shard0Path, "utf8")) as SoakCoverageReport;
  const missingShardAgg = aggregateSoakShardReports([shard0], {
    expectedShards: 2,
    expectedGamesPerShard: 5,
  });
  assert.equal(missingShardAgg.ok, false);
  assert.deepEqual(missingShardAgg.missingShards, [1]);

  const dupShardAgg = aggregateSoakShardReports([shard0, shard0], {
    expectedShards: 2,
    expectedGamesPerShard: 5,
  });
  assert.equal(dupShardAgg.ok, false);
  assert.deepEqual(dupShardAgg.duplicateShards, [0]);

  const missingDirAgg = loadAndAggregateSoakDir(path.join(tmpDir, "does-not-exist"), {
    expectedShards: 2,
  });
  assert.equal(missingDirAgg.ok, false);

  // Pre-review P2-6: Repeated --aggregate dir --out-json dir/summary.json MUST NOT consume its own previous summary
  const inDirSummary = path.join(shardsDir, "summary.json");
  for (let run = 0; run < 2; run += 1) {
    execFileSync(
      process.execPath,
      [
        path.resolve("dist/scripts/soak-star-system.js"),
        "--aggregate",
        shardsDir,
        "--expected-shards",
        "2",
        "--expected-games-per-shard",
        "5",
        "--out-json",
        inDirSummary,
      ],
      { stdio: "pipe" },
    );
    const repeatSummary = JSON.parse(readFileSync(inDirSummary, "utf8")) as {
      ok: boolean;
      totalGamesCompleted: number;
    };
    assert.equal(repeatSummary.ok, true);
    assert.equal(repeatSummary.totalGamesCompleted, 10);
  }
});

test("Pre-review P2-3 & P2-4: per-encounter creature attribution rejects unrelated/unresolved combats, and malformed shard reports fail aggregation", (t) => {
  // 1. P2-3: Two encounters in the same game — encounter 1 resolves 2 rounds of cr_swarm_grower (growth fromRound=2),
  // encounter 2 for cr_armored_behemoth (attackWhen, maxRounds=3) ends with 0 resolved rounds -> MUST NOT be credited!
  const creaturesById = new Map(CREATURE_SOAK_FIXTURES.map((c) => [c.id, c]));
  const behaviors = collectExecutedCreatureBehaviors(
    [
      { frameId: "f_swarm", creatureId: "cr_swarm_grower", maxResolvedRound: 2 },
      { frameId: "f_behemoth", creatureId: "cr_armored_behemoth", maxResolvedRound: 0 },
    ],
    [],
    false,
    creaturesById,
  );
  assert.deepEqual(behaviors, ["growth"]);

  // Round 1 of cr_swarm_grower (fromRound=2) MUST NOT credit growth; round 2 of cr_armored_behemoth (maxRounds=3) MUST NOT credit maxRounds
  const partialBehaviors = collectExecutedCreatureBehaviors(
    [
      { frameId: "f_swarm_r1", creatureId: "cr_swarm_grower", maxResolvedRound: 1 },
      { frameId: "f_behemoth_r2", creatureId: "cr_armored_behemoth", maxResolvedRound: 2 },
    ],
    [],
    false,
    creaturesById,
  );
  assert.deepEqual(partialBehaviors, ["attackWhen"]);

  // 2. P2-4: Malformed shard report missing `faults` or `invariantViolations` MUST fail (never NaN -> ok: true)
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-soak-malformed-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(tmpDir, "bad-shard.json"),
    JSON.stringify({
      mode: "fixture",
      coverageStatus: "not_measured_fixture_mode",
      shard: 0,
      shards: 1,
      gamesCompleted: 5,
      scenarioCounts: {},
      matchupCounts: {},
      seedPrefix: "s",
      decisionKindsCovered: 1,
      decisionKindsTotal: 39,
      fullGameDecisionKinds: [],
      eventsCovered: [],
      abortProfilesCovered: [],
      possessionModesCovered: [],
      creatureBehaviorsExercised: [],
      fixtureCreatureBehaviorsDeclared: [],
      withheldUnitsExercised: null,
      controlTransitionsCovered: [],
      // faults and invariantViolations intentionally omitted!
      faultMessages: [],
      seededFixtureCoverage: null,
    }),
    "utf8",
  );
  const badAgg = loadAndAggregateSoakDir(tmpDir, { expectedShards: 1, expectedGamesPerShard: 5 });
  assert.equal(badAgg.ok, false);
  assert.ok(badAgg.errors.some((e) => e.includes("bad-shard.json") && e.includes('"faults"')));
  assert.ok(
    badAgg.errors.some((e) => e.includes("bad-shard.json") && e.includes('"invariantViolations"')),
  );
  assert.equal(Number.isNaN(badAgg.totalFaults), false);

  // 3. Round-2 pre-review P2s: excessive shard count cap, mixed seedPrefix rejection, and unknown DecisionKind rejection
  const makeValidShard = (overrides: Partial<SoakCoverageReport>): SoakCoverageReport => ({
    mode: "live",
    coverageStatus: "measured",
    shard: 0,
    shards: 2,
    gamesCompleted: 5,
    scenarioCounts: { scn_spark: 5 },
    matchupCounts: { heuristic_vs_heuristic: 5 },
    seedPrefix: "run-A",
    decisionKindsCovered: 1,
    decisionKindsTotal: 39,
    fullGameDecisionKinds: ["setup.placeForces"],
    eventsCovered: [],
    abortProfilesCovered: [],
    possessionModesCovered: [],
    creatureBehaviorsExercised: [],
    fixtureCreatureBehaviorsDeclared: [],
    withheldUnitsExercised: false,
    controlTransitionsCovered: [],
    invariantViolations: 0,
    faults: 0,
    faultMessages: [],
    seededFixtureCoverage: null,
    ...overrides,
  });

  // Excessive shards (1,000,000,000) fails cleanly without OOM
  const hugeShardAgg = aggregateSoakShardReports([makeValidShard({ shards: 1_000_000_000 })]);
  assert.equal(hugeShardAgg.ok, false);
  assert.ok(hugeShardAgg.errors.some((e) => e.includes("1024")));

  const hugeOptAgg = aggregateSoakShardReports(
    [makeValidShard({ shard: 0, shards: 1 })],
    { expectedShards: 1_000_000_000 },
  );
  assert.equal(hugeOptAgg.ok, false);
  assert.ok(hugeOptAgg.errors.some((e) => e.includes("1024")));

  // Mixed seedPrefix across shards fails aggregation
  const mixedSeedAgg = aggregateSoakShardReports(
    [
      makeValidShard({ shard: 0, shards: 2, seedPrefix: "run-A" }),
      makeValidShard({ shard: 1, shards: 2, seedPrefix: "run-B" }),
    ],
    { expectedShards: 2, expectedGamesPerShard: 5 },
  );
  assert.equal(mixedSeedAgg.ok, false);
  assert.equal(mixedSeedAgg.seedPrefix, null);
  assert.ok(mixedSeedAgg.errors.some((e) => e.includes("inconsistent seedPrefix")));

  // Unknown DecisionKind in fullGameDecisionKinds fails aggregation
  const badKindAgg = aggregateSoakShardReports(
    [
      makeValidShard({
        shard: 0,
        shards: 1,
        fullGameDecisionKinds: ["obsolete.decision" as unknown as "setup.placeForces"],
      }),
    ],
    { expectedShards: 1, expectedGamesPerShard: 5 },
  );
  assert.equal(badKindAgg.ok, false);
  assert.ok(badKindAgg.errors.some((e) => e.includes('unknown DecisionKind "obsolete.decision"')));
});

test("L-P2-11: benchmark-ai --enforce exits non-zero with diagnostic when strength gates fail", () => {
  assertCliFails(
    "dist/scripts/benchmark-ai.js",
    ["--games", "1", "--seed", "1", "--scenario", "scn_spark", "--enforce"],
    "AI strength gate FAILED under --enforce",
  );
});
