import assert from "node:assert/strict";
import test from "node:test";
import { TIER2_DECISION_KINDS } from "../../engine/core/decisions.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../engine/rules/province/session.js";
import type { DecisionKind, ObservedState, PublicCatalog, VisiblePrompt } from "../../engine/core/client.js";
import { createObservationDeltaEvent, toObservedStateV2 } from "../../engine/core/observation.js";
import { decodeScv3SaveEnvelope } from "../../engine/core/replay.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { binomialAtLeastK, createRulesQuerySet, computeReshuffleAwareMissionOdds } from "../../engine/rules/queries/index.js";
import { buildOddsCardFromMissionSummary, buildOddsCardFromOperativeCombat, formatFraction } from "../../engine/ui/view-model/odds-card.js";
import { buildMissionDossier, forecastDestinationMissions, formatMissionOptionSummary } from "../../engine/ui/view-model/mission-dossier.js";
import { buildPersonalOffMapManifest, extractDeploymentRoster } from "../../engine/ui/view-model/deployment.js";
import { buildStarSystemListView, LIST_GROUPS } from "../../engine/ui/view-model/list-view.js";
import { advancePlaybackBeat, createPlaybackState, foldRetainedPlayback, formatBeatSummary,
  formatRetainedHistory, playbackCursorForBeat, seekPlaybackHistory } from "../../engine/ui/view-model/playback.js";
import { activationPhaseOf, attachDeclaredItemsToAction, buildLiveOddsCard, buildOrbitalRescueInput,
  decodeTrustedSoloSaveEnvelope, encodeOpaqueSaveEnvelope, encodeTrustedSoloSaveEnvelope,
  encodeTrustedSoloSaveEnvelopeV3, filterEligibleSelectedItems, formatComposedOptionLabel,
  isTriggerSuppressedForTurn, listEligibleDrawerItemIds, mapProvincePhaseToRailStep,
  normalizeMissionAssignDeclarations, previewLiveDomino, readDeclaredItemIds, resolveUnitName } from "../../engine/ui/view-model/live-decision.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const { observed, catalog } = await createStarSystemSession(loaded.value, "scn_spark", "ui-models").insurgentClient.getView();
const planet = observed.planets![0]!;
const env = planet.environs[0]!;
const def = catalog.characters.find(c => c.role === "insurgent")!;
const model = catalog.possessions[0]!;
const op = { ...observed.planets!.flatMap(p => p.environs.flatMap(e => e.operatives))[0]!,
  id: def.id, role: "insurgent" as const, lane: "mission_stack" as const,
  environId: env.id, ownedPossessionIds: ["a"], disabledThisPhase: false };
const other = { ...op, id: "second", characterDefId: def.id, ownedPossessionIds: ["b"] };
const unit = { kind: "revealed_unit" as const, unitId: "ship", templateId: catalog.units[0]!.id,
  role: op.role, environCombat: 2, spaceCombat: 5, mobile: true };
const area = { military: [unit], operatives: [op], missionGroups: [], transports: [], planetId: planet.id };
const roster = { operativeIds: [op.id, other.id], transportIds: ["transport"], operatives: [op, other] };
const province: PublicCatalog = { ...catalog, ruleset: { ...catalog.ruleset, tier: "province" },
  possessions: ["a", "b"].map(id => ({ ...model, id, modes: [{ ...model.modes[0]!, id: "pass", trigger: "passive",
    activationWindows: [] }] })) };
const view = { ...observed, phase: "active_missions", turnContext: { ...observed.turnContext!, activeTurnRole: op.role },
  planets: [{ ...planet, loyalty: 0 as const, environs: [{ ...env, operatives: [op, other] }] }] };
const prompt = (kind: DecisionKind, context: Record<string, unknown> = {}): VisiblePrompt =>
  ({ kind, context, role: op.role, promptId: "choice" });
const breakdown = { title: "Test", baseLabel: "Base", terms: [], notes: [], finalColumnOrTarget: "2" };
const half = { numerator: 1, denominator: 2 };
const tiny = { numerator: 0, denominator: 1, exactNumerator: "9007199254740993", exactDenominator: "9007199254740993000" };

test("exact fraction components survive overflow and cumulative thresholds do not stack", () => {
  const overflow = formatFraction(binomialAtLeastK(11, 5, 1));
  assert.equal(overflow.fractionText, "106213226945862305/131621703842267136");
  assert.equal(overflow.percentage, 81);
  assert.equal(formatFraction({ numerator: 0, denominator: 6 }).isZero, true);
  assert.equal(formatFraction({ ...tiny, exactNumerator: "0", numerator: 1 }).isZero, true);
  assert.equal(formatFraction({ ...tiny, exactDenominator: "18014398509481986" }).percentage, 50);
  assert.equal(formatFraction({ numerator: 1, denominator: 1000 }).isZero, false);
  const card = buildOddsCardFromMissionSummary({ kind: "exact", value: {
    missionCode: "E", effectiveRequiredLetters: 2, remainingLetters: 2, bonusDraws: 2,
    breakdown, exactFraction: tiny, singleLetterProbabilities: [
      { letters: 1, probability: { numerator: 6, denominator: 6 } }, { letters: 2, probability: tiny }],
  } }, "Confirm");
  assert.match(card.outcomeBar.label, /≥ 2 E · <1%/);
  assert.equal(card.outcomeBar.fractionText, tiny.exactNumerator + "/" + tiny.exactDenominator);
  assert.equal(card.outcomeBar.segments[0]?.isZero, false);
  assert.equal(card.outcomeBar.segments[0]?.exactNumerator, tiny.exactNumerator);
  assert.ok(card.outcomeBar.segments.reduce((n, s) => n + s.percentage, 0) <= 100);
  assert.ok(card.consequences.some(c => c.includes("1 E")));
});

const mission = { ...catalog.missions.find(m => m.role === op.role && m.code === "D")!,
  availableTiers: ["province" as const], code: "E" as const, minLetters: 1, maxLetters: 2,
  multiLetterBehavior: "bank_or_continue" as const, assignPrerequisites: [] };
const deckCatalog = { ...province, missions: [mission, { ...mission, code: "J" as const, locationScope: "orbit_prisoner" as const }] };

test("neutral sovereign dossier, dice rows, incomplete tables and unknown conditions", () => {
  const dice = { ...deckCatalog, expandedDiceRows: catalog.actionCards!.slice(0, 6),
    ruleset: { ...province.ruleset, variantFlags: { ...province.ruleset.variantFlags, diceBasedMissionResolution: true } } };
  const dossier = buildMissionDossier(mission, dice, env.id, view);
  assert.equal(dossier.effectiveMinLetters, 2);
  assert.doesNotMatch(dossier.consequences.join(" "), /May bank/);
  const option = formatMissionOptionSummary(mission, dice, env.id, view);
  assert.match(option, /\/36 dice rows/);
  assert.doesNotMatch(option, /cards here/);
  const result = forecastDestinationMissions(view, dice, env.id, [op.id])!;
  assert.equal(result.eligible.length, 1);
  assert.equal(result.eligible[0]?.minLetters, 2);
  assert.equal(result.eligible[0]?.drawMode, "dice_table");
  assert.equal(result.eligible[0]?.deckTotal, 36);
  assert.equal(forecastDestinationMissions(view, { ...dice, expandedDiceRows: [] }, env.id, [])?.unknown[0]?.hitChancePct, null);
  assert.equal(forecastDestinationMissions(view, { ...dice, missions: [{ ...mission,
    assignPrerequisites: [{ kind: "possession_deck_nonempty" }] }] }, env.id, [])?.unknown[0]?.reason, "Unknown");
});

test("forecast uses the shared exact reshuffle query and reports insufficient deck knowledge", () => {
  for (const size of [1, env.id.length, 30]) {
    const composition = { drawPileSize: size, drawPileHits: 1, discardPileSize: 30 - size, discardPileHits: size === 30 ? 0 : 2 };
    const entry = forecastDestinationMissions(view, deckCatalog, env.id, [op.id],
      { deckCompositionByCode: { E: composition } })!.eligible[0]!;
    assert.deepEqual(entry.exactFraction, computeReshuffleAwareMissionOdds({ ...composition,
      ordinaryDraws: entry.baseDraws, bonusDraws: entry.bonusDraws, minLetters: 2 }));
  }
  assert.equal(forecastDestinationMissions({ ...view, deckSummary: { ...view.deckSummary!, reservedBonusCount: 1 } },
    deckCatalog, env.id, [])!.unknown[0]?.reason, "Unknown");
});

test("deployment uses instance affinity, substitute metadata and owner-only manifests", () => {
  const rosterView = { ...view, pendingOffMapRoster: { insurgent: roster } };
  const staged = extractDeploymentRoster(view, prompt("setup.placeForces", {
    stagingUnits: [{ unitId: "u", templateId: unit.templateId, concealed: false, environAffinity: "wild" }],
    stagingOperatives: [{ operativeId: other.id, characterDefId: def.id, transportId: null, lane: "mission_stack" }],
  }), province);
  assert.equal(staged.units[0]?.environAffinity, "wild");
  assert.equal(staged.operatives[0]?.name, def.name);
  const order = { pilotId: op.id, passengerIds: [other.id], transportId: "transport" };
  assert.equal(buildPersonalOffMapManifest(rosterView, [order])?.deploymentKind, "personal_off_map_manifest");
  assert.equal(buildPersonalOffMapManifest(rosterView, [order, order]), null);
  assert.equal(buildPersonalOffMapManifest({ ...rosterView, viewerRole: "hegemony" }, [order]), null);
});

test("list groups cover multiple systems, stacks, withheld release order, cargo and HQ facts", () => {
  const sys = catalog.systems[0]!;
  const systems = [{ ...sys, planets: [], spaceRoutes: [{ toSystemId: "other", jumpDistance: 1, hazardModifier: 2 }] },
    { ...sys, id: "other", name: "Second" }];
  const full = { ...view, orbits: { [planet.id]: area }, pendingOffMapRoster: { insurgent: roster },
    driftStacks: [{ ...area, id: "drifting", military: [{ ...unit, unitId: "drifter" }] }],
    withheldUnits: [3, 1].map(creationRank => ({ ...unit, originEnvironId: env.id, creationRank })),
    hq: { role: op.role, mode: "fixed_baseline", locationEnvironId: env.id },
    planets: [{ ...view.planets[0]!, environs: [{ ...env, hasInsurgentCamp: true, operatives: [other] }] }] };
  const list = buildStarSystemListView(full, { ...province, systems });
  assert.deepEqual(Object.keys(list.groups), LIST_GROUPS);
  for (const name of LIST_GROUPS) assert.ok(list.groups[name].length, name);
  assert.equal(list.planets[0]?.planetName, sys.planets.find(p => p.id === planet.id)?.name);
  const withheld = list.groups["Military Units"].filter(r => r.status === "Withheld");
  assert.deepEqual(withheld.map(r => r.releaseOrder), [1, 3]);
  assert.equal(withheld[0]?.templateId, unit.templateId);
  assert.equal(withheld[0]?.originEnvironId, env.id);
  assert.equal(list.operatives[0]?.operativeName, def.name);
  for (const id of ["ship", "drifter"]) {
    assert.match(resolveUnitName(province, id, full), /\(2-5\)/);
    assert.match(formatComposedOptionLabel({ label: id }, full, province), /\(2-5\)/);
  }
});

test("retained playback folds ordered observations, clamps seeking and maps concession", () => {
  const base = toObservedStateV2(view, { obsSeq: 4 });
  const middle = { ...base, turn: 2, obsSeq: 5 };
  const end = { ...base, turn: 3, obsSeq: 6 };
  const window = { replayFloorObsSeq: 4, replayFloorTurn: 1, latestObsSeq: 6, baseObservation: base,
    v2Deltas: [createObservationDeltaEvent(middle, end, 6), createObservationDeltaEvent(base, middle, 5)],
    timelineCursorMap: [{ domainEventSeq: 9, obsSeq: 5 }] };
  const paused = seekPlaybackHistory(createPlaybackState(), window, -5);
  assert.equal(paused.historyCursor, 4);
  assert.equal(advancePlaybackBeat(paused), paused);
  assert.equal(seekPlaybackHistory(paused, window, 30).historyCursor, 6);
  assert.equal(seekPlaybackHistory(paused, window, null).paused, false);
  assert.equal(playbackCursorForBeat(window, -1), 6);
  assert.equal(playbackCursorForBeat(window, 9), 5);
  assert.equal(foldRetainedPlayback(window, 5).turn, 2);
  assert.equal(foldRetainedPlayback(window, null).turn, 3);
  assert.equal(formatRetainedHistory(window), "Retained history from Turn 1");
  for (const kind of [...TIER2_DECISION_KINDS, "hq.swept", "hq.disclosed", "space.hyperjump_resolved", "space.raking_fire_resolved",
    "landing.completed", "economy.reinforcementDeferred", "mission.orbital_rescue", "sovereign.summoned"]) {
    const summary = formatBeatSummary(kind, { operativeId: "hidden", outcome: "hidden" });
    assert.ok(summary && summary !== kind && !summary.includes("hidden"));
  }
});

test("legacy and V3 saves round-trip through the host wire format", () => {
  const blob = { formatVersion: 1 as const, checksum: "checksum", encoded: "hidden" };
  const ai = { format: "exportState" as const, agentId: "agent", policyVersion: "1", agentSeed: "private-seed", state: {} };
  const v2 = encodeTrustedSoloSaveEnvelope(blob, ai);
  assert.ok(v2.startsWith("scv2:"));
  const v3 = encodeTrustedSoloSaveEnvelopeV3(blob, ai);
  assert.ok(v3.startsWith("scv3:") && !v3.includes(ai.agentSeed));
  const decoded = decodeScv3SaveEnvelope(v3);
  assert.equal(decoded.tierBodyKind, "star_system_full_genesis");
  assert.equal(decoded.scv2Blob, v2);
  for (const raw of [v3, v2, encodeOpaqueSaveEnvelope(blob)])
    assert.deepEqual(decodeTrustedSoloSaveEnvelope(raw)?.hostBlob, blob);
  assert.deepEqual(decodeTrustedSoloSaveEnvelope(v3)?.aiContinuation, ai);
  assert.equal(decodeTrustedSoloSaveEnvelope(v3.replace(v2, "scv2:AAAA")), null);
  assert.equal(decodeTrustedSoloSaveEnvelope("scv3:{}"), null);
});

test("Province rail and trigger scope follow activation phases", () => {
  assert.equal(mapProvincePhaseToRailStep("space_combat"), "space");
  assert.equal(mapProvincePhaseToRailStep("control_checkpoint_cleanup"), "checkpoint");
  assert.equal(activationPhaseOf("opposing_search"), "search");
  assert.equal(activationPhaseOf("active_missions"), "mission");
  assert.equal(activationPhaseOf("space_combat"), "movement");
  assert.equal(isTriggerSuppressedForTurn({ x: 1 }, "x", 1, "province"), false);
  assert.equal(isTriggerSuppressedForTurn({ x: 1 }, "x", 1), true);
});

test("Province V3 checkpoints stay opaque and restore in the host", () => {
  const pack = loadCampaignPackFromDir("examples/galactic-stress-sandbox");
  assert.ok(pack.ok);
  const campaign = pack.value;
  const scenario = campaign.scenarios.find(s => s.id === "scn_stress_province")!;
  const kernel = composeProvinceKernel({ campaign, ruleset: compileRuleset(scenario.ruleset) });
  const initial = createProvinceInitialState({ campaign, scenarioId: scenario.id, seed: 57 });
  const host = new LocalGameHost(initial, { kernel });
  assert.ok(host.bootstrap().ok);
  const raw = host.exportScv3Save({ slotId: "slot_1", publicationId: "province_ui_test", generation: 1 });
  const decoded = decodeTrustedSoloSaveEnvelope(raw);
  assert.ok(decoded?.provinceEnvelope);
  assert.equal(decoded.provinceEnvelope, raw);
  const restored = new LocalGameHost(initial, { kernel });
  assert.ok(restored.bootstrap().ok);
  restored.importScv3Save(decoded.provinceEnvelope);
  assert.equal(restored.getStateHash(), host.getStateHash());
});

test("one neutral sovereign letter cannot be banked", () => {
  const state = { ...view, planets: [{ ...view.planets[0]!, environs: [{ ...env, missionGroups: [{
    id: "group", missionCode: "E" as const, role: op.role, environId: env.id,
    accumulatedLetters: 1, memberIds: [op.id], aborted: false, isCamp: false,
  }] }] }] };
  const card = buildLiveOddsCard(prompt("missions.bankOrContinue", { environId: env.id, groupId: "group" }),
    state, deckCatalog, createRulesQuerySet(), { decision: "bank" }, null, "Bank", true, null);
  assert.equal(card.commitAction.enabled, false);
  assert.match(card.commitAction.disabledReason!, /More letters/);
});

test("both jump movers use only nested declarations, without mutating the source", () => {
  for (const kind of ["personal_transport", "military_stack"]) {
    const mover = { kind, pilotId: op.id };
    const next = attachDeclaredItemsToAction({ kind: "space.hyperjump", payload: { mover } }, ["a"], true);
    assert.equal("declaredItemIds" in mover, false);
    assert.equal("declaredItemIds" in next.payload, false);
    assert.deepEqual(readDeclaredItemIds(next.kind, next.payload), ["a"]);
    assert.throws(() => readDeclaredItemIds(next.kind, { ...next.payload, declaredItemIds: [] }));
  }
});

const queries = createRulesQuerySet();
function live(p: VisiblePrompt, draft: Record<string, unknown>, overrides: Partial<typeof queries> = {},
  state: ObservedState = view) {
  return buildLiveOddsCard(p, state, province, { ...queries, ...overrides }, draft, null, "Confirm", true, null);
}

test("mission declarations partition by owner and only the selected assignment reaches the forecast", () => {
  const assignments = [op, other].map(o => ({ memberIds: [o.id], environId: env.id, missionCode: "D" }));
  const draft = { assignments, declaredItemIds: ["b", "a"] };
  const normalized = normalizeMissionAssignDeclarations(draft, view, province);
  assert.deepEqual(normalized.map(g => g.declaredPossessionIds), [["a"], ["b"]]);
  assert.throws(() => normalizeMissionAssignDeclarations({ ...draft, assignments: normalized }, view, province));
  const action = attachDeclaredItemsToAction({ kind: "missions.assign", payload: { assignments: normalized } },
    ["b"], true, null, { observed: view, catalog: province });
  assert.deepEqual(action.payload, { assignments: normalized });
  let calls = 0;
  live(prompt("missions.assign"), draft, { previewMissionSummary: (_v, _c, params) => {
    calls++;
    assert.deepEqual(params.memberIds, [other.id]);
    assert.deepEqual(params.declaredItemIds, ["b"]);
    return { kind: "unknown", reason: "not_applicable" };
  } });
  assert.equal(calls, 1);
  assert.deepEqual(listEligibleDrawerItemIds(view, province, prompt("missions.assign"), { assignments }), ["b"]);
});

test("inline items follow participants, location, activation and ownership across all projected areas", () => {
  const empty = { ...view, planets: [] };
  const orbit = { ...empty, orbits: { [planet.id]: area } };
  const drift = { ...empty, driftStacks: [{ ...area, id: "d" }] };
  const waiting = { ...empty, pendingOffMapRoster: { insurgent: roster } };
  const jump = { mover: { pilotId: op.id } };
  for (const state of [orbit, drift, waiting]) {
    assert.deepEqual(listEligibleDrawerItemIds(state, province, prompt("space.hyperjump"), jump), ["a"]);
    const inactive = { ...state, inoperativePossessionIds: ["a"] };
    assert.deepEqual(listEligibleDrawerItemIds(inactive, province, prompt("space.hyperjump"), jump), []);
  }
  assert.deepEqual(listEligibleDrawerItemIds(drift, province, prompt("space.hyperjump"), { ...jump, driftStackId: "elsewhere" }), []);
  assert.deepEqual(listEligibleDrawerItemIds(orbit, province, prompt("space.nameLeader"), { leaderId: op.id }), ["a"]);
  assert.deepEqual(listEligibleDrawerItemIds(orbit, province, prompt("province.orbitalRescue"), { pilotId: op.id, planetId: planet.id }), ["a"]);
  assert.deepEqual(listEligibleDrawerItemIds(view, province, prompt("province.repairPossession"), { repairer: { operativeId: op.id } }), ["a"]);
  assert.deepEqual(listEligibleDrawerItemIds(view, province, prompt("reaction.move"), { operativeId: op.id, originEnvironId: env.id }), ["a"]);
  for (const kind of ["search.declare", "search.respond", "hq.sweep"] as const) {
    const draft = { mode: "character", operativeIds: [op.id], searcherIds: [op.id], searchType: "operative", environId: env.id };
    const items = listEligibleDrawerItemIds(view, province, prompt(kind), draft);
    assert.ok(items.includes("a"));
    assert.deepEqual(listEligibleDrawerItemIds(view, province, prompt(kind), { ...draft, mode: "military" }), []);
    const stale = listEligibleDrawerItemIds(view, province, prompt(kind), { ...draft, environId: "elsewhere" });
    assert.deepEqual(filterEligibleSelectedItems(items, stale), []);
    assert.deepEqual(listEligibleDrawerItemIds(view, province, prompt(kind), { ...draft, declaredItemModes: { a: "missing", b: "missing" } }), []);
  }
});

test("combat declaration and break-off reach the query and capture marks remain distinct", () => {
  const action = attachDeclaredItemsToAction({ kind: "opcombat.posture", payload: { mode: "firefight",
    objective: "capture", activeDefenderIds: [other.id], environId: env.id } }, ["a"], true, null,
    { declaredItemModes: { a: "shield", b: "stale" }, breakOff: "all" });
  assert.deepEqual(action.payload["declaredItemModes"], { a: "shield" });
  assert.equal(action.payload["breakOff"], "all");
  let calls = 0;
  const result = { mode: "firefight" as const, objective: "capture" as const, breakdown, orderedShieldMath: null,
    attackerWoundRange: [0, 1] as const, defenderWoundRange: [0, 1] as const, captureMarkProbability: half, captureProbability: tiny };
  live(prompt("opcombat.posture"), action.payload, { previewOperativeCombatRound: (_v, _c, params) => {
    calls++;
    assert.equal(params.breakOffAttempt, "all");
    assert.deepEqual(Reflect.get(params, "declaredItemModes"), { a: "shield" });
    return { kind: "exact", value: result };
  } });
  assert.equal(calls, 1);
  const card = buildOddsCardFromOperativeCombat({ kind: "exact", value: result }, "Confirm");
  assert.match(card.consequences.join(" "), /Capture mark: 50%/);
  assert.match(card.outcomeBar.label, /Capture <1%/);
});

test("chooser projection controls the verb and orbital rescue has no surface requirement", () => {
  for (const [effect, verb] of [["wound", "Wound"], ["eliminate", "Eliminate"], [undefined, "Select"]]) {
    const state = { ...view, visiblePrompts: [prompt("missions.chooseTarget", { targetEffect: effect })] };
    assert.equal(formatComposedOptionLabel({ label: "Eliminate " + op.id + " (1 of 1)" }, state, province),
      verb + " " + def.name + " (1 of 1)");
  }
  const args = { planetId: planet.id, transportId: "transport", pilotId: op.id,
    passengerIds: [other.id], prisonerId: "prisoner", declaredItemIds: ["a"] };
  const input = buildOrbitalRescueInput(view, province, args);
  assert.deepEqual(input?.location, { kind: "orbit", planetId: planet.id });
  assert.deepEqual(input?.memberIds, [op.id, other.id]);
  let calls = 0;
  live(prompt("province.orbitalRescue"), args, { previewMissionSummary: (_v, _c, params) => {
    calls++;
    assert.deepEqual(params, input);
    assert.equal("environId" in params, false);
    return { kind: "unknown", reason: "not_applicable" };
  } });
  assert.equal(calls, 1);
});

test("Province domino triggers and defense base copy use projected facts", () => {
  const group = { id: "group", missionCode: "D" as const, role: op.role, environId: env.id,
    accumulatedLetters: 2, memberIds: [op.id], aborted: false, isCamp: false };
  const state = { ...view, planets: [{ ...view.planets[0]!, controlState: "hegemony_controlled" as const,
    environs: [{ ...view.planets[0]!.environs[0]!, missionGroups: [group] }] }] };
  for (const kind of ["missions.bankOrContinue", "missions.chooseTarget", "rebellion.purchase"] as const) {
    const card = live(prompt(kind, { planetId: planet.id, environId: env.id, groupId: group.id, family: 1 }), {}, {}, state);
    assert.match(card.consequences.join(" "), /Domino toward Insurgent/);
  }
  const rebellion = { ...state, planets: [{ ...state.planets[0]!, controlState: "rebellion" as const }] };
  const card = live(prompt("province.upgradePdb", { planetId: planet.id }), {}, {}, rebellion);
  assert.match(card.consequences.join(" "), /FP to upgrade/);
  assert.match(card.consequences.join(" "), /Domino toward Insurgent/);
  assert.doesNotMatch(card.consequences.join(" "), /parity|Odd Game|Even Game|Not eligible/);
});

test("domino deduplicates populations, protects capitals and respects authorized homeworld substitutions", () => {
  const system = province.systems[0]!;
  const world = system.planets[0]!;
  const ids = ["source", "colony", "capital", "home", "unrest"];
  const planets = ids.map(id => ({ ...world, id, starFaringPopulations: ["one", "two"],
    isProvincialCapital: id === "capital" }));
  const projected = { ...view, planets: ids.map(id => ({ ...planet, id, loyalty: id === "unrest" ? -2 as const : 0 as const,
    controlState: "hegemony_controlled" as const })) };
  const data = { ...province, systems: [{ ...system, id: "start", provinceId: "region", planets: planets.slice(0, 1) },
    { ...system, id: "remote", provinceId: "region", planets: planets.slice(1) }],
    populationHomeworlds: { one: ["home"], two: ["home"] },
    ruleset: { ...province.ruleset, variantFlags: { ...province.ruleset.variantFlags,
      rebellionPropagationEligibility: true, alternateHomeworldPropagation: true } } };
  const trigger = { sourcePlanetId: "source", family: "rebellion_start_or_stop" as const, direction: "toward_insurgent" as const };
  const preview = previewLiveDomino(projected, data, trigger);
  assert.equal(preview.kind, "exact");
  assert.deepEqual(preview.value.affectedPlanets.map(p => p.planetId), ["colony", "unrest"]);
  assert.ok(preview.value.protectedPlanetIds.includes("capital"));
  const replacement = previewLiveDomino(projected, data, trigger,
    { homeworldSubstitution: { populationId: "one", homeworldPlanetId: "home" } },
    { homeworldSubstitutionEligiblePopIds: ["one"] });
  assert.equal(replacement.kind, "exact");
  assert.deepEqual(replacement.value.affectedPlanets.map(p => p.planetId), ["home"]);
});
