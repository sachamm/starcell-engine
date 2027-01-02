import assert from "node:assert/strict";
import test from "node:test";
import type { Role, SeatClient } from "../../engine/core/client.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import { buildFieldLog } from "../../engine/ui/view-model/field-log.js";
import {
  buildMissionDossier,
  forecastDestinationMissions,
  formatMissionOptionSummary,
  hypergeometricAtLeastK,
} from "../../engine/ui/view-model/mission-dossier.js";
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
  assert.match(opRoll, /Operative combat Round 2 \(\+1\): rolls 5\/2 — allocate 4W to defenders/);

  const opResolved = formatBeatSummary("opcombat.round_resolved", {
    round: 2,
    column: "+1",
    attackerRoll: 5,
    defenderRoll: 2,
    defenderWounds: 4,
    attackerWounds: 0,
    captures: 1,
  }, catalog);
  assert.match(opResolved, /Operative combat Round 2 \(\+1\): rolls 5\/2 — defender 4W, attacker 0W, 1 captured/);

  const milRoll = formatBeatSummary("combat.resolved", {
    environId: "env_04",
    combatRoll: 4,
    columnKey: "2-1",
    attackerLossPoints: 1,
    defenderLossPoints: 3,
  }, catalog);
  assert.match(milRoll, /Military combat.*rolled 4 \(2-1\) — attacker 1 SP, defender 3 SP losses/);
});

test("live engine emits mission.action_card_drawn with 1-based cardNumber matching catalog.actionCards", async () => {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.equal(loaded.ok, true);
  const session = createStarSystemSession(loaded.value, "scn_spark", "mission-7");
  const intentKernel = createIntentKernel();

  // Drive through setup/movement/rearrange/assign to first ordinary Action Card draw
  const stepRole = async (client: SeatClient<Role>) => {
    const view = await client.getView();
    const prompt = view.observed.visiblePrompts?.[0];
    if (!prompt) return false;
    const legal = intentKernel.legalFor(view.observed, prompt, view.catalog);
    let action = legal.mode === "enumerated" ? legal.actions[0] ?? null : null;
    if (legal.mode === "composed") {
      if (prompt.kind === "missions.assign") {
        const env = view.observed.planets?.flatMap(p => p.environs).find(e =>
          e.operatives.some(o => o.role === view.observed.viewerRole && o.lane === "mission_stack"),
        );
        const ops = env?.operatives
          .filter(o => o.role === view.observed.viewerRole && o.lane === "mission_stack")
          .map(o => o.id) ?? [];
        action = env && ops.length
          ? { kind: "missions.assign", payload: { assignments: [{ environId: env.id, missionCode: "D", memberIds: ops }] } }
          : legal.builder.build({});
      } else {
        let draft: Record<string, unknown> = {};
        for (let depth = 0; depth < 6; depth++) {
          const desc = legal.builder.describe(draft);
          if (desc.canCommit && !(prompt.kind === "ops.move" && depth === 0 && desc.options.some(o => o.enabled && o.id !== "end_movement"))) {
            action = legal.builder.build(draft);
            break;
          }
          const opt = (prompt.kind === "ops.move"
            ? desc.options.find(o => o.enabled && (o.id === "env_04" || o.data?.["destinationEnvironId"] === "env_04")) ??
              desc.options.find(o => o.enabled && o.id !== "end_movement")
            : undefined) ?? desc.options.find(o => o.enabled);
          if (!opt) break;
          draft = { ...draft, ...(opt.data ?? {}) };
        }
      }
    } else if (prompt.kind === "missions.drawOrStop") {
      action = legal.actions.find(a => a.payload["decision"] === "draw") ?? action;
    } else if (prompt.kind === "missions.bankOrContinue") {
      action = legal.actions.find(a => a.payload["decision"] === "continue") ?? action;
    }
    if (!action) return false;
    const res = await client.submit({ expectedView: view.view, promptId: prompt.promptId, action });
    return res.ok;
  };

  for (let i = 0; i < 40; i++) {
    const insView = await session.insurgentClient.getView();
    const evs = await session.insurgentClient.getEvents(0);
    const drawn = evs.find(e => e.kind === "mission.action_card_drawn");
    const bonus = evs.find(e => e.kind === "mission.bonus_draw_resolved");
    if (drawn && bonus) {
      const cardId = drawn.data["cardId"];
      const expectedNum = (insView.catalog.actionCards?.findIndex(c => c.id === cardId) ?? -2) + 1;
      assert.equal(drawn.data["cardNumber"], expectedNum);
      assert.equal(drawn.data["drawNumber"], 1);
      assert.ok(Array.isArray(drawn.data["letters"]));
      // Opponent must never see private bonus draw missionCode/groupId events!
      const hegEvs = await session.hegemonyClient.getEvents(0);
      assert.equal(hegEvs.some(e => e.kind === "mission.bonus_draw_resolved"), false);
      return;
    }
    const progressed = (await stepRole(session.insurgentClient)) || (await stepRole(session.hegemonyClient));
    if (!progressed) break;
  }
  assert.fail("Expected mission.action_card_drawn and private mission.bonus_draw_resolved events");
});

test("buildMissionDossier surfaces outcomes, bonus stats, requirements, camp lifecycle, and failure risks", async () => {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.equal(loaded.ok, true);
  const session = createStarSystemSession(loaded.value, "scn_spark", "dossier-check");
  const { catalog } = await session.insurgentClient.getView();

  const campMission = catalog.missions.find(m => m.code === "B" && m.role === "insurgent");
  assert.ok(campMission);
  const campDossier = buildMissionDossier(campMission, catalog, "env_04");
  assert.match(campDossier.bonusSummary, /Leadership \(LDR\)/);
  assert.ok(campDossier.keyStats.includes("leadership"));
  assert.ok(campDossier.requirements.some(r => /Loyal|Patriotic/i.test(r)));
  assert.ok(campDossier.consequences.some(c => /Dissent.*Unrest.*sweep/i.test(c)));

  const assassinate = catalog.missions.find(m => m.code === "A" && m.role === "insurgent");
  assert.ok(assassinate);
  const assDossier = buildMissionDossier(assassinate, catalog, "env_04");
  assert.ok(assDossier.consequences.some(c => /If mission fails \(d6\):.*Capture.*Eliminate/i.test(c)));
  assert.match(formatMissionOptionSummary(assassinate, catalog, "env_04"), /Failure risk/);

  const coup = catalog.missions.find(m => m.code === "C" && m.role === "insurgent");
  assert.ok(coup);
  const coupDossier = buildMissionDossier(coup, catalog, "env_04");
  assert.equal(coupDossier.tiers.length, 4);
  assert.ok(coupDossier.keyStats.includes("leadership"));
  assert.ok(coupDossier.keyStats.includes("intelligence"));
  assert.ok(coupDossier.requirements.some(r => /INT ≥ 2/.test(r)));
  assert.ok(coupDossier.consequences.some(c => /permanent Coup marker/i.test(c)));
});

test("forecastDestinationMissions computes destination eligibility, bonus draws, and hit probabilities for moving crews", async () => {
  const loaded = loadCampaignPackFromDir("examples/minimal-sandbox");
  assert.equal(loaded.ok, true);
  const session = createStarSystemSession(loaded.value, "scn_spark", "move-forecast");
  const { observed, catalog } = await session.insurgentClient.getView();

  // Exact hypergeometric check: 3 matching cards in 30-card deck, 1 draw -> 10%
  assert.equal(hypergeometricAtLeastK(30, 3, 1, 1), 10);
  assert.equal(hypergeometricAtLeastK(30, 3, 30, 2), 100);
  assert.equal(hypergeometricAtLeastK(30, 1, 5, 2), 0);

  const ops = catalog.characters.filter(c => c.role === "insurgent").slice(0, 2).map(c => c.id);
  const forecast = forecastDestinationMissions(observed, catalog, "env_04", ops);
  assert.ok(forecast);
  assert.equal(forecast.baseDraws, 3);
  assert.ok(forecast.eligible.length > 0);
  const diplomacy = forecast.eligible.find(m => m.code === "D");
  assert.ok(diplomacy);
  assert.ok(diplomacy.hitChancePct > 0 && diplomacy.hitChancePct <= 100);
  assert.ok(diplomacy.totalDraws >= forecast.baseDraws);

  // Scouting an unoccupied environ with allowLocationOnly still shows base-draw odds
  const scout = forecastDestinationMissions(observed, catalog, "env_04", [], { allowLocationOnly: true });
  assert.ok(scout);
  assert.equal(scout.locationOnly, true);
  assert.ok(scout.eligible.length > 0);
  assert.equal(scout.eligible[0]!.bonusDraws, 0);

  // Camp-only environ without allowLocationOnly restricts eligibility strictly to camp-allowed missions
  const campObserved = {
    ...observed,
    planets: (observed.planets ?? []).map(p => ({
      ...p,
      environs: p.environs.map(e =>
        e.id === "env_04" ? { ...e, hasInsurgentCamp: true, operatives: [] } : e,
      ),
    })),
  };
  const campOnly = forecastDestinationMissions(campObserved, catalog, "env_04", [], { allowLocationOnly: false });
  assert.ok(campOnly);
  assert.equal(campOnly.locationOnly, false);
  assert.ok(campOnly.eligible.length > 0);
  const campAllowed = new Set(catalog.missions.filter(m => m.role === "insurgent" && m.allowedForCamp).map(m => m.code));
  assert.ok(campOnly.eligible.every(m => campAllowed.has(m.code as never)));
});
