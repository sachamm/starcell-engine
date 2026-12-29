import assert from "node:assert/strict";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { buildFieldLog } from "../../engine/ui/view-model/field-log.js";
import { formatBeatSummary, type PlaybackLogEntry } from "../../engine/ui/view-model/playback.js";

function beat(seq: number, kind: string, detail: Record<string, unknown>): PlaybackLogEntry {
  return {
    seq, kind, detail, summary: kind, actorRole: null, causalParentSeq: null,
    beatId: `beat_${seq}`, procedureRoot: null, breadcrumb: "raw.debug_key",
  };
}

test("history deduplicates restored events and groups live events by public turn boundaries", async () => {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.equal(loaded.ok, true);
  const session = createStarSystemSession(loaded.value, "scn_spark", "history-merge");
  const { observed, catalog } = await session.insurgentClient.getView();
  const played = [
    beat(1, "movement.foot_completed", { destinationEnvironId: "env_01" }),
    beat(2, "turn.advanced", { turn: 2 }),
    beat(3, "detection.declined", { planetId: "planet_02" }),
    { ...beat(4, "movement.transport_landed", { destinationEnvironId: "env_04" }), causalParentSeq: 3 },
  ];
  const view = { ...observed, turn: 2 };
  assert.deepEqual(buildFieldLog(view, catalog, [], played).map(e => e.turn), [1, 2, 2, 2]);
  const history = buildFieldLog(view, catalog, [{
    seq: 1, turn: 1, phase: "movement", summary: "Orders issued", actorRole: "insurgent",
    kind: "movement.foot_completed", data: {}, causalParentSeq: null,
  }], played);
  assert.deepEqual(history.map(e => e.seq), [1, 2, 3, 4]);
  assert.equal(history[0]?.summary, "Orders issued");
  assert.equal(history[0]?.phase, "movement");
  assert.match(history[3]?.cause ?? "", /After #3 .*Alpha Minor/);
  assert.equal(history[3]?.location?.environId, "env_04");
  assert.equal(buildFieldLog({ ...view, planets: [] }, catalog, [], played)[3]?.location, null);
  assert.equal(JSON.stringify(history).includes("raw.debug_key"), false);
});

test("formatBeatSummary formats action card draws, bonus batches, and combat rolls cleanly", async () => {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.equal(loaded.ok, true);
  const session = createStarSystemSession(loaded.value, "scn_spark", "beat-format");
  const { catalog } = await session.insurgentClient.getView();

  const cardText = formatBeatSummary("mission.action_card_drawn", {
    environId: "env_04",
    cardNumber: 7,
    letters: ["D", "S"],
    drawNumber: 1,
    drawLimit: 3,
  }, catalog);
  assert.match(cardText, /Action card #7 \(1\/3\).*\[D, S\]/);

  const bonusText = formatBeatSummary("mission.bonus_draw_resolved", {
    environId: "env_04",
    missionCode: "D",
    cardIds: ["c1", "c2", "c3"],
    matchedCount: 2,
    newTotalLetters: 3,
    blockedByLoyalty: false,
  }, catalog);
  assert.match(bonusText, /Bonus draws for D.*3 drawn, \+2 matches \(3 total\)/);

  const blockedBonus = formatBeatSummary("mission.bonus_draw_resolved", {
    environId: "env_04",
    missionCode: "R",
    cardIds: ["c1"],
    matchedCount: 0,
    newTotalLetters: 0,
    blockedByLoyalty: true,
  }, catalog);
  assert.match(blockedBonus, /blocked until Unrest/);

  const opRoll = formatBeatSummary("opcombat.rolled", {
    round: 2,
    column: "+1",
    attackerRoll: 5,
    defenderRoll: 2,
    defenderWounds: 4,
    attackerWounds: 0,
    captures: 1,
  }, catalog);
  assert.match(opRoll, /Operative combat Round 2 \(\+1\): rolls 5\/2 — defender 4W, attacker 0W, 1 captured/);

  const milRoll = formatBeatSummary("combat.resolved", {
    environId: "env_04",
    combatRoll: 4,
    columnKey: "2-1",
    attackerLossPoints: 1,
    defenderLossPoints: 3,
  }, catalog);
  assert.match(milRoll, /Military combat.*rolled 4 \(2-1\) — attacker 1 SP, defender 3 SP losses/);
});
