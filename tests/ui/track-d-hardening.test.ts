import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { StarSystemHeuristicAgent } from "../../engine/ai/index.js";
import type { PresentationBeat, ViewUpdate } from "../../engine/core/client.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createRulesQuerySet } from "../../engine/rules/queries/index.js";
import { createStarSystemKernel, createStarSystemSession } from "../../engine/rules/star-system.js";
import {
  advancePlaybackBeat,
  buildLiveOddsCard,
  buildOddsCardFromContinueMission,
  buildOddsCardFromDetection,
  buildOddsCardFromItemUse,
  buildOddsCardFromMissionSummary,
  buildOddsCardFromOperativeCombat,
  buildOddsCardFromSearch,
  buildStarSystemListView,
  createEmptyComposedDraftState,
  createIndependentAgentSeed,
  createPlaybackState,
  createSoloSessionStorageWrapper,
  createTrustedLocalPersistence,
  decodeTrustedSoloSaveEnvelope,
  enqueueViewUpdate,
  filterEligibleSelectedItems,
  formatBeatSummary,
  formatComposedOptionLabel,
  formatLegalActionLabel,
  formatOperativeLaneLabel,
  listEligibleDrawerItemIds,
  resolveBeatDisplaySummary,
  resolveCommitButtonLabel,
  resolveComposedBuilder,
  resolveDecidingRole,
  selectComposedOption,
} from "../../engine/ui/view-model/index.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";

function makeLiveHarness(seed = "track-d-1") {
  const packDir = path.resolve(process.cwd(), "examples", "minimal-sandbox");
  const loaded = loadCampaignPackFromDir(packDir);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load minimal sandbox");
  const campaign = loaded.value;
  const scenario = campaign.scenarios.find((s) => s.id === "scn_flashpoint")!;
  const kernel = createStarSystemKernel(campaign, scenario.ruleset);
  const queries = createRulesQuerySet(kernel.profiles);
  const state = createStarSystemSession(campaign, "scn_flashpoint", seed).host.getStateSnapshot();
  return { campaign, kernel, queries, state };
}

test("U-P2-2: switching environs prunes hidden stale selectedItems before builder resolution & commit", () => {
  const { kernel, state } = makeLiveHarness("u-p2-2");
  const b = state.board!;

  // Put op_ins_01 with ecm_scrambler (on_search_attempt) in env_01, and op_ins_02 with NO items in env_02,
  // with detected enemy operatives in BOTH environs so search.declare can target either environ.
  const customState = {
    ...state,
    phase: "search",
    activeTurnRole: "insurgent" as const,
    board: {
      ...b,
      operatives: {
        ...b.operatives,
        op_ins_01: { ...b.operatives["op_ins_01"]!, environId: "env_01", lane: "mission_stack" as const, disabledThisPhase: false },
        op_ins_02: { ...b.operatives["op_ins_02"]!, environId: "env_02", lane: "mission_stack" as const, disabledThisPhase: false },
        op_heg_01: { ...b.operatives["op_heg_01"]!, environId: "env_01", lane: "mission_stack" as const, detected: true },
        op_heg_02: { ...b.operatives["op_heg_02"]!, environId: "env_02", lane: "mission_stack" as const, detected: true },
      },
      possessions: {
        ...b.possessions,
        ecm_scrambler: {
          ...b.possessions["ecm_scrambler"]!,
          zone: "owned" as const,
          ownerOperativeId: "op_ins_01",
        },
      },
    },
  };
  const host = new LocalGameHost(customState, { kernel });
  const view = host.getRoleView("insurgent");

  const promptEnv1 = {
    promptId: "p_search_1",
    role: "insurgent" as const,
    kind: "search.declare" as const,
    context: { environId: "env_01" },
  };
  const promptEnv2 = {
    promptId: "p_search_2",
    role: "insurgent" as const,
    kind: "search.declare" as const,
    context: { environId: "env_02" },
  };

  // In env_01, ecm_scrambler IS eligible when searching with op_ins_01
  const draftEnv1 = { environId: "env_01", searchType: "operative", searcherIds: ["op_ins_01"] };
  const eligibleEnv1 = listEligibleDrawerItemIds(view.observed, view.catalog, promptEnv1, draftEnv1);
  assert.equal(eligibleEnv1.includes("ecm_scrambler"), true);

  // User selects ecm_scrambler in env_01
  const staleSelected = ["ecm_scrambler"];

  // Now switch to env_02 (where op_ins_02 does NOT own ecm_scrambler)
  const legalEnv2 = kernel.intents.legalFor(view.observed, promptEnv2, view.catalog);
  assert.equal(legalEnv2.mode, "composed");
  let draftState = createEmptyComposedDraftState();
  const desc0 = legalEnv2.builder.describe(draftState.draft);
  const opSearchOpt = desc0.options.find((o) => o.id === "operative")!;
  draftState = selectComposedOption(draftState, desc0.step, opSearchOpt.id, opSearchOpt.label, opSearchOpt.data);

  const baseDraftEnv2 = resolveComposedBuilder(legalEnv2.builder, draftState, [], false).draft;
  const eligibleEnv2 = listEligibleDrawerItemIds(view.observed, view.catalog, promptEnv2, baseDraftEnv2);
  assert.equal(eligibleEnv2.includes("ecm_scrambler"), false);

  // Intersecting selectedItems with eligibleEnv2 drops the stale hidden item BEFORE builder resolution
  const prunedSelected = filterEligibleSelectedItems(staleSelected, eligibleEnv2);
  assert.deepEqual(prunedSelected, []);

  const resolved = resolveComposedBuilder(legalEnv2.builder, draftState, prunedSelected, true);
  assert.equal(resolved.canCommit, true);
  assert.ok(resolved.action !== null);
  assert.equal(resolved.action.payload["declaredItemIds"], undefined);
  assert.equal(
    kernel.intents.validateIntent(view.observed, promptEnv2, resolved.action, view.catalog).valid,
    true,
  );
});

test("U-P2-3: formatBeatSummary surfaces die rolls, outcomes, wounds, and loyalty shifts instead of bare event kinds", () => {
  const catalog = createSyntheticPublicCatalog();

  const searchSummary = formatBeatSummary(
    "search.resolved",
    {
      environId: "env_01",
      searchType: "military",
      searchValue: 5,
      hidingValue: 2,
      die: 4,
      found: true,
    },
    catalog,
  );
  assert.notEqual(searchSummary, "search.resolved");
  assert.match(searchSummary, /Military search/i);
  assert.match(searchSummary, /rolled 4/i);
  assert.match(searchSummary, /Found/i);

  const detSummary = formatBeatSummary(
    "detection.resolved",
    { planetId: "planet_01", die: 5, column: "4", outcome: "Dd" },
    catalog,
  );
  assert.match(detSummary, /rolled 5/i);
  assert.match(detSummary, /Detected & Damaged \(Dd\)/);

  const woundSummary = formatBeatSummary(
    "operative.wounded",
    { operativeId: "op_ins_01", woundsAdded: 2, totalWounds: 3 },
    catalog,
  );
  assert.match(woundSummary, /2 wound\(s\)/i);
  assert.match(woundSummary, /total 3W/i);

  const loyaltySummary = formatBeatSummary(
    "planet.loyalty_shifted",
    { planetId: "planet_01", from: 0, to: -1, coupMarker: true },
    catalog,
  );
  assert.match(loyaltySummary, /Neutral \(0\)/);
  assert.match(loyaltySummary, /Dissent \(-1\)/);
  assert.match(loyaltySummary, /Coup marker/i);

  // Playback integration: a beat whose raw summary is the bare kind gets formatted in both log & announcement
  const initialObserved = DECISION_FIXTURES["ops.move"].observed;
  const bareBeat: PresentationBeat = {
    beatId: "beat_search_1",
    seq: 7,
    kind: "search.resolved",
    actorRole: "hegemony",
    causalParentSeq: null,
    procedureRoot: "search",
    summary: "search.resolved",
    detail: {
      environId: "env_01",
      searchType: "operative",
      searchValue: 4,
      hidingValue: 1,
      die: 3,
      found: true,
    },
    patches: [],
  };
  const update: ViewUpdate<"insurgent"> = {
    view: { role: "insurgent", revision: 2 },
    observed: initialObserved,
    beats: [bareBeat],
  };
  let pb = createPlaybackState("Normal", initialObserved, { role: "insurgent", revision: 1 });
  pb = enqueueViewUpdate(pb, update, catalog);
  pb = advancePlaybackBeat(pb, catalog);
  assert.notEqual(pb.applied[0]?.summary, "search.resolved");
  assert.match(pb.applied[0]?.summary ?? "", /Operative search/i);
  assert.match(pb.applied[0]?.summary ?? "", /rolled 3/i);
  assert.equal(pb.lastAnnouncement, pb.applied[0]?.summary);

  // Pre-authored rich summary is preserved untouched
  assert.equal(
    resolveBeatDisplaySummary("mission.letter_ignored", "R drawn, not counted: loyalty was Dissent (-1)", {}, catalog),
    "R drawn, not counted: loyalty was Dissent (-1)",
  );
});

test("U-P2-8: resolveCommitButtonLabel dynamically tracks selected pass/continue/decline branches", () => {
  assert.equal(
    resolveCommitButtonLabel("missions.bankOrContinue", "Bank Mission Now", {
      kind: "missions.bankOrContinue",
      payload: { decision: "continue" },
    }),
    "Continue Drawing (Push Your Luck)",
  );
  assert.equal(
    resolveCommitButtonLabel("missions.bankOrContinue", "Bank Mission Now", {
      kind: "missions.bankOrContinue",
      payload: { decision: "bank" },
    }),
    "Bank Mission Now",
  );
  assert.equal(
    resolveCommitButtonLabel("reaction.move", "Execute Reaction Move", {
      kind: "reaction.move",
      payload: { pass: true },
    }),
    "Pass Reaction",
  );
  assert.equal(
    resolveCommitButtonLabel("reaction.move", "Execute Reaction Move", {
      kind: "reaction.move",
      payload: { unitId: "u1", destinationEnvironId: "env_02" },
    }),
    "Execute Reaction Move",
  );
  assert.equal(
    resolveCommitButtonLabel("turn.replaceTransport", "Assign Replacement Transport", {
      kind: "turn.replaceTransport",
      payload: { operativeId: null },
    }),
    "Decline Replacement Transport",
  );
  assert.equal(
    resolveCommitButtonLabel("turn.replaceTransport", "Assign Replacement Transport", {
      kind: "turn.replaceTransport",
      payload: { operativeId: "op_heg_01" },
    }),
    "Assign Replacement Transport",
  );
  assert.equal(
    resolveCommitButtonLabel("search.declare", "Launch Search", {
      kind: "search.declare",
      payload: { pass: true },
    }),
    "Skip Search",
  );
  assert.equal(
    resolveCommitButtonLabel("search.declare", "Launch Search", {
      kind: "search.declare",
      payload: { searchType: "military" },
    }),
    "Launch Military Search",
  );
  assert.equal(
    resolveCommitButtonLabel("ops.move", "Commit Move Order", {
      kind: "ops.move",
      payload: { done: true },
    }),
    "End Movement",
  );
});

test("U-P2-9: Start Rebellion conditional copy is restricted strictly to Insurgent D/C on unlocked planets", () => {
  const basePreview = {
    kind: "exact" as const,
    value: {
      missionCode: "D" as const,
      stepsToUnrest: 1,
      bankedShift: 1,
      otherUnlockersRemaining: false,
      drawsRemainingForRebellion: 2,
      summaryNote: "Bank now to unlock Start Rebellion. Continuing keeps it locked for now.",
    },
  };

  // 1. Insurgent D on unlocked planet -> Start Rebellion copy shown
  const insD = buildOddsCardFromContinueMission(basePreview, "Bank", true, null, {
    role: "insurgent",
    loyaltyLocked: false,
    missionName: "Diplomacy",
    accumulatedLetters: 1,
  });
  assert.ok(insD.consequences.some((c) => c.includes("unlock Start Rebellion")));

  // 2. Insurgent C on unlocked planet -> Start Rebellion copy shown
  const insC = buildOddsCardFromContinueMission(
    { kind: "exact", value: { ...basePreview.value, missionCode: "C" } },
    "Bank",
    true,
    null,
    { role: "insurgent", loyaltyLocked: false, missionName: "Coup", accumulatedLetters: 1 },
  );
  assert.ok(insC.consequences.some((c) => c.includes("unlock Start Rebellion")));

  // 3. Hegemony I -> NEVER mentions Start Rebellion or Unrest
  const hegI = buildOddsCardFromContinueMission(
    { kind: "exact", value: { ...basePreview.value, missionCode: "I" } },
    "Bank",
    true,
    null,
    { role: "hegemony", loyaltyLocked: false, missionName: "Interrogation", accumulatedLetters: 1 },
  );
  assert.equal(hegI.outcomeBar.label.includes("Unrest"), false);
  assert.equal(hegI.consequences.some((c) => /Start Rebellion|Unrest/i.test(c)), false);
  assert.ok(hegI.outcomeBar.label.includes("Interrogation (I)"));

  // 4. Hegemony D -> NEVER mentions Start Rebellion
  const hegD = buildOddsCardFromContinueMission(basePreview, "Bank", true, null, {
    role: "hegemony",
    loyaltyLocked: false,
    missionName: "Diplomacy",
    accumulatedLetters: 1,
  });
  assert.equal(hegD.consequences.some((c) => /Start Rebellion/i.test(c)), false);

  // 5. Insurgent D on loyalty-locked planet (Rebellion / Insurgent Controlled) -> NEVER shows Start Rebellion unlock copy
  const lockedD = buildOddsCardFromContinueMission(basePreview, "Bank", true, null, {
    role: "insurgent",
    loyaltyLocked: true,
    missionName: "Diplomacy",
    accumulatedLetters: 1,
  });
  assert.equal(lockedD.consequences.some((c) => /Start Rebellion/i.test(c)), false);
  assert.ok(lockedD.consequences.some((c) => /loyalty is locked/i.test(c)));

  // 5b. Pre-review P2-2: bounded non-unlocker preview preserves known accumulatedLetters separate from bounded shift range
  const boundedHegI = buildOddsCardFromContinueMission(
    {
      kind: "bounded",
      lower: { ...basePreview.value, missionCode: "I", bankedShift: 1 },
      upper: { ...basePreview.value, missionCode: "I", bankedShift: 2 },
    },
    "Bank",
    true,
    null,
    { role: "hegemony", loyaltyLocked: false, missionName: "Interrogation", accumulatedLetters: 3 },
  );
  assert.ok(boundedHegI.outcomeBar.label.includes("3 letter(s) banked"));
  assert.equal(boundedHegI.outcomeBar.label.includes("1–2 letter(s)"), false);
  assert.ok(boundedHegI.consequences.some((c) => c.includes("Estimated shift range: 1–2")));

  // 6. Live buildLiveOddsCard integration for Hegemony I mission group
  const { kernel, queries, state } = makeLiveHarness("u-p2-9-live");
  const host = new LocalGameHost(state, { kernel });
  const view = host.getRoleView("hegemony");
  const observedWithHegI = {
    ...view.observed,
    planets: (view.observed.planets ?? []).map((p, idx) =>
      idx === 0
        ? {
            ...p,
            environs: p.environs.map((e, eIdx) =>
              eIdx === 0
                ? {
                    ...e,
                    missionGroups: [
                      {
                        id: "mg_heg_i",
                        role: "hegemony" as const,
                        environId: e.id,
                        missionCode: "I" as const,
                        memberIds: ["op_heg_01"],
                        isCamp: false,
                        accumulatedLetters: 1,
                        aborted: false,
                      },
                    ],
                  }
                : e,
            ),
          }
        : p,
    ),
  };
  const liveCard = buildLiveOddsCard(
    {
      promptId: "p_bank_heg_i",
      role: "hegemony",
      kind: "missions.bankOrContinue",
      context: { environId: observedWithHegI.planets[0]!.environs[0]!.id, groupId: "mg_heg_i" },
    },
    observedWithHegI,
    view.catalog,
    queries,
    { decision: "bank" },
    { kind: "missions.bankOrContinue", payload: { decision: "bank" } },
    "Bank Mission Now",
    true,
    null,
  );
  assert.equal(liveCard.consequences.some((c) => /Start Rebellion|Unrest/i.test(c)), false);
});

test("U-P2-10: bounded odds render lower–upper ranges across Search, Detection, Operative Combat, Mission Summary, and Item Use", () => {
  const mkBreakdown = (title: string, baseLabel: string, finalColumnOrTarget: string) => ({
    title,
    baseLabel,
    terms: [] as const,
    finalColumnOrTarget,
    notes: [] as const,
  });

  // 1. Bounded Search: NEVER single "Found 67%"
  const boundedSearch = buildOddsCardFromSearch(
    {
      kind: "bounded",
      lower: {
        foundProbability: { numerator: 1, denominator: 6 },
        consumesRng: true,
        breakdown: mkBreakdown("Search Odds", "Search 2 vs Hiding 3", "Roll 6+"),
      },
      upper: {
        foundProbability: { numerator: 4, denominator: 6 },
        consumesRng: true,
        breakdown: mkBreakdown("Search Odds", "Search 5 vs Hiding 3", "Roll 3+"),
      },
    },
    "Launch Search",
  );
  assert.equal(boundedSearch.knowledge.tier, "bounded");
  assert.equal(boundedSearch.outcomeBar.label, "Found 17–67% (1/6–4/6)");
  assert.equal(boundedSearch.outcomeBar.fractionText, "1/6–4/6");
  assert.notEqual(boundedSearch.outcomeBar.label, "Found 67% (4/6)");

  // 2. Bounded Detection
  const boundedDet = buildOddsCardFromDetection(
    {
      kind: "bounded",
      lower: {
        outcomes: { U: { numerator: 2, denominator: 6 }, D: { numerator: 2, denominator: 6 }, Dd: { numerator: 1, denominator: 6 }, E: { numerator: 1, denominator: 6 } },
        breakdown: mkBreakdown("Detection", "Col 2", "Col 2"),
      },
      upper: {
        outcomes: { U: { numerator: 5, denominator: 6 }, D: { numerator: 1, denominator: 6 }, Dd: { numerator: 0, denominator: 6 }, E: { numerator: 0, denominator: 6 } },
        breakdown: mkBreakdown("Detection", "Col 5", "Col 5"),
      },
    },
    "Move",
  );
  assert.equal(boundedDet.outcomeBar.label, "Undetected 33–83% (2/6–5/6)");
  assert.ok(boundedDet.working.finalTarget.includes("Col 2 – Col 5"));

  // 3. Bounded Operative Combat
  const boundedOp = buildOddsCardFromOperativeCombat(
    {
      kind: "bounded",
      lower: { mode: "firefight", objective: "capture", orderedShieldMath: null, attackerWoundRange: [0, 2], defenderWoundRange: [1, 4], captureProbability: { numerator: 1, denominator: 6 }, breakdown: mkBreakdown("Op Combat", "Diff -1", "Col -3") },
      upper: { mode: "firefight", objective: "capture", orderedShieldMath: null, attackerWoundRange: [0, 4], defenderWoundRange: [0, 2], captureProbability: { numerator: 3, denominator: 6 }, breakdown: mkBreakdown("Op Combat", "Diff +2", "Col 0") },
    },
    "Engage",
  );
  assert.equal(boundedOp.outcomeBar.label, "Capture 17–50% (1/6–3/6)");
  assert.ok(boundedOp.working.finalTarget.includes("Col -3 – Col 0"));

  // 4. Bounded Mission Summary (including unequal/reordered letter thresholds matched by `letters`)
  const boundedMission = buildOddsCardFromMissionSummary(
    {
      kind: "bounded",
      lower: { missionCode: "D", bonusDraws: 1, singleLetterProbabilities: [{ letters: 2, probability: { numerator: 1, denominator: 10 } }], breakdown: mkBreakdown("Diplomacy", "3 draws", "1-2 D") },
      upper: { missionCode: "D", bonusDraws: 3, singleLetterProbabilities: [{ letters: 1, probability: { numerator: 7, denominator: 10 } }, { letters: 2, probability: { numerator: 4, denominator: 10 } }], breakdown: mkBreakdown("Diplomacy", "5 draws", "1-2 D") },
    },
    "Assign",
  );
  assert.ok(boundedMission.outcomeBar.label.includes("1–3 bonus draws"));
  assert.ok(boundedMission.consequences.some((c) => c.includes(">= 1 D: 0–70% (0/1–7/10)")));
  assert.ok(boundedMission.consequences.some((c) => c.includes(">= 2 D: 10–40% (1/10–4/10)")));

  // 5. Bounded Item Use
  const boundedItem = buildOddsCardFromItemUse(
    {
      kind: "bounded",
      lower: { possessionId: "personal_shield", modeId: "deflect", privateToViewer: true, breakdownProbability: { numerator: 1, denominator: 6 }, summary: "Deflects 1 wound" },
      upper: { possessionId: "personal_shield", modeId: "deflect", privateToViewer: true, breakdownProbability: { numerator: 2, denominator: 6 }, summary: "Deflects 1 wound" },
    },
    "Declare",
  );
  assert.equal(boundedItem.outcomeBar.label, "Breakdown risk 17–33% (1/6–2/6)");
});

test("U-P2-11: resolveDecidingRole reads observed.pendingDecisions[0]?.role before activeTurnRole", () => {
  const base = DECISION_FIXTURES["ops.move"].observed;
  // Opponent decides during Insurgent's turn (visiblePrompts empty for Insurgent viewer)
  const opponentDeciding = {
    ...base,
    viewerRole: "insurgent" as const,
    turnContext: {
      ...base.turnContext!,
      activeTurnRole: "insurgent" as const,
    },
    visiblePrompts: [],
    pendingDecisions: [{ role: "hegemony" as const, kind: "reaction.move" as const, promptId: "p_rct" }],
  };
  assert.equal(resolveDecidingRole(opponentDeciding), "hegemony");

  // Falls back to activeTurnRole when pendingDecisions and visiblePrompts are empty
  const fallbackTurn = {
    ...opponentDeciding,
    pendingDecisions: [],
    visiblePrompts: [],
  };
  assert.equal(resolveDecidingRole(fallbackTurn), "insurgent");
});

test("U-P2-12: formatLegalActionLabel & formatComposedOptionLabel resolve planet, environ, operative, and unit names from PublicCatalog", () => {
  const { kernel, state } = makeLiveHarness("u-p2-12");
  const b = state.board!;
  const anyInsUnit = Object.values(b.units).find((u) => u.role === "insurgent")!;
  const firstEnvId = Object.values(b.planets)[0]!.environIds[0]!;
  const placedState = {
    ...state,
    board: {
      ...b,
      units: {
        ...b.units,
        [anyInsUnit.id]: { ...anyInsUnit, status: "on_map" as const, environId: firstEnvId, revealed: true },
      },
    },
  };
  const host = new LocalGameHost(placedState, { kernel });
  const view = host.getRoleView("insurgent");
  const catalog = view.catalog;
  const firstPlanet = catalog.systems[0]!.planets[0]!;
  const firstEnv = firstPlanet.environs[0]!;
  const firstOp = catalog.characters[0]!;
  const firstRevealedUnit = (view.observed.planets ?? [])
    .flatMap((p) => p.environs.flatMap((e) => e.military))
    .find((m) => m.kind === "revealed_unit");
  assert.ok(firstRevealedUnit !== undefined && firstRevealedUnit.kind === "revealed_unit");
  const unitTpl = catalog.units.find((u) => u.id === firstRevealedUnit.templateId)!;

  // reaction.move resolves revealed unit name & environ name
  const reactionLabel = formatLegalActionLabel(
    {
      kind: "reaction.move",
      payload: { unitId: firstRevealedUnit.unitId, destinationEnvironId: firstEnv.id },
    },
    catalog,
    view.observed,
  );
  assert.ok(reactionLabel.includes(unitTpl.name));
  assert.ok(reactionLabel.includes(firstEnv.name));
  assert.equal(reactionLabel.includes(firstRevealedUnit.unitId), false);

  // loss.allocate resolves unit names instead of raw unit IDs
  const lossLabel = formatLegalActionLabel(
    { kind: "loss.allocate", payload: { unitIds: [firstRevealedUnit.unitId] } },
    catalog,
    view.observed,
  );
  assert.ok(lossLabel.includes(unitTpl.name));
  assert.equal(lossLabel.includes(firstRevealedUnit.unitId), false);

  // custody.assignGuard resolves unit or operative name
  const guardUnitLabel = formatLegalActionLabel(
    { kind: "custody.assignGuard", payload: { guardId: firstRevealedUnit.unitId } },
    catalog,
    view.observed,
  );
  assert.ok(guardUnitLabel.includes(unitTpl.name));

  // Composed builder option label resolves raw IDs while keeping already-resolved Track B labels intact
  const composedRaw = formatComposedOptionLabel(
    { label: `Deploy ${firstOp.id} to ${firstPlanet.id} / ${firstEnv.id}` },
    view.observed,
    catalog,
  );
  assert.equal(composedRaw, `Deploy ${firstOp.name} to ${firstPlanet.name} / ${firstEnv.name}`);

  const composedAlreadyResolved = formatComposedOptionLabel(
    { label: `${firstPlanet.name} — ${firstEnv.name} (${firstOp.name})` },
    view.observed,
    catalog,
  );
  assert.equal(composedAlreadyResolved, `${firstPlanet.name} — ${firstEnv.name} (${firstOp.name})`);
});

test("U-P2-14: independent CSPRNG agentSeed is decoupled from matchSeed and persisted in continuation wrapper separate from host state hash", async () => {
  // Verify main.tsx uses crypto.getRandomValues and does NOT derive seed from effectiveSeed
  const mainSrc = readFileSync(path.resolve(process.cwd(), "engine", "ui", "app", "main.tsx"), "utf8");
  assert.match(mainSrc, /crypto\.getRandomValues/);
  assert.equal(mainSrc.includes("${effectiveSeed}:ai:"), false);

  const matchSeed = "deterministic-match-seed-42";
  const seed1 = createIndependentAgentSeed((arr) => globalThis.crypto.getRandomValues(arr));
  const seed2 = createIndependentAgentSeed((arr) => globalThis.crypto.getRandomValues(arr));
  assert.match(seed1, /^[0-9a-f]{32}$/);
  assert.match(seed2, /^[0-9a-f]{32}$/);
  assert.notEqual(seed1, seed2);
  assert.notEqual(seed1, matchSeed);
  assert.equal(seed1.includes(matchSeed), false);

  // Verify persistence in save/continuation wrapper separate from matchSeed & host state hash
  const { campaign } = makeLiveHarness("u-p2-14");
  const liveA = createStarSystemSession(campaign, "scn_spark", matchSeed, {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const liveB = createStarSystemSession(campaign, "scn_spark", matchSeed, {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const hashBeforeSave = liveA.host.getStateHash();
  assert.equal(hashBeforeSave, liveB.host.getStateHash());

  const aiA = new StarSystemHeuristicAgent({ id: "heuristic_hegemony", role: "hegemony", seed: seed1 });
  const aiB = new StarSystemHeuristicAgent({ id: "heuristic_hegemony", role: "hegemony", seed: seed2 });
  let restoredSeedB: string | undefined = seed2;

  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mem.set(k, v);
    },
  };

  const persistA = createTrustedLocalPersistence({
    hostStorage: liveA.storageClient,
    aiAgent: aiA,
    agentSeed: { get: () => seed1, set: () => {} },
    agentContinuationBridge: {
      get: () => liveA.host.getAgentContinuation(),
      set: (c) => liveA.host.setAgentContinuation(c),
    },
    getDefaultStorage: () => storage,
  });

  const saved = await persistA.saveToLocalSlot("slot_seed");
  assert.equal(saved.ok, true);
  // Host state hash is unaffected by independent agentSeed
  assert.equal(liveA.host.getStateHash(), hashBeforeSave);

  const decoded = decodeTrustedSoloSaveEnvelope(mem.get("slot_seed")!);
  assert.ok(decoded !== null);
  assert.equal(decoded.aiContinuation?.agentSeed, seed1);

  // Loading into session B restores the persisted agentSeed cleanly
  const persistB = createTrustedLocalPersistence({
    hostStorage: liveB.storageClient,
    aiAgent: aiB,
    agentSeed: {
      get: () => restoredSeedB,
      set: (s) => {
        restoredSeedB = s;
      },
    },
    agentContinuationBridge: {
      get: () => liveB.host.getAgentContinuation(),
      set: (c) => liveB.host.setAgentContinuation(c),
    },
    getDefaultStorage: () => storage,
  });
  const loaded = await persistB.loadFromLocalSlot("slot_seed");
  assert.equal(loaded.ok, true);
  assert.equal(restoredSeedB, seed1);
  assert.equal(liveB.host.getStateHash(), hashBeforeSave);

  // Pre-review P3-4: subsequent AI decisions after load match session A deterministically
  const hegViewA = await liveA.hegemonyClient.getView();
  const hegViewB = await liveB.hegemonyClient.getView();
  const hegPromptA = hegViewA.observed.visiblePrompts?.[0];
  const hegPromptB = hegViewB.observed.visiblePrompts?.[0];
  if (hegPromptA !== undefined && hegPromptB !== undefined) {
    const nextA = aiA.selectDecision({
      observed: hegViewA.observed,
      prompt: hegPromptA,
      legal: liveA.kernel.intents.legalFor(hegViewA.observed, hegPromptA, hegViewA.catalog),
      catalog: hegViewA.catalog,
      queries: liveA.queries,
    });
    const nextB = aiB.selectDecision({
      observed: hegViewB.observed,
      prompt: hegPromptB,
      legal: liveB.kernel.intents.legalFor(hegViewB.observed, hegPromptB, hegViewB.catalog),
      catalog: hegViewB.catalog,
      queries: liveB.queries,
    });
    assert.deepEqual(nextB, nextA);
  }

  // Pre-review P2-1: string-seeded wrappers update their seed on import so re-export carries restored seed A (not stale B)
  const wrapperA = createSoloSessionStorageWrapper(
    liveA.storageClient,
    aiA,
    undefined,
    { get: () => liveA.host.getAgentContinuation(), set: (c) => liveA.host.setAgentContinuation(c) },
    seed1,
  );
  const blobFromA = await wrapperA.exportSave();
  assert.ok(blobFromA.encoded.includes(seed1));

  const wrapperB = createSoloSessionStorageWrapper(
    liveB.storageClient,
    aiB,
    undefined,
    { get: () => liveB.host.getAgentContinuation(), set: (c) => liveB.host.setAgentContinuation(c) },
    seed2,
  );
  await wrapperB.importSave(blobFromA);
  const reExportedFromB = await wrapperB.exportSave();
  assert.ok(reExportedFromB.encoded.includes(seed1));
  assert.equal(reExportedFromB.encoded.includes(seed2), false);

  const strPersistB = createTrustedLocalPersistence({
    hostStorage: liveB.storageClient,
    aiAgent: aiB,
    agentSeed: seed2,
    agentContinuationBridge: {
      get: () => liveB.host.getAgentContinuation(),
      set: (c) => liveB.host.setAgentContinuation(c),
    },
    getDefaultStorage: () => storage,
  });
  const loadStrRes = await strPersistB.loadFromLocalSlot("slot_seed");
  assert.equal(loadStrRes.ok, true);
  const reSavedStr = await strPersistB.saveToLocalSlot("slot_resaved");
  assert.equal(reSavedStr.ok, true);
  const reDecoded = decodeTrustedSoloSaveEnvelope(mem.get("slot_resaved")!);
  assert.equal(reDecoded?.aiContinuation?.agentSeed, seed1);
});

test("U-P2-15 & P3 cleanups: ListViewTable renders mission summary, camp, prisoners, coup marker; prisoner lane never labeled Mission-Ready", () => {
  const catalog = createSyntheticPublicCatalog();
  const baseObserved = DECISION_FIXTURES["ops.move"].observed;
  const observedWithAll = {
    ...baseObserved,
    planets: (baseObserved.planets ?? []).map((p) => ({
      ...p,
      coupMarker: true,
      environs: p.environs.map((e) => ({
        ...e,
        hasInsurgentCamp: true,
        missionGroups: [
          {
            id: "mg_1",
            role: "insurgent" as const,
            environId: e.id,
            missionCode: "D" as const,
            memberIds: ["op_ins_01"],
            isCamp: false,
            accumulatedLetters: 2,
            aborted: false,
          },
        ],
        operatives: [
          ...e.operatives,
          {
            id: "op_ins_prisoner",
            role: "insurgent" as const,
            environId: e.id,
            lane: "prisoner" as const,
            wounds: 1,
            detected: true,
            actedThisTurn: false,
            disabledThisPhase: false,
            ownedPossessionIds: null,
            possessionCount: null,
            transportId: null,
            guardedById: "op_heg_01",
          },
        ],
      })),
    })),
  };

  const lv = buildStarSystemListView(observedWithAll, catalog);
  assert.equal(lv.planets[0]?.coupMarker, true);
  assert.equal(lv.environs[0]?.hasInsurgentCamp, true);
  assert.equal(lv.environs[0]?.prisonerCount, 1);
  assert.match(lv.environs[0]?.missionSummary ?? "", /D \(2 letters\)/);
  assert.equal(formatOperativeLaneLabel("prisoner"), "Prisoner");
  assert.notEqual(formatOperativeLaneLabel("prisoner"), "Mission-Ready");

  const listTableSrc = readFileSync(
    path.resolve(process.cwd(), "engine", "ui", "app", "components", "ListViewTable.tsx"),
    "utf8",
  );
  assert.ok(listTableSrc.includes("Coup Marker"));
  assert.ok(listTableSrc.includes("p.coupMarker"));
  assert.ok(listTableSrc.includes("Missions"));
  assert.ok(listTableSrc.includes("e.missionSummary"));
  assert.ok(listTableSrc.includes("Insurgent Camp"));
  assert.ok(listTableSrc.includes("e.hasInsurgentCamp"));
  assert.ok(listTableSrc.includes("Prisoners"));
  assert.ok(listTableSrc.includes("e.prisonerCount"));

  const rightPanelSrc = readFileSync(
    path.resolve(process.cwd(), "engine", "ui", "app", "components", "RightPanel.tsx"),
    "utf8",
  );
  assert.ok(rightPanelSrc.includes("formatOperativeLaneLabel(op.lane)"));
  assert.equal(
    rightPanelSrc.includes('op.lane === "military_stack" ? "With Military" : "Mission-Ready"'),
    false,
  );

  // Pre-review P2-3: loading branch renders accessible init-error-banner with retry button
  const appSrc = readFileSync(path.resolve(process.cwd(), "engine", "ui", "app", "App.tsx"), "utf8");
  assert.ok(appSrc.includes('data-testid="init-error-banner"'));
  assert.ok(appSrc.includes("Retry Initialization"));
});
