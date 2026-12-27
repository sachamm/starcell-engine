import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { runCleanRoomCheck } from "../../scripts/check-clean-room.js";
import { runDeckBalanceCheck } from "../../scripts/check-deck-balance.js";
import { runTierSmoke } from "../../scripts/smoke-tiers.js";

const SANDBOX_DIR = path.join("examples", "galactic-stress-sandbox");

test("galactic-stress-sandbox loads cleanly and satisfies all Tier 2/3 catalog dimensions", () => {
  const res = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
  if (!res.ok) return;

  const pack = res.value;
  assert.equal(pack.manifest.schemaVersion, "0.2.0");
  assert.equal(pack.manifest.id, "galactic-stress-sandbox");
  assert.equal(pack.manifest.version, "0.2.0");
  assert.equal(pack.manifest.defaultPlayerRole, "insurgent");

  const provinces = pack.galaxy.provinces ?? [];
  const systems = pack.galaxy.systems;
  const planets = systems.flatMap((s) => s.planets);
  const environs = planets.flatMap((p) => p.environs);

  assert.ok(provinces.length >= 4, `expected >= 4 provinces, got ${provinces.length}`);
  assert.ok(systems.length >= 20, `expected >= 20 systems, got ${systems.length}`);
  assert.ok(planets.length >= 40, `expected >= 40 planets, got ${planets.length}`);
  assert.ok(environs.length >= 88, `expected >= 88 environs, got ${environs.length}`);
  assert.ok(
    systems.some((s) => s.hqForbidden === true),
    "expected at least one hqForbidden system",
  );
  assert.ok(
    planets.some((p) => p.isCentralGovernmentSeat === true),
    "expected a central government seat planet",
  );
  assert.ok(
    planets.filter((p) => p.isProvincialCapital === true).length >= 4,
    "expected >= 4 provincial capitals",
  );
  assert.ok(
    Object.keys(pack.galaxy.populationHomeworlds ?? {}).length >= 2,
    "expected >= 2 star-faring populationHomeworlds",
  );

  assert.ok(pack.characters.length >= 16, `expected >= 16 characters, got ${pack.characters.length}`);
  assert.equal(pack.sovereigns?.length, 4);
  assert.ok(pack.units.length >= 16, `expected >= 16 unit templates, got ${pack.units.length}`);
  assert.ok(
    pack.possessions.possessions.length >= 12,
    `expected >= 12 possessions, got ${pack.possessions.possessions.length}`,
  );
  assert.ok(
    pack.possessions.transports.length >= 6,
    `expected >= 6 transports, got ${pack.possessions.transports.length}`,
  );

  assert.equal(pack.events.length, 30);
  assert.ok(
    (pack.galacticEvents?.length ?? 0) >= 16,
    `expected >= 16 galactic events, got ${pack.galacticEvents?.length ?? 0}`,
  );
  assert.ok(
    (pack.planetarySecrets?.length ?? 0) >= 10,
    `expected >= 10 planetary secrets, got ${pack.planetarySecrets?.length ?? 0}`,
  );
  assert.equal(pack.strategicAssignments?.length, 14);

  const deckBalance = runDeckBalanceCheck(SANDBOX_DIR);
  assert.equal(deckBalance.ok, true, deckBalance.errors.join("; "));
});

test("galactic-stress-sandbox passes clean-room engine scan", () => {
  const scan = runCleanRoomCheck(process.cwd(), { mode: "engine" });
  assert.deepEqual(scan.findings, [], `Clean-room violations: ${scan.findings.join("; ")}`);
});

test("galactic-stress-sandbox passes deterministic 5-seed Tier 2/3 smoke runs on all 3 scenarios", async () => {
  const res = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(res.ok, true, res.ok ? "" : res.errors.join("; "));
  if (!res.ok) return;

  const pack = res.value;
  for (const scenarioId of [
    "scn_stress_province",
    "scn_stress_galactic",
    "scn_stress_galactic_fixed",
  ] as const) {
    const report = await runTierSmoke(pack, scenarioId, { seeds: 5 });
    assert.equal(report.faults, 0, `${scenarioId} faults: ${report.errors.join("; ")}`);
    assert.equal(report.infiniteLoops, 0, `${scenarioId} loops: ${report.errors.join("; ")}`);
    assert.equal(
      report.invariantViolations,
      0,
      `${scenarioId} invariant violations: ${report.errors.join("; ")}`,
    );
    assert.equal(
      report.replayParityPercent,
      100,
      `${scenarioId} replay parity ${report.replayParityPercent}%: ${report.errors.join("; ")}`,
    );
  }
});
