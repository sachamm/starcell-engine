import assert from "node:assert/strict";
import test from "node:test";
import { canonicalStringify } from "../../engine/core/canonical.js";
import { ALL_DECISION_KINDS } from "../../engine/core/decisions.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES, FakeGameClient } from "../fixtures/observed/index.js";
import { CREATURE_SOAK_FIXTURES } from "../support/index.js";

test("Property: every DecisionKind fixture produces valid canonical JSON and respects viewer role scoping", () => {
  for (const kind of ALL_DECISION_KINDS) {
    const fixture = DECISION_FIXTURES[kind];
    assert.equal(fixture.kind, kind);
    assert.equal(fixture.observed.viewerRole, fixture.role);
    assert.equal(fixture.prompt.role, fixture.role);
    assert.ok(canonicalStringify(fixture.observed).length > 20);

    // No opponent prompts leaked into visiblePrompts
    for (const p of fixture.observed.visiblePrompts ?? []) {
      assert.equal(p.role, fixture.role);
    }
  }
});

test("Property: FakeGameClient preserves monotonic viewRevisions and rejects stale or wrong-role submissions", async () => {
  const fixture = DECISION_FIXTURES["ops.move"];
  const client = new FakeGameClient("insurgent", fixture.observed, createSyntheticPublicCatalog());

  const v0 = await client.getView();
  assert.equal(v0.view.revision, 1);

  const badRole = await client.submit({
    expectedView: { role: "hegemony" as "insurgent", revision: v0.view.revision },
    promptId: fixture.prompt.promptId,
    action: { kind: "ops.move", payload: {} },
  });
  assert.equal(badRole.ok, false);
  if (!badRole.ok) {
    assert.equal(badRole.code, "UNEXPECTED_ROLE");
  }

  const badRev = await client.submit({
    expectedView: { role: "insurgent", revision: 999 },
    promptId: fixture.prompt.promptId,
    action: { kind: "ops.move", payload: {} },
  });
  assert.equal(badRev.ok, false);
  if (!badRev.ok) {
    assert.equal(badRev.code, "STALE_REVISION");
  }

  const ok = await client.submit({
    expectedView: v0.view,
    promptId: fixture.prompt.promptId,
    action: { kind: "ops.move", payload: { destinationEnvironId: "env_01" } },
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.view.revision, v0.view.revision + 1);
  }
});

test("Property: CreatureDef soak fixtures cover all advanced declarative creature behaviors", () => {
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.growth !== undefined));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.selfWoundColumn !== undefined));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.attackWhen !== undefined));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.maxRounds !== undefined));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.combatMode === "non_combat" && c.combat === 0 && c.endurance === 1));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.oncePerGame === true));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.attackStat === "intelligence"));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.target === "transport"));
  assert.ok(CREATURE_SOAK_FIXTURES.some((c) => c.target === "seize_random_one"));
});
