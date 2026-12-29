import assert from "node:assert/strict";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { buildFieldLog } from "../../engine/ui/view-model/field-log.js";
import type { PlaybackLogEntry } from "../../engine/ui/view-model/playback.js";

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
