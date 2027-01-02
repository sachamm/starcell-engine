import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { canonicalStringify } from "../../engine/core/canonical.js";
import { ALL_DECISION_KINDS } from "../../engine/core/decisions.js";
import {
  GENERATED_ENTITY_ID_RE,
  GENERATED_EVENT_ID_RE,
  GENERATED_FRAME_ID_RE,
  MAX_PUBLIC_ENTITY_SEQ,
  parseAllocatedIdSuffix,
  parsePrivateAllocatedId,
} from "../../engine/core/allocators.js";
import { ALL_FRAME_KINDS, TIER1_FRAME_KINDS, TIER2_FRAME_KINDS } from "../../engine/core/frames.js";
import { createInitialGameState } from "../../engine/core/host.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createProvinceSession } from "../../engine/rules/province/session.js";
import { UNDO_BARRIER_TOOLTIPS } from "../../engine/ui/view-model/rules-glossary.js";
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
  for (const kind of TIER1_FRAME_KINDS) {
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

test("Province composition requires both tiers and stubs cannot advance play", () => {
  assert.equal(TIER1_FRAME_KINDS.length, 16);
  assert.equal(TIER2_FRAME_KINDS.length, 14);
  assert.deepEqual(ALL_FRAME_KINDS, [...TIER1_FRAME_KINDS, ...TIER2_FRAME_KINDS]);
  assert.equal(new Set(ALL_FRAME_KINDS).size, 30);

  const base = createMockRuleContext();
  const context = {
    ...base,
    ruleset: { ...base.ruleset, config: { ...base.ruleset.config, tier: "province" as const } },
  };
  const modules = [createMockDomainModuleA(), createMockDomainModuleB()];
  const intents = createMockIntentKernel();
  assert.throws(
    () => composeRulesKernel(modules, context, intents, { tier: "province" }),
    /Missing handler.*province_setup_stage.*province_control_checkpoint/,
  );
  const kernel = composeProvinceKernel(context);
  assert.deepEqual(new Set(Object.keys(kernel.handlers)), new Set(ALL_FRAME_KINDS));
  const state = createInitialGameState({ campaignId: "test", scenarioId: "test", seed: 1 });
  const fault = { state, step: { kind: "fault", code: "UNREGISTERED_FRAME_HANDLER" } };
  assert.deepEqual(kernel.phaseDriver.advance(state, kernel), fault);
  const setup = kernel.handlers.province_setup_stage;
  assert.ok(setup);
  assert.deepEqual(setup(state, { kind: "province_setup_stage", frameId: "province_setup_0" }, kernel, { kind: "enter" }), fault);
  assert.equal(createProvinceSession(context).province.clock.phase, "setup_purchase_deploy");
});

test("private IDs isolate role and subkind and distinguish overflow from invalid syntax", () => {
  for (const subKind of ["hq", "mod", "reveal", "reinf"]) {
    assert.deepEqual(parsePrivateAllocatedId("prv_insurgent_" + subKind + "_0"), {
      kind: "entity", role: "insurgent", subKind, seq: 0,
    });
  }
  assert.deepEqual(parsePrivateAllocatedId("prv_frame_hegemony_999999999"), {
    kind: "frame", role: "hegemony", seq: MAX_PUBLIC_ENTITY_SEQ,
  });
  assert.deepEqual(parsePrivateAllocatedId("prv_hegemony_mod_1000000000"), {
    kind: "entity", role: "hegemony", subKind: "mod", seq: null,
  });
  assert.deepEqual(parsePrivateAllocatedId("prv_frame_insurgent_9007199254740992"), {
    kind: "frame", role: "insurgent", seq: null,
  });
  for (const id of ["prv_other_mod_0", "prv_insurgent_unit_1", "prv_frame_hegemony_01",
    "prv_insurgent_hq_-1", "prv_insurgent_mod_00", "unit_1", "frame_2"]) {
    assert.equal(parsePrivateAllocatedId(id), null, id);
  }
  assert.equal(GENERATED_ENTITY_ID_RE.test("prv_insurgent_mod_1"), false);
  assert.equal(GENERATED_FRAME_ID_RE.test("prv_frame_insurgent_1"), false);
});

test("public allocators retain suffix capture across Province and rewind prefixes", () => {
  const groups = [
    [GENERATED_ENTITY_ID_RE, ["unit", "grp_insurgent", "mg", "u_subvert", "sub_A1_b", "drift", "batch", "domino"]],
    [GENERATED_EVENT_ID_RE, ["evt", "evt_undo", "evt_rewind"]],
    [GENERATED_FRAME_ID_RE, [
      "frame", "province_setup", "province_econ", "province_drift", "province_offmap",
      "province_move", "province_intercept", "province_interrupt", "province_space_combat",
      "province_landing", "province_repair", "province_sov", "province_domino",
      "province_hq_transit", "province_checkpoint", "rewind",
    ]],
  ] as const;
  for (const [regex, prefixes] of groups) {
    for (const prefix of prefixes) {
      assert.deepEqual(parseAllocatedIdSuffix(prefix + "_42", regex), { matched: true, seq: 42 });
    }
  }
  assert.equal(GENERATED_EVENT_ID_RE.test("evt_undo_rewind_1"), false);
  assert.equal(GENERATED_ENTITY_ID_RE.test("vh_u_1"), false);
});

test("rewind boundary tooltip explains the blocked transition", () => {
  assert.equal(UNDO_BARRIER_TOOLTIPS.phase_boundary_barrier,
    "Rewind unavailable: cannot cross a turn, checkpoint, or HQ transit boundary.");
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
