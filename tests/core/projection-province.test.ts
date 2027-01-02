import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { UnitTemplateDef } from "../../engine/core/campaign.js";
import { ALL_DECISION_KINDS } from "../../engine/core/decisions.js";
import type { RevealGrant } from "../../engine/core/events.js";
import type { GameState, StarSystemBoardState, UnitState } from "../../engine/core/state.js";
import { ALLOWED_PROCEDURE_ROOTS } from "../../engine/core/projection/events.js";
import { projectStateForSide } from "../../engine/core/projection/index.js";
import { expireRevealGrants, projectEnvironMilitary } from "../../engine/core/projection/military.js";
import { projectEnvironMissionGroups } from "../../engine/core/projection/missions.js";
import { projectEnvironOperatives } from "../../engine/core/projection/operatives.js";
import { projectProvinceSlice } from "../../engine/core/projection/province.js";
import { projectPrompts } from "../../engine/core/projection/prompts.js";
import {
  PROMPT_CONTEXT_ALLOWLIST, projectPromptContext, sanitizeDeclaredSearcherSelections, sanitizeLossSource,
} from "../../engine/core/projection/prompt-allowlist.js";

const province = { isProvince: true };
const unit: UnitState = {
  id: "ship", templateId: "mobile", role: "insurgent", status: "on_map", environId: "e",
  creationOrdinal: 23, originEnvironId: "e", movedThisSegment: false, reactedThisSegment: false, revealed: false,
};
const grants: RevealGrant[] = [
  { kind: "end_of_hyperjump", transitId: "jump" },
  { kind: "end_of_search", searchId: "scan" },
  { kind: "end_of_combat", combatId: "battle" },
].map((expiry, i) => ({ id: String(i), expiry: expiry as RevealGrant["expiry"],
  targetEntityId: unit.id, viewerRole: "hegemony" }));
const mobile = {
  units: { ship: unit }, keepMobileRevealed: true,
  unitTemplatesById: new Map([["mobile", { mobile: true, hiddenStrength: true } as UnitTemplateDef]]),
};
function board(overrides = {}, slice = {}) {
  return {
    units: {}, operatives: {}, possessions: {}, transports: {}, missionGroups: {}, planets: {},
    province: slice, ...overrides,
  } as unknown as StarSystemBoardState;
}

test("hyperjump expiry is transit-specific and VAR-OB-01 retains mobile grants", () => {
  const end = { kind: "end_of_hyperjump", transitId: "jump" } as const;
  assert.deepEqual(expireRevealGrants(grants, end), grants.slice(1));
  assert.deepEqual(expireRevealGrants(grants, { ...end, transitId: "other" }), grants);
  assert.deepEqual(expireRevealGrants(grants, end, mobile), grants);
  const [entry] = projectEnvironMilitary(board(mobile), "e", "hegemony", { ...mobile, revealGrants: grants });
  assert.equal(entry?.kind, "revealed_unit");
  assert.ok(!("revealedThroughHyperjumpTransitId" in entry));
});

test("viewer scopes use aliases and ranks omit hidden gaps and global ordinals", () => {
  const units = { ship: unit, hidden: { ...unit, id: "hidden", creationOrdinal: 2 },
    public: { ...unit, id: "public", creationOrdinal: 31, revealed: true } };
  const options = { revealGrants: grants, aliasFn: (id: string) => "visible_" + id };
  const [first, second, concealed] = projectEnvironMilitary(board({ units }), "e", "hegemony", options);
  assert.equal(first?.kind, "revealed_unit");
  assert.equal(first.revealedThroughHyperjumpTransitId, "visible_jump");
  assert.equal(first.revealedThroughSearchScopeId, "visible_scan");
  assert.equal(first.revealedThroughCombatScopeId, "visible_battle");
  assert.equal(first.creationRank, 0);
  assert.equal(second?.kind, "revealed_unit");
  assert.equal(second.creationRank, 1);
  assert.ok(!("revealedThroughCombatScopeId" in second));
  assert.equal(concealed?.kind, "concealed_stack");
  assert.doesNotMatch(JSON.stringify([first, second, concealed]), /hidden|creationOrdinal/);
});

test("orbit groups stay off the surface and interceptions reuse grant projection", () => {
  const group = { id: "surface", role: "insurgent", environId: "e", memberIds: ["z", "a"],
    missionDefId: "m", sovereignIds: ["s"], creationOrdinal: 43, declaredPossessionIds: [] };
  const orbit = { ...group, id: "orbit", location: { kind: "orbit", planetId: "p" } };
  const state = board({ missionGroups: { group, orbit },
    units: { ship: { ...unit, status: "in_orbit", environId: null, planetId: "p" } } },
    { orbits: { p: { interceptionStack: { attackerRole: "insurgent", battleResolved: true,
      committedByRole: { insurgent: ["ship"], hegemony: [] } } } } });
  const groups = projectEnvironMissionGroups(state, "e", "hegemony");
  assert.deepEqual(groups.map(g => g.id), ["surface"]);
  assert.deepEqual(groups[0]?.memberIds, ["z", "a"]);
  assert.equal(groups[0]?.creationRank, 0);
  const view = projectProvinceSlice(state, "hegemony", { revealGrants: grants });
  assert.deepEqual(view?.withheldUnits, []);
  const box = view?.orbits["p"];
  assert.equal(box?.missionGroups[0]?.id, "orbit");
  assert.deepEqual(box?.missionGroups[0]?.sovereignIds, ["s"]);
  assert.equal(box?.interceptionStack?.battleResolved, true);
  const entry = box?.interceptionStack?.military[0];
  assert.equal(entry?.kind, "revealed_unit");
  assert.equal(entry.revealedThroughSearchScopeId, "scan");
});

test("relocatable HQ and economy hide live location, disclosure and treasury changes", () => {
  const hq = { mode: "relocatable_extension", hqRevealed: true, locationPlanetId: "private",
    locationEnvironId: "private_site", destroyed: false, inTransit: null, nextFactSeq: 2,
    excludedPlanetIds: ["excluded"], hegemonyImmutableFacts: [
      { id: "f", kind: "planet_excluded", turn: 1, playerTurnOrdinal: 1, text: "excluded" }] };
  const state = (revealed: boolean, balance: number) => board({}, {
    hq: { ...hq, hqRevealed: revealed, locationPlanetId: revealed ? "private" : "elsewhere" },
    economy: { forcePointsByRole: { insurgent: balance, hegemony: 1 } },
  });
  const opponent = projectProvinceSlice(state(true, 22), "hegemony");
  assert.deepEqual(opponent, projectProvinceSlice(state(false, 88), "hegemony"));
  assert.doesNotMatch(JSON.stringify(opponent), /private|hqRevealed|knownSecretBaseLocationId/);
  const owner = projectProvinceSlice(state(true, 22), "insurgent")?.hq;
  assert.ok(owner && owner.mode !== "disabled" && owner.role === "insurgent");
  assert.equal(owner.privateBalance, 22);
  assert.equal(owner.nextFactSeq, 2);
  assert.deepEqual(owner.immutableFacts, hq.hegemonyImmutableFacts);
  assert.deepEqual(owner.excludedPlanetIds, hq.excludedPlanetIds);
});

test("terminal details are Province-only and legacy base fields cannot bypass HQ redaction", () => {
  const details = {
    winningPredicateId: "predicate", endedAtPhase: "game_over", endedAtTurn: 2,
    endedAtTurnSlot: 1, endedAtActiveTurnRole: "hegemony",
    terminalCapturedCountsByRole: { insurgent: 0, hegemony: 1 },
    terminalScoreContributions: { worlds: 1, captives: 2, losses: 3, intelligence: 4 },
  };
  const outcome = { ...details, winner: "insurgent", reason: "instant_victory", insurgentVp: 4 };
  const state = {
    secretBase: { locationId: "secret", revealed: true }, events: [],
    board: board({ outcome, intelObjective: { insurgent: false, hegemony: false } },
      { hq: { mode: "relocatable_extension" } }),
  } as unknown as GameState;
  const view = projectStateForSide(state, "hegemony");
  const legacy = { winner: "insurgent", reason: "instant_victory", finalVp: { insurgent: 4, hegemony: -4 } };
  assert.deepEqual(view.terminalOutcome, { ...legacy, ...details });
  assert.equal(view.knownSecretBaseLocationId, null);
  assert.equal(view.secretBaseRevealed, false);
  const { province: _province, ...base } = state.board!;
  assert.deepEqual(projectStateForSide({ ...state, board: base }, "hegemony").terminalOutcome, legacy);
});

test("drift and withheld projections alias public IDs and conceal opposing units", () => {
  const state = board({ units: {
    ship: { ...unit, status: "in_drift", environId: null, driftSystemId: "system" },
    reserve: { ...unit, status: "withheld", id: "reserve" },
  } }, { driftStacks: { lost: { driftSystemId: "system", originSystemId: "other", severity: "minor",
    enteredPlayerTurnOrdinal: 1, memberUnitIds: ["ship"], operativeIds: [], transportIds: [] } } });
  const view = projectProvinceSlice(state, "hegemony", { aliasFn: id => "v_" + id });
  assert.deepEqual(view?.withheldUnits, [{ unitId: "v_reserve", templateId: "mobile", role: "insurgent",
    originEnvironId: "e", creationRank: 0 }]);
  const stack = view?.driftStacks["v_lost"];
  assert.equal(stack?.military[0]?.kind, "concealed_stack");
  assert.doesNotMatch(JSON.stringify(stack), /ship|mobile/);
});

test("operative modifiers and mode usage are owner-only", () => {
  const state = board({ operatives: { op: { id: "op", role: "insurgent", environId: "e",
    characterDefId: "c", isSubstitute: true, guardedById: null, transportId: "t",
    activeModifiers: [{ sourceId: "item", missionCodeFilter: ["J"], includeBoostableTraits: false }] } },
    transports: { t: { pendingNonRepairableReturnAtCheckpoint: true } },
    possessions: { item: { id: "item", zone: "owned", ownerOperativeId: "op", usedThisPhaseCount: { use: 2 } } } });
  const [owner] = projectEnvironOperatives(state, "e", "insurgent");
  assert.deepEqual(owner?.possessionModeUsesThisPhase, { item: { use: 2 } });
  assert.equal(owner?.statModifiers?.[0]?.includeBoostableTraits, false);
  const [other] = projectEnvironOperatives(state, "e", "hegemony");
  assert.equal(other?.characterDefId, "c");
  assert.equal(other?.transportPendingNonRepairableReturnAtCheckpoint, true);
  assert.ok(other && !("statModifiers" in other) && !("possessionModeUsesThisPhase" in other));
});

test("Province prompt bounds, continuation stages and chooser authorization", () => {
  assert.deepEqual(Object.keys(PROMPT_CONTEXT_ALLOWLIST).sort(), [...ALL_DECISION_KINDS].sort());
  for (const [kind, key, max] of [["event.chooseOption", "choicePathOrdinal", 63],
    ["opcombat.posture", "consecutiveNonProgressRounds", 100]] as const) {
    for (const n of [-1, 0, 0.5, max, max + 1]) {
      const raw = { [key]: n };
      assert.deepEqual(projectPromptContext(kind, raw, province), n === 0 || n === max ? raw : {});
      assert.deepEqual(projectPromptContext(kind, raw), {});
    }
  }
  for (const stage of ["event", "ordinary_outcome", "bank_outcome", "bonus_outcome", "cleanup_outcome",
    "failure", "abort", "mission_domino", "control_checkpoint_domino"]) {
    const raw = { continuationStage: stage, missionCode: "J", groupId: "g", choicePathOrdinal: 3 };
    const options = { ...province, viewerRole: "hegemony", phasingRole: "insurgent" } as const;
    assert.deepEqual(projectPromptContext("event.chooseOption", raw, { ...options, promptRole: "insurgent" }),
      { continuationStage: stage });
    assert.deepEqual(projectPromptContext("event.chooseOption", raw, { ...options, promptRole: "hegemony" }),
      { continuationStage: stage });
    assert.deepEqual(projectPromptContext("event.chooseOption", raw, {
      ...options, viewerRole: "insurgent", promptRole: "insurgent",
    }), raw);
    assert.deepEqual(projectPromptContext("reward.assign", raw), {});
  }
  assert.deepEqual(projectPromptContext("event.chooseOption", { continuationStage: "other" }, province), {});
  assert.deepEqual(projectPromptContext("missions.assign", { possessionDeckNonEmpty: true }, province), {});
});

test("search selections align exactly and loss sources disclose only their branch", () => {
  const ids = Array.from({ length: 64 }, (_, i) => String(i));
  const pairs = ids.map(possessionId => ({ possessionId, modeId: "use" }));
  assert.deepEqual(sanitizeDeclaredSearcherSelections(pairs, ids), pairs);
  assert.equal(sanitizeDeclaredSearcherSelections(pairs, [...ids].reverse()), undefined);
  assert.equal(sanitizeDeclaredSearcherSelections([pairs[0], pairs[0]], ["0", "0"]), undefined);
  assert.equal(sanitizeDeclaredSearcherSelections([...pairs, { possessionId: "x", modeId: "use" }], [...ids, "x"]), undefined);
  const raw = { declaredSearcherItemIds: ids, declaredSearcherSelections: pairs, searcherBonusDelta: -2 };
  assert.deepEqual(projectPromptContext("search.respond", raw, province), raw);
  for (const lossSource of [{ kind: "space_battle", battleId: "b" }, { kind: "hyperjump", transitId: "t" },
    { kind: "raking_fire", crossingId: "c" }]) {
    assert.deepEqual(projectPromptContext("space.allocateLosses", { lossSource: { ...lossSource, extra: true } }, province), { lossSource });
  }
  assert.equal(sanitizeLossSource({ kind: "hyperjump", crossingId: "c" }), undefined);
});

test("target branches omit incompatible fields and validate colony quotas", () => {
  const domino = { targetKind: "domino_targets", family: 3, systemTargetsRemaining: 2, canPass: true,
    homeworldSubstitutionEligiblePopIds: ["a"], colonyQuotasByPopulation: { a: "all", b: 48 } };
  const project = (raw: Record<string, unknown>) => projectPromptContext("missions.chooseTarget", raw, province);
  assert.deepEqual(project({ ...domino, requiredCount: 1, removeCount: 1, subvertOptions: [] }), domino);
  assert.equal(project({ ...domino, colonyQuotasByPopulation: { a: 49 } })["colonyQuotasByPopulation"], undefined);
  assert.deepEqual(project({ ...domino, targetKind: "sovereign_assassination", requiredCount: 1 }),
    { targetKind: "sovereign_assassination", canPass: false });
  for (const [targetKind, targetEffect] of [["wound_operative", "wound"], ["kill_operatives", "eliminate"]]) {
    const raw = { targetKind, targetEffect, requiredCount: 1, eligibleTargetIds: ["op"] };
    assert.deepEqual(project({ ...raw, removeCount: 2, subvertOptions: [] }), raw);
  }
});

test("Province forwards draft resume keys, rewind is public and prompt imports are pure", () => {
  const prompt = { kind: "ops.move", context: {}, promptId: "x", role: "insurgent", draftResumeKey: "resume" };
  const state = { board: board(), activeDecisionWindow: { mode: "single", prompt } } as unknown as GameState;
  assert.equal(projectPrompts(state, "insurgent").visiblePrompts[0]?.draftResumeKey, "resume");
  assert.ok(ALLOWED_PROCEDURE_ROOTS.has("system.phaseRewind"));
  const source = readFileSync("engine/core/projection/prompt-allowlist.ts", "utf8");
  assert.deepEqual([...source.matchAll(/from "([^"]+)"/g)].map(m => m[1]),
    ["../canonical.js", "../decisions.js", "../ids.js"]);
  assert.doesNotMatch(readFileSync("engine/core/projection/province.ts", "utf8"), /rules[/]|node:|observation[.]js/);
});
