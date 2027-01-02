import assert from "node:assert/strict";
import test from "node:test";
import type { PublicCatalog, VisiblePrompt } from "../../engine/core/client.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { legalForProvince } from "../../engine/rules/legal/province.js";
import { deployBatch } from "../../engine/rules/province/economy.js";
import type { ProvinceBoard } from "../../engine/rules/province/types.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { autoPersonalOffMapManifest, extractDeploymentRoster } from "../../engine/ui/view-model/deployment.js";
import { createWorkerProbeTracker, isWorkerProbeReady } from "../../scripts/smoke-desktop-csp.js";

const pack = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(pack.ok);
const base = pack.value;
const { observed, catalog } = await createStarSystemSession(pack.value, "scn_spark", "deployment").insurgentClient.getView();
const role = "insurgent";
const planet = observed.planets![0]!;
const province: PublicCatalog = {
  ...catalog,
  ruleset: { ...catalog.ruleset, tier: "province" },
  provinceSetup: {
    recurringFpSchedule: { mode: "controlled_planet_fp_sum" },
    insurgentStartsOffMap: false,
    insurgentZeroControlledStartPolicy: "designated_planets",
    startingInsurgentDeploymentPlanetIds: [planet.id],
  },
  characters: ["pilot", "grounded", "rider", "extra"].map(id => ({
    ...catalog.characters[0]!, id, role, navigation: 1,
  })),
  transports: ["pilot", "grounded"].map(ownerOperativeId => ({
    id: ownerOperativeId + "_ship", name: "Transport", ownerOperativeId, passengers: 2, maneuver: 1, role,
  })),
};
const prompt: VisiblePrompt = { role, kind: "province.deployReinforcements", promptId: "deploy",
  context: { queuedReinforcementCount: 0 } };

test("personal manifest assigns navigating owners, excludes damaged ships and fills available seats", () => {
  const operatives = province.characters.map(({ id }) => ({
    id, role, transportId: id === "pilot" || id === "grounded" ? id + "_ship" : null,
    transportDamaged: id === "grounded", disabledThisPhase: false, ownedPossessionIds: [],
  }));
  const roster = { operativeIds: operatives.map(o => o.id), transportIds: province.transports.map(t => t.id), operatives };
  const view = { ...observed, pendingOffMapRoster: { insurgent: roster }, pendingOffMapEntryByRole: { insurgent: roster } };
  const manifest = autoPersonalOffMapManifest(view, province);
  assert.ok(manifest);
  assert.deepEqual(manifest.personalEntryOrders, [{ transportId: "pilot_ship", pilotId: "pilot", passengerIds: ["rider"] }]);
  const legal = legalForProvince(view, prompt, province);
  assert.equal(legal.mode, "composed");
  const action = legal.builder.build(manifest);
  assert.ok(action);
  const board = {
    province: { clock: { activeRole: role }, economy: {}, pendingOffMapEntryByRole: view.pendingOffMapEntryByRole },
    operatives: Object.fromEntries(operatives.map(o => [o.id, o])),
    transports: Object.fromEntries(province.transports.map(t => [t.id, {
      ownerOperativeId: t.ownerOperativeId, damaged: t.ownerOperativeId === "grounded",
    }])),
    possessions: {},
  } as unknown as ProvinceBoard;
  const result = deployBatch(board, {
    campaign: { ...base, characters: province.characters, possessions: { possessions: [], transports: province.transports } },
    scenario: base.scenarios[0]!, config: province.ruleset, templates: new Map(),
  }, action);
  assert.deepEqual(result?.province.committedPersonalEntryOrders, manifest.personalEntryOrders);
});

test("ID-only setup roster resolves catalog owners before allocating passengers", () => {
  const roster = { operativeIds: ["rider", "pilot", "extra", "grounded"], transportIds: ["pilot_ship", "grounded_ship"] };
  const view = { ...observed, province: { pendingOffMapRoster: { insurgent: roster } } };
  const manifest = autoPersonalOffMapManifest(view, province);
  assert.ok(manifest);
  assert.deepEqual(manifest.personalEntryOrders.map(o => o.pilotId), ["pilot", "grounded"]);
  assert.deepEqual(manifest.personalEntryOrders.flatMap(o => o.passengerIds).sort(), ["extra", "rider"]);
});

test("designated setup planets override a stale space-entry prompt", () => {
  const view = { ...observed, phase: "setup_deployment", planets: [{ ...planet, controlState: "hegemony_controlled" as const }] };
  const roster = extractDeploymentRoster(view, { ...prompt,
    context: { entersFromSpace: true, controlledPlanetIds: [], eligibleEnvironIds: [] } }, province);
  assert.equal(roster.entersFromSpace, false);
  assert.deepEqual(roster.controlledPlanetIds, [planet.id]);
  assert.deepEqual(roster.eligibleEnvironIds, planet.environs.map(e => e.id).sort());
});

test("post-setup insurgent purchases enter from space even with controlled planets", () => {
  const view = { ...observed, phase: "active_purchase", planets: [{ ...planet, actualController: "insurgent" as const }] };
  const roster = extractDeploymentRoster(view, { ...prompt, context: { entersFromSpace: false } }, province);
  assert.equal(roster.entersFromSpace, true);
});

test("desktop probe requires the subsequent matching snapshot and rejects fallback", () => {
  const state = { errors: [] as string[], snapshotConfirmed: false };
  const tracker = createWorkerProbeTracker(state);
  tracker.received({ type: "ok", op: "init" });
  tracker.sent({ type: "decide", requestId: "1", observed: { tier: "province", campaignId: "test", scenarioId: "setup" } });
  tracker.received({ type: "decision", requestId: "1", result: { action: { type: "province.purchaseUnits" } } });
  tracker.sent({ type: "snapshot", requestId: "2" });
  assert.equal(isWorkerProbeReady(state), false);
  tracker.received({ type: "snapshot", requestId: "old" });
  assert.equal(isWorkerProbeReady(state), false);
  tracker.received({ type: "snapshot", requestId: "2" });
  assert.equal(isWorkerProbeReady(state), true);
  tracker.received({ type: "fallback" });
  assert.equal(state.errors.length, 1);
  assert.equal(isWorkerProbeReady(state), false);
});
