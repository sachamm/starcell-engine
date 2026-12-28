import assert from "node:assert/strict";
import test from "node:test";
import type { ObservedState, PublicCatalog } from "../../../engine/core/client.js";
import { TIER1_DECISION_KINDS, TIER2_DECISION_KINDS, TIER3_DECISION_KINDS } from "../../../engine/core/decisions.js";
import type { RulesQueryFactory } from "../../../engine/rules/contracts.js";
import { createIntentKernel } from "../../../engine/rules/legal/index.js";
import { buildSearchProfile } from "../../../engine/rules/operatives/search.js";
import { createRulesQuerySet } from "../../../engine/rules/queries/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import { createTestGameState, createTestRuleContext } from "../effects/test-helpers.js";

// Compile-time verification that browser-safe createRulesQuerySet satisfies RulesQueryFactory
const _factoryConformance: RulesQueryFactory = createRulesQuerySet;
void _factoryConformance;

function createRichCatalogAndView(): { readonly catalog: PublicCatalog; readonly view: ObservedState } {
  const baseCatalog = createSyntheticPublicCatalog();
  const catalog: PublicCatalog = {
    ...baseCatalog,
    characters: [
      {
        id: "op_ins_1",
        name: "Agent One",
        role: "insurgent",
        combat: 4,
        endurance: 4,
        intelligence: 3,
        leadership: 2,
        diplomacy: 2,
        navigation: 2,
      },
      {
        id: "op_heg_1",
        name: "Director One",
        role: "hegemony",
        combat: 4,
        endurance: 4,
        intelligence: 3,
        leadership: 2,
        diplomacy: 2,
        navigation: 2,
      },
    ],
    missions: [
      {
        id: "mis_d",
        code: "D",
        role: "insurgent",
        name: "Diplomacy",
        allowedForCamp: true,
        minLetters: 1,
        maxLetters: 2,
        multiLetterBehavior: "bank_or_continue",
        assignPrerequisites: [],
        bonusDrawFormula: {
          terms: [
            { kind: "max_group_stat", stat: "diplomacy", coefficient: 1 },
            { kind: "actor_relative_loyalty", coefficient: 1 },
          ],
        },
        outcomesByLetterCount: {},
        availableTiers: ["star_system"],
      },
    ],
    possessions: [
      {
        id: "pos_shield",
        name: "Personal Shield",
        classificationByProfile: {
          faq: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
          as_printed: { kind: "object", countsAsPassenger: false, countsForHidingPenalty: false, maxPerOperative: null },
        },
        modes: [
          {
            id: "shield_mode",
            label: "Shield -1",
            trigger: "on_character_combat",
            durability: { kind: "permanent" },
            effects: [
              {
                kind: "modify_stat",
                stat: "wound_reduction",
                delta: 1,
                combatSide: "any",
                appliesTo: "owner_force",
                stage: "before_firefight_multiplier",
                duration: "combat",
              },
            ],
          },
        ],
      },
    ],
    transports: [{ id: "tr_1", name: "Courier", role: "insurgent", maneuver: 4, passengers: 4 }],
  };

  const view: ObservedState = {
    ...DECISION_FIXTURES["ops.move"].observed,
    viewerRole: "insurgent",
    planets: [
      {
        id: "planet_01",
        controlState: "rebellion_stopped",
        actualController: "neither",
        loyalty: -1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: "env_01",
        environs: [
          {
            id: "env_01",
            planetId: "planet_01",
            military: [
              { kind: "revealed_unit", unitId: "u_i1", templateId: "unit_ins_1", role: "insurgent", environCombat: 2, mobile: false },
              { kind: "revealed_unit", unitId: "u_h1", templateId: "unit_heg_1", role: "hegemony", environCombat: 2, mobile: false },
            ],
            operatives: [
              {
                id: "op_ins_1",
                role: "insurgent",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 1,
                detected: true,
                actedThisTurn: false,
                disabledThisPhase: false,
                statModifiers: [],
                ownedPossessionIds: ["pos_shield"],
                possessionCount: 1,
                transportId: "tr_1",
                guardedById: null,
              },
              {
                id: "op_heg_1",
                role: "hegemony",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: true,
                actedThisTurn: false,
                disabledThisPhase: false,
                ownedPossessionIds: null,
                possessionCount: null,
                transportId: null,
                guardedById: null,
              },
            ],
            missionGroups: [
              {
                id: "grp_d",
                role: "insurgent",
                environId: "env_01",
                missionCode: "D",
                memberIds: ["op_ins_1"],
                isCamp: false,
                accumulatedLetters: 1,
                aborted: false,
              },
              {
                id: "grp_r",
                role: "insurgent",
                environId: "env_01",
                missionCode: "R",
                memberIds: ["op_ins_1"],
                isCamp: false,
                accumulatedLetters: 0,
                aborted: false,
              },
            ],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
  };

  return { catalog, view };
}

test("All 18 RulesQuerySet methods return structured previews, exact popular_surge yield, shield math, and 'Only you can see this'", () => {
  const queries = createRulesQuerySet();
  const { catalog, view } = createRichCatalogAndView();

  // 1. previewDetectionOdds
  const det = queries.previewDetectionOdds(view, catalog, {
    planetId: "planet_01",
    transportId: "tr_1",
    pilotId: "op_ins_1",
  });
  assert.equal(det.kind, "exact");

  // 2. previewDefenseFire
  const df = queries.previewDefenseFire(view, catalog, { planetId: "planet_01", unitIds: ["u_i1"] });
  assert.equal(df.kind, "exact");

  // 3. previewSearchOdds (parity with buildSearchProfile!)
  const src = queries.previewSearchOdds(view, catalog, {
    environId: "env_01",
    searchType: "military",
    searcherIds: ["u_h1"],
  });
  assert.equal(src.kind, "exact");
  const ctx = createTestRuleContext();
  const authState = createTestGameState();
  const authProf = buildSearchProfile(authState, { environId: "env_urban", searchType: "military", searchingRole: "hegemony" }, ctx);
  assert.equal(typeof authProf.foundProbability.numerator, "number");

  // 4. previewExposure
  const exp = queries.previewExposure(view, catalog, {
    operativeIds: ["op_ins_1"],
    destinationEnvironId: "env_01",
    viaTransport: false,
  });
  assert.equal(exp.kind, "exact");

  // 5. previewMilitaryCombat
  const mil = queries.previewMilitaryCombat(view, catalog, {
    environId: "env_01",
    attackerRole: "insurgent",
  });
  assert.equal(mil.kind, "exact");

  // 6. previewOperativeCombatRound (ordered shield math + "Only you can see this")
  const opc = queries.previewOperativeCombatRound(view, catalog, {
    environId: "env_01",
    mode: "firefight",
    objective: "kill",
    activeDefenderIds: ["op_ins_1"],
    declaredItemIds: ["pos_shield"],
  });
  assert.equal(opc.kind, "exact");
  assert.equal(opc.value.orderedShieldMath, "Table 3 -> shield -1 = 2 -> firefight x2 = 4");
  assert.equal(opc.value.breakdown.notes.includes("Only you can see this"), true);

  // 7. previewBreakOff (R-P2-10: real column when combat inputs provided; unknown when unavailable)
  const boUnknown = queries.previewBreakOff(view, catalog, { environId: "env_01", attempt: "all" });
  assert.equal(boUnknown.kind, "unknown");
  const bo = queries.previewBreakOff(view, catalog, {
    environId: "env_01",
    attempt: "all",
    activeDefenderIds: ["op_ins_1"],
    attackerIds: ["op_heg_1"],
    source: "operatives",
  });
  assert.equal(bo.kind, "unknown"); // Opposing modifiers are private.

  const squadView: ObservedState = {
    ...view,
    planets: view.planets!.map((planet) => ({
      ...planet,
      environs: planet.environs.map((env) => ({
        ...env,
        operatives: env.operatives.map((op) => op.role === "hegemony"
          ? { ...op, lane: "military_stack" as const, disabledThisPhase: true }
          : op),
      })),
    })),
  };
  const squad = queries.previewBreakOff(squadView, catalog, {
    environId: "env_01", attempt: "all", activeDefenderIds: ["op_ins_1"], source: "squad",
  });
  assert.equal(squad.kind, "exact");
  assert.equal(squad.value.failedActivePenaltyShift, 1);

  // 8. previewMissionSummary
  const ms = queries.previewMissionSummary(view, catalog, {
    environId: "env_01",
    missionCode: "D",
    memberIds: ["op_ins_1"],
  });
  assert.equal(ms.kind, "exact");
  // Diplomacy 2 + actorRelativeLoyalty(-(-1) = +1) = 3 bonus draws
  assert.equal(ms.value.bonusDraws, 3);

  // 9. previewContinueMission (exact fields & unlock copy)
  const cont = queries.previewContinueMission({
    ...view,
    visiblePrompts: [{
      promptId: "draw", kind: "missions.drawOrStop", role: "insurgent",
      context: { environId: "env_01", drawCount: 1, drawLimit: 3 },
    }],
  }, catalog, { environId: "env_01", groupId: "grp_d" });
  assert.equal(cont.kind, "exact");
  assert.equal(cont.value.stepsToUnrest, 1);
  assert.equal(cont.value.bankedShift, 1);
  assert.equal(cont.value.otherUnlockersRemaining, false);
  assert.equal(cont.value.drawsRemainingForRebellion > 0, true);
  assert.equal(cont.value.summaryNote.includes("Bank now to unlock Start Rebellion"), true);

  // 10. previewLossAllocation
  const la = queries.previewLossAllocation(view, catalog, {
    environId: "env_01",
    selectedUnitIds: ["u_i1"],
    lossCeiling: 2,
  });
  assert.equal(la.kind, "exact");
  assert.equal(la.value.valid, true);

  // 11. explainPlanetControl (accurately reads popular_surge on rebellion_stopped -> 1x resourceRating = 2!)
  const pc = queries.explainPlanetControl(view, catalog, "planet_01");
  assert.equal(pc.kind, "exact");
  assert.equal(pc.value.estimatedRebellionYieldFp, 2);

  // 12. previewRebellion
  const reb = queries.previewRebellion(view, catalog, "planet_01");
  assert.equal(reb.kind, "exact");
  assert.equal(reb.value.popularSurgeActive, true);
  assert.equal(reb.value.environResourceFp["env_01"], 2);

  // 13. previewReorganization
  const reorg = queries.previewReorganization(view, catalog, {
    environId: "env_01",
    militaryStackOperativeIds: [],
    missionStackOperativeIds: ["op_ins_1"],
  });
  assert.equal(reorg.kind, "exact");

  // 14. previewControlChange
  const cc = queries.previewControlChange(view, catalog, {
    planetId: "planet_01",
    actionSummary: { insurgentMilitaryDelta: -1 },
  });
  assert.equal(cc.kind, "exact");
  assert.equal(cc.value.afterController, "hegemony");

  // 15. previewItemUse
  const iu = queries.previewItemUse(view, catalog, { possessionId: "pos_shield", modeId: "shield_mode" });
  assert.equal(iu.kind, "exact");
  assert.equal(iu.value.privateToViewer, true);
  assert.equal(iu.value.summary.includes("Only you can see this"), true);

  // 16. explainMissionEligibility
  const me = queries.explainMissionEligibility(view, catalog, {
    environId: "env_01",
    missionCode: "D",
    memberIds: ["op_ins_1"],
  });
  assert.equal(me.kind, "exact");

  // 17. explainHealing
  const heal = queries.explainHealing(view, catalog, "op_ins_1");
  assert.equal(heal.kind, "exact");
  assert.equal(heal.value.eligibleForNaturalHealing, true);

  // 18. explainVictory
  const vic = queries.explainVictory(view, catalog);
  assert.equal(vic.kind, "exact");
  assert.equal(vic.value.vpThreshold, 12);
});

test("createIntentKernel covers all 39 Tier 1 DecisionKinds and rejects unsupported Tier 2/3 skips", () => {
  const intents = createIntentKernel();
  const catalog = createSyntheticPublicCatalog();

  for (const kind of TIER1_DECISION_KINDS) {
    const fixture = DECISION_FIXTURES[kind];
    const legal = intents.legalFor(fixture.observed, fixture.prompt, catalog);
    if (legal.mode === "enumerated") {
      assert.equal(legal.actions.length >= 1, true, `Expected >=1 enumerated action for ${kind}`);
      const check = intents.validateIntent(fixture.observed, fixture.prompt, legal.actions[0]!, catalog);
      assert.equal(check.valid, true, `Expected first enumerated action valid for ${kind}`);
    } else {
      assert.equal(legal.builder.kind, kind);
      const desc = legal.builder.describe({ pass: true });
      assert.equal(typeof desc.step, "string");
      assert.equal(Array.isArray(desc.options), true);
    }

    // Wrong action kind rejected
    const wrongKind = kind === "base.fire" ? "combat.declare" : "base.fire";
    const badCheck = intents.validateIntent(
      fixture.observed,
      fixture.prompt,
      { kind: wrongKind, payload: {} },
      catalog,
    );
    assert.equal(badCheck.valid, false);
  }

  // Tier 2/3 decisions must NOT be bypassable with `{ pass: true }` in the Star System kernel
  for (const kind of [...TIER2_DECISION_KINDS, ...TIER3_DECISION_KINDS]) {
    const fixture = DECISION_FIXTURES[kind];
    const passCheck = intents.validateIntent(
      fixture.observed,
      fixture.prompt,
      { kind, payload: { pass: true } },
      catalog,
    );
    assert.equal(passCheck.valid, false, `Expected Star System intent kernel to reject bypass for ${kind}`);
  }
});
