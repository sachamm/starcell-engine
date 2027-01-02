import assert from "node:assert/strict";
import test from "node:test";
import type { EventLogEntry, PublicCatalog, Role } from "../../engine/core/client.js";
import type { ObservationEvent, ObservedStateV2 } from "../../engine/core/observation.js";
import { getReferenceTables } from "../../engine/rules/queries/reference-tables.js";
import {
  buildDecisionHint,
  buildLiveTutorialActionHint,
  buildMissionTooltip,
  buildPdbTooltip,
  buildPlanetTooltip,
  buildPublicBeliefOverlay,
  computeHexContrastRatio,
  createInitialTutorialState,
  DECISION_COPY,
  DECISION_PRESENTATION,
  DEFAULT_INK_DARK,
  DEFAULT_PANEL,
  formatControlConversionRule,
  getContextualPassLabel,
  getDecisionCopy,
  getGlossarySections,
  getTutorialChapters,
  isEnvironPubliclyHqEligibleForSweepFromCatalog,
  isTutorialSupportedForTier,
  resolveSafeThemeTokens,
} from "../../engine/ui/view-model/index.js";
import { buildReplay, debriefReason, finalPosition, replayActivity } from "../../engine/ui/view-model/debrief.js";
import { buildFieldLog, topicFor } from "../../engine/ui/view-model/field-log.js";
import { resolveTerminalOutcome } from "../../engine/ui/view-model/live-decision.js";
import { orderGuide } from "../../engine/ui/view-model/order-guide.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";

function makeProvinceCatalog(overrides: Partial<PublicCatalog> = {}): PublicCatalog {
  const base = createSyntheticPublicCatalog();
  return {
    ...base,
    ruleset: {
      ...base.ruleset,
      tier: "province",
      hqMode: "relocatable_extension",
    },
    ...overrides,
  };
}

function makeObservedV2(
  viewerRole: Role,
  hq: ObservedStateV2["hq"],
  overrides: Partial<ObservedStateV2> = {},
): ObservedStateV2 {
  return {
    viewerRole,
    campaignId: "test_campaign",
    scenarioId: "scn_test_province",
    tier: "province",
    obsSeq: 12,
    turn: 3,
    phase: "control_checkpoint_recheck",
    activeTurnRole: "hegemony",
    turnLimit: 10,
    playerTurnOrdinal: 6,
    intelObjective: { insurgent: false, hegemony: false },
    planets: [],
    deckSummary: null,
    waitingOn: [],
    hasActiveDecision: false,
    hq,
    terminalOutcome: null,
    ...overrides,
  };
}

// --- 1. Reference Tables ---

test("getReferenceTables applies tableOverrides to both Search cells and Military CRT rows, with zero odd/even copy on Province", () => {
  const defaultTables = getReferenceTables("star_system");
  const searchDefault = defaultTables.find((t) => t.id === "search")!;
  const milDefault = defaultTables.find((t) => t.id === "military")!;
  assert.equal(searchDefault.rows[0]!.cells[0], "≤1");
  assert.equal(milDefault.rows[0]!.cells[0], "8 / 0");

  const overridden = getReferenceTables("province", {
    search: { "<=1:1": "Found", "2-3:4-6": "5" },
    militaryCrt: { "1-6*:1": { attackerLoss: 4, defenderLoss: 1 } },
  });
  const searchOver = overridden.find((t) => t.id === "search")!;
  const milOver = overridden.find((t) => t.id === "military")!;
  const ctlOver = overridden.find((t) => t.id === "planet_control")!;
  assert.equal(searchOver.rows[0]!.cells[0], "Auto");
  assert.equal(searchOver.rows[1]!.cells[2], "≤5");
  assert.equal(milOver.rows[0]!.cells[0], "4 / 1");

  // Zero odd/even free-repair parity copy on Province
  const provinceText = JSON.stringify(ctlOver);
  assert.doesNotMatch(provinceText, /Odd Game Turns|Odd turns|Even turns|faction parity/i);
  assert.match(provinceText, /Force Points/i);
});

// --- 2. Public Belief Overlay ---

test("buildPublicBeliefOverlay preserves Hegemony twin-world silence, isolates inTransitDetail, and suppresses courier-destruction relocation inference", () => {
  const baseCatalog = createSyntheticPublicCatalog();
  const catalog = makeProvinceCatalog({
    systems: [
      {
        id: "sys_alpha",
        name: "Alpha Sector",
        planets: [
          {
            id: "planet_01",
            name: "Alpha Prime",
            earlyStart: 0,
            lateStart: 0,
            defaultPdbLevel: 1,
            starFaringPopulations: [],
            environs: [
              { id: "env_01", name: "Spire District", environType: "urban", size: 3, resourceRating: 2, coupRating: 2, actionSection: "urban", speciesTags: [], creatureId: null, isHqEligible: true },
              { id: "env_02", name: "Outer Barrens", environType: "wild", size: 2, resourceRating: 1, coupRating: null, actionSection: "wild", speciesTags: [], creatureId: null, isHqEligible: true },
            ],
          },
          {
            id: "planet_02",
            name: "Beta Reach",
            earlyStart: 0,
            lateStart: 0,
            defaultPdbLevel: 1,
            starFaringPopulations: [],
            environs: [
              { id: "env_03", name: "Rim Outpost", environType: "wild", size: 2, resourceRating: 1, coupRating: null, actionSection: "wild", speciesTags: [], creatureId: null, isHqEligible: true },
              { id: "env_04", name: "Restricted Vault", environType: "subterranean", size: 1, resourceRating: 1, coupRating: null, actionSection: "special", speciesTags: [], creatureId: null, isHqEligible: false },
            ],
          },
        ],
      },
      {
        id: "sys_forbidden",
        name: "Forbidden Core",
        hqForbidden: true,
        planets: [
          {
            id: "planet_03",
            name: "Core Seat",
            earlyStart: 1,
            lateStart: 1,
            defaultPdbLevel: 2,
            starFaringPopulations: [],
            environs: [
              { id: "env_05", name: "Citadel", environType: "urban", size: 3, resourceRating: 3, coupRating: 1, actionSection: "urban", speciesTags: [], creatureId: null, isHqEligible: true },
            ],
          },
        ],
      },
    ],
    populationHomeworlds: {},
  });

  // Eligibility check excludes forbidden system & isHqEligible === false
  assert.equal(isEnvironPubliclyHqEligibleForSweepFromCatalog(catalog, "sys_alpha", "planet_01", "env_01"), true);
  assert.equal(isEnvironPubliclyHqEligibleForSweepFromCatalog(catalog, "sys_alpha", "planet_02", "env_04"), false);
  assert.equal(isEnvironPubliclyHqEligibleForSweepFromCatalog(catalog, "sys_forbidden", "planet_03", "env_05"), false);

  // Disabled mode
  const disabledOverlay = buildPublicBeliefOverlay({
    observed: makeObservedV2("hegemony", { mode: "disabled" }),
    events: [],
    catalog: { ...catalog, ruleset: { ...catalog.ruleset, hqMode: "disabled" } },
  });
  assert.equal(disabledOverlay.enabled, false);
  assert.deepEqual(disabledOverlay.candidateSites, []);

  // Twin-world Hegemony silence: identical public facts -> byte-identical overlay
  const sharedPublicFacts = [
    {
      id: "hq_fact_1",
      kind: "negative_hq_search",
      turn: 2,
      playerTurnOrdinal: 4,
      planetId: "planet_01",
      environId: "env_01",
      publicSearchStrength: 7,
      text: "Negative HQ sweep at env_01 (strength 7).",
    },
  ] as const;

  const hegWorldA = buildPublicBeliefOverlay({
    observed: makeObservedV2("hegemony", {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: [],
      immutableFacts: sharedPublicFacts,
    }),
    events: [],
    catalog,
  });
  const hegWorldB = buildPublicBeliefOverlay({
    observed: makeObservedV2("hegemony", {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: [],
      immutableFacts: sharedPublicFacts,
    }),
    events: [],
    catalog,
  });
  assert.equal(JSON.stringify(hegWorldA), JSON.stringify(hegWorldB));
  assert.equal(hegWorldA.ownerInTransit, null);
  assert.equal(hegWorldA.candidateSites.length, 3); // env_01, env_02, env_03 only

  // Insurgent owner sees own inTransitDetail
  const insOverlay = buildPublicBeliefOverlay({
    observed: makeObservedV2("insurgent", {
      mode: "relocatable_extension",
      role: "insurgent",
      locationEnvironId: "env_01",
      locationPlanetId: "planet_01",
      hqRevealed: false,
      destroyed: false,
      inTransitDestinationPlanetId: "planet_02",
      inTransitDetail: {
        originEnvironId: "env_01",
        originPlanetId: "planet_01",
        destinationEnvironId: "env_03",
        destinationPlanetId: "planet_02",
        departureDetected: false,
      },
      cooldownRemainingPlayerTurns: 0,
      privateBalance: 5,
      immutableFacts: sharedPublicFacts,
      excludedPlanetIds: [],
    }),
    events: [],
    catalog,
  });
  assert.equal(insOverlay.ownerInTransit?.destinationPlanetId, "planet_02");
  assert.equal(insOverlay.candidateSites.find((c) => c.environId === "env_01")?.status, "owner_hq");
  assert.equal(insOverlay.candidateSites.find((c) => c.environId === "env_03")?.status, "owner_in_transit_destination");

  // Arrival sighting WITHOUT courier destruction emits "relocated to planet_02"
  const arrivalFact = {
    id: "hq_fact_2",
    kind: "detected_transport_arrival",
    turn: 3,
    playerTurnOrdinal: 6,
    planetId: "planet_02",
    text: "Detected transport arrival at Beta Reach.",
  } as const;

  const normalArrival = buildPublicBeliefOverlay({
    observed: makeObservedV2("hegemony", {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: [],
      immutableFacts: [arrivalFact],
    }),
    events: [],
    catalog,
  });
  assert.equal(
    normalArrival.inferenceTags.some((t) => t.kind === "relocated_to_planet" && t.text === "relocated to planet_02"),
    true,
  );
  assert.equal(normalArrival.suppressedRelocationInferences.length, 0);

  // Arrival sighting WITH public courier destruction at Control Checkpoint SUPPRESSES "relocated to planet_02"
  const destructionEvent: ObservationEvent = {
    seq: 11,
    turn: 3,
    phase: "control_checkpoint_recheck",
    kind: "transport.destroyed_in_detection",
    body: { planetId: "planet_02", transportId: "trp_01", leg: "arrival" },
  };
  const suppressedArrival = buildPublicBeliefOverlay({
    observed: makeObservedV2("hegemony", {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: true,
      destroyed: false,
      excludedPlanetIds: [],
      immutableFacts: [arrivalFact],
    }),
    events: [destructionEvent],
    catalog,
  });
  assert.equal(
    suppressedArrival.inferenceTags.some((t) => t.kind === "relocated_to_planet" || t.text.includes("relocated to planet_02")),
    false,
  );
  assert.equal(suppressedArrival.suppressedRelocationInferences.length, 1);
  assert.equal(suppressedArrival.suppressedRelocationInferences[0]?.reason, "courier_destroyed_on_checkpoint_arrival");
  assert.equal(suppressedArrival.inferenceTags.some((t) => t.kind === "courier_destroyed"), true);
  assert.ok(baseCatalog.systems.length > 0);
});

// --- 3. Decision Presentation §5.2 Audit ---

test("decision-presentation satisfies §5.2 preview, passLabel, and normative copy audit", () => {
  // space.hyperjump
  assert.equal(DECISION_PRESENTATION["space.hyperjump"].inlineItemPanel, true);
  assert.ok(DECISION_PRESENTATION["space.hyperjump"].previews.includes("previewItemUse"));

  // province.upgradePdb vs province.deployReinforcements
  assert.ok(DECISION_PRESENTATION["province.upgradePdb"].previews.includes("previewHqDisclosure"));
  assert.equal((DECISION_PRESENTATION["province.deployReinforcements"].previews as readonly string[]).includes("previewHqDisclosure"), false);
  assert.equal(DECISION_PRESENTATION["province.deployReinforcements"].passLabel, null);

  // space.declareBattle contextual passLabel & VAR-EO-08 copy
  assert.equal(getContextualPassLabel("space.declareBattle", { targetKind: "pdb" }), "Decline PDB Attack");
  assert.equal(getContextualPassLabel("space.declareBattle", { targetKind: "fleet" }), "Decline Fleet Battle");
  assert.equal(
    getContextualPassLabel("space.declareBattle", { targetKind: "unified" }),
    "Decline Unified Orbital Battle",
  );
  assert.equal(
    getContextualPassLabel("space.declareBattle", {}, { variantFlags: { unifiedOrbitalBattlesAndPdbParticipation: true } }),
    "Decline Unified Orbital Battle",
  );
  assert.match(DECISION_COPY["space.declareBattle"].description, /Step 3.*Step 4.*mutually exclusive/i);
  assert.match(
    getDecisionCopy("space.declareBattle", { variantFlags: { unifiedOrbitalBattlesAndPdbParticipation: true } }).description,
    /VAR-EO-08/i,
  );

  // space.combatPosture optional pass; space.fleetDetachAttack mandatory
  assert.ok(DECISION_PRESENTATION["space.combatPosture"].passLabel !== null);
  assert.equal(DECISION_PRESENTATION["space.fleetDetachAttack"].passLabel, null);

  // previewDominoCascade bindings
  assert.equal((DECISION_PRESENTATION["province.summonSovereign"].previews as readonly string[]).includes("previewDominoCascade"), false);
  assert.ok(DECISION_PRESENTATION["missions.bankOrContinue"].previews.includes("previewDominoCascade"));
  assert.ok(DECISION_PRESENTATION["missions.chooseTarget"].previews.includes("previewDominoCascade"));
  assert.ok(DECISION_PRESENTATION["rebellion.purchase"].previews.includes("previewDominoCascade"));

  // province.orbitalRescue, hq.setupSelect, galactic.questionPrisoner
  assert.deepEqual(DECISION_PRESENTATION["province.orbitalRescue"].previews, [
    "previewMissionSummary",
    "previewItemUse",
  ]);
  assert.deepEqual(DECISION_PRESENTATION["hq.setupSelect"].previews, ["explainPlanetControl"]);
  assert.deepEqual(DECISION_PRESENTATION["galactic.questionPrisoner"].previews, ["explainPlanetControl"]);

  // Tier-aware ops.begin_movement & normative copy L1010-1128
  const provinceBeginCopy = getDecisionCopy("ops.begin_movement", { tier: "province" });
  assert.doesNotMatch(provinceBeginCopy.description, /odd|even|repair 1 eligible/i);
  assert.match(provinceBeginCopy.description, /Force Points/i);

  assert.match(DECISION_COPY["space.allocateLosses"].description, /carrier destruction destroys embarked cargo/i);
  assert.match(DECISION_COPY["space.rakeFire"].description, /Planetary Defense Base/i);
  assert.match(DECISION_COPY["space.loadTransport"].description, /co-located Environ/i);
  assert.match(DECISION_COPY["space.unloadTransport"].description, /co-located Environ/i);
  assert.match(DECISION_COPY["landing.determinedAssault"].description, /-2.*2×/i);
  assert.match(DECISION_COPY["province.summonSovereign"].description, /post-success grant/i);
  assert.match(DECISION_COPY["province.orbitalRescue"].description, /1 guarded prisoner \(either role\)/i);
});

// --- 4. Debrief ---

test("debrief consumes winningPredicateId, counts orbital + drifting prisoners once each, supports retained totals, and maps concession seq", () => {
  const catalog = makeProvinceCatalog({
    victoryConditionAst: {
      terminalPrecedence: ["heg_hq_exposed", "heg_no_insurgent_planets"],
      instantPredicates: [
        {
          id: "heg_hq_exposed",
          winner: "hegemony",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "hq_revealed" },
        },
        {
          id: "heg_no_insurgent_planets",
          winner: "hegemony",
          evaluationWindow: "end_of_hegemony_player_turn",
          condition: { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 },
        },
      ],
    },
  });

  const baseView = {
    ...DECISION_FIXTURES["missions.assign"].observed,
    viewerRole: "insurgent" as const,
    phase: "game_over",
    turn: 5,
    eventCursor: 25,
  };

  // Both Hegemony instant-victory routes resolved distinctly via winningPredicateId
  const viewRoute1 = {
    ...baseView,
    terminalOutcome: {
      winner: "hegemony" as const,
      reason: "instant_victory",
      winningPredicateId: "heg_hq_exposed",
      finalVp: { insurgent: 0, hegemony: 0 },
    },
  };
  const out1 = resolveTerminalOutcome(viewRoute1, catalog, null, { vp: 0, threshold: 5 });
  assert.match(debriefReason(out1, viewRoute1, catalog), /headquarters is exposed/i);

  const viewRoute2 = {
    ...baseView,
    terminalOutcome: {
      winner: "hegemony" as const,
      reason: "instant_victory",
      winningPredicateId: "heg_no_insurgent_planets",
      finalVp: { insurgent: 0, hegemony: 0 },
    },
  };
  const out2 = resolveTerminalOutcome(viewRoute2, catalog, null, { vp: 0, threshold: 5 });
  assert.match(debriefReason(out2, viewRoute2, catalog), /Insurgent side controls exactly 0 planets/i);

  // Orbital + drifting prisoners counted exact once each
  const viewWithSpacePrisoners = {
    ...baseView,
    orbits: {
      planet_01: {
        planetId: "planet_01",
        military: [],
        transports: [],
        missionGroups: [],
        operatives: [
          {
            id: "op_orb_pris",
            role: "insurgent" as const,
            environId: null,
            lane: "prisoner" as const,
            wounds: 0,
            detected: true,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: null,
            possessionCount: null,
            transportId: null,
            guardedById: "unit_heg_1",
          },
        ],
      },
    },
    driftStacks: [
      {
        id: "drift_1",
        systemId: "sys_alpha",
        role: "hegemony" as const,
        driftState: "minor_drift" as const,
        military: [],
        operatives: [
          {
            id: "op_drift_pris",
            role: "insurgent" as const,
            environId: null,
            lane: "prisoner" as const,
            wounds: 0,
            detected: true,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: null,
            possessionCount: null,
            transportId: null,
            guardedById: "unit_heg_2",
          },
          // Duplicate ID to verify exact-once deduplication
          {
            id: "op_orb_pris",
            role: "insurgent" as const,
            environId: null,
            lane: "prisoner" as const,
            wounds: 0,
            detected: true,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: null,
            possessionCount: null,
            transportId: null,
            guardedById: "unit_heg_1",
          },
        ],
      },
    ],
  };
  const pos = finalPosition(viewWithSpacePrisoners, catalog);
  const insFaction = pos.factions.find((f) => f.role === "insurgent")!;
  assert.equal(insFaction.captured, 2);

  // Province event kinds in keyKinds & replayActivity + retained floor totals
  const provEvents: EventLogEntry[] = [
    { seq: 20, turn: 4, phase: "space_combat", kind: "space.raking_fire_resolved", actorRole: "hegemony", summary: "Raking fire", data: {}, causalParentSeq: null },
    { seq: 21, turn: 4, phase: "opposing_search", kind: "hq.swept", actorRole: "hegemony", summary: "HQ sweep", data: {}, causalParentSeq: null },
    { seq: 22, turn: 4, phase: "active_missions", kind: "province.domino_shifted", actorRole: "insurgent", summary: "Domino shift", data: {}, causalParentSeq: null },
  ];
  const concessionView = {
    ...baseView,
    eventCursor: 25,
    terminalOutcome: { winner: "hegemony" as const, reason: "concession", finalVp: { insurgent: 0, hegemony: 0 } },
  };
  const concessionOut = resolveTerminalOutcome(concessionView, catalog, null, { vp: 0, threshold: 5 });
  const replay = buildReplay(provEvents, [], concessionView, catalog, concessionOut, { latestObsSeq: 25 });
  assert.equal(replay.slice(0, 3).every((e) => e.highlight), true);
  // Synthetic concession mapped to latestObsSeq (25), never -1
  assert.equal(replay.at(-1)?.kind, "outcome");
  assert.equal(replay.at(-1)?.seq, 25);

  const actFull = replayActivity(replay);
  assert.match(actFull, /1 combat round/);
  assert.match(actFull, /1 search/);
  assert.match(actFull, /1 political change/);

  const actRetained = replayActivity(replay, {
    replayFloorObsSeq: 15,
    replayFloorTurn: 3,
    totalAuthoritativeActions: 412,
  });
  assert.match(actRetained, /Retained from Turn 3/);
  assert.match(actRetained, /412 total match actions/);
});

// --- 5. Rules Glossary ---

test("rules-glossary enforces tier-aware PDB tooltip, AST-derived Planet tooltip, Mission E dynamic copy, VAR-OB-02, and Province VP values", () => {
  const divergentCatalog = makeProvinceCatalog({
    // Deliberately bogus legacy victorySchedule to prove AST is used instead!
    victorySchedule: {
      insurgentControlledPlanet: 999,
      rebellionPlanet: 888,
      unrestNonRebellionPlanet: 777,
      patrioticPlanet: -666,
      capturedEnemyOperative: 2,
      capturedFriendlyOperative: -2,
      killedEnemyOperative: 1,
      killedFriendlyOperative: -1,
      insurgentIntelObjective: 1,
      hegemonyIntelObjective: -1,
      vpThreshold: 10,
    },
    victoryConditionAst: {
      terminalPrecedence: [],
      instantPredicates: [],
      endOfGameScoring: {
        id: "prov_scoring",
        turnDeadline: 10,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        deadlineScoreThreshold: { role: "insurgent", minScore: 6 },
        schedules: [
          {
            scoringRole: "insurgent",
            subject: { kind: "all_planets" },
            metric: "planets_in_control_state",
            controlStates: ["insurgent_controlled"],
            weight: 3,
          },
          {
            scoringRole: "insurgent",
            subject: { kind: "all_planets" },
            metric: "rebellions_active",
            weight: 2,
          },
        ],
      },
    },
  });

  const planet = DECISION_FIXTURES["missions.assign"].observed.planets![0]!;
  const sysPlanet = divergentCatalog.systems[0]!.planets[0]!;

  // Province PDB tooltip: ZERO odd/even free-repair copy
  const pdbTip = buildPdbTooltip(planet, divergentCatalog);
  const pdbText = JSON.stringify(pdbTip);
  assert.doesNotMatch(pdbText, /Odd Game Turns|Even Game Turns|Repair Parity/i);
  assert.match(pdbText, /Force Points/i);

  // Province Planet tooltip: uses AST (+3 / +2), NOT divergent legacy 999/888
  const planetTip = buildPlanetTooltip({ ...planet, controlState: "insurgent_controlled", actualController: "insurgent" }, sysPlanet, divergentCatalog);
  const planetText = JSON.stringify(planetTip);
  assert.doesNotMatch(planetText, /999|888|777|-666/);
  assert.match(planetText, /Current AST VP: \+3/);
  assert.match(planetText, /Insurgent Controlled \+3/);

  // Mission E dynamic copy
  const missionE = {
    id: "m_sovereign",
    code: "E" as const,
    name: "Engage Sovereign",
    role: "insurgent" as const,
    availableTiers: ["province" as const],
    minLetters: 1,
    maxLetters: 2,
    allowedForCamp: false,
    multiLetterBehavior: "bank_or_continue" as const,
    bonusDrawFormula: { terms: [] },
    assignPrerequisites: [],
    outcomesByLetterCount: {},
  };
  const missionETip = buildMissionTooltip(missionE, 0);
  assert.match(missionETip.subtitle ?? "", /1 friendly \/ 2 neutral/);
  assert.ok(missionETip.details?.some((d) => /Current Effective Requirement: 2 letters/.test(d)));

  // Resolved VAR-OB-02 copy
  const varOb02Catalog = makeProvinceCatalog({
    ruleset: {
      ...divergentCatalog.ruleset,
      variantFlags: {
        ...divergentCatalog.ruleset.variantFlags,
        alternateControlConversion: true,
      },
    },
  });
  assert.equal(
    formatControlConversionRule(varOb02Catalog.ruleset),
    "Rebelling planets convert only when Insurgent military alone is present (defense base status ignored)",
  );
  const sections = getGlossarySections(varOb02Catalog);
  const rebSection = sections.find((s) => s.id === "rebellion_and_control")!;
  assert.ok(
    rebSection.bullets.includes(
      "Rebelling planets convert only when Insurgent military alone is present (defense base status ignored)",
    ),
  );

  // Tier-specific operative VP values
  assert.match(buildDecisionHint("opcombat.resolveDisabled", divergentCatalog), /\+1\/-1 VP.*0 VP/);
  assert.match(buildDecisionHint("opcombat.resolveDisabled", createSyntheticPublicCatalog()), /\+2\/-2 VP.*\+1\/-1 VP/);
});

// --- 6 & 7 & 8. Field Log, Order Guide, Tutorial ---

test("field-log covers every Province/Space/HQ event kind without Other leaks and resolves substitute characters", () => {
  const provinceEventKinds = [
    "province.purchaseUnits",
    "province.upgradePdb",
    "province.deployReinforcements",
    "province.repairPossession",
    "province.summonSovereign",
    "province.orbitalRescue",
    "province.domino_shifted",
    "province.pdb_upgraded",
    "province.units_purchased",
    "space.move",
    "space.hyperjump",
    "space.recoverDrift",
    "space.interceptEntryExit",
    "space.interceptStationary",
    "space.declareBattle",
    "space.nameLeader",
    "space.combatPosture",
    "space.allocateLosses",
    "space.fleetDetachAttack",
    "space.fleet_detach_resolved",
    "space.rakeFire",
    "space.raking_fire_resolved",
    "space.reorganizeOrbit",
    "space.loadTransport",
    "space.unloadTransport",
    "space.transport_unloaded",
    "space.transferCharacters",
    "landing.surfaceMove",
    "landing.surface_moved",
    "landing.blockadeSelect",
    "landing.blockade_resolved",
    "landing.determinedAssault",
    "landing.completed",
    "hq.setupSelect",
    "hq.setup_selected",
    "hq.initiateRelocation",
    "hq.relocation_initiated",
    "hq.relocation_confirmed",
    "hq.sweep",
    "hq.swept",
    "hq.disclosed",
    "hq.mandatory_disclosure",
    "hq.automatic_exclusions",
    "hq.destroyed_tier3",
    "military.hq_sweep_strength_revealed",
    "mission.orbital_rescue",
    "detection.orbital_resolved",
    "custody.prisoner_freed",
    "prisoners.freed",
    "units.eliminated",
    "units.subverted",
  ];
  for (const kind of provinceEventKinds) {
    assert.notEqual(topicFor(kind), "Other", `Event kind "${kind}" leaked into "Other"`);
  }

  // Substitute character resolution in field-log & order-guide
  const baseCatalog = createSyntheticPublicCatalog();
  const subCatalog: PublicCatalog = {
    ...baseCatalog,
    substituteTemplates: [
      {
        id: "tpl_scout",
        name: "Field Scout",
        role: "insurgent",
        combat: 2,
        endurance: 2,
        intelligence: 2,
        leadership: 1,
        diplomacy: 1,
        navigation: 2,
        traits: [],
      },
    ],
    missions: [
      ...baseCatalog.missions,
      {
        id: "m_e",
        code: "E",
        name: "Engage Sovereign",
        role: "insurgent",
        availableTiers: ["province"],
        minLetters: 1,
        maxLetters: 2,
        allowedForCamp: false,
        multiLetterBehavior: "bank_or_continue",
        bonusDrawFormula: { terms: [] },
        assignPrerequisites: [],
        outcomesByLetterCount: {},
      },
    ],
    ruleset: {
      ...baseCatalog.ruleset,
      tier: "province",
      variantFlags: {
        ...baseCatalog.ruleset.variantFlags,
        actionResolutionMode: "dice_table",
        diceBasedMissionResolution: true,
      },
    },
  };

  const view = DECISION_FIXTURES["missions.drawOrStop"].observed;
  const log = buildFieldLog(
    view,
    subCatalog,
    [
      {
        seq: 1,
        turn: 1,
        phase: "active_missions",
        kind: "possession.acquired",
        actorRole: "insurgent",
        summary: "possession.acquired",
        data: { ownerOperativeId: "sub_tpl_scout_7", possessionId: subCatalog.possessions[0]?.id ?? "pos_01" },
        causalParentSeq: null,
      },
    ],
    [],
  );
  assert.match(log[0]!.summary, /Field Scout/);

  // Order guide: substitute resolution + resolveEffectiveMissionMinLetters (neutral loyalty 0 -> 2 letters) + VAR-EO-04 dice mode
  const planet = view.planets![0]!;
  const env = planet.environs[0]!;
  const neutralView = {
    ...view,
    planets: [
      {
        ...planet,
        loyalty: 0 as const,
        environs: [
          {
            ...env,
            missionGroups: [
              {
                id: "grp_E",
                missionCode: "E" as const,
                environId: env.id,
                role: "insurgent" as const,
                isCamp: false,
                memberIds: ["vh_sub_tpl_scout_00000001"],
                aborted: false,
                accumulatedLetters: 1,
              },
            ],
          },
        ],
      },
    ],
  };
  const drawPrompt = {
    ...DECISION_FIXTURES["missions.drawOrStop"].prompt,
    context: { environId: env.id, drawCount: 1, drawLimit: 3 },
  };
  const guideLines = orderGuide(drawPrompt, neutralView, subCatalog, {});
  assert.match(guideLines.join(" "), /36-row dice table/i);
  assert.match(guideLines.join(" "), /Field Scout/);
  assert.match(guideLines.join(" "), /1\/2 letters/);

  // Tutorial tier-awareness & VAR-OB-02
  assert.equal(isTutorialSupportedForTier("star_system"), true);
  assert.equal(isTutorialSupportedForTier("province"), false);
  assert.equal(isTutorialSupportedForTier("galactic"), false);
  assert.equal(createInitialTutorialState(true, "province").enabled, false);
  assert.equal(createInitialTutorialState(true, "star_system").enabled, true);
  assert.match(buildLiveTutorialActionHint(view, null, subCatalog), /Star System/i);

  const varOb02Chapters = getTutorialChapters({
    ...baseCatalog,
    ruleset: {
      ...baseCatalog.ruleset,
      variantFlags: { ...baseCatalog.ruleset.variantFlags, alternateControlConversion: true },
    },
  });
  const ch10 = varOb02Chapters.find((c) => c.id === "lifecycle_victory")!;
  assert.match(
    ch10.keyRule,
    /Rebelling planets convert only when Insurgent military alone is present \(defense base status ignored\)/,
  );
});

// --- 9. Theme Runtime WCAG 7:1 & 3:1 Negative Contrast Fixtures ---

test("theme-runtime enforces WCAG 7:1 text/accent and 3:1 control boundaries across all negative contrast fixtures", () => {
  assert.equal(DEFAULT_INK_DARK, "#0A111C");
  assert.equal(DEFAULT_PANEL, "#18212A");

  // #909090 negative fixture for BOTH faction strokes, --sc-status-ready, and --sc-insurgent-highlight
  const fix909090 = resolveSafeThemeTokens({
    "--sc-insurgent-stroke": "#909090",
    "--sc-hegemony-stroke": "#909090",
    "--sc-status-ready": "#909090",
    "--sc-insurgent-highlight": "#909090",
  });
  assert.equal(fix909090.cssVars["--sp-insurgent"], undefined);
  assert.equal(fix909090.cssVars["--sp-hegemony"], undefined);
  assert.equal(fix909090.cssVars["--sp-ready"], undefined);
  assert.equal(fix909090.cssVars["--sp-gold"], undefined);
  assert.equal(fix909090.warnings.length, 4);

  // #A0A0A0 faction-stroke negative fixture (6.23:1 on #18212A panel < 7.0:1)
  const fixA0A0A0 = resolveSafeThemeTokens({
    "--sc-insurgent-stroke": "#A0A0A0",
    "--sc-hegemony-stroke": "#A0A0A0",
  });
  assert.equal(fixA0A0A0.cssVars["--sp-insurgent"], undefined);
  assert.equal(fixA0A0A0.cssVars["--sp-hegemony"], undefined);
  assert.equal(fixA0A0A0.warnings.length, 2);

  // #AFAFAF --sc-insurgent-highlight negative fixture (6.83:1 on #17283A --sp-surface < 7.0:1)
  const fixAFAFAF = resolveSafeThemeTokens({
    "--sc-insurgent-highlight": "#AFAFAF",
  });
  assert.equal(fixAFAFAF.cssVars["--sp-gold"], undefined);
  assert.equal(fixAFAFAF.warnings.length, 1);

  // #ACACAC --sc-insurgent-highlight negative fixture
  const fixACACAC = resolveSafeThemeTokens({
    "--sc-insurgent-highlight": "#ACACAC",
  });
  assert.equal(fixACACAC.cssVars["--sp-gold"], undefined);
  assert.equal(fixACACAC.warnings.length, 1);

  // #B8C8D6 as primary text rejected against #25475E deck-header gradient start (5.73:1 < 7.0:1)
  // while #B8C8D6 as muted text (--sc-text-secondary) is accepted!
  const fixB8C8D6 = resolveSafeThemeTokens({
    "--sc-text-primary": "#B8C8D6",
    "--sc-text-secondary": "#B8C8D6",
  });
  assert.equal(fixB8C8D6.cssVars["--sp-text"], undefined);
  assert.equal(fixB8C8D6.cssVars["--sp-text-muted"], "#B8C8D6");
  assert.equal(fixB8C8D6.warnings.length, 1);

  // #484848 control border negative fixture (< 3.0:1 against shell/panel)
  const fix484848 = resolveSafeThemeTokens({
    "--sc-border-control": "#484848",
  });
  assert.equal(fix484848.cssVars["--sp-border-control"], undefined);
  assert.equal(fix484848.warnings.length, 1);

  // Valid #7895AE control border passes
  const validBorder = resolveSafeThemeTokens({
    "--sc-border-control": "#7895AE",
  });
  assert.equal(validBorder.cssVars["--sp-border-control"], "#7895AE");
  assert.equal(validBorder.warnings.length, 0);

  // #303030 panel negative fixture: CSS fallback #74B4FF on #303030 is 6.11:1 < 7.0:1 -> rejected back to #18212A!
  const fix303030 = resolveSafeThemeTokens({
    "--sc-surface-panel": "#303030",
  });
  assert.equal(fix303030.cssVars["--sp-panel"], undefined);
  assert.ok(fix303030.warnings.some((w) => /#303030.*#74B4FF|6\.11:1/.test(w)));

  // #757575 alert negative fixture against #0A111C (< 4.5:1)
  const fixAlert = resolveSafeThemeTokens({
    "--sc-status-alert": "#757575",
  });
  assert.equal(fixAlert.cssVars["--sp-alert"], undefined);
  assert.equal(fixAlert.warnings.length, 1);

  // Combined override fixture: --sc-insurgent-highlight: #ACACAC + --sc-surface-shell: #1D252F + --sc-surface-panel: #18212A
  const combined = resolveSafeThemeTokens({
    "--sc-insurgent-highlight": "#ACACAC",
    "--sc-surface-shell": "#1D252F",
    "--sc-surface-panel": "#18212A",
  });
  assert.equal(combined.cssVars["--sp-canvas"], "#1D252F");
  assert.equal(combined.cssVars["--sp-panel"], "#18212A");
  assert.equal(combined.cssVars["--sp-gold"], undefined);
  assert.equal(combined.warnings.length, 1);
  // Fallback gold #F2B94B against resolved surfaces is >= 7.0:1
  assert.ok(computeHexContrastRatio("#F2B94B", combined.cssVars["--sp-canvas"]!) >= 7.0);
  assert.ok(computeHexContrastRatio("#F2B94B", combined.cssVars["--sp-panel"]!) >= 7.0);

  // Pinned valid campaign tokens pass cleanly with 0 warnings
  const pinnedValid = resolveSafeThemeTokens({
    "--sc-surface-shell": "#10161B",
    "--sc-surface-panel": "#18212A",
    "--sc-text-primary": "#EDF2F5",
    "--sc-text-secondary": "#B8C8D6",
    "--sc-insurgent-stroke": "#F0A43A",
    "--sc-hegemony-stroke": "#74B4FF",
    "--sc-status-ready": "#4CC38A",
    "--sc-insurgent-highlight": "#F2B94B",
    "--sc-status-alert": "#FF6FA8",
    "--sc-border-control": "#7895AE",
  });
  assert.equal(pinnedValid.warnings.length, 0);
  assert.equal(pinnedValid.cssVars["--sp-ready"], "#4CC38A");
  assert.equal(pinnedValid.cssVars["--sp-hegemony"], "#74B4FF");
});
