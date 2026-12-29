import assert from "node:assert/strict";
import test from "node:test";
import type { EventLogEntry, ObservedState, PublicCatalog, Role } from "../../engine/core/client.js";
import { buildReplay, debriefReason, finalPosition, replayActivity } from "../../engine/ui/view-model/debrief.js";
import { resolveTerminalOutcome } from "../../engine/ui/view-model/live-decision.js";
import { DECISION_FIXTURES, createSyntheticPublicCatalog } from "../fixtures/observed/index.js";

const catalog = createSyntheticPublicCatalog();
const target = catalog.victorySchedule.vpThreshold;

function finished(reason: string, winner: Role | null, vp = 0): ObservedState {
  return {
    ...DECISION_FIXTURES["missions.assign"].observed,
    viewerRole: "insurgent", phase: "game_over", turn: 6, eventCursor: 10,
    terminalOutcome: { winner, reason, finalVp: { insurgent: vp, hegemony: 0 } },
  };
}

function result(view: ObservedState) {
  return resolveTerminalOutcome(view, catalog, null, { vp: 0, threshold: target });
}

test("debrief distinguishes the exact VP threshold, excess, deficit, and concessions", () => {
  const exact = finished("turn_limit_vp", "insurgent", target);
  const high = finished("turn_limit_vp", "insurgent", target + 2);
  const low = finished("turn_limit_vp", "hegemony", target - 3);
  const concession = finished("concession", "hegemony");
  const draw = finished("simultaneous_tie", null);
  assert.match(debriefReason(result(exact), exact, catalog), /met its target exactly/);
  assert.match(debriefReason(result(high), high, catalog), /exceeded its target by 2 VP/);
  assert.match(debriefReason(result(low), low, catalog), /3 VP short/);
  assert.match(debriefReason(result(concession), concession, catalog), /You conceded on turn 6/);
  assert.equal(debriefReason(result(draw), draw, catalog), "simultaneous tie");
});

test("instant victory describes a compound objective without attributing it to a hidden branch", () => {
  const view = finished("instant_victory", "insurgent");
  const scenario: PublicCatalog = {
    ...catalog,
    instantVictory: {
      insurgent: {
        kind: "any_of", predicates: [
          { kind: "specific_planet_plus_others_controlled", role: "insurgent", planetId: "planet_01", otherCount: 1 },
          { kind: "min_operatives_neutralized", targetRole: "hegemony", count: "all" },
        ],
      },
    },
  };
  const reason = debriefReason(result(view), view, scenario);
  assert.match(reason, /Insurgent side controls Alpha Prime and at least 1 other planet or all Hegemony operatives are captured or eliminated/);
  assert.doesNotMatch(reason, /planet_01|any_of|neutralized/);
});

test("a victory condition can refer to the losing side's control", () => {
  const view = finished("instant_victory", "hegemony");
  const scenario: PublicCatalog = {
    ...catalog,
    instantVictory: { hegemony: { kind: "controlled_planet_count", role: "insurgent", op: "eq", count: 0 } },
  };
  assert.match(debriefReason(result(view), view, scenario), /Instant victory applies when the Insurgent side controls exactly 0 planets/);
});

test("final position uses public elimination totals even when individual casualties are absent", () => {
  const view = finished("turn_limit_vp", "hegemony");
  const { planets, factions } = finalPosition({
    ...view,
    eliminatedOperativeCountsByRole: { insurgent: 2, hegemony: 3 },
  }, catalog);
  assert.deepEqual(planets, [{ name: "Alpha Prime", controller: "hegemony", status: "Loyal (+1)" }]);
  assert.deepEqual(factions.map(f => [f.role, f.held, f.killed, f.captured]), [
    ["insurgent", 0, 2, 0], ["hegemony", 1, 3, 0],
  ]);
});

test("replay merges projected events in order, respects the cursor and retains a single outcome", () => {
  const view = finished("turn_limit_vp", "insurgent", target);
  const search: EventLogEntry = {
    seq: 3, phase: "search", turn: 1, kind: "search.resolved", actorRole: "hegemony",
    summary: "Patrol found no one", data: {}, causalParentSeq: null,
  };
  const entries = buildReplay([
    { ...search, seq: 11, summary: "Beyond cursor" },
    { ...search, seq: 10, turn: 6, phase: "game_over", kind: "game.ended" },
    search,
  ], [{
    ...search, beatId: "beat-3", summary: "Duplicate", procedureRoot: null, breadcrumb: "", detail: {},
  }], view, catalog, result(view));
  assert.deepEqual(entries.map(e => e.seq), [3, 10]);
  assert.deepEqual(entries[0], {
    seq: 3, kind: search.kind, phase: "Search", turn: 1, side: "hegemony", label: search.summary, highlight: true,
  });
  assert.equal(replayActivity([...entries, { ...entries[0]!, kind: "search.passed" }]), "1 search");
  assert.equal(entries[1]?.label, result(view).headline);
  const concession = finished("concession", "hegemony");
  const empty = buildReplay([], [], concession, catalog, result(concession));
  assert.deepEqual(empty.map(e => e.label), [result(concession).headline]);
});
