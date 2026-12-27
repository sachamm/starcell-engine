import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { PresentationBeat, ViewUpdate } from "../../engine/core/client.js";
import { ALL_DECISION_KINDS } from "../../engine/core/decisions.js";
import {
  advancePlaybackBeat,
  applyComposedOptionStep,
  buildOddsCardFromContinueMission,
  buildOddsCardFromDetection,
  buildOddsCardFromItemUse,
  buildOddsCardFromOperativeCombat,
  buildSeatSummaryViewModel,
  buildStarSystemListView,
  createPlaybackState,
  DECISION_COPY,
  DECISION_PRESENTATION,
  decodeOpaqueSaveEnvelope,
  encodeOpaqueSaveEnvelope,
  enqueueViewUpdate,
  findLegalPassAction,
  formatContinueMissionCopy,
  formatExposureWarnings,
  formatHealingReadinessBadge,
  formatLegalActionLabel,
  formatOrderedShieldMath,
  formatPlanetControlLifecycle,
  formatStartRebellionAssignmentHint,
  formatWastedRebellionDrawLog,
  partitionEnvironOperativeLanes,
  setPlaybackSpeed,
  skipAllPlaybackBeats,
} from "../../engine/ui/view-model/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";

test("DECISION_PRESENTATION exhaustively covers all 39 DecisionKinds without hotseat fields", () => {
  assert.equal(ALL_DECISION_KINDS.length, 39);
  const keys = Object.keys(DECISION_PRESENTATION);
  assert.equal(keys.length, 39);

  for (const kind of ALL_DECISION_KINDS) {
    const pres = DECISION_PRESENTATION[kind];
    assert.ok(pres !== undefined, `Missing presentation for ${kind}`);
    assert.ok(["map", "slideover", "inspect", "bar"].includes(pres.surface));
    assert.equal(typeof pres.inlineItemPanel, "boolean");
    assert.ok(pres.previews.length > 0, `Expected >=1 preview for ${kind}`);
    assert.ok(pres.consequenceKeys.length > 0, `Expected >=1 consequenceKey for ${kind}`);
    assert.equal(pres.fixtureId, DECISION_FIXTURES[kind].fixtureId);
    assert.ok(["U1", "U2", "U3", "U4", "U5"].includes(pres.slice));
    assert.equal("annex" in pres, false, `Hotseat annex field forbidden on ${kind}`);
    assert.equal("hotseat" in pres, false, `Hotseat field forbidden on ${kind}`);

    const copy = DECISION_COPY[kind];
    assert.ok(copy.title.length > 0);
    assert.ok(copy.commitLabel.length > 0);
    assert.ok(copy.description.length > 0);
  }

  const summary = buildSeatSummaryViewModel(DECISION_FIXTURES["ops.move"].observed);
  assert.deepEqual(summary.activePromptKinds, ["ops.move"]);
  assert.ok(summary.previewKinds.includes("previewDetectionOdds"));
});

test("playback Skip, Instant, and Normal converge to identical state, log, and breadcrumbs", () => {
  const initialObserved = DECISION_FIXTURES["ops.move"].observed;
  const nextObserved = {
    ...initialObserved,
    revision: 2,
    viewRevision: 2,
    phase: "search",
    visiblePrompts: [],
    pendingDecisions: [],
  };
  const beats: PresentationBeat[] = [
    {
      beatId: "beat_1",
      seq: 1,
      kind: "ops.move.transit",
      actorRole: "insurgent",
      causalParentSeq: null,
      procedureRoot: "ops.move",
      summary: "Transport departed Alpha Prime",
      detail: { from: "env_01" },
      patches: [],
    },
    {
      beatId: "beat_2",
      seq: 2,
      kind: "detection.roll",
      actorRole: "hegemony",
      causalParentSeq: 1,
      procedureRoot: "ops.move",
      summary: "Detection roll: Undetected (U)",
      detail: { die: 2, outcome: "U" },
      patches: [],
    },
    {
      beatId: "beat_3",
      seq: 3,
      kind: "ops.move.arrive",
      actorRole: "insurgent",
      causalParentSeq: 2,
      procedureRoot: "ops.move",
      summary: "Transport arrived at Beta Outpost",
      detail: { to: "env_04" },
      patches: [],
    },
  ];
  const update: ViewUpdate<"insurgent"> = {
    view: { role: "insurgent", revision: 2 },
    observed: nextObserved,
    beats,
  };

  // Normal playback stepped beat by beat
  let normal = createPlaybackState("Normal", initialObserved, { role: "insurgent", revision: 1 });
  normal = enqueueViewUpdate(normal, update);
  assert.equal(normal.inputUnlocked, false);
  assert.equal(normal.queue.length, 3);
  normal = advancePlaybackBeat(normal);
  assert.equal(normal.inputUnlocked, false);
  normal = advancePlaybackBeat(normal);
  assert.equal(normal.inputUnlocked, false);
  normal = advancePlaybackBeat(normal);
  assert.equal(normal.inputUnlocked, true);

  // Skip mode
  let skipped = createPlaybackState("Skip", initialObserved, { role: "insurgent", revision: 1 });
  skipped = enqueueViewUpdate(skipped, update);
  assert.equal(skipped.inputUnlocked, true);

  // Mid-queue skip from Normal
  let midSkip = createPlaybackState("Normal", initialObserved, { role: "insurgent", revision: 1 });
  midSkip = enqueueViewUpdate(midSkip, update);
  midSkip = advancePlaybackBeat(midSkip);
  midSkip = skipAllPlaybackBeats(midSkip);

  // Switch speed to Instant mid-queue
  let switched = createPlaybackState("Fast", initialObserved, { role: "insurgent", revision: 1 });
  switched = enqueueViewUpdate(switched, update);
  switched = setPlaybackSpeed(switched, "Instant");

  assert.deepEqual(skipped.applied, normal.applied);
  assert.deepEqual(skipped.displayedObserved, normal.displayedObserved);
  assert.equal(skipped.lastAnnouncement, normal.lastAnnouncement);
  assert.deepEqual(midSkip.applied, normal.applied);
  assert.deepEqual(switched.applied, normal.applied);
  assert.ok(normal.applied[1]?.breadcrumb.includes("ops.move → #1 Transport departed Alpha Prime → #2 Detection roll: Undetected (U)"));
});

test("odds-card Start Rebellion conditional copy covers all 4 branches (distances 1 & 2, unlocker, 0 draws)", () => {
  // 1. Bank reaches Unrest & draws remain
  assert.equal(
    formatContinueMissionCopy({
      missionCode: "D",
      stepsToUnrest: 1,
      bankedShift: 1,
      otherUnlockersRemaining: false,
      drawsRemainingForRebellion: 2,
      summaryNote: "",
    }),
    "Bank now to unlock Start Rebellion. Continuing keeps it locked for now.",
  );

  // 2. Bank reaches Unrest & 0 draws remain
  assert.equal(
    formatContinueMissionCopy({
      missionCode: "D",
      stepsToUnrest: 1,
      bankedShift: 1,
      otherUnlockersRemaining: false,
      drawsRemainingForRebellion: 0,
      summaryNote: "",
    }),
    "Bank now to reach Unrest (no draws left to complete Start Rebellion this turn).",
  );

  // 3. Bank falls short (distance 2, banked 1), no other unlocker
  assert.equal(
    formatContinueMissionCopy({
      missionCode: "D",
      stepsToUnrest: 2,
      bankedShift: 1,
      otherUnlockersRemaining: false,
      drawsRemainingForRebellion: 2,
      summaryNote: "",
    }),
    "Banking now leaves loyalty 1 step(s) short. Start Rebellion will stay locked.",
  );

  // 4. Bank falls short (distance 2, banked 1), another unlocker active
  assert.equal(
    formatContinueMissionCopy({
      missionCode: "D",
      stepsToUnrest: 2,
      bankedShift: 1,
      otherUnlockersRemaining: true,
      drawsRemainingForRebellion: 2,
      summaryNote: "",
    }),
    "Still 1 step(s) short. Coup/Diplomacy could finish the unlock.",
  );

  assert.equal(
    formatStartRebellionAssignmentHint(2),
    "Unlocks when banked Diplomacy/Coup shifts reach Unrest (2 needed)",
  );
  assert.equal(
    formatWastedRebellionDrawLog("Dissent (-1)"),
    "R drawn, not counted: loyalty was Dissent (-1)",
  );

  const card = buildOddsCardFromContinueMission(
    {
      kind: "exact",
      value: {
        missionCode: "D",
        stepsToUnrest: 1,
        bankedShift: 1,
        otherUnlockersRemaining: false,
        drawsRemainingForRebellion: 2,
        summaryNote: "Ready to unlock.",
      },
    },
    "Bank Diplomacy Now",
  );
  assert.equal(card.commitAction.label, "Bank Diplomacy Now");
  assert.equal(card.knowledge.tier, "exact");
  assert.equal(card.consequences[0], "Bank now to unlock Start Rebellion. Continuing keeps it locked for now.");
});

test("odds-card ordered shield math, popular_surge yield, dual lanes, healing badges, and personal-item marker", () => {
  // Ordered shield math: shield before firefight 2x
  assert.equal(
    formatOrderedShieldMath(3, 1, true),
    "Table 3 → shield −1 = 2 → firefight ×2 = 4",
  );
  assert.equal(formatOrderedShieldMath(3, 1, false), "Table 3 → shield −1 = 2");
  assert.equal(formatOrderedShieldMath(2, 0, true), "Table 2 → firefight ×2 = 4");

  // Planet control lifecycle with popular_surge active (no hardcoded 0 FP)
  const lifecycle = formatPlanetControlLifecycle(
    {
      planetId: "planet_01",
      controlState: "hegemony_controlled",
      actualController: "hegemony",
      loyalty: -1,
      loyaltyLocked: false,
      nextTransitionRequirements: ["Reach Unrest (-2)", "Complete Start Rebellion (R)"],
      nextBaseRepairParity: "even",
      estimatedRebellionYieldFp: 5,
    },
    true,
  );
  assert.equal(lifecycle.controlledNowLabel, "Controlled now by: Hegemony");
  assert.equal(lifecycle.estimatedRebellionYieldFp, 5);
  assert.equal(lifecycle.rebellionYieldLabel, "5 FP (1× Popular Surge active)");
  assert.equal(lifecycle.steps.length, 4);

  // Healing readiness badges
  const heals = formatHealingReadinessBadge({
    operativeId: "op_1",
    eligibleForNaturalHealing: true,
    eligibleForActiveHealing: false,
    reason: "Wounded and idle",
  });
  assert.equal(heals.label, "Heals if idle");
  assert.equal(heals.warnsOnAct, true);

  const acted = formatHealingReadinessBadge({
    operativeId: "op_2",
    eligibleForNaturalHealing: false,
    eligibleForActiveHealing: false,
    reason: "Acted this turn",
  });
  assert.equal(acted.label, "Acted: won't heal");

  // Dual-lane stack split & exposure warnings
  const lanes = partitionEnvironOperativeLanes([
    {
      id: "op_mil",
      role: "insurgent",
      environId: "env_01",
      lane: "military_stack",
      wounds: 0,
      detected: true,
      actedThisTurn: false,
      disabledThisPhase: false,
      ownedPossessionIds: null,
      possessionCount: null,
      transportId: null,
      guardedById: null,
    },
    {
      id: "op_mis",
      role: "insurgent",
      environId: "env_01",
      lane: "mission_stack",
      wounds: 1,
      detected: true,
      actedThisTurn: false,
      disabledThisPhase: false,
      ownedPossessionIds: ["item_shield"],
      possessionCount: null,
      transportId: null,
      guardedById: null,
    },
  ]);
  assert.equal(lanes.withMilitary.length, 1);
  assert.equal(lanes.missionReady.length, 1);

  const warnings = formatExposureWarnings({
    becomesDetected: false,
    clearsDetected: true,
    contagionRisk: true,
    reactionEligible: true,
    notes: [],
  });
  assert.ok(warnings.some((w) => w.includes("Contagion risk")));
  assert.ok(warnings.some((w) => w.includes("Surface clear")));

  // Personal undeclared item visibility badge
  const itemCard = buildOddsCardFromItemUse(
    {
      kind: "exact",
      value: {
        possessionId: "item_personal_shield",
        modeId: "deflect",
        privateToViewer: true,
        breakdownProbability: { numerator: 1, denominator: 6 },
        summary: "Subtract 1 wound before firefight doubling.",
      },
    },
    "Declare Shield",
  );
  assert.equal(itemCard.knowledge.hasPersonalPrivateItems, true);
  assert.equal(itemCard.knowledge.personalVisibilityBadge, "Only you can see this");

  // Unknown tier & operative combat card
  const unknownDet = buildOddsCardFromDetection(
    { kind: "unknown", reason: "concealed_enemy_units" },
    "Move",
  );
  assert.equal(unknownDet.knowledge.tier, "unknown");
  const opCombatCard = buildOddsCardFromOperativeCombat(
    {
      kind: "exact",
      value: {
        mode: "firefight",
        objective: "capture",
        orderedShieldMath: "Table 3 → shield −1 = 2 → firefight ×2 = 4",
        attackerWoundRange: [0, 4],
        defenderWoundRange: [0, 4],
        captureProbability: { numerator: 2, denominator: 6 },
        breakdown: {
          title: "Operative Combat",
          baseLabel: "Diff +1",
          terms: [{ label: "Shield", delta: "-1 wound", privateToViewer: true }],
          finalColumnOrTarget: "Col -1",
          notes: [],
        },
      },
    },
    "Engage",
  );
  assert.equal(opCombatCard.knowledge.personalVisibilityBadge, "Only you can see this");
  assert.ok(opCombatCard.consequences.some((c) => c.includes("Table 3 → shield −1 = 2 → firefight ×2 = 4")));
});

test("list-view projects star system without leaking concealed unit strengths", () => {
  const catalog = createSyntheticPublicCatalog();
  const observed = DECISION_FIXTURES["ops.move"].observed;
  const lv = buildStarSystemListView(observed, catalog);
  assert.equal(lv.planets.length, 1);
  assert.equal(lv.environs.length, 1);
  assert.equal(lv.environs[0]?.militarySummary, "HEG 1 concealed");
  assert.equal(lv.environs[0]?.reactionStatusLabel, "available");
});

test("engine/ui contains zero hotseat constructs and zero axe-core references", () => {
  const uiRoot = path.resolve(process.cwd(), "engine", "ui");
  const forbidden = [
    /\bPublicState\b/,
    /\bPublicClient\b/,
    /privacy\s+curtain/i,
    /axe-core/i,
  ];

  function scanDir(dir: string): void {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        scanDir(full);
      } else if (/\.(ts|tsx|css|html)$/.test(entry)) {
        const text = readFileSync(full, "utf8");
        for (const pattern of forbidden) {
          assert.equal(
            pattern.test(text),
            false,
            `Forbidden pattern ${pattern.source} found in ${full}`,
          );
        }
      }
    }
  }

  scanDir(uiRoot);
});

test("opaque save envelope round-trips cleanly without exposing plaintext secrets", () => {
  const blob = {
    formatVersion: 1 as const,
    encoded: JSON.stringify({
      rng: { algorithm: "xoshiro128ss-v1", seed: "0123456789abcdef0123456789abcdef" },
      hidden: ["unit_heg_line", "personal_shield", "drawPile"],
    }),
    checksum: "abc123def456",
  };

  const stored = encodeOpaqueSaveEnvelope(blob);
  assert.ok(stored.startsWith("scv1:"));
  assert.equal(stored.includes("xoshiro128ss"), false);
  assert.equal(stored.includes("unit_heg_line"), false);
  assert.equal(stored.includes("personal_shield"), false);
  assert.equal(stored.includes("drawPile"), false);

  const decoded = decodeOpaqueSaveEnvelope(stored);
  assert.deepEqual(decoded, blob);
  assert.equal(decodeOpaqueSaveEnvelope("invalid-data"), null);
});

test("live-decision helpers format enumerated labels and find legal pass actions", () => {
  const catalog = createSyntheticPublicCatalog();
  assert.equal(
    formatLegalActionLabel({ kind: "base.fire", payload: { fire: true } }, catalog),
    "Fire Planetary Defenses",
  );
  assert.equal(
    formatLegalActionLabel({ kind: "base.fire", payload: { fire: false } }, catalog),
    "Hold Fire",
  );
  assert.equal(
    formatLegalActionLabel(
      { kind: "opcombat.engage", payload: { mode: "firefight", objective: "capture" } },
      catalog,
    ),
    "Firefight (2× wounds) · Capture (−2 cols)",
  );

  const pass = findLegalPassAction({
    mode: "enumerated",
    actions: [
      { kind: "base.fire", payload: { fire: true } },
      { kind: "base.fire", payload: { fire: false } },
    ],
  });
  assert.deepEqual(pass, { kind: "base.fire", payload: { fire: false } });

  // Multi-step composed ActionBuilder preserves prior step selections across steps
  let draft: Record<string, unknown> = {};
  draft = applyComposedOptionStep(draft, "select_unit", "unit_1", { unitId: "unit_1" });
  draft = applyComposedOptionStep(draft, "select_destination", "env_02", {
    destinationEnvironId: "env_02",
  });
  assert.equal(draft["select_unit"], "unit_1");
  assert.equal(draft["unitId"], "unit_1");
  assert.equal(draft["select_destination"], "env_02");
  assert.equal(draft["destinationEnvironId"], "env_02");
});
