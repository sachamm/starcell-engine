import assert from "node:assert/strict";
import type { CampaignPack, PossessionDef } from "../../../engine/core/campaign.js";
import type { ResolutionFrame } from "../../../engine/core/frames.js";
import { LocalGameHost } from "../../../engine/core/host.js";
import type { StarSystemPhase } from "../../../engine/core/state.js";
import { loadCampaignPackFromDir } from "../../../engine/loader/node.js";
import { createStarSystemSession } from "../../../engine/rules/star-system.js";

const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
assert.ok(loaded.ok);
const sandbox = loaded.value;

export const cases = [
  "missions", "escort", "purchase", "squad", "reaction", "escape",
  "mission-item", "military-item", "wild", "urban",
] as const;
export type Case = typeof cases[number];

function searchPack(wild: boolean): CampaignPack {
  const item: PossessionDef = {
    id: wild ? "pos_kestrel_hound" : "pos_chameleon_cloak",
    name: wild ? "Tracking Hound" : "Adaptive Cloak",
    classificationByProfile: sandbox.possessions.possessions.find(p => p.id === (wild ? "bodyguard_bot" : "sensor_scanner"))!.classificationByProfile,
    modes: [{
      id: wild ? "track" : "hide", label: wild ? "Track" : "Hide",
      trigger: "on_search_attempt",
      when: { kind: "environ_type_in", types: ["wild", "fire"] },
      durability: { kind: "permanent" },
      effects: [{ kind: "modify_stat", stat: wild ? "search" : "hiding",
        delta: wild ? 1 : 2, appliesTo: "owner", duration: "phase" }],
    }],
  };
  return {
    ...sandbox,
    possessions: { ...sandbox.possessions, possessions: [...sandbox.possessions.possessions, item] },
    scenarios: sandbox.scenarios.map(scenario => {
      if (scenario.id !== "scn_spark") return scenario;
      const forces = scenario.startingForces;
      return { ...scenario, startingForces: { ...forces, insurgent: {
        ...forces.insurgent, possessionIds: [...forces.insurgent.possessionIds!, item.id],
      } } };
    }),
  };
}

export function start(name: Case) {
  const seed = name === "escape" || name === "reaction" ? "golden0" : "golden";
  const pack = name === "wild" || name === "urban" ? searchPack(name === "wild") : sandbox;
  const session = createStarSystemSession(pack, "scn_spark", seed, { autoBootstrap: name === "missions" });
  if (name === "missions") return { host: session.host, kernel: session.kernel };
  const { kernel } = session;
  const state = session.host.getStateSnapshot();
  const board = state.board!;
  const environId = name === "wild" ? "env_02" : "env_01";
  const defenders = ["op_ins_02", "op_ins_03", "op_ins_04", "op_ins_05"];
  const operatives = { ...board.operatives };
  for (const id of defenders) {
    operatives[id] = { ...operatives[id]!, environId, detected: true, lane: "mission_stack" };
  }
  operatives["op_ins_01"] = { ...operatives["op_ins_01"]!, environId: "env_05", lane: "mission_stack" };
  const transports = { ...board.transports };
  for (const id of ["tr_ins_explorer", "tr_ins_uncapped_proto"]) {
    transports[id] = { ...transports[id]!, zone: "on_map", environId: "env_05" };
  }
  const unit = "unit_hegemony_1";
  const units = { ...board.units, [unit]: { ...board.units[unit]!, status: "on_map" as const, environId } };
  const possessions = { ...board.possessions };
  const planets = { ...board.planets };
  const frameId = "golden";
  let phase: StarSystemPhase = "search";
  let frame: ResolutionFrame;
  if (name === "wild" || name === "urban") {
    if (name === "wild") {
      operatives["op_heg_02"] = { ...operatives["op_heg_02"]!, environId, detected: true };
    }
    frame = {
      kind: "search", frameId, searchingRole: name === "wild" ? "insurgent" : "hegemony", targetEnvironId: environId,
      targetGroupId: null, remainingSearchTypes: [name === "wild" ? "operative" : "military"], chosenOrder: [],
      detachedOperativeIds: [], revealedMilitaryGrantIds: [], consumedSearcherIds: [],
      returnStage: "choose_order",
    };
  } else if (name === "purchase") {
    phase = "mission";
    planets["planet_01"] = { ...planets["planet_01"]!, controlState: "rebellion" };
    frame = {
      kind: "rebellion_spawn", frameId, planetId: "planet_01",
      remainingPlacementEnvironIds: ["env_01", "env_02"], withheldUnitIds: [],
      placedCombatEnvironIds: [], fpByEnviron: { env_01: 3, env_02: 2 },
    };
  } else if (name === "escort") {
    phase = "movement";
    planets["planet_02"] = { ...planets["planet_02"]!, controlState: "insurgent_controlled" };
    operatives["op_ins_02"] = { ...operatives["op_ins_02"]!, lane: "prisoner", guardedById: unit };
    frame = {
      kind: "movement", frameId, role: "hegemony", originEnvironId: environId,
      destinationEnvironId: "env_04", cohortIds: [unit], passengerIds: ["op_heg_02"],
      escortUnitIds: [unit], transportId: null, mode: "military_escort",
      stage: "in_transit", consumedMovementEntityIds: [],
    };
  } else {
    const item = name === "mission-item" || name === "military-item";
    if (item) {
      phase = name === "mission-item" ? "mission" : "military_combat";
      possessions["valuables_cache"] = {
        ...possessions["valuables_cache"]!, zone: "owned", ownerOperativeId: "op_ins_04",
      };
    }
    if (name === "reaction") phase = "reaction";
    const engage = name === "mission-item";
    frame = {
      kind: "operative_combat", frameId, source: name === "squad" ? "squad" : "operatives",
      environId, attackerRole: "hegemony", defenderRole: "insurgent",
      attackerIds: name === "squad" ? [unit] : ["op_heg_01", "op_heg_02", "op_heg_03"],
      defenderIds: name === "escape" ? defenders.slice(0, 3) : ["op_ins_04"],
      activeDefenderIds: [], inactiveDefenderIds: [], round: item ? 2 : 1,
      weaponMode: engage ? null : "hand_to_hand", objective: engage ? null : "kill",
      posture: null, modifiers: {}, rolls: null, pendingWoundAllocations: {},
      combatCaptiveIds: [], returnStage: engage ? "engage" : "posture",
    };
  }
  const host = new LocalGameHost({
    ...state, phase,
    activeTurnRole: name === "wild" || name.endsWith("-item") ? "insurgent" : "hegemony",
    frameStack: [frame],
    board: { ...board, activeTurnPhase: phase, operatives, transports, units, possessions, planets },
  }, { kernel, replayHeader: session.host.getReplayHeader() });
  assert.deepEqual(host.bootstrap(), { ok: true }, name);
  return { host, kernel };
}
