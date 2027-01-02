import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { CampaignPack } from "../../engine/core/campaign.js";
import type { ObservedState } from "../../engine/core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG, type RulesetConfig } from "../../engine/core/config.js";
import type {
  MissionCardFrame,
  MissionCleanupFrame,
  OperativeCombatFrame,
  SearchFrame,
} from "../../engine/core/frames.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { collectConcealedEnemyUnitIds, projectStateForSide } from "../../engine/core/projection/index.js";
import { projectPrompts } from "../../engine/core/projection/prompts.js";
import { runScheduler } from "../../engine/core/scheduler/runner.js";
import type { GameState } from "../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { compileRuleset, RulesCompilationError } from "../../engine/rules/compile.js";
import { evaluateCondition } from "../../engine/rules/effects/conditions.js";
import { executeEffects } from "../../engine/rules/effects/interpreter.js";
import { createInitialHqState, destroyHqTier2, initiateHqRelocation } from "../../engine/rules/hq/relocatable.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import {
  handleMissionCardFrame,
  handleMissionCleanupFrame,
} from "../../engine/rules/missions/handlers.js";
import { buildMissionProfile } from "../../engine/rules/missions/profiles.js";
import {
  buildOperativeCombatProfile,
  handleOperativeCombatFrame,
} from "../../engine/rules/operatives/combat.js";
import { buildSearchProfile, handleSearchFrame } from "../../engine/rules/operatives/search.js";
import { evaluateDominoCascade } from "../../engine/rules/province/domino.js";
import {
  creditProvinceForcePoints,
  deployProvinceReinforcement,
  getAuthoritativeForcePoints,
  purchaseProvinceUnits,
  upgradeProvincePdb,
} from "../../engine/rules/province/economy.js";
import { createInitialProvinceClock } from "../../engine/rules/province/fsm.js";
import { buildOrbitalDetectionProfile } from "../../engine/rules/province/orbital-detection.js";
import type { ProvinceState } from "../../engine/rules/province/types.js";
import { createRulesQuerySet } from "../../engine/rules/queries/index.js";
import {
  lookupBreakOffThresholdsBrowser,
  lookupSearchTable,
  operativeDiffBaseColumn,
} from "../../engine/rules/queries/tables.js";
import { previewDominoCascade } from "../../engine/rules/queries/province-queries.js";
import { createStarSystemGameState } from "../../engine/rules/setup.js";
import { createStarSystemKernel, createStarSystemSession } from "../../engine/rules/star-system.js";
import { resolveVariants } from "../../engine/rules/variants/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";
import { createTestGameState, createTestRuleContext, createTestServices } from "./effects/test-helpers.js";

function loadSandbox(): CampaignPack {
  const packDir = path.resolve(process.cwd(), "examples", "minimal-sandbox");
  const loaded = loadCampaignPackFromDir(packDir);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load minimal-sandbox");
  return loaded.value;
}

test("R-P1-1: Wiped-out I group is pruned, aborted, never scores intelObjective, and profile counts survivors only", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemSession(campaign, "scn_flashpoint", "r-p1-1").host.getStateSnapshot();
  const b = base.board!;
  const cardWithI = campaign.events.find((c) => c.urban.letters.includes("I"))!;

  // Put op_ins_01 and op_ins_02 in env_01 mission_stack in an I group with 1 letter already accumulated
  const groupId = "grp_i_wiped";
  let state: GameState = {
    ...base,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
        op_ins_02: { ...b.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" },
      },
      missionGroups: {
        [groupId]: {
          id: groupId,
          role: "insurgent",
          environId: "env_01",
          missionCode: "I",
          memberIds: ["op_ins_01", "op_ins_02"],
          isCamp: false,
          targetOperativeId: null,
          declaredPossessionIds: [],
          accumulatedLetters: 1,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
      },
    },
    actionDeck: { drawPile: [], discardPile: [], resolving: [cardWithI.id], reservedBonusBatches: {} },
  };

  // Kill one member via effect interpreter -> pruned from memberIds; profile only counts survivor
  const killOne = executeEffects(
    [{ kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "non_phasing" }],
    state,
    {
      ruleContext: kernel.context,
      actorRole: "hegemony",
      environId: "env_01",
      designatedTargetId: "op_ins_01",
    },
  );
  assert.deepEqual(killOne.state.board!.missionGroups[groupId]!.memberIds, ["op_ins_02"]);
  assert.equal(killOne.state.board!.missionGroups[groupId]!.aborted, false);

  // Verify buildMissionProfile computes maxGroupStat/groupSize from survivors only even if stale memberIds passed
  const profStale = buildMissionProfile(
    killOne.state,
    { environId: "env_01", missionCode: "I", role: "insurgent", memberIds: ["op_ins_01", "op_ins_02"] },
    kernel.context,
  );
  const profSurv = buildMissionProfile(
    killOne.state,
    { environId: "env_01", missionCode: "I", role: "insurgent", memberIds: ["op_ins_02"] },
    kernel.context,
  );
  assert.equal(profStale.bonusDraws, profSurv.bonusDraws);

  // Kill the last remaining member -> group is pruned to [] and marked aborted!
  const killTwo = executeEffects(
    [{ kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "non_phasing" }],
    killOne.state,
    {
      ruleContext: kernel.context,
      actorRole: "hegemony",
      environId: "env_01",
      designatedTargetId: "op_ins_02",
    },
  );
  assert.deepEqual(killTwo.state.board!.missionGroups[groupId]!.memberIds, []);
  assert.equal(killTwo.state.board!.missionGroups[groupId]!.aborted, true);

  // Even if card with I is processed AND cleanup runs, the wiped-out group NEVER scores intelObjective!
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_wiped",
    environId: "env_01",
    cardId: cardWithI.id,
    eventCursor: 1,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const afterCard = handleMissionCardFrame(killTwo.state, cardFrame, services, { kind: "enter" });
  assert.equal(afterCard.state.board!.intelObjective.insurgent, false);

  // Also test cleanup when group was NOT yet marked aborted (stale memberIds whose op is eliminated)
  const staleState: GameState = {
    ...killTwo.state,
    board: {
      ...killTwo.state.board!,
      missionGroups: {
        [groupId]: {
          ...killTwo.state.board!.missionGroups[groupId]!,
          memberIds: ["op_ins_01"],
          aborted: false,
          accumulatedLetters: 2,
        },
      },
    },
  };
  const cleanFrame: MissionCleanupFrame = {
    kind: "mission_cleanup",
    frameId: "clean_wiped",
    environId: "env_01",
    deferredCompletionGroupIds: [groupId],
    outstandingFailureRollGroupIds: [],
    cardsRestored: false,
    finalReshuffleDone: false,
  };
  const afterClean = handleMissionCleanupFrame(staleState, cleanFrame, services, { kind: "enter" });
  assert.equal(afterClean.state.board!.missionGroups[groupId]!.aborted, true);
  assert.equal(afterClean.state.board!.intelObjective.insurgent, false);
});

test("R-P1-2: 2 S Sabotage grants temporary reveal BEFORE missions.chooseTarget and expires grants after resolution", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemSession(campaign, "scn_flashpoint", "r-p1-2").host.getStateSnapshot();
  const b = base.board!;
  const cardWithS = campaign.events.find((c) => c.urban.letters.includes("S"))!;
  const hegMobileTpl = campaign.units.find((u) => u.role === "hegemony" && u.hiddenStrength === true)!;
  const templatesById = new Map(campaign.units.map((u) => [u.id, u]));

  const state: GameState = {
    ...base,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...b,
      planets: {
        ...b.planets,
        planet_01: { ...b.planets["planet_01"]!, controlState: "hegemony_controlled", pdbStatus: "down", pdbLevel: 1 },
      },
      units: {
        u_concealed_1: {
          id: "u_concealed_1",
          templateId: hegMobileTpl.id,
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
        u_concealed_2: {
          id: "u_concealed_2",
          templateId: hegMobileTpl.id,
          role: "hegemony",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
      },
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
      },
      missionGroups: {
        grp_sab: {
          id: "grp_sab",
          role: "insurgent",
          environId: "env_01",
          missionCode: "S",
          memberIds: ["op_ins_01"],
          isCamp: false,
          targetOperativeId: null,
          declaredPossessionIds: [],
          accumulatedLetters: 1,
          banked: false,
          aborted: false,
          searchedThisPhase: false,
          completed: false,
        },
      },
    },
    actionDeck: { drawPile: [], discardPile: [], resolving: [cardWithS.id], reservedBonusBatches: {} },
  };

  // Before sabotage triggers, both units are concealed from Insurgent
  const concealedBefore = collectConcealedEnemyUnitIds(state.board, "insurgent", {
    unitTemplatesById: templatesById,
    revealGrants: state.revealGrants ?? [],
  });
  assert.equal(concealedBefore.has("u_concealed_1"), true);
  assert.equal(concealedBefore.has("u_concealed_2"), true);

  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_sab_reveal",
    environId: "env_01",
    cardId: cardWithS.id,
    eventCursor: 1,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const step1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
  assert.equal(step1.step.kind, "await");
  if (step1.step.kind !== "await" || step1.step.decision.mode !== "single") return;
  assert.equal(step1.step.decision.prompt.kind, "missions.chooseTarget");

  // While missions.chooseTarget is pending, BOTH units have active RevealGrants for Insurgent (zero unrevealed ID leak!)
  const concealedDuring = collectConcealedEnemyUnitIds(step1.state.board, "insurgent", {
    unitTemplatesById: templatesById,
    revealGrants: step1.state.revealGrants ?? [],
  });
  assert.equal(concealedDuring.has("u_concealed_1"), false);
  assert.equal(concealedDuring.has("u_concealed_2"), false);
  const obsDuring = projectStateForSide(step1.state, "insurgent", {
    ruleset: kernel.context.ruleset.config,
    unitTemplatesById: templatesById,
  });
  const env1Mil = obsDuring.planets!.flatMap((p) => p.environs).find((e) => e.id === "env_01")!.military;
  assert.equal(env1Mil.filter((m) => m.kind === "revealed_unit" && m.role === "hegemony").length, 2);

  const prompt = projectPrompts({ ...step1.state, activeDecisionWindow: step1.step.decision }, "insurgent").visiblePrompts[0]!;
  const catalog = new LocalGameHost(step1.state, { kernel }).getRoleView("insurgent").catalog;
  const legacy = {
    kind: "missions.chooseTarget" as const,
    payload: { targetId: "u_concealed_1", choose_mission_target: "u_concealed_1" },
  };
  assert.equal(prompt.context["requiredCount"], 1);
  assert.ok(kernel.intents.validateIntent(obsDuring, prompt, legacy, catalog).valid);
  assert.ok(kernel.intents.validateIntent(obsDuring, prompt, {
    ...legacy, payload: { targetId: legacy.payload.targetId },
  }, catalog).valid);
  for (const marker of ["u_concealed_2", 1, {}]) {
    assert.equal(kernel.intents.validateIntent(obsDuring, prompt, {
      ...legacy, payload: { ...legacy.payload, choose_mission_target: marker },
    }, catalog).valid, false);
  }

  // Submit target choice -> u_concealed_1 eliminated (revealed per RUL-19), temporary grant expires, u_concealed_2 reconcealed!
  const step2 = handleMissionCardFrame(step1.state, step1.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: legacy,
  });
  assert.equal(step2.state.board!.units["u_concealed_1"]!.status, "eliminated");
  assert.equal(step2.state.board!.units["u_concealed_1"]!.revealed, true);
  assert.equal(step2.state.board!.units["u_concealed_2"]!.status, "on_map");
  const concealedAfter = collectConcealedEnemyUnitIds(step2.state.board, "insurgent", {
    unitTemplatesById: templatesById,
    revealGrants: step2.state.revealGrants ?? [],
  });
  assert.equal(concealedAfter.has("u_concealed_2"), true);
});

test("L-P1-1 & L-P2-4: setup rejects unsafe/excessive unit counts, pool limit overflows, duplicate transports, and multi-transport operatives", () => {
  const baseCampaign = loadSandbox();
  const baseScenario = baseCampaign.scenarios.find((s) => s.id === "scn_flashpoint")!;

  const makeWithScenario = (mutator: (s: typeof baseScenario) => typeof baseScenario): CampaignPack => ({
    ...baseCampaign,
    scenarios: baseCampaign.scenarios.map((s) => (s.id === baseScenario.id ? mutator(s) : s)),
  });

  // Non-safe / excessive integer count rejected BEFORE allocation
  assert.throws(
    () =>
      createStarSystemGameState({
        campaign: makeWithScenario((s) => ({
          ...s,
          startingForces: {
            ...s.startingForces,
            hegemony: {
              ...s.startingForces.hegemony,
              units: [{ unitTemplateId: "unit_heg_militia", count: 1e9 }],
            },
          },
        })),
        scenarioId: baseScenario.id,
        seed: 1,
      }),
    /Invalid starting unit count/,
  );

  // Aggregate across split entries exceeding faction unitPoolLimits rejected BEFORE allocation
  assert.throws(
    () =>
      createStarSystemGameState({
        campaign: makeWithScenario((s) => ({
          ...s,
          startingForces: {
            ...s.startingForces,
            hegemony: {
              ...s.startingForces.hegemony,
              units: [
                { unitTemplateId: "unit_heg_line", count: 4 },
                { unitTemplateId: "unit_heg_line", count: 4 }, // limit is 6
              ],
            },
          },
        })),
        scenarioId: baseScenario.id,
        seed: 2,
      }),
    /unitPoolLimits/,
  );

  // Duplicate starting transport ID rejected
  const firstInsTr = baseScenario.startingForces.insurgent.transportIds[0]!;
  assert.throws(
    () =>
      createStarSystemGameState({
        campaign: makeWithScenario((s) => ({
          ...s,
          startingForces: {
            ...s.startingForces,
            insurgent: {
              ...s.startingForces.insurgent,
              transportIds: [firstInsTr, firstInsTr],
            },
          },
        })),
        scenarioId: baseScenario.id,
        seed: 3,
      }),
    /Duplicate starting transport ID/,
  );

  // Multiple starting transports assigned to the same operative rejected
  const opId = baseScenario.startingForces.insurgent.operativeIds[0]!;
  const extraTrCampaign: CampaignPack = {
    ...baseCampaign,
    possessions: {
      ...baseCampaign.possessions,
      transports: [
        ...baseCampaign.possessions.transports,
        {
          id: "tr_ins_dup_owner_1",
          name: "Courier A",
          role: "insurgent",
          passengers: 4,
          maneuver: 3,
          ownerOperativeId: opId,
        },
        {
          id: "tr_ins_dup_owner_2",
          name: "Courier B",
          role: "insurgent",
          passengers: 4,
          maneuver: 3,
          ownerOperativeId: opId,
        },
      ],
    },
    scenarios: baseCampaign.scenarios.map((s) =>
      s.id === baseScenario.id
        ? {
            ...s,
            startingForces: {
              ...s.startingForces,
              insurgent: {
                ...s.startingForces.insurgent,
                transportIds: ["tr_ins_dup_owner_1", "tr_ins_dup_owner_2"],
              },
            },
          }
        : s,
    ),
  };
  assert.throws(
    () =>
      createStarSystemGameState({
        campaign: extraTrCampaign,
        scenarioId: baseScenario.id,
        seed: 4,
      }),
    /Multiple starting transports/,
  );
});

test("L-P1-3: Domino resolution and preview handle prototype-key population IDs like 'constructor' safely", () => {
  const planets = [
    {
      planetId: "p_src",
      loyalty: 0 as const,
      controlState: "hegemony_controlled" as const,
      isProvincialCapital: false,
      starFaringPopulations: ["constructor", "toString"],
    },
    {
      planetId: "p_dst",
      loyalty: 0 as const,
      controlState: "hegemony_controlled" as const,
      isProvincialCapital: false,
      starFaringPopulations: ["constructor"],
    },
  ];
  const res = evaluateDominoCascade(
    {
      family: "diplomacy_or_coup_shift_gte_2",
      sourcePlanetId: "p_src",
      direction: "toward_insurgent",
      shiftMagnitude: 2,
    },
    { planets, populationHomeworlds: {} },
  );
  assert.equal(res.triggered, true);
  assert.equal(res.shifts.length, 1);
  assert.equal(res.shifts[0]!.targetPlanetId, "p_dst");

  const prev = previewDominoCascade({
    family: "diplomacy_or_coup_shift_gte_2",
    sourcePlanetId: "p_src",
    direction: "toward_insurgent",
    shiftMagnitude: 2,
    planets,
    populationHomeworlds: {},
  });
  assert.equal(prev.kind, "exact");
  if (prev.kind === "exact") {
    assert.equal(prev.value.affectedPlanets.length, 1);
  }
});

test("U-P1-1, L-P2-7, L-P2-8, U-P2-12 & R-P2-3: Multi-step missions.assign, ops.begin_movement, and upgraded builders emit real catalog-labeled choices & reject/re-prompt invalid assignments", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const session = createStarSystemSession(campaign, "scn_flashpoint", "builders-test");
  const snap = session.host.getStateSnapshot();
  const catalog = session.host.getRoleView("insurgent").catalog;

  // Prepare an Insurgent mission state in env_01 with 2 ops, a usable camp, and a detected Hegemony op
  const misState: GameState = {
    ...snap,
    turn: 2,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...snap.board!,
      activeTurnPhase: "mission",
      environs: {
        ...snap.board!.environs,
        env_01: { ...snap.board!.environs["env_01"]!, hasInsurgentCamp: true, campUsableTurn: 1 },
      },
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: { ...snap.board!.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
        op_ins_02: { ...snap.board!.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" },
        op_heg_01: { ...snap.board!.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
      },
    },
  };
  const misHost = new LocalGameHost(misState, { kernel });
  const obs = misHost.getObservedState("insurgent");
  const prompt = {
    promptId: "p_mis_multi",
    role: "insurgent" as const,
    kind: "missions.assign" as const,
    context: { environId: "env_01", eligibleEnvironIds: ["env_01"] },
  };
  const legal = kernel.intents.legalFor(obs, prompt, catalog);
  assert.equal(legal.mode, "composed");
  if (legal.mode !== "composed") return;

  // Step 1 (auto-scoped to env_01): shows EVERY tier-filtered Insurgent mission code with disabledReason on ineligible ones AND camp options!
  const step1 = legal.builder.describe({});
  assert.equal(step1.step, "select_mission");
  const tierInsurgentCodes = catalog.missions
    .filter((m) => m.role === "insurgent" && m.availableTiers.includes("star_system"))
    .map((m) => m.code);
  for (const code of tierInsurgentCodes) {
    const opt = step1.options.find((o) => o.id === `mission_${code}`);
    assert.ok(opt !== undefined, `Expected mission option for code ${code}`);
    if (!opt.enabled) {
      assert.ok(typeof opt.disabledReason === "string" && opt.disabledReason.length > 0);
    }
  }
  assert.ok(step1.options.some((o) => o.id.startsWith("camp_")), "Expected Insurgent camp mission option");

  // Pick Assassination (A) -> select member -> select detected enemy target -> confirm_or_add -> build assignments[]!
  const aOpt = step1.options.find((o) => o.id === "mission_A" && o.enabled);
  assert.ok(aOpt !== undefined);
  const d1 = { ...(aOpt.data ?? {}) };
  const step2 = legal.builder.describe(d1);
  assert.equal(step2.step, "select_members");
  const soloOp1 = step2.options.find((o) => o.id === "solo_op_ins_01" && o.enabled);
  assert.ok(soloOp1 !== undefined);
  // Catalog-resolved character name (not raw ID)
  const op1Name = catalog.characters.find((c) => c.id === "op_ins_01")!.name;
  assert.ok(soloOp1.label.includes(op1Name));

  const d2 = { ...d1, ...(soloOp1.data ?? {}) };
  const step3 = legal.builder.describe(d2);
  assert.equal(step3.step, "select_target");
  const targetHeg1 = step3.options.find((o) => o.id === "target_op_heg_01");
  assert.ok(targetHeg1 !== undefined);

  const d3 = { ...d2, ...(targetHeg1.data ?? {}) };
  const step4 = legal.builder.describe(d3);
  assert.equal(step4.step, "confirm_or_add");
  assert.equal(step4.canCommit, true);
  assert.ok(step4.options.some((o) => o.id === "add_another"));
  const built = legal.builder.build(d3);
  assert.ok(built !== null);
  assert.equal(Array.isArray(built.payload["assignments"]), true);

  // R-P2-3: Invalid assignment (e.g. F with no friendly prisoners) is rejected by validateIntent AND re-prompted by phases.ts!
  const badAssign = kernel.intents.validateIntent(
    obs,
    prompt,
    { kind: "missions.assign", payload: { assignments: [{ environId: "env_01", missionCode: "F", memberIds: ["op_ins_01"] }] } },
    catalog,
  );
  assert.equal(badAssign.valid, false);
  const phaseRetry = kernel.phaseDriver.advance(misState, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.assign", payload: { assignments: [{ environId: "env_01", missionCode: "F", memberIds: ["op_ins_01"] }] } },
  });
  assert.equal(phaseRetry.step.kind, "await");
  if (phaseRetry.step.kind === "await" && phaseRetry.step.decision.mode === "single") {
    assert.equal(phaseRetry.step.decision.prompt.kind, "missions.assign");
  }

  // ops.begin_movement builder exposes real placements, repairBaseId, and voluntaryReductions with catalog names
  const bmPrompt = {
    promptId: "p_bm",
    role: "insurgent" as const,
    kind: "ops.begin_movement" as const,
    context: {
      turn: 1,
      eligiblePdbPlanetIds: ["planet_02"],
      dueReinforcements: [{ id: "reinf_1", unitTemplateId: "unit_ins_mobile_urban", count: 1, source: "turn" }],
      eligibleDestinationIds: ["env_03"],
    },
  };
  const bmState: GameState = {
    ...snap,
    turn: 1,
    board: {
      ...snap.board!,
      planets: {
        ...snap.board!.planets,
        planet_02: {
          ...snap.board!.planets["planet_02"]!,
          controlState: "insurgent_controlled",
          pdbLevel: 1,
          pdbStatus: "down",
        },
      },
    },
  };
  const bmObs = new LocalGameHost(bmState, { kernel }).getObservedState("insurgent");
  const bmLegal = kernel.intents.legalFor(bmObs, bmPrompt, catalog);
  assert.equal(bmLegal.mode, "composed");
  if (bmLegal.mode === "composed") {
    const bmDesc = bmLegal.builder.describe({});
    assert.ok(bmDesc.options.some((o) => o.id.startsWith("place_reinf_1_in_env_03")));
    assert.ok(bmDesc.options.some((o) => o.id === "repair_planet_02"));
    assert.ok(bmDesc.options.some((o) => o.id === "reduce_planet_02_to_0"));
    const placeOpt = bmDesc.options.find((o) => o.id === "place_reinf_1_in_env_03")!;
    const unitName = catalog.units.find((u) => u.id === "unit_ins_mobile_urban")!.name;
    assert.ok(placeOpt.label.includes(unitName));
  }
});

test("R-P2-1: Default strictly_subsequent_draw blocks R on same C,R card at loyalty -1; same_card_allowed permits it", () => {
  const campaign = loadSandbox();
  const baseCard = campaign.events[0]!;
  const crCard = {
    ...baseCard,
    id: "card_cr_test",
    urban: {
      ...baseCard.urban,
      letters: ["C" as const, "R" as const],
      event: { id: "noop_evt", tags: [], targetScope: "environ" as const, effects: [] },
    },
  };
  const customCampaign: CampaignPack = {
    ...campaign,
    events: [...campaign.events, crCard],
  };

  const runWithMode = (mode: "strictly_subsequent_draw" | "same_card_allowed") => {
    const cfg: RulesetConfig = {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      corrections: {
        ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections,
        sameCardLoyaltyAndRebellion: mode,
      },
    };
    const kernel = createStarSystemKernel(customCampaign, cfg);
    const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
    const snap = createStarSystemSession(customCampaign, "scn_flashpoint", "r-p2-1", {
      rulesetConfig: cfg,
    }).host.getStateSnapshot();
    const b = snap.board!;
    const state: GameState = {
      ...snap,
      activeTurnRole: "insurgent",
      phase: "mission",
      board: {
        ...b,
        planets: {
          ...b.planets,
          planet_01: { ...b.planets["planet_01"]!, controlState: "hegemony_controlled", loyalty: -1 },
        },
        operatives: {
          ...b.operatives,
          op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
          op_ins_02: { ...b.operatives["op_ins_02"]!, environId: "env_01", lane: "mission_stack" },
        },
        missionGroups: {
          grp_a_coup: {
            id: "grp_a_coup",
            role: "insurgent",
            environId: "env_01",
            missionCode: "C",
            memberIds: ["op_ins_01"],
            isCamp: false,
            targetOperativeId: null,
            declaredPossessionIds: [],
            accumulatedLetters: 3, // Reaching maxLetters 4 completes C immediately on this card, shifting loyalty -1 -> -2!
            banked: false,
            aborted: false,
            searchedThisPhase: false,
            completed: false,
          },
          grp_b_reb: {
            id: "grp_b_reb",
            role: "insurgent",
            environId: "env_01",
            missionCode: "R",
            memberIds: ["op_ins_02"],
            isCamp: false,
            targetOperativeId: null,
            declaredPossessionIds: [],
            accumulatedLetters: 0,
            banked: false,
            aborted: false,
            searchedThisPhase: false,
            completed: false,
          },
        },
      },
      actionDeck: { drawPile: [], discardPile: [], resolving: [crCard.id], reservedBonusBatches: {} },
    };

    let curState = state;
    let curFrame: MissionCardFrame = {
      kind: "mission_card",
      frameId: "mc_cr",
      environId: "env_01",
      cardId: crCard.id,
      eventCursor: 1,
      letterCursor: 0,
      processedTargetIds: [],
      pendingMultiGroupCompletionIds: [],
    };
    let pushedRebellion = false;
    for (let i = 0; i < 6; i += 1) {
      const res = handleMissionCardFrame(curState, curFrame, services, { kind: "enter" });
      curState = res.state;
      if (res.step.kind === "push" && res.step.child.kind === "rebellion_spawn") {
        pushedRebellion = true;
        break;
      }
      if (res.step.kind === "continue") {
        curFrame = res.step.frame as MissionCardFrame;
        continue;
      }
      break;
    }
    return { state: curState, pushedRebellion };
  };

  const strictRes = runWithMode("strictly_subsequent_draw");
  assert.equal(strictRes.state.board!.planets["planet_01"]!.loyalty, -2);
  assert.equal(strictRes.pushedRebellion, false);
  assert.equal(strictRes.state.board!.missionGroups["grp_b_reb"]!.completed, false);

  const sameCardRes = runWithMode("same_card_allowed");
  assert.equal(sameCardRes.pushedRebellion, true);
  assert.equal(sameCardRes.state.board!.missionGroups["grp_b_reb"]!.completed, true);
});

test("R-P2-2: Coup eligibility via group_any_min_stat is independent of memberIds ordering", () => {
  const campaign = loadSandbox();
  const lowIntChar = { ...campaign.characters[0]!, id: "op_low_int", role: "insurgent" as const, intelligence: 1 };
  const highIntChar = { ...campaign.characters[0]!, id: "op_high_int", role: "insurgent" as const, intelligence: 3 };
  const customCampaign: CampaignPack = {
    ...campaign,
    characters: [...campaign.characters, lowIntChar, highIntChar],
  };
  const kernel = createStarSystemKernel(customCampaign);
  const snap = createStarSystemSession(customCampaign, "scn_flashpoint", "r-p2-2").host.getStateSnapshot();
  const envWithCoup = customCampaign.galaxy.systems
    .flatMap((s) => s.planets)
    .flatMap((p) => p.environs)
    .find((e) => e.coupRating !== null)!;
  const planetId = snap.board!.environs[envWithCoup.id]!.planetId;
  const state: GameState = {
    ...snap,
    board: {
      ...snap.board!,
      planets: {
        ...snap.board!.planets,
        [planetId]: { ...snap.board!.planets[planetId]!, controlState: "hegemony_controlled", coupMarker: false },
      },
      operatives: {
        ...snap.board!.operatives,
        op_low_int: {
          id: "op_low_int",
          role: "insurgent",
          environId: envWithCoup.id,
          lane: "mission_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
        op_high_int: {
          id: "op_high_int",
          role: "insurgent",
          environId: envWithCoup.id,
          lane: "mission_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          movedThisSegment: false,
          guardedById: null,
          transportId: null,
          activeModifiers: [],
        },
      },
    },
  };

  const forward = buildMissionProfile(
    state,
    { environId: envWithCoup.id, missionCode: "C", role: "insurgent", memberIds: ["op_low_int", "op_high_int"] },
    kernel.context,
  );
  const reversed = buildMissionProfile(
    state,
    { environId: envWithCoup.id, missionCode: "C", role: "insurgent", memberIds: ["op_high_int", "op_low_int"] },
    kernel.context,
  );
  assert.equal(forward.eligible, true);
  assert.equal(reversed.eligible, true);
});

test("R-P2-4: ops.reorganize preserves detection on mission_stack ops, clears detection only from military_stack, and re-prompts remaining Environs", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const snap = createStarSystemSession(campaign, "scn_flashpoint", "r-p2-4").host.getStateSnapshot();
  const b = snap.board!;
  const state: GameState = {
    ...snap,
    activeTurnRole: "insurgent",
    phase: "movement",
    board: {
      ...b,
      activeTurnPhase: "movement",
      units: {
        u_ins_1: {
          id: "u_ins_1",
          templateId: "unit_ins_mobile_urban",
          role: "insurgent",
          environId: "env_01",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
        u_ins_2: {
          id: "u_ins_2",
          templateId: "unit_ins_mobile_urban",
          role: "insurgent",
          environId: "env_02",
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: true,
        },
      },
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack", detected: true },
        op_ins_02: { ...b.operatives["op_ins_02"]!, environId: "env_02", lane: "military_stack", detected: true },
      },
    },
  };

  // End movement -> prompts ops.reorganize for env_01
  const s1 = kernel.phaseDriver.advance(state, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "ops.move", payload: { pass: true } },
  });
  assert.equal(s1.step.kind, "await");
  if (s1.step.kind !== "await" || s1.step.decision.mode !== "single") return;
  assert.equal(s1.step.decision.prompt.kind, "ops.reorganize");
  assert.equal(s1.step.decision.prompt.context["environId"], "env_01");

  // Reorganize env_01 listing op_ins_01 (already in mission_stack & detected=true) -> MUST stay detected=true AND re-prompt env_02!
  const s2 = kernel.phaseDriver.advance(s1.state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "ops.reorganize",
      payload: { environId: "env_01", missionStackOperativeIds: ["op_ins_01"], militaryStackOperativeIds: [] },
    },
  });
  assert.equal(s2.state.board!.operatives["op_ins_01"]!.detected, true);
  assert.equal(s2.step.kind, "await");
  if (s2.step.kind !== "await" || s2.step.decision.mode !== "single") return;
  assert.equal(s2.step.decision.prompt.kind, "ops.reorganize");
  assert.equal(s2.step.decision.prompt.context["environId"], "env_02");

  // Reorganize env_02 moving op_ins_02 from military_stack -> mission_stack -> clears detected=false and exits to reaction!
  const s3 = kernel.phaseDriver.advance(s2.state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "ops.reorganize",
      payload: { environId: "env_02", missionStackOperativeIds: ["op_ins_02"], militaryStackOperativeIds: [] },
    },
  });
  assert.equal(s3.state.board!.operatives["op_ins_02"]!.lane, "mission_stack");
  assert.equal(s3.state.board!.operatives["op_ins_02"]!.detected, false);
  assert.equal(s3.state.board!.activeTurnPhase, "reaction");
});

test("R-P2-5: SearchFrame filters hidingOps by targetGroupId and includes targetGroupId in search.respond context", () => {
  const ctx = createTestRuleContext();
  const services = { context: ctx, profiles: {}, modifiers: {} };
  const base = createTestGameState({
    operatives: {
      op_ins_1: {
        id: "op_ins_1",
        role: "insurgent",
        environId: "env_urban",
        lane: "mission_stack",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
      op_ins_2: {
        id: "op_ins_2",
        role: "insurgent",
        environId: "env_urban",
        lane: "mission_stack",
        wounds: 0,
        detected: false,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
      op_heg_1: {
        id: "op_heg_1",
        role: "hegemony",
        environId: "env_urban",
        lane: "military_stack",
        wounds: 0,
        detected: true,
        actedThisTurn: false,
        disabledThisPhase: false,
        movedThisSegment: false,
        guardedById: null,
        transportId: null,
        activeModifiers: [],
      },
    },
    units: {
      u_heg_big: {
        id: "u_heg_big",
        templateId: "u_heg_line",
        role: "hegemony",
        environId: "env_urban",
        status: "on_map",
        originEnvironId: null,
        movedThisSegment: false,
        reactedThisSegment: false,
        revealed: true,
      },
    },
    missionGroups: {
      grp_target: {
        id: "grp_target",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "D",
        memberIds: ["op_ins_1"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
      grp_other: {
        id: "grp_other",
        role: "insurgent",
        environId: "env_urban",
        missionCode: "I",
        memberIds: ["op_ins_2"],
        isCamp: false,
        targetOperativeId: null,
        declaredPossessionIds: [],
        accumulatedLetters: 0,
        banked: false,
        aborted: false,
        searchedThisPhase: false,
        completed: false,
      },
    },
  });

  // Override search table to auto-found so combat pushes deterministically
  const foundCtx = {
    ...ctx,
    ruleset: {
      ...ctx.ruleset,
      config: {
        ...ctx.ruleset.config,
        tableOverrides: { search: { "2-3:2-3": "Found", "4-5:2-3": "Found", "6-7:2-3": "Found", "4-5:4-6": "Found", "6-7:4-6": "Found", "2-3:4-6": "Found" } },
      },
    },
  };
  const foundServices = createTestServices(foundCtx);
  const frame: SearchFrame = {
    kind: "search",
    frameId: "srch_grp",
    searchingRole: "hegemony",
    targetEnvironId: "env_urban",
    targetGroupId: "grp_target",
    remainingSearchTypes: ["military"],
    chosenOrder: [],
    detachedOperativeIds: [],
    revealedMilitaryGrantIds: [],
    consumedSearcherIds: [],
    returnStage: "choose_order",
  };
  const s1 = handleSearchFrame(base, frame, foundServices, {
    kind: "action",
    role: "hegemony",
    action: { kind: "search.declare", payload: { searchType: "military" } },
  });
  assert.equal(s1.step.kind, "await");
  if (s1.step.kind !== "await" || s1.step.decision.mode !== "single") return;
  assert.equal(s1.step.decision.prompt.kind, "search.respond");
  assert.equal(s1.step.decision.prompt.context["targetGroupId"], "grp_target");

  const s2 = handleSearchFrame(s1.state, s1.step.frame as SearchFrame, foundServices, {
    kind: "action",
    role: "insurgent",
    action: { kind: "search.respond", payload: { declaredItemIds: [] } },
  });
  assert.equal(s2.step.kind, "push");
  if (s2.step.kind === "push" && s2.step.child.kind === "operative_combat") {
    // ONLY grp_target's member op_ins_1 is in defenderIds (never grp_other's op_ins_2!)
    assert.deepEqual(s2.step.child.defenderIds, ["op_ins_1"]);
  }
});

test("R-P2-6: Per-Environ Mission Phase lets Gather Information (I) in Environ 1 unlock Assassination (A) in Environ 2", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const snap = createStarSystemSession(campaign, "scn_flashpoint", "r-p2-6").host.getStateSnapshot();
  const b = snap.board!;
  const cardWithI = campaign.events.find((c) => c.urban.letters.includes("I"))!;

  // Insurgent has op_ins_01 in env_01 and op_ins_02 in env_02 (same planet_01); Hegemony has UNDETECTED op_heg_01 in env_02!
  const state: GameState = {
    ...snap,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...b,
      activeTurnPhase: "mission",
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
        op_ins_02: { ...b.operatives["op_ins_02"]!, environId: "env_02", lane: "mission_stack" },
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_02", lane: "mission_stack", detected: false },
      },
      possessions: Object.fromEntries(
        Object.entries(b.possessions).map(([id, p]) => [id, { ...p, zone: "deck" as const, ownerOperativeId: null }]),
      ),
      transports: Object.fromEntries(
        Object.entries(b.transports).map(([id, t]) => [id, { ...t, zone: "deck" as const, environId: null, ownerOperativeId: null }]),
      ),
    },
    actionDeck: { drawPile: [cardWithI.id], discardPile: [], resolving: [], reservedBonusBatches: {} },
  };

  // 1. Entering Mission Phase prompts missions.chooseEnviron with [env_01, env_02]
  const stepChoose = kernel.phaseDriver.advance(state, services);
  assert.equal(stepChoose.step.kind, "await");
  if (stepChoose.step.kind !== "await" || stepChoose.step.decision.mode !== "single") return;
  assert.equal(stepChoose.step.decision.prompt.kind, "missions.chooseEnviron");

  // 2. Choose env_01 -> prompts missions.assign scoped ONLY to env_01
  const stepAssign1 = kernel.phaseDriver.advance(stepChoose.state, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.chooseEnviron", payload: { environId: "env_01" } },
  });
  assert.equal(stepAssign1.step.kind, "await");
  if (stepAssign1.step.kind !== "await" || stepAssign1.step.decision.mode !== "single") return;
  assert.equal(stepAssign1.step.decision.prompt.kind, "missions.assign");
  assert.equal(stepAssign1.step.decision.prompt.context["environId"], "env_01");

  // 3. Assign I in env_01 -> launches mission_environ for env_01
  const stepLaunch1 = kernel.phaseDriver.advance(stepAssign1.state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "missions.assign",
      payload: { assignments: [{ environId: "env_01", missionCode: "I", memberIds: ["op_ins_01"] }] },
    },
  });
  assert.equal(stepLaunch1.step.kind, "continue");
  if (stepLaunch1.step.kind !== "continue" || stepLaunch1.step.frame.kind !== "mission_environ") return;

  // Simulate Gather Information (I) detecting enemy operatives on planet_01 (incl. op_heg_01 in env_02)
  const detectedState: GameState = {
    ...stepLaunch1.state,
    board: {
      ...stepLaunch1.state.board!,
      operatives: {
        ...stepLaunch1.state.board!.operatives,
        op_heg_01: { ...stepLaunch1.state.board!.operatives["op_heg_01"]!, detected: true },
      },
      missionGroups: Object.fromEntries(
        Object.entries(stepLaunch1.state.board!.missionGroups).map(([id, g]) => [id, { ...g, completed: true }]),
      ),
    },
  };

  // 4. Complete mission_environ -> stabilization -> prompts missions.assign for env_02 where Assassination (A) is now ELIGIBLE!
  const stepStab = kernel.phaseDriver.advance(detectedState, services, {
    kind: "child_complete",
    result: { frameId: stepLaunch1.step.frame.frameId, kind: "mission_environ", status: "completed", payload: { environId: "env_01" } },
  });
  assert.equal(stepStab.step.kind, "continue");
  let stepAssign2 = kernel.phaseDriver.advance(stepStab.state, services, {
    kind: "child_complete",
    result: { frameId: "stab_1", kind: "stabilization", status: "completed", payload: {} },
  });
  if (
    stepAssign2.step.kind === "await" &&
    stepAssign2.step.decision.mode === "single" &&
    stepAssign2.step.decision.prompt.kind === "missions.chooseEnviron"
  ) {
    stepAssign2 = kernel.phaseDriver.advance(stepAssign2.state, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseEnviron", payload: { environId: "env_02" } },
    });
  }
  assert.equal(stepAssign2.step.kind, "await");
  if (stepAssign2.step.kind !== "await" || stepAssign2.step.decision.mode !== "single") return;
  assert.equal(stepAssign2.step.decision.prompt.kind, "missions.assign");
  assert.equal(stepAssign2.step.decision.prompt.context["environId"], "env_02");

  // Assassination (A) on op_heg_01 is now legal in env_02!
  const stepAssign2Res = kernel.phaseDriver.advance(stepAssign2.state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "missions.assign",
      payload: {
        assignments: [{ environId: "env_02", missionCode: "A", memberIds: ["op_ins_02"], targetOperativeId: "op_heg_01" }],
      },
    },
  });
  assert.equal(stepAssign2Res.step.kind, "continue");
  assert.ok(
    Object.values(stepAssign2Res.state.board!.missionGroups).some(
      (g) => g.environId === "env_02" && g.missionCode === "A" && g.targetOperativeId === "op_heg_01",
    ),
  );
});

test("R-P2-7: subvert_enemy_units, kill_operatives, wound_operative, free_prisoners, and event.chooseOption emit choose_target_prompt when >1 candidate exists", () => {
  const ctx = createTestRuleContext();
  const base = createTestGameState({
    units: {
      u_m1: { id: "u_m1", templateId: "u_heg_mil", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true },
      u_m2: { id: "u_m2", templateId: "u_heg_mil", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true },
    },
    operatives: {
      op_ins_1: { id: "op_ins_1", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_ins_2: { id: "op_ins_2", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_pris_1: { id: "op_pris_1", role: "insurgent", environId: "env_urban", lane: "prisoner", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: "u_m1", transportId: null, activeModifiers: [] },
      op_pris_2: { id: "op_pris_2", role: "insurgent", environId: "env_urban", lane: "prisoner", wounds: 0, detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: "u_m1", transportId: null, activeModifiers: [] },
    },
    missionGroups: {
      grp_1: { id: "grp_1", role: "insurgent", environId: "env_urban", missionCode: "T", memberIds: ["op_ins_1", "op_ins_2"], isCamp: false, targetOperativeId: null, declaredPossessionIds: [], accumulatedLetters: 0, banked: false, aborted: false, searchedThisPhase: false, completed: false },
    },
  });

  // 1. subvert_enemy_units with 2 militia -> prompts non_phasing (hegemony)
  const sub = executeEffects(
    [{ kind: "subvert_enemy_units", chooser: "non_phasing", removeOptions: [{ unitCategory: "militia", count: 1 }], spawnUnitCategory: "insurgent_garrison", matchEnvironType: true, onOverStack: "withhold" }],
    base,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban", deferPlayerChoices: true },
  );
  assert.equal(sub.sideEffects[0]?.kind, "choose_target_prompt");
  if (sub.sideEffects[0]?.kind === "choose_target_prompt") {
    assert.equal(sub.sideEffects[0].chooserRole, "hegemony");
    assert.deepEqual(sub.sideEffects[0].eligibleTargetIds, ["u_m1", "u_m2"]);
  }

  // 2. free_prisoners with 2 prisoners & maxCount 1 -> prompts actor
  const free = executeEffects(
    [{ kind: "free_prisoners", maxCount: 1, scope: "environ" }],
    base,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban", deferPlayerChoices: true },
  );
  assert.equal(free.sideEffects[0]?.kind, "choose_target_prompt");
  if (free.sideEffects[0]?.kind === "choose_target_prompt") {
    assert.equal(free.sideEffects[0].targetKind, "prisoner");
    assert.deepEqual(free.sideEffects[0].eligibleTargetIds, ["op_pris_1", "op_pris_2"]);
  }

  // 3. kill_operatives count: 1 on 2-member group -> prompts chooser
  const kill = executeEffects(
    [{ kind: "kill_operatives", scope: "mission_group", count: 1, chooser: "phasing" }],
    base,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban", groupId: "grp_1", deferPlayerChoices: true },
  );
  assert.equal(kill.sideEffects[0]?.kind, "choose_target_prompt");
  if (kill.sideEffects[0]?.kind === "choose_target_prompt") {
    assert.deepEqual(kill.sideEffects[0].eligibleTargetIds, ["op_ins_1", "op_ins_2"]);
  }

  // 4. wound_operative (accident_wound) on 2-member environ -> prompts phasing player
  const wound = executeEffects(
    [{ kind: "wound_operative", target: "any_mission_operative_in_environ", wounds: 1, chooser: "phasing" }],
    base,
    { ruleContext: ctx, actorRole: "insurgent", environId: "env_urban", groupId: "grp_1", deferPlayerChoices: true },
  );
  assert.equal(wound.sideEffects[0]?.kind, "choose_target_prompt");
  if (wound.sideEffects[0]?.kind === "choose_target_prompt") {
    assert.deepEqual(wound.sideEffects[0].eligibleTargetIds, ["op_ins_1", "op_ins_2"]);
  }
});

test("R-P2-8: Item stat bonuses apply to owner BEFORE taking max() across the group (0+1 vs 4 -> 4, not 5)", () => {
  const ctx = createTestRuleContext();
  const baseCampaign = ctx.campaign;
  const customCampaign: CampaignPack = {
    ...baseCampaign,
    characters: [
      ...baseCampaign.characters,
      { id: "op_zero", name: "Novice", role: "insurgent", combat: 1, endurance: 3, intelligence: 0, leadership: 0, diplomacy: 0, navigation: 1 },
      { id: "op_four", name: "Veteran", role: "insurgent", combat: 2, endurance: 4, intelligence: 4, leadership: 2, diplomacy: 4, navigation: 2 },
    ],
    possessions: {
      ...baseCampaign.possessions,
      possessions: [
        ...baseCampaign.possessions.possessions,
        {
          id: "pos_dip_int_plus1",
          name: "Personal Comlink",
          classificationByProfile: {
            faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
            as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          },
          modes: [
            {
              id: "boost",
              label: "+1 Dip/Int",
              trigger: "passive",
              durability: { kind: "permanent" },
              effects: [
                { kind: "modify_stat", stat: "diplomacy", delta: 1, appliesTo: "owner", duration: "passive" },
                { kind: "modify_stat", stat: "intelligence", delta: 1, appliesTo: "owner", duration: "passive" },
              ],
            },
          ],
        },
      ],
    },
  };
  const customCtx = { ...ctx, campaign: customCampaign };
  const state = createTestGameState({
    planets: {
      planet_01: { id: "planet_01", controlState: "hegemony_controlled", loyalty: 0, coupMarker: false, pdbLevel: 1, pdbStatus: "up", popularSurgeEnvironId: null, environIds: ["env_urban"] },
    },
    operatives: {
      op_zero: { id: "op_zero", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_four: { id: "op_four", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
    },
    possessions: {
      pos_dip_int_plus1: { id: "pos_dip_int_plus1", zone: "owned", ownerOperativeId: "op_zero", confiscatedByRole: null, usedThisPhaseCount: {}, declaredInContext: null },
    },
  });

  // Mission Diplomacy bonus draws: max(0+1, 4) = 4, +1 extra op, +0 loyalty = 5 (NOT 6!)
  const misProf = buildMissionProfile(
    state,
    { environId: "env_urban", missionCode: "D", role: "insurgent", memberIds: ["op_zero", "op_four"], declaredItemIds: ["pos_dip_int_plus1"] },
    customCtx,
  );
  assert.equal(misProf.bonusDraws, 5);

  // Search Hiding maxIntelligence: max(0+1, 4) = 4 (NOT 5!)
  const srcProf = buildSearchProfile(
    state,
    { environId: "env_urban", searchType: "military", searchingRole: "hegemony", declaredItemIds: ["pos_dip_int_plus1"] },
    customCtx,
  );
  assert.equal(srcProf.maxIntelligence, 4);
});

test("R-P2-9, R-P2-10 & U-P2-9: explainVictory reads eliminatedOperativeCountsByRole; previewBreakOff uses real column/unknown; previewContinueMission restricts Rebellion copy & uses real draws", () => {
  const queries = createRulesQuerySet();
  const catalog = createSyntheticPublicCatalog();
  const baseView = DECISION_FIXTURES["ops.move"].observed;

  // R-P2-9: explainVictory uses eliminatedOperativeCountsByRole
  const viewWithElim = {
    ...baseView,
    eliminatedOperativeCountsByRole: { hegemony: 2, insurgent: 1 },
  } as ObservedState;
  const vicBase = queries.explainVictory(baseView, catalog);
  const vicElim = queries.explainVictory(viewWithElim, catalog);
  assert.equal(vicBase.kind, "exact");
  assert.equal(vicElim.kind, "exact");
  if (vicBase.kind === "exact" && vicElim.kind === "exact") {
    const expectedDelta =
      2 * catalog.victorySchedule.killedEnemyOperative +
      1 * catalog.victorySchedule.killedFriendlyOperative;
    assert.equal(vicElim.value.insurgentVp - vicBase.value.insurgentVp, expectedDelta);
    assert.equal(vicElim.value.contributions?.losses, expectedDelta);
    assert.ok(vicElim.value.contributions);
    assert.equal(Object.values(vicElim.value.contributions).reduce((sum, n) => sum + n, 0), vicElim.value.insurgentVp);
  }

  // R-P2-10: previewBreakOff returns unknown when combat inputs missing; computes real column when provided
  const boMissing = queries.previewBreakOff(baseView, catalog, { environId: "env_01", attempt: "all" });
  assert.equal(boMissing.kind, "unknown");
  const boHighCol = queries.previewBreakOff(baseView, catalog, { environId: "env_01", attempt: "all", column: 9 });
  const boLowCol = queries.previewBreakOff(baseView, catalog, { environId: "env_01", attempt: "all", column: 0 });
  assert.equal(boHighCol.kind, "exact");
  assert.equal(boLowCol.kind, "exact");
  if (boHighCol.kind === "exact" && boLowCol.kind === "exact") {
    assert.equal(boHighCol.value.activeThreshold, 1);
    assert.equal(boLowCol.value.activeThreshold, 4);
  }

  // U-P2-9: previewContinueMission restricts Start Rebellion copy to Insurgent D/C on unlocked planets & uses real remaining draws
  const viewCont: ObservedState = {
    ...baseView,
    deckSummary: { drawPileCount: 27, discardPileCount: 2, resolvingCount: 1, reservedBonusCount: 0 },
    planets: [
      {
        id: "planet_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: -1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01",
            planetId: "planet_01",
            military: [],
            operatives: [],
            missionGroups: [
              { id: "grp_d", role: "insurgent", environId: "env_01", missionCode: "D", memberIds: ["op_ins_1"], isCamp: false, accumulatedLetters: 1, aborted: false },
              { id: "grp_r", role: "insurgent", environId: "env_01", missionCode: "R", memberIds: ["op_ins_2"], isCamp: false, accumulatedLetters: 0, aborted: false },
              { id: "grp_s", role: "insurgent", environId: "env_01", missionCode: "S", memberIds: ["op_ins_3"], isCamp: false, accumulatedLetters: 1, aborted: false },
              { id: "grp_heg_d", role: "hegemony", environId: "env_01", missionCode: "D", memberIds: ["op_heg_1"], isCamp: false, accumulatedLetters: 1, aborted: false },
            ],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
    ],
  };
  const params = { environId: "env_01", groupId: "grp_d" };
  const bank = {
    kind: "missions.bankOrContinue" as const, role: "insurgent" as const, promptId: "bank",
    context: { ...params, drawCount: 2, drawLimit: 3 },
  };
  for (const context of [
    params, { ...params, drawCount: 1 }, { ...bank.context, groupId: "grp_s" },
    { ...bank.context, environId: "env_02" }, { ...bank.context, drawCount: 4 },
    { ...bank.context, drawCount: 1.5 }, { ...bank.context, drawLimit: NaN },
  ]) {
    const legacy = { ...viewCont, visiblePrompts: [{ ...bank, context }] };
    assert.equal(queries.previewContinueMission(legacy, catalog, params).kind, "unknown");
  }
  assert.equal(queries.previewContinueMission({ ...viewCont, visiblePrompts: [] }, catalog, params).kind, "unknown");
  const contD = queries.previewContinueMission({
    ...viewCont,
    visiblePrompts: [
      { ...bank, kind: "missions.drawOrStop", context: { ...params, drawCount: 0, drawLimit: 3 } },
      bank,
    ],
  }, catalog, params);
  assert.equal(contD.kind, "exact");
  assert.equal(contD.value.drawsRemainingForRebellion, 1);
  // Sabotage S and Hegemony D must NOT show Start Rebellion unlock copy!
  const contS = queries.previewContinueMission(viewCont, catalog, { environId: "env_01", groupId: "grp_s" });
  const contHegD = queries.previewContinueMission(viewCont, catalog, { environId: "env_01", groupId: "grp_heg_d" });
  assert.equal(contS.kind, "exact");
  assert.equal(contHegD.kind, "exact");
  if (contS.kind === "exact" && contHegD.kind === "exact") {
    assert.equal(contS.value.summaryNote.includes("Start Rebellion"), false);
    assert.equal(contHegD.value.summaryNote.includes("Start Rebellion"), false);
  }
});

test("R-P2-11: tableOverrides affect live Search and Operative Combat resolution", () => {
  const baseCtx = createTestRuleContext();
  const overrideCtx = {
    ...baseCtx,
    ruleset: {
      ...baseCtx.ruleset,
      config: {
        ...baseCtx.ruleset.config,
        tableOverrides: {
          search: { "2-3:1": "Found", "4-5:1": "Found", "6-7:1": "Found", "<=1:1": "Found", ">=8:1": "Found" },
          operativeCrt: { "0:1": "0/9", "0:2": "0/9", "0:3": "0/9", "0:4": "0/9", "0:5": "0/9", "0:6": "0/9" },
          operativeBreakOff: { "0": { active: 6, inactive: 6 } },
          squad: { "2": "12/9" },
        },
      },
    },
  };

  const state = createTestGameState({
    operatives: {
      op_ins_1: { id: "op_ins_1", role: "insurgent", environId: "env_urban", lane: "mission_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
      op_heg_1: { id: "op_heg_1", role: "hegemony", environId: "env_urban", lane: "military_stack", wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false, guardedById: null, transportId: null, activeModifiers: [] },
    },
    units: {
      u_heg_1: { id: "u_heg_1", templateId: "u_heg_mil", role: "hegemony", environId: "env_urban", status: "on_map", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: true },
    },
  });

  // Live Search honors tableOverrides.search -> auto-found!
  const searchBase = buildSearchProfile(state, { environId: "env_urban", searchType: "military", searchingRole: "hegemony" }, baseCtx);
  const searchOver = buildSearchProfile(state, { environId: "env_urban", searchType: "military", searchingRole: "hegemony" }, overrideCtx);
  assert.notEqual(searchBase.cell, "found");
  assert.equal(searchOver.cell, "found");

  // Live Operative Combat honors operativeBreakOff & operativeCrt overrides!
  const opcProfile = buildOperativeCombatProfile(
    state,
    { source: "operatives", environId: "env_urban", attackerRole: "hegemony", attackerIds: ["op_heg_1"], activeDefenderIds: ["op_ins_1"], mode: "hand_to_hand", objective: "kill" },
    overrideCtx,
  );
  assert.equal(opcProfile.finalColumnLabel, "0");
  assert.equal(opcProfile.breakActiveThreshold, 6);

  const combatFrame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opc_ovr",
    source: "operatives",
    environId: "env_urban",
    attackerRole: "hegemony",
    defenderRole: "insurgent",
    attackerIds: ["op_heg_1"],
    defenderIds: ["op_ins_1"],
    activeDefenderIds: ["op_ins_1"],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: "hand_to_hand",
    objective: "kill",
    posture: { breakOffAttempt: "none" },
    modifiers: {},
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "resolve_round",
  };
  const services = createTestServices(overrideCtx);
  const resolved = handleOperativeCombatFrame(state, combatFrame, services, { kind: "enter" });
  // Defender took 9 wounds from overridden CRT -> eliminated!
  assert.equal(resolved.state.board!.operatives["op_ins_1"]!.lane, "eliminated");
});

test("R-P2-12: compileRuleset rejects unwired variant flags, profiles, and HQ modes with UNSUPPORTED_VARIANT and accepts alternateControlConversion", () => {
  const unsupportedVariants: RulesetConfig[] = [
    { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, variantProfile: "extended_overhaul" },
    { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG, hqMode: "relocatable_extension" },
    {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      variantFlags: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags, diceBasedMissionResolution: true },
    },
  ];
  for (const cfg of unsupportedVariants) {
    assert.throws(
      () => compileRuleset(cfg),
      (err: unknown) => err instanceof RulesCompilationError && err.code === "UNSUPPORTED_VARIANT",
    );
  }

  // Wave 0 unlocks alternateControlConversion (VAR-OB-02) across all tiers.
  assert.doesNotThrow(() =>
    compileRuleset({
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      variantFlags: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags, alternateControlConversion: true },
    }),
  );

  // VAR-OB-02 unifies legacy rebellionControlIgnoresPdb: true across all tiers;
  // mandatory legacy false means unset, while legacy true + canonical false is invalid.
  const resolved = resolveVariants({
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    variantFlags: { ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags, rebellionControlIgnoresPdb: true },
  });
  assert.equal(resolved.valid, true);
  assert.equal(resolved.active["VAR-OB-02"], true);

  const conflicting = resolveVariants({
    ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    variantFlags: {
      ...DEFAULT_STAR_SYSTEM_RULESET_CONFIG.variantFlags,
      rebellionControlIgnoresPdb: true,
      alternateControlConversion: false,
    },
  });
  assert.equal(conflicting.valid, false);
});

test("R-P2-13, R-P2-15 & R-P2-16: Orbital detection doubly_suppressed restriction, authoritative Province economy/PDB upgrade guards, and unified Insurgent FP balance", () => {
  // R-P2-13: Level 1 & Level 2 `down` + scanner `-1` stays `pdb_down_or_absent` (5 needed), NOT `doubly_suppressed` (10 needed)
  const l1DownScan = buildOrbitalDetectionProfile({
    maneuver: 3,
    pilotNavigation: 3,
    pdbLevel: 1,
    pdbStatus: "down",
    alreadyDetected: false,
    scannerPdbShift: -1,
    orbitalUnits: [{ unitId: "u1", spaceCombat: 5, isIntercepting: false }],
  });
  assert.equal(l1DownScan.posture, "pdb_down_or_absent");
  assert.equal(l1DownScan.skipped, false);

  const l0DownScan = buildOrbitalDetectionProfile({
    maneuver: 3,
    pilotNavigation: 3,
    pdbLevel: 0,
    pdbStatus: "down",
    alreadyDetected: false,
    scannerPdbShift: -1,
    orbitalUnits: [{ unitId: "u1", spaceCombat: 5, isIntercepting: false }],
  });
  assert.equal(l0DownScan.posture, "doubly_suppressed");
  assert.equal(l0DownScan.skipped, true);

  // R-P2-15 & R-P2-16: Province economy + unified Insurgent FP balance
  let provState: ProvinceState = {
    clock: createInitialProvinceClock(),
    hqMode: "relocatable_extension",
    allowStationaryOrbitalInterception: false,
    hq: createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 4 }),
    planets: {
      p_heg: { planetId: "p_heg", systemId: "s1", provinceId: "prov_1", loyalty: 0, controlState: "hegemony_controlled", pdbLevel: 0, pdbStatus: "up", pdbTemporarilySuppressed: false, isProvincialCapital: false, starFaringPopulations: [], orbitalRescueUsedThisPhase: false, sovereignId: null },
      p_ins: { planetId: "p_ins", systemId: "s1", provinceId: "prov_1", loyalty: -2, controlState: "insurgent_controlled", pdbLevel: 0, pdbStatus: "up", pdbTemporarilySuppressed: false, isProvincialCapital: false, starFaringPopulations: [], orbitalRescueUsedThisPhase: false, sovereignId: null },
    },
    spaceUnits: {},
    spaceOperatives: {},
    economy: {
      forcePointsByRole: { insurgent: 99, hegemony: 10 }, // stale divergent economy balance must NOT be double-spendable!
      poolRemainingByTemplate: { unit_ins_mobile: 5, unit_heg_line: 5 },
      pendingOffMapReinforcements: [],
    },
    sovereigns: {},
  };

  // Authoritative balance under relocatable_extension is hq.insurgentPrivateBalance (4), NOT 99!
  assert.equal(getAuthoritativeForcePoints(provState, "insurgent"), 4);

  const localHq = { ...provState.hq, locationEnvironId: "e1", insurgentPrivateBalance: 0 };
  for (const hq of [localHq, destroyHqTier2(localHq)]) {
    const local = purchaseProvinceUnits({
      ...provState, hq,
      economy: {
        ...provState.economy, forcePointsByRole: { insurgent: 0, hegemony: 0 },
        poolRemainingByTemplate: { militia: 2 },
      },
    }, {
      role: "insurgent", unitTemplateId: "militia", count: 1, unitForcePointCost: 3,
      deploymentSource: "uprising_militia", targetEnvironId: "e1",
      unitTemplate: { id: "militia", role: "insurgent", category: "militia", forcePointCost: 3 },
    });
    assert.ok(local.ok);
    assert.equal(local.resolvedSource, "uprising_militia");
    assert.equal(local.totalCost, 0);
    assert.equal(local.economy.poolRemainingByTemplate["militia"], 1);
  }

  // Hegemony cannot spoof uprising_militia for 0 FP
  const hegMilitia = purchaseProvinceUnits(provState, {
    role: "hegemony",
    unitTemplateId: "unit_heg_line",
    count: 1,
    unitForcePointCost: 3,
    deploymentSource: "uprising_militia",
    unitTemplate: { id: "unit_heg_line", role: "hegemony", category: "line", forcePointCost: 3 },
  });
  assert.equal(hegMilitia.ok, false);
  if (!hegMilitia.ok) assert.equal(hegMilitia.code, "UPRISING_MILITIA_FORBIDDEN");

  // Insurgent cannot spoof uprising_militia for a non-militia mobile/line template
  const nonMilitia = purchaseProvinceUnits(provState, {
    role: "insurgent",
    unitTemplateId: "unit_ins_mobile",
    count: 1,
    unitForcePointCost: 0,
    deploymentSource: "uprising_militia",
    unitTemplate: { id: "unit_ins_mobile", role: "insurgent", category: "insurgent_mobile", forcePointCost: 3 },
  });
  assert.equal(nonMilitia.ok, false);
  if (!nonMilitia.ok) assert.equal(nonMilitia.code, "UPRISING_MILITIA_TEMPLATE_FORBIDDEN");

  // Authoritative template cost (3) overrides spoofed unitForcePointCost: 0, debiting unified balance 4 -> 1!
  const bought = purchaseProvinceUnits(provState, {
    role: "insurgent",
    unitTemplateId: "unit_ins_mobile",
    count: 1,
    unitForcePointCost: 0,
    deploymentSource: "non_hq_purchase",
    unitTemplate: { id: "unit_ins_mobile", role: "insurgent", category: "insurgent_mobile", forcePointCost: 3 },
  });
  assert.equal(bought.ok, true);
  if (bought.ok) {
    assert.equal(bought.totalCost, 3);
    assert.equal(bought.hq.insurgentPrivateBalance, 1);
    assert.equal(bought.economy.forcePointsByRole.insurgent, 1);
    provState = bought.state;
  }

  // Because balance is now 1 (unified), HQ relocation (cost 2 FP in Province) MUST FAIL (no double-spend!)
  const relocFail = initiateHqRelocation(provState.hq, {
    destination: {
      environId: "e2",
      planetId: "p_ins",
      systemId: "s1",
      hqForbiddenSystem: false,
      isPopulationHomeworld: false,
      hasActiveSecret: false,
      isHqEligible: true,
      occupiedByHegemonyMilitary: false,
      previouslySwept: false,
      hidingCapacity: 2,
      searchModifier: 0,
    },
    transportId: "tr_1",
    pilotId: "op_1",
    pilotNavigation: 2,
    pilotOwnsTransport: true,
    transportDamaged: false,
    currentTurn: 1,
    currentPlayerTurnOrdinal: 1,
    isStartOfInsurgentCharacterMovement: true,
    departureOutcome: { kind: "undetected" },
  });
  assert.equal(relocFail.ok, false);

  // Destroyed HQ rejects deployAtHq even if caller claims non_hq_purchase
  const destroyedState: ProvinceState = creditProvinceForcePoints(
    { ...provState, hq: destroyHqTier2(provState.hq) },
    "insurgent",
    5,
  );
  const hqSpoof = purchaseProvinceUnits(destroyedState, {
    role: "insurgent",
    unitTemplateId: "unit_ins_mobile",
    count: 1,
    unitForcePointCost: 3,
    deploymentSource: "non_hq_purchase",
    deployAtHq: true,
    unitTemplate: { id: "unit_ins_mobile", role: "insurgent", category: "insurgent_mobile", forcePointCost: 3 },
  });
  assert.equal(hqSpoof.ok, false);
  if (!hqSpoof.ok) assert.equal(hqSpoof.code, "HQ_ORIGIN_DEPLOYMENT_PROHIBITED");

  // upgradeProvincePdb enforces planet control AND strict single-level upgrade (0 -> 2 rejected; wrong controller rejected)
  const wrongCtrl = upgradeProvincePdb(provState, { role: "hegemony", planetId: "p_ins", targetLevel: 1, fpCost: 2 });
  assert.equal(wrongCtrl.ok, false);
  if (!wrongCtrl.ok) assert.equal(wrongCtrl.code, "PLANET_NOT_CONTROLLED");

  const skipLevel = upgradeProvincePdb(provState, { role: "hegemony", planetId: "p_heg", targetLevel: 2, fpCost: 4 });
  assert.equal(skipLevel.ok, false);
  if (!skipLevel.ok) assert.equal(skipLevel.code, "INVALID_PDB_UPGRADE_LEVEL");

  const okUp = upgradeProvincePdb(provState, { role: "hegemony", planetId: "p_heg", targetLevel: 1, fpCost: 2 });
  assert.equal(okUp.ok, true);
  if (okUp.ok) {
    assert.equal(okUp.state.planets["p_heg"]!.pdbLevel, 1);
    assert.equal(okUp.state.economy.forcePointsByRole.hegemony, 8);
  }
});

test("TB-P1-1: leader-only zero-unit squad combat resolves without RangeError", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({ campaign, scenarioId: "scn_spark", seed: "00000000000000000000000000000001" });
  const board = base.board!;
  const envId = Object.keys(board.environs)[0]!;
  const insOp = Object.values(board.operatives).find((o) => o.role === "insurgent")!;
  const hegOp = Object.values(board.operatives).find((o) => o.role === "hegemony")!;
  // Put zero military units for insurgent in envId, only a leader in military_stack
  const clearedUnits = Object.fromEntries(
    Object.entries(board.units).map(([id, u]) => [
      id,
      u.role === "insurgent" && u.environId === envId ? { ...u, status: "pool" as const, environId: null } : u,
    ]),
  );
  const state: GameState = {
    ...base,
    phase: "search",
    board: {
      ...board,
      activeTurnPhase: "search",
      units: clearedUnits,
      operatives: {
        ...board.operatives,
        [insOp.id]: { ...insOp, environId: envId, lane: "military_stack", disabledThisPhase: false },
        [hegOp.id]: { ...hegOp, environId: envId, lane: "mission_stack", disabledThisPhase: false },
      },
    },
  };
  const frame: OperativeCombatFrame = {
    kind: "operative_combat",
    frameId: "opcombat_zero_mil",
    source: "squad",
    environId: envId,
    attackerRole: "insurgent",
    defenderRole: "hegemony",
    attackerIds: [],
    defenderIds: [hegOp.id],
    activeDefenderIds: [hegOp.id],
    inactiveDefenderIds: [],
    round: 1,
    weaponMode: "firefight",
    objective: "kill",
    posture: { passAllowed: false },
    modifiers: { hasLeaderBonus: true },
    rolls: null,
    pendingWoundAllocations: {},
    combatCaptiveIds: [],
    returnStage: "posture",
  };
  const res = handleOperativeCombatFrame(state, frame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "opcombat.posture", payload: { activeDefenderIds: [hegOp.id] } },
  });
  assert.notEqual(res.step.kind, "fault");
});

test("TB-P1-2 & TB-P2-2: empty reserve excludes G without looping, [R, D] and [D, R] behave identically, and partial invalid batches commit nothing", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({ campaign, scenarioId: "scn_spark", seed: "00000000000000000000000000000002" });
  const board = base.board!;
  const envId = Object.keys(board.environs)[0]!;
  const planetId = board.environs[envId]!.planetId;
  const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
  assert.ok(insOps.length >= 3);
  const [op1, op2, op3, ...restIns] = insOps;

  // Put op1 & op2 in envId mission_stack, eliminate ALL other insurgent operatives (empty reserve!)
  const nextOps = { ...board.operatives };
  nextOps[op1!.id] = { ...op1!, environId: envId, lane: "mission_stack", disabledThisPhase: false };
  nextOps[op2!.id] = { ...op2!, environId: envId, lane: "mission_stack", disabledThisPhase: false };
  for (const extra of [op3!, ...restIns]) {
    nextOps[extra.id] = { ...extra, environId: null, lane: "eliminated", transportId: null, guardedById: null };
  }
  const missionState: GameState = {
    ...base,
    phase: "mission",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "mission",
      planets: {
        ...board.planets,
        [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled", loyalty: -1 },
      },
      operatives: nextOps,
      selectedMissionEnvironId: envId,
    } as GameState["board"] & { selectedMissionEnvironId: string },
  };

  // TB-P1-2: Submitting mission G with empty reserve rejects and excludes G on re-prompt, then loop guard exits cleanly
  const firstReject = kernel.phaseDriver.advance(missionState, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "missions.assign",
      payload: {
        assignments: [{ environId: envId, missionCode: "G", memberIds: [op1!.id] }],
      },
    },
  });
  assert.equal(firstReject.step.kind, "await");
  if (firstReject.step.kind === "await" && firstReject.step.decision.mode === "single") {
    const ctx = firstReject.step.decision.prompt.context;
    assert.equal(ctx["reservePoolNonEmpty"], false);
    assert.ok(Array.isArray(ctx["excludedMissionCodes"]) && (ctx["excludedMissionCodes"] as string[]).includes("G"));
    const obs = projectStateForSide(firstReject.state, "insurgent", {
      ruleset: kernel.context.ruleset.config,
      unitTemplatesById: new Map(campaign.units.map((u) => [u.id, u])),
    });
    const legal = kernel.intents.legalFor(obs, {
      promptId: firstReject.step.decision.prompt.promptId,
      role: "insurgent",
      kind: "missions.assign",
      context: ctx,
    }, new LocalGameHost(firstReject.state, { kernel }).getRoleView("insurgent").catalog);
    const valG = kernel.intents.validateIntent(
      obs,
      { promptId: firstReject.step.decision.prompt.promptId, role: "insurgent", kind: "missions.assign", context: ctx },
      { kind: "missions.assign", payload: { assignments: [{ environId: envId, missionCode: "G", memberIds: [op1!.id] }] } },
      new LocalGameHost(firstReject.state, { kernel }).getRoleView("insurgent").catalog,
    );
    assert.equal(valG.valid, false);
    const describedOpts =
      legal.mode === "composed"
        ? legal.builder.describe({ _envId: envId, _stage: "select_mission" }).options
        : [];
    assert.ok(describedOpts.every((o) => o.id !== "mission_G" || !o.enabled));
  }

  // Repeated identical rejections terminate cleanly (never infinite loop)
  let curState = firstReject.state;
  let exitedLoop = false;
  for (let i = 0; i < 6; i += 1) {
    const step = kernel.phaseDriver.advance(curState, services, {
      kind: "action",
      role: "insurgent",
      action: {
        kind: "missions.assign",
        payload: {
          assignments: [{ environId: envId, missionCode: "G", memberIds: [op1!.id] }],
        },
      },
    });
    curState = step.state;
    if (step.step.kind !== "await" || (step.step.decision.mode === "single" && step.step.decision.prompt.kind !== "missions.assign")) {
      exitedLoop = true;
      break;
    }
  }
  assert.equal(exitedLoop, true);

  // TB-P2-2: [R(op1), D(op2)] and [D(op2), R(op1)] at loyalty -1 both create BOTH R and D!
  for (const order of [
    [
      { environId: envId, missionCode: "R", memberIds: [op1!.id] },
      { environId: envId, missionCode: "D", memberIds: [op2!.id] },
    ],
    [
      { environId: envId, missionCode: "D", memberIds: [op2!.id] },
      { environId: envId, missionCode: "R", memberIds: [op1!.id] },
    ],
  ] as const) {
    const out = kernel.phaseDriver.advance(missionState, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.assign", payload: { assignments: order } },
    });
    const codes = Object.values(out.state.board!.missionGroups)
      .map((g) => g.missionCode)
      .sort();
    assert.deepEqual(codes, ["D", "R"]);
  }

  // TB-P2-2: Partial invalid batch [D(op2), G(op1)] commits ZERO groups atomically!
  const partialOut = kernel.phaseDriver.advance(missionState, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "missions.assign",
      payload: {
        assignments: [
          { environId: envId, missionCode: "D", memberIds: [op2!.id] },
          { environId: envId, missionCode: "G", memberIds: [op1!.id] },
        ],
      },
    },
  });
  assert.equal(Object.keys(partialOut.state.board!.missionGroups).length, 0);
});

test("TB-P1-3: SeatClient.getView() preserves dueReinforcements, eligibleDestinationIds, hasInTransitOperatives, and usableCampEnvironIds", async () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const base = createStarSystemGameState({ campaign, scenarioId: "scn_spark", seed: "00000000000000000000000000000003" });
  const envId = Object.keys(base.board!.environs)[0]!;
  const planetId = base.board!.environs[envId]!.planetId;

  const beginHost = new LocalGameHost(
    {
      ...base,
      activeTurnRole: "hegemony",
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "p_bm",
          role: "hegemony",
          kind: "ops.begin_movement",
          context: {
            turn: 2,
            eligiblePdbPlanetIds: [planetId],
            queuedReinforcementCount: 1,
            dueReinforcements: [
              { id: "reinf_1", unitTemplateId: "unit_heg_patrol", count: 1, source: "turn", secretExtra: "strip_me" },
            ],
            eligibleDestinationIds: [envId],
          },
        },
      },
      pendingDecisions: [{ role: "hegemony", kind: "ops.begin_movement", promptId: "p_bm" }],
    },
    { kernel },
  );
  const bmCtx = (await beginHost.createSeatClient("hegemony").getView()).observed.visiblePrompts![0]!.context;
  assert.deepEqual(bmCtx["eligibleDestinationIds"], [envId]);
  assert.deepEqual(bmCtx["dueReinforcements"], [
    { id: "reinf_1", unitTemplateId: "unit_heg_patrol", count: 1, source: "turn" },
  ]);

  const moveHost = new LocalGameHost(
    {
      ...base,
      activeTurnRole: "insurgent",
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "p_mv",
          role: "insurgent",
          kind: "ops.move",
          context: { movedEntityIds: [], hasInTransitOperatives: true },
        },
      },
      pendingDecisions: [{ role: "insurgent", kind: "ops.move", promptId: "p_mv" }],
    },
    { kernel },
  );
  const mvCtx = (await moveHost.createSeatClient("insurgent").getView()).observed.visiblePrompts![0]!.context;
  assert.equal(mvCtx["hasInTransitOperatives"], true);

  const assignHost = new LocalGameHost(
    {
      ...base,
      activeTurnRole: "insurgent",
      activeDecisionWindow: {
        mode: "single",
        prompt: {
          promptId: "p_ma",
          role: "insurgent",
          kind: "missions.assign",
          context: {
            environId: envId,
            usableCampEnvironIds: [envId],
            reservePoolNonEmpty: false,
            excludedMissionCodes: ["G"],
          },
        },
      },
      pendingDecisions: [{ role: "insurgent", kind: "missions.assign", promptId: "p_ma" }],
    },
    { kernel },
  );
  const maCtx = (await assignHost.createSeatClient("insurgent").getView()).observed.visiblePrompts![0]!.context;
  assert.deepEqual(maCtx["usableCampEnvironIds"], [envId]);
  assert.equal(maCtx["reservePoolNonEmpty"], false);
  assert.deepEqual(maCtx["excludedMissionCodes"], ["G"]);
});

test("TB-P2-1: effects before a deferred target prompt execute exactly once across mission_card resumption", () => {
  const baseCampaign = loadSandbox();
  const baseCard = baseCampaign.events[0]!;
  const multiSectionEvent = {
    id: "evt_tb_p2_1",
    tags: [] as const,
    targetScope: "environ" as const,
    effects: [
      { kind: "shift_loyalty" as const, direction: "toward_hegemony" as const, delta: 1, allowTriggerRebellion: false },
      { kind: "roll_table" as const, die: "d6" as const, rows: [{ from: 1, to: 6, effects: [{ kind: "shift_loyalty" as const, direction: "toward_hegemony" as const, delta: 1, allowTriggerRebellion: false }] }] },
      { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
      { kind: "shift_loyalty" as const, direction: "toward_hegemony" as const, delta: 1, allowTriggerRebellion: false },
    ],
  };
  const multiEffectCard = {
    ...baseCard,
    urban: { ...baseCard.urban, event: multiSectionEvent },
    special: { ...baseCard.special, event: multiSectionEvent },
    wild: { ...baseCard.wild, event: multiSectionEvent },
  };
  const patchedCampaign: CampaignPack = {
    ...baseCampaign,
    events: [multiEffectCard, ...baseCampaign.events.slice(1)],
  };
  const kernel = createStarSystemKernel(patchedCampaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({ campaign: patchedCampaign, scenarioId: "scn_spark", seed: "00000000000000000000000000000004" });
  const board = base.board!;
  const envId = Object.keys(board.environs)[0]!;
  const planetId = board.environs[envId]!.planetId;
  const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
  assert.ok(insOps.length >= 2);
  const nextOps = { ...board.operatives };
  for (const io of insOps.slice(0, 2)) {
    nextOps[io.id] = { ...io, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false };
  }
  const state: GameState = {
    ...base,
    phase: "mission",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "mission",
      planets: { ...board.planets, [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled", loyalty: -2 } },
      operatives: nextOps,
      missionGroups: {
        grp_tb_p2_1: {
          id: "grp_tb_p2_1",
          role: "insurgent",
          environId: envId,
          missionCode: "D",
          memberIds: [insOps[0]!.id, insOps[1]!.id],
          targetOperativeId: null,
          isCamp: false,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          completed: false,
          searchedThisPhase: false,
        },
      },
    },
  };
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_tb_p2_1",
    environId: envId,
    cardId: multiEffectCard.id,
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const firstStep = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
  assert.equal(firstStep.step.kind, "await");
  // Before target choice: loyalty shifted -2 -> -1 -> 0 (2 pre-prompt effects), 1 roll_table event emitted
  assert.equal(firstStep.state.board!.planets[planetId]!.loyalty, 0);
  const rollEventsBefore = (firstStep.state.events ?? []).filter((e) => e.kind === "effect.roll_table").length;
  assert.equal(rollEventsBefore, 1);

  if (firstStep.step.kind === "await" && firstStep.step.frame.kind === "mission_card") {
    const resumed = handleMissionCardFrame(firstStep.state, firstStep.step.frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseTarget", payload: { targetId: insOps[0]!.id } },
    });
    // After target choice: loyalty shifted ONCE more 0 -> +1 (total +3, NOT +5!), roll_table NOT re-rolled!
    assert.equal(resumed.state.board!.planets[planetId]!.loyalty, 1);
    const rollEventsAfter = (resumed.state.events ?? []).filter((e) => e.kind === "effect.roll_table").length;
    assert.equal(rollEventsAfter, 1);
    assert.equal(resumed.state.board!.operatives[insOps[0]!.id]!.wounds, 1);
  }
});

test("TB-P2-3: ops.reorganize rejects resubmitting env_01 when prompted for env_02", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({ campaign, scenarioId: "scn_spark", seed: "00000000000000000000000000000005" });
  const board = base.board!;
  const envIds = Object.keys(board.environs).sort();
  const [env1, env2] = envIds;
  assert.ok(env1 && env2);
  const insOpsReorg = Object.values(board.operatives).filter((o) => o.role === "insurgent");
  const insOp = insOpsReorg[0]!;
  const insOp2 = insOpsReorg[1]!;
  const insUnit = Object.values(board.units).find((u) => u.role === "insurgent")!;
  const state: GameState = {
    ...base,
    phase: "movement",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "movement",
      units: {
        ...board.units,
        [insUnit.id]: { ...insUnit, status: "on_map", environId: env2 },
      },
      operatives: {
        ...board.operatives,
        [insOp.id]: { ...insOp, environId: env1, lane: "military_stack", detected: true },
        [insOp2.id]: { ...insOp2, environId: env2, lane: "mission_stack", detected: false },
      },
      reorganizedEnvironIds: [env1],
      currentReorgEnvironId: env2,
    } as GameState["board"] & { reorganizedEnvironIds: string[]; currentReorgEnvironId: string },
  };
  const catalog = new LocalGameHost(state, { kernel }).getRoleView("insurgent").catalog;
  const obs = projectStateForSide(state, "insurgent", {
    ruleset: kernel.context.ruleset.config,
    unitTemplatesById: new Map(campaign.units.map((u) => [u.id, u])),
  });
  const intentCheck = kernel.intents.validateIntent(
    obs,
    {
      promptId: "p_reorg_2",
      role: "insurgent",
      kind: "ops.reorganize",
      context: { environId: env2, eligibleEnvironIds: [env2] },
    },
    {
      kind: "ops.reorganize",
      payload: { environId: env1, missionStackOperativeIds: [insOp.id], militaryStackOperativeIds: [] },
    },
    catalog,
  );
  assert.equal(intentCheck.valid, false);

  const handlerRes = kernel.phaseDriver.advance(state, services, {
    kind: "action",
    role: "insurgent",
    action: {
      kind: "ops.reorganize",
      payload: { environId: env1, missionStackOperativeIds: [insOp.id], militaryStackOperativeIds: [] },
    },
  });
  assert.equal(handlerRes.state.board!.operatives[insOp.id]!.lane, "military_stack");
  assert.equal(handlerRes.state.board!.operatives[insOp.id]!.detected, true);
  assert.equal(handlerRes.step.kind, "await");
});

test("TB-P2-4: purchaseProvinceUnits rejects omitted template and mismatched template id", () => {
  const provState: ProvinceState = {
    clock: createInitialProvinceClock(),
    hqMode: "relocatable_extension",
    allowStationaryOrbitalInterception: false,
    economy: {
      forcePointsByRole: { insurgent: 10, hegemony: 10 },
      poolRemainingByTemplate: { elite: 5, cheap: 5 },
      pendingOffMapReinforcements: [],
    },
    planets: {},
    spaceUnits: {},
    spaceOperatives: {},
    sovereigns: {},
    hq: createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 4 }),
  };
  const missing = purchaseProvinceUnits(provState, {
    role: "insurgent",
    unitTemplateId: "elite",
    count: 5,
    unitForcePointCost: 0,
    deploymentSource: "uprising_militia",
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "UNIT_TEMPLATE_REQUIRED");

  const mismatch = purchaseProvinceUnits(provState, {
    role: "insurgent",
    unitTemplateId: "elite",
    count: 1,
    unitForcePointCost: 1,
    deploymentSource: "non_hq_purchase",
    unitTemplate: { id: "cheap", role: "insurgent", category: "militia", forcePointCost: 1 },
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, "TEMPLATE_ID_MISMATCH");
});

test("F8: consecutive deferred wound_operative choices consume each response once and prompt for each target", () => {
  const baseCampaign = loadSandbox();
  const baseCard = baseCampaign.events[0]!;
  const doubleWoundEvent = {
    id: "evt_f8_double_wound",
    tags: [] as const,
    targetScope: "environ" as const,
    effects: [
      {
        kind: "choose_one" as const,
        chooser: "phasing" as const,
        onNoneFeasible: "skip" as const,
        options: [
          {
            id: "double_wound",
            effects: [
              { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
              { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
            ],
          },
          {
            id: "skip_all",
            effects: [],
          },
        ],
      },
    ],
  };
  const patchedCard = {
    ...baseCard,
    urban: { ...baseCard.urban, event: doubleWoundEvent },
    special: { ...baseCard.special, event: doubleWoundEvent },
    wild: { ...baseCard.wild, event: doubleWoundEvent },
  };
  const patchedCampaign: CampaignPack = {
    ...baseCampaign,
    events: [patchedCard, ...baseCampaign.events.slice(1)],
  };
  const kernel = createStarSystemKernel(patchedCampaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({
    campaign: patchedCampaign,
    scenarioId: "scn_spark",
    seed: "00000000000000000000000000000008",
  });
  const board = base.board!;
  const envId = Object.keys(board.environs)[0]!;
  const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
  assert.ok(insOps.length >= 2);
  const op1 = insOps[0]!.id;
  const op2 = insOps[1]!.id;
  const state: GameState = {
    ...base,
    phase: "mission",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "mission",
      operatives: {
        ...board.operatives,
        [op1]: { ...board.operatives[op1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
        [op2]: { ...board.operatives[op2]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
      },
      missionGroups: {
        grp_f8: {
          id: "grp_f8",
          role: "insurgent",
          environId: envId,
          missionCode: "D",
          memberIds: [op1, op2],
          targetOperativeId: null,
          isCamp: false,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          completed: false,
          searchedThisPhase: false,
        },
      },
    },
  };
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_f8",
    environId: envId,
    cardId: patchedCard.id,
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };

  // Step 1: emits event.chooseOption
  const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
  assert.equal(s1.step.kind, "await");
  assert.ok(s1.step.kind === "await" && s1.step.decision.mode === "single" && s1.step.decision.prompt.kind === "event.chooseOption");

  // Step 2: choose double_wound -> emits FIRST missions.chooseTarget
  const s2 = handleMissionCardFrame(s1.state, s1.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "event.chooseOption", payload: { optionId: "double_wound" } },
  });
  assert.equal(s2.step.kind, "await");
  assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "missions.chooseTarget");

  // Step 3: pick op1 -> wounds op1 ONCE and emits SECOND missions.chooseTarget (does NOT reuse op1!)
  const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.chooseTarget", payload: { targetId: op1 } },
  });
  assert.equal(s3.step.kind, "await");
  assert.ok(s3.step.kind === "await" && s3.step.decision.mode === "single" && s3.step.decision.prompt.kind === "missions.chooseTarget");
  assert.equal(s3.state.board!.operatives[op1]!.wounds, 1);
  assert.equal(s3.state.board!.operatives[op2]!.wounds, 0);

  // Step 4: pick op2 -> wounds op2 ONCE and continues cleanly
  const s4 = handleMissionCardFrame(s3.state, s3.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.chooseTarget", payload: { targetId: op2 } },
  });
  assert.equal(s4.step.kind, "continue");
  assert.equal(s4.state.board!.operatives[op1]!.wounds, 1);
  assert.equal(s4.state.board!.operatives[op2]!.wounds, 1);
});

test("F9: assignment order ([R, D] vs [D, R]) yields identical group IDs and random-group event outcomes", () => {
  const baseCampaign = loadSandbox();
  const baseCard = baseCampaign.events[0]!;
  const randomGroupEvent = {
    id: "evt_f9_random_grp",
    tags: [] as const,
    targetScope: "random_mission_group" as const,
    effects: [{ kind: "wound_operative" as const, chooser: "random" as const, target: "mission_group" as const, wounds: 1 }],
  };
  const patchedCard = {
    ...baseCard,
    urban: { ...baseCard.urban, event: randomGroupEvent },
    special: { ...baseCard.special, event: randomGroupEvent },
    wild: { ...baseCard.wild, event: randomGroupEvent },
  };
  const patchedCampaign: CampaignPack = {
    ...baseCampaign,
    events: [patchedCard, ...baseCampaign.events.slice(1)],
  };
  const kernel = createStarSystemKernel(patchedCampaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({
    campaign: patchedCampaign,
    scenarioId: "scn_spark",
    seed: "00000000000000000000000000000009",
  });
  const board = base.board!;
  const envId = Object.keys(board.environs).sort()[0]!;
  const planetId = board.environs[envId]!.planetId;
  const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
  assert.ok(insOps.length >= 2);
  const op1 = insOps[0]!.id;
  const op2 = insOps[1]!.id;
  const assignState: GameState = {
    ...base,
    phase: "mission",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "mission",
      planets: {
        ...board.planets,
        [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled", loyalty: -2 },
      },
      operatives: {
        ...board.operatives,
        [op1]: { ...board.operatives[op1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
        [op2]: { ...board.operatives[op2]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
      },
      selectedMissionEnvironId: envId,
    } as GameState["board"] & { selectedMissionEnvironId: string },
  };

  const assignR = { environId: envId, missionCode: "R" as const, memberIds: [op1] };
  const assignD = { environId: envId, missionCode: "D" as const, memberIds: [op2] };

  const resRD = kernel.phaseDriver.advance(assignState, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.assign", payload: { assignments: [assignR, assignD] } },
  });
  const resDR = kernel.phaseDriver.advance(assignState, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.assign", payload: { assignments: [assignD, assignR] } },
  });
  assert.deepEqual(resRD.state.board!.missionGroups, resDR.state.board!.missionGroups);

  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_f9",
    environId: envId,
    cardId: patchedCard.id,
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const evtRD = handleMissionCardFrame(resRD.state, cardFrame, services, { kind: "enter" });
  const evtDR = handleMissionCardFrame(resDR.state, cardFrame, services, { kind: "enter" });
  assert.equal(evtRD.state.board!.operatives[op1]!.wounds, evtDR.state.board!.operatives[op1]!.wounds);
  assert.equal(evtRD.state.board!.operatives[op2]!.wounds, evtDR.state.board!.operatives[op2]!.wounds);
});

test("F10: ops.reorganize rejects mixed pass: true + environ/stack fields in both validator and handler", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({ campaign, scenarioId: "scn_spark", seed: "00000000000000000000000000000010" });
  const board = base.board!;
  const envIds = Object.keys(board.environs).sort();
  const [env1, env2] = envIds;
  assert.ok(env1 && env2);
  const insOp = Object.values(board.operatives).find((o) => o.role === "insurgent")!;
  const insUnit = Object.values(board.units).find((u) => u.role === "insurgent")!;
  const state: GameState = {
    ...base,
    phase: "movement",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "movement",
      units: { ...board.units, [insUnit.id]: { ...insUnit, status: "on_map", environId: env1 } },
      operatives: {
        ...board.operatives,
        [insOp.id]: { ...insOp, environId: env1, lane: "military_stack", detected: true },
      },
      currentReorgEnvironId: env1,
    } as GameState["board"] & { currentReorgEnvironId: string },
  };
  const catalog = new LocalGameHost(state, { kernel }).getRoleView("insurgent").catalog;
  const obs = projectStateForSide(state, "insurgent", {
    ruleset: kernel.context.ruleset.config,
    unitTemplatesById: new Map(campaign.units.map((u) => [u.id, u])),
  });
  const mixedSame = {
    pass: true,
    environId: env1,
    missionStackOperativeIds: [insOp.id],
    militaryStackOperativeIds: [],
  };
  const mixedOther = { pass: true, environId: env2 };

  for (const payload of [mixedSame, mixedOther]) {
    const check = kernel.intents.validateIntent(
      obs,
      {
        promptId: "p_f10",
        role: "insurgent",
        kind: "ops.reorganize",
        context: { environId: env1, eligibleEnvironIds: [env1] },
      },
      { kind: "ops.reorganize", payload },
      catalog,
    );
    assert.equal(check.valid, false);
  }
  const handlerRes = kernel.phaseDriver.advance(state, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "ops.reorganize", payload: mixedSame },
  });
  assert.equal(handlerRes.state.board!.operatives[insOp.id]!.lane, "military_stack");
  assert.equal(handlerRes.step.kind, "await");
});

test("F11 & F12: purchaseProvinceUnits enforces authoritative unitCatalog precedence and own-property force pools", () => {
  const provState: ProvinceState = {
    clock: createInitialProvinceClock(),
    hqMode: "relocatable_extension",
    allowStationaryOrbitalInterception: false,
    economy: {
      forcePointsByRole: { insurgent: 10, hegemony: 10 },
      poolRemainingByTemplate: { reg_unit: 5 },
      pendingOffMapReinforcements: [
        {
          id: "reinf_ctor",
          role: "insurgent",
          unitTemplateId: "constructor",
          count: 1,
          elite: false,
          entrySystemId: "sys_1",
        },
      ],
    },
    planets: {
      p_1: {
        planetId: "p_1",
        systemId: "sys_1",
        provinceId: "prov_1",
        controlState: "insurgent_controlled",
        loyalty: -2,
        pdbLevel: 0,
        pdbStatus: "up",
        pdbTemporarilySuppressed: false,
        isProvincialCapital: false,
        starFaringPopulations: [],
        orbitalRescueUsedThisPhase: false,
        sovereignId: null,
      },
    },
    spaceUnits: {},
    spaceOperatives: {},
    sovereigns: {},
    hq: createInitialHqState({ mode: "relocatable_extension", tier: "province", startingPrivateBalance: 10 }),
  };

  // F11: conflicting inline unitTemplate cannot override authoritative unitCatalog
  const conflict = purchaseProvinceUnits(provState, {
    role: "insurgent",
    unitTemplateId: "reg_unit",
    count: 1,
    unitForcePointCost: 0,
    deploymentSource: "uprising_militia",
    unitCatalog: [
      { id: "reg_unit", role: "insurgent", category: "insurgent_mobile", forcePointCost: 5 },
    ],
    unitTemplate: { id: "reg_unit", role: "insurgent", category: "militia", forcePointCost: 0 },
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.equal(conflict.code, "CONFLICTING_UNIT_TEMPLATE");

  // F12: inherited "constructor" property is rejected cleanly without writing NaN
  const ctorPurchase = purchaseProvinceUnits(provState, {
    role: "insurgent",
    unitTemplateId: "constructor",
    count: 1,
    unitForcePointCost: 2,
    deploymentSource: "non_hq_purchase",
    unitTemplate: { id: "constructor", role: "insurgent", category: "insurgent_mobile", forcePointCost: 2 },
  });
  assert.equal(ctorPurchase.ok, false);
  if (!ctorPurchase.ok) assert.equal(ctorPurchase.code, "FORCE_POOL_EXHAUSTED");

  const ctorReinf = deployProvinceReinforcement(provState, {
    reinforcementId: "reinf_ctor",
    role: "insurgent",
    targetPlanetId: "p_1",
  });
  assert.equal(ctorReinf.ok, false);
  if (!ctorReinf.ok) assert.equal(ctorReinf.code, "FORCE_POOL_EXHAUSTED");
});

test("Pre-review #1: deferred acquire_possession suspends before eliminate_enemy_units reveals concealed targets", () => {
  const baseCampaign = loadSandbox();
  const baseCard = baseCampaign.events[0]!;
  const eventDef = {
    id: "evt_pr1_reward_then_elim",
    tags: [] as const,
    targetScope: "environ" as const,
    effects: [
      {
        kind: "choose_one" as const,
        chooser: "phasing" as const,
        onNoneFeasible: "skip" as const,
        options: [
          {
            id: "reward_and_elim",
            effects: [
              { kind: "acquire_possession" as const, count: 1 },
              {
                kind: "eliminate_enemy_units" as const,
                maxUnits: 1,
                targetScope: "environ" as const,
                chooser: "phasing" as const,
              },
            ],
          },
          { id: "skip", effects: [] },
        ],
      },
    ],
  };
  const patchedCard = {
    ...baseCard,
    urban: { ...baseCard.urban, event: eventDef, letters: [] as const },
    special: { ...baseCard.special, event: eventDef, letters: [] as const },
    wild: { ...baseCard.wild, event: eventDef, letters: [] as const },
  };
  const patchedCampaign: CampaignPack = {
    ...baseCampaign,
    events: [patchedCard, ...baseCampaign.events.slice(1)],
  };
  const kernel = createStarSystemKernel(patchedCampaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const templates = new Map(patchedCampaign.units.map((u) => [u.id, u]));
  const base = createStarSystemGameState({
    campaign: patchedCampaign,
    scenarioId: "scn_spark",
    seed: "00000000000000000000000000000011",
  });
  const board = base.board!;
  const envId = Object.keys(board.environs).sort()[0]!;
  const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
  const hegTemplate = patchedCampaign.units.find((u) => u.role === "hegemony" && u.hiddenStrength)!;
  assert.ok(insOps.length >= 2);
  const op1 = insOps[0]!.id;
  const op2 = insOps[1]!.id;
  const state: GameState = {
    ...base,
    phase: "mission",
    activeTurnRole: "insurgent",
    revealGrants: [],
    board: {
      ...board,
      activeTurnPhase: "mission",
      operatives: {
        ...board.operatives,
        [op1]: { ...board.operatives[op1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
        [op2]: { ...board.operatives[op2]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
      },
      units: {
        u_c1: { id: "u_c1", templateId: hegTemplate.id, role: "hegemony", environId: envId, status: "on_map", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false },
        u_c2: { id: "u_c2", templateId: hegTemplate.id, role: "hegemony", environId: envId, status: "on_map", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false },
        u_c3: { id: "u_c3", templateId: hegTemplate.id, role: "hegemony", environId: envId, status: "on_map", originEnvironId: null, movedThisSegment: false, reactedThisSegment: false, revealed: false },
      },
      possessions: Object.fromEntries(
        Object.entries(board.possessions).map(([id, p]) => [id, { ...p, zone: "deck" as const, ownerOperativeId: null }]),
      ),
      missionGroups: {
        grp_pr1: {
          id: "grp_pr1",
          role: "insurgent",
          environId: envId,
          missionCode: "D",
          memberIds: [op1, op2],
          targetOperativeId: null,
          isCamp: false,
          declaredPossessionIds: [],
          accumulatedLetters: 0,
          banked: false,
          aborted: false,
          completed: false,
          searchedThisPhase: false,
        },
      },
    },
  };
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_pr1",
    environId: envId,
    cardId: patchedCard.id,
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };

  // Enter -> event.chooseOption
  const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
  assert.equal(s1.step.kind, "await");
  assert.ok(s1.step.kind === "await" && s1.step.decision.mode === "single" && s1.step.decision.prompt.kind === "event.chooseOption");

  // Choose option -> awaits reward.assign with ZERO reveal grants created and all 3 units concealed
  const s2 = handleMissionCardFrame(s1.state, s1.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "event.chooseOption", payload: { optionId: "reward_and_elim" } },
  });
  assert.equal(s2.step.kind, "await");
  assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "reward.assign");
  assert.equal((s2.state.revealGrants ?? []).length, 0);
  const concealedAtReward = collectConcealedEnemyUnitIds(s2.state.board, "insurgent", {
    unitTemplatesById: templates,
    currentTurn: s2.state.turn,
    revealGrants: s2.state.revealGrants ?? [],
    keepMobileRevealed: false,
  });
  assert.deepEqual([...concealedAtReward].sort(), ["u_c1", "u_c2", "u_c3"]);

  // Assign reward -> awaits missions.chooseTarget with temporary reveal grants active for all 3 units
  const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
  });
  assert.equal(s3.step.kind, "await");
  assert.ok(s3.step.kind === "await" && s3.step.decision.mode === "single" && s3.step.decision.prompt.kind === "missions.chooseTarget");
  assert.equal((s3.state.revealGrants ?? []).length, 3);
  assert.deepEqual(
    (s3.state.revealGrants ?? []).map((g) => g.targetEntityId).sort(),
    ["u_c1", "u_c2", "u_c3"],
  );

  // Choose target -> eliminates u_c2 and expires all temporary reveal grants
  const s4 = handleMissionCardFrame(s3.state, s3.step.frame as MissionCardFrame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.chooseTarget", payload: { targetId: "u_c2" } },
  });
  assert.equal(s4.step.kind, "continue");
  assert.equal(s4.state.board!.units["u_c2"]!.status, "eliminated");
  assert.equal((s4.state.revealGrants ?? []).length, 0);
});

test("Pre-review #4: reward.assign preserves eventCursor, chains sequential rewards/effects, and works in cleanup", () => {
  const makeRewardTestEnv = (eventEffects: CampaignPack["events"][number]["urban"]["event"]["effects"], cleanupEffects?: CampaignPack["missions"][number]["outcomesByLetterCount"][string]) => {
    const baseCampaign = loadSandbox();
    const baseCard = baseCampaign.events[0]!;
    const eventDef = {
      id: "evt_pr4_reward",
      tags: [] as const,
      targetScope: "environ" as const,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [{ id: "go", effects: eventEffects }, { id: "skip", effects: [] }],
        },
      ],
    };
    const patchedCard = {
      ...baseCard,
      urban: { ...baseCard.urban, event: eventDef, letters: [] as const },
      special: { ...baseCard.special, event: eventDef, letters: [] as const },
      wild: { ...baseCard.wild, event: eventDef, letters: [] as const },
    };
    const patchedMissions =
      cleanupEffects === undefined
        ? baseCampaign.missions
        : baseCampaign.missions.map((m) =>
            m.code === "D" && m.role === "insurgent"
              ? { ...m, minLetters: 1, outcomesByLetterCount: { ...m.outcomesByLetterCount, "1": cleanupEffects } }
              : m,
          );
    const patchedCampaign: CampaignPack = {
      ...baseCampaign,
      events: [patchedCard, ...baseCampaign.events.slice(1)],
      missions: patchedMissions,
    };
    const kernel = createStarSystemKernel(patchedCampaign);
    const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
    const base = createStarSystemGameState({
      campaign: patchedCampaign,
      scenarioId: "scn_spark",
      seed: "00000000000000000000000000000014",
    });
    const board = base.board!;
    const envId = Object.keys(board.environs).sort()[0]!;
    const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
    assert.ok(insOps.length >= 2);
    const op1 = insOps[0]!.id;
    const op2 = insOps[1]!.id;
    const deckPoss = Object.fromEntries(
      Object.entries(board.possessions).map(([id, p]) => [id, { ...p, zone: "deck" as const, ownerOperativeId: null }]),
    );
    assert.ok(Object.keys(deckPoss).length >= 2);
    const state: GameState = {
      ...base,
      phase: "mission",
      activeTurnRole: "insurgent",
      board: {
        ...board,
        activeTurnPhase: "mission",
        operatives: {
          ...board.operatives,
          [op1]: { ...board.operatives[op1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
          [op2]: { ...board.operatives[op2]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
        },
        possessions: deckPoss,
        missionGroups: {
          grp_pr4: {
            id: "grp_pr4",
            role: "insurgent",
            environId: envId,
            missionCode: "D",
            memberIds: [op1, op2],
            targetOperativeId: null,
            isCamp: false,
            declaredPossessionIds: [],
            accumulatedLetters: cleanupEffects !== undefined ? 1 : 0,
            banked: false,
            aborted: false,
            completed: false,
            searchedThisPhase: false,
          },
        },
      },
    };
    const cardFrame: MissionCardFrame = {
      kind: "mission_card",
      frameId: "mc_pr4",
      environId: envId,
      cardId: patchedCard.id,
      eventCursor: 0,
      letterCursor: 0,
      processedTargetIds: [],
      pendingMultiGroupCompletionIds: [],
    };
    return { services, state, cardFrame, envId, op1, op2 };
  };

  // 4a: single reward advances eventCursor to 1 (not letterCursor) and does NOT re-offer event.chooseOption
  {
    const { services, state, cardFrame, op1 } = makeRewardTestEnv([
      { kind: "acquire_possession" as const, count: 1 },
    ]);
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    assert.ok(s1.step.kind === "await" && s1.step.decision.mode === "single" && s1.step.decision.prompt.kind === "event.chooseOption");
    const s2 = handleMissionCardFrame(s1.state, s1.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "event.chooseOption", payload: { optionId: "go" } },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "reward.assign");
    const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
    });
    assert.equal(s3.step.kind, "continue");
    if (s3.step.kind === "continue" && s3.step.frame.kind === "mission_card") {
      assert.equal(s3.step.frame.eventCursor, 1);
      assert.equal(s3.step.frame.letterCursor, 0);
      const s4 = handleMissionCardFrame(s3.state, s3.step.frame, services, { kind: "enter" });
      assert.equal(s4.step.kind, "complete");
    }
  }

  // 4b: two consecutive acquire_possession(1) emit two sequential reward.assign prompts
  {
    const { services, state, cardFrame, op1, op2 } = makeRewardTestEnv([
      { kind: "acquire_possession" as const, count: 1 },
      { kind: "acquire_possession" as const, count: 1 },
    ]);
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    const s2 = handleMissionCardFrame(s1.state, (s1.step as { frame: MissionCardFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "event.chooseOption", payload: { optionId: "go" } },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "reward.assign");
    const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
    });
    assert.ok(s3.step.kind === "await" && s3.step.decision.mode === "single" && s3.step.decision.prompt.kind === "reward.assign");
    const s4 = handleMissionCardFrame(s3.state, s3.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op2 } },
    });
    assert.equal(s4.step.kind, "continue");
    const owned = Object.values(s4.state.board!.possessions).filter((p) => p.zone === "owned");
    assert.equal(owned.length, 2);
    assert.deepEqual(owned.map((p) => p.ownerOperativeId).sort(), [op1, op2].sort());
  }

  // 4c: [acquire_possession(1), wound_operative] prompts reward.assign then missions.chooseTarget and applies wound
  {
    const { services, state, cardFrame, op1, op2 } = makeRewardTestEnv([
      { kind: "acquire_possession" as const, count: 1 },
      { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
    ]);
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    const s2 = handleMissionCardFrame(s1.state, (s1.step as { frame: MissionCardFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "event.chooseOption", payload: { optionId: "go" } },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "reward.assign");
    const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
    });
    assert.ok(s3.step.kind === "await" && s3.step.decision.mode === "single" && s3.step.decision.prompt.kind === "missions.chooseTarget");
    const s4 = handleMissionCardFrame(s3.state, s3.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseTarget", payload: { targetId: op2 } },
    });
    assert.equal(s4.step.kind, "continue");
    assert.equal(s4.state.board!.operatives[op2]!.wounds, 1);
  }

  // 4d: mission_cleanup with [acquire_possession(1), wound_operative] prompts reward.assign then missions.chooseTarget and completes
  {
    const { services, state, envId, op1, op2 } = makeRewardTestEnv(
      [],
      [
        { kind: "acquire_possession" as const, count: 1 },
        { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
      ],
    );
    const cleanFrame: MissionCleanupFrame = {
      kind: "mission_cleanup",
      frameId: "clean_pr4",
      environId: envId,
      deferredCompletionGroupIds: ["grp_pr4"],
      outstandingFailureRollGroupIds: [],
      cardsRestored: false,
      finalReshuffleDone: false,
    };
    const c1 = handleMissionCleanupFrame(state, cleanFrame, services, { kind: "enter" });
    assert.ok(c1.step.kind === "await" && c1.step.decision.mode === "single" && c1.step.decision.prompt.kind === "reward.assign");
    const c2 = handleMissionCleanupFrame(c1.state, c1.step.frame as MissionCleanupFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
    });
    assert.ok(c2.step.kind === "await" && c2.step.decision.mode === "single" && c2.step.decision.prompt.kind === "missions.chooseTarget");
    const c3 = handleMissionCleanupFrame(c2.state, c2.step.frame as MissionCleanupFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseTarget", payload: { targetId: op2 } },
    });
    assert.equal(c3.step.kind, "continue");
    assert.equal(c3.state.board!.operatives[op2]!.wounds, 1);
    const c4 = handleMissionCleanupFrame(c3.state, (c3.step as { frame: MissionCleanupFrame }).frame, services, { kind: "enter" });
    assert.equal(c4.step.kind, "complete");
  }
});

test("Pre-review #5: rebellion_spawn is dispatched from event options, chained choices, and ordinary cleanup", () => {
  const makeRebEnv = (
    eventEffects: CampaignPack["events"][number]["urban"]["event"]["effects"],
    cleanupEffects?: CampaignPack["missions"][number]["outcomesByLetterCount"][string],
  ) => {
    const baseCampaign = loadSandbox();
    const baseCard = baseCampaign.events[0]!;
    const eventDef = {
      id: "evt_pr5_reb",
      tags: [] as const,
      targetScope: "environ" as const,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [{ id: "rebel", effects: eventEffects }, { id: "skip", effects: [] }],
        },
      ],
    };
    const patchedCard = {
      ...baseCard,
      urban: { ...baseCard.urban, event: eventDef, letters: [] as const },
      special: { ...baseCard.special, event: eventDef, letters: [] as const },
      wild: { ...baseCard.wild, event: eventDef, letters: [] as const },
    };
    const patchedMissions =
      cleanupEffects === undefined
        ? baseCampaign.missions
        : baseCampaign.missions.map((m) =>
            m.code === "D" && m.role === "insurgent"
              ? { ...m, minLetters: 1, outcomesByLetterCount: { ...m.outcomesByLetterCount, "1": cleanupEffects } }
              : m,
          );
    const patchedCampaign: CampaignPack = {
      ...baseCampaign,
      events: [patchedCard, ...baseCampaign.events.slice(1)],
      missions: patchedMissions,
    };
    const kernel = createStarSystemKernel(patchedCampaign);
    const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
    const base = createStarSystemGameState({
      campaign: patchedCampaign,
      scenarioId: "scn_spark",
      seed: "00000000000000000000000000000015",
    });
    const board = base.board!;
    const envId = Object.keys(board.environs).sort()[0]!;
    const planetId = board.environs[envId]!.planetId;
    const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
    assert.ok(insOps.length >= 2);
    const op1 = insOps[0]!.id;
    const op2 = insOps[1]!.id;
    const state: GameState = {
      ...base,
      phase: "mission",
      activeTurnRole: "insurgent",
      board: {
        ...board,
        activeTurnPhase: "mission",
        planets: {
          ...board.planets,
          [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled", loyalty: -2 },
        },
        operatives: {
          ...board.operatives,
          [op1]: { ...board.operatives[op1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
          [op2]: { ...board.operatives[op2]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
        },
        missionGroups: {
          grp_pr5: {
            id: "grp_pr5",
            role: "insurgent",
            environId: envId,
            missionCode: "D",
            memberIds: [op1, op2],
            targetOperativeId: null,
            isCamp: false,
            declaredPossessionIds: [],
            accumulatedLetters: cleanupEffects !== undefined ? 1 : 0,
            banked: false,
            aborted: false,
            completed: false,
            searchedThisPhase: false,
          },
        },
      },
    };
    const cardFrame: MissionCardFrame = {
      kind: "mission_card",
      frameId: "mc_pr5",
      environId: envId,
      cardId: patchedCard.id,
      eventCursor: 0,
      letterCursor: 0,
      processedTargetIds: [],
      pendingMultiGroupCompletionIds: [],
    };
    return { services, state, cardFrame, envId, op1, op2 };
  };

  // 5a: event option [start_rebellion] pushes rebellion_spawn
  {
    const { services, state, cardFrame } = makeRebEnv([{ kind: "start_rebellion" as const }]);
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    const s2 = handleMissionCardFrame(s1.state, (s1.step as { frame: MissionCardFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "event.chooseOption", payload: { optionId: "rebel" } },
    });
    assert.equal(s2.step.kind, "push");
    if (s2.step.kind === "push") assert.equal(s2.step.child.kind, "rebellion_spawn");
  }

  // 5b: event option [wound_operative, start_rebellion] pushes rebellion_spawn after target choice
  {
    const { services, state, cardFrame, op1 } = makeRebEnv([
      { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
      { kind: "start_rebellion" as const },
    ]);
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    const s2 = handleMissionCardFrame(s1.state, (s1.step as { frame: MissionCardFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "event.chooseOption", payload: { optionId: "rebel" } },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "missions.chooseTarget");
    const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseTarget", payload: { targetId: op1 } },
    });
    assert.equal(s3.step.kind, "push");
    if (s3.step.kind === "push") assert.equal(s3.step.child.kind, "rebellion_spawn");
  }

  // 5c: event option [start_rebellion, wound_operative] carries pendingSpawnFrame across target choice
  {
    const { services, state, cardFrame, op2 } = makeRebEnv([
      { kind: "start_rebellion" as const },
      { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
    ]);
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    const s2 = handleMissionCardFrame(s1.state, (s1.step as { frame: MissionCardFrame }).frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "event.chooseOption", payload: { optionId: "rebel" } },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "missions.chooseTarget");
    const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "missions.chooseTarget", payload: { targetId: op2 } },
    });
    assert.equal(s3.step.kind, "push");
    if (s3.step.kind === "push") assert.equal(s3.step.child.kind, "rebellion_spawn");
    assert.equal(s3.state.board!.operatives[op2]!.wounds, 1);
  }

  // 5d: ordinary cleanup completion path with [start_rebellion] pushes rebellion_spawn
  {
    const { services, state, envId } = makeRebEnv([], [{ kind: "start_rebellion" as const }]);
    const cleanFrame: MissionCleanupFrame = {
      kind: "mission_cleanup",
      frameId: "clean_pr5",
      environId: envId,
      deferredCompletionGroupIds: ["grp_pr5"],
      outstandingFailureRollGroupIds: [],
      cardsRestored: false,
      finalReshuffleDone: false,
    };
    const c1 = handleMissionCleanupFrame(state, cleanFrame, services, { kind: "enter" });
    assert.equal(c1.step.kind, "push");
    if (c1.step.kind === "push") assert.equal(c1.step.child.kind, "rebellion_spawn");
  }
});

test("Pre-review b3519b8 P2-4: interrupts preceding deferred rewards/targets execute first and resume tail", () => {
  const makeInterruptEnv = (
    eventEffects: CampaignPack["events"][number]["urban"]["event"]["effects"],
    includeEnemyForces: boolean,
  ) => {
    const baseCampaign = loadSandbox();
    const baseCard = baseCampaign.events[0]!;
    const eventDef = {
      id: "evt_p24_interrupt_tail",
      tags: [] as const,
      targetScope: "environ" as const,
      effects: eventEffects,
    };
    const patchedCard = {
      ...baseCard,
      urban: { ...baseCard.urban, event: eventDef, letters: [] as const },
      special: { ...baseCard.special, event: eventDef, letters: [] as const },
      wild: { ...baseCard.wild, event: eventDef, letters: [] as const },
    };
    const patchedCampaign: CampaignPack = {
      ...baseCampaign,
      events: [patchedCard, ...baseCampaign.events.slice(1)],
    };
    const kernel = createStarSystemKernel(patchedCampaign);
    const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
    const base = createStarSystemGameState({
      campaign: patchedCampaign,
      scenarioId: "scn_spark",
      seed: "00000000000000000000000000000024",
    });
    const board = base.board!;
    const envId = Object.keys(board.environs).sort()[0]!;
    const planetId = board.environs[envId]!.planetId;
    const insOps = Object.values(board.operatives).filter((o) => o.role === "insurgent");
    const hegOps = Object.values(board.operatives).filter((o) => o.role === "hegemony");
    const hegTemplate = patchedCampaign.units.find((u) => u.role === "hegemony" && u.hiddenStrength)!;
    assert.ok(insOps.length >= 2 && hegOps.length >= 1);
    const op1 = insOps[0]!.id;
    const op2 = insOps[1]!.id;
    const hOp1 = hegOps[0]!.id;
    const deckPoss = Object.fromEntries(
      Object.entries(board.possessions).map(([id, p]) => [id, { ...p, zone: "deck" as const, ownerOperativeId: null }]),
    );
    const nextUnits: GameState["board"] extends infer B
      ? B extends { units: infer U }
        ? U
        : never
      : never = includeEnemyForces
      ? {
          u_p24_h: {
            id: "u_p24_h",
            templateId: hegTemplate.id,
            role: "hegemony",
            environId: envId,
            status: "on_map",
            originEnvironId: null,
            movedThisSegment: false,
            reactedThisSegment: false,
            revealed: false,
          },
        }
      : {};
    const state: GameState = {
      ...base,
      phase: "mission",
      activeTurnRole: "insurgent",
      board: {
        ...board,
        activeTurnPhase: "mission",
        planets: {
          ...board.planets,
          [planetId]: { ...board.planets[planetId]!, controlState: "hegemony_controlled", loyalty: -2 },
        },
        units: nextUnits,
        operatives: {
          ...board.operatives,
          [op1]: { ...board.operatives[op1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
          [op2]: { ...board.operatives[op2]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
          ...(includeEnemyForces
            ? {
                [hOp1]: { ...board.operatives[hOp1]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
              }
            : {}),
        },
        possessions: deckPoss,
        missionGroups: {
          grp_p24: {
            id: "grp_p24",
            role: "insurgent",
            environId: envId,
            missionCode: "D",
            memberIds: [op1, op2],
            targetOperativeId: null,
            isCamp: false,
            declaredPossessionIds: [],
            accumulatedLetters: 0,
            banked: false,
            aborted: false,
            completed: false,
            searchedThisPhase: false,
          },
        },
      },
    };
    const cardFrame: MissionCardFrame = {
      kind: "mission_card",
      frameId: "mc_p24",
      environId: envId,
      cardId: patchedCard.id,
      eventCursor: 0,
      letterCursor: 0,
      processedTargetIds: [],
      pendingMultiGroupCompletionIds: [],
    };
    return { services, state, cardFrame, op1 };
  };

  // 1. trigger_search -> acquire_possession: pushes search FIRST, then awaits reward.assign on child_complete
  {
    const { services, state, cardFrame, op1 } = makeInterruptEnv(
      [
        { kind: "trigger_search" as const, onlyUnsearchedGroup: true, allowTwoSearches: false },
        { kind: "acquire_possession" as const, count: 1 },
      ],
      true,
    );
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    assert.equal(s1.step.kind, "push");
    if (s1.step.kind !== "push") return;
    assert.equal(s1.step.child.kind, "search");
    const s2 = handleMissionCardFrame(s1.state, s1.step.parent as MissionCardFrame, services, {
      kind: "child_complete",
      result: { frameId: s1.step.child.frameId, kind: "search", status: "completed", payload: {} },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "reward.assign");
    const s3 = handleMissionCardFrame(s2.state, s2.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
    });
    assert.equal(s3.step.kind, "continue");
    if (s3.step.kind === "continue" && s3.step.frame.kind === "mission_card") {
      assert.equal(s3.step.frame.eventCursor, 1);
    }
  }

  // 2. found_attack(non_phasing_choice) -> acquire_possession -> start_rebellion: chooseForce -> combat -> reward -> spawn
  {
    const { services, state, cardFrame, op1 } = makeInterruptEnv(
      [
        { kind: "found_attack" as const, attackers: "non_phasing_choice" as const },
        { kind: "acquire_possession" as const, count: 1 },
        { kind: "start_rebellion" as const },
      ],
      true,
    );
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    assert.ok(s1.step.kind === "await" && s1.step.decision.mode === "single" && s1.step.decision.prompt.kind === "event.chooseForce");
    const s2 = handleMissionCardFrame(s1.state, s1.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "hegemony",
      action: { kind: "event.chooseForce", payload: { force: "operatives" } },
    });
    assert.equal(s2.step.kind, "push");
    if (s2.step.kind !== "push") return;
    assert.equal(s2.step.child.kind, "operative_combat");
    const s3 = handleMissionCardFrame(s2.state, s2.step.parent as MissionCardFrame, services, {
      kind: "child_complete",
      result: { frameId: s2.step.child.frameId, kind: "operative_combat", status: "completed", payload: {} },
    });
    assert.ok(s3.step.kind === "await" && s3.step.decision.mode === "single" && s3.step.decision.prompt.kind === "reward.assign");
    const s4 = handleMissionCardFrame(s3.state, s3.step.frame as MissionCardFrame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "reward.assign", payload: { recipientOperativeId: op1 } },
    });
    assert.equal(s4.step.kind, "push");
    if (s4.step.kind === "push") assert.equal(s4.step.child.kind, "rebellion_spawn");
  }

  // 3. found_attack(operatives) -> wound_operative: pushes combat FIRST, then awaits missions.chooseTarget on child_complete
  {
    const { services, state, cardFrame } = makeInterruptEnv(
      [
        { kind: "found_attack" as const, attackers: "operatives" as const },
        { kind: "wound_operative" as const, chooser: "phasing" as const, target: "any_mission_operative_in_environ" as const, wounds: 1 },
      ],
      true,
    );
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    assert.equal(s1.step.kind, "push");
    if (s1.step.kind !== "push") return;
    assert.equal(s1.step.child.kind, "operative_combat");
    const s2 = handleMissionCardFrame(s1.state, s1.step.parent as MissionCardFrame, services, {
      kind: "child_complete",
      result: { frameId: s1.step.child.frameId, kind: "operative_combat", status: "completed", payload: {} },
    });
    assert.ok(s2.step.kind === "await" && s2.step.decision.mode === "single" && s2.step.decision.prompt.kind === "missions.chooseTarget");
  }

  // 4. No-op found_attack(squad) -> acquire_possession (no enemy units): advances directly to reward.assign
  {
    const { services, state, cardFrame } = makeInterruptEnv(
      [
        { kind: "found_attack" as const, attackers: "squad" as const },
        { kind: "acquire_possession" as const, count: 1 },
      ],
      false,
    );
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    assert.ok(s1.step.kind === "await" && s1.step.decision.mode === "single" && s1.step.decision.prompt.kind === "reward.assign");
  }

  // 5. P3-2: combat eliminates op2 before tail resumes -> acquire_possession auto-assigns to sole survivor op1
  {
    const { services, state, cardFrame, op1 } = makeInterruptEnv(
      [
        { kind: "found_attack" as const, attackers: "operatives" as const },
        { kind: "acquire_possession" as const, count: 1 },
      ],
      true,
    );
    const s1 = handleMissionCardFrame(state, cardFrame, services, { kind: "enter" });
    assert.equal(s1.step.kind, "push");
    if (s1.step.kind !== "push") return;
    assert.equal(s1.step.child.kind, "operative_combat");
    const op2Id = Object.values(s1.state.board!.operatives).find(
      (o) => o.role === "insurgent" && o.id !== op1 && o.lane === "mission_stack",
    )!.id;
    const afterCombatState: GameState = {
      ...s1.state,
      board: {
        ...s1.state.board!,
        operatives: {
          ...s1.state.board!.operatives,
          [op2Id]: { ...s1.state.board!.operatives[op2Id]!, lane: "eliminated", environId: null },
        },
      },
    };
    const s2 = handleMissionCardFrame(afterCombatState, s1.step.parent as MissionCardFrame, services, {
      kind: "child_complete",
      result: { frameId: s1.step.child.frameId, kind: "operative_combat", status: "completed", payload: {} },
    });
    assert.equal(s2.step.kind, "continue");
    const owned = Object.values(s2.state.board!.possessions).filter((p) => p.zone === "owned");
    assert.equal(owned.length, 1);
    assert.equal(owned[0]!.ownerOperativeId, op1);
  }
});

test("Codex P2-1: pausedForInterrupt gates on deferInterrupts so mission_cleanup keeps trailing effects while event cards still pause and resume", () => {
  const baseCampaign = loadSandbox();
  const baseMission = baseCampaign.missions.find((m) => m.code === "I" && m.role === "insurgent")!;
  const eventDef = {
    id: "evt_codex_p21",
    tags: [] as const,
    targetScope: "environ" as const,
    effects: [
      { kind: "trigger_search" as const, onlyUnsearchedGroup: true, allowTwoSearches: false },
      { kind: "set_intel_objective" as const },
    ],
  };
  const patchedCampaign: CampaignPack = {
    ...baseCampaign,
    missions: baseCampaign.missions.map((m) =>
      m.code === "I" && m.role === "insurgent"
        ? {
            ...baseMission,
            outcomesByLetterCount: {
              ...baseMission.outcomesByLetterCount,
              "2": [
                { kind: "trigger_search" as const, onlyUnsearchedGroup: false, allowTwoSearches: false },
                { kind: "set_intel_objective" as const },
              ],
            },
          }
        : m,
    ),
    events: [
      {
        ...baseCampaign.events[0]!,
        urban: { ...baseCampaign.events[0]!.urban, event: eventDef, letters: [] as const },
        special: { ...baseCampaign.events[0]!.special, event: eventDef, letters: [] as const },
        wild: { ...baseCampaign.events[0]!.wild, event: eventDef, letters: [] as const },
      },
      ...baseCampaign.events.slice(1),
    ],
  };
  const kernel = createStarSystemKernel(patchedCampaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemGameState({
    campaign: patchedCampaign,
    scenarioId: "scn_spark",
    seed: "00000000000000000000000000000210",
  });
  const board = base.board!;
  const envId = Object.keys(board.environs).sort()[0]!;
  const insOp = Object.values(board.operatives).find((o) => o.role === "insurgent")!.id;
  const hegTemplate = patchedCampaign.units.find((u) => u.role === "hegemony" && u.hiddenStrength)!;
  const setupState: GameState = {
    ...base,
    phase: "mission",
    activeTurnRole: "insurgent",
    board: {
      ...board,
      activeTurnPhase: "mission",
      intelObjective: { insurgent: false, hegemony: false },
      units: {
        u_p21_h: {
          id: "u_p21_h",
          templateId: hegTemplate.id,
          role: "hegemony",
          environId: envId,
          status: "on_map",
          originEnvironId: null,
          movedThisSegment: false,
          reactedThisSegment: false,
          revealed: false,
        },
      },
      operatives: {
        ...board.operatives,
        [insOp]: { ...board.operatives[insOp]!, environId: envId, lane: "mission_stack", wounds: 0, disabledThisPhase: false },
      },
      missionGroups: {
        grp_p21: {
          id: "grp_p21",
          role: "insurgent",
          environId: envId,
          missionCode: "I",
          memberIds: [insOp],
          targetOperativeId: null,
          isCamp: false,
          declaredPossessionIds: [],
          accumulatedLetters: 2,
          banked: false,
          aborted: false,
          completed: false,
          searchedThisPhase: false,
        },
      },
    },
  };

  // Cleanup path does NOT pass deferInterrupts -> trailing set_intel_objective MUST apply
  const cleanFrame: MissionCleanupFrame = {
    kind: "mission_cleanup",
    frameId: "clean_p21",
    environId: envId,
    deferredCompletionGroupIds: ["grp_p21"],
    outstandingFailureRollGroupIds: [],
    cardsRestored: false,
    finalReshuffleDone: false,
  };
  const c1 = handleMissionCleanupFrame(setupState, cleanFrame, services, { kind: "enter" });
  assert.equal(c1.state.board!.intelObjective.insurgent, true);

  // Event card path DOES pass deferInterrupts -> pauses on trigger_search first, then applies trailing set_intel_objective on resume
  const cardFrame: MissionCardFrame = {
    kind: "mission_card",
    frameId: "mc_p21",
    environId: envId,
    cardId: patchedCampaign.events[0]!.id,
    eventCursor: 0,
    letterCursor: 0,
    processedTargetIds: [],
    pendingMultiGroupCompletionIds: [],
  };
  const e1 = handleMissionCardFrame(setupState, cardFrame, services, { kind: "enter" });
  assert.equal(e1.step.kind, "push");
  if (e1.step.kind !== "push") return;
  assert.equal(e1.step.child.kind, "search");
  assert.equal(e1.state.board!.intelObjective.insurgent, false);
  const e2 = handleMissionCardFrame(e1.state, e1.step.parent as MissionCardFrame, services, {
    kind: "child_complete",
    result: { frameId: e1.step.child.frameId, kind: "search", status: "completed", payload: {} },
  });
  assert.equal(e2.state.board!.intelObjective.insurgent, true);
});

test("Codex P2-2: lookupSearchTable and previewSearchOdds accept threshold 6 overrides with 1/1 probability", () => {
  const overrideRes = lookupSearchTable(1, 1, { search: { "<=1:1": "6" } });
  assert.equal(overrideRes.cell, 6);
  assert.deepEqual(overrideRes.foundProbability, { numerator: 1, denominator: 1 });
  assert.equal(overrideRes.consumesRng, true);

  const baseCatalog = createSyntheticPublicCatalog();
  const baseView = DECISION_FIXTURES["search.declare"].observed;
  const catalogWithOverride = {
    ...baseCatalog,
    ruleset: {
      ...baseCatalog.ruleset,
      tableOverrides: {
        ...baseCatalog.ruleset.tableOverrides,
        search: { "<=1:1": "6" },
      },
    },
    systems: baseCatalog.systems.map((sys) => ({
      ...sys,
      planets: sys.planets.map((p) => ({
        ...p,
        environs: p.environs.map((e) => (e.id === "env_01" ? { ...e, size: 0 } : e)),
      })),
    })),
    characters: [
      {
        id: "op_ins_1",
        name: "Hider",
        role: "insurgent" as const,
        combat: 2,
        endurance: 3,
        intelligence: 1,
        leadership: 0,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    unitTemplates: [
      {
        id: "ut_heg_1",
        name: "Patrol",
        role: "hegemony" as const,
        category: "patrol" as const,
        environCombat: 1,
        spaceCombat: 0,
        mobile: true,
        hiddenStrength: false,
        canTransitSpace: false,
      },
    ],
  };
  const viewWithSearchers: ObservedState = {
    ...baseView,
    planets: (baseView.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) =>
        e.id === "env_01"
          ? {
              ...e,
              military: [
                {
                  kind: "revealed_unit" as const,
                  unitId: "u_h_search",
                  templateId: "ut_heg_1",
                  role: "hegemony" as const,
                  environCombat: 1,
                  mobile: true,
                },
              ],
              operatives: [
                {
                  id: "op_ins_1",
                  role: "insurgent" as const,
                  environId: "env_01",
                  lane: "mission_stack" as const,
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: null,
                  possessionCount: 0,
                  guardedById: null,
                  transportId: null,
                },
              ],
            }
          : e,
      ),
    })),
  };
  const preview = createRulesQuerySet().previewSearchOdds(viewWithSearchers, catalogWithOverride, {
    environId: "env_01",
    searchType: "military",
    searcherIds: ["u_h_search"],
  });
  assert.equal(preview.kind, "exact");
  if (preview.kind === "exact") {
    assert.deepEqual(preview.value.foundProbability, { numerator: 1, denominator: 1 });
  }
});

test("Codex P2-3: missions.assign checks actor_min_stat across all remaining operatives and rotates qualifying lead for all_remaining", () => {
  const baseCatalog = createSyntheticPublicCatalog();
  const baseFixture = DECISION_FIXTURES["missions.assign"];
  const catalog = {
    ...baseCatalog,
    characters: [
      {
        id: "op_a_low",
        name: "Low Int",
        role: "insurgent" as const,
        combat: 2,
        endurance: 3,
        intelligence: 1,
        leadership: 0,
        diplomacy: 1,
        navigation: 1,
      },
      {
        id: "op_z_high",
        name: "High Int",
        role: "insurgent" as const,
        combat: 2,
        endurance: 3,
        intelligence: 4,
        leadership: 0,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    missions: [
      {
        id: "mis_ins_I",
        code: "I" as const,
        name: "Intelligence",
        role: "insurgent" as const,
        availableTiers: ["star_system" as const],
        assignPrerequisites: [{ kind: "actor_min_stat" as const, stat: "intelligence" as const, min: 3 }],
        allowedForCamp: false,
        minLetters: 1,
        maxLetters: 2,
        multiLetterBehavior: "immediate_single" as const,
        bonusDrawFormula: { terms: [] },
        outcomesByLetterCount: { "1": [], "2": [] },
        abortOnLoyaltyShift: false,
      },
    ],
  };
  const view: ObservedState = {
    ...baseFixture.observed,
    viewerRole: "insurgent",
    planets: (baseFixture.observed.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) =>
        e.id === "env_01"
          ? {
              ...e,
              operatives: [
                {
                  id: "op_a_low",
                  role: "insurgent" as const,
                  environId: "env_01",
                  lane: "mission_stack" as const,
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  guardedById: null,
                  transportId: null,
                },
                {
                  id: "op_z_high",
                  role: "insurgent" as const,
                  environId: "env_01",
                  lane: "mission_stack" as const,
                  wounds: 0,
                  detected: false,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  guardedById: null,
                  transportId: null,
                },
              ],
            }
          : e,
      ),
    })),
  };
  const prompt = {
    ...baseFixture.prompt,
    role: "insurgent" as const,
    context: {
      eligibleEnvironIds: ["env_01"],
      eligibleOperativeIds: ["op_a_low", "op_z_high"],
      eligibleMissionCodes: ["I"],
      usableCampEnvironIds: [],
    },
  };
  const kernel = createIntentKernel();
  const legal = kernel.legalFor(view, prompt, catalog);
  assert.equal(legal.mode, "composed");
  if (legal.mode !== "composed") return;

  const firstDesc = legal.builder.describe({});
  const missionDesc =
    firstDesc.step === "select_mission"
      ? firstDesc
      : (() => {
          const envOpt = firstDesc.options.find((o) => o.enabled && o.id === "env_env_01");
          assert.ok(envOpt?.data, "env_01 should be selectable");
          return legal.builder.describe(envOpt.data);
        })();
  const missionOpt = missionDesc.options.find((o) => o.id === "mission_I");
  assert.ok(missionOpt?.enabled && missionOpt.data, "mission_I must be enabled when second operative qualifies");

  const memberDesc = legal.builder.describe(missionOpt.data);
  const soloLow = memberDesc.options.find((o) => o.id === "solo_op_a_low");
  const soloHigh = memberDesc.options.find((o) => o.id === "solo_op_z_high");
  const allRem = memberDesc.options.find((o) => o.id === "all_remaining");
  assert.equal(soloLow?.enabled, false);
  assert.equal(soloHigh?.enabled, true);
  assert.equal(allRem?.enabled, true);
  assert.ok(soloHigh?.data && allRem?.data);

  const soloAction = legal.builder.build(soloHigh.data);
  const allAction = legal.builder.build(allRem.data);
  assert.ok(soloAction && allAction);
  assert.deepEqual(
    ((allAction.payload["assignments"] as readonly { readonly memberIds: readonly string[] }[])[0]!.memberIds)[0],
    "op_z_high",
  );
  assert.equal(kernel.validateIntent(view, prompt, soloAction, catalog).valid, true);
  assert.equal(kernel.validateIntent(view, prompt, allAction, catalog).valid, true);
});

test("Codex P2-4: previewBreakOff matches computeCreatureEffectiveStats, returns unknown when dynamic state missing, and opcombat.posture projects creatureId/creatureWounds", () => {
  const baseCatalog = createSyntheticPublicCatalog();
  const baseView = DECISION_FIXTURES["opcombat.posture"].observed;
  const woundedCreature = {
    id: "cr_wounded",
    name: "Wounded Beast",
    attackStat: "combat" as const,
    combat: 7,
    endurance: 6,
    combatMode: "hand_to_hand" as const,
    breakOff: "normal" as const,
    woundsReduceStrength: true,
    strengthDeltaPerWound: -1,
    growth: { fromRound: 2, everyRounds: 1, strength: 2, endurance: 0 },
  };
  const reducedByStatCreature = {
    id: "cr_mental",
    name: "Mental Entity",
    attackStat: "intelligence" as const,
    combat: 8,
    endurance: 4,
    combatMode: "hand_to_hand" as const,
    breakOff: "normal" as const,
    strengthReducedByGroupStat: "intelligence" as const,
  };
  const otherDynamicCreature = {
    id: "cr_other_dynamic",
    name: "Other Dynamic Beast",
    attackStat: "combat" as const,
    combat: 6,
    endurance: 5,
    combatMode: "hand_to_hand" as const,
    breakOff: "normal" as const,
    woundsReduceStrength: true,
    strengthDeltaPerWound: -1,
    growth: { fromRound: 2, everyRounds: 1, strength: 1, endurance: 0 },
  };
  const catalog = {
    ...baseCatalog,
    creatures: [woundedCreature, reducedByStatCreature, otherDynamicCreature],
    characters: [
      {
        id: "op_ins_1",
        name: "Defender",
        role: "insurgent" as const,
        combat: 4,
        endurance: 4,
        intelligence: 5,
        leadership: 1,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    systems: baseCatalog.systems.map((sys) => ({
      ...sys,
      planets: sys.planets.map((p) => ({
        ...p,
        environs: p.environs.map((e) => (e.id === "env_01" ? { ...e, creatureId: "cr_wounded" } : e)),
      })),
    })),
  };
  const makeView = (promptContext: Record<string, unknown>): ObservedState => ({
    ...baseView,
    planets: (baseView.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) =>
        e.id === "env_01"
          ? {
              ...e,
              operatives: [
                {
                  id: "op_ins_1",
                  role: "insurgent" as const,
                  environId: "env_01",
                  lane: "mission_stack" as const,
                  wounds: 0,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  statModifiers: [],
                  ownedPossessionIds: [],
                  possessionCount: 0,
                  guardedById: null,
                  transportId: null,
                },
              ],
            }
          : e,
      ),
    })),
    visiblePrompts: [
      {
        promptId: "prm_bo",
        role: "insurgent",
        kind: "opcombat.posture",
        context: {
          environId: "env_01",
          source: "creature",
          mode: "hand_to_hand",
          objective: "kill",
          defenderIds: ["op_ins_1"],
          ...promptContext,
        },
      },
    ],
  });

  const queries = createRulesQuerySet();

  // Wounded creature on round 1: 7 - 3 = 4 vs defender 4 -> diff 0 (instead of unwounded diff +3)
  const boWounded = queries.previewBreakOff(
    makeView({ creatureId: "cr_wounded", creatureWounds: 3, round: 1 }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.equal(boWounded.kind, "exact");
  if (boWounded.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(0));
    assert.equal(boWounded.value.activeThreshold, expected.active);
    assert.equal(boWounded.value.inactiveThreshold, expected.inactive);
  }

  // Growth on round 2: 7 + 2 - 3 = 6 vs defender 4 -> diff +2
  const boGrown = queries.previewBreakOff(
    makeView({ creatureId: "cr_wounded", creatureWounds: 3, round: 2 }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.equal(boGrown.kind, "exact");
  if (boGrown.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(2));
    assert.equal(boGrown.value.activeThreshold, expected.active);
  }

  // Missing creatureWounds -> unknown incomplete_draft
  const boMissingWounds = queries.previewBreakOff(
    makeView({ creatureId: "cr_wounded", round: 1 }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.deepEqual(boMissingWounds, { kind: "unknown", reason: "incomplete_draft" });

  // Missing round when growth is defined -> unknown incomplete_draft
  const boMissingRound = queries.previewBreakOff(
    makeView({ creatureId: "cr_wounded", creatureWounds: 3 }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.deepEqual(boMissingRound, { kind: "unknown", reason: "incomplete_draft" });

  // strengthReducedByGroupStat + attackStat="intelligence": 8 - max(Int=5) = 3 vs defender Int 5 -> diff -2
  const boMental = queries.previewBreakOff(
    makeView({ creatureId: "cr_mental" }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.equal(boMental.kind, "exact");
  if (boMental.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(-2));
    assert.equal(boMental.value.activeThreshold, expected.active);
    assert.equal(boMental.value.inactiveThreshold, expected.inactive);
  }

  // Pre-review P2: explicit creatureId mismatch MUST NOT inherit another creature's prompt wounds or round
  const boMismatchedCreature = queries.previewBreakOff(
    makeView({ creatureId: "cr_wounded", creatureWounds: 3, round: 2 }),
    catalog,
    { environId: "env_01", attempt: "all", creatureId: "cr_other_dynamic" },
  );
  assert.deepEqual(boMismatchedCreature, { kind: "unknown", reason: "incomplete_draft" });

  // projectPrompts preserves creatureId and creatureWounds on opcombat.posture
  const baseState = createTestGameState();
  const stateWithPrompt: GameState = {
    ...baseState,
    activeDecisionWindow: {
      mode: "single",
      prompt: {
        promptId: "prm_creature_proj",
        role: "insurgent",
        kind: "opcombat.posture",
        context: {
          environId: "env_01",
          source: "creature",
          round: 2,
          creatureId: "cr_wounded",
          creatureWounds: 3,
          defenderIds: ["op_ins_1"],
        },
      },
    },
  };
  const projected = projectPrompts(stateWithPrompt, "insurgent");
  assert.equal(projected.visiblePrompts.length, 1);
  assert.equal(projected.visiblePrompts[0]!.context["creatureId"], "cr_wounded");
  assert.equal(projected.visiblePrompts[0]!.context["creatureWounds"], 3);
});

test("PR #9 Codex P2-3: missions.rearrange enforces one-transport-per-operative in builder options and validateIntent, and executes valid distinct/chained transfers", () => {
  const baseCampaign = loadSandbox();
  // Add a second non-exclusive insurgent transport and two extra co-located insurgent operatives
  const tr1Id = baseCampaign.possessions.transports.find(
    (t) => t.role === "insurgent" && t.exclusivePilotId === undefined,
  )!.id;
  const tr2Def = {
    ...baseCampaign.possessions.transports.find((t) => t.id === tr1Id)!,
    id: "tr_ins_courier_b",
    name: "Courier B",
    ownerOperativeId: "op_ins_02",
  };
  const baseInsChar = baseCampaign.characters.find((c) => c.id === "op_ins_01")!;
  const op3Def = { ...baseInsChar, id: "op_ins_03", name: "Agent Three" };
  const op4Def = { ...baseInsChar, id: "op_ins_04", name: "Agent Four" };
  const campaign: CampaignPack = {
    ...baseCampaign,
    characters: [...baseCampaign.characters, op3Def, op4Def],
    possessions: {
      ...baseCampaign.possessions,
      transports: [...baseCampaign.possessions.transports, tr2Def],
    },
  };

  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const session = createStarSystemSession(campaign, "scn_flashpoint", "p2-3-rearrange");
  const snap = session.host.getStateSnapshot();
  const catalog = session.host.getRoleView("insurgent").catalog;

  const baseOp = snap.board!.operatives["op_ins_01"]!;
  const baseTr = snap.board!.transports[tr1Id]!;

  // Co-locate op_ins_01 (owns tr1Id), op_ins_02 (owns tr_ins_courier_b), op_ins_03 (empty), op_ins_04 (empty) in env_01
  const state: GameState = {
    ...snap,
    activeTurnRole: "insurgent",
    phase: "mission",
    board: {
      ...snap.board!,
      activeTurnPhase: "mission",
      operatives: {
        ...snap.board!.operatives,
        op_ins_01: { ...baseOp, id: "op_ins_01", environId: "env_01", lane: "mission_stack", transportId: tr1Id },
        op_ins_02: {
          ...snap.board!.operatives["op_ins_02"]!,
          environId: "env_01",
          lane: "mission_stack",
          transportId: "tr_ins_courier_b",
        },
        op_ins_03: { ...baseOp, id: "op_ins_03", environId: "env_01", lane: "mission_stack", transportId: null },
        op_ins_04: { ...baseOp, id: "op_ins_04", environId: "env_01", lane: "mission_stack", transportId: null },
      },
      transports: {
        ...snap.board!.transports,
        [tr1Id]: { ...baseTr, id: tr1Id, zone: "on_map", environId: "env_01", ownerOperativeId: "op_ins_01" },
        tr_ins_courier_b: {
          ...baseTr,
          id: "tr_ins_courier_b",
          zone: "on_map",
          environId: "env_01",
          ownerOperativeId: "op_ins_02",
        },
      },
    },
  };

  const obs = new LocalGameHost(state, { kernel }).getObservedState("insurgent");
  const prompt = {
    promptId: "prm_rearrange_p2_3",
    role: "insurgent" as const,
    kind: "missions.rearrange" as const,
    context: {},
  };

  // 1. Builder option exclusion: after queueing tr1 -> op_ins_03, tr2 -> op_ins_03 MUST be excluded,
  //    while tr2 -> op_ins_04 (distinct empty) and tr2 -> op_ins_01 (vacated by tr1) remain allowed.
  const legal = kernel.intents.legalFor(obs, prompt, catalog);
  assert.equal(legal.mode, "composed");
  if (legal.mode !== "composed") return;

  const step0 = legal.builder.describe({});
  const xfer1To3 = step0.options.find((o) => o.id === `xfer_tr_${tr1Id}_to_op_ins_03`);
  assert.ok(xfer1To3 !== undefined, "Initial draft should allow transferring tr1 to empty op_ins_03");
  assert.equal(
    step0.options.some((o) => o.id === `xfer_tr_${tr1Id}_to_op_ins_02`),
    false,
    "Initial draft must exclude op_ins_02 who already holds tr_ins_courier_b",
  );

  const step1 = legal.builder.describe(xfer1To3.data ?? {});
  assert.equal(
    step1.options.some((o) => o.id === "xfer_tr_tr_ins_courier_b_to_op_ins_03"),
    false,
    "Second transfer must exclude op_ins_03 already claimed in trMap",
  );
  assert.equal(
    step1.options.some((o) => o.id === "xfer_tr_tr_ins_courier_b_to_op_ins_04"),
    true,
    "Second transfer should still allow distinct empty recipient op_ins_04",
  );
  assert.equal(
    step1.options.some((o) => o.id === "xfer_tr_tr_ins_courier_b_to_op_ins_01"),
    true,
    "Second transfer should allow op_ins_01 whose transport was reassigned away",
  );

  // 2. validateIntent rejects duplicate recipient (both transports -> op_ins_03) AND transfer to occupied owner
  const dupRes = kernel.intents.validateIntent(
    obs,
    prompt,
    {
      kind: "missions.rearrange",
      payload: {
        possessionAssignments: {},
        transportAssignments: {
          [tr1Id]: "op_ins_03",
          tr_ins_courier_b: "op_ins_03",
        },
      },
    },
    catalog,
  );
  assert.equal(dupRes.valid, false);

  const occupiedRes = kernel.intents.validateIntent(
    obs,
    prompt,
    {
      kind: "missions.rearrange",
      payload: {
        possessionAssignments: {},
        transportAssignments: {
          [tr1Id]: "op_ins_02",
        },
      },
    },
    catalog,
  );
  assert.equal(occupiedRes.valid, false);

  // 3. Valid distinct transfers (tr1 -> op_ins_03, tr2 -> op_ins_04) validate and execute cleanly on the host
  const distinctPayload = {
    possessionAssignments: {},
    transportAssignments: {
      [tr1Id]: "op_ins_03",
      tr_ins_courier_b: "op_ins_04",
    },
  };
  const distinctValid = kernel.intents.validateIntent(
    obs,
    prompt,
    { kind: "missions.rearrange", payload: distinctPayload },
    catalog,
  );
  assert.equal(distinctValid.valid, true);

  const afterDistinct = kernel.phaseDriver.advance(state, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.rearrange", payload: distinctPayload },
  });
  assert.equal(afterDistinct.state.board!.transports[tr1Id]!.ownerOperativeId, "op_ins_03");
  assert.equal(afterDistinct.state.board!.transports["tr_ins_courier_b"]!.ownerOperativeId, "op_ins_04");
  assert.equal(afterDistinct.state.board!.operatives["op_ins_01"]!.transportId, null);
  assert.equal(afterDistinct.state.board!.operatives["op_ins_02"]!.transportId, null);
  assert.equal(afterDistinct.state.board!.operatives["op_ins_03"]!.transportId, tr1Id);
  assert.equal(afterDistinct.state.board!.operatives["op_ins_04"]!.transportId, "tr_ins_courier_b");

  // 4. Chained transfer (tr2 -> op_ins_01, tr1 -> op_ins_03) validates and executes cleanly regardless of key order
  const chainedPayload = {
    possessionAssignments: {},
    transportAssignments: {
      tr_ins_courier_b: "op_ins_01",
      [tr1Id]: "op_ins_03",
    },
  };
  const chainedValid = kernel.intents.validateIntent(
    obs,
    prompt,
    { kind: "missions.rearrange", payload: chainedPayload },
    catalog,
  );
  assert.equal(chainedValid.valid, true);

  const afterChained = kernel.phaseDriver.advance(state, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "missions.rearrange", payload: chainedPayload },
  });
  assert.equal(afterChained.state.board!.transports[tr1Id]!.ownerOperativeId, "op_ins_03");
  assert.equal(afterChained.state.board!.transports["tr_ins_courier_b"]!.ownerOperativeId, "op_ins_01");
  assert.equal(afterChained.state.board!.operatives["op_ins_01"]!.transportId, "tr_ins_courier_b");
  assert.equal(afterChained.state.board!.operatives["op_ins_02"]!.transportId, null);
  assert.equal(afterChained.state.board!.operatives["op_ins_03"]!.transportId, tr1Id);
});

test("PR #9 Codex P2 (f9dc0a1): previewBreakOff uses creature.attackStat for defense and applies round-1 surpriseShift", () => {
  const baseCatalog = createSyntheticPublicCatalog();
  const baseView = DECISION_FIXTURES["opcombat.posture"].observed;
  const mentalCreature = {
    id: "cr_mental_5",
    name: "Psionic Stalker",
    attackStat: "intelligence" as const,
    combat: 5,
    endurance: 4,
    combatMode: "hand_to_hand" as const,
    breakOff: "normal" as const,
  };
  const surpriseCreature = {
    id: "cr_ambush",
    name: "Ambush Beast",
    attackStat: "combat" as const,
    combat: 4,
    endurance: 4,
    combatMode: "hand_to_hand" as const,
    breakOff: "normal" as const,
    surpriseShift: 2,
  };
  const surpriseAndGrowthCreature = {
    id: "cr_ambush_grow",
    name: "Growing Ambush Beast",
    attackStat: "combat" as const,
    combat: 4,
    endurance: 4,
    combatMode: "hand_to_hand" as const,
    breakOff: "normal" as const,
    surpriseShift: 2,
    growth: { fromRound: 2, everyRounds: 1, strength: 1, endurance: 0 },
  };
  const catalog = {
    ...baseCatalog,
    creatures: [mentalCreature, surpriseCreature, surpriseAndGrowthCreature],
    possessions: [
      {
        id: "pos_negate_surprise",
        name: "Motion Sensor",
        classificationByProfile: {
          faq: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          as_printed: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
        },
        modes: [
          {
            id: "sense_mode",
            label: "Negate Surprise",
            trigger: "on_character_combat" as const,
            durability: { kind: "permanent" as const },
            effects: [{ kind: "override_rule_flag" as const, flag: "negate_creature_surprise" as const }],
          },
        ],
      },
      {
        id: "pos_split_mods",
        name: "Tactical Rig",
        classificationByProfile: {
          faq: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          as_printed: { kind: "object" as const, countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
        },
        modes: [
          {
            id: "rig_mode",
            label: "Split Modifiers",
            trigger: "passive" as const,
            durability: { kind: "permanent" as const },
            effects: [
              { kind: "modify_stat" as const, stat: "combat" as const, delta: 3, appliesTo: "owner" as const, duration: "passive" as const },
              { kind: "modify_stat" as const, stat: "intelligence" as const, delta: 1, appliesTo: "owner" as const, duration: "passive" as const },
            ],
          },
        ],
      },
    ],
    characters: [
      {
        id: "op_ins_1",
        name: "Thinker",
        role: "insurgent" as const,
        combat: 1,
        endurance: 4,
        intelligence: 5,
        leadership: 0,
        diplomacy: 1,
        navigation: 1,
      },
    ],
  };
  const makeView = (promptContext: Record<string, unknown>, defenderWounds = 0): ObservedState => ({
    ...baseView,
    planets: (baseView.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) =>
        e.id === "env_01"
          ? {
              ...e,
              operatives: [
                {
                  id: "op_ins_1",
                  role: "insurgent" as const,
                  environId: "env_01",
                  lane: "mission_stack" as const,
                  wounds: defenderWounds,
                  detected: true,
                  actedThisTurn: false,
                  disabledThisPhase: false,
                  statModifiers: [],
                  ownedPossessionIds: ["pos_split_mods"],
                  possessionCount: 1,
                  guardedById: null,
                  transportId: null,
                },
              ],
            }
          : e,
      ),
    })),
    visiblePrompts: [
      {
        promptId: "prm_bo_attack_stat",
        role: "insurgent",
        kind: "opcombat.posture",
        context: {
          environId: "env_01",
          source: "creature",
          mode: "hand_to_hand",
          objective: "kill",
          defenderIds: ["op_ins_1"],
          ...promptContext,
        },
      },
    ],
  });

  const queries = createRulesQuerySet();

  // Strength-5 mental creature vs defender Combat 1 / Intelligence 5 -> diff 0 (Int), thresholds 3/4 (not Combat diff +4 -> 2/3)
  const boMental = queries.previewBreakOff(
    makeView({ creatureId: "cr_mental_5" }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.equal(boMental.kind, "exact");
  if (boMental.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(0));
    assert.equal(boMental.value.activeThreshold, expected.active);
    assert.equal(boMental.value.inactiveThreshold, expected.inactive);
  }

  // Pre-review P3: wounded defender with +3 combat and +1 intelligence modifiers -> wounds do not reduce Int, only +1 Int applies (5 vs 6 -> diff -1)
  const boMentalWoundedMod = queries.previewBreakOff(
    makeView({ creatureId: "cr_mental_5" }, 2),
    catalog,
    { environId: "env_01", attempt: "all", declaredItemIds: ["pos_split_mods"] },
  );
  assert.equal(boMentalWoundedMod.kind, "exact");
  if (boMentalWoundedMod.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(-1));
    assert.equal(boMentalWoundedMod.value.activeThreshold, expected.active);
    assert.equal(boMentalWoundedMod.value.inactiveThreshold, expected.inactive);
  }

  // surpriseShift: +2 on round 1, 0 on round 2, unknown when round missing
  const boSurpriseR1 = queries.previewBreakOff(
    makeView({ creatureId: "cr_ambush", round: 1 }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.equal(boSurpriseR1.kind, "exact");
  if (boSurpriseR1.kind === "exact") {
    // 4 vs defender Combat 1 -> diff +3 (base col +2..+3), +2 surpriseShift -> +2 columns
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(3) + 2);
    assert.equal(boSurpriseR1.value.activeThreshold, expected.active);
    assert.equal(boSurpriseR1.value.inactiveThreshold, expected.inactive);
  }

  const boSurpriseR2 = queries.previewBreakOff(
    makeView({ creatureId: "cr_ambush", round: 2 }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.equal(boSurpriseR2.kind, "exact");
  if (boSurpriseR2.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(3));
    assert.equal(boSurpriseR2.value.activeThreshold, expected.active);
    assert.equal(boSurpriseR2.value.inactiveThreshold, expected.inactive);
  }

  const boSurpriseNoRound = queries.previewBreakOff(
    makeView({ creatureId: "cr_ambush" }),
    catalog,
    { environId: "env_01", attempt: "all" },
  );
  assert.deepEqual(boSurpriseNoRound, { kind: "unknown", reason: "incomplete_draft" });

  // Pre-review P2: negate_creature_surprise yields exact unshifted thresholds without a round; growth still requires one
  const boNegatedNoRound = queries.previewBreakOff(
    makeView({ creatureId: "cr_ambush" }),
    catalog,
    { environId: "env_01", attempt: "all", declaredItemIds: ["pos_negate_surprise"] },
  );
  assert.equal(boNegatedNoRound.kind, "exact");
  if (boNegatedNoRound.kind === "exact") {
    const expected = lookupBreakOffThresholdsBrowser(operativeDiffBaseColumn(3));
    assert.equal(boNegatedNoRound.value.activeThreshold, expected.active);
    assert.equal(boNegatedNoRound.value.inactiveThreshold, expected.inactive);
  }

  const boGrowNegatedNoRound = queries.previewBreakOff(
    makeView({ creatureId: "cr_ambush_grow" }),
    catalog,
    { environId: "env_01", attempt: "all", declaredItemIds: ["pos_negate_surprise"] },
  );
  assert.deepEqual(boGrowNegatedNoRound, { kind: "unknown", reason: "incomplete_draft" });
});

test("previewBreakOff scales hostile residents only for declared items, rounding down to at least one", () => {
  const campaign = loadSandbox();
  const catalog = createSyntheticPublicCatalog();
  const base = DECISION_FIXTURES["opcombat.posture"].observed;
  const defender = { ...campaign.characters[0]!, role: "insurgent" as const, combat: 4 };
  const view: ObservedState = {
    ...base,
    planets: (base.planets ?? []).map((planet) => ({
      ...planet,
      environs: planet.environs.map((env) => ({
        ...env,
        operatives: [{
          id: defender.id, role: defender.role, environId: env.id, lane: "mission_stack" as const,
          wounds: 0, detected: true, actedThisTurn: false, disabledThisPhase: false,
          statModifiers: [], ownedPossessionIds: ["ecm_scrambler"], possessionCount: 1, guardedById: null, transportId: null,
        }],
      })),
    })),
  };
  const queries = createRulesQuerySet();
  function thresholds(combat: number, declared: boolean, defense = 4) {
    const preview = queries.previewBreakOff(view, {
      ...catalog,
      characters: [{ ...defender, combat: defense }],
      possessions: campaign.possessions.possessions,
      speciesProfiles: [{ ...catalog.speciesProfiles[0]!, combat }],
    }, {
      environId: "env_01", source: "hostile_residents", attempt: "all",
      activeDefenderIds: [defender.id], declaredItemIds: declared ? ["ecm_scrambler"] : [],
    });
    assert.equal(preview.kind, "exact");
    return [preview.value.activeThreshold, preview.value.inactiveThreshold];
  }
  assert.deepEqual(thresholds(5, false), [2, 4]);
  assert.deepEqual(thresholds(5, true), [3, 5]);
  assert.deepEqual(thresholds(5, true, 3), [3, 5]); // Rounding up would give equal strengths.
  assert.deepEqual(thresholds(1, true), [3, 5]); // Zero strength would give a -4 differential.
});

test("Subversion lets the non-phasing player choose two specific militia or one patrol", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemSession(campaign, "scn_flashpoint", "subvert").host.getStateSnapshot();
  const board = base.board!;
  const card = campaign.events.find((c) => c.urban.letters.includes("T"))!;
  const unit = (id: string, category = "militia") => ({
    ...Object.values(board.units)[0]!, id, role: "hegemony" as const, environId: "env_01",
    status: "on_map" as const, templateId: campaign.units.find((u) =>
      u.role === "hegemony" && u.category === category)!.id,
  });
  const state: GameState = {
    ...base, activeTurnRole: "insurgent", phase: "mission",
    actionDeck: { drawPile: [], discardPile: [], resolving: [card.id], reservedBonusBatches: {} },
    board: {
      ...board,
      units: { a: unit("a"), b: unit("b"), c: unit("c"), p: unit("p", "patrol") },
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" },
      },
      missionGroups: {
        group: {
          id: "group", role: "insurgent", environId: "env_01", missionCode: "T",
          memberIds: ["op_ins_01"], isCamp: false, targetOperativeId: null, declaredPossessionIds: [],
          accumulatedLetters: 1, banked: false, aborted: false, searchedThisPhase: false, completed: false,
        },
      },
    },
  };
  const result = handleMissionCardFrame(state, {
    kind: "mission_card", frameId: "mc_subvert", environId: "env_01", cardId: card.id,
    eventCursor: 1, letterCursor: 0, processedTargetIds: [], pendingMultiGroupCompletionIds: [],
  }, services, { kind: "enter" });
  assert.ok(result.step.kind === "await" && result.step.decision.mode === "single");
  const pending = { ...result.state, activeDecisionWindow: result.step.decision };
  const host = new LocalGameHost(pending, { kernel });
  const view = host.getObservedState("hegemony");
  const catalog = host.getRoleView("hegemony").catalog;
  const prompt = view.visiblePrompts![0]!;
  assert.equal(prompt.kind, "missions.chooseTarget");
  assert.equal(prompt.role, "hegemony");
  assert.equal(projectPrompts(pending, "insurgent").visiblePrompts.length, 0);
  const legal = kernel.intents.legalFor(view, prompt, catalog);
  assert.equal(legal.mode, "composed");
  const builder = legal.builder;
  const first = builder.describe({}).options.find((o) => o.id === "b")!.data!;
  const second = builder.describe(first);
  assert.equal(second.canCommit, false);
  assert.deepEqual(second.options.map((o) => o.id), ["a", "c"]);
  const action = builder.build(second.options.find((o) => o.id === "c")!.data!)!;
  assert.deepEqual(action.payload, { unitIds: ["b", "c"] });
  assert.ok(kernel.intents.validateIntent(view, prompt, action, catalog).valid);
  assert.ok(builder.build({ unitIds: ["p"] }));
  for (const payload of [
    { targetId: "b" }, { unitIds: [] }, { unitIds: ["b"] }, { unitIds: ["b", "b"] },
    { unitIds: ["a", "p"] }, { unitIds: ["b", "unknown"] }, { unitIds: ["a", "b", "c"] },
    { unitIds: ["b", "c"], targetId: "a" }, { unitIds: ["b", ,] },
  ]) {
    assert.equal(builder.build(payload), null);
    assert.equal(kernel.intents.validateIntent(view, prompt, { ...action, payload }, catalog).valid, false);
  }
  const frame = result.step.frame as MissionCardFrame;
  const resume = (payload: typeof action.payload) => handleMissionCardFrame(result.state, frame, services, {
    kind: "action", role: "hegemony", action: { ...action, payload },
  });
  assert.throws(() => resume({ unitIds: ["b"] }), /complete selection/);
  const units = resume(action.payload).state.board!.units;
  assert.deepEqual(["a", "b", "c", "p"].map((id) => units[id]!.status),
    ["on_map", "eliminated", "eliminated", "on_map"]);
});

test("Break-off projects only own stat changes and respects combat filters and wounds", () => {
  const campaign = loadSandbox();
  const kernel = createStarSystemKernel(campaign);
  const base = createStarSystemSession(campaign, "scn_flashpoint", "break-off").host.getStateSnapshot();
  const op = base.board!.operatives["op_ins_01"]!;
  const bonus = {
    id: "private_modifier", sourceId: "private_source", stat: "combat" as const, delta: 4,
    duration: "combat" as const, appliesTo: "owner" as const,
    combatSide: "defender" as const, combatModeFilter: "hand_to_hand" as const,
  };
  const host = new LocalGameHost({
    ...base, board: {
      ...base.board!, operatives: {
        ...base.board!.operatives,
        [op.id]: { ...op, lane: "mission_stack", environId: "env_01", wounds: 1,
          activeModifiers: [bonus, { ...bonus, id: "other_side", combatSide: "attacker" }] },
      },
    },
  }, { kernel });
  const catalog = createSyntheticPublicCatalog();
  const modified = {
    ...catalog, characters: [{ ...campaign.characters.find((c) => c.id === op.id)!, combat: 5 }],
    speciesProfiles: [{ ...catalog.speciesProfiles[0]!, combat: 8 }],
  };
  const params = {
    source: "hostile_residents" as const, activeDefenderIds: [op.id], environId: "env_01", attempt: "all" as const,
  };
  const queries = createRulesQuerySet();
  const own = host.getObservedState("insurgent");
  const enemy = host.getObservedState("hegemony");
  assert.ok(!JSON.stringify(own).includes("private_source"));
  const visible = enemy.planets!.flatMap((p) => p.environs).flatMap((e) => e.operatives).find((o) => o.id === op.id)!;
  assert.equal(visible.statModifiers, undefined);
  // The owner sees when each temporary modifier ends, so simulated continuations can expire it.
  assert.deepEqual(own.planets!.flatMap((p) => p.environs).flatMap((e) => e.operatives)
    .find((o) => o.id === op.id)!.statModifiers?.map((mod) => mod.duration), ["combat", "combat"]);
  assert.equal(queries.previewBreakOff(enemy, modified, params).kind, "unknown");
  for (const mode of ["hand_to_hand", "firefight"] as const) {
    const preview = queries.previewBreakOff(own, modified, { ...params, mode });
    assert.equal(preview.kind, "exact");
    assert.deepEqual([preview.value.activeThreshold, preview.value.inactiveThreshold],
      mode === "hand_to_hand" ? [3, 4] : [2, 3]);
  }
});

function checkMissionSubset(kind: "prisoner" | "operative" | "unit") {
  const sandbox = loadSandbox();
  const effects: CampaignPack["missions"][number]["outcomesByLetterCount"][string] = kind === "unit"
    ? [{ kind: "eliminate_enemy_units", maxUnits: 2, targetScope: "environ", chooser: "phasing" }]
    : kind === "operative"
      ? [{ kind: "kill_operatives", scope: "mission_group", count: 2, chooser: "phasing" }]
      : [{ kind: "free_prisoners", maxCount: 2, scope: "environ" }];
  const campaign: CampaignPack = {
    ...sandbox,
    missions: sandbox.missions.map((mission) => mission.code === "F" && mission.role === "insurgent"
      ? { ...mission, outcomesByLetterCount: { "2": effects } }
      : mission),
  };
  const kernel = createStarSystemKernel(campaign);
  const services = { context: kernel.context, profiles: kernel.profiles, modifiers: kernel.modifiers };
  const base = createStarSystemSession(campaign, "scn_flashpoint", "rescue").host.getStateSnapshot();
  const board = base.board!;
  const actor = { ...board.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const };
  const member = (id: string) => ({ ...actor, id, lane: kind === "prisoner" ? "prisoner" as const : "mission_stack" as const });
  const unit = (id: string) => ({
    ...Object.values(board.units)[0]!, id, role: "hegemony" as const, status: "on_map" as const,
    environId: "env_01", templateId: campaign.units.find((u) => u.role === "hegemony")!.id,
  });
  const state: GameState = {
    ...base, activeTurnRole: "insurgent", phase: "mission",
    board: {
      ...board,
      units: kind === "unit" ? { a: unit("a"), b: unit("b"), c: unit("c") } : {},
      operatives: kind === "unit" ? { [actor.id]: actor }
        : { [actor.id]: actor, a: member("a"), b: member("b"), c: member("c") },
      missionGroups: {
        group: {
          id: "group", role: "insurgent", environId: "env_01", missionCode: "F",
          memberIds: kind === "operative" ? ["a", "b", "c"] : [actor.id], isCamp: false, targetOperativeId: null, declaredPossessionIds: [],
          accumulatedLetters: 2, banked: false, aborted: false, searchedThisPhase: false, completed: false,
        },
      },
    },
  };
  const result = handleMissionCleanupFrame(state, {
    kind: "mission_cleanup", frameId: "cleanup_rescue", environId: "env_01",
    deferredCompletionGroupIds: ["group"], outstandingFailureRollGroupIds: [],
    cardsRestored: false, finalReshuffleDone: false,
  }, services, { kind: "enter" });
  assert.ok(result.step.kind === "await" && result.step.decision.mode === "single");
  const host = new LocalGameHost({ ...result.state, activeDecisionWindow: result.step.decision }, { kernel });
  const view = host.getObservedState("insurgent");
  const prompt = view.visiblePrompts![0]!;
  assert.equal(prompt.kind, "missions.chooseTarget");
  assert.equal(prompt.context["requiredCount"], 2);
  const catalog = host.getRoleView("insurgent").catalog;
  const legal = kernel.intents.legalFor(view, prompt, catalog);
  assert.equal(legal.mode, "composed");
  const first = legal.builder.describe({}).options.find((o) => o.id === "b")!.data!;
  const next = legal.builder.describe(first);
  assert.equal(next.canCommit, false);
  assert.deepEqual(next.options.map((o) => o.id), ["a", "c"]);
  const action = legal.builder.build(next.options.find((o) => o.id === "c")!.data!)!;
  assert.equal(prompt.context["targetKind"], kind);
  const field = kind === "unit" ? "unitIds" : "operativeIds";
  assert.deepEqual(action.payload, { [field]: ["b", "c"] });
  assert.ok(kernel.intents.validateIntent(view, prompt, action, catalog).valid);
  for (const payload of [
    { targetId: "b" }, { [field]: ["b"] }, { [field]: ["b", "b"] },
    { [field]: ["a", "b", "c"] }, { [field]: ["b", actor.id] },
    { [kind === "unit" ? "operativeIds" : "unitIds"]: ["b", "c"] },
  ]) {
    assert.equal(legal.builder.build(payload), null);
    assert.equal(kernel.intents.validateIntent(view, prompt, { ...action, payload }, catalog).valid, false);
  }
  const frame = result.step.frame as MissionCleanupFrame;
  const resume = (payload: typeof action.payload) => handleMissionCleanupFrame(result.state, frame, services, {
    kind: "action", role: "insurgent", action: { ...action, payload },
  });
  assert.throws(() => resume({ [field]: [] }), /complete selection/);
  assert.throws(() => resume({ [field]: ["b"] }), /complete selection/);
  assert.throws(() => resume({ [field]: ["b", "b"] }), /complete selection/);
  const after = resume(action.payload).state.board!;
  const ids = ["a", "b", "c"];
  if (kind === "unit") {
    assert.deepEqual(ids.map((id) => after.units[id]!.status), ["on_map", "eliminated", "eliminated"]);
  } else {
    assert.deepEqual(ids.map((id) => after.operatives[id]!.lane), kind === "prisoner"
      ? ["prisoner", "mission_stack", "mission_stack"] : ["mission_stack", "eliminated", "eliminated"]);
  }
}

for (const kind of ["prisoner", "operative", "unit"] as const) {
  test(`Mission cleanup selects b and c from three eligible ${kind} targets`, () => checkMissionSubset(kind));
}

test("Break-off counts a declared combat bonus once and keeps unrelated modifier sources private", () => {
  const sandbox = loadSandbox();
  const item = "sniper_weapon";
  const id = "op_ins_01";
  const species = { ...sandbox.galaxy.speciesProfiles[0]!, combat: 5 };
  const campaign: CampaignPack = {
    ...sandbox,
    characters: sandbox.characters.map((c) => c.id === id ? { ...c, combat: 4 } : c),
    galaxy: { ...sandbox.galaxy, speciesProfiles: [species] },
  };
  const kernel = createStarSystemKernel(campaign);
  const base = createStarSystemSession(campaign, "scn_flashpoint", "bonus").host.getStateSnapshot();
  const board = base.board!;
  const catalog = {
    ...createSyntheticPublicCatalog(), characters: campaign.characters, possessions: campaign.possessions.possessions,
    speciesProfiles: [{ ...species, id: "species_urban" }],
  };
  const params = {
    source: "hostile_residents" as const, environId: "env_01", activeDefenderIds: [id], attempt: "all" as const,
  };
  for (const sourceId of [item, "private_effect", null]) {
    const state: GameState = {
      ...base, board: {
        ...board,
        possessions: {
          ...board.possessions, [item]: { ...board.possessions[item]!, zone: "owned", ownerOperativeId: id },
        },
        operatives: {
          ...board.operatives, [id]: {
            ...board.operatives[id]!, environId: "env_01", lane: "mission_stack", wounds: 0,
            activeModifiers: sourceId === null ? [] : [{
              id: "bonus", sourceId, stat: "combat", delta: 1, duration: "combat", appliesTo: "owner",
            }],
          },
        },
      },
    };
    const host = new LocalGameHost(state, { kernel });
    const own = host.getObservedState("insurgent");
    const enemy = host.getObservedState("hegemony");
    assert.ok(!JSON.stringify(own).includes("private_effect"));
    const opponentView = enemy.planets!.flatMap((p) => p.environs).flatMap((e) => e.operatives).find((o) => o.id === id)!;
    assert.equal(opponentView.statModifiers, undefined);
    assert.equal(opponentView.ownedPossessionIds, null);
    const live = buildOperativeCombatProfile(state, {
      ...params, speciesId: species.id, defenderDeclaredItemIds: [item, item],
    }, kernel.context);
    const preview = createRulesQuerySet().previewBreakOff(own, catalog, { ...params, declaredItemIds: [item, item] });
    assert.equal(preview.kind, "exact");
    assert.deepEqual([preview.value.activeThreshold, preview.value.inactiveThreshold],
      [live.breakActiveThreshold, live.breakInactiveThreshold]);
    assert.equal(preview.value.inactiveThreshold, sourceId === "private_effect" ? 5 : 4);
  }
});

test("missions.assign options and intents match live stat prerequisites with bonuses, penalties and wounds", () => {
  const sandbox = loadSandbox();
  const id = "op_ins_01";
  const lead = "op_ins_02";
  const environId = "env_01";
  for (const [stat, base, wounds, delta, effective, baseOnly] of [
    ["intelligence", 1, 0, 3, true, false],
    ["intelligence", 4, 0, -2, false, true],
    ["combat", 4, 2, 0, false, true],
    ["combat", 4, 2, 1, true, true],
  ] as const) {
    const prerequisites = {
      I: { kind: "actor_min_stat", stat, min: 3 },
      D: { kind: "group_any_min_stat", stat, min: 3, useEffective: true },
      S: { kind: "group_any_min_stat", stat, min: 3, useEffective: false },
    } as const;
    const campaign: CampaignPack = {
      ...sandbox,
      characters: sandbox.characters.map((c) =>
        c.id === id || c.id === lead ? { ...c, [stat]: c.id === id ? base : 1 } : c),
      missions: sandbox.missions.map((m) =>
        m.role === "insurgent" && (m.code === "I" || m.code === "D" || m.code === "S")
          ? { ...m, assignPrerequisites: [prerequisites[m.code]] } : m),
    };
    const kernel = createStarSystemKernel(campaign);
    const snap = createStarSystemSession(campaign, "scn_flashpoint", "mission-stats").host.getStateSnapshot();
    const state: GameState = {
      ...snap, phase: "mission", activeTurnRole: "insurgent",
      activeDecisionWindow: {
        mode: "single",
        prompt: { kind: "missions.assign", role: "insurgent", promptId: "assign_stats", context: { environId } },
      },
      board: {
        ...snap.board!,
        operatives: {
          [lead]: { ...snap.board!.operatives[lead]!, environId, lane: "mission_stack", wounds: 0, activeModifiers: [] },
          [id]: {
            ...snap.board!.operatives[id]!, environId, lane: "mission_stack", wounds,
            activeModifiers: [{ id: "mod", sourceId: "effect", stat, delta, duration: "phase", appliesTo: "owner" }],
          },
        },
      },
    };
    const host = new LocalGameHost(state, { kernel });
    const view = host.getObservedState("insurgent");
    const prompt = view.visiblePrompts![0]!;
    const catalog = host.getRoleView("insurgent").catalog;
    const legal = kernel.intents.legalFor(view, prompt, catalog);
    assert.equal(legal.mode, "composed");
    const menu = legal.builder.describe({});
    for (const missionCode of ["I", "D", "S"] as const) {
      const expected = missionCode === "S" ? baseOnly : effective;
      const live = evaluateCondition(prerequisites[missionCode], state, {
        ruleContext: kernel.context, actorRole: "insurgent", actorOperativeId: id, memberIds: [id], environId,
      });
      const label = [missionCode, stat, base, wounds, delta].join(" ");
      assert.equal(live, expected, label);
      assert.equal(menu.options.find((o) => o.id === "mission_" + missionCode)?.enabled, live, label);
      // Only the second member can qualify in the pair. An actor check must still use the lead.
      for (const memberIds of [[id], [lead, id]]) {
        const payload = { assignments: [{ missionCode, environId, memberIds }] };
        const valid = kernel.intents.validateIntent(view, prompt, { kind: "missions.assign", payload }, catalog).valid;
        assert.equal(valid, live && (missionCode !== "I" || memberIds[0] === id), label);
      }
    }
  }
});

test("Banking uses the C2 cursor through a two-card reshuffle in a size-four Environ", () => {
  const sandbox = loadSandbox();
  const campaign: CampaignPack = {
    ...sandbox,
    // Keep the same group eligible for a banking decision on all four draws.
    missions: sandbox.missions.map((m) => m.code === "D" ? { ...m, maxLetters: 5 } : m),
    events: sandbox.events.slice(0, 2).map((card) => ({
      ...card, urban: {
        letters: ["D"], event: { ...card.urban.event, availableTiers: [], effects: [] },
      },
    })),
  };
  const kernel = createStarSystemKernel(campaign);
  const snap = createStarSystemSession(campaign, "scn_flashpoint", "bank-cursor").host.getStateSnapshot();
  const board = snap.board!;
  const environId = "env_01";
  const planet = board.planets["planet_01"]!;
  const group = (id: string, missionCode: "D" | "R", member: string) => ({
    id, missionCode, environId, role: "insurgent" as const, memberIds: [member], isCamp: false,
    targetOperativeId: null, declaredPossessionIds: [], accumulatedLetters: 0,
    banked: false, aborted: false, searchedThisPhase: false, completed: false,
  });
  let state: GameState = {
    ...snap, activeTurnRole: "insurgent", phase: "mission", activeDecisionWindow: null, pendingDecisions: [],
    actionDeck: { drawPile: campaign.events.map((c) => c.id), discardPile: [], resolving: [], reservedBonusBatches: {} },
    board: {
      ...board,
      planets: { ...board.planets, planet_01: { ...planet, loyalty: -1, controlState: "hegemony_controlled" } },
      operatives: {
        ...board.operatives,
        op_ins_01: { ...board.operatives["op_ins_01"]!, environId, lane: "mission_stack" },
        op_ins_02: { ...board.operatives["op_ins_02"]!, environId, lane: "mission_stack" },
      },
      missionGroups: { d: group("d", "D", "op_ins_01"), r: group("r", "R", "op_ins_02") },
    },
    frameStack: [{
      kind: "mission_environ", frameId: "private_cursor", phasingRole: "insurgent", environId,
      remainingGroupIds: ["d", "r"], drawCount: 0, drawLimit: 4, stopReason: null,
      bonusEligible: true, seenEventIds: [], resolvedConflictGroups: [],
    }],
  };
  const queries = createRulesQuerySet();
  for (let count = 1; count <= 4; count++) {
    const bank = runScheduler(state, kernel, {
      kind: "action", role: "insurgent", action: { kind: "missions.drawOrStop", payload: { decision: "draw" } },
    });
    assert.ok(bank.ok);
    const host = new LocalGameHost(bank.state, { kernel });
    const view = host.getObservedState("insurgent");
    const prompt = view.visiblePrompts![0]!;
    assert.equal(prompt.kind, "missions.bankOrContinue");
    assert.equal(prompt.context["drawCount"], count);
    assert.equal(prompt.context["drawLimit"], 4);
    assert.equal(prompt.context["frameId"], undefined);
    assert.equal(prompt.context["cardId"], undefined);
    assert.equal(projectPrompts(bank.state, "hegemony").visiblePrompts.length, 0);
    const preview = queries.previewContinueMission(view, host.getRoleView("insurgent").catalog, { environId, groupId: "d" });
    assert.equal(preview.kind, "exact");
    assert.equal(preview.value.drawsRemainingForRebellion, 4 - count);
    assert.equal(preview.value.summaryNote.includes("unlock Start Rebellion"), count < 4);
    if (count === 4) {
      assert.equal(view.deckSummary!.discardPileCount + view.deckSummary!.resolvingCount, 2);
      assert.match(preview.value.summaryNote, /no draws left/);
      break;
    }
    const next = runScheduler(bank.state, kernel, {
      kind: "action", role: "insurgent", action: { kind: "missions.bankOrContinue", payload: { decision: "continue" } },
    });
    assert.ok(next.ok);
    assert.equal(projectPrompts(next.state, "insurgent").visiblePrompts[0]?.kind, "missions.drawOrStop");
    state = next.state;
  }
});
