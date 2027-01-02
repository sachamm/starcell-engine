import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import { createServer } from "vite";
import { ALL_DECISION_KINDS, type VisiblePrompt } from "../../engine/core/decisions.js";
import { createSyntheticPublicCatalog } from "../fixtures/observed/index.js";

// Load the real browser module with its virtual campaign imports and JSX transform.
const vite = await createServer({
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
after(async () => vite.close());
const app = await vite.ssrLoadModule("/app/App.tsx");
const { sceneForPhase } = await vite.ssrLoadModule("/app/audio.ts");
const source = readFileSync("engine/ui/app/App.tsx", "utf8");

test("adaptive audio follows Province activity and preserves the prior scene at checkpoints", () => {
  for (const phase of ["active_missions", "opposing_search", "active_search"])
    assert.equal(sceneForPhase(phase, "First Light"), "Night Signal");
  for (const phase of ["interplanetary_movement", "orbital_interception", "space_combat",
    "landing_and_surface_combat", "active_movement", "stationary_interception", "surface_movement_and_landings"])
    assert.equal(sceneForPhase(phase, "Night Signal"), "Outer Patrol");
  for (const phase of ["active_healing", "end_of_player_turn", "mid_turn_checkpoint",
    "end_of_turn_checkpoint", "control_checkpoint_recheck", "control_checkpoint_cleanup"])
    for (const previous of ["Night Signal", "Outer Patrol"]) assert.equal(sceneForPhase(phase, previous), previous);
  for (const phase of ["setup", "reinforcements_and_fp", undefined])
    assert.equal(sceneForPhase(phase, "Outer Patrol"), "First Light");
});

const prompt: VisiblePrompt = {
  role: "insurgent", promptId: "first", draftResumeKey: "parent", kind: "province.purchaseUnits",
  context: { availableKinds: ["province.purchaseUnits", "province.deployReinforcements"] },
};

test("hub focus respects offered kinds and isolates drafts across frames, sessions and tabs", () => {
  const { effectivePrompt, deploymentDraftKey: key } = app;
  assert.equal(effectivePrompt(null), null);
  assert.equal(effectivePrompt(prompt, "hq.sweep"), prompt);
  const focused = effectivePrompt(prompt, "province.deployReinforcements");
  assert.equal(focused.kind, "province.deployReinforcements");
  assert.equal(prompt.kind, "province.purchaseUnits");
  assert.equal(focused.promptId, prompt.promptId);
  assert.equal(key("a", focused), key("a", { ...focused, promptId: "rotated" }));
  assert.notEqual(key("a", focused), key("a", prompt));
  assert.notEqual(key("b", focused), key("a", focused));
  assert.notEqual(key("a", focused), key("a", { ...focused, draftResumeKey: "new" }));
  assert.notEqual(key("a", { ...prompt, draftResumeKey: undefined }),
    key("a", { ...prompt, draftResumeKey: undefined, promptId: "second" }));
});

test("assertive notifications retain FIFO order until acknowledged", () => {
  const { queueToast } = app;
  const info = { tone: "info", message: "Saved" };
  const warning = { tone: "warning", message: "Review" };
  const error = { tone: "error", message: "Failed" };
  let queue = queueToast([info], warning);
  queue = queueToast(queue, error);
  assert.deepEqual(queueToast(queue, info), [warning, error]);
  assert.deepEqual(queueToast(queue.slice(1), info), [error]);
  assert.deepEqual(queueToast([], info), [info]);
});

const observed = { viewerRole: "insurgent", planets: [], phase: "setup" };
const catalog = createSyntheticPublicCatalog();
const context = { observed, catalog, draft: {}, selectedItems: [], legal: null, locked: false };
test("all 27 Province orders route to their dedicated board, deployment tray or live rescue summary", () => {
  const groups = {
    ForceStoreBoard: ["province.purchaseUnits", "province.upgradePdb"],
    SpaceMovementBoard: ["space.move", "space.hyperjump", "space.recoverDrift", "space.reorganizeOrbit"],
    SpaceCombatStage: ["space.declareBattle", "space.nameLeader", "space.combatPosture",
      "space.allocateLosses", "space.fleetDetachAttack", "space.rakeFire"],
    TransitInterruptStage: ["space.interceptEntryExit", "space.interceptStationary"],
    CarrierManifestBoard: ["space.loadTransport", "space.unloadTransport", "space.transferCharacters"],
    LandingBlockadeBoard: ["landing.surfaceMove", "landing.blockadeSelect", "landing.determinedAssault"],
    RepairBoard: ["province.repairPossession", "province.summonSovereign"],
    HqSweepBoard: ["hq.setupSelect", "hq.initiateRelocation", "hq.sweep"],
    button: ["province.deployReinforcements"],
    summary: ["province.orbitalRescue"],
  };
  const expected = ALL_DECISION_KINDS.filter(k => /^(province|space|landing|hq)\./.test(k));
  assert.equal(expected.length, 27);
  assert.deepEqual(Object.values(groups).flat().sort(), expected.sort());
  let opened = false;
  for (const [name, kinds] of Object.entries(groups)) for (const kind of kinds) {
    const node = app["provinceBoardRenderer"]({ ...context, prompt: { ...prompt, kind } },
      observed, "", "", assert.fail, () => { opened = true; });
    if (name === "summary") assert.equal(node, null);
    else if (name === "button") {
      assert.equal(node.type, "button");
      node.props.onClick();
      assert.ok(opened);
    } else assert.equal(node.type.name, name, kind);
  }
  for (const widget of ["ProvinceMap", "OrbitBoxCard", "HqIntelPanel", "DeploymentPanel"])
    assert.ok(source.includes("<" + widget));
});

test("board submits only builder-approved drafts and honors the playback lock", () => {
  const submitted: unknown[] = [];
  const warnings: string[] = [];
  const builder = {
    describe: () => ({ options: [] }),
    build: (data: { purchases: { count: number }[] }) => data.purchases[0]?.count === 1 ? data : null,
  };
  for (const locked of [true, false]) {
    const board = app["provinceBoardRenderer"]({ ...context, prompt, locked, legal: { mode: "composed", builder },
      onSubmitAction: (action: unknown) => submitted.push(action) }, observed, "", "",
      (message: string) => warnings.push(message), assert.fail);
    for (const count of [1, 2]) board.props.onCommitPurchase({ templateId: "unit", count });
  }
  assert.equal(warnings.length, 1);
  assert.deepEqual(submitted, [{ role: "insurgent", source: "setup_fp", purchases: [{ unitTemplateId: "unit", count: 1 }] }]);
});

test("App avoids raw character tables and local victory arithmetic", () => {
  assert.doesNotMatch(source, /catalog\s*(?:\?\.)?\s*(?:\.characters|characters|\[["']characters["']\])/i);
  assert.doesNotMatch(source, /computeInsurgentVp/);
  assert.match(source, /queries\.explainVictory/);
});
