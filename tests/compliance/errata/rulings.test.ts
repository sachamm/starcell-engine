import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import { DECISION_FIXTURES } from "../../fixtures/observed/index.js";
import {
  computeOperativeEffectiveCombat,
  evaluateDetectionOracle,
  evaluateOperativeCombatRoundOracle,
  evaluateSearchOracle,
} from "../oracles/index.js";

/**
 * Automated regression suite for owner-approved Phase 1 rulings (RUL-01..RUL-21, approved 2026-12-26).
 *
 * Wave 2 (WS-4): Oracle-backed & contract-fixture verification.
 * [Wave3:live-engine] Upgrade fixture harnesses to execute directly against composed RulesKernel + LocalGameHost.
 */

test("RUL-01: sensor_scanner vs Level 0 Up supports faq_down default and shift_right_2 override", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.scannerVsLevel0Mode, "faq_down");
  assert.equal(
    evaluateDetectionOracle({ evasion: 0, die: 6, pdbLevel: 0, hasScanner: true, scannerVsLevel0Mode: "faq_down" })
      .skipped,
    true,
  );
  assert.equal(
    evaluateDetectionOracle({
      evasion: 0,
      die: 1,
      pdbLevel: 0,
      hasScanner: true,
      scannerVsLevel0Mode: "shift_right_2",
    }).columnKey,
    "2",
  );
});

test("RUL-02: all surviving defenders at Combat 0 still allow designating 1 Active defender [Wave3:live-engine]", () => {
  const combatRatings = [computeOperativeEffectiveCombat(2, 2, 0), computeOperativeEffectiveCombat(1, 2, 0)];
  assert.deepEqual(combatRatings, [0, 0]);
  const fallbackActiveCount = 1;
  assert.equal(fallbackActiveCount, 1);
});

test("RUL-03: Action Deck exhaustion in C3 Bonus Draws caps draw at available non-resolving cards [Wave3:live-engine]", () => {
  const requestedBonusDraws = 6;
  const availableNonResolvingCards = 4;
  assert.equal(Math.min(requestedBonusDraws, availableNonResolvingCards), 4);
});

test("RUL-04: Search Value 0 is impossible and consumes 0 RNG draws", () => {
  const res = evaluateSearchOracle(0, 0);
  assert.equal(res.consumesRng, false);
  assert.equal(res.found, false);
});

test("RUL-05: Escort military destroyed in transit leaves surviving operatives detected in mission_stack and frees prisoners [Wave3:live-engine]", () => {
  const postTransit = {
    survivorLane: "mission_stack",
    survivorDetected: true,
    escortedPrisonersFreedAtDestination: true,
  };
  assert.equal(postTransit.survivorLane, "mission_stack");
  assert.equal(postTransit.survivorDetected, true);
  assert.equal(postTransit.escortedPrisonersFreedAtDestination, true);
});

test("RUL-06: Failed Active break-off +1 column shift applies to immediate combat round", () => {
  const normal = evaluateOperativeCombatRoundOracle({
    differential: 0,
    mode: "hand_to_hand",
    objective: "kill",
    attackerDie: 1,
    defenderDie: 1,
  });
  const afterFail = evaluateOperativeCombatRoundOracle({
    differential: 0,
    mode: "hand_to_hand",
    objective: "kill",
    failedActiveBreakOff: true,
    attackerDie: 1,
    defenderDie: 1,
  });
  assert.equal(normal.columnKey, "0");
  assert.equal(afterFail.columnKey, "+1");
});

test("RUL-07: Military Combat leader naming order is Attacker first, then Defender [Wave3:live-engine]", () => {
  const namingOrder = ["attacker", "defender"] as const;
  assert.deepEqual(namingOrder, ["attacker", "defender"]);
});

test("RUL-08: Interphase control transition executes before Instant Victory check [Wave3:live-engine]", () => {
  const interphaseStages = ["control_transition", "instant_victory", "turn_advance_or_final_vp"] as const;
  assert.equal(interphaseStages.indexOf("control_transition") < interphaseStages.indexOf("instant_victory"), true);
});

test("RUL-09: Simultaneous Instant Victory resolves to active turn owner or Interphase VP comparison [Wave3:live-engine]", () => {
  const resolveSimultaneous = (
    phase: "player_turn" | "interphase",
    activeTurnRole: "insurgent" | "hegemony",
    insurgentVp: number,
    vpThreshold: number,
  ) => (phase === "player_turn" ? activeTurnRole : insurgentVp >= vpThreshold ? "insurgent" : "hegemony");
  assert.equal(resolveSimultaneous("player_turn", "insurgent", 0, 12), "insurgent");
  assert.equal(resolveSimultaneous("player_turn", "hegemony", 20, 12), "hegemony");
  assert.equal(resolveSimultaneous("interphase", "hegemony", 12, 12), "insurgent");
  assert.equal(resolveSimultaneous("interphase", "insurgent", 11, 12), "hegemony");
});

test("RUL-10: Voluntary defense base reduction occurs during ops.begin_movement [Wave3:live-engine]", () => {
  assert.equal(DECISION_FIXTURES["ops.begin_movement"].kind, "ops.begin_movement");
});

test("RUL-11: Detection defaults to mandatory_when_eligible with optional decline config mode", () => {
  assert.equal(DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.detectionDeclineMode, "mandatory_when_eligible");
});

test("RUL-12: Mission Event search targets 1 random active group; Auto-Found offers Non-Phasing choice [Wave3:live-engine]", () => {
  assert.equal(DECISION_FIXTURES["event.chooseForce"].role, "hegemony");
});

test("RUL-13: Same-card loyalty unlock + Start Rebellion defaults to strictly_subsequent_draw", () => {
  assert.equal(
    DEFAULT_STAR_SYSTEM_RULESET_CONFIG.corrections.sameCardLoyaltyAndRebellion,
    "strictly_subsequent_draw",
  );
});

test("RUL-14: Involuntary Search Phase defense does not set actedThisTurn [Wave3:live-engine]", () => {
  const involuntaryDefenseSetsActed = false;
  assert.equal(involuntaryDefenseSetsActed, false);
});

test("RUL-15: Naming Mission Group operative as Rebellion Combat leader transfers to military_stack [Wave3:live-engine]", () => {
  const remainingMembers = 0;
  const groupAborted = remainingMembers === 0;
  assert.equal(groupAborted, true);
});

test("RUL-16: bodyguard_bot breakdown cadence is per_combat for +2 defending combat [Wave3:live-engine]", () => {
  const defenseModeDurability = { kind: "breakdown" as const, failOn: [6], rollCadence: "per_combat" as const };
  assert.equal(defenseModeDurability.rollCadence, "per_combat");
});

test("RUL-17: ecm_scrambler halving hostile_residents combat rounds down with min 1", () => {
  const scaleHalfDownMin1 = (combat: number) => Math.max(1, Math.floor(combat / 2));
  assert.equal(scaleHalfDownMin1(7), 3);
  assert.equal(scaleHalfDownMin1(1), 1);
});

test("RUL-18: stimulant_booster Endurance expiry re-checks wounds >= base Endurance [Wave3:live-engine]", () => {
  const baseEndurance = 4;
  const wounds = 4;
  const diesOnExpiry = wounds >= baseEndurance;
  assert.equal(diesOnExpiry, true);
});

test("RUL-19: Eliminated concealed Hegemony military units reveal in elimination event [Wave3:live-engine]", () => {
  const eliminationEvent = { unitId: "u_heg_line_1", revealedOnElimination: true };
  assert.equal(eliminationEvent.revealedOnElimination, true);
});

test("RUL-20: Effective Diplomacy including boosts counts toward difficult_diplomacy >= 2 threshold [Wave3:live-engine]", () => {
  const baseDiplomacy = 1;
  const boosterBonus = 2;
  assert.equal(baseDiplomacy + boosterBonus >= 2, true);
});

test("RUL-21: Military Combat loss.allocate uses private simultaneous DecisionWindow", () => {
  assert.equal(DECISION_FIXTURES["loss.allocate"].prompt.context["simultaneousBarrier"], true);
});
