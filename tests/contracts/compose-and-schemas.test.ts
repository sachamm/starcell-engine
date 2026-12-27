import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import { ALL_DECISION_KINDS } from "../../engine/core/decisions.js";
import { ALL_FRAME_KINDS } from "../../engine/core/frames.js";
import { validateRollTablePartition } from "../../engine/loader/validate.js";
import { composeRulesKernel, RulesCompositionError } from "../../engine/rules/compose.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockPhaseDriver,
  createMockRuleContext,
} from "../fixtures/mock-kernels/index.js";
import { DECISION_FIXTURES, FakeGameClient } from "../fixtures/observed/index.js";

test("composeRulesKernel validates exhaustive frame registration, rejects duplicates, and sorts modifiers deterministically", () => {
  const ctx = createMockRuleContext();
  const intents = createMockIntentKernel();
  const modA = createMockDomainModuleA();
  const modB = createMockDomainModuleB();

  const kernel = composeRulesKernel([modA, modB], ctx, intents);
  for (const kind of ALL_FRAME_KINDS) {
    assert.equal(typeof kernel.handlers[kind], "function");
  }
  assert.equal(typeof kernel.phaseDriver.advance, "function");

  // Modifiers sorted by priority ascending, then ordinal ID ascending
  const detectionMods = kernel.modifiers.forHook("detection").map((m) => m.id);
  assert.deepEqual(detectionMods, ["mod_a_priority_10", "mod_b_priority_10", "mod_z_priority_20"]);

  // Missing frame handler rejected
  assert.throws(
    () => composeRulesKernel([modA], ctx, intents),
    (err: unknown) => err instanceof RulesCompositionError && err.message.includes("Missing handler"),
  );

  // Duplicate frame handler rejected
  assert.throws(
    () => composeRulesKernel([modA, modB, modB], ctx, intents),
    (err: unknown) => err instanceof RulesCompositionError && err.message.includes("Duplicate handler"),
  );

  // Missing phaseDriver rejected
  const modAWithoutDriver = { ...modA };
  delete (modAWithoutDriver as { phaseDriver?: unknown }).phaseDriver;
  assert.throws(
    () => composeRulesKernel([modAWithoutDriver, modB], ctx, intents),
    (err: unknown) => err instanceof RulesCompositionError && err.message.includes("Missing required phaseDriver"),
  );

  // Duplicate phaseDriver rejected
  const modBWithDriver = { ...modB, phaseDriver: createMockPhaseDriver() };
  assert.throws(
    () => composeRulesKernel([modA, modBWithDriver], ctx, intents),
    (err: unknown) => err instanceof RulesCompositionError && err.message.includes("Duplicate phaseDriver"),
  );
});

test("common.schema.json and effects.schema.json compile strictly under Ajv 2020-12 and validate Appendix A", () => {
  const commonSchema = JSON.parse(
    readFileSync(path.resolve("schemas", "common.schema.json"), "utf8"),
  ) as Record<string, unknown>;
  const effectsSchema = JSON.parse(
    readFileSync(path.resolve("schemas", "effects.schema.json"), "utf8"),
  ) as Record<string, unknown>;

  const ajv = new Ajv2020({ allErrors: true, strict: true });
  ajv.addSchema(commonSchema);
  ajv.addSchema(effectsSchema);

  const validateCondition = ajv.compile({
    $ref: "https://github.com/sachamm/starcell-engine/schemas/effects.schema.json#/$defs/Condition",
  });
  const validateEffect = ajv.compile({
    $ref: "https://github.com/sachamm/starcell-engine/schemas/effects.schema.json#/$defs/Effect",
  });
  const validateMode = ajv.compile({
    $ref: "https://github.com/sachamm/starcell-engine/schemas/effects.schema.json#/$defs/PossessionMode",
  });
  const validateFormula = ajv.compile({
    $ref: "https://github.com/sachamm/starcell-engine/schemas/effects.schema.json#/$defs/BonusDrawFormula",
  });

  assert.equal(validateCondition({ kind: "active_operatives_lte_starting_count" }), true);
  assert.equal(
    validateCondition({
      kind: "all_of",
      conditions: [
        { kind: "planet_control_state", states: ["hegemony_controlled", "rebellion_stopped"] },
        { kind: "co_assigned_mission_can_reach_loyalty", codes: ["D", "C"], level: -2 },
      ],
    }),
    true,
  );
  assert.equal(validateCondition({ kind: "unknown_condition" }), false);

  assert.equal(
    validateEffect({
      kind: "subvert_enemy_units",
      chooser: "non_phasing",
      removeOptions: [
        { unitCategory: "militia", count: 2 },
        { unitCategory: "patrol", count: 1 },
        { unitCategory: "line", count: 1 },
      ],
      spawnUnitCategory: "insurgent_mobile",
      matchEnvironType: true,
      onOverStack: "withhold",
    }),
    true,
  );
  assert.equal(
    validateEffect({
      kind: "eliminate_enemy_units",
      maxUnits: 1,
      staticMilitiaOnly: true,
      targetScope: "environ",
      chooser: "phasing",
    }),
    true,
  );
  assert.equal(
    validateEffect({
      kind: "wound_operative",
      target: "any_mission_operative_in_environ",
      wounds: 1,
      chooser: "phasing",
    }),
    true,
  );
  assert.equal(validateEffect({ kind: "detect_operatives", scope: "enemy_on_planet" }), true);
  assert.equal(validateEffect({ kind: "reveal_enemy_military", scope: "planet", duration: "turn" }), true);
  assert.equal(
    validateEffect({
      kind: "lose_possession",
      target: "mission_group",
      count: 1,
      chooser: "owner",
      disposal: "return_to_deck",
    }),
    true,
  );
  assert.equal(
    validateEffect({ kind: "damage_transport", target: "mission_group_transport", severity: "damaged" }),
    true,
  );
  assert.equal(validateEffect({ kind: "modify_bonus_draws", delta: 2, target: "mission_group" }), true);

  assert.equal(
    validateMode({
      id: "mode_breakdown",
      label: "Scrambler Field",
      trigger: "on_search_attempt",
      durability: {
        kind: "breakdown",
        failOn: [3, 4, 5, 6],
        rollCadence: "per_use",
        effectStillApplies: true,
        returnToDeck: true,
      },
      effects: [
        {
          kind: "modify_stat",
          stat: "hiding",
          delta: 4,
          appliesAgainstMultipleSearchers: true,
          appliesTo: "owner",
          duration: "phase",
        },
      ],
    }),
    true,
  );

  assert.equal(
    validateFormula({
      terms: [
        { kind: "max_group_stat", stat: "diplomacy", coefficient: 1 },
        { kind: "extra_operatives", coefficient: 1 },
        { kind: "actor_relative_loyalty", coefficient: 1 },
      ],
    }),
    true,
  );

  // Reject unknown additional properties
  assert.equal(validateEffect({ kind: "start_rebellion", extraProp: true }), false);
});

test("validateRollTablePartition enforces exact 1..6 partitioning without gaps or overlaps", () => {
  const valid = validateRollTablePartition([
    { from: 1, to: 3, effects: [] },
    { from: 4, to: 5, effects: [] },
    { from: 6, to: 6, effects: [] },
  ]);
  assert.equal(valid.ok, true);

  const overlap = validateRollTablePartition([
    { from: 1, to: 4, effects: [] },
    { from: 4, to: 6, effects: [] },
  ]);
  assert.equal(overlap.ok, false);

  const gap = validateRollTablePartition([
    { from: 1, to: 2, effects: [] },
    { from: 4, to: 6, effects: [] },
  ]);
  assert.equal(gap.ok, false);
});

test("DECISION_FIXTURES covers all DecisionKinds and FakeGameClient enforces bound SeatClient<R> semantics", async () => {
  assert.equal(Object.keys(DECISION_FIXTURES).length, ALL_DECISION_KINDS.length);
  for (const kind of ALL_DECISION_KINDS) {
    const fixture = DECISION_FIXTURES[kind];
    assert.equal(fixture.kind, kind);
    assert.equal(fixture.prompt.kind, kind);
    assert.equal(fixture.observed.viewerRole, fixture.role);
  }

  const moveFixture = DECISION_FIXTURES["ops.move"];
  const client = new FakeGameClient("insurgent", moveFixture.observed);
  const updates: number[] = [];
  const unsubscribe = client.subscribe((u) => updates.push(u.view.revision));

  const view0 = await client.getView();
  assert.equal(view0.view.role, "insurgent");
  assert.equal(view0.view.revision, 1);

  const res = await client.submit({
    expectedView: view0.view,
    promptId: moveFixture.prompt.promptId,
    action: { kind: "ops.move", payload: { destinationEnvironId: "env_01" } },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(updates, [2]);

  const events = await client.getEvents(0);
  assert.equal(events.length, 1);

  const undoStatus = await client.getUndoStatus();
  assert.equal(undoStatus.available, true);

  const undone = await client.undo({ role: "insurgent", revision: 2 });
  assert.equal(undone.ok, true);
  assert.deepEqual(updates, [2, 3]);
  unsubscribe();
});

test("canonicalStringify sorts object keys deterministically and rejects non-finite numbers", () => {
  assert.equal(canonicalStringify({ b: 1, a: 2, c: undefined }), '{"a":2,"b":1}');
  assert.throws(() => canonicalStringify({ bad: Number.NaN }), TypeError);
  assert.throws(() => canonicalStringify({ bad: Number.POSITIVE_INFINITY }), TypeError);
});
