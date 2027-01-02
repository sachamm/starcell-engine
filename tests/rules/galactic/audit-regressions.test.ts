/**
 * Regression tests for the Galactic tier post-merge audit. Each test names the behaviour it pins.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Effect, GalacticEventDef, PlanetarySecretDef, VictoryConditionAstDef } from "../../../engine/core/campaign.js";
import type { PlanetId, Role } from "../../../engine/core/ids.js";
import { createInitialGameState } from "../../../engine/core/host.js";
import { projectPromptContext, projectPrompts } from "../../../engine/core/projection/prompts.js";
import {
  advanceGalacticSubPhase,
  applyActiveGalacticEventsForPhase,
  applyGalacticAction,
  applyLocalUprisingMilitia,
  applyTier3HqDestruction,
  authorizeOrbitalIntelReveal,
  authorizeOrbitalStrikeAttempt,
  beginGalacticEventChoiceSession,
  buildEventChoiceScope,
  buildGalacticPrompt,
  buildSeatGalacticEventPrompt,
  collectGalacticEventChoicesPerSeat,
  computeGalacticTerritorialVp,
  CONCEALED_CHOICE_ID,
  evaluateGalacticVictory,
  executeGalacticEventEffects,
  extractGalacticEventSelectionMaps,
  finishInsurgentPlayerTurn,
  finishResourceAdministrationStage,
  type GalacticState,
  type GalacticUnitState,
  openAtrocityOpportunity,
  resolveGalacticEventStage,
  resolveGalacticIntelligenceCompletion,
  resolveOrbitalStrikeWithRoll,
  resolveQuestionPrisonerMissionCompletion,
  resolveResourceTheftMissionCompletion,
  resolveSpecialQuestMissionCompletion,
  type RevealSecretAction,
  runHegemonyCheckpoint,
  submitGalacticEventSeatChoice,
  validateGalacticAction,
} from "../../../engine/rules/galactic/index.js";
import {
  buildCheckpointRelocationTransport,
  buildEventOptionsForState,
} from "../../../scripts/smoke-tiers.js";
import {
  classifyGalacticEndgameLadder,
  explainGalacticVictory,
  type ExplainGalacticVictoryInput,
  explainStrategicAssignment,
  explainUpkeepObligations,
} from "../../../engine/rules/queries/galactic-queries.js";
import { classifyGraduatedVpLadder } from "../../../engine/rules/variants/politics-and-galactic.js";
import {
  completeResourceAdministration,
  createGalacticTestState,
  revealExpectingChoice,
  withDiscovererAt,
} from "./test-fixture.js";

function withSecret(
  state: GalacticState,
  effects: readonly Effect[],
  planetId: PlanetId = "p_18",
): GalacticState {
  const def: PlanetarySecretDef = {
    id: "sec_audit",
    name: "Audit Cache",
    secretType: "cache",
    revealTiming: "insurgent_opposing_search_start",
    privateToDiscoverer: false,
    removableByArchive: false,
    oneShot: true,
    rebellionResourceExempt: false,
    effects,
  };
  return {
    ...state,
    planetarySecretCatalog: { ...state.planetarySecretCatalog, sec_audit: def },
    planetarySecrets: {
      [planetId]: {
        planetId,
        secretId: "sec_audit",
        secretType: "cache",
        revealed: false,
        inspectedByRoles: [],
        permanentlyRemoved: false,
        removableByArchive: false,
        rebellionResourceExempt: false,
        oneShot: true,
        consumed: false,
      },
    },
  };
}

function searchState(effects: readonly Effect[]): GalacticState {
  const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });
  return withSecret(
    withDiscovererAt(
      { ...base, activeRole: "insurgent", subPhase: "opposing_search_start" },
      "p_18",
    ),
    effects,
  );
}

function unit(
  id: string,
  templateId: string,
  role: Role,
  planetId: PlanetId,
  revealed: boolean,
): GalacticUnitState {
  return {
    id,
    templateId,
    role,
    provinceId: "prov_3",
    planetId,
    environId: `env_${planetId}`,
    status: "on_map",
    revealed,
  };
}

const REVEAL: RevealSecretAction = { kind: "galactic.revealSecret", planetId: "p_18" };

const SHIFT: Effect = {
  kind: "shift_loyalty",
  delta: 1,
  direction: "toward_insurgent",
  allowTriggerRebellion: false,
};

function eliminateOne(chooser: "phasing" | "non_phasing"): Effect {
  return { kind: "eliminate_enemy_units", maxUnits: 1, targetScope: "planet", chooser };
}

describe("Galactic audit — Planetary Secret choices stay with the entitled seat", () => {
  const units = {
    u_zeta: unit("u_zeta", "heg_vet", "hegemony", "p_18", false),
    u_yota: unit("u_yota", "heg_elite", "hegemony", "p_18", false),
  };

  it("lets the owning seat pick its concealed casualty and discloses only the removed unit", () => {
    const start = { ...searchState([eliminateOne("non_phasing")]), units };
    // The revealing seat's own picks can never settle the owner's decision
    const pending = revealExpectingChoice(
      start,
      { ...REVEAL, chosenUnitIds: ["u_zeta"] },
      { role: "hegemony", choiceKind: "eliminate_enemy_units" },
    );
    assert.equal(pending.units["u_zeta"]?.status, "on_map");
    const context = buildGalacticPrompt(pending, "p")?.context;
    assert.deepEqual([...(context?.["options"] as string[])].sort(), ["u_yota", "u_zeta"]);
    // No shared beat names a candidate while the owner decides
    const shared = JSON.stringify(pending.presentationBeats);
    assert.equal(shared.includes("u_zeta") || shared.includes("u_yota"), false);

    const wrongSeat = validateGalacticAction(pending, { ...REVEAL, chosenUnitIds: ["u_zeta"] });
    assert.equal(wrongSeat.valid, false);
    assert.equal(JSON.stringify(wrongSeat).includes("u_"), false);

    const done = applyGalacticAction(pending, {
      ...REVEAL,
      chooserRole: "hegemony",
      chosenUnitIds: ["u_zeta"],
    }).state;
    assert.equal(done.units["u_zeta"]?.status, "eliminated");
    assert.equal(done.units["u_yota"]?.status, "on_map");
    assert.equal(done.pendingSecretResolution, null);
    assert.equal(done.planetarySecrets["p_18"]?.consumed, true);
    const after = JSON.stringify(done.presentationBeats);
    assert.equal(after.includes("u_zeta"), true);
    assert.equal(after.includes("u_yota"), false);
  });

  it("shows a non-owning chooser one opaque entry and rejects concealed IDs like unknown ones", () => {
    const start = { ...searchState([eliminateOne("phasing")]), units };
    const pending = revealExpectingChoice(start, REVEAL, {
      role: "insurgent",
      choiceKind: "eliminate_enemy_units",
    });
    assert.deepEqual(buildGalacticPrompt(pending, "p")?.context["options"], [CONCEALED_CHOICE_ID]);
    const guess = validateGalacticAction(pending, { ...REVEAL, chosenUnitIds: ["u_zeta"] });
    const bogus = validateGalacticAction(pending, { ...REVEAL, chosenUnitIds: ["u_nope"] });
    assert.equal(guess.valid, false);
    assert.deepEqual(guess, bogus);

    const done = applyGalacticAction(pending, {
      ...REVEAL,
      chosenUnitIds: [CONCEALED_CHOICE_ID],
    }).state;
    const statuses = Object.values(done.units).map((u) => u.status);
    assert.equal(statuses.filter((s) => s === "eliminated").length, 1);
  });

  it("projects both subversion counts only to the owner and resolves either alternative", () => {
    const base = searchState([{
      kind: "subvert_enemy_units",
      chooser: "non_phasing",
      removeOptions: [{ unitCategory: "line", count: 1 }, { unitCategory: "militia", count: 2 }],
      spawnUnitCategory: "insurgent_garrison",
      matchEnvironType: true,
      onOverStack: "withhold",
    }]);
    const pending = revealExpectingChoice({
      ...base,
      unitTemplates: {
        ...base.unitTemplates,
        heg_elite: { ...base.unitTemplates["heg_elite"]!, category: "line" },
        heg_vet: { ...base.unitTemplates["heg_vet"]!, category: "militia" },
      },
      units: {
        u_line: unit("u_line", "heg_elite", "hegemony", "p_18", false),
        u_m1: unit("u_m1", "heg_vet", "hegemony", "p_18", false),
        u_m2: unit("u_m2", "heg_vet", "hegemony", "p_18", false),
      },
    }, REVEAL, { role: "hegemony", choiceKind: "subvert_enemy_units" });
    const prompt = buildGalacticPrompt(pending, "secret")!;
    assert.deepEqual(prompt.context["allowedCounts"], [1, 2]);
    const game = {
      ...createInitialGameState({ campaignId: "test", scenarioId: "scn", seed: 1 }),
      activeDecisionWindow: { mode: "single" as const, prompt },
    };
    const ctx = projectPrompts(game, "hegemony").visiblePrompts[0]!.context;
    assert.equal(ctx["requiredCount"], 1);
    assert.deepEqual(ctx["allowedCounts"], [1, 2]);
    assert.deepEqual(ctx["options"], ["u_line", "u_m1", "u_m2"]);
    const other = projectPrompts(game, "insurgent");
    assert.equal(other.visiblePrompts.length, 0);
    assert.doesNotMatch(JSON.stringify(other), /allowedCounts|u_line|u_m1|u_m2/);
    for (const chosenUnitIds of [["u_line"], ["u_m1", "u_m2"]]) {
      const action = { ...REVEAL, chosenUnitIds };
      assert.equal(validateGalacticAction(pending, action, "hegemony").valid, true);
      const done = applyGalacticAction(pending, action, "hegemony").state;
      assert.equal(done.pendingSecretResolution, null);
      for (const id of Object.keys(pending.units)) {
        assert.equal(done.units[id]?.status, chosenUnitIds.includes(id) ? "eliminated" : "on_map");
      }
    }
  });

  it("falls back to requiredCount when alternative counts are missing or malformed", () => {
    for (const allowedCounts of [undefined, [], "2", [0], [-1], [1.5], [1, "u_hidden"], [Infinity]]) {
      assert.deepEqual(projectPromptContext("galactic.revealSecret", {
        requiredCount: 1, allowedCounts,
      }), { requiredCount: 1 });
    }
  });

  it("samples concealed secret targets within the selected subversion alternative", () => {
    // Exercise the executor's phasing chooser path directly. Authored subversion
    // currently binds the non-phasing owner, who can see their own units.
    const effect = {
      kind: "subvert_enemy_units", chooser: "phasing",
      removeOptions: [{ unitCategory: "line", count: 1 }, { unitCategory: "militia", count: 2 }],
      spawnUnitCategory: "insurgent_garrison", matchEnvironType: true, onOverStack: "withhold",
    } as unknown as Effect;
    const base = searchState([effect]);
    const pending = revealExpectingChoice({
      ...base,
      rng: createGalacticTestState({ seed: 1 }).rng,
      unitTemplates: {
        ...base.unitTemplates,
        heg_elite: { ...base.unitTemplates["heg_elite"]!, category: "line" },
        heg_vet: { ...base.unitTemplates["heg_vet"]!, category: "militia" },
      },
      units: {
        a: unit("a", "heg_elite", "hegemony", "p_18", false),
        b: unit("b", "heg_vet", "hegemony", "p_18", false),
        c: unit("c", "heg_vet", "hegemony", "p_18", false),
      },
    }, REVEAL, { role: "insurgent", choiceKind: "subvert_enemy_units" });
    const projected = projectPromptContext("galactic.revealSecret", buildGalacticPrompt(pending, "p")!.context);
    assert.deepEqual(projected["allowedCounts"], [1, 2]);
    assert.deepEqual(projected["options"], ["concealed"]);
    for (const expected of [["a"], ["b", "c"]]) {
      const action = { ...REVEAL, chosenUnitIds: expected.map(() => "concealed") };
      assert.equal(validateGalacticAction(pending, action, "insurgent").valid, true);
      const done = applyGalacticAction(pending, action, "insurgent").state;
      assert.equal(done.pendingSecretResolution, null);
      assert.deepEqual(["a", "b", "c"].filter(id => done.units[id]?.status === "eliminated"), expected);
      assert.deepEqual(applyGalacticAction(pending, action, "insurgent").state, done);
    }
  });

  it("accepts a visible concealed option ID in both secret and event choices", () => {
    const effect: Effect = {
      kind: "choose_one", chooser: "phasing", onNoneFeasible: "skip",
      options: [
        { id: "concealed", effects: [
          { kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 },
        ] },
        { id: "visible", effects: [SHIFT] },
      ],
    };
    const state = searchState([effect]);
    const pending = revealExpectingChoice(state, REVEAL, { role: "insurgent", choiceKind: "choose_one" });
    const result = applyGalacticAction(pending, { ...REVEAL, chosenOptionId: "concealed" }, "insurgent");
    assert.equal(result.state.resources.insurgent, state.resources.insurgent + 1);
    const def: GalacticEventDef = {
      id: "ge_visible", name: "Visible", duration: "immediate", visibility: "public",
      targetPhase: "galactic_event", effects: [effect],
    };
    const session = beginGalacticEventChoiceSession(state, def, { planetId: "p_18" });
    assert.deepEqual(buildSeatGalacticEventPrompt(state, session)?.options, ["concealed", "visible"]);
    const answer = submitGalacticEventSeatChoice(state, def, session, {
      chooserRole: "insurgent", selectedIds: ["concealed"],
    });
    assert.ok(answer.ok);
    assert.equal(answer.session.result?.state.resources.insurgent, state.resources.insurgent + 1);
  });

  it("distinguishes a visible unit named concealed from an opaque target", () => {
    const pending = revealExpectingChoice({
      ...searchState([eliminateOne("phasing")]),
      units: { ...units, concealed: unit("concealed", "heg_vet", "hegemony", "p_18", true) },
    }, REVEAL, { role: "insurgent", choiceKind: "eliminate_enemy_units" });
    assert.deepEqual(buildGalacticPrompt(pending, "p")?.context["options"], ["concealed", "@concealed"]);
    for (const id of ["concealed", "@concealed"]) {
      const done = applyGalacticAction(pending, { ...REVEAL, chosenUnitIds: [id] }).state;
      assert.equal(done.units["concealed"]?.status, id === "concealed" ? "eliminated" : "on_map");
      assert.equal(Object.values(done.units).filter(u => u.status === "eliminated").length, 1);
    }
  });

  it("answers an oversized concealed selection without searching combinations", () => {
    const many = Object.fromEntries(
      Array.from({ length: 24 }, (_, i) => {
        const id = `u_many_${i}`;
        return [id, unit(id, "heg_vet", "hegemony", "p_18", false)];
      }),
    );
    const pending = applyGalacticAction(
      { ...searchState([eliminateOne("phasing")]), units: many },
      REVEAL,
    ).state;
    const started = performance.now();
    const result = validateGalacticAction(pending, {
      ...REVEAL,
      chosenUnitIds: Array.from({ length: 12 }, () => CONCEALED_CHOICE_ID),
    });
    assert.equal(result.valid, false);
    assert.ok(performance.now() - started < 1000);
  });

  it("hides undetected enemy operatives from a non-owning chooser", () => {
    const start = searchState([
      {
        kind: "wound_operative",
        target: "any_mission_operative_in_environ",
        wounds: 1,
        chooser: "non_phasing",
      },
    ]);
    const op = start.operatives["op_ins_1"]!;
    const pending = revealExpectingChoice(
      {
        ...start,
        operatives: {
          ...start.operatives,
          op_ins_1: { ...op, detected: false },
          op_ins_2: { ...op, id: "op_ins_2", detected: true },
        },
      },
      { ...REVEAL, discovererOperativeId: "op_ins_1" },
      { role: "hegemony", choiceKind: "wound_operative" },
    );
    assert.deepEqual(buildGalacticPrompt(pending, "p")?.context["options"], [
      "op_ins_2",
      CONCEALED_CHOICE_ID,
    ]);
    const done = applyGalacticAction(pending, {
      ...REVEAL,
      chooserRole: "hegemony",
      chosenOperativeIds: [CONCEALED_CHOICE_ID],
    }).state;
    assert.equal(done.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(done.operatives["op_ins_2"]?.wounds, 0);
  });

  it("blocks other actions and FSM transitions until the decision is made", () => {
    const start = { ...searchState([eliminateOne("non_phasing")]), units };
    // The same trap removal is legal as soon as no secret decision is open
    const withTrap = (state: GalacticState): GalacticState => ({
      ...state,
      pendingArchiveTrapPlanetId: "p_19",
      planetarySecrets: {
        ...state.planetarySecrets,
        p_19: {
          ...state.planetarySecrets["p_18"]!,
          planetId: "p_19",
          secretId: "sec_trap",
          secretType: "trap",
          revealed: true,
          removableByArchive: true,
        },
      },
    });
    const removeTrap = { kind: "galactic.archiveRemoveTrap", planetId: "p_19" } as const;
    assert.equal(validateGalacticAction(withTrap(start), removeTrap).valid, true);
    const pending = applyGalacticAction(start, REVEAL).state;
    assert.equal(validateGalacticAction(withTrap(pending), removeTrap).valid, false);
    assert.throws(() => advanceGalacticSubPhase(pending, "missions"), /pending/i);
    assert.throws(() => finishInsurgentPlayerTurn(pending), /pending/i);
  });

  it("returns the same pre-commit validation whatever the unrevealed secret contains", () => {
    const contents: readonly (readonly Effect[])[] = [
      [],
      [SHIFT],
      [eliminateOne("non_phasing")],
      [{ kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "phasing" }],
      [{ kind: "wound_operative", target: "active_actor", wounds: 1, chooser: "random" }],
    ];
    const probes: readonly RevealSecretAction[] = [
      REVEAL,
      { ...REVEAL, chosenUnitIds: ["u_nope"] },
      { ...REVEAL, chosenOptionId: "nope" },
      { ...REVEAL, discovererOperativeId: "op_heg_1" },
      { ...REVEAL, viaOrbitalIntel: true },
    ];
    for (const probe of probes) {
      const results = contents.map((effects) =>
        validateGalacticAction({ ...searchState(effects), units }, probe),
      );
      for (const result of results) {
        assert.deepEqual(result, results[0]);
      }
    }
  });

  it("requires presence or authorized orbital intel, and never reveals on a destroyed planet", () => {
    const present = searchState([SHIFT]);
    const absent = withDiscovererAt(present, "p_05");
    assert.equal(validateGalacticAction(absent, REVEAL).valid, false);
    const remote: RevealSecretAction = { ...REVEAL, viaOrbitalIntel: true };
    assert.equal(validateGalacticAction(absent, remote).valid, false);
    const authorized = authorizeOrbitalIntelReveal(absent, "p_18").state;
    const revealed = applyGalacticAction(authorized, remote).state;
    assert.equal(revealed.planetarySecrets["p_18"]?.revealed, true);
    assert.deepEqual(revealed.authorizedOrbitalIntelPlanetIds, []);
    // A remote reveal never exposes an operative who happens to be on the planet
    const trapped = authorizeOrbitalIntelReveal(
      searchState([{ kind: "wound_operative", target: "active_actor", wounds: 1, chooser: "random" }]),
      "p_18",
    ).state;
    assert.equal(applyGalacticAction(trapped, remote).state.operatives["op_ins_1"]?.wounds, 0);
    assert.equal(
      validateGalacticAction(trapped, { ...remote, discovererOperativeId: "op_ins_1" }).valid,
      false,
    );

    const destroyed: GalacticState = {
      ...present,
      planets: {
        ...present.planets,
        p_18: { ...present.planets["p_18"]!, politicalState: "destroyed" },
      },
    };
    assert.equal(validateGalacticAction(destroyed, REVEAL).valid, false);
  });

  it("asks for each owner-choice stat separately and applies them in order", () => {
    const boost: Effect = {
      kind: "modify_stat",
      stat: "owner_choice",
      delta: 1,
      requireBasePositive: true,
      appliesTo: "owner",
      duration: "passive",
    };
    const pending = revealExpectingChoice(
      searchState([boost, boost]),
      { ...REVEAL, chosenStats: ["intelligence"] },
      { role: "insurgent", choiceKind: "modify_stat" },
    );
    const done = applyGalacticAction(pending, { ...REVEAL, chosenStats: ["navigation"] }).state;
    assert.deepEqual(
      done.operatives["op_ins_1"]?.activeStatModifiers?.map((m) => m.stat),
      ["intelligence", "navigation"],
    );
  });

  it("keeps a newly recruited undetected operative concealed from a subsequent non-phasing wound choice", () => {
    const start = searchState([
      { kind: "recruit_operative", count: 1 },
      {
        kind: "wound_operative",
        target: "any_mission_operative_in_environ",
        wounds: 1,
        chooser: "non_phasing",
      },
    ]);
    const op1 = start.operatives["op_ins_1"]!;
    const withReserve: GalacticState = {
      ...start,
      operatives: {
        ...start.operatives,
        op_ins_1: { ...op1, detected: false },
        op_ins_reserve: {
          ...op1,
          id: "op_ins_reserve",
          lane: "reserve",
          planetId: null,
          environId: null,
          detected: false,
          wounds: 0,
        },
      },
    };
    const pending = revealExpectingChoice(
      withReserve,
      { ...REVEAL, discovererOperativeId: "op_ins_1" },
      { role: "hegemony", choiceKind: "wound_operative" },
    );
    const options = buildGalacticPrompt(pending, "p")?.context["options"] as string[];
    assert.deepEqual(options, [CONCEALED_CHOICE_ID]);
    assert.equal(options.includes("op_ins_reserve"), false);

    // Guessing the newly recruited concealed operative's ID matches an unknown ID rejection.
    const guess = validateGalacticAction(
      pending,
      { ...REVEAL, chooserRole: "hegemony", chosenOperativeIds: ["op_ins_reserve"] },
      "hegemony",
    );
    const bogus = validateGalacticAction(
      pending,
      { ...REVEAL, chooserRole: "hegemony", chosenOperativeIds: ["op_unknown"] },
      "hegemony",
    );
    assert.equal(guess.valid, false);
    assert.deepEqual(guess, bogus);

    const done = applyGalacticAction(
      pending,
      { ...REVEAL, chosenOperativeIds: [CONCEALED_CHOICE_ID] },
      "hegemony",
    ).state;
    assert.equal(done.operatives["op_ins_reserve"]?.lane, "mission_stack");
    assert.equal(done.operatives["op_ins_reserve"]?.detected, false);
    assert.equal(
      (done.operatives["op_ins_reserve"]?.wounds ?? 0) + (done.operatives["op_ins_1"]?.wounds ?? 0),
      1,
    );
  });

  it("exposes a unit revealed by an earlier secret effect by explicit ID and accepts it in validation", () => {
    const start = {
      ...searchState([
        { kind: "reveal_enemy_military", scope: "planet", duration: "turn" },
        eliminateOne("phasing"),
      ]),
      units,
    };
    const pending = revealExpectingChoice(start, REVEAL, {
      role: "insurgent",
      choiceKind: "eliminate_enemy_units",
    });
    const options = buildGalacticPrompt(pending, "p")?.context["options"] as string[];
    assert.deepEqual([...options].sort(), ["u_yota", "u_zeta"]);
    assert.equal(options.includes(CONCEALED_CHOICE_ID), false);

    const check = validateGalacticAction(
      pending,
      { ...REVEAL, chosenUnitIds: ["u_zeta"] },
      "insurgent",
    );
    assert.equal(check.valid, true);
    const done = applyGalacticAction(
      pending,
      { ...REVEAL, chosenUnitIds: ["u_zeta"] },
      "insurgent",
    ).state;
    assert.equal(done.units["u_zeta"]?.status, "eliminated");
    assert.equal(done.units["u_yota"]?.status, "on_map");
  });

  it("preserves choiceKind, requiredCount, and seat-redacted options in projectPrompts and enforces host-bound submittingRole", () => {
    const start = { ...searchState([eliminateOne("phasing")]), units };
    const pending = revealExpectingChoice(start, REVEAL, {
      role: "insurgent",
      choiceKind: "eliminate_enemy_units",
    });
    const galacticPrompt = buildGalacticPrompt(pending, "prompt_sec_1")!;
    const gameState = {
      ...createInitialGameState({
        campaignId: "test",
        scenarioId: "scn",
        seed: 1,
      }),
      activeDecisionWindow: {
        mode: "single" as const,
        prompt: {
          promptId: galacticPrompt.promptId,
          role: galacticPrompt.role,
          kind: galacticPrompt.kind,
          context: {
            ...galacticPrompt.context,
            feasibleOptionIds: ["u_zeta", "u_yota"],
          },
        },
      },
    };

    const insurgentProjected = projectPrompts(gameState, "insurgent");
    assert.equal(insurgentProjected.visiblePrompts.length, 1);
    const ctx = insurgentProjected.visiblePrompts[0]!.context;
    assert.equal(ctx["planetId"], "p_18");
    assert.equal(ctx["choiceKind"], "eliminate_enemy_units");
    assert.equal("allowedCounts" in ctx, false);
    assert.equal(ctx["requiredCount"], 1);
    assert.deepEqual(ctx["options"], [CONCEALED_CHOICE_ID]);
    assert.equal("feasibleOptionIds" in ctx, false);
    assert.equal(JSON.stringify(insurgentProjected).includes("u_zeta"), false);

    const hegemonyProjected = projectPrompts(gameState, "hegemony");
    assert.equal(hegemonyProjected.visiblePrompts.length, 0);
    assert.equal(hegemonyProjected.pendingDecisions[0]?.kind, "hidden");

    // Non-positive requiredCount is rejected by prompt projection sanitization.
    const invalidCountCtx = projectPromptContext("galactic.revealSecret", {
      planetId: "p_18",
      choiceKind: "eliminate_enemy_units",
      requiredCount: 0,
      options: [CONCEALED_CHOICE_ID],
    });
    assert.equal("requiredCount" in invalidCountCtx, false);

    // Host-bound submittingRole rejects wrong seat even if payload forges chooserRole.
    const forgedWrongSeat = validateGalacticAction(
      pending,
      { ...REVEAL, chooserRole: "insurgent", chosenUnitIds: [CONCEALED_CHOICE_ID] },
      "hegemony",
    );
    assert.equal(forgedWrongSeat.valid, false);
    assert.throws(() =>
      applyGalacticAction(
        pending,
        { ...REVEAL, chooserRole: "insurgent", chosenUnitIds: [CONCEALED_CHOICE_ID] },
        "hegemony",
      ),
    );

    // Entitled host-bound seat succeeds even if client payload omits or mismatches chooserRole.
    const resolved = applyGalacticAction(
      pending,
      { ...REVEAL, chooserRole: "hegemony", chosenUnitIds: [CONCEALED_CHOICE_ID] },
      "insurgent",
    ).state;
    assert.equal(resolved.pendingSecretResolution, null);
  });
});

describe("Galactic audit — unbound effect targets", () => {
  const immediate = (effects: readonly Effect[]) => ({
    id: "ge_audit",
    name: "Audit Event",
    targetPhase: "galactic_event",
    visibility: "public" as const,
    duration: "immediate" as const,
    effects,
  });

  it("kills nobody when designated_target has no designated operative", () => {
    const state = createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" });
    const kill = immediate([
      { kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "random" },
    ]);
    const after = executeGalacticEventEffects(state, kill).state;
    assert.deepEqual(
      Object.values(after.operatives).map((op) => op.lane),
      Object.values(state.operatives).map((op) => op.lane),
    );
  });

  it("heals nobody when a same_stack heal has no discoverer", () => {
    const base: GalacticState = {
      ...createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" }),
      activeRole: "hegemony",
    };
    const state: GalacticState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, wounds: 2 },
        op_heg_1: { ...base.operatives["op_heg_1"]!, wounds: 1 },
      },
    };
    const after = executeGalacticEventEffects(
      state,
      immediate([{ kind: "heal_operatives", scope: "same_stack", amount: "all" }]),
    ).state;
    assert.equal(after.operatives["op_ins_1"]?.wounds, 2);
    assert.equal(after.operatives["op_heg_1"]?.wounds, 1);
  });
});

function victoryInput(
  state: GalacticState,
  evaluationWindow: ExplainGalacticVictoryInput["evaluationWindow"],
): ExplainGalacticVictoryInput {
  return {
    viewerRole: "insurgent",
    turn: state.turn,
    turnLimit: state.turnLimit,
    turnSlot: 4,
    evaluationWindow,
    hqMode: "fixed_baseline",
    knownHqRevealed: state.hq.revealed,
    planets: Object.values(state.planets).map((p) => ({
      planetId: p.id,
      isDestroyed: p.politicalState === "destroyed",
      controlState: p.controlState,
      actualController: p.actualController,
      loyalty: p.loyalty,
      initialLoyalty: p.initialLoyalty,
      isCentralGovernmentSeat: p.isCentralGovernmentSeat,
      isFirstProvinceCapital: p.isFirstProvinceCapital,
      isProvincialCapital: p.isProvincialCapital,
      isStarFaringHomeworld: p.isStarFaringHomeworld,
    })),
    operatives: Object.values(state.operatives).map((o) => ({
      id: o.id,
      role: o.role,
      lane: o.lane,
    })),
    intelMissionVpByRole: state.intelMissionVpByRole,
    ruleset: state.ruleset,
  };
}

function withInsurgentPlanets(state: GalacticState, count: number): GalacticState {
  const planets = { ...state.planets };
  for (const id of Object.keys(planets).slice(0, count)) {
    planets[id] = {
      ...planets[id]!,
      controlState: "insurgent_controlled",
      actualController: "insurgent",
    };
  }
  return { ...state, planets };
}

describe("Galactic audit — victory evaluation", () => {
  it("mirrors the VAR-EO-14 ladder exactly in the browser-safe query", () => {
    for (let vp = 0; vp <= 40; vp += 1) {
      const host = classifyGraduatedVpLadder(vp);
      const query = classifyGalacticEndgameLadder(vp);
      assert.equal(query.tier, host.tier);
      assert.equal(query.winner, host.winner === "draw" ? "none" : host.winner);
    }
    for (const [vp, winner] of [
      [10, "hegemony"],
      [15, "hegemony"],
      [16, "none"],
      [20, "none"],
      [21, "insurgent"],
    ] as const) {
      assert.equal(classifyGalacticEndgameLadder(vp).winner, winner);
    }
  });

  it("resolves VAR-EO-14 only at the deadline, on the ladder, with host/query agreement", () => {
    const winners = new Set<string>();
    for (let count = 0; count <= 22; count += 1) {
      const early = withInsurgentPlanets(
        createGalacticTestState({
          turn: 19,
          variantFlags: { graduatedEndgameWithoutInstantVictory: true },
        }),
        count,
      );
      // Crossing 26 VP before the deadline does not end the match
      for (const window of ["end_of_hegemony_player_turn", "end_of_game_turn"] as const) {
        assert.equal(evaluateGalacticVictory(early, window), null);
      }
      const final = { ...early, turn: 20 };
      assert.equal(evaluateGalacticVictory(final, "end_of_hegemony_player_turn"), null);
      const outcome = evaluateGalacticVictory(final, "end_of_game_turn");
      const ladder = classifyGraduatedVpLadder(computeGalacticTerritorialVp(final, "insurgent"));
      assert.equal(outcome?.reason, "graduated_endgame_ladder");
      assert.equal(outcome?.ladderTier, ladder.tier);
      assert.equal(outcome?.winner, ladder.winner === "draw" ? "none" : ladder.winner);
      winners.add(outcome!.winner);

      const preview = explainGalacticVictory(victoryInput(final, "end_of_game_turn"));
      assert.equal(preview.kind, "exact");
      assert.equal(preview.value.projectedWinnerNow, outcome?.winner);
      assert.equal(preview.value.projectedLadderTier, outcome?.ladderTier);
    }
    assert.deepEqual([...winners].sort(), ["hegemony", "insurgent", "none"]);
  });

  const deadlineAst = (
    endOfGameScoring: Partial<NonNullable<VictoryConditionAstDef["endOfGameScoring"]>>,
  ): VictoryConditionAstDef => ({
    instantPredicates: [],
    endOfGameScoring: {
      id: "deadline",
      turnDeadline: 12,
      evaluationWindow: "end_of_game_turn",
      tieBreaker: "insurgent",
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "controlled_planets_weighted",
          subject: { kind: "all_planets" },
          weight: 1,
        },
      ],
      ...endOfGameScoring,
    },
    terminalPrecedence: ["deadline"],
  });

  it("awards a missed deadline threshold to the opposing role, not the tie breaker", () => {
    const victoryConditionAst = deadlineAst({
      deadlineScoreThreshold: { role: "insurgent", minScore: 10 },
    });
    const base = createGalacticTestState({ turn: 12, turnLimit: 12 });
    const state: GalacticState = { ...base, victoryConditionAst };
    assert.equal(evaluateGalacticVictory(state, "end_of_game_turn")?.winner, "hegemony");
    const preview = explainGalacticVictory({
      ...victoryInput(state, "end_of_game_turn"),
      victoryConditionAst,
    });
    assert.equal(preview.kind, "exact");
    assert.equal(preview.value.projectedWinnerNow, "hegemony");
  });

  it("reports unknown when omitted scoring inputs could change the winner", () => {
    const state = createGalacticTestState({ turn: 12, turnLimit: 12 });
    const full = victoryInput(state, "end_of_game_turn");
    const { intelMissionVpByRole: _intel, ...withoutIntel } = full;
    const intelAst = deadlineAst({
      deadlineScoreThreshold: { role: "insurgent", minScore: 1 },
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "intel_mission_vp_capped",
          subject: { kind: "role", role: "insurgent" },
          weight: 1,
          cap: 3,
        },
      ],
    });
    assert.deepEqual(explainGalacticVictory({ ...withoutIntel, victoryConditionAst: intelAst }), {
      kind: "unknown",
      reason: "incomplete_draft",
    });
    assert.equal(
      explainGalacticVictory({ ...full, victoryConditionAst: intelAst }).kind,
      "exact",
    );
    // A threshold above the cap cannot be reached, so the answer stays exact
    const unreachable = deadlineAst({
      ...intelAst.endOfGameScoring!,
      deadlineScoreThreshold: { role: "insurgent", minScore: 4 },
    });
    assert.equal(
      explainGalacticVictory({ ...withoutIntel, victoryConditionAst: unreachable }).kind,
      "exact",
    );

    const loyaltyAst = deadlineAst({
      deadlineScoreThreshold: { role: "insurgent", minScore: 1 },
      schedules: [
        {
          scoringRole: "insurgent",
          metric: "political_loyalty_delta",
          subject: { kind: "all_planets" },
          weight: 1,
        },
      ],
    });
    const planets = full.planets.map(({ initialLoyalty: _initial, ...p }) => p);
    assert.equal(
      explainGalacticVictory({ ...full, planets, victoryConditionAst: loyaltyAst }).kind,
      "unknown",
    );
  });
});

describe("Galactic audit — Resource Administration", () => {
  const pdbState = (hq: Partial<GalacticState["hq"]>) => {
    const base = createGalacticTestState({
      turn: 2,
      stage: "resource_administration",
      setupStage: "complete",
      insurgentResources: 50,
      hqMode: hq.mode ?? "fixed_baseline",
    });
    return {
      ...base,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "pdb_posture" as const,
      pdbPostureCompletedByRole: { hegemony: true, insurgent: false },
      hq: { ...base.hq, locationPlanetId: "p_05", locationEnvironId: "env_p_05", ...hq },
    };
  };
  const adjust = (action: string) =>
    ({
      kind: "galactic.adjustPdbPosture",
      role: "insurgent",
      adjustments: [{ planetId: "p_05", action }],
    }) as Parameters<typeof validateGalacticAction>[1];

  it("limits the HQ PDB exception to building or repairing a surviving HQ", () => {
    assert.equal(validateGalacticAction(pdbState({}), adjust("upgrade_level")).valid, true);
    assert.equal(validateGalacticAction(pdbState({}), adjust("set_down")).valid, false);
    assert.equal(
      validateGalacticAction(pdbState({ destroyed: true }), adjust("upgrade_level")).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(pdbState({ mode: "disabled" }), adjust("upgrade_level")).valid,
      false,
    );
    assert.equal(validateGalacticAction(pdbState({}), adjust("seize")).valid, false);
  });

  it("keeps a relocatable HQ hidden when its PDB changes, in state and in shared beats", () => {
    const start = pdbState({ mode: "relocatable_extension" });
    const upgraded = applyGalacticAction(start, adjust("upgrade_level"));
    assert.equal(upgraded.state.hq.revealed, false);
    assert.equal(upgraded.state.outcome, null);
    assert.equal(JSON.stringify(upgraded.beats).includes("p_05"), false);
    // The fixed baseline still discloses on an upgrade
    const fixed = applyGalacticAction(pdbState({}), adjust("upgrade_level"));
    assert.equal(fixed.state.hq.revealed, true);
  });

  it("does not leave Resource Administration before both seats finish", () => {
    const early = pdbState({});
    assert.throws(() => finishResourceAdministrationStage(early), /purchases and PDB posture/);
    assert.equal(
      finishResourceAdministrationStage(completeResourceAdministration(early)).state.stage,
      "strategic_assignment",
    );
  });

  it("skips taxation automatically when the scheduled province cannot be taxed", () => {
    const base: GalacticState = {
      ...createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" }),
      activeRole: "hegemony",
    };
    const taxable = resolveGalacticEventStage(base).state;
    assert.equal(buildGalacticPrompt(taxable, "p")?.kind, "galactic.declareTaxation");

    const lost = resolveGalacticEventStage({
      ...base,
      provinces: { ...base.provinces, prov_1: { ...base.provinces["prov_1"]!, capitalLost: true } },
    });
    assert.equal(lost.state.resourceAdminSubStage, "upkeep");
    assert.equal(buildGalacticPrompt(lost.state, "p")?.kind, "galactic.payUpkeep");
    assert.equal(lost.beats.at(-1)?.kind, "galactic.taxation_skipped");
  });

  it("previews upkeep selections with the authoritative membership and duplicate rules", () => {
    const preview = (selectedPaidUnitIds: readonly string[]) => {
      const res = explainUpkeepObligations({
        role: "hegemony",
        availableResources: 10,
        units: [{ unitId: "u1", templateId: "heg_vet", role: "hegemony", upkeepCost: 1 }],
        pdbs: [],
        forcePoolCounts: {},
        selectedPaidUnitIds,
      });
      assert.equal(res.kind, "exact");
      return res.value.selectionValid;
    };
    const base = createGalacticTestState({
      turn: 2,
      stage: "resource_administration",
      setupStage: "complete",
      hegemonyResources: 10,
    });
    const state: GalacticState = {
      ...base,
      resourceAdminSubStage: "upkeep",
      units: { u1: unit("u1", "heg_vet", "hegemony", "p_18", true) },
    };
    for (const [ids, expected] of [
      [["u1"], true],
      [["u1", "u1"], false],
      [["u_unknown"], false],
    ] as const) {
      assert.equal(preview(ids), expected);
      const host = validateGalacticAction(state, {
        kind: "galactic.payUpkeep",
        paidUnitIds: ids,
        paidPdbPlanetIds: [],
      });
      assert.equal(host.valid, expected);
    }
  });
});

describe("Galactic audit — HQ relocation arrival detection", () => {
  const arriving = (planet: Partial<GalacticState["planets"][string]>, seed = 1): GalacticState => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt2_hegemony",
      setupStage: "complete",
      hqMode: "relocatable_extension",
      seed,
    });
    return {
      ...base,
      planets: { ...base.planets, p_06: { ...base.planets["p_06"]!, ...planet } },
      hq: {
        ...base.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        inTransitDestinationPlanetId: "p_06",
        inTransitDestinationEnvironId: "env_p_06",
      },
    };
  };
  const detections = (planet: Partial<GalacticState["planets"][string]>, evasive: boolean) => {
    let count = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const res = runHegemonyCheckpoint(arriving(planet, seed), {
        relocationTransport: evasive
          ? { maneuver: 4, pilotNavigation: 4 }
          : { maneuver: 0, pilotNavigation: 1 },
      });
      if (res.beats.some((b) => b.kind === "detected_transport_arrival")) count += 1;
    }
    return count;
  };

  it("lets an operational PDB detect an arrival with no Hegemony units present", () => {
    // Evasion 1 against a Level 2 PDB shifts to the column where every die detects
    assert.equal(detections({ pdbLevel: 2, pdbStatus: "up" }, false), 60);
    const evasive = detections({ pdbLevel: 2, pdbStatus: "up" }, true);
    assert.ok(evasive > 0 && evasive < 60);
  });

  it("cannot detect without a hostile PDB or orbital strength, and then consumes no die", () => {
    for (const planet of [
      { pdbLevel: 2 as const, pdbStatus: "down" as const },
      {
        pdbLevel: 2 as const,
        pdbStatus: "up" as const,
        actualController: "insurgent" as const,
        controlState: "insurgent_controlled" as const,
      },
    ]) {
      const state = arriving(planet);
      const res = runHegemonyCheckpoint(state);
      assert.equal(res.state.hq.locationPlanetId, "p_06");
      assert.deepEqual(res.state.rng, state.rng);
    }
  });

  it("refuses to guess the transport ratings when detection is possible", () => {
    assert.throws(
      () => runHegemonyCheckpoint(arriving({ pdbLevel: 1, pdbStatus: "up" })),
      /relocationTransport/,
    );
  });
});

describe("Galactic audit — Atrocity opportunities", () => {
  const missionState = (): GalacticState => ({
    ...createGalacticTestState({ turn: 3, stage: "pt2_hegemony", setupStage: "complete" }),
    activeRole: "hegemony",
    subPhase: "missions",
    units: { u_elite: unit("u_elite", "heg_elite", "hegemony", "p_05", true) },
  });
  const open = (): GalacticState =>
    openAtrocityOpportunity(missionState(), {
      triggerRole: "insurgent",
      deciderRole: "hegemony",
      planetId: "p_05",
      environId: "env_p_05",
    }).state;
  const declare = {
    kind: "galactic.declareAtrocity",
    actorRole: "hegemony",
    unitId: "u_elite",
    atrocityKind: "devastate_environ",
    planetId: "p_05",
    environId: "env_p_05",
  } as const;

  it("prompts the deciding seat, which may declare once", () => {
    const state = open();
    const prompt = buildGalacticPrompt(state, "p");
    assert.equal(prompt?.kind, "galactic.declareAtrocity");
    assert.equal(prompt?.role, "hegemony");
    assert.equal(prompt?.passLabel, "Decline Atrocity");
    const after = applyGalacticAction(state, declare).state;
    assert.equal(after.environs["env_p_05"]?.devastated, true);
    assert.equal(buildGalacticPrompt(after, "p"), null);
  });

  it("closes the opportunity on decline and rejects the other seat", () => {
    const state = open();
    const decline = { kind: "galactic.declareAtrocity", actorRole: "hegemony", decline: true } as const;
    assert.equal(
      validateGalacticAction(state, { ...decline, actorRole: "insurgent" }).valid,
      false,
    );
    const after = applyGalacticAction(state, decline).state;
    assert.equal(after.environs["env_p_05"]?.devastated, false);
    assert.equal(buildGalacticPrompt(after, "p"), null);
    assert.equal(validateGalacticAction(after, declare).valid, false);
  });

  it("opens only inside a mission window and expires with it", () => {
    const params = { triggerRole: "insurgent", deciderRole: "hegemony", planetId: "p_05" } as const;
    assert.throws(() => openAtrocityOpportunity({ ...missionState(), subPhase: "movement" }, params));
    assert.throws(() => openAtrocityOpportunity(open(), params));
    const left = advanceGalacticSubPhase(open(), "end").state;
    assert.equal(left.atrocityOpportunity.active, false);
    assert.equal(buildGalacticPrompt(left, "p"), null);
  });
});

describe("Galactic audit — missions", () => {
  it("rejects unknown and inherited action kinds before seat lookup", () => {
    const state = createGalacticTestState({ stage: "pt2_hegemony", setupStage: "complete" });
    for (const kind of ["galactic.unknown", "constructor"]) {
      const malformed = { kind } as RevealSecretAction;
      assert.deepEqual(validateGalacticAction(state, malformed, "hegemony"), {
        valid: false, reason: "Unknown Galactic action kind.",
      });
      assert.throws(() => applyGalacticAction(state, malformed, "hegemony"), /Unknown Galactic/);
    }
  });

  it("binds unprompted questioning to the authenticated Hegemony seat", () => {
    const state: GalacticState = {
      ...createGalacticTestState({ turn: 3, stage: "pt2_hegemony", setupStage: "complete" }),
      activeRole: "hegemony", subPhase: "missions",
    };
    const action = {
      kind: "galactic.questionPrisoner", mode: "start",
      interrogatorId: "op_heg_1", prisonerId: "op_ins_prisoner",
    } as const;
    assert.equal(buildGalacticPrompt(state, "p"), null);
    assert.equal(validateGalacticAction(state, action, "insurgent").valid, false);
    assert.throws(() => applyGalacticAction(state, action, "insurgent"));
    assert.equal(validateGalacticAction(state, action, "hegemony").valid, true);
    assert.deepEqual(applyGalacticAction(state, action, "hegemony"), applyGalacticAction(state, action));
  });

  const questioning = (): GalacticState => {
    const base = createGalacticTestState({ turn: 3, stage: "pt2_hegemony", setupStage: "complete" });
    return applyGalacticAction(
      { ...base, activeRole: "hegemony", subPhase: "missions" },
      {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode: "start",
      },
    ).state;
  };

  it("rejects a missing or unknown questioning mode", () => {
    for (const mode of [undefined, "RESOLVE", "constructor"]) {
      const action = {
        kind: "galactic.questionPrisoner",
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
        mode,
      } as unknown as Parameters<typeof validateGalacticAction>[1];
      assert.equal(validateGalacticAction(questioning(), action).valid, false);
    }
  });

  it("never offers healing after a completed interrogation in the same Player Turn", () => {
    const completed = resolveQuestionPrisonerMissionCompletion(questioning(), {
      interrogatorId: "op_heg_1",
      prisonerId: "op_ins_prisoner",
    }).state;
    const ids = { interrogatorId: "op_heg_1", prisonerId: "op_ins_prisoner" } as const;
    let state = applyGalacticAction(completed, {
      kind: "galactic.questionPrisoner",
      ...ids,
      mode: "resolve",
    }).state;
    const wounds = state.operatives["op_ins_prisoner"]!.wounds;
    assert.ok(wounds > 0);
    state = applyGalacticAction(state, {
      kind: "galactic.questionPrisoner",
      ...ids,
      mode: "start",
    }).state;
    const heal = {
      kind: "galactic.questionPrisoner",
      ...ids,
      mode: "suspend_and_heal_choice",
      allowPrisonerHealing: true,
    } as const;
    const healing = validateGalacticAction(state, heal);
    if (healing.valid) state = applyGalacticAction(state, heal).state;
    assert.equal(state.operatives["op_ins_prisoner"]?.wounds, wounds);
  });

  const insurgentMissions = (insurgentResources = 20): GalacticState => ({
    ...createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
      insurgentResources,
    }),
    activeRole: "insurgent",
    subPhase: "missions",
  });

  it("emits identical shared beats whatever the private Insurgent balance is", () => {
    const beats = (balance: number) => {
      const theft = applyGalacticAction(
        resolveResourceTheftMissionCompletion(insurgentMissions(balance), {
          operativeId: "op_ins_1",
          targetPlanetId: "p_05",
        }).state,
        { kind: "galactic.resourceTheft", operativeId: "op_ins_1", targetPlanetId: "p_05" },
      );
      const withQuest: GalacticState = {
        ...insurgentMissions(balance),
        questCatalog: { q: { id: "q", rewardResources: 3 } },
      };
      const params = { questId: "q", operativeId: "op_ins_1", targetPlanetId: "p_05" } as const;
      const quest = applyGalacticAction(resolveSpecialQuestMissionCompletion(withQuest, params).state, {
        kind: "galactic.specialQuest",
        ...params,
      });
      const uprising = applyLocalUprisingMilitia(insurgentMissions(balance), {
        planetId: "p_05",
        environId: "env_p_05",
        militiaTemplateId: "ins_militia",
        militiaCount: 1,
        galacticResourceCredit: 5,
      });
      const destruction = applyTier3HqDestruction(insurgentMissions(balance));
      return [...theft.beats, ...quest.beats, ...uprising.beats, ...destruction.beats];
    };
    assert.deepEqual(beats(20), beats(73));
  });

  it("binds Galactic Intelligence to its operative, honouring negation and cancellation scope", () => {
    const state = insurgentMissions();
    assert.throws(() =>
      resolveGalacticIntelligenceCompletion(state, "insurgent", { operativeId: "op_heg_1" }),
    );
    const negated: GalacticState = {
      ...state,
      environs: {
        ...state.environs,
        env_p_05: {
          ...state.environs["env_p_05"]!,
          missionPhaseFlags: {
            blockEnemySearch: false,
            blockCreatures: false,
            blockBonusDraws: false,
            extraBonusDraws: 0,
            negatedMissionCodes: ["I"],
          },
        },
      },
    };
    assert.throws(
      () => resolveGalacticIntelligenceCompletion(negated, "insurgent", { operativeId: "op_ins_1" }),
      /negated/,
    );

    const pending = resolveGalacticIntelligenceCompletion(state, "insurgent", {
      operativeId: "op_ins_1",
    }).state;
    assert.equal(pending.pendingIntelRewardOrigin?.environId, "env_p_05");
    const negateAt = (planetId: PlanetId) =>
      executeGalacticEventEffects(
        pending,
        {
          id: "ge_negate",
          name: "Signal Blackout",
          targetPhase: "missions",
          visibility: "public",
          duration: "immediate",
          effects: [{ kind: "negate_mission", codes: ["I"], scope: "same_environ" }],
        },
        { planetId, environId: `env_${planetId}`, actorRole: "hegemony" },
      ).state;
    assert.equal(negateAt("p_18").pendingIntelRewardRole, "insurgent");
    assert.equal(negateAt("p_05").pendingIntelRewardRole, null);
  });

  it("exposes the striker's stack even when counterfire eliminates the striker", () => {
    const base = insurgentMissions();
    const striker = base.operatives["op_ins_1"]!;
    const state: GalacticState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: { ...striker, wounds: striker.maxEndurance - 1 },
        op_ins_2: { ...striker, id: "op_ins_2", detected: false },
      },
    };
    const target = {
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
      targetEnvironId: "env_p_05",
    } as const;
    const after = resolveOrbitalStrikeWithRoll(
      authorizeOrbitalStrikeAttempt(state, target).state,
      { kind: "galactic.orbitalStrike", ...target, attributeUsed: "navigation" },
      1,
    ).state;
    assert.equal(after.operatives["op_ins_1"]?.lane, "eliminated");
    assert.equal(after.operatives["op_ins_2"]?.detected, true);
  });

  it("treats inherited property names as unset quest flags", () => {
    const state: GalacticState = {
      ...insurgentMissions(),
      questCatalog: {
        first: { id: "first", setFlags: ["__proto__"] },
        gated: { id: "gated", requiredFlags: ["constructor"] },
        chained: { id: "chained", requiredFlags: ["__proto__"] },
      },
    };
    const params = (questId: string) =>
      ({ questId, operativeId: "op_ins_1", targetPlanetId: "p_05" }) as const;
    assert.throws(() => resolveSpecialQuestMissionCompletion(state, params("gated")), /flag/);
    assert.throws(() => resolveSpecialQuestMissionCompletion(state, params("chained")), /flag/);
    const done = applyGalacticAction(
      resolveSpecialQuestMissionCompletion(state, params("first")).state,
      { kind: "galactic.specialQuest", ...params("first") },
    ).state;
    assert.doesNotThrow(() => resolveSpecialQuestMissionCompletion(done, params("chained")));
  });
});

describe("Galactic audit — Strategic Assignment query", () => {
  it("does not lift restrictions before the next Strategic Assignment Stage resolves", () => {
    const ask = (turn: number, restrictionsLifted?: boolean) =>
      explainStrategicAssignment({
        turn,
        activeCard: null,
        hqDisclosedOnTurn: 5,
        ...(restrictionsLifted !== undefined ? { restrictionsLifted } : {}),
        deckExhausted: false,
        remainingCardsInQueue: 3,
      });
    const active = (res: ReturnType<typeof ask>) => {
      assert.equal(res.kind, "exact");
      return res.value.restrictionsActive;
    };
    assert.equal(active(ask(5)), true);
    assert.deepEqual(ask(6), { kind: "unknown", reason: "incomplete_draft" });
    assert.equal(active(ask(6, false)), true);
    assert.equal(active(ask(6, true)), false);
    assert.equal(active(ask(7)), false);
  });
});

describe("Galactic audit — per-seat Galactic Event choices & multi-stat", () => {
  it("redacts concealed opponent IDs per seat and enforces seat binding across multi-seat events", () => {
    const base: GalacticState = {
      ...createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" }),
      activeRole: "hegemony",
    };
    const state: GalacticState = {
      ...base,
      activeRole: "insurgent",
      units: {
        u_heg_a: unit("u_heg_a", "heg_vet", "hegemony", "p_18", false),
        u_heg_b: unit("u_heg_b", "heg_elite", "hegemony", "p_18", false),
      },
    };
    const eventDef: GalacticEventDef = {
      id: "ge_multiseat",
      name: "Cross-Seat Crisis",
      duration: "immediate",
      visibility: "public",
      targetPhase: "galactic_event",
      effects: [
        { kind: "eliminate_enemy_units", maxUnits: 1, targetScope: "planet", chooser: "phasing" },
        {
          kind: "choose_one",
          chooser: "non_phasing",
          onNoneFeasible: "skip",
          options: [
            {
              id: "opt_tax",
              effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
            },
            {
              id: "opt_aid",
              effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
            },
          ],
        },
      ],
    };

    const scope = { planetId: "p_18" as PlanetId, actorRole: "insurgent" as Role };
    const s0 = beginGalacticEventChoiceSession(state, eventDef, scope);
    const p0 = buildSeatGalacticEventPrompt(state, s0)!;
    assert.equal(p0.chooserRole, "insurgent");
    assert.equal(p0.choiceKind, "eliminate_enemy_units");
    assert.deepEqual(p0.options, [CONCEALED_CHOICE_ID]);

    // Mismatched event definition is rejected
    const wrongEvent = submitGalacticEventSeatChoice(
      state,
      { ...eventDef, id: "ge_other" },
      s0,
      { chooserRole: "insurgent", selectedIds: [CONCEALED_CHOICE_ID] },
    );
    assert.equal(wrongEvent.ok, false);

    // Wrong seat rejected
    const wrongSeat = submitGalacticEventSeatChoice(state, eventDef, s0, {
      chooserRole: "hegemony",
      selectedIds: [CONCEALED_CHOICE_ID],
    });
    assert.equal(wrongSeat.ok, false);

    // Concealed unit ID guess rejected identically to unknown ID
    const guess = submitGalacticEventSeatChoice(state, eventDef, s0, {
      chooserRole: "insurgent",
      selectedIds: ["u_heg_a"],
    });
    const bogus = submitGalacticEventSeatChoice(state, eventDef, s0, {
      chooserRole: "insurgent",
      selectedIds: ["u_nope"],
    });
    assert.equal(guess.ok, false);
    assert.deepEqual(guess, bogus);

    // Insurgent picks opaque concealed entry without repeating scope -> session retains scope
    const s1Res = submitGalacticEventSeatChoice(state, eventDef, s0, {
      chooserRole: "insurgent",
      selectedIds: [CONCEALED_CHOICE_ID],
    });
    assert.equal(s1Res.ok, true);
    if (!s1Res.ok) return;
    const p1 = buildSeatGalacticEventPrompt(state, s1Res.session)!;
    assert.equal(p1.chooserRole, "hegemony");
    assert.equal(p1.choiceKind, "choose_one");
    assert.deepEqual(p1.options, ["opt_tax", "opt_aid"]);

    const s2Res = submitGalacticEventSeatChoice(state, eventDef, s1Res.session, {
      chooserRole: "hegemony",
      selectedIds: ["opt_tax"],
    });
    assert.equal(s2Res.ok, true);
    if (!s2Res.ok) return;
    assert.equal(s2Res.session.pendingChoice, null);
    assert.ok(s2Res.session.result !== null);
    const finalState = s2Res.session.result.state;
    assert.equal(
      Object.values(finalState.units).filter((u) => u.status === "eliminated").length,
      1,
    );
    assert.equal(finalState.resources.hegemony, state.resources.hegemony + 2);

    // Authoritative replay with extracted selection maps reproduces the exact RNG state (single concealed draw)
    const extracted = extractGalacticEventSelectionMaps(s2Res.session);
    assert.deepEqual(extracted.chosenUnitIdsByEventId?.[eventDef.id], [CONCEALED_CHOICE_ID]);
    const replayed = executeGalacticEventEffects(state, eventDef, {
      ...scope,
      chosenUnitIds: extracted.chosenUnitIdsByEventId?.[eventDef.id] as readonly string[],
      chosenOptionId: extracted.chosenOptionIdByEventId?.[eventDef.id] as string,
    }).state;
    assert.deepEqual(replayed.rng, finalState.rng);
    assert.equal(replayed.rng.algorithm, "xoshiro128ss-v1");
    assert.equal(state.rng.algorithm, "xoshiro128ss-v1");
    assert.ok(replayed.rng.streams.setup.draws > state.rng.streams.setup.draws);
    assert.deepEqual(replayed.units, finalState.units);
  });

  it("rejects oversized named submissions so one seat cannot pre-fill an opposing seat's overlapping choice", () => {
    const base: GalacticState = {
      ...createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" }),
      activeRole: "hegemony",
    };
    const overlappingEvent: GalacticEventDef = {
      id: "ge_overlap",
      name: "Overlapping Directives",
      duration: "immediate",
      visibility: "public",
      targetPhase: "galactic_event",
      effects: [
        {
          kind: "choose_one",
          chooser: "phasing",
          onNoneFeasible: "skip",
          options: [
            {
              id: "shared_a",
              effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
            },
            {
              id: "shared_b",
              effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
            },
          ],
        },
        {
          kind: "choose_one",
          chooser: "non_phasing",
          onNoneFeasible: "skip",
          options: [
            {
              id: "shared_a",
              effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 1 }],
            },
            {
              id: "shared_b",
              effects: [{ kind: "adjust_resource", target: "insurgent", currency: "resources", delta: 3 }],
            },
          ],
        },
      ],
    };

    const s0 = beginGalacticEventChoiceSession(base, overlappingEvent);
    assert.equal(buildSeatGalacticEventPrompt(base, s0)?.chooserRole, "hegemony");

    // Oversized submission attempting to supply both seats' choices is rejected
    const oversized = submitGalacticEventSeatChoice(base, overlappingEvent, s0, {
      chooserRole: "hegemony",
      selectedIds: ["shared_a", "shared_a"],
    });
    assert.equal(oversized.ok, false);

    // Valid single submission advances to insurgent's own prompt
    const s1 = submitGalacticEventSeatChoice(base, overlappingEvent, s0, {
      chooserRole: "hegemony",
      selectedIds: ["shared_b"],
    });
    assert.equal(s1.ok, true);
    if (!s1.ok) return;
    assert.equal(buildSeatGalacticEventPrompt(base, s1.session)?.chooserRole, "insurgent");
    const s2 = submitGalacticEventSeatChoice(base, overlappingEvent, s1.session, {
      chooserRole: "insurgent",
      selectedIds: ["shared_b"],
    });
    assert.equal(s2.ok, true);
    if (!s2.ok) return;
    assert.equal(s2.session.result?.state.resources.hegemony, base.resources.hegemony + 2);
    assert.equal(s2.session.result?.state.resources.insurgent, base.resources.insurgent + 3);

    // Resuming a session with pre-existing selections in baseScope preserves them in replay and extracted maps
    const resumed = beginGalacticEventChoiceSession(base, overlappingEvent, {
      chosenOptionIds: ["shared_a"],
    });
    assert.equal(buildSeatGalacticEventPrompt(base, resumed)?.chooserRole, "insurgent");
    const resumedDone = submitGalacticEventSeatChoice(base, overlappingEvent, resumed, {
      chooserRole: "insurgent",
      selectedIds: ["shared_b"],
    });
    assert.equal(resumedDone.ok, true);
    if (!resumedDone.ok) return;
    assert.deepEqual(
      extractGalacticEventSelectionMaps(resumedDone.session).chosenOptionIdByEventId?.[
        overlappingEvent.id
      ],
      ["shared_a", "shared_b"],
    );
    assert.equal(resumedDone.session.result?.state.resources.hegemony, base.resources.hegemony + 1);
    assert.equal(
      resumedDone.session.result?.state.resources.insurgent,
      base.resources.insurgent + 3,
    );
  });

  it("supports multi-count subversion alternatives in per-seat event sessions", () => {
    const base = createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" });
    const state: GalacticState = {
      ...base,
      activeRole: "insurgent",
      unitTemplates: {
        ...base.unitTemplates,
        heg_elite: { ...base.unitTemplates["heg_elite"]!, category: "line" },
        heg_vet: { ...base.unitTemplates["heg_vet"]!, category: "militia" },
      },
      units: {
        u_e1: unit("u_e1", "heg_elite", "hegemony", "p_18", true),
        u_r1: unit("u_r1", "heg_vet", "hegemony", "p_18", true),
        u_r2: unit("u_r2", "heg_vet", "hegemony", "p_18", true),
      },
    };
    const subvertEvent: GalacticEventDef = {
      id: "ge_subvert_alt",
      name: "Defection Choice",
      duration: "immediate",
      visibility: "public",
      targetPhase: "galactic_event",
      effects: [
        {
          kind: "subvert_enemy_units",
          chooser: "non_phasing",
          removeOptions: [
            { unitCategory: "line", count: 1 },
            { unitCategory: "militia", count: 2 },
          ],
          spawnUnitCategory: "insurgent_garrison",
          matchEnvironType: true,
          onOverStack: "withhold",
        },
      ],
    };
    const s0 = beginGalacticEventChoiceSession(state, subvertEvent, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    });
    const p0 = buildSeatGalacticEventPrompt(state, s0)!;
    assert.equal(p0.chooserRole, "hegemony");
    assert.deepEqual(p0.allowedCounts, [1, 2]);
    // Selecting the 2-unit alternative succeeds
    const s1 = submitGalacticEventSeatChoice(state, subvertEvent, s0, {
      chooserRole: "hegemony",
      selectedIds: ["u_r1", "u_r2"],
    });
    assert.equal(s1.ok, true);
    if (!s1.ok) return;
    assert.equal(s1.session.result?.state.units["u_r1"]?.status, "eliminated");
    assert.equal(s1.session.result?.state.units["u_r2"]?.status, "eliminated");
    assert.equal(s1.session.result?.state.units["u_e1"]?.status, "on_map");
  });

  it("collects multiple modify_stat choices via chosenStats array through smoke-tiers and resolveGalacticEventStage", () => {
    const boost: Effect = {
      kind: "modify_stat",
      stat: "owner_choice",
      delta: 1,
      requireBasePositive: true,
      appliesTo: "owner",
      duration: "passive",
    };
    const multiStatEvent: GalacticEventDef = {
      id: "ge_multi_stat",
      name: "Dual Training Directive",
      duration: "immediate",
      visibility: "public",
      targetPhase: "galactic_event",
      effects: [boost, boost],
    };
    const base: GalacticState = {
      ...createGalacticTestState({ turn: 2, stage: "galactic_event", setupStage: "complete" }),
      activeRole: "hegemony",
    };
    const state: GalacticState = {
      ...base,
      activeRole: "hegemony",
      galacticEvents: {
        catalog: { [multiStatEvent.id]: multiStatEvent },
        drawPile: [multiStatEvent.id],
        activeEvents: [],
        resolvedEventIds: [],
      },
    };

    // Direct per-seat collection with two distinct stat picks
    const statQueue = ["intelligence", "navigation"];
    const collected = collectGalacticEventChoicesPerSeat(state, multiStatEvent, {
      insurgent: () => [statQueue.shift()!],
      hegemony: () => [statQueue.shift()!],
    });
    assert.equal(collected.prompts.length, 2);
    assert.deepEqual(collected.selections.chosenStatByEventId?.[multiStatEvent.id], [
      "intelligence",
      "navigation",
    ]);
    const resolvedDirect = resolveGalacticEventStage(state, collected.selections).state;
    assert.deepEqual(
      resolvedDirect.operatives["op_heg_1"]?.activeStatModifiers?.map((m) => m.stat),
      ["intelligence", "navigation"],
    );

    // smoke-tiers buildEventOptionsForState produces a multi-stat array and resolves cleanly
    const smokeOpts = buildEventOptionsForState(state);
    assert.ok(Array.isArray(smokeOpts.chosenStatByEventId?.[multiStatEvent.id]));
    assert.equal((smokeOpts.chosenStatByEventId?.[multiStatEvent.id] as readonly string[]).length, 2);
    const resolvedSmoke = resolveGalacticEventStage(state, smokeOpts).state;
    assert.equal(resolvedSmoke.operatives["op_heg_1"]?.activeStatModifiers?.length, 2);
  });
});

describe("Galactic audit — declarative open_atrocity_opportunity & checkpoint transport", () => {
  it("automatically opens an atrocity opportunity from a Galactic Event, prompts deciderRole, and expires on window close", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt2_hegemony", setupStage: "complete" });
    const missionState: GalacticState = {
      ...base,
      activeRole: "hegemony",
      subPhase: "missions",
      units: { u_elite: unit("u_elite", "heg_elite", "hegemony", "p_05", true) },
    };
    const eventDef: GalacticEventDef = {
      id: "ge_open_atrocity",
      name: "Escalation Directive",
      duration: "immediate",
      visibility: "public",
      targetPhase: "missions",
      effects: [{ kind: "open_atrocity_opportunity", decider: "hegemony", scope: "environ" }],
    };

    // Out-of-window execution is a safe no-op
    const outOfWindow = executeGalacticEventEffects(
      { ...missionState, subPhase: "movement" },
      eventDef,
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(outOfWindow.atrocityOpportunity.active, false);

    // Explicit scope: "environ" with missing or mismatched environ is a safe no-op (never broadens to planet)
    const missingEnv = executeGalacticEventEffects(missionState, eventDef, {
      planetId: "p_05",
      actorRole: "insurgent",
    }).state;
    assert.equal(missingEnv.atrocityOpportunity.active, false);
    const mismatchedEnv = executeGalacticEventEffects(missionState, eventDef, {
      planetId: "p_05",
      environId: "env_p_06",
      actorRole: "insurgent",
    }).state;
    assert.equal(mismatchedEnv.atrocityOpportunity.active, false);

    // In-window execution automatically opens opportunity and prompts deciderRole
    const opened = executeGalacticEventEffects(missionState, eventDef, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
    }).state;
    assert.equal(opened.atrocityOpportunity.active, true);
    assert.equal(opened.atrocityOpportunity.triggerRole, "insurgent");
    assert.equal(opened.atrocityOpportunity.deciderRole, "hegemony");
    assert.equal(opened.atrocityOpportunity.planetId, "p_05");
    assert.equal(opened.atrocityOpportunity.environId, "env_p_05");

    const prompt = buildGalacticPrompt(opened, "p_atr");
    assert.equal(prompt?.kind, "galactic.declareAtrocity");
    assert.equal(prompt?.role, "hegemony");

    // Host-bound wrong seat rejected
    assert.equal(
      validateGalacticAction(
        opened,
        { kind: "galactic.declareAtrocity", actorRole: "hegemony", decline: true },
        "insurgent",
      ).valid,
      false,
    );

    // Declaring succeeds
    const declared = applyGalacticAction(
      opened,
      {
        kind: "galactic.declareAtrocity",
        actorRole: "hegemony",
        unitId: "u_elite",
        atrocityKind: "devastate_environ",
        planetId: "p_05",
        environId: "env_p_05",
      },
      "hegemony",
    ).state;
    assert.equal(declared.environs["env_p_05"]?.devastated, true);
    assert.equal(buildGalacticPrompt(declared, "p_atr"), null);

    // Declining succeeds
    const declined = applyGalacticAction(
      opened,
      { kind: "galactic.declareAtrocity", actorRole: "hegemony", decline: true },
      "hegemony",
    ).state;
    assert.equal(declined.environs["env_p_05"]?.devastated, false);
    assert.equal(buildGalacticPrompt(declined, "p_atr"), null);

    // Window expiry closes the opportunity
    const expired = advanceGalacticSubPhase(opened, "end").state;
    assert.equal(expired.atrocityOpportunity.active, false);
    assert.equal(buildGalacticPrompt(expired, "p_atr"), null);
  });

  it("wires relocationTransport via buildCheckpointRelocationTransport so detectable relocatable HQ arrival never throws", () => {
    const base = createGalacticTestState({
      hqMode: "relocatable_extension",
      stage: "pt2_hegemony",
      setupStage: "complete",
    });
    const inTransit: GalacticState = {
      ...base,
      planets: {
        ...base.planets,
        p_06: {
          ...base.planets["p_06"]!,
          actualController: "hegemony",
          pdbLevel: 1,
          pdbStatus: "up",
        },
      },
      hq: {
        ...base.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        inTransitDestinationPlanetId: "p_06",
        inTransitDestinationEnvironId: "env_p_06",
        revealed: false,
      },
    };

    const transport = buildCheckpointRelocationTransport(inTransit);
    assert.ok(transport !== undefined);
    assert.ok(transport.maneuver >= 1);
    assert.ok(transport.pilotNavigation >= 1);

    // Without transport ratings, detectable arrival throws
    assert.throws(() => runHegemonyCheckpoint(inTransit), /relocationTransport/);

    // With buildCheckpointRelocationTransport, checkpoint completes cleanly and moves HQ to p_06
    const after = runHegemonyCheckpoint(inTransit, { relocationTransport: transport }).state;
    assert.equal(after.hq.locationPlanetId, "p_06");
    assert.equal(after.hq.locationEnvironId, "env_p_06");
    assert.equal(after.hq.inTransitDestinationPlanetId, null);
    assert.equal(after.hq.inTransitDestinationEnvironId, null);
  });

  it("preserves promptEveryChoice semantics across buildEventChoiceScope, applyActiveGalacticEventsForPhase, and resolveGalacticEventStage", () => {
    const eventDef: GalacticEventDef = {
      id: "gev_forced_then_overlap",
      name: "Forced Then Overlapping Choice",
      duration: "immediate",
      visibility: "public",
      targetPhase: "galactic_event",
      effects: [
        {
          kind: "choose_one",
          chooser: "phasing",
          onNoneFeasible: "skip",
          options: [
            {
              id: "same",
              effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 1 }],
            },
          ],
        },
        {
          kind: "choose_one",
          chooser: "phasing",
          onNoneFeasible: "skip",
          options: [
            {
              id: "same",
              effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 2 }],
            },
            {
              id: "other",
              effects: [{ kind: "adjust_resource", target: "hegemony", currency: "resources", delta: 10 }],
            },
          ],
        },
      ],
    };

    const activeEventDef: GalacticEventDef = {
      ...eventDef,
      id: "gev_forced_then_overlap_active",
      duration: "until_game_turn_end",
      targetPhase: "movement",
    };

    const base = createGalacticTestState({
      stage: "galactic_event",
      setupStage: "complete",
    });
    const startState: GalacticState = {
      ...base,
      resources: { ...base.resources, hegemony: 10 },
      galacticEvents: {
        ...base.galacticEvents,
        catalog: {
          ...base.galacticEvents.catalog,
          [eventDef.id]: eventDef,
          [activeEventDef.id]: activeEventDef,
        },
        drawPile: [eventDef.id],
        activeEvents: [
          {
            eventId: activeEventDef.id,
            name: activeEventDef.name,
            duration: activeEventDef.duration,
            drawnOnTurn: base.turn,
            targetPhase: activeEventDef.targetPhase,
          },
        ],
        firedEventKeysThisStage: [],
      },
    };

    // Per-seat collection skips the forced first choose_one and records only one selection for the second
    const deciders = {
      insurgent: (prompt: { readonly options: readonly string[] }) => {
        assert.deepEqual(prompt.options, ["same", "other"]);
        return ["same"];
      },
      hegemony: (prompt: { readonly options: readonly string[] }) => {
        assert.deepEqual(prompt.options, ["same", "other"]);
        return ["same"];
      },
    };
    const collected = collectGalacticEventChoicesPerSeat(startState, eventDef, deciders);
    assert.equal(collected.prompts.length, 1);
    assert.equal(collected.selections.chosenOptionIdByEventId?.[eventDef.id], "same");
    assert.equal(collected.selections.promptEveryChoiceByEventId?.[eventDef.id], true);
    assert.equal(collected.state.resources.hegemony, 13);

    // 1. Direct replay via buildEventChoiceScope + executeGalacticEventEffects matches state and RNG
    const replayedScope = buildEventChoiceScope(eventDef.id, collected.selections);
    assert.equal(replayedScope?.promptEveryChoice, true);
    const replayedDirect = executeGalacticEventEffects(startState, eventDef, replayedScope);
    assert.equal(replayedDirect.state.resources.hegemony, 13);
    assert.deepEqual(replayedDirect.state.rng, collected.state.rng);

    // 2. Replay through resolveGalacticEventStage (including byStage override) succeeds without throwing
    const replayedStage = resolveGalacticEventStage(startState, {
      byStage: { galactic_event: collected.selections },
    });
    assert.equal(replayedStage.state.resources.hegemony, 13);
    assert.deepEqual(replayedStage.state.rng, collected.state.rng);

    // 3. Replay through applyActiveGalacticEventsForPhase preserves promptEveryChoice too
    const activeCollected = collectGalacticEventChoicesPerSeat(startState, activeEventDef, deciders);
    const replayedActive = applyActiveGalacticEventsForPhase(
      startState,
      "movement",
      activeCollected.selections,
    );
    assert.equal(replayedActive.state.resources.hegemony, 13);

    const assignment: GalacticState = { ...startState, stage: "strategic_assignment" };
    const reveal = { kind: "galactic.revealAssignment" } as const;
    const forged = { ...reveal, chosenOptionIdByEventId: { [activeEventDef.id]: "other" } };
    assert.equal(validateGalacticAction(assignment, forged, "hegemony").valid, false);
    assert.throws(() => applyGalacticAction(assignment, forged, "hegemony"));
    const answer = {
      eventId: activeEventDef.id, chooserRole: "insurgent", selectedIds: ["same"],
    } as const;
    assert.equal(validateGalacticAction(assignment, reveal, "hegemony", [
      { ...answer, chooserRole: "hegemony" },
    ]).valid, false);
    assert.equal(validateGalacticAction(assignment, reveal, "hegemony", [answer]).valid, true);
    const assigned = applyGalacticAction(assignment, reveal, "hegemony", [answer]).state;
    assert.equal(assigned.resources.hegemony, 13);
    const replay = { ...reveal, ...activeCollected.selections };
    assert.equal(validateGalacticAction(assignment, replay).valid, true);
    assert.deepEqual(applyGalacticAction(assignment, replay).state, assigned);

    // 4. Legacy caller omitting promptEveryChoiceByEventId preserves legacy consumption (throws on unanswered second choice)
    const legacyScope = buildEventChoiceScope(eventDef.id, {
      chosenOptionIdByEventId: { [eventDef.id]: "same" },
    });
    assert.equal(legacyScope?.promptEveryChoice, undefined);
    assert.throws(() => executeGalacticEventEffects(startState, eventDef, legacyScope));
  });
});
