import assert from "node:assert/strict";
import test from "node:test";
import type { CampaignPack, SovereignDef, UnitTemplateDef } from "../../../engine/core/campaign.js";
import type { ObservedState, PublicCatalog } from "../../../engine/core/client.js";
import type { RulesetConfig } from "../../../engine/core/config.js";
import type { LossAllocationFrame, MilitaryCombatFrame } from "../../../engine/core/frames.js";
import type { GameState, UnitState } from "../../../engine/core/state.js";
import {
  lossAllocationFrameHandler,
  militaryCombatFrameHandler,
  militaryProfileProvider,
  validateRoleSelection,
} from "../../../engine/rules/military/index.js";
import { createRulesQuerySet } from "../../../engine/rules/queries/index.js";
import {
  previewDeterminedAssault,
  previewRakingFire,
  previewSpaceCombat,
} from "../../../engine/rules/queries/province-queries.js";
import { getReferenceTables } from "../../../engine/rules/queries/reference-tables.js";
import { createWs3aTestHarness } from "../politics/test-fixture.js";

function makeProvinceHarness(options?: {
  readonly seed?: number;
  readonly variantFlags?: Partial<RulesetConfig["variantFlags"]>;
  readonly tableOverrides?: RulesetConfig["tableOverrides"];
  readonly extraUnits?: readonly UnitTemplateDef[];
  readonly extraSovereigns?: readonly SovereignDef[];
}) {
  const base = createWs3aTestHarness("scn_test_early", options?.seed ?? 42);
  const specialEnvDef = {
    id: "env_01_special",
    name: "Special Sector",
    environType: "subterranean" as const,
    actionSection: "special" as const,
    size: 4,
    resourceRating: 2,
    coupRating: 1,
    creatureId: null,
    speciesTags: [],
  };

  const specialistTpl: UnitTemplateDef = {
    id: "tpl_heg_specialist",
    name: "Ambush Hunters",
    role: "hegemony",
    category: "patrol",
    unitClass: "specialist_ambush",
    environCombat: 1,
    spaceCombat: 1,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 10,
    availableTiers: ["star_system", "province"],
  };
  const eliteTpl: UnitTemplateDef = {
    id: "tpl_heg_elite",
    name: "Elite Vanguard",
    role: "hegemony",
    category: "elite",
    unitClass: "elite",
    environCombat: 5,
    spaceCombat: 4,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 9,
    availableTiers: ["star_system", "province"],
  };
  const orbitalOnlyTpl: UnitTemplateDef = {
    id: "tpl_ins_orbital_only",
    name: "Orbital Cruiser",
    role: "insurgent",
    category: "space",
    unitClass: "space",
    environCombat: 0,
    spaceCombat: 3,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 5,
    availableTiers: ["province"],
  };
  const heavyInsTpl: UnitTemplateDef = {
    id: "tpl_ins_heavy",
    name: "Heavy Detachment",
    role: "insurgent",
    category: "insurgent_mobile",
    unitClass: "detachment",
    environCombat: 4,
    spaceCombat: 3,
    mobile: true,
    hiddenStrength: true,
    environAffinity: "urban",
    forcePointCost: 7,
    availableTiers: ["star_system", "province"],
  };
  const heavyHegTpl: UnitTemplateDef = {
    id: "tpl_heg_heavy",
    name: "Line Division",
    role: "hegemony",
    category: "line",
    unitClass: "ground",
    environCombat: 3,
    spaceCombat: 2,
    mobile: true,
    hiddenStrength: true,
    forcePointCost: 5,
    availableTiers: ["star_system", "province"],
  };

  const sovIns: SovereignDef = {
    id: "sov_ins_1",
    name: "Archon Vey",
    provinceId: "prov_01",
    homePlanetId: "planet_01",
    homeEnvironId: "env_01_urban",
    groundLeadership: 2,
    spaceLeadership: 1,
    combat: 3,
    endurance: 4,
    sovereignConfig: {
      activationThreshold: 1,
      alignmentEligibility: ["insurgent"],
    },
  };
  const sovHeg: SovereignDef = {
    id: "sov_heg_1",
    name: "Viceroy Kael",
    provinceId: "prov_01",
    homePlanetId: "planet_01",
    homeEnvironId: "env_01_urban",
    groundLeadership: 3,
    spaceLeadership: 2,
    combat: 4,
    endurance: 5,
    sovereignConfig: {
      activationThreshold: 1,
      alignmentEligibility: ["hegemony"],
    },
  };

  const campaign: CampaignPack = {
    ...base.campaign,
    galaxy: {
      ...base.campaign.galaxy,
      systems: base.campaign.galaxy.systems.map((sys) => ({
        ...sys,
        planets: sys.planets.map((p) =>
          p.id === "planet_01"
            ? { ...p, environs: [...p.environs, specialEnvDef] }
            : p,
        ),
      })),
    },
    units: [
      ...base.campaign.units,
      specialistTpl,
      eliteTpl,
      orbitalOnlyTpl,
      heavyInsTpl,
      heavyHegTpl,
      ...(options?.extraUnits ?? []),
    ],
    characters: [
      ...base.campaign.characters,
      {
        id: "op_ins_royal",
        name: "Royal Commander",
        role: "insurgent",
        combat: 2,
        endurance: 4,
        intelligence: 2,
        leadership: 2,
        groundLeadership: 2,
        diplomacy: 2,
        navigation: 1,
        homePlanetIds: ["planet_01"],
        royalHomePlanetIds: ["planet_01"],
      },
      {
        id: "op_heg_leader",
        name: "Hegemony Commander",
        role: "hegemony",
        combat: 2,
        endurance: 4,
        intelligence: 2,
        leadership: 1,
        groundLeadership: 1,
        diplomacy: 1,
        navigation: 1,
      },
    ],
    sovereigns: [sovIns, sovHeg, ...(options?.extraSovereigns ?? [])],
  };

  const config: RulesetConfig = {
    ...base.services.context.ruleset.config,
    tier: "province",
    variantFlags: {
      ...base.services.context.ruleset.config.variantFlags,
      ...(options?.variantFlags ?? {}),
    },
    ...(options?.tableOverrides !== undefined ? { tableOverrides: options.tableOverrides } : {}),
  };

  const services = {
    ...base.services,
    context: {
      ...base.services.context,
      campaign,
      ruleset: {
        ...base.services.context.ruleset,
        config,
      },
    },
  };

  const board = base.state.board!;
  const state: GameState = {
    ...base.state,
    board: {
      ...board,
      planets: {
        ...board.planets,
        planet_01: {
          ...board.planets["planet_01"]!,
          environIds: [...board.planets["planet_01"]!.environIds, "env_01_special"],
        },
      },
      environs: {
        ...board.environs,
        env_01_special: {
          ...board.environs["env_01_urban"]!,
          id: "env_01_special",
          planetId: "planet_01",
          hasInsurgentCamp: false,
          campUsableTurn: null,
        },
      },
      province: {
        clock: {
          gameTurn: 1,
          strategicStage: "player_turn",
          playerTurnOrdinal: 1,
          turnSlot: 1,
          activeRole: "insurgent",
          phase: "environ_military_combat",
          segment: "environ_military_combat",
          interruptStack: [],
        },
        sovereigns: {},
      },
    },
  };

  return { state, services, campaign, config };
}

function makeUnit(
  id: string,
  templateId: string,
  role: "insurgent" | "hegemony",
  environId: string,
  revealed = false,
  creationOrdinal = 1,
): UnitState {
  return {
    id,
    templateId,
    role,
    status: "on_map",
    environId,
    revealed,
    movedThisSegment: false,
    reactedThisSegment: false,
    originEnvironId: environId,
    creationOrdinal,
  };
}

function makeCombatFrame(
  environId: string,
  phasingRole: "insurgent" | "hegemony" = "insurgent",
  stage: MilitaryCombatFrame["declarationStage"] = "phasing_declare",
  overrides?: Partial<MilitaryCombatFrame>,
): MilitaryCombatFrame {
  return {
    kind: "military_combat",
    frameId: "mc_test_1",
    phasingRole,
    remainingEnvironIds: stage === "select_environ" ? [environId] : [],
    currentEnvironId: stage === "select_environ" ? null : environId,
    declarationStage: stage,
    attackerRole: null,
    attackerLeaderId: null,
    defenderLeaderId: null,
    revealGrantIds: [],
    frozenInputs: null,
    rolledLosses: null,
    ...overrides,
  };
}

test("Seg 6 (a): specialist_ambush attack bar, positivity gate, mixed-stack 0 strength, loss-soak exclusion & auto-wipeout", () => {
  const { state, services, campaign } = makeProvinceHarness();
  const board = state.board!;

  // 1) Specialist-only Hegemony vs Ordinary Insurgent: Hegemony cannot attack, Insurgent can attack lone specialist (strength 1)
  const specOnlyState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_heg_spec: makeUnit("u_heg_spec", "tpl_heg_specialist", "hegemony", "env_01_urban", false, 1),
        u_ins_ord: makeUnit("u_ins_ord", "tpl_ins_heavy", "insurgent", "env_01_urban", true, 2),
      },
    },
  };

  // Hegemony as phasing trying to attack -> auto-skips phasing_declare to non_phasing_declare
  const fHeg = makeCombatFrame("env_01_urban", "hegemony", "phasing_declare");
  const skipStep = militaryCombatFrameHandler(specOnlyState, fHeg, services, { kind: "enter" });
  assert.equal(skipStep.step.kind, "continue");
  if (skipStep.step.kind === "continue") {
    assert.equal((skipStep.step.frame as MilitaryCombatFrame).declarationStage, "non_phasing_declare");
  }
  // Explicitly submitting attack: true for specialist-only side faults
  const illegalAtk = militaryCombatFrameHandler(specOnlyState, fHeg, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "combat.declare", payload: { attack: true } },
  });
  assert.equal(illegalAtk.step.kind, "fault");

  // Profile provider rejects specialist-only attacker, admits Insurgent attacking lone specialist (str 4 vs 1)
  const badProf = militaryProfileProvider(
    specOnlyState,
    { environId: "env_01_urban", attackerRole: "hegemony" },
    services.context,
  );
  assert.equal(badProf["valid"], false);
  const okProf = militaryProfileProvider(
    specOnlyState,
    { environId: "env_01_urban", attackerRole: "insurgent" },
    services.context,
  );
  assert.equal(okProf["valid"], true);
  assert.equal(okProf["attackerStrength"], 4);
  assert.equal(okProf["defenderStrength"], 1);

  // 2) Ground-combat positivity gate: orbital-only 0-environCombat unit cannot participate
  const zeroStrState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ins_zero: makeUnit("u_ins_zero", "tpl_ins_orbital_only", "insurgent", "env_01_urban", true, 1),
        u_heg_ord: makeUnit("u_heg_ord", "tpl_heg_heavy", "hegemony", "env_01_urban", true, 2),
      },
    },
  };
  const selectZero = militaryCombatFrameHandler(
    zeroStrState,
    makeCombatFrame("env_01_urban", "insurgent", "select_environ"),
    services,
    { kind: "enter" },
  );
  assert.equal(selectZero.step.kind, "complete");

  // 3) Mixed stack (3-str ordinary + 1-str specialist) => strength 3 (NOT 4), specialist excluded from voluntary soak,
  //    and auto-eliminated in the SAME transaction when ordinary unit is wiped out!
  const mixedState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_heg_ord: makeUnit("u_heg_ord", "tpl_heg_heavy", "hegemony", "env_01_urban", false, 1),
        u_heg_spec: makeUnit("u_heg_spec", "tpl_heg_specialist", "hegemony", "env_01_urban", false, 2),
        u_ins_ord: makeUnit("u_ins_ord", "tpl_ins_heavy", "insurgent", "env_01_urban", true, 3),
      },
    },
  };
  const mixedProf = militaryProfileProvider(
    mixedState,
    { environId: "env_01_urban", attackerRole: "insurgent" },
    services.context,
  );
  assert.equal(mixedProf["defenderStrength"], 3); // specialist contributes 0 in mixed stack

  // validateRoleSelection rejects specialist soak in mixed stack
  const badSoak = validateRoleSelection(
    mixedState,
    campaign,
    "military_combat",
    ["u_heg_ord", "u_heg_spec"],
    1,
    1,
    ["u_heg_spec"],
  );
  assert.equal(badSoak.valid, false);

  // LossAllocationFrame eliminates ordinary unit (str 3) and auto-eliminates co-located specialist in same tx!
  const lossFrame: LossAllocationFrame = {
    kind: "loss_allocation",
    frameId: "loss_mixed_1",
    context: "military_combat",
    environId: "env_01_urban",
    eligibleUnitSnapshot: { insurgent: ["u_ins_ord"], hegemony: ["u_heg_ord"] },
    lossCeiling: { insurgent: 0, hegemony: 3 },
    maxFeasibleRemoval: { insurgent: 0, hegemony: 3 },
    simultaneousSelections: {},
    applied: false,
  };
  const lossApplied = lossAllocationFrameHandler(mixedState, lossFrame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "loss.allocate", payload: { unitIds: ["u_heg_ord"] } },
  });
  assert.equal(lossApplied.step.kind, "complete");
  assert.equal(lossApplied.state.board!.units["u_heg_ord"]!.status, "eliminated");
  assert.equal(lossApplied.state.board!.units["u_heg_spec"]!.status, "eliminated");
  if (lossApplied.step.kind === "complete") {
    const elim = lossApplied.step.result.payload["eliminatedByRole"] as Record<string, string[]>;
    assert.deepEqual(elim["hegemony"], ["u_heg_ord", "u_heg_spec"]);
  }
});

test("Seg 6 (b): hegemonyHasElite cancels special-Environ Insurgent shift across profiles, host, and concealed preview", () => {
  const { state, services, campaign, config } = makeProvinceHarness();
  const board = state.board!;

  const withEliteState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ins: makeUnit("u_ins", "tpl_ins_heavy", "insurgent", "env_01_special", true, 1), // 4 str
        u_heg_elite: makeUnit("u_heg_elite", "tpl_heg_elite", "hegemony", "env_01_special", true, 2), // 5 str elite
      },
    },
  };
  // 4 vs 5 => base 1-2 (col 4). Special environ without leader normally shifts +1 to 1-1 (col 5),
  // but Hegemony elite cancels the special-environ shift => stays 1-2 (col 4)!
  const profElite = militaryProfileProvider(
    withEliteState,
    { environId: "env_01_special", attackerRole: "insurgent" },
    services.context,
  );
  assert.equal((profElite["profile"] as { finalColumnKey: string }).finalColumnKey, "1-2");

  // Without elite (two 3-str line units = 6 vs 4 -> base 1-2, shifts +1 to 1-1!)
  const noEliteState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ins: makeUnit("u_ins", "tpl_ins_heavy", "insurgent", "env_01_special", true, 1), // 4
        u_heg_1: makeUnit("u_heg_1", "tpl_heg_heavy", "hegemony", "env_01_special", true, 2), // 3
        u_heg_2: makeUnit("u_heg_2", "tpl_heg_heavy", "hegemony", "env_01_special", true, 3), // 3
      },
    },
  };
  const profNoElite = militaryProfileProvider(
    noEliteState,
    { environId: "env_01_special", attackerRole: "insurgent" },
    services.context,
  );
  assert.equal((profNoElite["profile"] as { finalColumnKey: string }).finalColumnKey, "1-1");

  // previewMilitaryCombat also cancels special-Environ shift with revealed elite and bounds concealed elite!
  const queries = createRulesQuerySet();
  const catalog: PublicCatalog = {
    manifest: campaign.manifest,
    scenarioId: "scn_test_early",
    scenarioName: "Test",
    turnLimit: 10,
    ruleset: config,
    systems: campaign.galaxy.systems,
    speciesProfiles: [],
    creatures: [],
    factions: campaign.factions.factions,
    characters: campaign.characters,
    units: campaign.units,
    missions: campaign.missions,
    possessions: campaign.possessions.possessions,
    transports: campaign.possessions.transports,
    victorySchedule: campaign.scenarios[0]!.victorySchedule,
    sovereigns: campaign.sovereigns ?? [],
  };
  const revealedView: ObservedState = {
    viewerRole: "insurgent",
    campaignId: campaign.manifest.id,
    scenarioId: "scn_test_early",
    revision: 1,
    turn: 1,
    phase: "environ_military_combat",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    planets: [
      {
        id: "planet_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01_special",
            planetId: "planet_01",
            military: [
              { kind: "revealed_unit", unitId: "u_ins", templateId: "tpl_ins_heavy", role: "insurgent", environCombat: 4, mobile: true },
              { kind: "revealed_unit", unitId: "u_heg_elite", templateId: "tpl_heg_elite", role: "hegemony", environCombat: 5, mobile: true },
            ],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
  };
  const prevElite = queries.previewMilitaryCombat(revealedView, catalog, {
    environId: "env_01_special",
    attackerRole: "insurgent",
  });
  assert.equal(prevElite.kind, "exact");
  if (prevElite.kind === "exact") {
    assert.equal(prevElite.value.breakdown.finalColumnOrTarget, "1-2");
  }
});

test("Seg 6 (c, d, e, f, g): sovereign leader, BigInt leadership + Royalty, Determined Assault (-2, 2x/4x/6x), two independent dice, non-mutating reveal grants, and sovereign + VAR-EO-03 squad", () => {
  const { state, services } = makeProvinceHarness({
    seed: 109,
    variantFlags: {
      largeBattleCasualtyScaling: true,
      unitDependentSquadGeneration: true,
    },
    tableOverrides: {
      militaryCrt: {
        // Make die 1..6 distinguishable for two-die test on col 1-2 (index 4) & 1-1 (index 5)
        "1-2:1": "5/0",
        "1-2:2": "4/1",
        "1-2:3": "3/2",
        "1-2:4": "2/3",
        "1-2:5": "1/4",
        "1-2:6": "0/5",
      },
    },
  });
  const board = state.board!;

  // Set up: Insurgent has 4x heavy (16 str, all >= 3 => DA eligible) + summoned sovereign sov_ins_1 (groundLeadership 2)
  //         Hegemony has 2x elite (10 str) + op_heg_leader (groundLeadership 1 + active mod +1 = 2)
  //         Total strength = 26 (>= 20 => VAR-EO-02 2x; with DA => 4x!)
  const combatState: GameState = {
    ...state,
    board: {
      ...board,
      units: {
        u_ins_1: makeUnit("u_ins_1", "tpl_ins_heavy", "insurgent", "env_01_urban", false, 1),
        u_ins_2: makeUnit("u_ins_2", "tpl_ins_heavy", "insurgent", "env_01_urban", false, 2),
        u_ins_3: makeUnit("u_ins_3", "tpl_ins_heavy", "insurgent", "env_01_urban", false, 3),
        u_ins_4: makeUnit("u_ins_4", "tpl_ins_heavy", "insurgent", "env_01_urban", false, 4),
        u_heg_1: makeUnit("u_heg_1", "tpl_heg_elite", "hegemony", "env_01_urban", false, 5),
        u_heg_2: makeUnit("u_heg_2", "tpl_heg_elite", "hegemony", "env_01_urban", false, 6),
      },
      operatives: {
        ...board.operatives,
        op_heg_leader: {
          ...Object.values(board.operatives)[0]!,
          id: "op_heg_leader",
          role: "hegemony",
          environId: "env_01_urban",
          lane: "military_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          transportId: null,
          guardedById: null,
          activeModifiers: [
            {
              id: "m1",
              sourceId: "pos_test",
              stat: "leadership",
              delta: 1,
              appliesTo: "owner",
              duration: "combat",
            },
          ],
        },
        op_ins_royal: {
          ...Object.values(board.operatives)[0]!,
          id: "op_ins_royal",
          role: "insurgent",
          environId: "env_01_urban",
          lane: "military_stack",
          wounds: 0,
          detected: false,
          actedThisTurn: false,
          disabledThisPhase: false,
          transportId: null,
          guardedById: null,
          activeModifiers: [],
        },
      },
      province: {
        ...board.province!,
        sovereigns: {
          sov_ins_1: {
            status: "summoned",
            controller: "insurgent",
            location: { kind: "environ", environId: "env_01_urban" },
            currentMilitaryUnitId: null,
            movedThisTurn: false,
            performedActiveActionThisTurn: false,
            wounds: 0,
            detected: false,
          } as unknown as { readonly currentMilitaryUnitId?: string | null },
        },
      },
    },
  };

  // Verify Royalty +1 leadership bonus on royalHomePlanetIds (op_ins_royal base 2 + royalty 1 = 3 vs op_heg_leader 1 + mod 1 = 2 => +1 shift)
  const royaltyProf = militaryProfileProvider(
    combatState,
    {
      environId: "env_01_urban",
      attackerRole: "insurgent",
      attackerLeaderId: "op_ins_royal",
      defenderLeaderId: "op_heg_leader",
    },
    services.context,
  );
  // 16 vs 10 => base 1-1 (5), affinity +1, royalty lead diff (3 - 2 = +1) => col 7 (3-1)
  assert.equal((royaltyProf["profile"] as { finalColumnKey: string }).finalColumnKey, "3-1");

  // Start at name_leaders (attacker = insurgent) -> sov_ins_1 is eligible leader!
  let frame = makeCombatFrame("env_01_urban", "insurgent", "name_leaders", {
    attackerRole: "insurgent",
  });
  const attLeaderPrompt = militaryCombatFrameHandler(combatState, frame, services, { kind: "enter" });
  assert.equal(attLeaderPrompt.step.kind, "await");
  if (attLeaderPrompt.step.kind === "await" && attLeaderPrompt.step.decision.mode === "single") {
    const elig = attLeaderPrompt.step.decision.prompt.context["eligibleLeaderIds"] as string[];
    assert.ok(elig.includes("sov_ins_1"), "Summoned sovereign must be eligible leader");
  }

  // Name sov_ins_1 -> updates sovereign state without touching board.operatives
  const afterAttLeader = militaryCombatFrameHandler(attLeaderPrompt.state, frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "combat.nameLeader", payload: { leaderId: "sov_ins_1" } },
  });
  assert.equal(afterAttLeader.step.kind, "continue");
  assert.equal(afterAttLeader.state.board!.operatives["sov_ins_1"], undefined);
  const updatedSov = afterAttLeader.state.board!.province!.sovereigns!["sov_ins_1"] as Record<string, unknown>;
  assert.equal(updatedSov["performedActiveActionThisTurn"], true);
  assert.equal(updatedSov["currentMilitaryUnitId"], "u_ins_1");

  // Name op_heg_leader as defender
  frame = (afterAttLeader.step as { kind: "continue"; frame: MilitaryCombatFrame }).frame;
  const afterDefLeader = militaryCombatFrameHandler(afterAttLeader.state, frame, services, {
    kind: "action",
    role: "hegemony",
    action: { kind: "combat.nameLeader", payload: { leaderId: "op_heg_leader" } },
  });
  assert.equal(afterDefLeader.step.kind, "continue");
  frame = (afterDefLeader.step as { kind: "continue"; frame: MilitaryCombatFrame }).frame;

  // Step through item_respond (pass or auto-skip) -> reaches determined_assault prompt!
  let curState = afterDefLeader.state;
  let stepRes = militaryCombatFrameHandler(curState, frame, services, { kind: "enter" });
  if (
    stepRes.step.kind === "await" &&
    stepRes.step.decision.mode === "single" &&
    stepRes.step.decision.prompt.kind === "item.respond"
  ) {
    stepRes = militaryCombatFrameHandler(stepRes.state, frame, services, {
      kind: "action",
      role: "insurgent",
      action: { kind: "item.respond", payload: { pass: true } },
    });
  }
  assert.equal(stepRes.step.kind, "continue");
  curState = stepRes.state;
  frame = (stepRes.step as { kind: "continue"; frame: MilitaryCombatFrame }).frame;

  // Determined Assault prompt offered because all ordinary attackers have environCombat >= 3
  const daPrompt = militaryCombatFrameHandler(curState, frame, services, { kind: "enter" });
  assert.equal(daPrompt.step.kind, "await");
  if (daPrompt.step.kind === "await" && daPrompt.step.decision.mode === "single") {
    assert.equal(daPrompt.step.decision.prompt.kind, "landing.determinedAssault");
  }

  // Declare Determined Assault -> resolve!
  const afterDa = militaryCombatFrameHandler(daPrompt.state, frame, services, {
    kind: "action",
    role: "insurgent",
    action: { kind: "landing.determinedAssault", payload: { declare: true } },
  });
  assert.equal(afterDa.step.kind, "continue");
  frame = (afterDa.step as { kind: "continue"; frame: MilitaryCombatFrame }).frame;
  assert.equal(frame.declarationStage, "resolve");

  // Resolve: 16 vs 10 => base 1-1 (col 5); affinity +1 (urban) => col 6; lead 2 vs 2 => 0; DA -2 => col 4 (1-2)!
  // Two independent dice rolled, 4x multiplier (VAR-EO-02 2x * DA 2x), non-mutating reveal grants (unit.revealed === false!)
  const resolveRes = militaryCombatFrameHandler(afterDa.state, frame, services, { kind: "enter" });
  assert.equal(resolveRes.step.kind, "push");

  // Verify non-mutating end_of_combat reveal grants: grants created, unit.revealed STILL false!
  assert.ok((resolveRes.state.revealGrants ?? []).length >= 6);
  assert.equal(resolveRes.state.board!.units["u_ins_1"]!.revealed, false);
  assert.equal(resolveRes.state.board!.units["u_heg_1"]!.revealed, false);

  // Verify military_combat.rolled emitted BOTH attackerDie & defenderDie, column 1-2, multiplier 4
  const rolledEvt = resolveRes.state.events!.find((e) => e.kind === "military_combat.rolled");
  assert.ok(rolledEvt !== undefined);
  assert.equal(rolledEvt.payload["column"], "1-2");
  assert.equal(rolledEvt.payload["determinedAssault"], true);
  assert.equal(rolledEvt.payload["lossMultiplier"], 4);
  const atkDie = rolledEvt.payload["attackerDie"] as number;
  const defDie = rolledEvt.payload["defenderDie"] as number;
  assert.ok(atkDie >= 1 && atkDie <= 6);
  assert.ok(defDie >= 1 && defDie <= 6);
  // With our override on 1-2: die d gives attackerLoss = 6 - d, defenderLoss = d - 1
  assert.equal(rolledEvt.payload["attackerLoss"], (6 - defDie) * 4);
  assert.equal(rolledEvt.payload["defenderLoss"], (atkDie - 1) * 4);

  // Also verify across seeds that unequal two-die rolls (attackerDie !== defenderDie) occur and resolve independently
  let sawUnequalDice = atkDie !== defDie;
  for (let s = 1; s <= 20 && !sawUnequalDice; s += 1) {
    const alt = makeProvinceHarness({ seed: s, tableOverrides: services.context.ruleset.config.tableOverrides });
    const altState: GameState = { ...combatState, rng: alt.state.rng };
    const altRes = militaryCombatFrameHandler(altState, frame, services, { kind: "enter" });
    const altEvt = altRes.state.events!.find((e) => e.kind === "military_combat.rolled");
    if (altEvt && altEvt.payload["attackerDie"] !== altEvt.payload["defenderDie"]) {
      sawUnequalDice = true;
      const ad = altEvt.payload["attackerDie"] as number;
      const dd = altEvt.payload["defenderDie"] as number;
      assert.equal(altEvt.payload["attackerLoss"], (6 - dd) * 4);
      assert.equal(altEvt.payload["defenderLoss"], (ad - 1) * 4);
    }
  }
  assert.equal(sawUnequalDice, true, "Must observe unequal independent attackerDie and defenderDie");

  // Verify post-elimination sovereign squad combat with VAR-EO-03 (surviving Hegemony 5-4 elite -> 12/8, +2 leader -> 12/10!)
  const parentFrame = (resolveRes.step as { kind: "push"; parent: MilitaryCombatFrame; child: LossAllocationFrame }).parent;
  const wipedInsState: GameState = {
    ...resolveRes.state,
    board: {
      ...resolveRes.state.board!,
      units: {
        ...resolveRes.state.board!.units,
        u_ins_1: { ...resolveRes.state.board!.units["u_ins_1"]!, status: "eliminated" },
        u_ins_2: { ...resolveRes.state.board!.units["u_ins_2"]!, status: "eliminated" },
        u_ins_3: { ...resolveRes.state.board!.units["u_ins_3"]!, status: "eliminated" },
        u_ins_4: { ...resolveRes.state.board!.units["u_ins_4"]!, status: "eliminated" },
      },
    },
  };
  const postElim = militaryCombatFrameHandler(wipedInsState, parentFrame, services, {
    kind: "child_complete",
    result: { frameId: "loss_1", kind: "loss_allocation", status: "completed", payload: {} },
  });
  assert.equal(postElim.step.kind, "push");
  if (postElim.step.kind === "push") {
    assert.equal(postElim.step.child.kind, "operative_combat");
    if (postElim.step.child.kind === "operative_combat") {
      assert.equal(postElim.step.child.source, "squad");
      assert.deepEqual(postElim.step.child.defenderIds, ["op_ins_royal", "sov_ins_1"]);
      // VAR-EO-03: 5-4 elite unit generates 12 combat / 8 endurance (+2 leader = 10 endurance)
      assert.equal(postElim.step.child.modifiers["squadCombat"], 12);
      assert.equal(postElim.step.child.modifiers["squadEndurance"], 10);
    }
  }
});

test("Queries: previewDeterminedAssault (-2 shift, 2x/4x/6x), lossless BigInt cancellation, CRT overrides, concealed interior extrema, and getReferenceTables", () => {
  // 1) previewDeterminedAssault: -2 shift (NOT +2), 2x / 4x / 6x losses both sides, corrected title/copy
  const da2x = previewDeterminedAssault({
    declarerRole: "insurgent",
    attackerRole: "insurgent",
    attackingUnitStrengths: [4, 4], // 8 vs 4 => base 2-1 (col 6), -2 => 1-2 (col 4)
    defenderStrength: 4,
    targetIsPdb: false,
  });
  assert.equal(da2x.kind, "exact");
  if (da2x.kind === "exact") {
    assert.equal(da2x.value.eligible, true);
    assert.equal(da2x.value.baseColumnKey, "2-1");
    assert.equal(da2x.value.finalColumnKey, "1-2");
    assert.ok(da2x.value.breakdown.title.includes("-2 Shift"));
    // Col 1-2 default: atk [1..5] * 2 = [2..10], def [0..2] * 2 = [0..4]
    assert.deepEqual(da2x.value.doubledAttackerLossRange, [2, 10]);
    assert.deepEqual(da2x.value.doubledDefenderLossRange, [0, 4]);
  }

  // VAR-EO-02 4x (>= 20) and 6x (>= 40)
  const da4x = previewDeterminedAssault({
    largeBattleCasualtyScaling: true,
    declarerRole: "insurgent",
    attackerRole: "insurgent",
    attackingUnitStrengths: [10, 10], // 20 vs 10 => total 30 (>=20 => 4x), base 2-1 -> -2 => 1-2
    defenderStrength: 10,
    targetIsPdb: false,
  });
  assert.equal(da4x.kind, "exact");
  if (da4x.kind === "exact") {
    assert.deepEqual(da4x.value.doubledAttackerLossRange, [4, 20]);
    assert.deepEqual(da4x.value.doubledDefenderLossRange, [0, 8]);
  }

  const da6x = previewDeterminedAssault({
    largeBattleCasualtyScaling: true,
    declarerRole: "insurgent",
    attackerRole: "insurgent",
    attackingUnitStrengths: [20, 20], // 40 vs 20 => total 60 (>=40 => 6x), base 2-1 -> -2 => 1-2
    defenderStrength: 20,
    targetIsPdb: false,
  });
  assert.equal(da6x.kind, "exact");
  if (da6x.kind === "exact") {
    assert.deepEqual(da6x.value.doubledAttackerLossRange, [6, 30]);
    assert.deepEqual(da6x.value.doubledDefenderLossRange, [0, 12]);
  }

  // 2) Lossless BigInt [MAX_SAFE_INTEGER, 1] vs [MAX_SAFE_INTEGER, 2] cancellation!
  //    In float64, MAX_SAFE_INTEGER + 1 === MAX_SAFE_INTEGER + 2 (rounds to 1-1!),
  //    but in exact BigInt, attacker < defender => rounds defender's favor to 1-2!
  const spaceBig = previewSpaceCombat({
    attackerUnitStrengths: [Number.MAX_SAFE_INTEGER, 1],
    defenderUnitStrengths: [Number.MAX_SAFE_INTEGER, 2],
    attackerSpaceLeadership: BigInt(Number.MAX_SAFE_INTEGER) + 2n,
    defenderSpaceLeadership: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
  });
  assert.equal(spaceBig.kind, "exact");
  if (spaceBig.kind === "exact") {
    assert.equal(spaceBig.value.baseColumnKey, "1-2");
    assert.equal(spaceBig.value.finalColumnKey, "1-1"); // +1 leadership differential!
  }

  const daBig = previewDeterminedAssault({
    declarerRole: "insurgent",
    attackerRole: "insurgent",
    attackingUnitStrengths: [Number.MAX_SAFE_INTEGER, 3],
    defenderUnitStrengths: [Number.MAX_SAFE_INTEGER, 4],
    targetIsPdb: false,
    attackerLeadership: BigInt(Number.MAX_SAFE_INTEGER) + 2n,
    defenderLeadership: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
  });
  assert.equal(daBig.kind, "exact");
  if (daBig.kind === "exact") {
    assert.equal(daBig.value.baseColumnKey, "1-2");
    // 1-2 (col 4) - 2 (DA) + 1 (lead) = col 3 (1-3)
    assert.equal(daBig.value.finalColumnKey, "1-3");
  }

  // 3) previewRakingFire routes through lookupMilitaryCrtCell overrides ("2-1:6": "0/17", "4-1:6": "0/19")
  const rake1 = previewRakingFire({
    pdbLevel: 1,
    targetUnitStrengths: [Number.MAX_SAFE_INTEGER, 1],
    tableOverrides: { militaryCrt: { "2-1:6": "0/17" } },
  });
  assert.equal(rake1.kind, "exact");
  if (rake1.kind === "exact") {
    assert.equal(rake1.value.targetLossRange[1], 17);
  }
  const rake2 = previewRakingFire({
    pdbLevel: 2,
    targetStrength: 4n,
    tableOverrides: { militaryCrt: { "4-1:6": "0/19" } },
  });
  assert.equal(rake2.kind, "exact");
  if (rake2.kind === "exact") {
    assert.equal(rake2.value.targetLossRange[1], 19);
  }

  // 4) getReferenceTables routes through lookupMilitaryCrtCell(..., profile)
  const provTables = getReferenceTables("province", { militaryCrt: { "1-1:6": "0/7" } });
  const milTable = provTables.find((t) => t.id === "military")!;
  assert.equal(milTable.rows[5]!.cells[5], "0 / 7");
  assert.throws(
    () => getReferenceTables("province", { militaryCrt: { "1-1:6": "0/21" } }),
    /\[0, 20\]/,
  );
  // Legacy tier still admits 21
  const legacyTables = getReferenceTables("star_system", { militaryCrt: { "1-1:6": "0/21" } });
  assert.equal(legacyTables.find((t) => t.id === "military")!.rows[5]!.cells[5], "0 / 21");

  // 5) previewDefenseFire honors "3+": "none" legacy-tier override and militaryCrt overrides
  const queries = createRulesQuerySet();
  const { campaign, config } = makeProvinceHarness({
    tableOverrides: {
      militaryCrt: { "1-1:6": "0/7" },
      defenseBaseDamage: { "3+": "none" },
    },
  });
  const baseCatalog: PublicCatalog = {
    manifest: campaign.manifest,
    scenarioId: "scn_test_early",
    scenarioName: "Test",
    turnLimit: 10,
    ruleset: { ...config, tier: "star_system" },
    systems: campaign.galaxy.systems,
    speciesProfiles: [],
    creatures: [],
    factions: campaign.factions.factions,
    characters: campaign.characters,
    units: campaign.units,
    missions: campaign.missions,
    possessions: campaign.possessions.possessions,
    transports: campaign.possessions.transports,
    victorySchedule: campaign.scenarios[0]!.victorySchedule,
    sovereigns: campaign.sovereigns ?? [],
  };
  const baseView: ObservedState = {
    viewerRole: "insurgent",
    campaignId: campaign.manifest.id,
    scenarioId: "scn_test_early",
    revision: 1,
    turn: 1,
    phase: "movement",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    planets: [
      {
        id: "planet_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 0,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01_urban",
            planetId: "planet_01",
            military: [
              { kind: "revealed_unit", unitId: "u_ins_1", templateId: "tpl_ins_heavy", role: "insurgent", environCombat: 4, mobile: true },
              { kind: "concealed_stack", environId: "env_01_urban", role: "hegemony", count: 1 },
            ],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
  };

  const dfPrev = queries.previewDefenseFire(baseView, baseCatalog, {
    planetId: "planet_01",
    unitIds: ["u_ins_1"],
  });
  assert.equal(dfPrev.kind, "exact");
  if (dfPrev.kind === "exact") {
    assert.equal(dfPrev.value.expectedUnitLossRange[1], 7); // from "1-1:6": "0/7"
    assert.equal(dfPrev.value.baseLevelDropProbability.numerator, 0); // "3+": "none" suppressed level drops!
  }

  // 6) Concealed previewMilitaryCombat captures non-monotone interior override!
  //    Attacker 4 vs concealed defender {1, 3, 5} (with urban affinity +1 on insurgent or without):
  //    Put insurgent on env_01_special (no affinity) with Hegemony leader so shift = 0;
  //    Attacker 4 vs concealed defender {1..5}: cols 1-2 (4) .. 4-1 (8), interior col 1-1 (5) has "1-1:6": "0/7"!
  const provCatalog: PublicCatalog = {
    ...baseCatalog,
    ruleset: config, // tier: "province", militaryCrt: { "1-1:6": "0/7" }
  };
  const interiorView: ObservedState = {
    ...baseView,
    planets: [
      {
        ...baseView.planets![0]!,
        environs: [
          {
            id: "env_01_special",
            planetId: "planet_01",
            military: [
              { kind: "revealed_unit", unitId: "u_ins_1", templateId: "tpl_ins_heavy", role: "insurgent", environCombat: 4, mobile: true },
              { kind: "concealed_stack", environId: "env_01_special", role: "hegemony", count: 1 },
            ],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
  };
  const boundedPrev = queries.previewMilitaryCombat(interiorView, provCatalog, {
    environId: "env_01_special",
    attackerRole: "insurgent",
    defenderLeaderId: "op_heg_leader", // groundLeadership 1, cancels special shift
  });
  assert.equal(boundedPrev.kind, "bounded");
  if (boundedPrev.kind === "bounded") {
    assert.equal(boundedPrev.upper.defenderLossRange[1], 7); // captures interior "1-1:6": "0/7"!
  }

  // 7) previewLossAllocation excludes specialist_ambush from mixed-stack voluntary soak on Province
  const mixedLossView: ObservedState = {
    ...baseView,
    viewerRole: "hegemony",
    planets: [
      {
        ...baseView.planets![0]!,
        environs: [
          {
            id: "env_01_urban",
            planetId: "planet_01",
            military: [
              { kind: "revealed_unit", unitId: "u_heg_ord", templateId: "tpl_heg_heavy", role: "hegemony", environCombat: 3, mobile: true },
              { kind: "revealed_unit", unitId: "u_heg_spec", templateId: "tpl_heg_specialist", role: "hegemony", environCombat: 1, mobile: true },
            ],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
  };
  const lossPrev = queries.previewLossAllocation(mixedLossView, provCatalog, {
    environId: "env_01_urban",
    selectedUnitIds: ["u_heg_spec"],
    lossCeiling: 1,
  });
  assert.equal(lossPrev.kind, "exact");
  if (lossPrev.kind === "exact") {
    assert.equal(lossPrev.value.maxFeasibleRemoval, 0);
    assert.equal(lossPrev.value.valid, false);
  }
});
