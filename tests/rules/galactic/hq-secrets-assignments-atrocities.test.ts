import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canonicalStringify } from "../../../engine/core/canonical.js";
import {
  advanceGalacticSubPhase,
  applyGalacticAction,
  applyHegemonyHqIntelGain,
  applyLocalUprisingMilitia,
  applySetupDeploy,
  applyTier3HqDestruction,
  areStrategicAssignmentRestrictionsActive,
  authorizeArchiveDiscovery,
  authorizeOrbitalIntelReveal,
  authorizeOrbitalStrikeAttempt,
  buildGalacticPrompt,
  computeGalacticTerritorialVp,
  computeOrbitalStrikeDifficulty,
  executeGalacticEventEffects,
  executePlanetarySecretEffects,
  finishInsurgentPlayerTurn,
  finishResourceAdministrationStage,
  getBaseGalacticOperativeStat,
  getEffectiveGalacticOperativeStat,
  isHegemonySystemMovementAllowedByAssignment,
  isOperativeExcludedByQuestioning,
  recomputeGalacticPlanetControl,
  resolveGalacticEventStage,
  resolveOrbitalStrikeWithRoll,
  runHegemonyCheckpoint,
  selectFixedBaselineHq,
  validateFixedBaselineHqSelection,
  validateGalacticAction,
  validateOperativeAvailableForMission,
} from "../../../engine/rules/galactic/index.js";
import { evaluateGalacticVictory } from "../../../engine/rules/galactic/victory.js";
import {
  completeResourceAdministration,
  createGalacticTestState,
  revealExpectingChoice,
  withDiscovererAt,
} from "./test-fixture.js";

describe("Milestone 2B — Fixed-Baseline HQ, Secrets, Strategic Assignments & Atrocities", () => {
  it("enforces fixed_baseline HQ placement exclusions, automatic 8th vs 9th intel gain disclosure, and PDB restore non-disclosure", () => {
    let state = createGalacticTestState({ hqMode: "fixed_baseline" });
    state = applyGalacticAction(state, {
      kind: "galactic.setupPlaceSecrets",
      placements: [{ planetId: "p_18", secretId: "sec_trap" }],
    }).state;
    state = applyGalacticAction(state, {
      kind: "galactic.setupArrangeAssignments",
      orderedCardIds: Object.keys(state.strategicAssignments.catalog),
    }).state;

    // Forbidden system (p_01), population homeworld (p_04), secret-bearing planet (p_18), and devastated environ are ineligible
    assert.equal(validateFixedBaselineHqSelection(state, "env_p_01").valid, false);
    assert.equal(validateFixedBaselineHqSelection(state, "env_p_04").valid, false);
    assert.equal(validateFixedBaselineHqSelection(state, "env_p_18").valid, false);
    const withDevastatedEnv: typeof state = {
      ...state,
      environs: {
        ...state.environs,
        env_p_05: { ...state.environs["env_p_05"]!, devastated: true },
      },
    };
    assert.equal(validateFixedBaselineHqSelection(withDevastatedEnv, "env_p_05").valid, false);

    // Valid HQ selection at p_05
    state = selectFixedBaselineHq(state, "env_p_05").state;
    assert.equal(state.hq.locationPlanetId, "p_05");
    assert.equal(state.hq.revealed, false);

    // 8 automatic Hegemony intel gains -> 16 distinct non-HQ candidate planet exclusions, still NOT revealed
    for (let i = 1; i <= 8; i += 1) {
      const res = applyHegemonyHqIntelGain(state);
      state = res.state;
      assert.equal(state.hq.intelGainCount, i);
      assert.equal(state.hq.revealed, false);
    }
    assert.equal(state.hq.excludedPlanetFacts.length, 16);
    const excludedSet = new Set(state.hq.excludedPlanetFacts.map((f) => f.planetId));
    assert.equal(excludedSet.size, 16);
    assert.equal(excludedSet.has("p_05"), false);

    // 9th intel gain forces mandatory HQ disclosure
    const ninth = applyHegemonyHqIntelGain(state);
    state = ninth.state;
    assert.equal(state.hq.intelGainCount, 9);
    assert.equal(state.hq.revealed, true);
    assert.equal(ninth.detail?.["forcedDisclosure"], true);

    // Restoring a down PDB at HQ does NOT reveal HQ; upgrading HQ PDB level DOES reveal HQ
    let pdbState = createGalacticTestState({
      hqMode: "fixed_baseline",
      stage: "resource_administration",
      setupStage: "complete",
    });
    pdbState = {
      ...pdbState,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "pdb_posture",
      pdbPostureCompletedByRole: { hegemony: true, insurgent: false },
      hq: { ...pdbState.hq, locationPlanetId: "p_05", locationEnvironId: "env_p_05", revealed: false },
      planets: {
        ...pdbState.planets,
        p_05: { ...pdbState.planets["p_05"]!, pdbLevel: 1, pdbStatus: "down" },
      },
    };
    pdbState = applyGalacticAction(pdbState, {
      kind: "galactic.adjustPdbPosture",
      role: "insurgent",
      adjustments: [{ planetId: "p_05", action: "restore_down", resourceCost: 0 }],
    }).state;
    assert.equal(pdbState.planets["p_05"]?.pdbStatus, "up");
    assert.equal(pdbState.hq.revealed, false);

    // Upgrading HQ PDB level using resource-track points reveals HQ
    pdbState = applyGalacticAction(
      {
        ...pdbState,
        resourceAdminSubStage: "pdb_posture",
        pdbPostureCompletedByRole: { hegemony: true, insurgent: false },
      },
      {
        kind: "galactic.adjustPdbPosture",
        role: "insurgent",
        adjustments: [{ planetId: "p_05", action: "upgrade_level", resourceCost: 4 }],
      },
    ).state;
    assert.equal(pdbState.planets["p_05"]?.pdbLevel, 2);
    assert.equal(pdbState.hq.revealed, true);

    // Deploying a resource-track unit at HQ also reveals HQ
    let deployState = createGalacticTestState({
      hqMode: "fixed_baseline",
      stage: "resource_administration",
      setupStage: "complete",
    });
    deployState = {
      ...deployState,
      upkeepCompletedThisTurn: true,
      resourceAdminSubStage: "purchase",
      purchaseCompletedByRole: { hegemony: true, insurgent: false },
      hq: { ...deployState.hq, locationPlanetId: "p_05", locationEnvironId: "env_p_05", revealed: false },
    };
    deployState = applyGalacticAction(deployState, {
      kind: "galactic.purchaseUnits",
      role: "insurgent",
      purchases: [{ unitTemplateId: "ins_urban_cell", planetId: "p_05", environId: "env_p_05" }],
    }).state;
    assert.equal(deployState.hq.revealed, true);
  });

  it("enforces permanent Tier 3 HQ destruction rule for both fixed_baseline and relocatable_extension while preserving uprising militia", () => {
    for (const hqMode of ["fixed_baseline", "relocatable_extension"] as const) {
      let state = createGalacticTestState({
        hqMode,
        stage: "resource_administration",
        setupStage: "complete",
        insurgentResources: 75,
      });
      state = {
        ...state,
        hq: {
          ...state.hq,
          locationPlanetId: "p_05",
          locationEnvironId: "env_p_05",
          inTransitDestinationPlanetId: hqMode === "relocatable_extension" ? "p_06" : null,
          inTransitDestinationEnvironId: hqMode === "relocatable_extension" ? "env_p_06" : null,
        },
      };

      state = applyTier3HqDestruction(state).state;
      assert.equal(state.resources.insurgent, 0);
      assert.equal(state.hq.destroyed, true);
      assert.equal(state.hq.inTransitDestinationPlanetId, null);
      assert.equal(state.hq.resourcePurchasesPermanentlyProhibited, true);

      // Even if Insurgent later gains resources, Resource Track purchases (including HQ-only elites) are permanently barred
      const withLaterResources: typeof state = {
        ...state,
        upkeepCompletedThisTurn: true,
        resourceAdminSubStage: "purchase",
        purchaseCompletedByRole: { hegemony: true, insurgent: false },
        resources: { ...state.resources, insurgent: 50 },
      };
      assert.equal(
        validateGalacticAction(withLaterResources, {
          kind: "galactic.purchaseUnits",
          role: "insurgent",
          purchases: [{ unitTemplateId: "ins_hq_elite", planetId: "p_05", environId: "env_p_05" }],
        }).valid,
        false,
      );

      // Local uprising militia spawns remain preserved!
      const afterMilitia = applyLocalUprisingMilitia(state, {
        planetId: "p_06",
        environId: "env_p_06",
        militiaTemplateId: "ins_militia",
        militiaCount: 2,
        galacticResourceCredit: 5,
      }).state;
      assert.equal(Object.values(afterMilitia.units).filter((u) => u.templateId === "ins_militia").length, 2);
    }
  });

  it("enforces Planetary Secret reveal timing (opposing_search_start on Insurgent turn only) and mandatory archive trap removal", () => {
    let state = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    state = {
      ...state,
      activeRole: "insurgent",
      subPhase: "movement",
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_trap",
          secretType: "trap",
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: true,
          rebellionResourceExempt: true,
          oneShot: true,
          consumed: false,
        },
      },
    };

    // Cannot remove an undiscovered trap while no pending archive trap exists
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.archiveRemoveTrap",
        planetId: "p_18",
      }).valid,
      false,
    );

    // Mid-movement reveal (even via orbital intel) is strictly rejected
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        viaOrbitalIntel: true,
      }).valid,
      false,
    );

    // An orbital-intel claim needs an authorized object or trait
    state = { ...state, subPhase: "opposing_search_start" };
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        viaOrbitalIntel: true,
      }).valid,
      false,
    );
    // Normal Opposing Search reveal (even via orbital intel) does NOT queue mandatory archive trap removal
    const normalRevealState = applyGalacticAction(authorizeOrbitalIntelReveal(state, "p_18").state, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      viaOrbitalIntel: true,
    }).state;
    assert.deepEqual(normalRevealState.authorizedOrbitalIntelPlanetIds, []);
    assert.equal(normalRevealState.planetarySecrets["p_18"]?.revealed, true);
    assert.equal(normalRevealState.pendingArchiveTrapPlanetId, null);
    assert.equal(
      validateGalacticAction(normalRevealState, {
        kind: "galactic.archiveRemoveTrap",
        planetId: "p_18",
      }).valid,
      false,
    );

    // Archive discovery (`discoverySource: "archive"`) requires authoritative authorization first
    state = withDiscovererAt(state, "p_18");
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        discoverySource: "archive",
      }).valid,
      false,
    );
    state = authorizeArchiveDiscovery(state, "p_18").state;
    state = applyGalacticAction(state, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discoverySource: "archive",
    }).state;
    assert.equal(state.planetarySecrets["p_18"]?.revealed, true);
    assert.equal(state.pendingArchiveTrapPlanetId, "p_18");
    assert.equal(state.authorizedArchiveDiscoveryPlanetIds?.includes("p_18") ?? false, false);

    // Mandatory archive trap removal prompt has passLabel: null
    const prompt = buildGalacticPrompt(state, "p-trap");
    assert.equal(prompt?.kind, "galactic.archiveRemoveTrap");
    assert.equal(prompt?.passLabel, null);

    state = applyGalacticAction(state, {
      kind: "galactic.archiveRemoveTrap",
      planetId: "p_18",
    }).state;
    assert.equal(state.planetarySecrets["p_18"]?.permanentlyRemoved, true);
    assert.equal(state.pendingArchiveTrapPlanetId, null);
  });

  it("keeps Strategic Assignment restrictions active through the Game Turn of HQ disclosure and lifts strictly at next Game Turn's Strategic Assignment Stage", () => {
    let state = createGalacticTestState({
      turn: 3,
      stage: "strategic_assignment",
      setupStage: "complete",
    });

    // HQ disclosed on Turn 3 (while Insurgent controls p_05 so exposed-HQ+0-planets does not end the match)
    // -> restrictions remain active through Turn 3!
    state = {
      ...state,
      planets: {
        ...state.planets,
        p_05: { ...state.planets["p_05"]!, actualController: "insurgent", controlState: "insurgent_controlled" },
      },
      hq: { ...state.hq, revealed: true, disclosedOnTurn: 3 },
    };
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    assert.equal(areStrategicAssignmentRestrictionsActive(state), true);
    assert.equal(state.strategicAssignments.activeCardId, "sa_01"); // prov_1, prov_2

    // Movement in prov_1 / prov_2 allowed; non-capital/non-homeworld in prov_3 (p_16) blocked; capital in prov_3 (p_03) allowed
    assert.equal(isHegemonySystemMovementAllowedByAssignment(state, "p_05"), true);
    assert.equal(isHegemonySystemMovementAllowedByAssignment(state, "p_16"), false);
    assert.equal(isHegemonySystemMovementAllowedByAssignment(state, "p_03"), true);

    // Advance to Turn 4 Strategic Assignment Stage -> restrictions lift strictly here
    state = { ...state, turn: 4, stage: "strategic_assignment" };
    state = applyGalacticAction(state, { kind: "galactic.revealAssignment" }).state;
    assert.equal(areStrategicAssignmentRestrictionsActive(state), false);
    assert.equal(isHegemonySystemMovementAllowedByAssignment(state, "p_16"), true);

    // Exhausted 14-card deck triggers reconstruction
    let exhaustedState = createGalacticTestState({
      turn: 15,
      stage: "strategic_assignment",
      setupStage: "complete",
    });
    exhaustedState = {
      ...exhaustedState,
      strategicAssignments: {
        ...exhaustedState.strategicAssignments,
        nextIndex: 14,
      },
    };
    assert.equal(buildGalacticPrompt(exhaustedState, "p-rec")?.kind, "galactic.reconstructAssignments");
    // Inherited Object.prototype property names like "constructor" are rejected in assignment reconstruction
    const protoInjected = [...Object.keys(exhaustedState.strategicAssignments.catalog)];
    protoInjected[0] = "constructor";
    assert.equal(
      validateGalacticAction(exhaustedState, {
        kind: "galactic.reconstructAssignments",
        orderedCardIds: protoInjected,
      }).valid,
      false,
    );

    exhaustedState = applyGalacticAction(exhaustedState, {
      kind: "galactic.reconstructAssignments",
      orderedCardIds: Object.keys(exhaustedState.strategicAssignments.catalog),
    }).state;
    assert.equal(exhaustedState.strategicAssignments.nextIndex, 0);
    assert.equal(exhaustedState.strategicAssignments.reconstructionCount, 1);
  });

  it("enforces Atrocities capability checks, max 1/opportunity, backlash/suppression, and irreversible planet destruction (0 VP)", () => {
    let state = createGalacticTestState({
      turn: 4,
      stage: "pt2_hegemony",
      setupStage: "complete",
    });
    state = {
      ...state,
      subPhase: "missions",
      atrocityOpportunity: {
        active: true,
        triggerRole: "insurgent",
        planetId: "p_05",
        environId: "env_p_05",
        usedThisOpportunity: false,
      },
      units: {
        u_elite: {
          id: "u_elite",
          templateId: "heg_elite", // has devastate_environ ONLY
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map",
          revealed: true,
        },
        u_dread: {
          id: "u_dread",
          templateId: "heg_dreadnought", // has devastate_environ + destroy_planet
          role: "hegemony",
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map",
          revealed: true,
        },
      },
    };

    // Elite lacks destroy_planet capability
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.declareAtrocity",
        actorRole: "hegemony",
        unitId: "u_elite",
        atrocityKind: "destroy_planet",
        planetId: "p_05",
        environId: null,
      }).valid,
      false,
    );

    // Dreadnought executes destroy_planet -> irreversible destroyed state + province backlash (-2)
    state = applyGalacticAction(state, {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_dread",
      atrocityKind: "destroy_planet",
      planetId: "p_05",
      environId: null,
    }).state;

    assert.equal(state.planets["p_05"]?.politicalState, "destroyed");
    assert.equal(state.planets["p_05"]?.actualController, "neither");
    assert.equal(state.planets["p_06"]?.loyalty, -2); // province backlash
    assert.equal(state.atrocityOpportunity.usedThisOpportunity, true);

    // Second atrocity in same opportunity is rejected (max 1/opportunity)
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.declareAtrocity",
        actorRole: "hegemony",
        unitId: "u_dread",
        atrocityKind: "devastate_environ",
        planetId: "p_05",
        environId: "env_p_05",
      }).valid,
      false,
    );
  });

  it("executes Planetary Secret declarative effects scoped to the discovery planet before consuming one-shot secrets", () => {
    const base = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    const loyaltyBefore18 = base.planets["p_18"]!.loyalty;
    const loyaltyBefore19 = base.planets["p_19"]!.loyalty;

    const state = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_black_file: {
          id: "sec_black_file",
          name: "Directorate Black File",
          secretType: "archive_intel" as const,
          revealTiming: "insurgent_opposing_search_start" as const,
          privateToDiscoverer: false,
          removableByArchive: false,
          oneShot: true,
          rebellionResourceExempt: false,
          effects: [
            {
              kind: "shift_loyalty" as const,
              delta: 1,
              direction: "toward_insurgent" as const,
              allowTriggerRebellion: false,
            },
          ],
        },
      },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_black_file",
          secretType: "archive_intel" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      operatives: withDiscovererAt(base, "p_18").operatives,
    };

    const res = applyGalacticAction(state, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
    });
    assert.equal(res.state.planets["p_18"]?.loyalty, loyaltyBefore18 - 1);
    assert.equal(res.state.planets["p_19"]?.loyalty, loyaltyBefore19);
    assert.equal(res.state.planetarySecrets["p_18"]?.revealed, true);
    assert.equal(res.state.planetarySecrets["p_18"]?.consumed, true);
    assert.deepEqual(res.beats[0]?.detail["appliedEffectKinds"], ["shift_loyalty"]);
  });

  it("evaluates environ_type_in, detected_enemy_operative_present, actor_min_stat, choose_one, and staticMilitiaOnly accurately", () => {
    const base = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    const loyalty18 = base.planets["p_18"]!.loyalty; // env_p_18 is wild (even i=18)
    const loyalty19 = base.planets["p_19"]!.loyalty; // env_p_19 is urban (odd i=19)

    const wildOnlySecret = {
      id: "sec_wild_only",
      name: "Wild Canopy Ambush",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "conditional" as const,
          when: {
            kind: "all_of" as const,
            conditions: [
              { kind: "environ_type_in" as const, types: ["wild" as const] },
              { kind: "detected_enemy_operative_present" as const, scope: "planet" as const },
              { kind: "actor_min_stat" as const, stat: "intelligence" as const, min: 3 },
            ],
          },
          then: [
            {
              kind: "choose_one" as const,
              chooser: "phasing" as const,
              onNoneFeasible: "skip" as const,
              options: [
                {
                  id: "infeasible_opt",
                  feasibleWhen: { kind: "actor_min_stat" as const, stat: "intelligence" as const, min: 9 },
                  effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }],
                },
                {
                  id: "feasible_opt",
                  feasibleWhen: { kind: "environ_type_in" as const, types: ["wild" as const] },
                  effects: [
                    {
                      kind: "shift_loyalty" as const,
                      delta: 1,
                      direction: "toward_insurgent" as const,
                      allowTriggerRebellion: false,
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          kind: "eliminate_enemy_units" as const,
          maxUnits: 1,
          staticMilitiaOnly: true,
          targetScope: "planet" as const,
          chooser: "random" as const,
        },
      ],
    };

    const withContext = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_wild_only: wildOnlySecret,
      },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_wild_only",
          secretType: "native_ally" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
        p_19: {
          planetId: "p_19",
          secretId: "sec_wild_only",
          secretType: "native_ally" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, planetId: "p_18", environId: "env_p_18", intelligence: 3 },
        op_ins_urban: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_urban",
          planetId: "p_19",
          environId: "env_p_19",
          intelligence: 3,
        },
        op_heg_det: {
          ...base.operatives["op_heg_1"]!,
          id: "op_heg_det",
          planetId: "p_18",
          environId: "env_p_18",
          detected: true,
        },
      },
      units: {
        u_heg_vet: {
          id: "u_heg_vet",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_heg_mil: {
          id: "u_heg_mil",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_19",
          environId: "env_p_19",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };

    // On wild planet p_18 with detected enemy operative & Int 3: conditional runs feasible choose_one option only,
    // and staticMilitiaOnly spares heg_vet (environCombat 3).
    const onWild = applyGalacticAction(withContext, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
    }).state;
    assert.equal(onWild.planets["p_18"]?.loyalty, loyalty18 - 1);
    assert.equal(onWild.units["u_heg_vet"]?.status, "on_map");

    // On urban planet p_19 (no detected enemy operative either): conditional is false (loyalty unchanged),
    // and staticMilitiaOnly eliminates static heg_militia.
    const onUrban = applyGalacticAction(withContext, {
      kind: "galactic.revealSecret",
      planetId: "p_19",
    }).state;
    assert.equal(onUrban.planets["p_19"]?.loyalty, loyalty19);
    assert.equal(onUrban.units["u_heg_mil"]?.status, "eliminated");
  });

  it("restricts Planetary Secret heal_operatives (same_stack) to the discoverer's exact role/environ/lane stack", () => {
    const base = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    const healSecret = {
      id: "sec_beacon_heal",
      name: "Beacon Sanctuary",
      secretType: "special_site" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: false,
      rebellionResourceExempt: true,
      effects: [{ kind: "heal_operatives" as const, scope: "same_stack" as const, amount: "all" as const }],
    };

    const state = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      environs: {
        ...base.environs,
        env_p_18_b: {
          id: "env_p_18_b",
          planetId: "p_18",
          environType: "urban" as const,
          isHqEligible: false,
          devastated: false,
          suppressed: false,
        },
      },
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_beacon_heal: healSecret,
      },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_beacon_heal",
          secretType: "special_site" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: true,
          oneShot: false,
          consumed: false,
        },
      },
      operatives: {
        op_ins_disc: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_disc",
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 2,
        },
        op_ins_stackmate: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_stackmate",
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 1,
        },
        op_ins_other_lane: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_other_lane",
          planetId: "p_18",
          environId: "env_p_18",
          lane: "military_stack" as const,
          wounds: 2,
        },
        op_ins_other_env: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_other_env",
          planetId: "p_18",
          environId: "env_p_18_b",
          lane: "mission_stack" as const,
          wounds: 2,
        },
        op_ins_prisoner: {
          ...base.operatives["op_ins_prisoner"]!,
          planetId: "p_18",
          environId: "env_p_18",
          lane: "prisoner" as const,
          wounds: 2,
        },
        op_heg_enemy: {
          ...base.operatives["op_heg_1"]!,
          id: "op_heg_enemy",
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 2,
        },
      },
    };

    const res = applyGalacticAction(state, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      environId: "env_p_18",
      discovererOperativeId: "op_ins_disc",
    }).state;

    // Only discovering operative and stackmate in (insurgent, env_p_18, mission_stack) are healed
    assert.equal(res.operatives["op_ins_disc"]?.wounds, 0);
    assert.equal(res.operatives["op_ins_stackmate"]?.wounds, 0);
    // Other lane, other environ, prisoner, and enemy operative remain untouched
    assert.equal(res.operatives["op_ins_other_lane"]?.wounds, 2);
    assert.equal(res.operatives["op_ins_other_env"]?.wounds, 2);
    assert.equal(res.operatives["op_ins_prisoner"]?.wounds, 2);
    assert.equal(res.operatives["op_heg_enemy"]?.wounds, 2);
  });

  it("restricts eliminate_enemy_units with targetScope: environ to the discovery environ while planet scope spans the planet", () => {
    const base = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    const state = {
      ...base,
      environs: {
        ...base.environs,
        env_p_18_b: {
          id: "env_p_18_b",
          planetId: "p_18",
          environType: "urban" as const,
          isHqEligible: false,
          devastated: false,
          suppressed: false,
        },
      },
      units: {
        u_heg_other_env: {
          id: "u_heg_other_env",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18_b",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };

    const envScopedSecret = {
      id: "sec_env_strike",
      name: "Local Ambush",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "eliminate_enemy_units" as const,
          maxUnits: 1,
          targetScope: "environ" as const,
          chooser: "phasing" as const,
        },
      ],
    };
    const planetScopedSecret = {
      ...envScopedSecret,
      id: "sec_planet_strike",
      effects: [
        {
          kind: "eliminate_enemy_units" as const,
          maxUnits: 1,
          targetScope: "planet" as const,
          chooser: "phasing" as const,
        },
      ],
    };

    // Resolving environ-scoped secret in empty env_p_18 spares enemy unit in env_p_18_b
    const afterEnvScoped = executePlanetarySecretEffects(state, envScopedSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterEnvScoped.units["u_heg_other_env"]?.status, "on_map");

    // Resolving planet-scoped secret from env_p_18 eliminates enemy unit in env_p_18_b
    const afterPlanetScoped = executePlanetarySecretEffects(state, planetScopedSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterPlanetScoped.units["u_heg_other_env"]?.status, "eliminated");
  });

  it("wounds strictly the discovering actorOperativeId for target: active_actor even with random chooser", () => {
    const base = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    const woundSecret = {
      id: "sec_actor_trap",
      name: "Biometric Snare",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "wound_operative" as const,
          target: "active_actor" as const,
          wounds: 1,
          chooser: "random" as const,
        },
      ],
    };

    for (let seed = 1; seed <= 20; seed += 1) {
      const s = {
        ...createGalacticTestState({ seed, stage: "pt1_insurgent", setupStage: "complete" }),
        operatives: {
          op_ins_alpha: {
            ...base.operatives["op_ins_1"]!,
            id: "op_ins_alpha",
            planetId: "p_18",
            environId: "env_p_18",
            wounds: 0,
          },
          op_ins_zeta: {
            ...base.operatives["op_ins_1"]!,
            id: "op_ins_zeta",
            planetId: "p_18",
            environId: "env_p_18",
            wounds: 0,
          },
        },
      };
      const res = executePlanetarySecretEffects(s, woundSecret, {
        planetId: "p_18",
        environId: "env_p_18",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_zeta",
      }).state;
      assert.equal(res.operatives["op_ins_zeta"]?.wounds, 1);
      assert.equal(res.operatives["op_ins_alpha"]?.wounds, 0);
    }
  });

  it("applies stop_rebellion (ERR-14) to insurgent_controlled planets and enforces VAR-OB-04 emergency move destinations", () => {
    const base = createGalacticTestState({ turn: 2, stage: "pt1_insurgent", setupStage: "complete" });
    const insPlanetState = {
      ...base,
      planets: {
        ...base.planets,
        p_18: {
          ...base.planets["p_18"]!,
          controlState: "insurgent_controlled" as const,
          actualController: "insurgent" as const,
          loyalty: -2 as const,
        },
      },
    };
    assert.equal(computeGalacticTerritorialVp(insPlanetState, "insurgent"), 1);

    const stopSecret = {
      id: "sec_pacify",
      name: "Pacification Broadcast",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "stop_rebellion" as const }],
    };
    const afterStop = executePlanetarySecretEffects(insPlanetState, stopSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterStop.planets["p_18"]?.controlState, "rebellion_stopped");
    assert.equal(afterStop.planets["p_18"]?.actualController, "neither");
    assert.equal(computeGalacticTerritorialVp(afterStop, "insurgent"), 0);

    // VAR-OB-04: cross-province emergency move with sa_01 (prov_1, prov_2) permits prov_3 capital (p_03)
    // and rejects non-capital/non-homeworld prov_3 planet (p_16).
    const varOb04State = {
      ...createGalacticTestState({
        turn: 2,
        stage: "pt2_hegemony",
        setupStage: "complete",
        variantFlags: { restrictEmergencyCrossProvinceMove: true },
      }),
      activeRole: "hegemony" as const,
      subPhase: "movement",
      strategicAssignments: {
        ...base.strategicAssignments,
        activeCardId: "sa_01", // prov_1, prov_2
      },
      units: {
        u_heg_src: {
          id: "u_heg_src",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    assert.equal(
      validateGalacticAction(varOb04State, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_heg_src"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_3",
        destinationPlanetId: "p_03", // provincial capital
        destinationEnvironId: "env_p_03",
      }).valid,
      true,
    );
    assert.equal(
      validateGalacticAction(varOb04State, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_heg_src"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_3",
        destinationPlanetId: "p_16", // non-capital, non-homeworld
        destinationEnvironId: "env_p_16",
      }).valid,
      false,
    );
  });

  it("preserves base PDB level for effectiveOnly modifiers, honors loyalty locks, and scopes kill_operatives strictly", () => {
    const base = createGalacticTestState({ turn: 2, stage: "pt1_insurgent", setupStage: "complete" });
    // 1. effectiveOnly modify_pdb_level preserves base pdbLevel (2) & upkeep while lowering Orbital Strike difficulty; expires at PT4
    const pdbSecret = {
      id: "sec_jam_pdb",
      name: "Grid Jammer",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        { kind: "modify_pdb_level" as const, owner: "opponent" as const, delta: -1, effectiveOnly: true },
      ],
    };
    const afterJam = executePlanetarySecretEffects(base, pdbSecret, {
      planetId: "p_01", // base pdbLevel 2 up
      environId: "env_p_01",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterJam.planets["p_01"]?.pdbLevel, 2);
    assert.equal(afterJam.planets["p_01"]?.effectivePdbLevelDelta, -1);
    assert.equal(computeOrbitalStrikeDifficulty(afterJam, "p_01"), 7); // 6 + effective(2-1=1)
    const afterPt4 = runHegemonyCheckpoint({ ...afterJam, stage: "pt4_hegemony" }).state;
    assert.equal(afterPt4.planets["p_01"]?.pdbLevel, 2);
    assert.equal(afterPt4.planets["p_01"]?.effectivePdbLevelDelta, 0);
    assert.equal(computeOrbitalStrikeDifficulty(afterPt4, "p_01"), 8); // 6 + base 2

    // 2. shift_loyalty & set_loyalty skip loyalty-locked planets (rebellion & insurgent_controlled)
    const lockedState = {
      ...base,
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, controlState: "rebellion" as const, loyalty: -2 as const },
        p_06: { ...base.planets["p_06"]!, controlState: "insurgent_controlled" as const, loyalty: -2 as const },
        p_07: { ...base.planets["p_07"]!, controlState: "hegemony_controlled" as const, loyalty: -1 as const },
      },
    };
    const shiftSecret = {
      ...pdbSecret,
      id: "sec_shift_all",
      effects: [{ kind: "shift_loyalty" as const, delta: 2, direction: "toward_hegemony" as const, allowTriggerRebellion: false }],
    };
    const setSecret = {
      ...pdbSecret,
      id: "sec_set_all",
      effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }],
    };
    const afterShift = executePlanetarySecretEffects(lockedState, shiftSecret, {
      planetId: "p_05",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterShift.planets["p_05"]?.loyalty, -2);
    const afterShiftIns = executePlanetarySecretEffects(lockedState, shiftSecret, {
      planetId: "p_06",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterShiftIns.planets["p_06"]?.loyalty, -2);
    const afterShiftUnlocked = executePlanetarySecretEffects(lockedState, shiftSecret, {
      planetId: "p_07",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterShiftUnlocked.planets["p_07"]?.loyalty, 1);
    const afterSetLocked = executePlanetarySecretEffects(lockedState, setSecret, {
      planetId: "p_06",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterSetLocked.planets["p_06"]?.loyalty, -2);

    // 3. kill_operatives (scope: "mission_group", count: "all") kills only mission-group members,
    // sparing co-located Hegemony operatives & prisoners, and no-ops without group/actor context.
    const killSecret = {
      ...pdbSecret,
      id: "sec_kill_group",
      effects: [
        { kind: "kill_operatives" as const, scope: "mission_group" as const, count: "all" as const, chooser: "random" as const },
      ],
    };
    const killState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, planetId: "p_01", environId: "env_p_01" },
      },
    };
    const afterNoContext = executePlanetarySecretEffects(killState, killSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterNoContext.operatives["op_ins_1"]?.lane, "mission_stack");
    assert.equal(afterNoContext.operatives["op_heg_1"]?.lane, "mission_stack");
    assert.equal(afterNoContext.operatives["op_ins_prisoner"]?.lane, "prisoner");

    const afterGroupKill = executePlanetarySecretEffects(killState, killSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "insurgent",
      missionGroupOperativeIds: ["op_ins_1"],
    }).state;
    assert.equal(afterGroupKill.operatives["op_ins_1"]?.lane, "eliminated");
    assert.equal(afterGroupKill.operatives["op_heg_1"]?.lane, "mission_stack");
    assert.equal(afterGroupKill.operatives["op_ins_prisoner"]?.lane, "prisoner");
  });

  it("executes establish_camp, group_any_min_stat, state-changing secret/event effects, and canonical atrocity losses", () => {
    const base = {
      ...createGalacticTestState({ turn: 2, stage: "pt1_insurgent", setupStage: "complete" }),
      subPhase: "opposing_search_start",
    };

    // 1. establish_camp via applyRevealSecret updates environ state (no inert modifier) and satisfies friendly_camp_in_environ
    const campState = {
      ...base,
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_camp: {
          id: "sec_camp",
          name: "Hidden Safehouse",
          secretType: "special_site" as const,
          revealTiming: "insurgent_opposing_search_start" as const,
          privateToDiscoverer: false,
          removableByArchive: false,
          oneShot: true,
          rebellionResourceExempt: false,
          effects: [{ kind: "establish_camp" as const }],
        },
        sec_camp_check: {
          id: "sec_camp_check",
          name: "Camp Signal Check",
          secretType: "cache" as const,
          revealTiming: "insurgent_opposing_search_start" as const,
          privateToDiscoverer: false,
          removableByArchive: false,
          oneShot: true,
          rebellionResourceExempt: false,
          effects: [
            {
              kind: "conditional" as const,
              when: { kind: "friendly_camp_in_environ" as const, expected: true },
              then: [{ kind: "record_popular_surge" as const }],
            },
          ],
        },
      },
      planetarySecrets: {
        p_05: {
          planetId: "p_05",
          secretId: "sec_camp",
          secretType: "special_site" as const,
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
    const afterCampReveal = applyGalacticAction(campState, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      environId: "env_p_05",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.deepEqual(afterCampReveal.environs["env_p_05"]?.friendlyCampRoles, ["insurgent"]);
    assert.equal(afterCampReveal.galacticEvents.activeEventModifiers?.length ?? 0, 0);

    const afterCampCheck = executePlanetarySecretEffects(
      afterCampReveal,
      campState.planetarySecretCatalog["sec_camp_check"]!,
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(afterCampCheck.planets["p_05"]?.popularSurgeEnvironId, "env_p_05");

    // 2. group_any_min_stat checks full missionGroupOperativeIds even when actorOperativeId has low stat;
    //    actor_min_stat still checks only the discovering actor.
    const groupState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_low: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_low",
          intelligence: 1,
        },
        op_ins_smart: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_smart",
          intelligence: 5,
        },
      },
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_group_stat: {
          id: "sec_group_stat",
          name: "Cipher Vault",
          secretType: "archive_intel" as const,
          revealTiming: "insurgent_opposing_search_start" as const,
          privateToDiscoverer: false,
          removableByArchive: false,
          oneShot: true,
          rebellionResourceExempt: false,
          effects: [
            {
              kind: "choose_one" as const,
              chooser: "owner" as const,
              onNoneFeasible: "skip" as const,
              options: [
                {
                  id: "opt_group_high_intel",
                  feasibleWhen: {
                    kind: "group_any_min_stat" as const,
                    stat: "intelligence" as const,
                    min: 4,
                    useEffective: true,
                  },
                  effects: [{ kind: "set_intel_objective" as const }],
                },
              ],
            },
            {
              kind: "conditional" as const,
              when: { kind: "actor_min_stat" as const, stat: "intelligence" as const, min: 4 },
              then: [{ kind: "establish_camp" as const }],
            },
          ],
        },
      },
      planetarySecrets: {
        p_05: {
          planetId: "p_05",
          secretId: "sec_group_stat",
          secretType: "archive_intel" as const,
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
    const afterDirectGroup = executePlanetarySecretEffects(
      groupState,
      groupState.planetarySecretCatalog["sec_group_stat"]!,
      {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_low",
        missionGroupOperativeIds: ["op_ins_low", "op_ins_smart"],
      },
    ).state;
    assert.equal(afterDirectGroup.intelObjectiveAchievedByRole?.insurgent, true);
    assert.equal(afterDirectGroup.intelMissionVpByRole.insurgent, 1);
    assert.equal(afterDirectGroup.environs["env_p_05"]?.friendlyCampRoles, undefined);

    const afterActionGroup = applyGalacticAction(groupState, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      environId: "env_p_05",
      discovererOperativeId: "op_ins_low",
      missionGroupOperativeIds: ["op_ins_low", "op_ins_smart"],
    }).state;
    assert.equal(afterActionGroup.intelObjectiveAchievedByRole?.insurgent, true);
    assert.equal(afterActionGroup.environs["env_p_05"]?.friendlyCampRoles, undefined);

    // 3. Other state-changing effects mutate state directly instead of storing inert modifiers
    const miscState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_reserve: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_reserve",
          planetId: null,
          environId: null,
          lane: "reserve" as const,
        },
      },
      units: {
        u_heg_militia: {
          id: "u_heg_militia",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const miscSecret = {
      id: "sec_misc_state",
      name: "Sector Network",
      secretType: "special_site" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "shift_loyalty" as const,
          delta: 1,
          direction: "toward_insurgent" as const,
          allowTriggerRebellion: false,
          placeCoupMarker: true,
        },
        {
          kind: "set_mission_phase_flag" as const,
          scope: "environ" as const,
          flag: "grant_extra_bonus_draw" as const,
          value: 2,
        },
        { kind: "recruit_operative" as const, count: 1 },
        {
          kind: "subvert_enemy_units" as const,
          chooser: "non_phasing" as const,
          removeOptions: [{ unitCategory: "militia" as const, count: 1 }],
          spawnUnitCategory: "insurgent_garrison" as const,
          matchEnvironType: true as const,
          onOverStack: "withhold" as const,
        },
        { kind: "capture_mission_group" as const, requireEnemyPresenceInEnviron: true },
      ],
    };
    const afterMisc = executePlanetarySecretEffects(miscState, miscSecret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      missionGroupOperativeIds: ["op_ins_1"],
    }).state;
    assert.equal(afterMisc.galacticEvents.activeEventModifiers?.length ?? 0, 0);
    assert.equal(afterMisc.environs["env_p_05"]?.hasCoupMarker, true);
    assert.equal(afterMisc.environs["env_p_05"]?.missionPhaseFlags?.extraBonusDraws, 2);
    assert.equal(afterMisc.operatives["op_ins_reserve"]?.lane, "mission_stack");
    assert.equal(afterMisc.operatives["op_ins_reserve"]?.environId, "env_p_05");
    assert.equal(afterMisc.units["u_heg_militia"]?.status, "eliminated");
    const spawnedIns = Object.values(afterMisc.units).find(
      (u) => u.role === "insurgent" && u.status === "on_map" && u.environId === "env_p_05",
    );
    assert.ok(spawnedIns !== undefined);
    // capture_mission_group with requireEnemyPresenceInEnviron=true skips capture after enemy militia was eliminated
    assert.equal(afterMisc.operatives["op_ins_1"]?.lane, "mission_stack");

    // Capturing with enemy operative present succeeds
    const captureReady = {
      ...miscState,
      operatives: {
        ...miscState.operatives,
        op_heg_1: { ...base.operatives["op_heg_1"]!, planetId: "p_05", environId: "env_p_05" },
      },
    };
    const afterCapture = executePlanetarySecretEffects(
      captureReady,
      { ...miscSecret, effects: [{ kind: "capture_mission_group" as const, requireEnemyPresenceInEnviron: true }] },
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent", missionGroupOperativeIds: ["op_ins_1"] },
    ).state;
    assert.equal(afterCapture.operatives["op_ins_1"]?.lane, "prisoner");
    assert.equal(afterCapture.operatives["op_ins_1"]?.guardedByOperativeId, "op_heg_1");

    // missionPhaseFlags clear cleanly at end of Player Turn
    const afterTurnEnd = finishInsurgentPlayerTurn(afterMisc).state;
    assert.equal(afterTurnEnd.environs["env_p_05"]?.missionPhaseFlags, undefined);

    // 4. applyDeclareAtrocity (devastate_environ) eliminates identical 2 units regardless of insertion order
    const mkAtrocityState = (insertedFirst: boolean) => {
      const s = createGalacticTestState({ turn: 3, stage: "pt2_hegemony", setupStage: "complete" });
      const uA = {
        id: "a_unit",
        templateId: "ins_urban_cell",
        role: "insurgent" as const,
        provinceId: "prov_1",
        planetId: "p_05",
        environId: "env_p_05",
        status: "on_map" as const,
        revealed: true,
      };
      const uM = { ...uA, id: "m_unit" };
      const uZ = { ...uA, id: "z_unit" };
      const uElite = {
        id: "u_elite",
        templateId: "heg_dreadnought",
        role: "hegemony" as const,
        provinceId: "prov_1",
        planetId: "p_05",
        environId: "env_p_05",
        status: "on_map" as const,
        revealed: true,
      };
      return {
        ...s,
        subPhase: "missions",
        atrocityOpportunity: {
          active: true,
          triggerRole: "hegemony" as const,
          planetId: "p_05",
          environId: "env_p_05",
          usedThisOpportunity: false,
        },
        units: insertedFirst
          ? { z_unit: uZ, m_unit: uM, a_unit: uA, u_elite: uElite }
          : { a_unit: uA, m_unit: uM, z_unit: uZ, u_elite: uElite },
      };
    };
    const rawAtrocity = applyGalacticAction(mkAtrocityState(true), {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_elite",
      atrocityKind: "devastate_environ",
      planetId: "p_05",
      environId: "env_p_05",
    }).state;
    const roundTrippedAtrocity = applyGalacticAction(
      JSON.parse(canonicalStringify(mkAtrocityState(true))),
      {
        kind: "galactic.declareAtrocity",
        actorRole: "hegemony",
        unitId: "u_elite",
        atrocityKind: "devastate_environ",
        planetId: "p_05",
        environId: "env_p_05",
      },
    ).state;
    assert.equal(rawAtrocity.units["a_unit"]?.status, "eliminated");
    assert.equal(rawAtrocity.units["m_unit"]?.status, "eliminated");
    assert.equal(rawAtrocity.units["z_unit"]?.status, "on_map");
    assert.equal(roundTrippedAtrocity.units["a_unit"]?.status, "eliminated");
    assert.equal(roundTrippedAtrocity.units["m_unit"]?.status, "eliminated");
    assert.equal(roundTrippedAtrocity.units["z_unit"]?.status, "on_map");
  });

  it("preserves unit class for subversion reinforcements and honors targetFilter.samePlanet when disabling operatives", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });

    // 1. subvert_enemy_units with omitted category never spawns HQ-only elite (ins_hq_elite)
    const subvertSecret = {
      id: "sec_subvert_mobile",
      name: "Defection Broadcast",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "subvert_enemy_units" as const,
          chooser: "non_phasing" as const,
          removeOptions: [{ unitCategory: "militia" as const, count: 1 }],
          spawnUnitCategory: "insurgent_mobile" as const,
          matchEnvironType: true as const,
          onOverStack: "withhold" as const,
        },
      ],
    };
    // On wild env_p_18, spawns ins_wild_ranger (never ins_hq_elite)
    const subvertWild = executePlanetarySecretEffects(
      {
        ...base,
        units: {
          u_heg_militia_18: {
            id: "u_heg_militia_18",
            templateId: "heg_militia",
            role: "hegemony" as const,
            provinceId: "prov_3",
            planetId: "p_18",
            environId: "env_p_18",
            status: "on_map" as const,
            revealed: true,
          },
        },
      },
      subvertSecret,
      { planetId: "p_18", environId: "env_p_18", actorRole: "insurgent" },
    ).state;
    const wildSpawn = Object.values(subvertWild.units).find(
      (u) => u.role === "insurgent" && u.status === "on_map" && u.environId === "env_p_18",
    );
    assert.ok(wildSpawn !== undefined);
    assert.equal(wildSpawn.templateId, "ins_wild_ranger");
    assert.notEqual(wildSpawn.templateId, "ins_hq_elite");

    // On urban env_p_19, spawns ins_urban_cell (never ins_hq_elite)
    const subvertUrban = executePlanetarySecretEffects(
      {
        ...base,
        units: {
          u_heg_militia_19: {
            id: "u_heg_militia_19",
            templateId: "heg_militia",
            role: "hegemony" as const,
            provinceId: "prov_3",
            planetId: "p_19",
            environId: "env_p_19",
            status: "on_map" as const,
            revealed: true,
          },
        },
      },
      subvertSecret,
      { planetId: "p_19", environId: "env_p_19", actorRole: "insurgent" },
    ).state;
    const urbanSpawn = Object.values(subvertUrban.units).find(
      (u) => u.role === "insurgent" && u.status === "on_map" && u.environId === "env_p_19",
    );
    assert.ok(urbanSpawn !== undefined);
    assert.equal(urbanSpawn.templateId, "ins_urban_cell");
    assert.notEqual(urbanSpawn.templateId, "ins_hq_elite");

    // 2. disable_enemy_operative honors targetFilter.samePlanet === false (environ-local only)
    const disableState = {
      ...base,
      planets: {
        ...base.planets,
        p_18: {
          ...base.planets["p_18"]!,
          environIds: ["env_p_18", "env_p_18_other"],
        },
      },
      environs: {
        ...base.environs,
        env_p_18_other: {
          id: "env_p_18_other",
          planetId: "p_18",
          environType: "urban" as const,
          isHqEligible: false,
          devastated: false,
          suppressed: false,
        },
      },
      operatives: {
        ...base.operatives,
        op_heg_remote: {
          ...base.operatives["op_heg_1"]!,
          id: "op_heg_remote",
          planetId: "p_18",
          environId: "env_p_18_other",
          detected: true,
          disabled: false,
        },
      },
    };
    const disableLocalSecret = {
      ...subvertSecret,
      id: "sec_disable_local",
      effects: [
        {
          kind: "disable_enemy_operative" as const,
          targetFilter: { detected: true, samePlanet: false },
          duration: "phase" as const,
          soleCombatantRule: "victor_choice_capture_or_kill" as const,
        },
      ],
    };
    const disablePlanetSecret = {
      ...disableLocalSecret,
      id: "sec_disable_planet",
      effects: [
        {
          kind: "disable_enemy_operative" as const,
          targetFilter: { detected: true, samePlanet: true },
          duration: "phase" as const,
          soleCombatantRule: "victor_choice_capture_or_kill" as const,
        },
      ],
    };

    const afterLocalDisable = executePlanetarySecretEffects(disableState, disableLocalSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterLocalDisable.operatives["op_heg_remote"]?.disabled, false);

    const afterPlanetDisable = executePlanetarySecretEffects(disableState, disablePlanetSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterPlanetDisable.operatives["op_heg_remote"]?.disabled, true);
  });

  it("removes invalidated Insurgent camps, evaluates pool_nonempty on reserve operatives, and cancels atrocity-interrupted pending missions", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });
    const mkSecret = (id: string, effects: readonly Record<string, unknown>[]) =>
      ({
        id,
        name: id,
        secretType: "special_site" as const,
        revealTiming: "insurgent_opposing_search_start" as const,
        privateToDiscoverer: false,
        removableByArchive: false,
        oneShot: true,
        rebellionResourceExempt: false,
        effects,
      }) as Parameters<typeof executePlanetarySecretEffects>[1];

    // 1. establish_camp followed by set_loyalty(-1), shift_loyalty to -1, or start_rebellion removes Insurgent camps
    const withCamp = executePlanetarySecretEffects(
      base,
      mkSecret("sec_camp", [{ kind: "establish_camp" }]),
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.deepEqual(withCamp.environs["env_p_05"]?.friendlyCampRoles, ["insurgent"]);

    const afterSetUnrest = executePlanetarySecretEffects(
      withCamp,
      mkSecret("sec_set_neg1", [{ kind: "set_loyalty", level: -1, allowTriggerRebellion: false }]),
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(afterSetUnrest.environs["env_p_05"]?.friendlyCampRoles, undefined);
    const afterCampCond = executePlanetarySecretEffects(
      afterSetUnrest,
      mkSecret("sec_camp_cond", [
        {
          kind: "conditional",
          when: { kind: "friendly_camp_in_environ", expected: true },
          then: [{ kind: "record_popular_surge" }],
        },
      ]),
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(afterCampCond.planets["p_05"]?.popularSurgeEnvironId, undefined);

    const afterShiftNeg1 = executePlanetarySecretEffects(
      withCamp,
      mkSecret("sec_shift_neg1", [
        { kind: "shift_loyalty", delta: 1, direction: "toward_insurgent", allowTriggerRebellion: false },
      ]),
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(afterShiftNeg1.planets["p_05"]?.loyalty, -1);
    assert.equal(afterShiftNeg1.environs["env_p_05"]?.friendlyCampRoles, undefined);

    const afterRebellion = executePlanetarySecretEffects(
      withCamp,
      mkSecret("sec_start_reb", [{ kind: "start_rebellion" }]),
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(afterRebellion.environs["env_p_05"]?.friendlyCampRoles, undefined);

    // 2. pool_nonempty evaluates reserve operatives, NOT military unitPool
    const recruitIfPool = mkSecret("sec_recruit_pool", [
      {
        kind: "conditional",
        when: { kind: "pool_nonempty", role: "insurgent" },
        then: [{ kind: "recruit_operative", count: 1 }],
      },
    ]);
    const zeroMilitaryWithReserve = {
      ...base,
      unitPool: Object.fromEntries(Object.keys(base.unitPool).map((k) => [k, 0])),
      operatives: {
        ...base.operatives,
        op_ins_res: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_res",
          lane: "reserve" as const,
          planetId: null,
          environId: null,
        },
      },
    };
    const recruited = executePlanetarySecretEffects(zeroMilitaryWithReserve, recruitIfPool, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
    }).state;
    assert.equal(recruited.operatives["op_ins_res"]?.lane, "mission_stack");

    const fullMilitaryNoReserve = executePlanetarySecretEffects(
      base,
      mkSecret("sec_pool_check", [
        {
          kind: "conditional",
          when: { kind: "pool_nonempty", role: "insurgent" },
          then: [{ kind: "record_popular_surge" }],
        },
      ]),
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent" },
    ).state;
    assert.equal(fullMilitaryNoReserve.planets["p_05"]?.popularSurgeEnvironId, undefined);

    // 3. Atrocity devastating the environ cancels pendingOrbitalStrike, pendingResourceTheft, and pendingSpecialQuest
    const atrocityPendingState = {
      ...base,
      stage: "pt2_hegemony" as const,
      subPhase: "missions",
      atrocityOpportunity: {
        active: true,
        triggerRole: "hegemony" as const,
        planetId: "p_05",
        environId: "env_p_05",
        usedThisOpportunity: false,
      },
      pendingOrbitalStrike: {
        actorRole: "insurgent" as const,
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      },
      pendingResourceTheft: {
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
      },
      pendingSpecialQuest: {
        questId: "q_test",
        operativeId: "op_ins_1",
        targetPlanetId: "p_01",
      },
      units: {
        u_elite: {
          id: "u_elite",
          templateId: "heg_dreadnought",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const afterAtrocity = applyGalacticAction(atrocityPendingState, {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_elite",
      atrocityKind: "devastate_environ",
      planetId: "p_05",
      environId: "env_p_05",
    }).state;
    assert.equal(afterAtrocity.operatives["op_ins_1"]?.lane, "mission_stack");
    assert.equal(afterAtrocity.pendingOrbitalStrike, null);
    assert.equal(afterAtrocity.pendingResourceTheft, null);
    assert.equal(afterAtrocity.pendingSpecialQuest, null);
    assert.equal(
      validateGalacticAction(afterAtrocity, {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
        attributeUsed: "spaceLeadership",
      }).valid,
      false,
    );
  });

  it("requires player choice on multi-option choose_one secrets, treats coupRating 0 as present, restricts enemy_leader_with_military to military_stack, and interrupts HQ relocation on origin entry", () => {
    const base = {
      ...createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" }),
      subPhase: "opposing_search_start",
    };

    // 1. choose_one with chooser: "phasing" and 2 feasible options requires explicit chosenOptionId
    const choiceSecret = {
      id: "sec_player_choice",
      name: "Branching Cache",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            {
              id: "opt_first",
              effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }],
            },
            {
              id: "opt_second",
              effects: [{ kind: "set_loyalty" as const, level: -1 as const, allowTriggerRebellion: false as const }],
            },
          ],
        },
      ],
    };
    const choiceState = {
      ...base,
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_player_choice: choiceSecret,
      },
      planetarySecrets: {
        p_05: {
          planetId: "p_05",
          secretId: "sec_player_choice",
          secretType: "cache" as const,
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
    const pendingChoice = revealExpectingChoice(
      choiceState,
      { kind: "galactic.revealSecret", planetId: "p_05" },
      { role: "insurgent", choiceKind: "choose_one" },
    );
    assert.equal(
      validateGalacticAction(pendingChoice, {
        kind: "galactic.revealSecret",
        planetId: "p_05",
        chosenOptionId: "opt_nonexistent",
      }).valid,
      false,
    );
    assert.throws(() =>
      executePlanetarySecretEffects(choiceState, choiceSecret, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
      }),
    );
    const chosenReveal = applyGalacticAction(choiceState, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      chosenOptionId: "opt_second",
    }).state;
    assert.equal(chosenReveal.planets["p_05"]?.loyalty, -1);
    assert.equal(chosenReveal.planetarySecrets["p_05"]?.consumed, true);

    // 2. has_coup_rating treats coupRating: 0 as present (distinct from undefined/null)
    const coupCheckSecret = {
      ...choiceSecret,
      id: "sec_coup_check",
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "has_coup_rating" as const, expected: true },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    };
    const withZeroCoup = {
      ...base,
      environs: {
        ...base.environs,
        env_p_05: { ...base.environs["env_p_05"]!, coupRating: 0 },
      },
    };
    const withNullCoup = {
      ...base,
      environs: {
        ...base.environs,
        env_p_05: { ...base.environs["env_p_05"]!, coupRating: null },
      },
    };
    assert.equal(
      executePlanetarySecretEffects(withZeroCoup, coupCheckSecret, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );
    assert.equal(
      executePlanetarySecretEffects(withNullCoup, coupCheckSecret, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      undefined,
    );

    // 3. enemy_leader_with_military requires lane === "military_stack"
    const leaderCheckSecret = {
      ...choiceSecret,
      id: "sec_leader_check",
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "enemy_leader_with_military" as const, scope: "environ" as const },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    };
    const leaderBase = {
      ...base,
      units: {
        u_heg_mil: {
          id: "u_heg_mil",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
      operatives: {
        ...base.operatives,
        op_heg_1: {
          ...base.operatives["op_heg_1"]!,
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack" as const,
        },
      },
    };
    assert.equal(
      executePlanetarySecretEffects(leaderBase, leaderCheckSecret, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      undefined,
    );
    const leaderInMilStack = {
      ...leaderBase,
      operatives: {
        ...leaderBase.operatives,
        op_heg_1: { ...leaderBase.operatives["op_heg_1"]!, lane: "military_stack" as const },
      },
    };
    assert.equal(
      executePlanetarySecretEffects(leaderInMilStack, leaderCheckSecret, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );

    // 4. Emergency move entering in-transit relocatable_extension HQ origin cancels transit and applies interruption cooldown
    const relocState = createGalacticTestState({
      turn: 3,
      stage: "pt2_hegemony",
      setupStage: "complete",
      hqMode: "relocatable_extension",
    });
    const inTransitState = {
      ...relocState,
      activeRole: "hegemony" as const,
      subPhase: "movement",
      hq: {
        ...relocState.hq,
        locationPlanetId: "p_05",
        locationEnvironId: "env_p_05",
        inTransitDestinationPlanetId: "p_06",
        inTransitDestinationEnvironId: "env_p_06",
        cooldownRemainingPlayerTurns: 7,
      },
      units: {
        u_heg_src: {
          id: "u_heg_src",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_2",
          planetId: "p_09",
          environId: "env_p_09",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const afterEmergencyEnterOrigin = applyGalacticAction(inTransitState, {
      kind: "galactic.emergencyMove",
      unitIds: ["u_heg_src"],
      fromProvinceId: "prov_2",
      toProvinceId: "prov_1",
      destinationPlanetId: "p_05",
      destinationEnvironId: "env_p_05",
    }).state;
    assert.equal(afterEmergencyEnterOrigin.hq.inTransitDestinationEnvironId, null);
    assert.equal(afterEmergencyEnterOrigin.hq.inTransitDestinationPlanetId, null);
    assert.equal(afterEmergencyEnterOrigin.hq.cooldownRemainingPlayerTurns, 4);

    const afterCheckpoint = runHegemonyCheckpoint(afterEmergencyEnterOrigin).state;
    assert.equal(afterCheckpoint.hq.locationEnvironId, "env_p_05");
    assert.equal(afterCheckpoint.hq.locationPlanetId, "p_05");
    assert.equal(afterCheckpoint.hq.cooldownRemainingPlayerTurns, 3);
  });

  it("resolves multi-node choose_one independently, triggers uprising recruitment on rebellion start, and rejects constructor secret targets", () => {
    const base = {
      ...createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" }),
      subPhase: "opposing_search_start",
    };

    // 1. Two sibling non-random choose_one nodes with disjoint option IDs (plus nested choice)
    const multiChoiceSecret = {
      id: "sec_multi_choice",
      name: "Dual Mandate",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            { id: "a_first", effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }] },
            {
              id: "a_second",
              effects: [
                {
                  kind: "choose_one" as const,
                  chooser: "phasing" as const,
                  onNoneFeasible: "skip" as const,
                  options: [
                    { id: "nested_first", effects: [{ kind: "set_loyalty" as const, level: 1 as const, allowTriggerRebellion: false as const }] },
                    { id: "nested_second", effects: [{ kind: "set_loyalty" as const, level: -1 as const, allowTriggerRebellion: false as const }] },
                  ],
                },
              ],
            },
          ],
        },
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            { id: "b_first", effects: [] },
            { id: "b_second", effects: [{ kind: "record_popular_surge" as const }] },
          ],
        },
      ],
    };
    const multiState = {
      ...base,
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_multi_choice: multiChoiceSecret,
      },
      planetarySecrets: {
        p_05: {
          planetId: "p_05",
          secretId: "sec_multi_choice",
          secretType: "cache" as const,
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
    // A single selection answers only the first node; the rest stay pending
    const afterFirstNode = revealExpectingChoice(
      multiState,
      { kind: "galactic.revealSecret", planetId: "p_05", chosenOptionId: "a_second" },
      { role: "insurgent", choiceKind: "choose_one" },
    );
    assert.equal(afterFirstNode.planets["p_05"]?.loyalty, multiState.planets["p_05"]?.loyalty);
    const answeredLater = applyGalacticAction(afterFirstNode, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      chosenOptionIds: ["nested_second", "b_second"],
    }).state;
    assert.equal(answeredLater.pendingSecretResolution, null);
    assert.equal(answeredLater.planets["p_05"]?.loyalty, -1);
    const multiApplied = applyGalacticAction(multiState, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      chosenOptionIds: ["a_second", "nested_second", "b_second"],
    }).state;
    assert.equal(multiApplied.planets["p_05"]?.loyalty, -1);
    assert.equal(multiApplied.planets["p_05"]?.popularSurgeEnvironId, "env_p_05");

    // 2. start_rebellion & shift_loyalty(allowTriggerRebellion: true) spawn uprising militia and grant resources
    const rebBase = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
      insurgentResources: 10,
    });
    const rebSecret = {
      id: "sec_uprising",
      name: "Popular Uprising",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "start_rebellion" as const }],
    };
    const afterStartReb = executePlanetarySecretEffects(rebBase, rebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterStartReb.planets["p_18"]?.controlState, "rebellion");
    assert.equal(afterStartReb.unitPool["ins_militia"], rebBase.unitPool["ins_militia"]! - 1);
    assert.equal(afterStartReb.resources.insurgent, 10 + rebBase.planets["p_18"]!.taxValue);
    assert.ok(
      Object.values(afterStartReb.units).some(
        (u) => u.templateId === "ins_militia" && u.planetId === "p_18" && u.status === "on_map",
      ),
    );

    // Exempt secret grants militia without Galactic resource credit
    const exemptRebState = {
      ...rebBase,
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_uprising",
          secretType: "native_ally" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: true,
          oneShot: true,
          consumed: false,
        },
      },
    };
    const afterExemptReb = executePlanetarySecretEffects(exemptRebState, rebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterExemptReb.unitPool["ins_militia"], rebBase.unitPool["ins_militia"]! - 1);
    assert.equal(afterExemptReb.resources.insurgent, 10);

    // shift_loyalty at -2 with allowTriggerRebellion: true also triggers uprising recruitment
    const shiftRebBase = {
      ...rebBase,
      planets: {
        ...rebBase.planets,
        p_18: { ...rebBase.planets["p_18"]!, loyalty: -2 as const },
      },
    };
    const afterShiftReb = executePlanetarySecretEffects(
      shiftRebBase,
      {
        ...rebSecret,
        id: "sec_shift_reb",
        effects: [
          {
            kind: "shift_loyalty" as const,
            delta: 1,
            direction: "toward_insurgent" as const,
            allowTriggerRebellion: true,
          },
        ],
      },
      { planetId: "p_18", environId: "env_p_18", actorRole: "insurgent" },
    ).state;
    assert.equal(afterShiftReb.planets["p_18"]?.controlState, "rebellion");
    assert.equal(afterShiftReb.unitPool["ins_militia"], rebBase.unitPool["ins_militia"]! - 1);
    assert.equal(afterShiftReb.resources.insurgent, 10 + rebBase.planets["p_18"]!.taxValue);

    // 3. Prototype-safe secret target validation rejects "constructor" without crashing
    assert.equal(
      validateGalacticAction(base, {
        kind: "galactic.revealSecret",
        planetId: "constructor",
      }).valid,
      false,
    );
    assert.equal(
      validateGalacticAction(
        { ...base, pendingIntelRewardRole: "insurgent" as const },
        {
          kind: "galactic.chooseIntelReward",
          reward: { kind: "inspect_secret", planetId: "constructor" },
        },
      ).valid,
      false,
    );
  });

  it("validates choose_one against execution-point state after preceding effects modify loyalty", () => {
    const base = createGalacticTestState({ stage: "pt1_insurgent", setupStage: "complete" });
    const loyaltyShiftChoiceSecret = {
      id: "sec_shift_then_choose",
      name: "Political Realignment",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "set_loyalty" as const,
          level: 1 as const,
          allowTriggerRebellion: false as const,
        },
        {
          kind: "choose_one" as const,
          chooser: "phasing" as const,
          onNoneFeasible: "skip" as const,
          options: [
            {
              id: "opt_l0",
              feasibleWhen: { kind: "planet_loyalty_in" as const, levels: [0 as const] },
              effects: [{ kind: "record_popular_surge" as const }],
            },
            {
              id: "opt_l1a",
              feasibleWhen: { kind: "planet_loyalty_in" as const, levels: [1 as const] },
              effects: [{ kind: "set_loyalty" as const, level: 2 as const, allowTriggerRebellion: false as const }],
            },
            {
              id: "opt_l1b",
              feasibleWhen: { kind: "planet_loyalty_in" as const, levels: [1 as const] },
              effects: [{ kind: "set_loyalty" as const, level: -1 as const, allowTriggerRebellion: false as const }],
            },
          ],
        },
      ],
    };

    const state = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, loyalty: 0 as const, controlState: "hegemony_controlled" as const },
      },
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_shift_then_choose: loyaltyShiftChoiceSecret,
      },
      planetarySecrets: {
        p_05: {
          planetId: "p_05",
          secretId: "sec_shift_then_choose",
          secretType: "archive_intel" as const,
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

    // choose_one is evaluated after set_loyalty(1), so the reveal opens a decision
    const pendingShift = revealExpectingChoice(
      state,
      { kind: "galactic.revealSecret", planetId: "p_05" },
      { role: "insurgent", choiceKind: "choose_one" },
    );
    // Stale loyalty-0 option is rejected
    assert.equal(
      validateGalacticAction(pendingShift, {
        kind: "galactic.revealSecret",
        planetId: "p_05",
        chosenOptionId: "opt_l0",
      }).valid,
      false,
    );
    // Deferred execution exposes the execution-point feasible options without mutating state
    const deferred = executePlanetarySecretEffects(state, loyaltyShiftChoiceSecret, {
      planetId: "p_05",
      actorRole: "insurgent",
      deferPlayerChoices: true,
    });
    assert.equal(deferred.pendingChoice?.kind, "choose_one");
    assert.deepEqual(deferred.pendingChoice?.feasibleOptionIds, ["opt_l1a", "opt_l1b"]);
    assert.equal(deferred.state.planets["p_05"]?.loyalty, 0);

    // Newly feasible option opt_l1b is accepted and executed
    assert.equal(
      validateGalacticAction(state, {
        kind: "galactic.revealSecret",
        planetId: "p_05",
        chosenOptionId: "opt_l1b",
      }).valid,
      true,
    );
    const applied = applyGalacticAction(state, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      chosenOptionId: "opt_l1b",
    }).state;
    assert.equal(applied.planets["p_05"]?.loyalty, -1);
  });

  it("honors designated player selections for eliminate_enemy_units, subvert_enemy_units, wound_operative, and kill_operatives", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });

    // 1. eliminate_enemy_units (chooser: non_phasing, maxUnits: 1) with two distinct Hegemony templates
    const elimSecret = {
      id: "sec_elim_choice",
      name: "Targeted Strike",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "eliminate_enemy_units" as const,
          maxUnits: 1,
          targetScope: "planet" as const,
          chooser: "non_phasing" as const,
        },
      ],
    };
    const elimState = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      operatives: withDiscovererAt(base, "p_18").operatives,
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_elim_choice: elimSecret,
      },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_elim_choice",
          secretType: "trap" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      units: {
        u_a: {
          id: "u_a",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_b: {
          id: "u_b",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };

    const pendingElim = revealExpectingChoice(
      elimState,
      { kind: "galactic.revealSecret", planetId: "p_18" },
      { role: "hegemony", choiceKind: "eliminate_enemy_units" },
    );
    for (const chosenUnitIds of [["u_nonexistent"], ["u_a", "u_b"], ["u_a", "u_a"]]) {
      assert.equal(
        validateGalacticAction(pendingElim, {
          kind: "galactic.revealSecret",
          planetId: "p_18",
          chooserRole: "hegemony",
          chosenUnitIds,
        }).valid,
        false,
      );
    }
    assert.throws(() =>
      executePlanetarySecretEffects(elimState, elimSecret, {
        planetId: "p_18",
        actorRole: "insurgent",
      }),
    );
    const deferredElim = executePlanetarySecretEffects(elimState, elimSecret, {
      planetId: "p_18",
      actorRole: "insurgent",
      deferPlayerChoices: true,
    });
    assert.equal(deferredElim.pendingChoice?.kind, "eliminate_enemy_units");
    assert.equal(deferredElim.pendingChoice?.chooserRole, "hegemony");
    assert.equal(deferredElim.pendingChoice?.requiredCount, 1);
    assert.deepEqual(deferredElim.pendingChoice?.feasibleOptionIds, ["u_a", "u_b"]);
    assert.equal(deferredElim.state.units["u_a"]?.status, "on_map");
    assert.equal(deferredElim.state.units["u_b"]?.status, "on_map");

    const appliedElim = applyGalacticAction(pendingElim, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      chooserRole: "hegemony",
      chosenUnitIds: ["u_b"],
    }).state;
    assert.equal(appliedElim.units["u_a"]?.status, "on_map");
    assert.equal(appliedElim.units["u_b"]?.status, "eliminated");

    // 2. subvert_enemy_units with 2 eligible militia requires explicit chosenUnitIds
    const subvertSecret = {
      id: "sec_subvert_choice",
      name: "Defection Cell",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "subvert_enemy_units" as const,
          chooser: "non_phasing" as const,
          removeOptions: [{ unitCategory: "militia" as const, count: 1 }],
          spawnUnitCategory: "insurgent_mobile" as const,
          matchEnvironType: true as const,
          onOverStack: "withhold" as const,
        },
      ],
    };
    const subvertState = {
      ...base,
      units: {
        u_m1: {
          id: "u_m1",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_m2: {
          id: "u_m2",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    assert.throws(() =>
      executePlanetarySecretEffects(subvertState, subvertSecret, {
        planetId: "p_18",
        environId: "env_p_18",
        actorRole: "insurgent",
      }),
    );
    const subverted = executePlanetarySecretEffects(subvertState, subvertSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
      chosenUnitIds: ["u_m2"],
    }).state;
    assert.equal(subverted.units["u_m1"]?.status, "on_map");
    assert.equal(subverted.units["u_m2"]?.status, "eliminated");

    // 3. wound_operative (chooser: phasing, 2 eligible operatives)
    const woundSecret = {
      id: "sec_wound_choice",
      name: "Hazard Conduit",
      secretType: "hazard" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "wound_operative" as const,
          target: "mission_group" as const,
          wounds: 1,
          chooser: "phasing" as const,
        },
      ],
    };
    const opState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, planetId: "p_18", environId: "env_p_18", wounds: 0, maxEndurance: 3 },
        op_ins_2: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_2",
          planetId: "p_18",
          environId: "env_p_18",
          wounds: 0,
          maxEndurance: 3,
        },
      },
    };
    assert.throws(() =>
      executePlanetarySecretEffects(opState, woundSecret, {
        planetId: "p_18",
        actorRole: "insurgent",
        missionGroupOperativeIds: ["op_ins_1", "op_ins_2"],
      }),
    );
    const wounded = executePlanetarySecretEffects(opState, woundSecret, {
      planetId: "p_18",
      actorRole: "insurgent",
      missionGroupOperativeIds: ["op_ins_1", "op_ins_2"],
      chosenOperativeIds: ["op_ins_2"],
    }).state;
    assert.equal(wounded.operatives["op_ins_1"]?.wounds, 0);
    assert.equal(wounded.operatives["op_ins_2"]?.wounds, 1);

    // 4. kill_operatives (chooser: non_phasing, count: 1, 2 eligible operatives)
    const killSecret = {
      id: "sec_kill_choice",
      name: "Purge Snare",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "kill_operatives" as const,
          scope: "mission_group" as const,
          count: 1,
          chooser: "non_phasing" as const,
        },
      ],
    };
    assert.throws(() =>
      executePlanetarySecretEffects(opState, killSecret, {
        planetId: "p_18",
        actorRole: "insurgent",
        missionGroupOperativeIds: ["op_ins_1", "op_ins_2"],
      }),
    );
    const killed = executePlanetarySecretEffects(opState, killSecret, {
      planetId: "p_18",
      actorRole: "insurgent",
      missionGroupOperativeIds: ["op_ins_1", "op_ins_2"],
      chosenOperativeIds: ["op_ins_2"],
    }).state;
    assert.equal(killed.operatives["op_ins_1"]?.lane, "mission_stack");
    assert.equal(killed.operatives["op_ins_2"]?.lane, "eliminated");
  });

  it("withholds subversion and uprising reinforcements when an environ is at capacity and excludes withheld units from control", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });
    const subvertSecret = {
      id: "sec_subvert_full",
      name: "Overfull Defection",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "subvert_enemy_units" as const,
          chooser: "non_phasing" as const,
          removeOptions: [{ unitCategory: "militia" as const, count: 1 }],
          spawnUnitCategory: "insurgent_mobile" as const,
          matchEnvironType: true as const,
          onOverStack: "withhold" as const,
        },
      ],
    };

    // env_p_18 has size: 2 and already holds 2 on-map Insurgent units plus 1 Hegemony militia.
    const fullState = {
      ...base,
      units: {
        u_ins_1: {
          id: "u_ins_1",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_ins_2: {
          id: "u_ins_2",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_heg_mil: {
          id: "u_heg_mil",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };

    const afterSubvert = executePlanetarySecretEffects(fullState, subvertSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterSubvert.units["u_heg_mil"]?.status, "eliminated");
    assert.equal(
      afterSubvert.unitPool["ins_wild_ranger"],
      base.unitPool["ins_wild_ranger"]! - 1,
    );
    const withheldSubvert = Object.values(afterSubvert.units).find(
      (u) => u.templateId === "ins_wild_ranger",
    );
    assert.ok(withheldSubvert !== undefined);
    assert.equal(withheldSubvert.status, "withheld");
    assert.equal(withheldSubvert.provinceId, null);
    assert.equal(withheldSubvert.planetId, null);
    assert.equal(withheldSubvert.environId, null);
    assert.equal(withheldSubvert.originEnvironId, "env_p_18");
    const onMapInsurgentCount = Object.values(afterSubvert.units).filter(
      (u) => u.status === "on_map" && u.role === "insurgent" && u.environId === "env_p_18",
    ).length;
    assert.equal(onMapInsurgentCount, 2);

    // Withheld units never count as on-map military presence in recomputeGalacticPlanetControl.
    const controlCheckPlanet = {
      ...base.planets["p_18"]!,
      controlState: "rebellion" as const,
      pdbStatus: "down" as const,
      actualController: "neither" as const,
    };
    const recomputed = recomputeGalacticPlanetControl(
      controlCheckPlanet,
      { [withheldSubvert.id]: withheldSubvert },
      base.ruleset,
    );
    assert.equal(recomputed.actualController, "neither");

    // Uprising recruitment also withholds when the planet's only environ is at capacity.
    const startRebSecret = {
      ...subvertSecret,
      id: "sec_start_reb_full",
      effects: [{ kind: "start_rebellion" as const }],
    };
    const rebFullState = {
      ...fullState,
      planets: {
        ...fullState.planets,
        p_18: {
          ...fullState.planets["p_18"]!,
          controlState: "hegemony_controlled" as const,
          pdbStatus: "down" as const,
        },
      },
      units: {
        u_ins_1: fullState.units.u_ins_1,
        u_ins_2: fullState.units.u_ins_2,
      },
    };
    const afterReb = executePlanetarySecretEffects(rebFullState, startRebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    const withheldUprising = Object.values(afterReb.units).find(
      (u) => u.id !== "u_ins_1" && u.id !== "u_ins_2",
    );
    assert.ok(withheldUprising !== undefined);
    assert.equal(withheldUprising.status, "withheld");
    assert.equal(withheldUprising.provinceId, null);
    assert.equal(withheldUprising.planetId, null);
    assert.equal(withheldUprising.environId, null);
    assert.equal(withheldUprising.originEnvironId, "env_p_18");
  });

  it("requires environId for environ-scoped effects and evaluates co_assigned_mission_can_reach_loyalty directionally", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });

    // 1. Environ-scoped effects select no targets when environId is omitted.
    const multiEnvState = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      planets: {
        ...base.planets,
        p_18: { ...base.planets["p_18"]!, environIds: ["env_p_18", "env_p_18_b"] },
      },
      environs: {
        ...base.environs,
        env_p_18_b: {
          id: "env_p_18_b",
          planetId: "p_18",
          environType: "urban" as const,
          size: 2,
          isHqEligible: false,
          devastated: false,
          suppressed: false,
        },
      },
      units: {
        u_heg_a: {
          id: "u_heg_a",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: false,
        },
        u_heg_b: {
          id: "u_heg_b",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18_b",
          status: "on_map" as const,
          revealed: false,
        },
      },
      operatives: {
        ...base.operatives,
        op_heg_unseen: {
          ...base.operatives["op_heg_1"]!,
          id: "op_heg_unseen",
          planetId: "p_18",
          environId: "env_p_18",
          detected: false,
        },
        op_ins_cap: {
          ...base.operatives["op_ins_prisoner"]!,
          id: "op_ins_cap",
          planetId: "p_18",
          environId: "env_p_18",
          lane: "prisoner" as const,
        },
      },
    };

    const revealEnvSecret = {
      id: "sec_reveal_env_only",
      name: "Local Scanner Sweep",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "reveal_enemy_military" as const, scope: "environ" as const, duration: "turn" as const }],
    };
    const revealNoEnvState = {
      ...multiEnvState,
      planetarySecretCatalog: { ...multiEnvState.planetarySecretCatalog, sec_reveal_env_only: revealEnvSecret },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_reveal_env_only",
          secretType: "archive_intel" as const,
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
    assert.equal(
      validateGalacticAction(revealNoEnvState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
      }).valid,
      false,
    );
    const afterRevealNoEnv = executePlanetarySecretEffects(multiEnvState, revealEnvSecret, {
      planetId: "p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterRevealNoEnv.units["u_heg_a"]?.revealed, false);
    assert.equal(afterRevealNoEnv.units["u_heg_b"]?.revealed, false);

    const afterRevealWithEnv = executePlanetarySecretEffects(multiEnvState, revealEnvSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterRevealWithEnv.units["u_heg_a"]?.revealed, true);
    assert.equal(afterRevealWithEnv.units["u_heg_b"]?.revealed, false);

    // eliminate_enemy_units (environ), detect_operatives (enemy_in_environ), and free_prisoners (environ)
    const afterElimNoEnv = executePlanetarySecretEffects(
      multiEnvState,
      {
        ...revealEnvSecret,
        id: "sec_elim_env_only",
        effects: [{ kind: "eliminate_enemy_units" as const, maxUnits: 1, targetScope: "environ" as const, chooser: "random" as const }],
      },
      { planetId: "p_18", actorRole: "insurgent" },
    ).state;
    assert.equal(afterElimNoEnv.units["u_heg_a"]?.status, "on_map");
    assert.equal(afterElimNoEnv.units["u_heg_b"]?.status, "on_map");

    const afterDetectNoEnv = executePlanetarySecretEffects(
      multiEnvState,
      {
        ...revealEnvSecret,
        id: "sec_detect_env_only",
        effects: [{ kind: "detect_operatives" as const, scope: "enemy_in_environ" as const }],
      },
      { planetId: "p_18", actorRole: "insurgent" },
    ).state;
    assert.equal(afterDetectNoEnv.operatives["op_heg_unseen"]?.detected, false);

    const afterFreeNoEnv = executePlanetarySecretEffects(
      multiEnvState,
      {
        ...revealEnvSecret,
        id: "sec_free_env_only",
        effects: [{ kind: "free_prisoners" as const, maxCount: 1, scope: "environ" as const }],
      },
      { planetId: "p_18", actorRole: "insurgent" },
    ).state;
    assert.equal(afterFreeNoEnv.operatives["op_ins_cap"]?.lane, "prisoner");

    // 2. co_assigned_mission_can_reach_loyalty honors actor direction, combined shifts, and loyalty locks.
    const makeReachEvent = (level: -2 | -1 | 0 | 1 | 2) => ({
      id: `ge_reach_${level}`,
      name: "Directional Reach Test",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "co_assigned_mission_can_reach_loyalty" as const, codes: ["D" as const, "C" as const], level },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    });
    const loyaltyState = (loyalty: -2 | -1 | 0 | 1 | 2, controlState: "hegemony_controlled" | "rebellion" | "insurgent_controlled" = "hegemony_controlled") => ({
      ...base,
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, loyalty, controlState, popularSurgeEnvironId: null },
      },
    });

    // Hegemony at loyalty 1: cannot reach 0 (opposite direction), can reach 2.
    assert.equal(
      executeGalacticEventEffects(loyaltyState(1), makeReachEvent(0), {
        planetId: "p_05",
        actorRole: "hegemony",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      null,
    );
    assert.equal(
      executeGalacticEventEffects(loyaltyState(1), makeReachEvent(2), {
        planetId: "p_05",
        actorRole: "hegemony",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );

    // Hegemony at loyalty -2: one D (max 2) cannot reach 1; D + C (combined 4) can reach 1.
    assert.equal(
      executeGalacticEventEffects(loyaltyState(-2), makeReachEvent(1), {
        planetId: "p_05",
        actorRole: "hegemony",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      null,
    );
    assert.equal(
      executeGalacticEventEffects(loyaltyState(-2), makeReachEvent(1), {
        planetId: "p_05",
        actorRole: "hegemony",
        coAssignedMissionCodes: ["D", "C"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );

    // Insurgent at loyalty -1: cannot reach 0 (opposite direction), can reach -2.
    assert.equal(
      executeGalacticEventEffects(loyaltyState(-1), makeReachEvent(0), {
        planetId: "p_05",
        actorRole: "insurgent",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      null,
    );
    assert.equal(
      executeGalacticEventEffects(loyaltyState(-1), makeReachEvent(-2), {
        planetId: "p_05",
        actorRole: "insurgent",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );

    // Loyalty-locked planets always return false.
    assert.equal(
      executeGalacticEventEffects(loyaltyState(-2, "rebellion"), makeReachEvent(-2), {
        planetId: "p_05",
        actorRole: "insurgent",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      null,
    );
    assert.equal(
      executeGalacticEventEffects(loyaltyState(-2, "insurgent_controlled"), makeReachEvent(-2), {
        planetId: "p_05",
        actorRole: "insurgent",
        coAssignedMissionCodes: ["D"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      null,
    );
  });

  it("restricts wound_operative to acting side, gates emergencyMove to Hegemony movement window, and discloses concealed casualties on elimination", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });

    // 1. wound_operative (any_mission_operative_in_environ) rejects enemy operative and wounds only acting side
    const woundEnvSecret = {
      id: "sec_wound_env_role",
      name: "Biometric Snare",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "wound_operative" as const,
          target: "any_mission_operative_in_environ" as const,
          wounds: 1,
          chooser: "phasing" as const,
        },
      ],
    };
    const woundState = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: { ...base.planetarySecretCatalog, sec_wound_env_role: woundEnvSecret },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_wound_env_role",
          secretType: "trap" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      operatives: {
        ...base.operatives,
        op_ins_1: {
          ...base.operatives["op_ins_1"]!,
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 0,
        },
        op_heg_1: {
          ...base.operatives["op_heg_1"]!,
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 0,
        },
      },
    };
    // The only legal target is wounded automatically; naming an enemy operative cannot redirect it
    const afterWound = applyGalacticAction(woundState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      environId: "env_p_18",
      chosenOperativeIds: ["op_heg_1"],
    }).state;
    assert.equal(afterWound.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(afterWound.operatives["op_heg_1"]?.wounds, 0);

    // 2. galactic.emergencyMove is gated strictly to Hegemony PT2/PT4 movement windows
    const moveUnit = {
      u_heg_src: {
        id: "u_heg_src",
        templateId: "heg_vet",
        role: "hegemony" as const,
        provinceId: "prov_1",
        planetId: "p_05",
        environId: "env_p_05",
        status: "on_map" as const,
        revealed: true,
      },
    };
    const moveAction = {
      kind: "galactic.emergencyMove" as const,
      unitIds: ["u_heg_src"],
      fromProvinceId: "prov_1",
      toProvinceId: "prov_2",
      destinationPlanetId: "p_09",
      destinationEnvironId: "env_p_09",
    };
    const makeMoveState = (
      stage: "pt1_insurgent" | "pt3_insurgent" | "resource_administration" | "strategic_assignment" | "pt2_hegemony" | "pt4_hegemony",
      activeRole: "insurgent" | "hegemony",
      subPhase: string,
    ) => ({
      ...base,
      stage,
      activeRole,
      subPhase,
      units: moveUnit,
    });
    assert.equal(validateGalacticAction(makeMoveState("pt1_insurgent", "insurgent", "movement"), moveAction).valid, false);
    assert.equal(validateGalacticAction(makeMoveState("pt3_insurgent", "insurgent", "movement"), moveAction).valid, false);
    assert.equal(validateGalacticAction(makeMoveState("resource_administration", "hegemony", "movement"), moveAction).valid, false);
    assert.equal(validateGalacticAction(makeMoveState("strategic_assignment", "hegemony", "movement"), moveAction).valid, false);
    assert.equal(validateGalacticAction(makeMoveState("pt2_hegemony", "hegemony", "start"), moveAction).valid, false);
    assert.equal(validateGalacticAction(makeMoveState("pt2_hegemony", "hegemony", "missions"), moveAction).valid, false);
    assert.equal(validateGalacticAction(makeMoveState("pt2_hegemony", "hegemony", "movement"), moveAction).valid, true);
    assert.equal(validateGalacticAction(makeMoveState("pt4_hegemony", "hegemony", "movement"), moveAction).valid, true);

    // 3. Concealed casualties via eliminate_enemy_units, subvert_enemy_units, and declareAtrocity disclose identity permanently
    const concealedUnits = {
      u_heg_1: {
        id: "u_heg_1",
        templateId: "heg_militia",
        role: "hegemony" as const,
        provinceId: "prov_3",
        planetId: "p_18",
        environId: "env_p_18",
        status: "on_map" as const,
        revealed: false,
      },
      u_heg_2: {
        id: "u_heg_2",
        templateId: "heg_vet",
        role: "hegemony" as const,
        provinceId: "prov_3",
        planetId: "p_18",
        environId: "env_p_18",
        status: "on_map" as const,
        revealed: false,
      },
    };
    const elimExec = executePlanetarySecretEffects(
      { ...base, units: concealedUnits },
      {
        ...woundEnvSecret,
        id: "sec_elim_reveal",
        effects: [
          {
            kind: "eliminate_enemy_units" as const,
            maxUnits: 1,
            targetScope: "environ" as const,
            chooser: "phasing" as const,
          },
        ],
      },
      { planetId: "p_18", environId: "env_p_18", actorRole: "insurgent", chosenUnitIds: ["u_heg_1"] },
    );
    assert.equal(elimExec.state.units["u_heg_1"]?.revealed, true);
    assert.equal(elimExec.state.units["u_heg_1"]?.revealedUntilTurnEnd, false);
    assert.equal(elimExec.state.units["u_heg_2"]?.revealed, false);
    assert.deepEqual(elimExec.eliminatedUnits, [
      {
        unitId: "u_heg_1",
        templateId: "heg_militia",
        role: "hegemony",
        environCombat: 1,
        spaceCombat: 0,
        revealed: true,
        revealedOnElimination: true,
      },
    ]);

    const subvertExec = executePlanetarySecretEffects(
      { ...base, units: concealedUnits },
      {
        ...woundEnvSecret,
        id: "sec_subvert_reveal",
        effects: [
          {
            kind: "subvert_enemy_units" as const,
            chooser: "non_phasing" as const,
            removeOptions: [{ unitCategory: "militia" as const, count: 1 }],
            spawnUnitCategory: "insurgent_mobile" as const,
            matchEnvironType: true as const,
            onOverStack: "withhold" as const,
          },
        ],
      },
      { planetId: "p_18", environId: "env_p_18", actorRole: "insurgent" },
    );
    assert.equal(subvertExec.state.units["u_heg_1"]?.revealed, true);
    assert.equal(subvertExec.state.units["u_heg_1"]?.revealedUntilTurnEnd, false);
    assert.equal(subvertExec.state.units["u_heg_2"]?.revealed, false);
    assert.equal(subvertExec.eliminatedUnits?.[0]?.unitId, "u_heg_1");
    assert.equal(subvertExec.eliminatedUnits?.[0]?.revealedOnElimination, true);

    const atrocityState = {
      ...base,
      stage: "pt2_hegemony" as const,
      activeRole: "hegemony" as const,
      subPhase: "missions",
      atrocityOpportunity: {
        active: true,
        triggerRole: "hegemony" as const,
        planetId: "p_18",
        environId: "env_p_18",
        usedThisOpportunity: false,
      },
      units: {
        u_ins_dread: {
          id: "u_ins_dread",
          templateId: "heg_dreadnought",
          role: "hegemony" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_ins_hidden: {
          id: "u_ins_hidden",
          templateId: "ins_wild_ranger",
          role: "insurgent" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: false,
        },
      },
    };
    const atrocityRes = applyGalacticAction(atrocityState, {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_ins_dread",
      atrocityKind: "devastate_environ",
      planetId: "p_18",
      environId: "env_p_18",
    });
    assert.equal(atrocityRes.state.units["u_ins_hidden"]?.revealed, true);
    assert.equal(atrocityRes.state.units["u_ins_hidden"]?.revealedUntilTurnEnd, false);
    assert.deepEqual(atrocityRes.beats[0]?.detail["eliminatedUnits"], [
      {
        unitId: "u_ins_hidden",
        templateId: "ins_wild_ranger",
        role: "insurgent",
        environCombat: 2,
        spaceCombat: 0,
        revealed: true,
        revealedOnElimination: true,
      },
    ]);
  });

  it("carries designated targets through revealSecret, binds base ownership across effect lists, and ends questioning when the interrogator is captured", () => {
    const base = createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" });

    // 1. Planetary Secret with kill_operatives (scope: "designated_target") through galactic.revealSecret
    const killTargetSecret = {
      id: "sec_kill_target",
      name: "Assassination Dossier",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "kill_operatives" as const,
          scope: "designated_target" as const,
          count: 1,
          chooser: "phasing" as const,
        },
      ],
    };
    const killTargetState = {
      ...base,
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: { ...base.planetarySecretCatalog, sec_kill_target: killTargetSecret },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_kill_target",
          secretType: "archive_intel" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, planetId: "p_18", environId: "env_p_18", lane: "mission_stack" as const },
        op_heg_1: { ...base.operatives["op_heg_1"]!, planetId: "p_18", environId: "env_p_18", lane: "mission_stack" as const },
      },
    };
    // Without a designated target the effect finds nobody, and chosenOperativeIds cannot supply one
    const unbound = applyGalacticAction(killTargetState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      environId: "env_p_18",
      chosenOperativeIds: ["op_heg_1"],
    }).state;
    assert.equal(unbound.operatives["op_heg_1"]?.lane, "mission_stack");
    assert.equal(unbound.operatives["op_ins_1"]?.lane, "mission_stack");
    assert.equal(
      validateGalacticAction(killTargetState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        environId: "env_p_18",
        designatedTargetOperativeId: "op_ins_prisoner", // on p_01, not p_18
      }).valid,
      false,
    );
    const viaDesignated = applyGalacticAction(killTargetState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      environId: "env_p_18",
      designatedTargetOperativeId: "op_heg_1",
    }).state;
    assert.equal(viaDesignated.operatives["op_heg_1"]?.lane, "eliminated");

    // 2. Atomic base ownership binding across enclosing effect list
    const baseChainSecret = {
      ...killTargetSecret,
      id: "sec_base_chain",
      effects: [
        { kind: "set_pdb_status" as const, owner: "opponent" as const, status: "down" as const },
        { kind: "modify_pdb_level" as const, owner: "opponent" as const, delta: -1 },
        {
          kind: "conditional" as const,
          when: { kind: "base_state" as const, owner: "opponent" as const, status: "down" as const },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    };
    const baseChainState = {
      ...base,
      planets: {
        ...base.planets,
        p_01: {
          ...base.planets["p_01"]!,
          controlState: "hegemony_controlled" as const,
          actualController: "hegemony" as const,
          pdbLevel: 2 as const,
          pdbStatus: "up" as const,
          popularSurgeEnvironId: null,
        },
      },
      units: {
        u_ins_only: {
          id: "u_ins_only",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: "prov_1",
          planetId: "p_01",
          environId: "env_p_01",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const afterChain = executePlanetarySecretEffects(baseChainState, baseChainSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterChain.planets["p_01"]?.pdbStatus, "down");
    assert.equal(afterChain.planets["p_01"]?.actualController, "neither");
    assert.equal(afterChain.planets["p_01"]?.pdbLevel, 1);
    assert.equal(afterChain.planets["p_01"]?.popularSurgeEnvironId, "env_p_01");

    // 3. Capturing an active interrogator ends active questioning, frees guard, and clears pending completion
    const questioningState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_heg_1: {
          ...base.operatives["op_heg_1"]!,
          planetId: "p_01",
          environId: "env_p_01",
          lane: "mission_stack" as const,
          questioningPrisonerId: "op_ins_prisoner",
        },
        op_heg_guard: {
          ...base.operatives["op_heg_1"]!,
          id: "op_heg_guard",
          planetId: "p_01",
          environId: "env_p_01",
          lane: "mission_stack" as const,
          questioningPrisonerId: null,
        },
        op_ins_prisoner: {
          ...base.operatives["op_ins_prisoner"]!,
          planetId: "p_01",
          environId: "env_p_01",
          lane: "prisoner" as const,
          guardedByOperativeId: "op_heg_guard",
        },
      },
      pendingQuestioningResolution: {
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
      },
    };
    const captureSecret = {
      ...killTargetSecret,
      id: "sec_capture_interrogator",
      effects: [{ kind: "capture_mission_group" as const, requireEnemyPresenceInEnviron: false }],
    };
    const afterCapture = executePlanetarySecretEffects(questioningState, captureSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "hegemony",
      missionGroupOperativeIds: ["op_heg_1"],
    }).state;
    assert.equal(afterCapture.operatives["op_heg_1"]?.lane, "prisoner");
    assert.equal(afterCapture.operatives["op_heg_1"]?.questioningPrisonerId, null);
    assert.equal(afterCapture.pendingQuestioningResolution, null);
    assert.equal(isOperativeExcludedByQuestioning(afterCapture, "op_heg_guard"), false);
    assert.equal(buildGalacticPrompt(afterCapture, "p-after-capture"), null);
  });

  it("tracks starting roster counts, inherits mission-stack detection on free_prisoners, and executes modify_stat with duration expiry and ERR-19", () => {
    // 1. active_operatives_lte_starting_count via galactic.revealSecret, applySetupDeploy, and Galactic Event
    const rosterSecret = {
      id: "sec_roster_gate",
      name: "Cell Integrity",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "active_operatives_lte_starting_count" as const },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    };
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });
    const secretBase = {
      ...base,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: { ...base.planetarySecretCatalog, sec_roster_gate: rosterSecret },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_roster_gate",
          secretType: "cache" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      planets: {
        ...base.planets,
        p_18: { ...base.planets["p_18"]!, popularSurgeEnvironId: null },
      },
      operatives: {
        ...base.operatives,
        op_ins_1: { ...base.operatives["op_ins_1"]!, planetId: "p_18", environId: "env_p_18" },
      },
    };
    const revealedUnchanged = applyGalacticAction(secretBase, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      environId: "env_p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(revealedUnchanged.planets["p_18"]?.popularSurgeEnvironId, "env_p_18");

    // Exceed starting count -> condition fails
    const overRosterState = {
      ...secretBase,
      operatives: {
        ...secretBase.operatives,
        op_ins_extra: {
          ...secretBase.operatives["op_ins_1"]!,
          id: "op_ins_extra",
        },
      },
    };
    const revealedOverRoster = applyGalacticAction(overRosterState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      environId: "env_p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(revealedOverRoster.planets["p_18"]?.popularSurgeEnvironId, null);

    // applySetupDeploy records startingOperativeCountByRole for deployed role
    const setupState = createGalacticTestState({
      stage: "setup",
      setupStage: "setup_deploy_insurgent",
    });
    const deployed = applySetupDeploy(
      {
        ...setupState,
        activeRole: "insurgent",
        operatives: {
          ...setupState.operatives,
          op_ins_res: {
            ...setupState.operatives["op_ins_1"]!,
            id: "op_ins_res",
            planetId: null,
            environId: null,
            lane: "reserve" as const,
          },
        },
      },
      {
        kind: "galactic.setupDeploy",
        role: "insurgent",
        unitPlacements: [],
        operativePlacements: [
          { operativeId: "op_ins_res", planetId: "p_05", environId: "env_p_05" },
        ],
      },
    ).state;
    assert.equal(deployed.startingOperativeCountByRole?.insurgent, 3);

    // Galactic Event stage evaluates active_operatives_lte_starting_count using state.startingOperativeCountByRole
    const eventDef = {
      id: "ge_roster_check",
      name: "Roster Check",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "active_operatives_lte_starting_count" as const },
          then: [{ kind: "set_intel_objective" as const }],
        },
      ],
    };
    const eventBase = {
      ...base,
      stage: "galactic_event" as const,
      galacticEvents: {
        ...base.galacticEvents,
        catalog: { ...base.galacticEvents.catalog, ge_roster_check: eventDef },
        drawPile: ["ge_roster_check"],
      },
    };
    const afterEventHeg = resolveGalacticEventStage(eventBase).state;
    assert.equal(afterEventHeg.intelObjectiveAchievedByRole?.hegemony, true);

    const afterEventOver = resolveGalacticEventStage({
      ...eventBase,
      operatives: {
        ...eventBase.operatives,
        op_heg_extra: { ...eventBase.operatives["op_heg_1"]!, id: "op_heg_extra" },
      },
    }).state;
    assert.equal(afterEventOver.intelObjectiveAchievedByRole?.hegemony ?? false, false);

    // 2. free_prisoners inherits mission_stack detection state from co-located friendly operatives
    const freeSecret = {
      id: "sec_free_inherit",
      name: "Prison Break",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "free_prisoners" as const, maxCount: 1, scope: "environ" as const }],
    };
    const detectCheckEvent = {
      id: "ge_detect_check",
      name: "Detect Check",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "detected_enemy_operative_present" as const, scope: "environ" as const },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    };
    const detectedStackState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_prisoner: {
          ...base.operatives["op_ins_prisoner"]!,
          detected: false,
        },
        op_ins_stack_det: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_stack_det",
          planetId: "p_01",
          environId: "env_p_01",
          lane: "mission_stack" as const,
          detected: true,
        },
      },
      planets: {
        ...base.planets,
        p_01: { ...base.planets["p_01"]!, popularSurgeEnvironId: null },
      },
    };
    const freedDetected = executePlanetarySecretEffects(detectedStackState, freeSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "insurgent",
    }).state;
    assert.equal(freedDetected.operatives["op_ins_prisoner"]?.lane, "mission_stack");
    assert.equal(freedDetected.operatives["op_ins_prisoner"]?.detected, true);
    const afterDetectYes = executeGalacticEventEffects(
      {
        ...freedDetected,
        operatives: {
          ...freedDetected.operatives,
          op_ins_stack_det: { ...freedDetected.operatives["op_ins_stack_det"]!, planetId: "p_05", environId: "env_p_05" },
        },
      },
      detectCheckEvent,
      { planetId: "p_01", environId: "env_p_01", actorRole: "hegemony" },
    ).state;
    assert.equal(afterDetectYes.planets["p_01"]?.popularSurgeEnvironId, "env_p_01");

    const undetectedStackState = {
      ...detectedStackState,
      operatives: {
        ...detectedStackState.operatives,
        op_ins_prisoner: { ...base.operatives["op_ins_prisoner"]!, detected: true },
        op_ins_stack_det: { ...detectedStackState.operatives["op_ins_stack_det"]!, detected: false },
      },
    };
    const freedUndetected = executePlanetarySecretEffects(undetectedStackState, freeSecret, {
      planetId: "p_01",
      environId: "env_p_01",
      actorRole: "insurgent",
    }).state;
    assert.equal(freedUndetected.operatives["op_ins_prisoner"]?.detected, false);

    // 3. modify_stat executes directly (Orbital Strike +2 navigation, phase/passive/until_next_same_segment expiry, ERR-19, owner_choice, actor/group min stat)
    const navBoostSecret = {
      id: "sec_nav_boost",
      name: "Hyperspace Charts",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "navigation" as const,
          delta: 2,
          appliesTo: "owner" as const,
          duration: "phase" as const,
        },
      ],
    };
    const navState = {
      ...base,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: { ...base.planetarySecretCatalog, sec_nav_boost: navBoostSecret },
      planetarySecrets: {
        p_05: {
          planetId: "p_05",
          secretId: "sec_nav_boost",
          secretType: "cache" as const,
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
    const boosted = applyGalacticAction(navState, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      environId: "env_p_05",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(boosted.galacticEvents.activeEventModifiers?.length ?? 0, 0);
    assert.equal(getBaseGalacticOperativeStat(boosted.operatives["op_ins_1"]!, "navigation"), 3);
    assert.equal(getEffectiveGalacticOperativeStat(boosted.operatives["op_ins_1"]!, "navigation"), 5);

    // actor_min_stat & group_any_min_stat respect useEffective vs base
    const statCondEvent = (useEffective: boolean) => ({
      id: `ge_stat_${String(useEffective)}`,
      name: "Nav Gate",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "conditional" as const,
          when: {
            kind: "group_any_min_stat" as const,
            stat: "navigation" as const,
            min: 4,
            useEffective,
          },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    });
    assert.equal(
      executeGalacticEventEffects(boosted, statCondEvent(true), {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        missionGroupOperativeIds: ["op_ins_1"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );
    assert.equal(
      executeGalacticEventEffects(boosted, statCondEvent(false), {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        missionGroupOperativeIds: ["op_ins_1"],
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      undefined,
    );
    const actorMinEvent = {
      id: "ge_actor_min",
      name: "Actor Nav Gate",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "conditional" as const,
          when: {
            kind: "actor_min_stat" as const,
            stat: "navigation" as const,
            min: 4,
          },
          then: [{ kind: "record_popular_surge" as const }],
        },
      ],
    };
    assert.equal(
      executeGalacticEventEffects(boosted, actorMinEvent, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_1",
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      "env_p_05",
    );
    assert.equal(
      executeGalacticEventEffects(navState, actorMinEvent, {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_1",
      }).state.planets["p_05"]?.popularSurgeEnvironId,
      undefined,
    );

    // Orbital Strike on p_05 (PDB 1 up -> difficulty 7): roll 2 + effective nav 5 = 7 -> full_success
    const strikeAuth = authorizeOrbitalStrikeAttempt(boosted, {
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
      targetEnvironId: "env_p_05",
    }).state;
    const strikeRes = resolveOrbitalStrikeWithRoll(
      strikeAuth,
      {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
        attributeUsed: "navigation",
      },
      2,
    );
    assert.equal(strikeRes.detail?.["outcomeBand"], "full_success");
    assert.equal(strikeRes.detail?.["total"], 7);
    assert.equal(strikeRes.detail?.["difficulty"], 7);

    // Phase-duration modifier expires after finishInsurgentPlayerTurn
    const afterPt1 = finishInsurgentPlayerTurn(boosted).state;
    assert.equal(getEffectiveGalacticOperativeStat(afterPt1.operatives["op_ins_1"]!, "navigation"), 3);

    // Passive persists across turns; until_next_same_segment expires entering Turn 4 pt1_insurgent
    const durationSecret = {
      ...navBoostSecret,
      id: "sec_durations",
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "intelligence" as const,
          delta: 1,
          appliesTo: "owner" as const,
          duration: "passive" as const,
        },
        {
          kind: "modify_stat" as const,
          stat: "navigation" as const,
          delta: 2,
          appliesTo: "owner" as const,
          duration: "until_next_same_segment" as const,
        },
      ],
    };
    let durState = executePlanetarySecretEffects(
      { ...base, turn: 3, stage: "pt1_insurgent" },
      durationSecret,
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent", actorOperativeId: "op_ins_1" },
    ).state;
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = finishInsurgentPlayerTurn(durState).state; // T3 PT2
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = runHegemonyCheckpoint(durState).state; // T3 PT3
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = finishInsurgentPlayerTurn(durState).state; // T3 PT4
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = runHegemonyCheckpoint(durState).state; // T4 galactic_event
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = resolveGalacticEventStage({
      ...durState,
      galacticEvents: { ...durState.galacticEvents, drawPile: [] },
    }).state; // T4 resource_administration
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = finishResourceAdministrationStage(
      completeResourceAdministration({ ...durState, upkeepCompletedThisTurn: true }),
    ).state; // T4 strategic_assignment
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 5);
    durState = applyGalacticAction(durState, { kind: "galactic.revealAssignment" }).state; // T4 pt1_insurgent
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "navigation"), 3);
    assert.equal(getEffectiveGalacticOperativeStat(durState.operatives["op_ins_1"]!, "intelligence"), 4);

    // ERR-19: requireBasePositive skips 0-rated base stat (diplomacy omitted -> 0)
    const err19Secret = {
      ...navBoostSecret,
      id: "sec_err19",
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "diplomacy" as const,
          delta: 2,
          requireBasePositive: true,
          appliesTo: "owner" as const,
          duration: "passive" as const,
        },
      ],
    };
    const afterErr19 = executePlanetarySecretEffects(base, err19Secret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      actorOperativeId: "op_ins_1",
    }).state;
    assert.equal(getEffectiveGalacticOperativeStat(afterErr19.operatives["op_ins_1"]!, "diplomacy"), 0);
    assert.equal(afterErr19.operatives["op_ins_1"]?.activeStatModifiers, undefined);

    // owner_choice requires explicit chosenStat and applies it
    const ownerChoiceSecret = {
      ...navBoostSecret,
      id: "sec_owner_choice",
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "owner_choice" as const,
          delta: 2,
          requireBasePositive: true,
          appliesTo: "owner" as const,
          duration: "passive" as const,
        },
      ],
    };
    const choiceState = {
      ...navState,
      planetarySecretCatalog: { ...navState.planetarySecretCatalog, sec_owner_choice: ownerChoiceSecret },
      planetarySecrets: {
        p_05: { ...navState.planetarySecrets["p_05"]!, secretId: "sec_owner_choice" },
      },
    };
    const pendingStat = revealExpectingChoice(
      choiceState,
      {
        kind: "galactic.revealSecret",
        planetId: "p_05",
        environId: "env_p_05",
        discovererOperativeId: "op_ins_1",
      },
      { role: "insurgent", choiceKind: "modify_stat" },
    );
    assert.equal(
      validateGalacticAction(pendingStat, { kind: "galactic.revealSecret", planetId: "p_05" })
        .valid,
      false,
    );
    const afterChoice = applyGalacticAction(choiceState, {
      kind: "galactic.revealSecret",
      planetId: "p_05",
      environId: "env_p_05",
      discovererOperativeId: "op_ins_1",
      chosenStat: "intelligence",
    }).state;
    assert.equal(getEffectiveGalacticOperativeStat(afterChoice.operatives["op_ins_1"]!, "intelligence"), 5);
  });

  it("rechecks operative survival when Endurance modifiers expire (RUL-18) and uses effective Endurance in atrocities", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });

    // 1. RUL-18: temporary +2 phase Endurance expires on finishInsurgentPlayerTurn -> 4 wounds >= 4 base Endurance kills op_ins_1
    const endBoostSecret = {
      id: "sec_end_boost",
      name: "Adrenal Surge",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "endurance" as const,
          delta: 2,
          appliesTo: "owner" as const,
          duration: "phase" as const,
        },
      ],
    };
    const boosted = executePlanetarySecretEffects(base, endBoostSecret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      actorOperativeId: "op_ins_1",
    }).state;
    assert.equal(getEffectiveGalacticOperativeStat(boosted.operatives["op_ins_1"]!, "endurance"), 6);

    const woundedWithBoost = {
      ...boosted,
      operatives: {
        ...boosted.operatives,
        op_ins_1: { ...boosted.operatives["op_ins_1"]!, wounds: 4 },
      },
      pendingOrbitalStrike: {
        actorRole: "insurgent" as const,
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      },
    };
    assert.equal(
      validateOperativeAvailableForMission(woundedWithBoost, "op_ins_1", "insurgent").valid,
      true,
    );
    const afterExpiry = finishInsurgentPlayerTurn(woundedWithBoost).state;
    assert.equal(afterExpiry.operatives["op_ins_1"]?.lane, "eliminated");
    assert.equal(afterExpiry.operatives["op_ins_1"]?.planetId, null);
    assert.equal(afterExpiry.operatives["op_ins_1"]?.environId, null);
    assert.equal(afterExpiry.pendingOrbitalStrike, null);
    assert.equal(
      validateOperativeAvailableForMission(afterExpiry, "op_ins_1", "insurgent").valid,
      false,
    );

    // 2. Active interrogator dying on Endurance expiry clears questioningPrisonerId and pendingQuestioningResolution
    const hegBoosted = executePlanetarySecretEffects(
      {
        ...base,
        operatives: {
          ...base.operatives,
          op_heg_1: {
            ...base.operatives["op_heg_1"]!,
            wounds: 4,
            questioningPrisonerId: "op_ins_prisoner",
          },
        },
        pendingQuestioningResolution: {
          interrogatorId: "op_heg_1",
          prisonerId: "op_ins_prisoner",
        },
      },
      endBoostSecret,
      {
        planetId: "p_01",
        environId: "env_p_01",
        actorRole: "hegemony",
        actorOperativeId: "op_heg_1",
      },
    ).state;
    assert.equal(hegBoosted.operatives["op_heg_1"]?.lane, "mission_stack");
    const afterHegExpiry = finishInsurgentPlayerTurn(hegBoosted).state;
    assert.equal(afterHegExpiry.operatives["op_heg_1"]?.lane, "eliminated");
    assert.equal(afterHegExpiry.operatives["op_heg_1"]?.questioningPrisonerId, null);
    assert.equal(afterHegExpiry.pendingQuestioningResolution, null);

    // 3. Negative Endurance modifier killing an operative immediately
    const endPenaltySecret = {
      ...endBoostSecret,
      id: "sec_end_penalty",
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "endurance" as const,
          delta: -2,
          appliesTo: "owner" as const,
          duration: "passive" as const,
        },
      ],
    };
    const afterPenalty = executePlanetarySecretEffects(
      {
        ...base,
        operatives: {
          ...base.operatives,
          op_ins_1: { ...base.operatives["op_ins_1"]!, wounds: 2 },
        },
      },
      endPenaltySecret,
      {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_1",
      },
    ).state;
    assert.equal(afterPenalty.operatives["op_ins_1"]?.lane, "eliminated");

    // 4. devastate_environ compares wounds against effective Endurance (3 wounds + 1 devastation = 4 < 6 -> survives)
    const atrocityState = {
      ...boosted,
      stage: "pt2_hegemony" as const,
      activeRole: "hegemony" as const,
      subPhase: "missions",
      operatives: {
        ...boosted.operatives,
        op_ins_1: { ...boosted.operatives["op_ins_1"]!, wounds: 3 },
      },
      atrocityOpportunity: {
        active: true,
        triggerRole: "hegemony" as const,
        planetId: "p_05",
        environId: "env_p_05",
        usedThisOpportunity: false,
      },
      units: {
        u_elite: {
          id: "u_elite",
          templateId: "heg_elite",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const afterDevastate = applyGalacticAction(atrocityState, {
      kind: "galactic.declareAtrocity",
      actorRole: "hegemony",
      unitId: "u_elite",
      atrocityKind: "devastate_environ",
      planetId: "p_05",
      environId: "env_p_05",
    }).state;
    assert.equal(afterDevastate.operatives["op_ins_1"]?.wounds, 4);
    assert.equal(afterDevastate.operatives["op_ins_1"]?.lane, "mission_stack");
    assert.equal(afterDevastate.operatives["op_ins_1"]?.environId, "env_p_05");
  });

  it("honors expiresAtPhase when expiring until_next_same_segment stat modifiers", () => {
    const base = createGalacticTestState({
      turn: 2,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });
    const navNextSegSecret = {
      id: "sec_nav_next_seg",
      name: "Route Telemetry",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [
        {
          kind: "modify_stat" as const,
          stat: "navigation" as const,
          delta: 2,
          appliesTo: "owner" as const,
          duration: "until_next_same_segment" as const,
        },
      ],
    };

    let s = executePlanetarySecretEffects(
      { ...base, subPhase: "missions" },
      navNextSegSecret,
      {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_1",
      },
    ).state;
    assert.equal(getEffectiveGalacticOperativeStat(s.operatives["op_ins_1"]!, "navigation"), 5);

    // Advance through Turn 2 PT2/PT3/PT4 and Turn 3 pre-PT1 stages -> enters Turn 3 PT1 at subPhase "start"
    s = finishInsurgentPlayerTurn(s).state;
    s = runHegemonyCheckpoint(s).state;
    s = finishInsurgentPlayerTurn(s).state;
    s = runHegemonyCheckpoint(s).state;
    s = resolveGalacticEventStage({
      ...s,
      galacticEvents: { ...s.galacticEvents, drawPile: [] },
    }).state;
    s = finishResourceAdministrationStage(
      completeResourceAdministration({ ...s, upkeepCompletedThisTurn: true }),
    ).state;
    s = applyGalacticAction(s, { kind: "galactic.revealAssignment" }).state;
    assert.equal(s.turn, 3);
    assert.equal(s.stage, "pt1_insurgent");
    assert.equal(s.subPhase, "start");
    assert.equal(getEffectiveGalacticOperativeStat(s.operatives["op_ins_1"]!, "navigation"), 5);

    // Remains active during Turn 3 movement and search segments
    const mov = advanceGalacticSubPhase(s, "movement").state;
    assert.equal(getEffectiveGalacticOperativeStat(mov.operatives["op_ins_1"]!, "navigation"), 5);
    const search = advanceGalacticSubPhase(mov, "opposing_search_start").state;
    assert.equal(getEffectiveGalacticOperativeStat(search.operatives["op_ins_1"]!, "navigation"), 5);

    // Expires strictly upon entering Turn 3 PT1 "missions" segment
    const missions = advanceGalacticSubPhase(search, "missions").state;
    assert.equal(getEffectiveGalacticOperativeStat(missions.operatives["op_ins_1"]!, "navigation"), 3);

    // Also expires cleanly on direct Orbital Strike resolution once subPhase reaches "missions"
    const authAtSearch = authorizeOrbitalStrikeAttempt(search, {
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
      targetEnvironId: "env_p_05",
    }).state;
    const strikeAtMissions = resolveOrbitalStrikeWithRoll(
      { ...authAtSearch, subPhase: "missions" },
      {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
        attributeUsed: "navigation",
      },
      2,
    );
    assert.equal(strikeAtMissions.detail?.["total"], 5);
    assert.equal(strikeAtMissions.detail?.["outcomeBand"], "partial_suppression");
  });

  it("executes abort_mission/negate_mission authoritatively and honors chosenOperativeIds on limited free_prisoners", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });

    // 1. abort_mission(["J"]) cancels authorized Orbital Strike without storing inert activeEventModifiers
    const strikeAuth = authorizeOrbitalStrikeAttempt(base, {
      actorRole: "insurgent",
      operativeId: "op_ins_1",
      targetPlanetId: "p_05",
      targetEnvironId: "env_p_05",
    }).state;
    const abortJSecret = {
      id: "sec_abort_j",
      name: "Counter-Telemetry",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "abort_mission" as const, targetMissionCodes: ["J" as const] }],
    };
    const afterAbortJ = executePlanetarySecretEffects(strikeAuth, abortJSecret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      actorOperativeId: "op_ins_1",
    }).state;
    assert.equal(afterAbortJ.pendingOrbitalStrike, null);
    assert.equal(afterAbortJ.galacticEvents.activeEventModifiers?.length ?? 0, 0);
    assert.equal(
      validateGalacticAction(afterAbortJ, {
        kind: "galactic.orbitalStrike",
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
        attributeUsed: "navigation",
      }).valid,
      false,
    );
    assert.throws(() =>
      resolveOrbitalStrikeWithRoll(
        afterAbortJ,
        {
          kind: "galactic.orbitalStrike",
          actorRole: "insurgent",
          operativeId: "op_ins_1",
          targetPlanetId: "p_05",
          targetEnvironId: "env_p_05",
          attributeUsed: "navigation",
        },
        6,
      ),
    );

    // 2. abort_mission(["H"]), ["Q"] (Special Quest & Hegemony questioning), and "all_in_group"
    const allMissionsState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_other: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_other",
          planetId: "p_06",
          environId: "env_p_06",
        },
        op_heg_1: {
          ...base.operatives["op_heg_1"]!,
          questioningPrisonerId: "op_ins_prisoner",
        },
      },
      pendingOrbitalStrike: {
        actorRole: "insurgent" as const,
        operativeId: "op_ins_other",
        targetPlanetId: "p_06",
        targetEnvironId: "env_p_06",
      },
      pendingResourceTheft: {
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      },
      pendingSpecialQuest: {
        questId: "quest_1",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
      },
      pendingQuestioningResolution: {
        interrogatorId: "op_heg_1",
        prisonerId: "op_ins_prisoner",
      },
    };
    const afterAbortH = executePlanetarySecretEffects(
      allMissionsState,
      { ...abortJSecret, id: "sec_abort_h", effects: [{ kind: "abort_mission" as const, targetMissionCodes: ["H" as const] }] },
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent", actorOperativeId: "op_ins_1" },
    ).state;
    assert.equal(afterAbortH.pendingResourceTheft, null);
    assert.notEqual(afterAbortH.pendingSpecialQuest, null);
    assert.notEqual(afterAbortH.pendingOrbitalStrike, null);

    const afterAbortQIns = executePlanetarySecretEffects(
      afterAbortH,
      { ...abortJSecret, id: "sec_abort_q_ins", effects: [{ kind: "abort_mission" as const, targetMissionCodes: ["Q" as const] }] },
      { planetId: "p_05", environId: "env_p_05", actorRole: "insurgent", actorOperativeId: "op_ins_1" },
    ).state;
    assert.equal(afterAbortQIns.pendingSpecialQuest, null);
    assert.notEqual(afterAbortQIns.pendingQuestioningResolution, null);

    const afterAbortQHeg = executePlanetarySecretEffects(
      afterAbortQIns,
      { ...abortJSecret, id: "sec_abort_q_heg", effects: [{ kind: "abort_mission" as const, targetMissionCodes: ["Q" as const] }] },
      { planetId: "p_01", environId: "env_p_01", actorRole: "hegemony", actorOperativeId: "op_heg_1" },
    ).state;
    assert.equal(afterAbortQHeg.operatives["op_heg_1"]?.questioningPrisonerId, null);
    assert.equal(afterAbortQHeg.pendingQuestioningResolution, null);

    const afterAbortGroup = executePlanetarySecretEffects(
      allMissionsState,
      { ...abortJSecret, id: "sec_abort_all", effects: [{ kind: "abort_mission" as const, targetMissionCodes: "all_in_group" as const }] },
      {
        planetId: "p_05",
        environId: "env_p_05",
        actorRole: "insurgent",
        missionGroupOperativeIds: ["op_ins_1"],
      },
    ).state;
    assert.equal(afterAbortGroup.pendingResourceTheft, null);
    assert.equal(afterAbortGroup.pendingSpecialQuest, null);
    assert.equal(afterAbortGroup.pendingOrbitalStrike?.operativeId, "op_ins_other");

    // 3. negate_mission cancels active strike, blocks re-authorization in same environ, and clears at end of Player Turn
    const negateJSecret = {
      ...abortJSecret,
      id: "sec_negate_j",
      effects: [{ kind: "negate_mission" as const, codes: ["J" as const], scope: "same_environ" as const }],
    };
    const afterNegate = executePlanetarySecretEffects(strikeAuth, negateJSecret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterNegate.pendingOrbitalStrike, null);
    assert.equal(afterNegate.galacticEvents.activeEventModifiers?.length ?? 0, 0);
    assert.deepEqual(afterNegate.environs["env_p_05"]?.missionPhaseFlags?.negatedMissionCodes, ["J"]);
    assert.throws(() =>
      authorizeOrbitalStrikeAttempt(afterNegate, {
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      }),
    );
    const afterNegateExpired = finishInsurgentPlayerTurn(afterNegate).state;
    assert.equal(afterNegateExpired.environs["env_p_05"]?.missionPhaseFlags, undefined);
    assert.doesNotThrow(() =>
      authorizeOrbitalStrikeAttempt(afterNegateExpired, {
        actorRole: "insurgent",
        operativeId: "op_ins_1",
        targetPlanetId: "p_05",
        targetEnvironId: "env_p_05",
      }),
    );

    // 4. free_prisoners with maxCount < eligible count requires & honors chosenOperativeIds
    const freeOneSecret = {
      id: "sec_free_one",
      name: "Targeted Extraction",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "free_prisoners" as const, maxCount: 1, scope: "environ" as const }],
    };
    const twoPrisonersState = {
      ...base,
      subPhase: "opposing_search_start",
      planetarySecretCatalog: { ...base.planetarySecretCatalog, sec_free_one: freeOneSecret },
      planetarySecrets: {
        p_01: {
          planetId: "p_01",
          secretId: "sec_free_one",
          secretType: "native_ally" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: false,
          rebellionResourceExempt: false,
          oneShot: true,
          consumed: false,
        },
      },
      operatives: {
        ...base.operatives,
        op_ins_p1: {
          ...base.operatives["op_ins_prisoner"]!,
          id: "op_ins_p1",
          detected: false,
          guardedByOperativeId: null,
        },
        op_ins_p2: {
          ...base.operatives["op_ins_prisoner"]!,
          id: "op_ins_p2",
          detected: false,
          guardedByOperativeId: null,
        },
        op_ins_prisoner: {
          ...base.operatives["op_ins_prisoner"]!,
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack" as const,
        },
        op_ins_det_stack: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_det_stack",
          planetId: "p_01",
          environId: "env_p_01",
          lane: "mission_stack" as const,
          detected: true,
        },
      },
    };
    // Missing selection -> decision opens; non-prisoner, wrong count, and duplicates -> rejected
    const pendingFree = revealExpectingChoice(
      twoPrisonersState,
      { kind: "galactic.revealSecret", planetId: "p_01", environId: "env_p_01" },
      { role: "insurgent", choiceKind: "free_prisoners" },
    );
    for (const chosenOperativeIds of [
      ["op_ins_det_stack"],
      ["op_ins_p1", "op_ins_p2"],
      ["op_ins_p2", "op_ins_p2"],
    ]) {
      assert.equal(
        validateGalacticAction(pendingFree, {
          kind: "galactic.revealSecret",
          planetId: "p_01",
          chosenOperativeIds,
        }).valid,
        false,
      );
    }
    // Later-ID prisoner selected -> freed with inherited detection; earlier-ID remains captive
    const freedSelected = applyGalacticAction(twoPrisonersState, {
      kind: "galactic.revealSecret",
      planetId: "p_01",
      environId: "env_p_01",
      chosenOperativeIds: ["op_ins_p2"],
    }).state;
    assert.equal(freedSelected.operatives["op_ins_p2"]?.lane, "mission_stack");
    assert.equal(freedSelected.operatives["op_ins_p2"]?.detected, true);
    assert.equal(freedSelected.operatives["op_ins_p1"]?.lane, "prisoner");
  });

  it("propagates mission-group detection to co-located mission_stack operatives and treats military_stack as detected for targeting", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });

    // 1. Mission-group detection propagates to friendly co-located mission_stack operatives
    const detectGroupSecret = {
      id: "sec_detect_group",
      name: "Sensor Sweep",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "detect_operatives" as const, scope: "mission_group" as const }],
    };
    const contagionState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_a: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_a",
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack" as const,
          detected: false,
        },
        op_ins_b: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_b",
          planetId: "p_05",
          environId: "env_p_05",
          lane: "mission_stack" as const,
          detected: false,
        },
      },
    };
    const afterContagion = executePlanetarySecretEffects(contagionState, detectGroupSecret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      missionGroupOperativeIds: ["op_ins_a"],
    }).state;
    assert.equal(afterContagion.operatives["op_ins_a"]?.detected, true);
    assert.equal(afterContagion.operatives["op_ins_b"]?.detected, true);

    // military_stack operative in missionGroupOperativeIds does NOT spread detection to mission_stack
    const milNoContagionState = {
      ...contagionState,
      operatives: {
        ...contagionState.operatives,
        op_ins_mil: {
          ...base.operatives["op_ins_1"]!,
          id: "op_ins_mil",
          planetId: "p_05",
          environId: "env_p_05",
          lane: "military_stack" as const,
          detected: false,
        },
      },
    };
    const afterMilGroup = executePlanetarySecretEffects(milNoContagionState, detectGroupSecret, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      missionGroupOperativeIds: ["op_ins_mil"],
    }).state;
    assert.equal(afterMilGroup.operatives["op_ins_mil"]?.detected, false);
    assert.equal(afterMilGroup.operatives["op_ins_a"]?.detected, false);
    assert.equal(afterMilGroup.operatives["op_ins_b"]?.detected, false);

    // 2. military_stack operative with detected: false is treated as detected for targeting and conditions
    const milTargetState = {
      ...base,
      operatives: {
        ...base.operatives,
        op_heg_1: {
          ...base.operatives["op_heg_1"]!,
          planetId: "p_05",
          environId: "env_p_05",
          lane: "military_stack" as const,
          detected: false,
          disabled: false,
        },
      },
      planets: {
        ...base.planets,
        p_05: { ...base.planets["p_05"]!, popularSurgeEnvironId: null },
      },
    };
    const milDetectCondEvent = {
      id: "ge_mil_detect_cond",
      name: "Exposed Officer",
      targetPhase: "galactic_event",
      visibility: "public" as const,
      duration: "immediate" as const,
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "detected_enemy_operative_present" as const, scope: "environ" as const },
          then: [
            { kind: "record_popular_surge" as const },
            {
              kind: "disable_enemy_operative" as const,
              targetFilter: { detected: true, samePlanet: false },
              duration: "phase" as const,
              soleCombatantRule: "victor_choice_capture_or_kill" as const,
            },
          ],
        },
      ],
    };
    const afterMilTarget = executeGalacticEventEffects(milTargetState, milDetectCondEvent, {
      planetId: "p_05",
      environId: "env_p_05",
      actorRole: "insurgent",
      designatedTargetOperativeId: "op_heg_1",
    }).state;
    assert.equal(afterMilTarget.planets["p_05"]?.popularSurgeEnvironId, "env_p_05");
    assert.equal(afterMilTarget.operatives["op_heg_1"]?.disabled, true);
    assert.equal(afterMilTarget.operatives["op_heg_1"]?.disabledUntilPhaseEnd, true);
  });

  it("rejects immobile units and over-stacking in emergencyMove and applies popular_surge bonuses during uprising recruitment", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt2_hegemony",
      setupStage: "complete",
    });

    // 1. emergencyMove rejects immobile heg_militia and accepts mobile heg_vet
    const moveBase = {
      ...base,
      activeRole: "hegemony" as const,
      subPhase: "movement",
      strategicAssignments: {
        ...base.strategicAssignments,
        activeCardId: "sa_01", // prov_1, prov_2
      },
      units: {
        u_militia: {
          id: "u_militia",
          templateId: "heg_militia",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_vet_1: {
          id: "u_vet_1",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_vet_2: {
          id: "u_vet_2",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
        u_vet_3: {
          id: "u_vet_3",
          templateId: "heg_vet",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    assert.equal(
      validateGalacticAction(moveBase, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_militia"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_2",
        destinationPlanetId: "p_09",
        destinationEnvironId: "env_p_09",
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(moveBase, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_militia"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_2",
        destinationPlanetId: "p_09",
        destinationEnvironId: "env_p_09",
      }),
    );

    // Empty size-2 destination rejects batch of 3 arriving units
    assert.equal(
      validateGalacticAction(moveBase, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_vet_1", "u_vet_2", "u_vet_3"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_2",
        destinationPlanetId: "p_09",
        destinationEnvironId: "env_p_09",
      }).valid,
      false,
    );

    // Full size-2 destination rejects 1 additional arriving unit
    const fullDestState = {
      ...moveBase,
      units: {
        ...moveBase.units,
        u_dest_1: {
          ...moveBase.units.u_vet_1,
          id: "u_dest_1",
          provinceId: "prov_2",
          planetId: "p_09",
          environId: "env_p_09",
        },
        u_dest_2: {
          ...moveBase.units.u_vet_1,
          id: "u_dest_2",
          provinceId: "prov_2",
          planetId: "p_09",
          environId: "env_p_09",
        },
      },
    };
    assert.equal(
      validateGalacticAction(fullDestState, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_vet_1"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_2",
        destinationPlanetId: "p_09",
        destinationEnvironId: "env_p_09",
      }).valid,
      false,
    );

    // Size-2 destination with 1 occupant accepts 1 arrival
    const oneOccState = {
      ...moveBase,
      units: {
        ...moveBase.units,
        u_dest_1: {
          ...moveBase.units.u_vet_1,
          id: "u_dest_1",
          provinceId: "prov_2",
          planetId: "p_09",
          environId: "env_p_09",
        },
      },
    };
    assert.equal(
      validateGalacticAction(oneOccState, {
        kind: "galactic.emergencyMove",
        unitIds: ["u_vet_1"],
        fromProvinceId: "prov_1",
        toProvinceId: "prov_2",
        destinationPlanetId: "p_09",
        destinationEnvironId: "env_p_09",
      }).valid,
      true,
    );
    const moved = applyGalacticAction(oneOccState, {
      kind: "galactic.emergencyMove",
      unitIds: ["u_vet_1"],
      fromProvinceId: "prov_1",
      toProvinceId: "prov_2",
      destinationPlanetId: "p_09",
      destinationEnvironId: "env_p_09",
    }).state;
    assert.equal(moved.units["u_vet_1"]?.environId, "env_p_09");

    // 2. popular_surge bonus and consumption during uprising recruitment
    const rebBase = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
      insurgentResources: 10,
    });
    const surgeAndRebSecret = {
      id: "sec_surge_and_reb",
      name: "Flashpoint Uprising",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "record_popular_surge" as const }, { kind: "start_rebellion" as const }],
    };
    const onlyRebSecret = {
      ...surgeAndRebSecret,
      id: "sec_only_reb",
      effects: [{ kind: "start_rebellion" as const }],
    };

    // hegemony_controlled p_18 (taxValue 4, size 2): surged -> 2 militia & +8 resources, marker consumed
    const afterSurgeHeg = executePlanetarySecretEffects(rebBase, surgeAndRebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterSurgeHeg.planets["p_18"]?.popularSurgeEnvironId, null);
    assert.equal(afterSurgeHeg.unitPool["ins_militia"], rebBase.unitPool["ins_militia"]! - 2);
    assert.equal(afterSurgeHeg.resources.insurgent, 10 + 8);
    assert.equal(
      Object.values(afterSurgeHeg.units).filter(
        (u) => u.templateId === "ins_militia" && u.status === "on_map" && u.environId === "env_p_18",
      ).length,
      2,
    );

    // Partial capacity (1 existing Insurgent unit in size-2 environ): 1 on_map + 1 withheld
    const partialCapState = {
      ...rebBase,
      units: {
        u_existing_ins: {
          id: "u_existing_ins",
          templateId: "ins_urban_cell",
          role: "insurgent" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const afterPartialSurge = executePlanetarySecretEffects(partialCapState, surgeAndRebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    const spawnedPartial = Object.values(afterPartialSurge.units).filter(
      (u) => u.templateId === "ins_militia",
    );
    assert.equal(spawnedPartial.length, 2);
    assert.equal(spawnedPartial.filter((u) => u.status === "on_map").length, 1);
    assert.equal(
      spawnedPartial.filter((u) => u.status === "withheld" && u.originEnvironId === "env_p_18")
        .length,
      1,
    );

    // rebellion_stopped p_18: without surge -> 0 militia & 0 resources; with surge -> 1 militia & +4 resources, marker consumed
    const stoppedBase = {
      ...rebBase,
      planets: {
        ...rebBase.planets,
        p_18: { ...rebBase.planets["p_18"]!, controlState: "rebellion_stopped" as const },
      },
    };
    const afterStoppedNoSurge = executePlanetarySecretEffects(stoppedBase, onlyRebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterStoppedNoSurge.unitPool["ins_militia"], rebBase.unitPool["ins_militia"]);
    assert.equal(afterStoppedNoSurge.resources.insurgent, 10);

    const afterStoppedWithSurge = executePlanetarySecretEffects(stoppedBase, surgeAndRebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterStoppedWithSurge.planets["p_18"]?.popularSurgeEnvironId, null);
    assert.equal(afterStoppedWithSurge.unitPool["ins_militia"], rebBase.unitPool["ins_militia"]! - 1);
    assert.equal(afterStoppedWithSurge.resources.insurgent, 10 + 4);
  });

  it("places withheld uprising units back into their originating environ when capacity opens at movement entry", () => {
    const base = createGalacticTestState({
      turn: 3,
      stage: "pt1_insurgent",
      setupStage: "complete",
    });
    const fullState = {
      ...base,
      planets: {
        ...base.planets,
        p_18: {
          ...base.planets["p_18"]!,
          controlState: "hegemony_controlled" as const,
          pdbStatus: "down" as const,
          actualController: "neither" as const,
        },
      },
      units: {
        u_ins_1: {
          id: "u_ins_1",
          templateId: "ins_urban_cell",
          role: "insurgent" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
        u_ins_2: {
          id: "u_ins_2",
          templateId: "ins_urban_cell",
          role: "insurgent" as const,
          provinceId: "prov_3",
          planetId: "p_18",
          environId: "env_p_18",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const startRebSecret = {
      id: "sec_withheld_reenter",
      name: "Underground Call",
      secretType: "native_ally" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "start_rebellion" as const }],
    };

    // Full size-2 environ: uprising militia spawns withheld
    const afterReb = executePlanetarySecretEffects(fullState, startRebSecret, {
      planetId: "p_18",
      environId: "env_p_18",
      actorRole: "insurgent",
    }).state;
    const withheldId = Object.keys(afterReb.units).find(
      (id) => afterReb.units[id]!.status === "withheld",
    )!;
    assert.ok(withheldId !== undefined);
    assert.equal(afterReb.units[withheldId]?.originEnvironId, "env_p_18");

    // Still full when entering movement -> stays withheld
    const moveWhileFull = advanceGalacticSubPhase(afterReb, "movement");
    assert.equal(moveWhileFull.state.units[withheldId]?.status, "withheld");
    assert.equal(
      moveWhileFull.beats.some((b) => b.kind === "galactic.withheld_units_placed"),
      false,
    );

    // Eliminate 1 occupant and advance to movement -> withheld unit returns on_map and emits beat
    const freedSlotState: typeof base = {
      ...afterReb,
      units: {
        ...afterReb.units,
        u_ins_1: {
          ...afterReb.units["u_ins_1"]!,
          status: "eliminated" as const,
          provinceId: null,
          planetId: null,
          environId: null,
        },
      },
    };
    const placedViaMove = advanceGalacticSubPhase(freedSlotState, "movement");
    assert.equal(placedViaMove.state.units[withheldId]?.status, "on_map");
    assert.equal(placedViaMove.state.units[withheldId]?.planetId, "p_18");
    assert.equal(placedViaMove.state.units[withheldId]?.environId, "env_p_18");
    assert.equal(
      placedViaMove.beats.some((b) => b.kind === "galactic.withheld_units_placed"),
      true,
    );

    // Also verifies PT3 checkpoint entry places withheld units & recomputes actualController
    const pt2State: typeof base = {
      ...freedSlotState,
      stage: "pt2_hegemony" as const,
      activeRole: "hegemony" as const,
      units: {
        ...freedSlotState.units,
        u_ins_2: {
          ...freedSlotState.units["u_ins_2"]!,
          status: "eliminated" as const,
          provinceId: null,
          planetId: null,
          environId: null,
        },
      },
    };
    const placedViaPt3 = runHegemonyCheckpoint(pt2State);
    assert.equal(placedViaPt3.state.stage, "pt3_insurgent");
    assert.equal(placedViaPt3.state.units[withheldId]?.status, "on_map");
    assert.equal(placedViaPt3.state.units[withheldId]?.environId, "env_p_18");
    assert.equal(
      placedViaPt3.beats.some((b) => b.kind === "galactic.withheld_units_placed"),
      true,
    );

    // With 2 withheld units and 1 free slot, only the canonically first is placed
    const twoWithheldState = {
      ...freedSlotState,
      units: {
        ...freedSlotState.units,
        a_withheld: {
          id: "a_withheld",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: null,
          planetId: null,
          environId: null,
          originEnvironId: "env_p_18",
          status: "withheld" as const,
          revealed: true,
        },
        z_withheld: {
          id: "z_withheld",
          templateId: "ins_militia",
          role: "insurgent" as const,
          provinceId: null,
          planetId: null,
          environId: null,
          originEnvironId: "env_p_18",
          status: "withheld" as const,
          revealed: true,
        },
        [withheldId]: {
          ...freedSlotState.units[withheldId]!,
          status: "eliminated" as const,
        },
      },
    };
    const partialPlaced = advanceGalacticSubPhase(twoWithheldState, "movement").state;
    assert.equal(partialPlaced.units["a_withheld"]?.status, "on_map");
    assert.equal(partialPlaced.units["a_withheld"]?.environId, "env_p_18");
    assert.equal(partialPlaced.units["z_withheld"]?.status, "withheld");
  });

  it("derives unambiguous discovery context and rejects ambiguous or missing context on location-scoped Planetary Secrets", () => {
    const base = {
      ...createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" }),
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
    };
    const trapEnvironSecret = {
      id: "sec_trap_env_wound",
      name: "Perimeter Charge",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: true,
      effects: [
        {
          kind: "wound_operative" as const,
          target: "any_mission_operative_in_environ" as const,
          wounds: 1,
          chooser: "random" as const,
        },
      ],
    };
    const placedTrap = {
      planetId: "p_18",
      secretId: "sec_trap_env_wound",
      secretType: "trap" as const,
      revealed: false,
      inspectedByRoles: [],
      permanentlyRemoved: false,
      removableByArchive: false,
      rebellionResourceExempt: true,
      oneShot: true,
      consumed: false,
    };

    // 1. Exact Codex repro: omitting environId & discovererOperativeId when one Insurgent operative is on p_18
    // authoritatively derives env_p_18 and wounds the operative identically to supplying discovererOperativeId
    const singleOpState = {
      ...base,
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_trap_env_wound: trapEnvironSecret,
      },
      planetarySecrets: { p_18: placedTrap },
      operatives: {
        ...base.operatives,
        op_ins_1: {
          ...base.operatives["op_ins_1"]!,
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 0,
        },
      },
    };
    const omittedReveal = applyGalacticAction(singleOpState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
    }).state;
    const explicitReveal = applyGalacticAction(singleOpState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(omittedReveal.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(explicitReveal.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(omittedReveal.planetarySecrets["p_18"]?.consumed, true);

    // 2. Ambiguous multi-environ case: Insurgent operatives in both environs on p_18 -> rejected when omitted
    const ambiguousEnvState = {
      ...singleOpState,
      planets: {
        ...singleOpState.planets,
        p_18: { ...singleOpState.planets["p_18"]!, environIds: ["env_p_18", "env_p_18_b"] },
      },
      environs: {
        ...singleOpState.environs,
        env_p_18_b: {
          id: "env_p_18_b",
          planetId: "p_18",
          environType: "urban" as const,
          size: 2,
          isHqEligible: false,
          devastated: false,
          suppressed: false,
        },
      },
      operatives: {
        ...singleOpState.operatives,
        op_ins_b: {
          ...singleOpState.operatives["op_ins_1"]!,
          id: "op_ins_b",
          planetId: "p_18",
          environId: "env_p_18_b",
          lane: "mission_stack" as const,
          wounds: 0,
        },
      },
    };
    assert.equal(
      validateGalacticAction(ambiguousEnvState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(ambiguousEnvState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
      }),
    );
    assert.equal(ambiguousEnvState.planetarySecrets["p_18"]?.revealed, false);
    assert.equal(ambiguousEnvState.planetarySecrets["p_18"]?.consumed, false);
    const disambiguated = applyGalacticAction(ambiguousEnvState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_b",
    }).state;
    assert.equal(disambiguated.operatives["op_ins_b"]?.wounds, 1);
    assert.equal(disambiguated.operatives["op_ins_1"]?.wounds, 0);

    // 3. Missing Insurgent operative on p_18 with environ-scoped trap -> rejected rather than silently consumed
    const noOpState = {
      ...singleOpState,
      operatives: {
        ...singleOpState.operatives,
        op_ins_1: {
          ...singleOpState.operatives["op_ins_1"]!,
          planetId: "p_05",
          environId: "env_p_05",
        },
      },
    };
    assert.equal(
      validateGalacticAction(noOpState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
      }).valid,
      false,
    );

    // 4. Ambiguous actor / mission group in the SAME environ -> supplying only environId is rejected
    const trapActorSecret = {
      ...trapEnvironSecret,
      id: "sec_trap_active_actor",
      effects: [
        {
          kind: "wound_operative" as const,
          target: "active_actor" as const,
          wounds: 1,
          chooser: "random" as const,
        },
      ],
    };
    const trapGroupSecret = {
      ...trapEnvironSecret,
      id: "sec_trap_mission_group",
      effects: [
        {
          kind: "wound_operative" as const,
          target: "mission_group" as const,
          wounds: 1,
          chooser: "random" as const,
        },
      ],
    };
    const sameEnvTwoOpsBase = {
      ...singleOpState,
      operatives: {
        ...singleOpState.operatives,
        op_ins_2: {
          ...singleOpState.operatives["op_ins_1"]!,
          id: "op_ins_2",
          planetId: "p_18",
          environId: "env_p_18",
          lane: "mission_stack" as const,
          wounds: 0,
        },
      },
      planetarySecretCatalog: {
        ...singleOpState.planetarySecretCatalog,
        sec_trap_active_actor: trapActorSecret,
        sec_trap_mission_group: trapGroupSecret,
      },
    };
    const actorTrapState = {
      ...sameEnvTwoOpsBase,
      planetarySecrets: {
        p_18: { ...placedTrap, secretId: "sec_trap_active_actor" },
      },
    };
    assert.equal(
      validateGalacticAction(actorTrapState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        environId: "env_p_18",
      }).valid,
      false,
    );
    const actorTrapApplied = applyGalacticAction(actorTrapState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_2",
    }).state;
    assert.equal(actorTrapApplied.operatives["op_ins_2"]?.wounds, 1);
    assert.equal(actorTrapApplied.operatives["op_ins_1"]?.wounds, 0);

    const groupTrapState = {
      ...sameEnvTwoOpsBase,
      planetarySecrets: {
        p_18: { ...placedTrap, secretId: "sec_trap_mission_group" },
      },
    };
    assert.equal(
      validateGalacticAction(groupTrapState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        environId: "env_p_18",
      }).valid,
      false,
    );
    const groupTrapApplied = applyGalacticAction(groupTrapState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(groupTrapApplied.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(groupTrapApplied.operatives["op_ins_2"]?.wounds, 0);
  });

  it("requires authoritative archive authorization before exempting traps, executes acquire_possession/lose_possession, and rejects unsupported effects before consuming secrets", () => {
    const base = {
      ...createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" }),
      activeRole: "insurgent" as const,
      subPhase: "opposing_search_start",
      operatives: {
        ...createGalacticTestState({ turn: 3, stage: "pt1_insurgent", setupStage: "complete" })
          .operatives,
      },
    };
    const opOnP18 = {
      ...base.operatives["op_ins_1"]!,
      planetId: "p_18",
      environId: "env_p_18",
      lane: "mission_stack" as const,
      wounds: 0,
    };

    // 1. Exact Codex repro (5067533052): archive trap exemption requires authoritative authorization
    const trapSecret = {
      id: "sec_archive_wound_trap",
      name: "Vault Detonator",
      secretType: "trap" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: true,
      oneShot: true,
      rebellionResourceExempt: true,
      effects: [
        {
          kind: "wound_operative" as const,
          target: "active_actor" as const,
          wounds: 1,
          chooser: "random" as const,
        },
      ],
    };
    const archiveIntelSecret = {
      id: "sec_archive_key",
      name: "Sector Cipher Archive",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [],
    };
    const nonRemovableTrap = {
      ...trapSecret,
      id: "sec_nonremovable_trap",
      removableByArchive: false,
    };
    const trapBase = {
      ...base,
      operatives: {
        ...base.operatives,
        op_ins_1: opOnP18,
        op_ins_p19: { ...opOnP18, id: "op_ins_p19", planetId: "p_19", environId: "env_p_19" },
      },
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_archive_wound_trap: trapSecret,
        sec_archive_key: archiveIntelSecret,
        sec_nonremovable_trap: nonRemovableTrap,
      },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_archive_wound_trap",
          secretType: "trap" as const,
          revealed: false,
          inspectedByRoles: [],
          permanentlyRemoved: false,
          removableByArchive: true,
          rebellionResourceExempt: true,
          oneShot: true,
          consumed: false,
        },
        p_19: {
          planetId: "p_19",
          secretId: "sec_archive_key",
          secretType: "archive_intel" as const,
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
    // Without authorization, discoverySource: "archive" is rejected without consuming trap or wounding
    assert.equal(
      validateGalacticAction(trapBase, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        discovererOperativeId: "op_ins_1",
        discoverySource: "archive",
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(trapBase, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        discovererOperativeId: "op_ins_1",
        discoverySource: "archive",
      }),
    );
    assert.equal(trapBase.operatives["op_ins_1"]?.wounds, 0);
    assert.equal(trapBase.planetarySecrets["p_18"]?.consumed, false);

    // Ordinary opposing_search applies the trap wound
    const normalTrap = applyGalacticAction(trapBase, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
      discoverySource: "opposing_search",
    }).state;
    assert.equal(normalTrap.operatives["op_ins_1"]?.wounds, 1);

    // Authorizing via revealed archive_intel permits archive discovery to bypass trap & queue removal
    const afterArchiveIntel = applyGalacticAction(trapBase, {
      kind: "galactic.revealSecret",
      planetId: "p_19",
    }).state;
    assert.equal(afterArchiveIntel.archiveDiscoveryAuthorized, true);
    const viaArchiveIntel = applyGalacticAction(afterArchiveIntel, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
      discoverySource: "archive",
    }).state;
    assert.equal(viaArchiveIntel.operatives["op_ins_1"]?.wounds, 0);
    assert.equal(viaArchiveIntel.pendingArchiveTrapPlanetId, "p_18");

    // Per-planet authorizeArchiveDiscovery authorizes p_18 and is consumed on archive discovery
    const viaAuthorizedPlanet = applyGalacticAction(authorizeArchiveDiscovery(trapBase, "p_18").state, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
      discoverySource: "archive",
    }).state;
    assert.equal(viaAuthorizedPlanet.operatives["op_ins_1"]?.wounds, 0);
    assert.equal(viaAuthorizedPlanet.pendingArchiveTrapPlanetId, "p_18");
    assert.equal(viaAuthorizedPlanet.authorizedArchiveDiscoveryPlanetIds?.includes("p_18") ?? false, false);

    // A trap with removableByArchive: false still applies its wound even when archive discovery is authorized
    const nonRemovableState = {
      ...authorizeArchiveDiscovery(trapBase, "p_18").state,
      planetarySecrets: {
        ...trapBase.planetarySecrets,
        p_18: {
          ...trapBase.planetarySecrets["p_18"]!,
          secretId: "sec_nonremovable_trap",
          removableByArchive: false,
        },
      },
    };
    const nonRemovableAfter = applyGalacticAction(nonRemovableState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
      discoverySource: "archive",
    }).state;
    assert.equal(nonRemovableAfter.operatives["op_ins_1"]?.wounds, 1);
    assert.equal(nonRemovableAfter.pendingArchiveTrapPlanetId, null);

    // 2. Exact Codex repro (5067533055): acquire_possession, lose_possession, ownership sync & unsupported effect rejection
    const acquireSecret = {
      id: "sec_cache_acquire",
      name: "Smuggler Armory",
      secretType: "cache" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "acquire_possession" as const, count: 1 }],
    };
    const acquireCondSecret = {
      ...acquireSecret,
      id: "sec_cond_deck",
      effects: [
        {
          kind: "conditional" as const,
          when: { kind: "possession_deck_nonempty" as const },
          then: [{ kind: "acquire_possession" as const, count: 1 }],
        },
      ],
    };
    const loseSecret = {
      ...acquireSecret,
      id: "sec_lose_pos",
      effects: [
        {
          kind: "lose_possession" as const,
          target: "mission_group" as const,
          count: 1,
          chooser: "phasing" as const,
          disposal: "return_to_deck" as const,
        },
      ],
    };
    const unsupportedSecret = {
      ...acquireSecret,
      id: "sec_unsupported_search",
      effects: [
        {
          kind: "trigger_search" as const,
          onlyUnsearchedGroup: false,
          allowTwoSearches: false,
        },
      ],
    };
    const posBase = {
      ...base,
      operatives: { ...base.operatives, op_ins_1: opOnP18 },
      planetarySecretCatalog: {
        ...base.planetarySecretCatalog,
        sec_cache_acquire: acquireSecret,
        sec_cond_deck: acquireCondSecret,
        sec_lose_pos: loseSecret,
        sec_unsupported_search: unsupportedSecret,
      },
      planetarySecrets: {
        p_18: {
          planetId: "p_18",
          secretId: "sec_cache_acquire",
          secretType: "cache" as const,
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
    // With initialized possessions deck: grants 1 possession to op_ins_1, consumes secret, 0 inert modifiers
    const acquired = applyGalacticAction(posBase, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    const ownedAfterAcquire = Object.values(acquired.possessions!).filter((p) => p.zone === "owned");
    const deckAfterAcquire = Object.values(acquired.possessions!).filter((p) => p.zone === "deck");
    assert.equal(ownedAfterAcquire.length, 1);
    assert.equal(ownedAfterAcquire[0]?.ownerOperativeId, "op_ins_1");
    assert.equal(deckAfterAcquire.length, 2);
    assert.equal(acquired.planetarySecrets["p_18"]?.consumed, true);
    assert.equal(acquired.galacticEvents.activeEventModifiers?.length ?? 0, 0);

    // Without initialized possessions inventory: rejected before consuming the secret
    const { possessions: _omitPossessions, ...noInventoryState } = posBase;
    assert.equal(
      validateGalacticAction(noInventoryState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        discovererOperativeId: "op_ins_1",
      }).valid,
      false,
    );
    assert.throws(() =>
      applyGalacticAction(noInventoryState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        discovererOperativeId: "op_ins_1",
      }),
    );
    assert.equal(noInventoryState.planetarySecrets["p_18"]?.revealed, false);
    assert.equal(noInventoryState.planetarySecrets["p_18"]?.consumed, false);

    // possession_deck_nonempty reflects actual deck contents (true with deck items, false when empty)
    const condNonEmptyState = {
      ...posBase,
      planetarySecrets: {
        p_18: { ...posBase.planetarySecrets["p_18"]!, secretId: "sec_cond_deck" },
      },
    };
    const afterCondNonEmpty = applyGalacticAction(condNonEmptyState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(
      Object.values(afterCondNonEmpty.possessions!).filter((p) => p.zone === "owned").length,
      1,
    );
    const emptyDeckState = {
      ...condNonEmptyState,
      possessions: {
        pos_01: { id: "pos_01", zone: "removed" as const, ownerOperativeId: null },
      },
    };
    const afterCondEmpty = applyGalacticAction(emptyDeckState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
    }).state;
    assert.equal(
      Object.values(afterCondEmpty.possessions!).filter((p) => p.zone === "owned").length,
      0,
    );

    // lose_possession returns owned possession to deck
    const acquiredId = ownedAfterAcquire[0]!.id;
    const loseState = {
      ...acquired,
      planetarySecrets: {
        p_18: {
          ...posBase.planetarySecrets["p_18"]!,
          secretId: "sec_lose_pos",
          revealed: false,
          consumed: false,
        },
      },
    };
    const afterLose = applyGalacticAction(loseState, {
      kind: "galactic.revealSecret",
      planetId: "p_18",
      discovererOperativeId: "op_ins_1",
      chosenPossessionIds: [acquiredId],
    }).state;
    assert.equal(afterLose.possessions![acquiredId]?.zone, "deck");
    assert.equal(afterLose.possessions![acquiredId]?.ownerOperativeId, null);

    // Eliminating an operative returns its owned possessions back to the deck
    const killSecret = {
      ...acquireSecret,
      id: "sec_kill_owner",
      effects: [
        {
          kind: "kill_operatives" as const,
          scope: "mission_group" as const,
          count: 1,
          chooser: "random" as const,
        },
      ],
    };
    const afterKill = executePlanetarySecretEffects(acquired, killSecret, {
      planetId: "p_18",
      actorRole: "insurgent",
      actorOperativeId: "op_ins_1",
    }).state;
    assert.equal(afterKill.operatives["op_ins_1"]?.lane, "eliminated");
    assert.equal(afterKill.possessions![acquiredId]?.zone, "deck");
    assert.equal(afterKill.possessions![acquiredId]?.ownerOperativeId, null);

    // Unsupported effect kind is rejected BEFORE consuming the secret and stores 0 inert modifiers
    const unsupportedState = {
      ...posBase,
      planetarySecrets: {
        p_18: {
          ...posBase.planetarySecrets["p_18"]!,
          secretId: "sec_unsupported_search",
        },
      },
    };
    assert.equal(
      validateGalacticAction(unsupportedState, {
        kind: "galactic.revealSecret",
        planetId: "p_18",
        discovererOperativeId: "op_ins_1",
      }).valid,
      false,
    );
    assert.throws(() =>
      executePlanetarySecretEffects(unsupportedState, unsupportedSecret, {
        planetId: "p_18",
        actorRole: "insurgent",
        actorOperativeId: "op_ins_1",
      }),
    );
    assert.equal(unsupportedState.planetarySecrets["p_18"]?.revealed, false);
    assert.equal(unsupportedState.planetarySecrets["p_18"]?.consumed, false);
    assert.equal(unsupportedState.galacticEvents.activeEventModifiers?.length ?? 0, 0);
  });

  it("restricts atrocity declarations to active Player Turn mission windows and clears stale opportunities on transitions", () => {
    const base = {
      ...createGalacticTestState({ turn: 4, stage: "pt4_hegemony", setupStage: "complete" }),
      activeRole: "hegemony" as const,
      subPhase: "missions",
      atrocityOpportunity: {
        active: true,
        triggerRole: "hegemony" as const,
        planetId: "p_05",
        environId: "env_p_05",
        usedThisOpportunity: false,
      },
      units: {
        u_elite: {
          id: "u_elite",
          templateId: "heg_elite",
          role: "hegemony" as const,
          provinceId: "prov_1",
          planetId: "p_05",
          environId: "env_p_05",
          status: "on_map" as const,
          revealed: true,
        },
      },
    };
    const atrocityAction = {
      kind: "galactic.declareAtrocity" as const,
      actorRole: "hegemony" as const,
      unitId: "u_elite",
      atrocityKind: "devastate_environ" as const,
      planetId: "p_05",
      environId: "env_p_05",
    };

    // Valid during active Player Turn mission windows ("missions" and "mission")
    assert.equal(validateGalacticAction(base, atrocityAction).valid, true);
    assert.equal(validateGalacticAction({ ...base, subPhase: "mission" }, atrocityAction).valid, true);

    // Rejected outside mission sub-phase or outside a Player Turn even if opportunity is active
    assert.equal(validateGalacticAction({ ...base, subPhase: "movement" }, atrocityAction).valid, false);
    assert.equal(validateGalacticAction({ ...base, subPhase: "start" }, atrocityAction).valid, false);
    assert.equal(
      validateGalacticAction(
        { ...base, stage: "resource_administration" as const, subPhase: "missions" },
        atrocityAction,
      ).valid,
      false,
    );

    // Exact Codex repro (5067598271): carrying an unused opportunity across checkpoint & event stage clears it
    const afterCheckpoint = runHegemonyCheckpoint(base).state;
    assert.equal(afterCheckpoint.atrocityOpportunity.active, false);
    const nextAdmin = resolveGalacticEventStage(afterCheckpoint).state;
    assert.equal(nextAdmin.stage, "resource_administration");
    assert.equal(nextAdmin.atrocityOpportunity.active, false);
    assert.equal(validateGalacticAction(nextAdmin, atrocityAction).valid, false);

    // Advancing out of "missions" to another sub-phase clears an unused opportunity
    const afterLeavingMissions = advanceGalacticSubPhase(base, "combat").state;
    assert.equal(afterLeavingMissions.atrocityOpportunity.active, false);
    assert.equal(validateGalacticAction(afterLeavingMissions, atrocityAction).valid, false);
  });

  it("awards intelligence-objective VP only on first achievement per role", () => {
    const base = {
      ...createGalacticTestState({ turn: 20, stage: "pt1_insurgent", setupStage: "complete" }),
      victoryConditionAst: {
        instantPredicates: [],
        endOfGameScoring: {
          id: "turn_deadline_intel",
          turnDeadline: 20,
          evaluationWindow: "end_of_game_turn" as const,
          deadlineScoreThreshold: { role: "insurgent" as const, minScore: 2 },
          tieBreaker: "hegemony" as const,
          schedules: [
            {
              scoringRole: "insurgent" as const,
              metric: "intel_mission_vp_capped" as const,
              subject: { kind: "role" as const, role: "insurgent" as const },
              weight: 1,
              cap: 2,
            },
          ],
        },
        terminalPrecedence: ["turn_deadline_intel"],
      },
    };

    const intelSecretA = {
      id: "sec_intel_a",
      name: "Intel Dossier A",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "set_intel_objective" as const }],
    };
    const intelSecretB = {
      id: "sec_intel_b",
      name: "Intel Dossier B",
      secretType: "archive_intel" as const,
      revealTiming: "insurgent_opposing_search_start" as const,
      privateToDiscoverer: false,
      removableByArchive: false,
      oneShot: true,
      rebellionResourceExempt: false,
      effects: [{ kind: "set_intel_objective" as const }],
    };

    // 1. Insurgent achieves set_intel_objective twice across two separate secrets -> still 1 VP
    const afterIns1 = executePlanetarySecretEffects(base, intelSecretA, {
      planetId: "p_05",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterIns1.intelObjectiveAchievedByRole?.insurgent, true);
    assert.equal(afterIns1.intelMissionVpByRole.insurgent, 1);

    const afterIns2 = executePlanetarySecretEffects(afterIns1, intelSecretB, {
      planetId: "p_09",
      actorRole: "insurgent",
    }).state;
    assert.equal(afterIns2.intelObjectiveAchievedByRole?.insurgent, true);
    assert.equal(afterIns2.intelMissionVpByRole.insurgent, 1);
    assert.equal(afterIns2.intelMissionVpByRole.hegemony, 0);

    // 2. Deadline schedule using intel_mission_vp_capped (cap: 2, minScore: 2) still goes to hegemony
    const deadlineOutcome = evaluateGalacticVictory(afterIns2, "end_of_game_turn");
    assert.ok(deadlineOutcome !== null);
    assert.equal(deadlineOutcome.winner, "hegemony");
    assert.equal(deadlineOutcome.insurgentTerritorialVp, 1);

    // 3. Hegemony independently earns its own 1 VP once without affecting Insurgent
    const afterHeg1 = executePlanetarySecretEffects(afterIns2, intelSecretA, {
      planetId: "p_05",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterHeg1.intelObjectiveAchievedByRole?.hegemony, true);
    assert.equal(afterHeg1.intelMissionVpByRole.hegemony, 1);
    assert.equal(afterHeg1.intelMissionVpByRole.insurgent, 1);

    const afterHeg2 = executePlanetarySecretEffects(afterHeg1, intelSecretB, {
      planetId: "p_09",
      actorRole: "hegemony",
    }).state;
    assert.equal(afterHeg2.intelObjectiveAchievedByRole?.hegemony, true);
    assert.equal(afterHeg2.intelMissionVpByRole.hegemony, 1);
    assert.equal(afterHeg2.intelMissionVpByRole.insurgent, 1);
  });
});
