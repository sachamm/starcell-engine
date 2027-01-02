import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../engine/core/client.js";
import type { ObservedStateV2 } from "../../engine/core/observation.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createRulesQuerySet } from "../../engine/rules/queries/index.js";
import { computeEvasionRating, resolveEffectiveMissionMinLetters } from "../../engine/rules/queries/tables.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { buildStarSystemListView, LIST_GROUPS } from "../../engine/ui/view-model/list-view.js";
import {
  attachDeclaredItemsToDraft,
  buildLiveOddsCard,
  readDeclaredItemIds,
} from "../../engine/ui/view-model/live-decision.js";
import { forecastDestinationMissions } from "../../engine/ui/view-model/mission-dossier.js";
import { formatFraction } from "../../engine/ui/view-model/odds-card.js";
import { checkRawCatalogCharacterLookups } from "../../scripts/check-boundaries.js";

const OWNED_COMPONENT_FILES = [
  "engine/ui/app/components/drag.ts",
  "engine/ui/app/components/StarSystemMap.tsx",
  "engine/ui/app/components/ListViewTable.tsx",
  "engine/ui/app/components/RightPanel.tsx",
  "engine/ui/app/components/DecisionDrawer.tsx",
  "engine/ui/app/components/MissionConsole.tsx",
  "engine/ui/app/components/MovementBoard.tsx",
  "engine/ui/app/components/DeploymentPanel.tsx",
  "engine/ui/app/components/AssignmentBoards.tsx",
  "engine/ui/app/components/CombatStage.tsx",
  "engine/ui/app/components/OddsCard.tsx",
  "engine/ui/app/components/FieldLog.tsx",
  "engine/ui/app/components/TutorialOverlay.tsx",
] as const;

function readOwnedSource(relPath: string): string {
  return readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

async function makeProvinceCatalog(overrides: Partial<PublicCatalog> = {}): Promise<PublicCatalog> {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.equal(loaded.ok, true);
  const session = createStarSystemSession(loaded.value, "scn_spark", "w6b4-boards");
  const { catalog: base } = await session.insurgentClient.getView();
  return {
    ...base,
    missions: base.missions.map((m) => ({
      ...m,
      availableTiers: [...new Set([...m.availableTiers, "province" as const])],
    })),
    ruleset: {
      ...base.ruleset,
      tier: "province",
      hqMode: "relocatable_extension",
    },
    ...overrides,
  };
}

function makeBaseObserved(
  catalog: PublicCatalog,
  overrides: Partial<ObservedState> & Partial<Pick<ObservedStateV2, "orbits" | "driftStacks" | "withheldUnits">> = {},
): ObservedState & Partial<Pick<ObservedStateV2, "orbits" | "driftStacks" | "withheldUnits">> {
  return {
    viewerRole: "insurgent",
    campaignId: "test_campaign",
    scenarioId: catalog.scenarioId,
    turn: 1,
    phase: "movement",
    revision: 0,
    pendingDecisions: [],
    knownSecretBaseLocationId: null,
    secretBaseRevealed: false,
    actionCount: 0,
    planets: [],
    visiblePrompts: [],
    deckSummary: {
      drawPileCount: 30,
      discardPileCount: 0,
      resolvingCount: 0,
      reservedBonusCount: 0,
    },
    ...overrides,
  };
}

test("W6B-4: zero raw catalog.characters lookups across all 13 owned UI component files", () => {
  const allViolations = checkRawCatalogCharacterLookups(process.cwd());
  const ownedSet = new Set<string>(OWNED_COMPONENT_FILES);
  const ownedViolations = allViolations.filter((v) =>
    ownedSet.has(v.file.replaceAll("\\", "/")),
  );
  assert.deepEqual(ownedViolations, []);
});

test("W6B-4: OddsCard BigInt overflow fraction and data-zero contract", () => {
  const tinyBigInt = formatFraction({
    numerator: 0,
    denominator: 1,
    exactNumerator: "1",
    exactDenominator: "1000000000000000000000",
  });
  assert.equal(tinyBigInt.percentage, 0);
  assert.equal(tinyBigInt.isZero, false);
  assert.equal(tinyBigInt.fractionText, "1/1000000000000000000000");

  const zeroOrdinary = formatFraction({ numerator: 0, denominator: 6 });
  assert.equal(zeroOrdinary.percentage, 0);
  assert.equal(zeroOrdinary.isZero, true);
  assert.equal(zeroOrdinary.fractionText, "0/6");

  const oddsSrc = readOwnedSource("engine/ui/app/components/OddsCard.tsx");
  assert.match(oddsSrc, /data-zero=\{zero\}/);
  assert.match(oddsSrc, /shouldShowSegmentFraction/);
  assert.match(oddsSrc, /computeBarSegmentWidths/);
  assert.match(oddsSrc, /aria-disabled=/);
});

test("W6B-4: MovementBoard delegates evasion to shared queries/tables.ts and routes forecasts through forecastDestinationMissions", async () => {
  // Shared evasion formula: min(M, N+1) + min(N, M+1)
  assert.equal(computeEvasionRating(3, 2, false), 5);
  assert.equal(computeEvasionRating(4, 2, false), 5);
  assert.equal(computeEvasionRating(4, 2, true), 6);

  const movementSrc = readOwnedSource("engine/ui/app/components/MovementBoard.tsx");
  assert.match(movementSrc, /import \{ computeEvasionRating \} from "\.\.\/\.\.\/\.\.\/rules\/queries\/tables\.js"/);
  assert.doesNotMatch(movementSrc, /Math\.min\(ship\.maneuver,\s*nav\)/);
  assert.match(movementSrc, /forecast\.unknown/);
  assert.match(movementSrc, /dice_table/);

  // Verify forecastDestinationMissions VAR-EO-04 dice mode + explicit Unknown when dice table incomplete
  const baseProvince = await makeProvinceCatalog();
  const catalog: PublicCatalog = {
    ...baseProvince,
    ruleset: {
      ...baseProvince.ruleset,
      variantFlags: {
        ...baseProvince.ruleset.variantFlags,
        actionResolutionMode: "dice_table",
        diceBasedMissionResolution: true,
      },
    },
    actionCards: [],
    expandedDiceRows: [],
  };
  const firstPlanet = catalog.systems[0]!.planets[0]!;
  const firstEnv = firstPlanet.environs[0]!;
  const observed = makeBaseObserved(catalog, {
    planets: [
      {
        id: firstPlanet.id,
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 0,
        pdbLevel: 1,
        pdbStatus: "up",
        coupMarker: false,
        popularSurgeEnvironId: null,
        environs: [
          {
            id: firstEnv.id,
            planetId: firstPlanet.id,
            reactionStatus: "available",
            hasInsurgentCamp: false,
            military: [],
            operatives: [],
            missionGroups: [],
          },
        ],
      },
    ],
  });
  const forecast = forecastDestinationMissions(observed, catalog, firstEnv.id, [], {
    allowLocationOnly: true,
  });
  assert.ok(forecast !== null);
  assert.ok(forecast.unknown.length > 0);
  assert.equal(forecast.unknown[0]!.reason, "Unknown");
  assert.equal(forecast.unknown[0]!.drawMode, "dice_table");
});

test("W6B-4: MissionConsole removes local hypergeometric/regex parsing and supports orbital missionGroups + keyboard reorder", () => {
  const consoleSrc = readOwnedSource("engine/ui/app/components/MissionConsole.tsx");
  assert.doesNotMatch(consoleSrc, /function hypergeometricAtLeastOne/);
  assert.doesNotMatch(consoleSrc, /assignmentForecast/);
  assert.doesNotMatch(consoleSrc, /preview\.value\.bonusDraws \+ \(group\.bonusDrawDelta/);
  assert.match(consoleSrc, /resolveEffectiveMissionMinLetters/);
  assert.match(consoleSrc, /provinceObservation\(observed\)\.orbits/);
  assert.match(consoleSrc, /Move up/);
  assert.match(consoleSrc, /Move down/);
  assert.match(consoleSrc, /Move to position #/);

  // Neutral sovereign requires 2 letters for Mission E
  assert.equal(resolveEffectiveMissionMinLetters({ code: "E", minLetters: 1 }, 0), 2);
  assert.equal(resolveEffectiveMissionMinLetters({ code: "E", minLetters: 1 }, -1), 1);
});

test("W6B-4: DecisionDrawer hub draft-key isolation, orbitalRescue live branch, and per-assignment item isolation", async () => {
  const drawerSrc = readOwnedSource("engine/ui/app/components/DecisionDrawer.tsx");
  assert.match(drawerSrc, /role=\{docked \? "region" : "dialog"\}/);
  assert.match(drawerSrc, /ResizeObserver/);
  assert.match(drawerSrc, /data-outer-scroll=/);
  assert.match(drawerSrc, /role="tablist"/);
  assert.match(drawerSrc, /onFocusHubTab/);
  assert.match(drawerSrc, /buildDrawerDraftKey/);
  assert.match(drawerSrc, /provinceBoardRenderer/);
  assert.match(drawerSrc, /domino-bank-banner/);
  assert.match(drawerSrc, /combat-breakoff-selector/);
  assert.match(drawerSrc, /itemRespondOptOutsByRole/);

  // Verify orbitalRescue branch appears BEFORE missionPlay unavailable-preview fallback
  const orbitalIdx = drawerSrc.indexOf('prompt.kind === "province.orbitalRescue"');
  const missionPlayIdx = drawerSrc.indexOf(": missionPlay\n    ? buildUnavailablePreviewCard");
  assert.ok(orbitalIdx > 0 && missionPlayIdx > 0 && orbitalIdx < missionPlayIdx);

  // Verify live buildLiveOddsCard handles province.orbitalRescue without unavailable fallback
  const catalog = await makeProvinceCatalog();
  const queries = createRulesQuerySet();
  const planet = catalog.systems[0]!.planets[0]!;
  const opDef = catalog.characters.find((c) => c.role === "insurgent")!;
  const shipDef = catalog.transports[0]!;
  const observed = makeBaseObserved(catalog, {
    turn: 2,
    phase: "missions",
    planets: [
      {
        id: planet.id,
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: 0,
        pdbLevel: 1,
        pdbStatus: "up",
        coupMarker: false,
        popularSurgeEnvironId: null,
        environs: planet.environs.map((e) => ({
          id: e.id,
          planetId: planet.id,
          reactionStatus: "available" as const,
          hasInsurgentCamp: false,
          military: [],
          operatives: [],
          missionGroups: [],
        })),
      },
    ],
    orbits: {
      [planet.id]: {
        planetId: planet.id,
        military: [],
        operatives: [
          {
            id: opDef.id,
            role: "insurgent",
            environId: null,
            lane: "mission_stack",
            wounds: 0,
            detected: false,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: [],
            possessionCount: 0,
            transportId: shipDef.id,
            guardedById: null,
          },
        ],
        transports: [],
        missionGroups: [],
      },
    },
  });
  const prompt: VisiblePrompt = {
    promptId: "prm_orbital_rescue_1",
    role: "insurgent",
    kind: "province.orbitalRescue",
    context: {
      planetId: planet.id,
      pilotId: opDef.id,
      transportId: shipDef.id,
    },
  };
  const card = buildLiveOddsCard(
    prompt,
    observed,
    catalog,
    queries,
    { planetId: planet.id, pilotId: opDef.id, transportId: shipDef.id, passengerIds: [] },
    null,
    "Launch Orbital Rescue",
    true,
    null,
  );
  assert.notEqual(card.outcomeBar.label, "Preview unavailable");

  // Verify per-assignment declaredPossessionIds isolation on missions.assign
  const baseDraft = {
    assignments: [
      { environId: planet.environs[0]!.id, missionCode: "D", memberIds: [opDef.id], declaredPossessionIds: ["item_a"] },
      { environId: planet.environs[0]!.id, missionCode: "S", memberIds: ["op_other"], declaredPossessionIds: [] },
    ],
  };
  const updated = attachDeclaredItemsToDraft(baseDraft, ["item_b"], true, "missions.assign", {
    assignmentIndex: 1,
  });
  assert.deepEqual(readDeclaredItemIds("missions.assign", updated, 0), ["item_a"]);
  assert.deepEqual(readDeclaredItemIds("missions.assign", updated, 1), ["item_b"]);
});

test("W6B-4: StarSystemMap, ListViewTable, RightPanel, drag, DeploymentPanel, FieldLog & TutorialOverlay contracts", async () => {
  const mapSrc = readOwnedSource("engine/ui/app/components/StarSystemMap.tsx");
  assert.doesNotMatch(mapSrc, /catalog\.systems\[0\]/);
  assert.match(mapSrc, /MAP_ZOOM_MIN = 50/);
  assert.match(mapSrc, /MAP_ZOOM_MAX = 250/);
  assert.match(mapSrc, /Withheld ×/);
  assert.match(mapSrc, /ascendLocationKey/);

  const listSrc = readOwnedSource("engine/ui/app/components/ListViewTable.tsx");
  assert.match(listSrc, /LIST_GROUPS/);
  assert.match(listSrc, /role="table"/);
  assert.match(listSrc, /role="rowheader"/);
  assert.match(listSrc, /sp-cell-label/);
  assert.match(listSrc, /Withheld/);

  const rightSrc = readOwnedSource("engine/ui/app/components/RightPanel.tsx");
  assert.match(rightSrc, /hqIntelSlot/);
  assert.match(rightSrc, /oncePerGameCreaturesUsed/);
  assert.match(rightSrc, /Permanent Elimination/);
  assert.match(rightSrc, /domino-control-preview/);
  assert.match(rightSrc, /formatControlConversionRule/);

  const dragSrc = readOwnedSource("engine/ui/app/components/drag.ts");
  assert.match(dragSrc, /elementsFromPoint/);
  assert.match(dragSrc, /drag-disambiguation-picker/);

  const deploySrc = readOwnedSource("engine/ui/app/components/DeploymentPanel.tsx");
  assert.match(deploySrc, /personalOffMapRoster/);
  assert.match(deploySrc, /personal-off-map-manifest/);
  assert.match(deploySrc, /aria-disabled=/);

  const logSrc = readOwnedSource("engine/ui/app/components/FieldLog.tsx");
  assert.match(logSrc, /announcementVerbosity/);

  const tutorialSrc = readOwnedSource("engine/ui/app/components/TutorialOverlay.tsx");
  assert.match(tutorialSrc, /announcementVerbosity/);

  // Verify buildStarSystemListView returns all 10 LIST_GROUPS
  const catalog = await makeProvinceCatalog();
  const vm = buildStarSystemListView(makeBaseObserved(catalog), catalog);
  assert.equal(Object.keys(vm.groups).length, LIST_GROUPS.length);
  assert.equal(LIST_GROUPS.length, 10);
});
