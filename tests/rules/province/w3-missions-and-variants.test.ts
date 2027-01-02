import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG as defaults } from "../../../engine/core/config.js";
import type { Effect, UnitTemplateDef } from "../../../engine/core/campaign.js";
import type { MissionCleanupFrame, MissionEnvironFrame } from "../../../engine/core/frames.js";
import { createRng } from "../../../engine/core/rng.js";
import type { GameState } from "../../../engine/core/state.js";
import type { HandlerServices } from "../../../engine/rules/contracts.js";
import { accumulateGroupBonusDrawDelta, dispatchProvinceAbort, eligibleSubstitutes,
  resolveEligibleDeclaredMissionMode, selectSubversionSpawnTemplate } from "../../../engine/rules/effects/helpers.js";
import { executeEffects } from "../../../engine/rules/effects/interpreter.js";
import { handleMissionEnvironFrame, handleBonusDrawBatchFrame,
  handleMissionCleanupFrame, validateProvinceMissionTarget } from "../../../engine/rules/missions/handlers.js";
import { buildMissionProfile } from "../../../engine/rules/missions/profiles.js";

const enter = { kind: "enter" } as const;
const cleanup: MissionCleanupFrame = { kind: "mission_cleanup", frameId: "cleanup", environId: "e",
  deferredCompletionGroupIds: [], outstandingFailureRollGroupIds: [], cardsRestored: false, finalReshuffleDone: false };
const choice: Effect = { kind: "choose_one", chooser: "phasing", onNoneFeasible: "skip",
  options: [{ id: "one", effects: [] }, { id: "two", effects: [] }] };

function fixture(codes = ["E"], dice = false, expanded = true) {
  const role = "insurgent" as const;
  const section = { letters: ["J"], event: { id: "no_abort_mission", tags: ["no_abort_mission"],
    targetScope: "random_mission_group", effects: [] } };
  const row = { urban: section, special: section, wild: section };
  const missions = codes.map(code => ({ id: "mission_" + code, code, role, minLetters: 1, maxLetters: 2,
    locationScope: code === "J" ? "orbit_prisoner" : "environ", assignPrerequisites: [], availableTiers: ["province"],
    bonusDrawFormula: { terms: [{ kind: "constant", value: Number(code === "J") }] },
    onAbortEffects: [choice], onFailureEffects: [choice], outcomesByLetterCount: {} }));
  const mode = { id: "mode", trigger: "passive", durability: { kind: "permanent", usesPerPhase: 1 },
    effects: [{ kind: "modify_bonus_draws", delta: -1, target: "mission_group" }] };
  const campaign = { missions, units: [], events: Array.from({ length: 30 }, (_, i) => ({ ...row, id: "card_" + i })),
    expandedDiceRows: Array.from({ length: 6 }, () => row),
    possessions: { possessions: [{ id: "item", modes: [mode] }], transports: [{ id: "ship", maneuver: 2, passengers: 3 }] },
    substituteTemplates: [{ id: "replacement", role }], characters: [{ id: "op", navigation: 2, role }],
    sovereigns: [{ homeEnvironId: "e", sovereignConfig: { alignmentEligibility: ["insurgent", "hegemony"] } }],
    galaxy: { systems: [{ planets: [{ id: "p", environs: [{ id: "e", size: 1, actionSection: "urban" }] }] }] } };
  const services = { context: { campaign, ruleset: { config: { ...defaults, tier: "province",
    variantFlags: { ...defaults.variantFlags, permanentOperativeEliminationWithCappedSubs: true,
      diceBasedMissionResolution: dice, expandedMissionEventsAndAbortShield: expanded } } } } } as unknown as HandlerServices;
  const orbit = codes[0] === "J";
  const groups = codes.map((code, i) => ({ id: "grp_" + (9 - i), missionCode: code, role, environId: "e",
    creationOrdinal: i + 1, memberIds: ["op"], declaredPossessionIds: [], completed: false, aborted: false,
    accumulatedLetters: Number(code === "E"), banked: false, isCamp: false,
    ...(orbit && { location: { kind: "orbit", planetId: "p" }, missionDefId: "mission_J" }) }));
  const state = { turn: 1, phase: "mission", activeTurnRole: role, rng: createRng(12), board: {
    province: { sovereigns: {} }, units: {}, allocators: { nextEventSeq: 1, nextFrameSeq: 1, nextPromptSeq: 1, nextEntitySeq: 1 },
    missionGroups: Object.fromEntries([...groups].reverse().map(g => [g.id, g])),
    planets: { p: { id: "p", loyalty: 0, environIds: ["e"], controlState: "hegemony_controlled", pdbStatus: "up" } },
    environs: orbit ? {} : { e: { planetId: "p", missionPhaseFlags: { blockBonusDraws: false, extraBonusDraws: 0 } } },
    possessions: { item: { id: "item", zone: "owned", ownerOperativeId: "op", usedThisPhaseCount: {} } },
    transports: { ship: { id: "ship", role, zone: "in_orbit", planetId: "p", ownerOperativeId: "op" } },
    operatives: { op: { id: "op", role, lane: "mission_stack", activeModifiers: [], environId: orbit ? null : "e",
      ...(orbit && { planetId: "p", transportId: "ship" }) },
      captive: { id: "captive", lane: "prisoner", role, environId: null, planetId: "p" },
      lost: { id: "lost", role, lane: "eliminated" } },
  } } as unknown as GameState;
  const frame: MissionEnvironFrame = { kind: "mission_environ", frameId: "parent", environId: "e", phasingRole: role,
    remainingGroupIds: groups.map(g => g.id), drawCount: 0, drawLimit: 0, stopReason: "completed_limit",
    bonusEligible: true, seenEventIds: [], resolvedConflictGroups: [],
    ...(orbit && { location: { kind: "orbit", planetId: "p" }, missionDefId: "mission_J" }) };
  const ctx = { ruleContext: services.context, actorRole: role, environId: "e", groupId: "grp_9" };
  return { state, services, frame, ctx, mode, campaign, group: state.board!.missionGroups["grp_9"]! };
}

test("group deltas saturate per effect before the final draw floor", () => {
  assert.equal([8, 8, 8, -8].reduce(accumulateGroupBonusDrawDelta, 0), 8);
  assert.equal([-8, -8, -8, 8].reduce(accumulateGroupBonusDrawDelta, 0), -8);
});

test("neutral E fails at one letter and resumes its choice without another loyalty shift", () => {
  const { state, services, group } = fixture();
  assert.equal(buildMissionProfile(state, group as unknown as Record<string, unknown>, services.context).minLetters, 2);
  const result = handleMissionCleanupFrame(state, cleanup, services, enter);
  assert.equal(result.step.kind, "await");
  assert.equal(result.step.frame.kind, "mission_cleanup");
  assert.equal(result.state.board!.planets["p"]!.loyalty, 1);
  const resumed = handleMissionCleanupFrame(result.state, result.step.frame, services,
    { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: "one" } } });
  assert.equal(resumed.step.kind, "continue");
  assert.equal(resumed.state.board!.planets["p"]!.loyalty, 1);
  assert.equal(resumed.state.board!.missionGroups[group.id]!.banked, false);
});

test("a shield absorbs repeated random aborts while a genuine abort fires one deferred choice", () => {
  const { state, ctx, group } = fixture();
  const shield = { ...group, abortShieldActive: true };
  const first = dispatchProvinceAbort(state, shield, ctx, true);
  const second = dispatchProvinceAbort(first.state, shield, ctx, true);
  assert.deepEqual(second.state.events?.map(e => [e.kind, e.visibility]), Array(2).fill(["mission.abort_shield_absorbed", "insurgent"]));
  const aborted = dispatchProvinceAbort(second.state, shield, ctx, false);
  assert.equal(aborted.sideEffects[0]?.kind, "choose_option_prompt");
  const again = dispatchProvinceAbort(aborted.state, aborted.state.board!.missionGroups[group.id]!, ctx, false);
  assert.equal(again.state.board!.planets["p"]!.loyalty, 1);
  assert.equal(again.events.length, 0);
});

const order = (groupIds: readonly string[]) => ({ kind: "action", role: "insurgent",
  action: { kind: "missions.bonusOrder", payload: { groupIds } } } as const);

for (const block of [false, true]) test("three zero-draw groups continue in order, blocked=" + block, () => {
  const { state, frame, services } = fixture(["G", "F", "T"]);
  assert.equal(handleMissionEnvironFrame(state, frame, services, order(["grp_9", "grp_9", "grp_7"])).step.kind, "fault");
  let current = state, parent = frame;
  const ids = [...frame.remainingGroupIds];
  while (ids.length) {
    const prompt = handleMissionEnvironFrame(current, parent, services, enter);
    assert.equal(prompt.step.kind, "await");
    assert.equal(prompt.step.frame.kind, "mission_environ");
    const push = handleMissionEnvironFrame(prompt.state, prompt.step.frame, services, order(ids));
    assert.equal(push.step.kind, "push");
    assert.equal(push.step.child.kind, "bonus_draw_batch");
    assert.equal(push.step.parent.kind, "mission_environ");
    assert.equal(push.step.child.groupId, ids.shift());
    const done = handleBonusDrawBatchFrame(push.state, push.step.child, services, enter);
    assert.equal(done.step.kind, "complete");
    const b = done.state.board!, env = b.environs["e"]!;
    const after = block ? { ...done.state, board: { ...b, environs: { e: { ...env,
      missionPhaseFlags: { ...env.missionPhaseFlags, blockBonusDraws: true } } } } } : done.state;
    const next = handleMissionEnvironFrame(after, push.step.parent, services, { kind: "child_complete", result: done.step.result });
    assert.equal(next.step.kind, "continue");
    assert.equal(next.step.frame.kind, "mission_environ");
    parent = next.step.frame;
    current = next.state;
    if (block) break;
  }
  const end = handleMissionEnvironFrame(current, parent, services, enter);
  assert.equal(end.step.kind, "push");
  assert.equal(end.step.child.kind, "mission_cleanup");
  const first = handleMissionCleanupFrame(end.state, end.step.child, services, enter);
  assert.equal(first.step.kind, "await");
  assert.equal(first.step.decision.mode, "single");
  assert.equal(first.step.decision.prompt.context["groupId"], "grp_9");
});

test("finite passive executes even when reservation is zero, then becomes unavailable", () => {
  const { state, group, frame, services, ctx } = fixture(["G"]);
  assert.equal(resolveEligibleDeclaredMissionMode(state, "item", ctx)?.snapshotOnly, false);
  const b = state.board!;
  const result = handleMissionEnvironFrame({ ...state, board: { ...b, missionGroups: {
    [group.id]: { ...group, declaredPossessionIds: ["item"] } } } }, frame, services, order([group.id]));
  assert.equal(result.state.board!.possessions["item"]!.usedThisPhaseCount["mode"], 1);
  assert.equal(result.state.board!.missionGroups[group.id]!.bonusDrawDelta, 0);
  assert.equal(resolveEligibleDeclaredMissionMode(result.state, "item", ctx), undefined);
  assert.deepEqual(state.rng, result.state.rng);
});

test("substitutes unlock through G, respect living counts, and use instance identities", () => {
  const { state, ctx } = fixture(["G"]);
  const mission = { ...ctx, missionCode: "G" as const };
  assert.equal(eligibleSubstitutes(state, mission).length, 1);
  const recruited = executeEffects([{ kind: "recruit_operative", count: 1 }], state, mission);
  const substitute = Object.values(recruited.state.board!.operatives).find(o => o.isSubstitute);
  assert.equal(substitute?.characterDefId, "replacement");
  assert.equal(eligibleSubstitutes(recruited.state, mission).length, 0);
});

test("T replacement uses terrain and category without fallback", () => {
  for (const terrain of ["urban", "wild", "air", "fire", "liquid", "subterranean"] as const) {
    for (const category of ["insurgent_garrison", "insurgent_mobile"] as const) {
      const unit: UnitTemplateDef = { id: "local", name: "Local", spaceCombat: 0, mobile: false, hiddenStrength: false, forcePointCost: 1, role: "insurgent", environCombat: 1, category,
        unitClass: category === "insurgent_garrison" ? "garrison" : "detachment", availableTiers: ["province"],
        recruitmentSources: ["local_rebellion"], environAffinity: terrain };
      const templates = [{ ...unit, unitClass: "elite" as const }, unit];
      assert.equal(selectSubversionSpawnTemplate(templates, "insurgent", category, terrain, { local: 1 }), unit);
      assert.equal(selectSubversionSpawnTemplate(templates, "insurgent", category, terrain, { local: 0 }), undefined);
    }
  }
});

for (const dice of [true, false]) for (const expanded of [true, false])
  test("orbital J reads all sections and ignores events, dice=" + dice + " expanded=" + expanded, () => {
    const { state, group, services, frame } = fixture(["J"], dice, expanded);
    const game = { ...state, actionDeck: { drawPile: ["card_0"], resolving: [], discardPile: [], reservedBonusBatches: {} } };
    const profile = buildMissionProfile(game, { ...group }, services.context);
    assert.equal(profile.drawLimit, 0);
    assert.equal(profile.bonusDraws, 1);
    const result = handleMissionEnvironFrame(game, frame, services, order([group.id]));
    assert.equal(result.step.kind, "push");
    assert.equal(result.step.child.kind, "bonus_draw_batch");
    const done = handleBonusDrawBatchFrame(result.state, result.step.child, services, enter);
    assert.equal(done.state.board!.operatives["captive"]!.lane, "mission_stack");
    assert.equal(done.state.board!.missionGroups[group.id]!.banked, true);
  });

test("declaration breakdown retains its frozen draw, then blocks reuse", () => {
  const { state, group, frame, services, ctx, mode } = fixture(["G"]);
  Object.assign(mode, { trigger: "on_declare_mission", durability: { kind: "breakdown", rollCadence: "per_use",
    failOn: [1, 2, 3, 4, 5, 6], effectStillApplies: true, returnToDeck: true },
    effects: [{ kind: "modify_bonus_draws", delta: 1, target: "mission_group" }] });
  const game = { ...state, actionDeck: { drawPile: ["card_0", "card_1"], resolving: [], discardPile: [], reservedBonusBatches: {} },
    board: { ...state.board!, missionGroups: { [group.id]: { ...group, declaredPossessionIds: ["item"] } } } };
  const result = handleMissionEnvironFrame(game, frame, services, order([group.id]));
  assert.equal(result.step.kind, "push");
  assert.equal(result.step.child.kind, "bonus_draw_batch");
  assert.equal(result.step.child.reservedCardIds.length, 1);
  assert.equal(result.state.board!.possessions["item"]!.zone, "owned");
  assert.equal(resolveEligibleDeclaredMissionMode(result.state, "item", ctx), undefined);
});

test("substitute retirement drops private references and restores eligibility", () => {
  const { state, ctx } = fixture(["G"]);
  const mission = { ...ctx, missionCode: "G" as const };
  const recruited = executeEffects([{ kind: "recruit_operative", count: 1 }], state, mission).state;
  const id = Object.values(recruited.board!.operatives).find(o => o.isSubstitute)!.id;
  const game = { ...recruited, revealGrants: [{ targetEntityId: id }],
    lastKnownByRole: { insurgent: [{ entityId: id }], hegemony: [{ entityId: id }] } } as unknown as GameState;
  const killed = executeEffects([{ kind: "kill_operatives", scope: "designated_target", count: 1, chooser: "phasing" }],
    game, { ...mission, designatedTargetId: id }).state;
  assert.equal(killed.board!.operatives[id], undefined);
  assert.equal(killed.board!.retiredSubstituteCountByRole?.insurgent, 1);
  assert.deepEqual(killed.lastKnownByRole, { insurgent: [], hegemony: [] });
  assert.deepEqual(killed.revealGrants, []);
  assert.equal(eligibleSubstitutes(killed, mission).length, 1);
});

test("target branches keep counted, grouped, mandatory and quota choices disjoint", () => {
  const base = { eligibleTargetIds: ["a", "b"] };
  assert.ok(validateProvinceMissionTarget({ ...base, targetKind: "operative", requiredCount: 1 }, { targetId: "a" }));
  const grouped = { ...base, targetKind: "unit", subvertOptions: [{ count: 2, unitIds: ["a", "b"] }] };
  assert.ok(validateProvinceMissionTarget(grouped, { unitIds: ["a", "b"] }));
  assert.ok(!validateProvinceMissionTarget(grouped, { unitIds: ["a", "a"] }));
  const sovereign = { ...base, targetKind: "sovereign_assassination" };
  assert.ok(validateProvinceMissionTarget(sovereign, { targetId: "b" }));
  assert.ok(!validateProvinceMissionTarget(sovereign, { pass: true }));
  const domino = { ...base, targetKind: "domino_targets", canPass: true, systemTargetsRemaining: 1 };
  assert.ok(validateProvinceMissionTarget(domino, { pass: true }));
  assert.ok(validateProvinceMissionTarget(domino, { targetId: "b", quotaSource: "system" }));
  assert.ok(!validateProvinceMissionTarget(domino, { targetId: "a" }));
});

for (const expanded of [true, false]) test("ordinary dice retain their event cursor, expanded=" + expanded, () => {
  const { state, frame, services, group } = fixture(["G"], true, expanded);
  const rolled = handleMissionEnvironFrame(state, { ...frame, drawLimit: 1, stopReason: null }, services,
    { kind: "action", role: "insurgent", action: { kind: "missions.drawOrStop", payload: { decision: "draw" } } });
  assert.equal(rolled.step.kind, "continue");
  assert.equal(rolled.step.frame.kind, "mission_environ");
  const event = handleMissionEnvironFrame(rolled.state, structuredClone(rolled.step.frame), services, enter);
  assert.equal(event.step.kind, "continue");
  assert.equal(event.step.frame.kind, "mission_environ");
  assert.equal("abortShieldActive" in event.state.board!.missionGroups[group.id]!, expanded);
  const done = handleMissionEnvironFrame(event.state, event.step.frame, services, enter);
  assert.equal(done.step.kind, "continue");
  assert.equal(done.state.actionDeck, undefined);
});

test("last-member loss bypasses shields and resumes deferred abort effects in cleanup", () => {
  const { state, group, services } = fixture();
  const b = state.board!;
  const shield = { ...group, abortShieldActive: true };
  const game = { ...state, board: { ...b, missionGroups: { [group.id]: shield },
    operatives: { ...b.operatives, op: { ...b.operatives["op"]!, lane: "eliminated" as const } } } };
  const start = handleMissionCleanupFrame(game, cleanup, services, enter);
  assert.equal(start.step.kind, "await");
  assert.equal(start.step.frame.kind, "mission_cleanup");
  assert.equal(start.state.board!.missionGroups[group.id]!.aborted, true);
  const result = handleMissionCleanupFrame(start.state, start.step.frame, services,
    { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: "two" } } });
  assert.equal(result.step.kind, "continue");
  assert.equal(result.step.frame.kind, "mission_cleanup");
  const done = handleMissionCleanupFrame(result.state, result.step.frame, services, enter);
  assert.equal(done.step.kind, "complete");
  assert.equal(done.state.board!.planets["p"]!.loyalty, 1);
  assert.equal(done.state.events!.filter(e => e.kind === "mission.aborted").length, 1);
});

for (const expanded of [true, false]) test("bonus dice honor the event flag, expanded=" + expanded, () => {
  const { state, services, frame, group, campaign } = fixture(["G"], true, expanded);
  campaign.missions[0]!.bonusDrawFormula.terms[0]!.value = 2;
  const push = handleMissionEnvironFrame(state, frame, services, order([group.id]));
  assert.equal(push.step.kind, "push");
  assert.equal(push.step.child.kind, "bonus_draw_batch");
  let result = handleBonusDrawBatchFrame(push.state, push.step.child, services, enter);
  for (let i = 0; i < 12 && result.step.kind === "continue"; i++) {
    assert.equal(result.step.frame.kind, "bonus_draw_batch");
    result = handleBonusDrawBatchFrame(result.state, structuredClone(result.step.frame), services, enter);
  }
  assert.equal(result.step.kind, "complete");
  assert.equal("abortShieldActive" in result.state.board!.missionGroups[group.id]!, expanded);
});

test("in-transit operatives count against the substitute cap", () => {
  const { state, campaign, ctx } = fixture(["G"]);
  Object.assign(campaign, { substituteCapsByRole: { insurgent: { maxTotalOperatives: 3, maxConcurrentSubstitutes: 1 } } });
  const mission = { ...ctx, missionCode: "G" as const };
  const b = state.board!;
  assert.equal(eligibleSubstitutes(state, mission).length, 1);
  const transit = { ...b.operatives["op"]!, id: "extra", lane: "in_transit" as const };
  assert.equal(eligibleSubstitutes({ ...state, board: { ...b, operatives: { ...b.operatives, extra: transit } } }, mission).length, 0);
});
