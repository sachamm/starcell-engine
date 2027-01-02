import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { LocalGameHost } from "../../engine/core/host.js";
import type { ReplayRecord } from "../../engine/core/replay-types.js";
import { computeCanonicalHash, verifyReplay } from "../../engine/core/replay.js";
import { buildSearchProfile } from "../../engine/rules/operatives/search.js";
import {
  decodeOpaqueSaveEnvelope, decodeTrustedSoloSaveEnvelope,
  encodeOpaqueSaveEnvelope, encodeTrustedSoloSaveEnvelope,
} from "../../engine/ui/view-model/live-decision.js";
import { cases, start, type Case } from "../fixtures/golden-tier1/setup.js";

type Fixture = Case | "allocated";

function read(file: string): string {
  return readFileSync(`tests/fixtures/golden-tier1/${file}`, "utf8").trimEnd();
}

const views = JSON.parse(read("views.json")) as Record<Fixture, Record<string, string>>;

function checkHashes(host: LocalGameHost, name: Fixture, replay: ReplayRecord) {
  assert.deepEqual(host.getReplayRecord(), replay);
  assert.equal(host.getStateHash(), replay.stateHashesByRevision?.[replay.actions.length]);
  for (const role of ["insurgent", "hegemony"] as const) {
    assert.equal(computeCanonicalHash(host.getObservedState(role)), views[name][role], role);
  }
}

function checkCoverage(name: Fixture, session: ReturnType<typeof start>) {
  const { host, kernel } = session;
  const state = host.getStateSnapshot();
  const board = state.board!;
  const event = (kind: string) => {
    const found = state.events?.find(e => e.kind === kind);
    assert.ok(found, kind);
    return found.payload;
  };
  const action = (kind: string) => {
    const found = host.getActionLog().find(a => a.action.type === kind);
    assert.ok(found, kind);
    return found.action.data;
  };
  switch (name) {
    case "missions":
      action("system.undo");
      action("missions.assign");
      action("missions.drawOrStop");
      break;
    case "escort":
      event("defense_fire.resolved");
      event("movement.escort_landed");
      assert.equal(board.operatives["op_ins_02"]!.lane, "prisoner");
      assert.equal(board.operatives["op_ins_02"]!.environId, "env_01");
      break;
    case "purchase":
      action("rebellion.purchase");
      assert.ok(Object.values(board.units).some(u =>
        u.templateId === "unit_ins_garrison_urban" && u.environId === "env_01"));
      break;
    case "squad":
      assert.equal(event("opcombat.round_resolved")["source"], "squad");
      break;
    case "reaction":
      assert.equal(state.phase, "reaction");
      assert.equal(board.possessions["sniper_weapon"]!.declaredInContext, "golden");
      event("opcombat.round_resolved");
      break;
    case "mission-item":
    case "military-item":
      assert.equal(state.phase, name === "mission-item" ? "mission" : "military_combat");
      assert.equal(action("item.respond")?.["possessionId"], "valuables_cache");
      assert.equal(event("possession.returned_to_deck")["possessionId"], "valuables_cache");
      break;
    case "escape": {
      assert.equal(event("opcombat.break_off")["attempt"], "inactive_only");
      const waiting = state.frameStack?.at(-1);
      assert.ok(waiting?.kind === "operative_combat");
      assert.equal(waiting.returnStage, "allocate_wounds");
      assert.deepEqual(waiting.inactiveDefenderIds, []);
      assert.deepEqual(waiting.activeDefenderIds, ["op_ins_02", "op_ins_03"]);
      assert.equal(state.pendingDecisions?.[0]?.kind, "opcombat.allocateWounds");
      break;
    }
    case "allocated":
      action("opcombat.allocateWounds");
      break;
    case "wild":
    case "urban": {
      const wild = name === "wild";
      const declared = action(wild ? "search.declare" : "search.respond");
      assert.deepEqual(declared?.["declaredItemIds"], [wild ? "pos_kestrel_hound" : "pos_chameleon_cloak"]);
      const base = buildSearchProfile(start(name).host.getStateSnapshot(), wild
        ? { environId: "env_02", searchType: "operative", searchingRole: "insurgent", searcherIds: ["op_ins_03"] }
        : { environId: "env_01", searchType: "military", searchingRole: "hegemony" }, kernel.context);
      const resolved = event("search.resolved");
      assert.equal(resolved["searchValue"], base.searchValue);
      assert.equal(resolved["hidingValue"], base.hidingValue + (wild ? 0 : 2));
      break;
    }
  }
}

for (const name of [...cases, "allocated"] as const) {
  test(`Tier 1 baseline: ${name} replay and both save envelopes`, async () => {
    const genesis = name === "allocated" ? "escape" : name;
    const replay: ReplayRecord = JSON.parse(read(`${name}.replay.json`));
    const session = start(genesis);
    const result = verifyReplay(replay, session.host);
    assert.ok(result.ok, result.ok ? "" : result.message);
    checkHashes(session.host, name, replay);
    checkCoverage(name, session);

    const legacy = read(`${name}.scv1`);
    const solo = read(`${name}.scv2`);
    const exported = await session.host.createSessionStorageClient().exportSave();
    assert.equal(encodeOpaqueSaveEnvelope(exported), legacy, "scv1 bytes");
    assert.equal(encodeTrustedSoloSaveEnvelope(exported), solo, "scv2 bytes");

    for (const blob of [decodeOpaqueSaveEnvelope(legacy), decodeTrustedSoloSaveEnvelope(solo)?.hostBlob]) {
      assert.ok(blob);
      const { host } = start(genesis);
      const storage = host.createSessionStorageClient();
      await storage.importSave(blob);
      checkHashes(host, name, replay);
      assert.deepEqual(await storage.exportSave(), exported);
      if (name === "escape") {
        const continuation: ReplayRecord = JSON.parse(read("allocated.replay.json"));
        const step = host.replayRecordedAction(continuation.actions.at(-1)!);
        assert.ok(step.ok, step.error);
        checkHashes(host, "allocated", continuation);
      }
    }
  });
}
