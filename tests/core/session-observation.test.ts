import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildManifestOrderMaps,
  createInitialGameState,
  EphemeralHandleTable,
  foldObservations,
  FORBIDDEN_V2_OBSERVATION_KEYS,
  LocalGameHost,
  toObservedStateV2,
  verifyReplay,
} from "../../engine/core/index.js";
import type { ObservedState } from "../../engine/core/projection/types.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";
import path from "node:path";

function hasForbiddenKeys(obj: unknown): string | null {
  if (obj === null || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = hasForbiddenKeys(item);
      if (found !== null) return found;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_V2_OBSERVATION_KEYS.has(k)) {
      return k;
    }
    const found = hasForbiddenKeys(v);
    if (found !== null) return found;
  }
  return null;
}

describe("Phase 3.0 V2 Observation Stream, Rotating Handles, PlayerSession & Concede", () => {
  it("strips global revision, actionCount, and opponent live hqRevealed/knownSecretBaseLocationId", () => {
    const legacyObs: ObservedState = {
      viewerRole: "hegemony",
      campaignId: "camp_01",
      scenarioId: "scen_01",
      revision: 42,
      viewRevision: 7,
      turn: 2,
      phase: "movement",
      pendingDecisions: [{ role: "insurgent", kind: "hq.initiateRelocation", promptId: "p1" }],
      knownSecretBaseLocationId: "env_secret",
      secretBaseRevealed: true,
      actionCount: 19,
      planets: [],
    };

    const v2 = toObservedStateV2(legacyObs, {
      obsSeq: 3,
      tier: "province",
      hqMode: "relocatable_extension",
    });

    assert.equal(hasForbiddenKeys(v2), null);
    assert.equal("revision" in v2, false);
    assert.equal("actionCount" in v2, false);
    assert.equal("knownSecretBaseLocationId" in v2, false);
    assert.equal("secretBaseRevealed" in v2, false);
    assert.equal(v2.hq.mode, "relocatable_extension");
    assert.equal(v2.hq.role, "hegemony");
    assert.equal("hqRevealed" in v2.hq, false);
    // Opponent pending decision strips DecisionKind and exposes ONLY { role, waiting: true }
    assert.deepEqual(v2.waitingOn, [{ role: "insurgent", waiting: true }]);
  });

  it("strictly rotates ephemeral handles whenever contact is lost or stack reconceals", () => {
    const table = new EphemeralHandleTable("hegemony");

    const f1 = table.syncFrame([{ environId: "env_a", role: "insurgent", count: 2 }], 1);
    const h1 = f1.get("env_a::insurgent")!.handle;

    // Continuous contact keeps the same handle
    const f2 = table.syncFrame([{ environId: "env_a", role: "insurgent", count: 3 }], 2);
    assert.equal(f2.get("env_a::insurgent")!.handle, h1);
    assert.equal(f2.get("env_a::insurgent")!.firstObservedSeq, 1);

    // Contact lost (count drops to 0 / revealed)
    table.syncFrame([], 3);
    assert.equal(table.getActiveHandle("env_a", "insurgent"), null);

    // Re-appearing / reconcealing MUST rotate to a brand-new handle
    const f4 = table.syncFrame([{ environId: "env_a", role: "insurgent", count: 2 }], 4);
    const h2 = f4.get("env_a::insurgent")!.handle;
    assert.notEqual(h2, h1);
    assert.equal(f4.get("env_a::insurgent")!.firstObservedSeq, 4);
  });

  it("orders public entities strictly by manifest declaration index (never by ID string)", () => {
    const orderMaps = buildManifestOrderMaps({
      manifest: {} as never,
      scenarioId: "s1",
      scenarioName: "s1",
      turnLimit: 6,
      ruleset: {} as never,
      systems: [
        {
          id: "sys_1",
          name: "Sys 1",
          planets: [
            {
              id: "zzz_planet_first_in_manifest",
              name: "Z",
              initialLoyalty: 1,
              initialPdbLevel: 0,
              environs: [
                { id: "env_z_first", name: "EZ", type: "urban", size: 2, hidingCapacity: 2, searchModifier: 0 },
                { id: "env_a_second", name: "EA", type: "wild", size: 2, hidingCapacity: 2, searchModifier: 0 },
              ],
            },
            {
              id: "aaa_planet_second_in_manifest",
              name: "A",
              initialLoyalty: 1,
              initialPdbLevel: 0,
              environs: [],
            },
          ],
        },
      ] as never,
      speciesProfiles: [],
      creatures: [],
      factions: [],
      characters: [],
      units: [],
      missions: [],
      possessions: [],
      transports: [],
      victorySchedule: {} as never,
    });

    const legacy: ObservedState = {
      viewerRole: "insurgent",
      campaignId: "c1",
      scenarioId: "s1",
      revision: 0,
      turn: 1,
      phase: "movement",
      pendingDecisions: [],
      knownSecretBaseLocationId: null,
      secretBaseRevealed: false,
      actionCount: 0,
      planets: [
        {
          id: "aaa_planet_second_in_manifest",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 0,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [],
        },
        {
          id: "zzz_planet_first_in_manifest",
          controlState: "hegemony_controlled",
          actualController: "hegemony",
          loyalty: 1,
          coupMarker: false,
          pdbLevel: 0,
          pdbStatus: "up",
          popularSurgeEnvironId: null,
          environs: [
            { id: "env_a_second", planetId: "zzz_planet_first_in_manifest", military: [], operatives: [], missionGroups: [], hasInsurgentCamp: false, reactionStatus: "not_eligible" },
            { id: "env_z_first", planetId: "zzz_planet_first_in_manifest", military: [], operatives: [], missionGroups: [], hasInsurgentCamp: false, reactionStatus: "not_eligible" },
          ],
        },
      ],
    };

    const v2 = toObservedStateV2(legacy, { obsSeq: 0, orderMaps });
    assert.deepEqual(
      v2.planets.map((p) => p.id),
      ["zzz_planet_first_in_manifest", "aaa_planet_second_in_manifest"],
    );
    assert.deepEqual(
      v2.planets[0]!.environs.map((e) => e.id),
      ["env_z_first", "env_a_second"],
    );
  });

  it("satisfies foldObservations(events[0..n]) === snapshot and PlayerSession opaque decisionToken + concede + disclosure gating", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "12345");

    const insSession = host.createPlayerSession("insurgent");
    const hegSession = host.createPlayerSession("hegemony");

    // Pre-match disclosure MUST be null while match is active
    assert.equal(await insSession.getPostMatchDisclosure(), null);
    assert.equal(await hegSession.getPostMatchDisclosure(), null);

    // Check active decision request & opaque decisionToken isolation
    const insReq = await insSession.getActiveDecision();
    const hegReq = await hegSession.getActiveDecision();
    const activeSession = insReq !== null ? insSession : hegSession;
    const inactiveSession = insReq !== null ? hegSession : insSession;
    const activeReq = (insReq ?? hegReq)!;

    assert.ok(activeReq.decisionToken.length > 0);
    // Peer seat does not see the active seat's decisionToken
    const peerBatch = await inactiveSession.getObservationBatch(0);
    assert.equal(JSON.stringify(peerBatch).includes(activeReq.decisionToken), false);

    // Submitting with a forged/stale token returns uniform INVALID_DECISION_TOKEN (never STALE_REVISION)
    const badRes = await activeSession.submitDecision({
      decisionToken: "forged-token",
      action: { kind: activeReq.kind, payload: {} },
    });
    assert.equal(badRes.ok, false);
    if (!badRes.ok) {
      assert.equal(badRes.code, "INVALID_DECISION_TOKEN");
    }

    // Wrong seat submitting with active seat's token ALSO returns uniform INVALID_DECISION_TOKEN
    const peerRes = await inactiveSession.submitDecision({
      decisionToken: activeReq.decisionToken,
      action: { kind: activeReq.kind, payload: {} },
    });
    assert.equal(peerRes.ok, false);
    if (!peerRes.ok) {
      assert.equal(peerRes.code, "INVALID_DECISION_TOKEN");
    }

    // Authoritative Concede transitions to terminal GameOutcome and unlocks post-match disclosure
    const concedeRes = await insSession.concede();
    assert.equal(concedeRes.ok, true);
    if (concedeRes.ok) {
      assert.equal(concedeRes.outcome.winner, "hegemony");
      assert.equal(concedeRes.outcome.reason, "concession");
    }

    // Second concede fails with MATCH_TERMINATED
    const secondConcede = await hegSession.concede();
    assert.equal(secondConcede.ok, false);
    if (!secondConcede.ok) {
      assert.equal(secondConcede.code, "MATCH_TERMINATED");
    }

    // Fold invariant: foldObservations(events[0..n]) === snapshot for BOTH seats
    for (const session of [insSession, hegSession]) {
      const batch = await session.getObservationBatch(0);
      assert.ok(batch.events.length >= 2);
      const folded = foldObservations(batch.events[0]!.body["snapshot"] as never, batch.events);
      assert.deepEqual(folded, batch.snapshot);
      assert.equal(hasForbiddenKeys(batch), null);

      const disclosure = await session.getPostMatchDisclosure();
      assert.ok(disclosure !== null);
      assert.equal(disclosure.authorized, true);
      assert.equal(disclosure.outcome.reason, "concession");
      assert.equal(disclosure.outcome.winner, "hegemony");
    }
  });

  it("works cleanly on minimal Phase 0 LocalGameHost state for concede and observation fold", async () => {
    const host = new LocalGameHost(
      createInitialGameState({
        campaignId: "c_min",
        scenarioId: "s_min",
        seed: 7,
        secretBaseLocationId: "env_hidden_hq",
      }),
    );
    const ins = host.createPlayerSession("insurgent");
    const heg = host.createPlayerSession("hegemony");

    assert.equal(await heg.getPostMatchDisclosure(), null);
    const res = await heg.concede();
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.outcome.winner, "insurgent");
      assert.equal(res.outcome.reason, "concession");
    }
    const disc = await heg.getPostMatchDisclosure();
    assert.ok(disc !== null);
    assert.equal(disc.secretBaseLocationId, "env_hidden_hq");
    const insBatch = await ins.getObservationBatch(0);
    const folded = foldObservations(insBatch.events[0]!.body["snapshot"] as never, insBatch.events);
    assert.deepEqual(folded, insBatch.snapshot);
  });

  it("replays recorded session.concede cleanly through verifyReplay() on a kernel-backed minimal-sandbox host", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;

    const liveSession = createStarSystemSession(campaign, scenarioId, "replay-concede-seed");
    const insSession = liveSession.host.createPlayerSession("insurgent");
    const concedeRes = await insSession.concede();
    assert.equal(concedeRes.ok, true);

    const replayRecord = liveSession.host.getReplayRecord();
    const freshSession = createStarSystemSession(campaign, scenarioId, "replay-concede-seed");
    const verification = verifyReplay(replayRecord, freshSession.host);

    assert.equal(
      verification.ok,
      true,
      `Expected valid replay, got: ${verification.ok ? "ok" : verification.message}`,
    );
    assert.equal(freshSession.host.getStateHash(), liveSession.host.getStateHash());
    const replayedOutcome = freshSession.host.getStateSnapshot().board?.outcome;
    assert.ok(replayedOutcome !== null && replayedOutcome !== undefined);
    assert.equal(replayedOutcome.reason, "concession");
    assert.equal(replayedOutcome.winner, "hegemony");
  });
});
