import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  aggregateArtifacts, allocateTierSeedPairs, assignMirrorShard, computePairedTost,
  computeWeightedBlendedTost, defaultConfig, deriveSeed, deriveSeedString, getShardPlan,
  studentTCdf, studentTQuantile, type Artifact,
} from "../../scripts/run-arena.js";

const close = (actual: number, expected: number, epsilon = 1e-9) =>
  assert(Math.abs(actual - expected) <= epsilon, actual + " != " + expected);

test("Student t tails, symmetry and quantiles including fractional degrees of freedom", () => {
  close(studentTCdf(0, 8), 0.5);
  close(studentTCdf(-1, 1), 0.25);
  close(studentTCdf(2.2281388519649385, 10), 0.975);
  close(studentTQuantile(0.95, 1), 6.31375151467504);
  close(studentTQuantile(0.05, 30), -1.69726088659);
  close(studentTCdf(studentTQuantile(0.975, 4.5), 4.5), 0.975);
});

test("paired difference TOST requires both strict one-sided bounds", () => {
  const noisy = Array.from({ length: 400 }, (_, i) => i % 2 ? 0.75 : 0.25);
  const good = computePairedTost(noisy);
  assert(good.passed);
  close(good.se, 0.25 / Math.sqrt(399));
  close(good.ci90[0], -good.ci90[1]);
  assert(!computePairedTost(noisy.slice(0, 6)).passed);
  assert(!computePairedTost(noisy.map(p => p + 0.1)).passed);
  for (const value of [0, 0.45, 0.5, 0.55, 1]) {
    const result = computePairedTost([value, value]);
    assert.equal(result.passed, value === 0.5);
    assert.equal(result.pValue, value === 0.5 ? 0 : 1);
    assert.deepEqual(result.ci90, [value - 0.5, value - 0.5]);
    assert(!JSON.stringify(result).includes("null"));
  }
});

test("blended inference uses weighted variance and effective degrees of freedom", () => {
  const tiers = [{ id: "a", weight: 0.25, pairScores: [0, 1] },
    { id: "b", weight: 0.75, pairScores: [0.5, 0.75, 1] }];
  const result = computeWeightedBlendedTost(tiers);
  const a = 0.25 ** 2 / 4, b = 0.75 ** 2 / 48;
  close(result.meanDifference, 0.75 * 0.25);
  close(result.se, Math.sqrt(a + b));
  close(result.df, (a + b) ** 2 / (a ** 2 + b ** 2 / 2));
  close(result.pooled.meanDifference, 0.15);
  assert.equal(result.perTier.length, 2);
  for (const p of [0.5, 1]) {
    const constant = computeWeightedBlendedTost(tiers.map(t => ({ ...t, pairScores: [p, p] })));
    assert.equal(constant.se, 0);
    assert.equal(constant.passed, p === 0.5);
    assert(!JSON.stringify(constant).includes("null"));
  }
});

const config = defaultConfig("pack", "scenario");
test("largest remainders allocated before sharding and every pair stays together", () => {
  assert.deepEqual(allocateTierSeedPairs(1300, config.difficultyPairings), [325, 455, 520]);
  assert.deepEqual(allocateTierSeedPairs(7, config.difficultyPairings), [2, 2, 3]);
  const plans = Array.from({ length: 12 }, (_, i) => getShardPlan(config, i + 1));
  const indices = new Set<number>();
  for (const p of plans.slice(0, 8)) {
    assert([162, 163].includes(p.fixtures.length));
    for (const f of p.fixtures) {
      assert.equal(assignMirrorShard(f.fixtureIndex), p.shardIndex);
      assert(!indices.has(f.fixtureIndex));
      indices.add(f.fixtureIndex);
    }
  }
  assert.equal(indices.size, 1300);
  assert.deepEqual(plans.slice(8).map(p => p.kind), ["ladder", "personality", "personality", "exploiter"]);
  assert.deepEqual(plans.slice(8).map(p => new Set(p.fixtures.map(f => f.id)).size), [3, 5, 4, 8]);
});

test("common host seeds and independent contestant/role streams", () => {
  const seed = deriveSeed("suite", "match", 0);
  assert.equal(seed, deriveSeed("suite", "match", 0));
  assert(seed >= 1 && seed <= 0xffffffff);
  const streams = ["a", "b"].flatMap(id => ["insurgent", "hegemony"].map(role =>
    deriveSeedString("suite", "agent", id, 0, role)));
  assert.equal(new Set([String(seed), ...streams]).size, 5);
});

function synthetic(): Artifact[] {
  return Array.from({ length: 12 }, (_, i) => {
    const { shardIndex, kind, fixtures } = getShardPlan(config, i + 1);
    return { config, shardIndex, kind, suiteSeed: "suite", pairs: fixtures.map(({ id, fixtureIndex, scenarioId, a, b }) => {
      function game(ins: string, heg: string, score: number) {
        return { matchSeed: deriveSeed("suite", "match", fixtureIndex), streams: [
          deriveSeedString("suite", "agent", ins, fixtureIndex, "insurgent"),
          deriveSeedString("suite", "agent", heg, fixtureIndex, "hegemony")],
          actionDigest: ins, turns: 8, score, missions: { ["insurgent/" + fixtureIndex % 10]: 1 },
          illegalActions: 0, rawAgentFaults: 0, engineFaults: 0, failure: "" };
      }
      const win = kind === "exploiter" ? 0 : 1;
      return { id, fixtureIndex, scenarioId, coincidentalTrajectory: false,
        games: [game(a.id, b.id, win), game(b.id, a.id, 1 - win)] };
    }) };
  });
}

test("aggregate requires exact fixture and tier coverage and gates auxiliary results", () => {
  const all = synthetic();
  const report = aggregateArtifacts(all);
  assert(report.passed);
  assert.deepEqual(report.tost.perTier.map(t => t.n), [325, 455, 520]);
  const pairs = all[0]!.pairs;
  const first = pairs.shift()!;
  assert.throws(() => aggregateArtifacts(all), /Missing fixtureIndex/);
  pairs.unshift(first, first);
  assert.throws(() => aggregateArtifacts(all), /Duplicate fixtureIndex/);
  pairs.shift();
  pairs[0] = { ...first, id: "mirror_expert" };
  assert.throws(() => aggregateArtifacts(all), /Tier count/);
  pairs[0] = first;
  assert.throws(() => aggregateArtifacts(all.slice(0, 11)), /Missing shard/);
  for (const p of all[11]!.pairs) p.games[0].score = 1;
  assert(!aggregateArtifacts(all).passed);
});

const cli = (...args: string[]) => spawnSync(process.execPath, ["dist/scripts/run-arena.js", ...args, "--json"],
  { encoding: "utf8", maxBuffer: 8_000_000 });

test("aggregate JSON directory CLI", t => {
  const dir = mkdtempSync(join(tmpdir(), "arena-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const a of synthetic()) writeFileSync(join(dir, a.shardIndex + ".json"), JSON.stringify(a));
  const result = cli("--aggregate", dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).passed, true);
});

test("live Province competence and mirror emit paired JSON artifacts", t => {
  const dir = mkdtempSync(join(tmpdir(), "arena-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const args of [["--mode", "competence"], ["--shard", "1/12"]]) {
    const path = join(dir, "report.json");
    const result = cli("--campaign", "examples/galactic-stress-sandbox", "--scenario", "scn_stress_province",
      "--paired-seeds", "2", "--out", path, ...args);
    assert(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report, JSON.parse(readFileSync(path, "utf8")));
    assert.equal(result.status, report.passed === false ? 1 : 0);
    assert.equal(report.rawAgentFaults, 0);
    assert.equal(report.illegalActions, 0);
    assert.equal(report.engineFaults, 0);
    assert.equal(report.matches, args[0] === "--mode" ? 12 : 2);
    for (const pair of report.pairs) {
      const [a, b] = pair.games;
      assert.equal(a.matchSeed, b.matchSeed);
      assert.equal(a.failure + b.failure, "");
      assert.equal(new Set([...a.streams, ...b.streams]).size, 4);
      assert(a.turns > 0 && b.turns > 0);
    }
  }
});
