import assert from "node:assert/strict";
import test from "node:test";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../engine/core/client.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../engine/core/config.js";
import {
  assignTokenToEnviron,
  autoDeployForces,
  buildDeploymentCommitState,
  clearDeploymentDraft,
  createInitialDeploymentDraft,
  evaluateDeploymentEnvirons,
  extractDeploymentRoster,
  isInteractiveDeploymentPrompt,
  resetDeploymentDraft,
  unassignToken,
  undoDeploymentStep,
} from "../../engine/ui/view-model/deployment.js";

function makeTestCatalog(): PublicCatalog {
  return {
    manifest: {
      schemaVersion: "0.1.0",
      id: "deploy-test",
      name: "Deploy Test Pack",
      version: "0.1.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "data/galaxy",
        factions: "data/factions",
        characters: "data/characters",
        missions: "data/missions",
        events: "data/events",
        units: "data/units",
        scenarios: "data/scenarios",
        possessions: "data/possessions",
      },
    },
    scenarioId: "scn_test",
    scenarioName: "Test Deployment",
    turnLimit: 6,
    ruleset: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
    systems: [
      {
        id: "sys_1",
        name: "Test System",
        planets: [
          {
            id: "pln_a",
            name: "Alpha",
            earlyStart: 1,
            lateStart: 1,
            defaultPdbLevel: 1,
            environs: [
              {
                id: "env_a1",
                name: "City One",
                environType: "urban",
                actionSection: "urban",
                size: 1,
                resourceRating: 2,
                coupRating: 1,
                speciesTags: [],
                creatureId: null,
              },
              {
                id: "env_a2",
                name: "Wilds Two",
                environType: "wild",
                actionSection: "wild",
                size: 2,
                resourceRating: 1,
                coupRating: 1,
                speciesTags: [],
                creatureId: null,
              },
            ],
          },
          {
            id: "pln_b",
            name: "Beta",
            earlyStart: -1,
            lateStart: -1,
            defaultPdbLevel: 1,
            environs: [
              {
                id: "env_b1",
                name: "Citadel Three",
                environType: "urban",
                actionSection: "urban",
                size: 3,
                resourceRating: 2,
                coupRating: 0,
                speciesTags: [],
                creatureId: null,
              },
            ],
          },
        ],
      },
    ],
    factions: [
      {
        role: "hegemony",
        name: "Hegemony",
        pdbRepairParity: "even",
        unitPoolLimits: {},
        theme: { primaryHex: "#74B4FF", accentHex: "#1F2B37" },
      },
      {
        role: "insurgent",
        name: "Insurgent",
        pdbRepairParity: "odd",
        unitPoolLimits: {},
        theme: { primaryHex: "#F0A43A", accentHex: "#1F2B37" },
      },
    ],
    characters: [
      {
        id: "op_1",
        name: "Agent One",
        role: "hegemony",
        combat: 3,
        endurance: 3,
        intelligence: 4,
        leadership: 2,
        diplomacy: 1,
        navigation: 2,
        traits: [{ id: "t1", label: "Scout", trigger: "passive", boostable: false, effects: [] }],
      },
      {
        id: "op_2",
        name: "Agent Two",
        role: "hegemony",
        combat: 2,
        endurance: 4,
        intelligence: 2,
        leadership: 4,
        diplomacy: 3,
        navigation: 1,
      },
    ],
    units: [
      {
        id: "u_line",
        name: "Line Squad",
        role: "hegemony",
        category: "line",
        environCombat: 3,
        spaceCombat: 0,
        mobile: true,
        hiddenStrength: true,
        forcePointCost: 2,
        availableTiers: ["star_system"],
      },
      {
        id: "u_wild",
        name: "Wild Ranger",
        role: "hegemony",
        category: "militia",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        environAffinity: "wild",
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
      {
        id: "u_fire",
        name: "Magma Team",
        role: "hegemony",
        category: "militia",
        environCombat: 2,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        environAffinity: "fire",
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
    ],
    possessions: [],
    transports: [
      {
        id: "trp_1",
        name: "Courier One",
        role: "hegemony",
        maneuver: 3,
        passengers: 2,
      },
    ],
    creatures: [],
    speciesProfiles: [],
    missions: [],
    victorySchedule: {
      vpThreshold: 8,
      insurgentControlledPlanet: 9,
      rebellionPlanet: 6,
      unrestNonRebellionPlanet: 3,
      patrioticPlanet: -2,
      killedEnemyOperative: 1,
      killedFriendlyOperative: -1,
      capturedEnemyOperative: 2,
      capturedFriendlyOperative: -2,
      insurgentIntelObjective: 1,
      hegemonyIntelObjective: -1,
    },
  };
}

function makeObserved(overrides: Partial<ObservedState> = {}): ObservedState {
  return {
    viewerRole: "hegemony",
    campaignId: "deploy-test",
    scenarioId: "scn_test",
    revision: 0,
    turn: 1,
    phase: "setup",
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    planets: [
      {
        id: "pln_a",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_a1",
            planetId: "pln_a",
            military: [],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
          {
            id: "env_a2",
            planetId: "pln_a",
            military: [],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
      {
        id: "pln_b",
        controlState: "insurgent_controlled",
        actualController: "insurgent",
        loyalty: null,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_b1",
            planetId: "pln_b",
            military: [],
            operatives: [],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "not_eligible",
          },
        ],
      },
    ],
    ...overrides,
  };
}

test("isInteractiveDeploymentPrompt returns false for legacy prompts without staging arrays", () => {
  const legacyPrompt: VisiblePrompt = {
    promptId: "p0",
    role: "hegemony",
    kind: "setup.placeForces",
    context: { role: "hegemony" },
  };
  assert.equal(isInteractiveDeploymentPrompt(legacyPrompt), false);
  assert.equal(isInteractiveDeploymentPrompt(null), false);

  const livePrompt: VisiblePrompt = {
    promptId: "p1",
    role: "hegemony",
    kind: "setup.placeForces",
    context: { stagingUnits: [], stagingOperatives: [] },
  };
  assert.equal(isInteractiveDeploymentPrompt(livePrompt), true);
});

test("military stacking cap enforces <= Size while operatives have no stacking cap", () => {
  const catalog = makeTestCatalog();
  const observed = makeObserved();
  const prompt: VisiblePrompt = {
    promptId: "p1",
    role: "hegemony",
    kind: "setup.placeForces",
    context: {
      controlledPlanetIds: ["pln_a"],
      eligibleEnvironIds: ["env_a1", "env_a2"],
      entersFromSpace: false,
      stagingUnits: [
        { unitId: "u1", templateId: "u_line", concealed: true },
        { unitId: "u2", templateId: "u_line", concealed: true },
      ],
      stagingOperatives: [
        { operativeId: "op_1", lane: "mission_stack", transportId: "trp_1" },
        { operativeId: "op_2", lane: "mission_stack", transportId: null },
      ],
    },
  };

  const roster = extractDeploymentRoster(observed, prompt, catalog);
  let draft = createInitialDeploymentDraft(roster, catalog);
  assert.deepEqual(draft.selectedToken, { kind: "unit", id: "u1" });

  // Place u1 into Size 1 env_a1 -> accepted
  const r1 = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "unit", id: "u1" }, "env_a1");
  assert.equal(r1.accepted, true);
  draft = r1.draft;

  // Attempt to place u2 into full Size 1 env_a1 -> rejected!
  const r2 = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "unit", id: "u2" }, "env_a1");
  assert.equal(r2.accepted, false);
  assert.match(r2.reason ?? "", /stacking cap/i);

  // Uncontrolled planet env_b1 -> rejected!
  const rUncontrolled = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "unit", id: "u2" }, "env_b1");
  assert.equal(rUncontrolled.accepted, false);

  // Place u2 into env_a2 -> accepted
  // A manual decision takes precedence when completing the rest of a draft.
  const split = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "operative", id: "op_1" }, "env_a1").draft;
  const completed = autoDeployForces(observed, catalog, roster, split);
  assert.deepEqual(completed.unitAssignments, { u1: "env_a1", u2: "env_a2" });
  assert.equal(completed.operativeAssignments["op_1"], "env_a1");
  assert.equal(completed.operativeAssignments["op_2"], "env_a2");
  assert.deepEqual(undoDeploymentStep(completed), split);

  const r3 = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "unit", id: "u2" }, "env_a2");
  assert.equal(r3.accepted, true);
  draft = r3.draft;

  // Both operatives CAN stack in full-military Size 1 env_a1 (no operative stacking cap!)
  const opR1 = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "operative", id: "op_1" }, "env_a1");
  assert.equal(opR1.accepted, true);
  draft = opR1.draft;
  const opR2 = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "operative", id: "op_2" }, "env_a1");
  assert.equal(opR2.accepted, true);
  draft = opR2.draft;

  const evalRes = evaluateDeploymentEnvirons(observed, catalog, roster, draft);
  assert.equal(evalRes.byId["env_a1"]?.totalMilCount, 1);
  assert.equal(evalRes.byId["env_a1"]?.milCap, 1);
  assert.equal(evalRes.byId["env_a1"]?.stagedOperativeIds.length, 2);

  const commit = buildDeploymentCommitState(roster, draft, observed, catalog);
  assert.equal(commit.canCommit, true);
  assert.deepEqual(commit.action?.payload, {
    unitPlacements: [
      { unitId: "u1", environId: "env_a1" },
      { unitId: "u2", environId: "env_a2" },
    ],
    operativePlacements: [
      { operativeId: "op_1", environId: "env_a1" },
      { operativeId: "op_2", environId: "env_a1" },
    ],
    operativeEnvironId: "env_a1",
    environId: "env_a1",
  });
});

test("environAffinity blocks incompatible terrain and unplaceable units never deadlock commit", () => {
  const catalog = makeTestCatalog();
  const observed = makeObserved();
  const prompt: VisiblePrompt = {
    promptId: "p2",
    role: "hegemony",
    kind: "setup.placeForces",
    context: {
      controlledPlanetIds: ["pln_a"],
      eligibleEnvironIds: ["env_a1", "env_a2"],
      entersFromSpace: false,
      stagingUnits: [
        { unitId: "uw1", templateId: "u_wild", concealed: false },
        { unitId: "uf1", templateId: "u_fire", concealed: false },
      ],
      stagingOperatives: [],
    },
  };

  const roster = extractDeploymentRoster(observed, prompt, catalog);
  let draft = createInitialDeploymentDraft(roster, catalog);

  // Wild unit cannot deploy into urban env_a1
  const bad = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "unit", id: "uw1" }, "env_a1");
  assert.equal(bad.accepted, false);
  assert.match(bad.reason ?? "", /wild/i);

  // Place wild unit into wild env_a2
  const ok = assignTokenToEnviron(draft, roster, observed, catalog, { kind: "unit", id: "uw1" }, "env_a2");
  assert.equal(ok.accepted, true);
  draft = ok.draft;

  // Fire unit has zero fire environs on controlled pln_a -> still committable!
  const commit = buildDeploymentCommitState(roster, draft, observed, catalog);
  assert.equal(commit.canCommit, true);
  assert.deepEqual(commit.unplaceableUnitIds, ["uf1"]);
  assert.equal(commit.totalPlaceableUnits, 1);
  assert.equal(commit.placedUnits, 1);
});

test("autoDeploy, undo, clear, reset, and orbital staging behave cleanly", () => {
  const catalog = makeTestCatalog();
  const observed = makeObserved();
  const prompt: VisiblePrompt = {
    promptId: "p3",
    role: "hegemony",
    kind: "setup.placeForces",
    context: {
      controlledPlanetIds: ["pln_a"],
      eligibleEnvironIds: ["env_a1", "env_a2"],
      entersFromSpace: false,
      stagingUnits: [
        { unitId: "u1", templateId: "u_line", concealed: true },
        { unitId: "uw1", templateId: "u_wild", concealed: false },
      ],
      stagingOperatives: [
        { operativeId: "op_1", lane: "mission_stack", transportId: null },
      ],
    },
  };
  const roster = extractDeploymentRoster(observed, prompt, catalog);
  let draft = createInitialDeploymentDraft(roster, catalog);

  draft = autoDeployForces(observed, catalog, roster, draft);
  assert.equal(draft.unitAssignments["uw1"], "env_a2");
  assert.ok(draft.unitAssignments["u1"] !== undefined);
  assert.ok(draft.operativeAssignments["op_1"] !== undefined);

  // Undo restores empty state
  draft = undoDeploymentStep(draft);
  assert.deepEqual(draft.unitAssignments, {});

  // Unassign & Clear are undoable
  draft = autoDeployForces(observed, catalog, roster, draft);
  draft = unassignToken(draft, { kind: "unit", id: "u1" });
  assert.equal(draft.unitAssignments["u1"], undefined);
  draft = clearDeploymentDraft(draft, roster, catalog);
  assert.deepEqual(draft.unitAssignments, {});
  draft = undoDeploymentStep(draft);
  assert.equal(draft.unitAssignments["uw1"], "env_a2");

  draft = resetDeploymentDraft(roster, catalog);
  assert.equal(draft.history.length, 0);

  // Orbital staging (0 controlled planets) commits immediately with empty payload
  const orbitalPrompt: VisiblePrompt = {
    promptId: "p4",
    role: "insurgent",
    kind: "setup.placeForces",
    context: {
      controlledPlanetIds: [],
      eligibleEnvironIds: [],
      entersFromSpace: true,
      stagingUnits: [{ unitId: "iu1", templateId: "u_wild", concealed: false }],
      stagingOperatives: [{ operativeId: "op_1", lane: "in_transit", transportId: null }],
    },
  };
  const orbitalRoster = extractDeploymentRoster(observed, orbitalPrompt, catalog);
  const orbitalCommit = buildDeploymentCommitState(
    orbitalRoster,
    createInitialDeploymentDraft(orbitalRoster, catalog, observed),
    observed,
    catalog,
  );
  assert.equal(orbitalCommit.canCommit, true);
  assert.deepEqual(orbitalCommit.action, { kind: "setup.placeForces", payload: {} });
});

test("units overflowed beyond compatible environ military capacity are held in reserve without deadlocking commit", () => {
  const catalog = makeTestCatalog();
  const observed = makeObserved();
  const urbanCatalog: PublicCatalog = {
    ...catalog,
    units: [
      ...catalog.units,
      {
        id: "u_urban",
        name: "Urban Cell",
        role: "insurgent",
        category: "insurgent_garrison",
        environCombat: 1,
        spaceCombat: 0,
        mobile: false,
        hiddenStrength: false,
        environAffinity: "urban",
        forcePointCost: 1,
        availableTiers: ["star_system"],
      },
    ],
  };
  const flashpointPrompt: VisiblePrompt = {
    promptId: "p5",
    role: "insurgent",
    kind: "setup.placeForces",
    context: {
      controlledPlanetIds: ["pln_a"],
      eligibleEnvironIds: ["env_a1", "env_a2"], // env_a1 is urban Size 1, env_a2 is wild Size 2
      entersFromSpace: false,
      stagingUnits: [
        { unitId: "uu1", templateId: "u_urban", concealed: false },
        { unitId: "uu2", templateId: "u_urban", concealed: false },
        { unitId: "uu3", templateId: "u_urban", concealed: false },
      ],
      stagingOperatives: [
        { operativeId: "op_1", lane: "mission_stack", transportId: null },
      ],
    },
  };

  const roster = extractDeploymentRoster(observed, flashpointPrompt, urbanCatalog);
  let draft = createInitialDeploymentDraft(roster, urbanCatalog, observed);
  draft = autoDeployForces(observed, urbanCatalog, roster, draft);

  // Only 1 urban slot (env_a1 Size 1) exists -> 1 unit placed, 2 held in reserve, op_1 placed
  assert.equal(Object.keys(draft.unitAssignments).length, 1);
  assert.equal(draft.unitAssignments["uu1"], "env_a1");
  assert.equal(draft.selectedToken, null);

  const commit = buildDeploymentCommitState(roster, draft, observed, urbanCatalog);
  assert.equal(commit.canCommit, true);
  assert.equal(commit.placedUnits, 1);
  assert.equal(commit.totalPlaceableUnits, 1);
  assert.deepEqual(commit.heldInReserveUnitIds, ["uu2", "uu3"]);
  assert.deepEqual(commit.unplaceableUnitIds, []);
  assert.deepEqual(commit.action?.payload["unitPlacements"], [
    { unitId: "uu1", environId: "env_a1" },
  ]);
});
