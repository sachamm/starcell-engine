import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { PublicCatalog, Role } from "../../engine/core/client.js";
import type { ObservedStateV2 } from "../../engine/core/observation.js";
import { createRulesQuerySet } from "../../engine/rules/queries/index.js";
import {
  previewDeterminedAssault,
  previewHqDisclosure,
  previewHqRelocation,
  previewHqSweep,
  previewHyperjump,
  previewOrbitalInterception,
  previewOrbitalLanding,
  previewRakingFire,
  previewRepairCheck,
  previewSpaceCombat,
  provinceLossMultiplier,
} from "../../engine/rules/queries/province-queries.js";
import { buildPublicBeliefOverlay } from "../../engine/ui/view-model/public-belief-overlay.js";
import { getContextualPassLabel, getDecisionCopy } from "../../engine/ui/view-model/decision-presentation.js";
import { createSyntheticPublicCatalog } from "../fixtures/observed/index.js";

const COMPONENTS_DIR = path.resolve(process.cwd(), "engine", "ui", "app", "components");

const OWNED_COMPONENT_FILES = [
  "ForceStoreBoard.tsx",
  "ProvinceMap.tsx",
  "OrbitBoxCard.tsx",
  "SpaceMovementBoard.tsx",
  "SpaceCombatStage.tsx",
  "TransitInterruptStage.tsx",
  "CarrierManifestBoard.tsx",
  "LandingBlockadeBoard.tsx",
  "RepairBoard.tsx",
  "HqIntelPanel.tsx",
  "HqSweepBoard.tsx",
  "TurnSequence.tsx",
  "Objectives.tsx",
] as const;

function readComponent(fileName: (typeof OWNED_COMPONENT_FILES)[number]): string {
  const fullPath = path.join(COMPONENTS_DIR, fileName);
  assert.ok(existsSync(fullPath), `Expected component file to exist: ${fileName}`);
  return readFileSync(fullPath, "utf8");
}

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

function makeObservedV2(viewerRole: Role, hq: ObservedStateV2["hq"]): ObservedStateV2 {
  return {
    viewerRole,
    campaignId: "test_campaign",
    scenarioId: "scn_test_province",
    tier: "province",
    obsSeq: 5,
    turn: 2,
    phase: "interplanetary_movement",
    activeTurnRole: "insurgent",
    turnLimit: 12,
    turnSlot: 1,
    playerTurnOrdinal: 3,
    intelObjective: { insurgent: false, hegemony: false },
    planets: [],
    deckSummary: null,
    waitingOn: [],
    hasActiveDecision: true,
    hq,
    terminalOutcome: null,
  };
}

test("W6B-2: all 11 NEW Province UI components + TurnSequence + Objectives exist, export cleanly, and have zero raw catalog.characters lookups", () => {
  const expectedExports: Readonly<Record<(typeof OWNED_COMPONENT_FILES)[number], string>> = {
    "ForceStoreBoard.tsx": "export function ForceStoreBoard",
    "ProvinceMap.tsx": "export function ProvinceMap",
    "OrbitBoxCard.tsx": "export function OrbitBoxCard",
    "SpaceMovementBoard.tsx": "export function SpaceMovementBoard",
    "SpaceCombatStage.tsx": "export function SpaceCombatStage",
    "TransitInterruptStage.tsx": "export function TransitInterruptStage",
    "CarrierManifestBoard.tsx": "export function CarrierManifestBoard",
    "LandingBlockadeBoard.tsx": "export function LandingBlockadeBoard",
    "RepairBoard.tsx": "export function RepairBoard",
    "HqIntelPanel.tsx": "export function HqIntelPanel",
    "HqSweepBoard.tsx": "export function HqSweepBoard",
    "TurnSequence.tsx": "export function TurnSequence",
    "Objectives.tsx": "export function Objectives",
  };

  for (const fileName of OWNED_COMPONENT_FILES) {
    const src = readComponent(fileName);
    assert.ok(
      src.includes(expectedExports[fileName]),
      `${fileName} must export ${expectedExports[fileName]}`,
    );
    assert.equal(
      src.includes("catalog.characters"),
      false,
      `${fileName} must NEVER perform raw catalog.characters lookups (use resolveCharacterDef)`,
    );
    assert.ok(src.includes("sp-"), `${fileName} must follow .sp-* styling conventions`);
    // Boundary safety checks
    assert.equal(src.includes("engine/rules/province"), false, `${fileName} must not import rules/province`);
    assert.equal(src.includes("engine/rules/hq"), false, `${fileName} must not import rules/hq`);
    assert.equal(src.includes("engine/core/state"), false, `${fileName} must not import core/state`);
    assert.equal(src.includes("engine/core/host"), false, `${fileName} must not import core/host`);
    assert.equal(src.includes("node:"), false, `${fileName} must not import node:* modules`);
  }
});

test("W6B-2: TurnSequence integrates Province phase rail labels including static HQ Transit Init and preserves Tier 1 compatibility", () => {
  const src = readComponent("TurnSequence.tsx");
  assert.ok(src.includes("export function getProvincePhaseRailEntries"));
  assert.ok(src.includes('"HQ Transit Init"'));
  assert.ok(src.includes('turnSlot === 1 && hqMode === "relocatable_extension"'));
  assert.ok(src.includes("stationary_interception"));
  assert.ok(src.includes("reinforcements_and_fp"));
  // Backward-compatible optional props
  assert.ok(src.includes("readonly catalog?: PublicCatalog"));
  assert.ok(src.includes("readonly tier?: RulesTier"));
});

test("W6B-2: Objectives renders AST-derived Province victory schedule and instant predicates via explainVictory", () => {
  const src = readComponent("Objectives.tsx");
  assert.ok(src.includes("explainVictory"));
  assert.ok(src.includes("describeProvinceVictorySchedule"));
  assert.ok(src.includes("province-victory-schedule"));
  assert.ok(src.includes("province-instant-predicates"));

  const catalog = makeProvinceCatalog({
    victoryConditionAst: {
      instantPredicates: [
        {
          id: "pred_ins_control",
          winner: "insurgent",
          evaluationWindow: "end_of_game_turn",
          condition: { kind: "controlled_planet_count", role: "insurgent", op: "gte", count: 4 },
        },
      ],
      endOfGameScoring: {
        id: "eog_scoring",
        turnDeadline: 12,
        evaluationWindow: "end_of_game_turn",
        tieBreaker: "hegemony",
        schedules: [
          {
            scoringRole: "insurgent",
            metric: "controlled_planets_weighted",
            subject: { kind: "all_planets" },
            weight: 2,
          },
        ],
        deadlineScoreThreshold: { role: "insurgent", minScore: 6 },
      },
      terminalPrecedence: ["pred_ins_control", "eog_scoring"],
    },
  });
  const queries = createRulesQuerySet();
  const baseView = {
    viewerRole: "insurgent" as const,
    turn: 2,
    phase: "control_checkpoint_victory",
    planets: [],
    turnContext: {
      turn: 2,
      turnLimit: 12,
      activeTurnRole: "insurgent" as const,
      intelObjective: { insurgent: false, hegemony: false },
    },
  };
  const exp = queries.explainVictory(baseView as unknown as Parameters<typeof queries.explainVictory>[0], catalog);
  assert.equal(exp.kind, "exact");
  if (exp.kind === "exact") {
    assert.equal(exp.value.vpThreshold, 6);
  }
});

test("W6B-2: ProvinceMap enforces 50-250% zoom bounds, keyboard navigation, and >= 36px SVG targets", () => {
  const src = readComponent("ProvinceMap.tsx");
  assert.ok(src.includes("PROVINCE_MAP_MIN_ZOOM = 50"));
  assert.ok(src.includes("PROVINCE_MAP_MAX_ZOOM = 250"));
  assert.ok(src.includes("e.shiftKey"));
  assert.ok(src.includes('e.key === "Escape"'));
  assert.ok(src.includes("waypointSystemIds"));
  assert.ok(src.includes('r="22"'));
  assert.ok(src.includes('width="36" height="36"'));
});

test("W6B-2: SpaceCombatStage, TransitInterruptStage, LandingBlockadeBoard, CarrierManifestBoard, ForceStoreBoard, OrbitBoxCard, SpaceMovementBoard, RepairBoard, HqIntelPanel, HqSweepBoard contracts", () => {
  // ForceStoreBoard
  const forceStore = readComponent("ForceStoreBoard.tsx");
  assert.ok(forceStore.includes("previewHqDisclosure"));
  assert.ok(forceStore.includes('"fixed_baseline"'));
  assert.ok(forceStore.includes("force-store-terrain-select"));

  // OrbitBoxCard
  const orbitCard = readComponent("OrbitBoxCard.tsx");
  assert.ok(orbitCard.includes("resolveCharacterDef"));
  assert.ok(orbitCard.includes("battleResolved"));
  assert.ok(orbitCard.includes("Withheld ×"));
  assert.ok(orbitCard.includes("cargoGroups"));

  // SpaceMovementBoard
  const spaceMove = readComponent("SpaceMovementBoard.tsx");
  assert.ok(spaceMove.includes("previewHyperjump"));
  assert.ok(spaceMove.includes("findShortestSpaceRoute"));
  assert.ok(spaceMove.includes("declaredItemIds"));
  assert.ok(spaceMove.includes("space.recoverDrift"));

  // SpaceCombatStage
  const spaceCombat = readComponent("SpaceCombatStage.tsx");
  assert.ok(spaceCombat.includes("getContextualPassLabel"));
  assert.ok(spaceCombat.includes("getDecisionCopy"));
  assert.ok(spaceCombat.includes("previewSpaceCombat"));
  assert.ok(spaceCombat.includes("previewRakingFire"));
  assert.ok(spaceCombat.includes("space.fleetDetachAttack"));
  assert.equal(getContextualPassLabel("space.fleetDetachAttack"), null);
  assert.equal(getContextualPassLabel("space.declareBattle", { targetKind: "pdb" }), "Decline PDB Attack");
  assert.ok(
    getDecisionCopy("space.declareBattle", {
      variantFlags: { unifiedOrbitalBattlesAndPdbParticipation: true },
    }).title.includes("Unified"),
  );

  // TransitInterruptStage
  const transit = readComponent("TransitInterruptStage.tsx");
  assert.ok(transit.includes("previewOrbitalInterception"));
  assert.ok(transit.includes("targetStackHandle"));
  assert.ok(transit.includes("crossingId"));

  // CarrierManifestBoard
  const carrier = readComponent("CarrierManifestBoard.tsx");
  assert.ok(carrier.includes("resolveEffectiveUnitTemplate"));
  assert.ok(carrier.includes("effEnvCombat >= 1"));
  assert.ok(carrier.includes("preMoveLedger"));
  assert.ok(carrier.includes("resolveCharacterDef"));

  // LandingBlockadeBoard
  const landing = readComponent("LandingBlockadeBoard.tsx");
  assert.ok(landing.includes("previewOrbitalLanding"));
  assert.ok(landing.includes("previewDeterminedAssault"));
  assert.ok(landing.includes("Move up"));
  assert.ok(landing.includes("Move down"));
  assert.ok(landing.includes("landing-bounded-preview"));
  assert.equal(provinceLossMultiplier(10n, false, true), 2);
  assert.equal(provinceLossMultiplier(24n, true, true), 4);
  assert.equal(provinceLossMultiplier(44n, true, true), 6);

  // RepairBoard
  const repair = readComponent("RepairBoard.tsx");
  assert.ok(repair.includes("previewRepairCheck"));
  assert.ok(repair.includes("resolveCharacterDef"));
  assert.ok(repair.includes("province.summonSovereign"));
  assert.ok(repair.includes("sovereign_local"));

  // HqIntelPanel & non-interference via buildPublicBeliefOverlay
  const hqIntel = readComponent("HqIntelPanel.tsx");
  assert.ok(hqIntel.includes("buildPublicBeliefOverlay"));
  assert.ok(hqIntel.includes("hq-owner-in-transit-detail"));
  const catalog = makeProvinceCatalog();
  const hegView = makeObservedV2("hegemony", {
    mode: "relocatable_extension",
    role: "hegemony",
    hqExists: true,
    destroyed: false,
    excludedPlanetIds: [],
    immutableFacts: [],
  });
  const hegOverlay = buildPublicBeliefOverlay({ observed: hegView, events: [], catalog });
  assert.equal(hegOverlay.ownerInTransit, null);

  // HqSweepBoard
  const hqSweep = readComponent("HqSweepBoard.tsx");
  assert.ok(hqSweep.includes("explainPlanetControl"));
  assert.ok(hqSweep.includes("previewHqRelocation"));
  assert.ok(hqSweep.includes("previewHqDisclosure"));
  assert.ok(hqSweep.includes("previewHqSweep"));
  assert.ok(hqSweep.includes("filterHqSweepEligibleItems"));
  assert.ok(hqSweep.includes('if (mode === "military") return []'));
});

test("W6B-2: Province queries consumed by the 11 UI components produce deterministic exact results", () => {
  const catalog = makeProvinceCatalog();
  const sys0 = catalog.systems[0]!.id;
  const hj = previewHyperjump({
    systems: catalog.systems,
    fromSystemId: sys0,
    toSystemId: sys0,
    stackNavigationRatings: [2],
  });
  assert.equal(hj.kind, "exact");

  const inter = previewOrbitalInterception({
    kind: "entry_exit",
    allowStationaryOrbitalInterception: false,
    eligibleInterceptorUnitIds: ["u_1"],
    totalInterceptorStrength: 4,
    targetStackStrength: 3,
    alreadyActiveInterceptionStack: false,
  });
  assert.equal(inter.kind, "exact");

  const sc = previewSpaceCombat({
    attackerSpaceStrength: 6,
    defenderSpaceStrength: 3,
    attackerSpaceLeadership: 1,
    defenderSpaceLeadership: 0,
  });
  assert.equal(sc.kind, "exact");

  const rf = previewRakingFire({ pdbLevel: 1, targetStrength: 3 });
  assert.equal(rf.kind, "exact");

  const land = previewOrbitalLanding({ landingUnitIds: ["u_1", "u_2"], opposingOrbitalBlockerCount: 1 });
  assert.equal(land.kind, "exact");

  const da = previewDeterminedAssault({
    declarerRole: "insurgent",
    attackerRole: "insurgent",
    attackingUnitStrengths: [4],
    defenderStrength: 3,
    targetIsPdb: false,
  });
  assert.equal(da.kind, "exact");

  const rep = previewRepairCheck({
    itemKind: "possession",
    damaged: true,
    nonRepairable: false,
    repairerNavigation: 2,
    repairerIntelligence: 3,
    repairerIsElite: false,
  });
  assert.equal(rep.kind, "exact");

  const reloc = previewHqRelocation({
    viewerRole: "insurgent",
    hqMode: "relocatable_extension",
    tier: "province",
    hqDestroyed: false,
    alreadyInTransit: false,
    isStartOfInsurgentCharacterMovement: true,
    cooldownRemainingPlayerTurns: 0,
    insurgentPrivateBalance: 10,
    destinationEligible: true,
    hasEligibleOwnerTransport: true,
  });
  assert.equal(reloc.kind, "exact");

  const disc = previewHqDisclosure({
    kind: "pdb_change",
    viewerRole: "insurgent",
    hqMode: "fixed_baseline",
    wasPreviouslyRevealed: false,
    atHqPlanet: true,
    operation: "raise_level",
  });
  assert.equal(disc.kind, "exact");
  if (disc.kind === "exact") {
    assert.equal(disc.value.resultingHqRevealed, true);
  }

  const sweep = previewHqSweep({
    environId: "env_1",
    isPubliclyHqEligible: true,
    environHidingCapacity: 2,
    environSearchModifier: 0,
    rawSearchStrength: 4,
    mode: "character",
  });
  assert.equal(sweep.kind, "exact");
});
