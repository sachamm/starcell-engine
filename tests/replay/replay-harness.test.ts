import assert from "node:assert/strict";
import test from "node:test";
import { StarSystemHeuristicAgent } from "../../engine/ai/index.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES, FakeGameClient } from "../fixtures/observed/index.js";

test("Replay harness: identical seed + action submission produces byte-identical canonical state and events", async () => {
  const catalog = createSyntheticPublicCatalog();
  const fixture = DECISION_FIXTURES["missions.assign"];

  async function runSingleSession(seed: string) {
    const client = new FakeGameClient("insurgent", fixture.observed, catalog);
    const agent = new StarSystemHeuristicAgent({ role: "insurgent", seed });
    const view = await client.getView();
    const prompt = view.observed.visiblePrompts?.[0];
    assert.ok(prompt !== undefined);

    const action = agent.selectDecision({
      observed: view.observed,
      prompt,
      legal: {
        mode: "enumerated",
        actions: [
          { kind: "missions.assign", payload: { pass: true } },
          { kind: "missions.assign", payload: { missionCode: "D", environId: "env_01" } },
        ],
      },
      catalog: view.catalog,
    });

    const submitted = await client.submit({
      expectedView: view.view,
      promptId: prompt.promptId,
      action,
    });
    assert.equal(submitted.ok, true);

    const events = await client.getEvents(0);
    return {
      finalView: await client.getView(),
      events,
      memory: agent.snapshotMemory(),
    };
  }

  const runA = await runSingleSession("replay-seed-42");
  const runB = await runSingleSession("replay-seed-42");

  assert.equal(canonicalStringify(runA), canonicalStringify(runB));
});

test("Replay harness: undo preserves monotonic viewRevision and restores prompt cleanly", async () => {
  const fixture = DECISION_FIXTURES["turn.heal"];
  const client = new FakeGameClient("insurgent", fixture.observed, createSyntheticPublicCatalog());

  const before = await client.getView();
  const submitted = await client.submit({
    expectedView: before.view,
    promptId: fixture.prompt.promptId,
    action: { kind: "turn.heal", payload: { heal: true } },
  });
  assert.equal(submitted.ok, true);
  if (!submitted.ok) {
    return;
  }
  assert.equal(submitted.view.revision, 2);

  const undoStatus = await client.getUndoStatus();
  assert.equal(undoStatus.available, true);

  const undone = await client.undo(submitted.view);
  assert.equal(undone.ok, true);
  if (!undone.ok) {
    return;
  }
  // Revision stays strictly monotonic even after undo (1 -> 2 -> 3)
  assert.equal(undone.view.revision, 3);
  assert.equal(undone.observed.visiblePrompts?.length, 1);
  assert.equal(undone.observed.visiblePrompts?.[0]?.kind, "turn.heal");
});
