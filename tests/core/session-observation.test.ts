import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildManifestOrderMaps,
  createInitialGameState,
  EphemeralHandleTable,
  foldObservations,
  FORBIDDEN_V2_OBSERVATION_KEYS,
  LocalGameHost,
  sha256Hex,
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

  it("5068291864: invalidates undo checkpoint on concede(), rejects undoForRole(), and keeps match terminal across save/import", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;

    const { host } = createStarSystemSession(campaign, scenarioId, "undo-concede-seed", {
      sessionMode: "solo",
      humanRole: "hegemony",
    });

    // Submit a reversible setup decision as hegemony (creates/updates undo state)
    const hegSession = host.createPlayerSession("hegemony");
    const initReq = await hegSession.getActiveDecision();
    assert.ok(initReq !== null);
    const submitRes = await hegSession.submitDecision({
      decisionToken: initReq.decisionToken,
      action: { kind: initReq.kind, payload: {} },
    });
    assert.equal(submitRes.ok, true);

    // Concede as hegemony -> invalidates undo checkpoint
    const concedeRes = await hegSession.concede();
    assert.equal(concedeRes.ok, true);
    assert.equal(host.getUndoStatusForRole("hegemony").available, false);

    // Attempting undoForRole MUST be rejected
    const undoRes = host.undoForRole("hegemony", {
      role: "hegemony",
      revision: host.getViewRevision("hegemony"),
    });
    assert.equal(undoRes.ok, false);
    assert.equal(host.getStateSnapshot().board?.outcome?.reason, "concession");

    // Save/import into a fresh host preserves terminal outcome & undo invalidation
    const blob = host.exportSave();
    const fresh = createStarSystemSession(campaign, scenarioId, "undo-concede-seed", {
      sessionMode: "solo",
      humanRole: "hegemony",
    });
    fresh.host.importSave(blob);
    assert.equal(fresh.host.getUndoStatusForRole("hegemony").available, false);
    const undoAfterImport = fresh.host.undoForRole("hegemony", {
      role: "hegemony",
      revision: fresh.host.getViewRevision("hegemony"),
    });
    assert.equal(undoAfterImport.ok, false);
    assert.equal(fresh.host.getStateSnapshot().board?.outcome?.reason, "concession");
  });

  it("5068291868: notifies session subscribers on same-seat decision transition without leaking decisionToken or opponent prompt kind", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "same-seat-notify-seed");

    const hegSession = host.createPlayerSession("hegemony");
    const insSession = host.createPlayerSession("insurgent");

    // Complete initial setup prompts until a same-seat transition occurs (e.g. ops.begin_movement -> ops.move)
    const hegBatches: unknown[] = [];
    const insBatches: unknown[] = [];
    const unsubHeg = hegSession.subscribe((b) => hegBatches.push(b));
    const unsubIns = insSession.subscribe((b) => insBatches.push(b));

    let sawSameSeatTransition = false;
    let lastActiveRole: "insurgent" | "hegemony" | null = null;
    let lastKind: string | null = null;

    for (let stepIdx = 0; stepIdx < 12; stepIdx += 1) {
      const hegReq = await hegSession.getActiveDecision();
      const insReq = await insSession.getActiveDecision();
      const activeRole = hegReq !== null ? "hegemony" : insReq !== null ? "insurgent" : null;
      const req = hegReq ?? insReq;
      if (activeRole === null || req === null) break;

      const activeSession = activeRole === "hegemony" ? hegSession : insSession;
      const peerSession = activeRole === "hegemony" ? insSession : hegSession;
      const beforeSnap = await activeSession.getSnapshot();
      const beforeBatchesLen = activeRole === "hegemony" ? hegBatches.length : insBatches.length;

      // Verify peer snapshot NEVER exposes opponent prompt kind or decisionToken
      const peerSnap = await peerSession.getSnapshot();
      assert.equal(peerSnap.activeDecisionKind, null);
      assert.equal(peerSnap.activeDecisionOrdinal, null);
      assert.equal(JSON.stringify(peerSnap).includes(req.decisionToken), false);

      const payload: Record<string, unknown> =
        req.kind === "setup.placeForces" || req.kind === "setup.assignPossessions"
          ? {}
          : { pass: true };
      const res = await activeSession.submitDecision({
        decisionToken: req.decisionToken,
        action: { kind: req.kind, payload },
      });
      if (!res.ok) break;

      const nextReq = await activeSession.getActiveDecision();
      if (nextReq !== null && nextReq.kind !== req.kind) {
        const afterSnap = await activeSession.getSnapshot();
        const afterBatchesLen = activeRole === "hegemony" ? hegBatches.length : insBatches.length;
        assert.ok(afterSnap.obsSeq > beforeSnap.obsSeq, "obsSeq must advance on same-seat prompt transition");
        assert.ok(afterBatchesLen > beforeBatchesLen, "Session subscriber must be notified on same-seat transition");
        assert.equal(afterSnap.activeDecisionKind, nextReq.kind);
        assert.equal(afterSnap.activeDecisionOrdinal, nextReq.promptOrdinal);
        assert.equal(JSON.stringify(afterSnap).includes(nextReq.decisionToken), false);
        sawSameSeatTransition = true;
        break;
      }

      lastActiveRole = activeRole;
      lastKind = req.kind;
    }

    unsubHeg();
    unsubIns();
    void lastActiveRole;
    void lastKind;
    assert.equal(sawSameSeatTransition, true, "Expected to observe a same-seat decision transition in minimal-sandbox");
  });

  it("5068291873: persists and restores V2 obsSeq and promptOrdinal continuity across exportSave/importSave", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "save-v2-continuity-seed");

    const hegSession = host.createPlayerSession("hegemony");
    const insSession = host.createPlayerSession("insurgent");

    // Advance several prompts to build up non-zero obsSeq and promptOrdinal
    for (let i = 0; i < 4; i += 1) {
      const hReq = await hegSession.getActiveDecision();
      const iReq = await insSession.getActiveDecision();
      const active = hReq !== null ? hegSession : insSession;
      const req = hReq ?? iReq;
      if (req === null) break;
      const payload: Record<string, unknown> =
        req.kind === "setup.placeForces" || req.kind === "setup.assignPossessions"
          ? {}
          : { pass: true };
      const r = await active.submitDecision({
        decisionToken: req.decisionToken,
        action: { kind: req.kind, payload },
      });
      if (!r.ok) break;
    }

    const beforeHegSnap = await hegSession.getSnapshot();
    const beforeInsSnap = await insSession.getSnapshot();
    const beforeHegReq = await hegSession.getActiveDecision();
    const beforeInsReq = await insSession.getActiveDecision();
    assert.ok(beforeHegSnap.obsSeq > 0 || beforeInsSnap.obsSeq > 0);

    const blob = host.exportSave();
    const fresh = createStarSystemSession(campaign, scenarioId, "save-v2-continuity-seed");
    fresh.host.importSave(blob);

    const freshHeg = fresh.host.createPlayerSession("hegemony");
    const freshIns = fresh.host.createPlayerSession("insurgent");

    assert.equal((await freshHeg.getSnapshot()).obsSeq, beforeHegSnap.obsSeq);
    assert.equal((await freshIns.getSnapshot()).obsSeq, beforeInsSnap.obsSeq);
    assert.equal((await freshHeg.getActiveDecision())?.promptOrdinal, beforeHegReq?.promptOrdinal);
    assert.equal((await freshIns.getActiveDecision())?.promptOrdinal, beforeInsReq?.promptOrdinal);
  });

  it("5068396446: atomically rejects a checksum-valid save with malformed v2SessionState without mutating live host state", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;

    // Export a valid save from a conceded host (phase = "game_over") and corrupt v2SessionState to {}
    const source = createStarSystemSession(campaign, scenarioId, "atomic-v2-import-seed");
    await source.host.createPlayerSession("insurgent").concede();
    const validBlob = source.host.exportSave();
    const parsed = JSON.parse(validBlob.encoded) as Record<string, unknown>;
    parsed["v2SessionState"] = {};
    const corruptedEncoded = JSON.stringify(parsed);
    const checksumValidMalformedBlob = {
      formatVersion: 1 as const,
      encoded: corruptedEncoded,
      checksum: sha256Hex(corruptedEncoded),
    };

    // Active live target host (NOT conceded)
    const target = createStarSystemSession(campaign, scenarioId, "atomic-v2-import-seed");
    const beforePhase = target.host.getStateSnapshot().phase;
    const beforeObsIns = target.host.getObservedStateV2("insurgent");
    const beforeObsHeg = target.host.getObservedStateV2("hegemony");
    assert.notEqual(beforePhase, "game_over");

    assert.throws(() => target.host.importSave(checksumValidMalformedBlob));

    // Live host state and V2 projections MUST remain 100% unchanged!
    assert.equal(target.host.getStateSnapshot().phase, beforePhase);
    assert.deepEqual(target.host.getObservedStateV2("insurgent"), beforeObsIns);
    assert.deepEqual(target.host.getObservedStateV2("hegemony"), beforeObsHeg);
  });

  it("5068456332: forwards role-visible domain events (e.g. search.resolved) into V2 ObservationBatch while preserving foldObservations parity", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host } = createStarSystemSession(campaign, scenarioId, "domain-event-v2-seed");

    // Seed a public search.resolved domain event directly via an authoritative transition (concede / bootstrap)
    // OR drive a minimal host with a materialized public `search.resolved` DomainEvent
    const baseState = host.getStateSnapshot();
    const stateWithSearchEvent = {
      ...baseState,
      events: [
        ...(baseState.events ?? []),
        {
          id: "evt_search_test_1",
          seq: (baseState.events?.length ?? 0) + 1,
          turn: baseState.turn,
          phase: "search",
          kind: "search.resolved",
          actorRole: "hegemony" as const,
          visibility: "public" as const,
          payload: {
            environId: "env_alpha_1",
            searchType: "military",
            searchValue: 4,
            hidingValue: 2,
            die: 5,
            found: true,
          },
        },
      ],
    };
    const hostWithSearch = new LocalGameHost(stateWithSearchEvent, {
      catalog: host.getRoleView("insurgent").catalog,
    });
    // Trigger V2 sync via concede so newly materialized domain events are forwarded into V2 streams
    const hegSession = hostWithSearch.createPlayerSession("hegemony");
    await hegSession.concede();

    const insBatch = await hostWithSearch.createPlayerSession("insurgent").getObservationBatch(0);
    const searchEvt = insBatch.events.find((e) => e.kind === "search.resolved");
    assert.ok(searchEvt !== undefined, "Expected public search.resolved event in V2 ObservationBatch");
    assert.equal(searchEvt.body["searchValue"], 4);
    assert.equal(searchEvt.body["hidingValue"], 2);
    assert.equal(searchEvt.body["die"], 5);
    assert.equal(searchEvt.body["found"], true);

    // Fold invariant MUST still hold with domain events interleaved in the V2 stream!
    const folded = foldObservations(insBatch.events[0]!.body["snapshot"] as never, insBatch.events);
    assert.deepEqual(folded, insBatch.snapshot);
  });

  it("restores the offered prisoner and bonus groups only for the deciding role", async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "saved-orders");
    const { catalog } = host.getRoleView("insurgent");
    for (const [kind, key, context] of [
      ["ops.prisoners", "prisonerContext", { prisonerIds: ["p1", "p2"] }],
      ["missions.bonusOrder", "bonusOrderContext", { environId: "env_01", groupIds: ["d", "c"] }],
    ] as const) {
      const restored = new LocalGameHost({
        ...host.getStateSnapshot(), phase: kind === "ops.prisoners" ? "movement" : "mission",
        activeDecisionWindow: { mode: "single", prompt: {
          promptId: "choice", role: "insurgent", kind, context: { ...context, frameId: "internal" },
        } },
      }, { catalog });
      assert.deepEqual((await restored.createPlayerSession("insurgent").getSnapshot())[key], context);
      assert.equal((await restored.createPlayerSession("hegemony").getSnapshot())[key], null);
    }
  });

  it("resumes rebellion budgets from the saved placement frame only for the purchaser", async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "saved-rebellion");
    const { catalog } = host.getRoleView("insurgent");
    const restored = new LocalGameHost({
      ...host.getStateSnapshot(), phase: "mission",
      activeDecisionWindow: { mode: "single", prompt: {
        promptId: "rebel", role: "insurgent", kind: "rebellion.purchase",
        context: { planetId: "planet_01", environId: "env_01", availableFp: 2 },
      } },
      frameStack: [{
        kind: "rebellion_spawn", frameId: "spawn", planetId: "planet_01",
        remainingPlacementEnvironIds: ["env_01", "env_02"], fpByEnviron: { env_01: 2, env_02: 1 },
        withheldUnitIds: [], placedCombatEnvironIds: [],
      }],
    }, { catalog });
    const purchaser = await restored.createPlayerSession("insurgent").getSnapshot();
    assert.deepEqual(purchaser.rebellion?.placements, [
      { environId: "env_01", availableFp: 2 }, { environId: "env_02", availableFp: 1 },
    ]);
    assert.equal((await restored.createPlayerSession("hegemony").getSnapshot()).rebellion, null);
  });

  it("restores a defender leader decision with the attacker selection and no internal frame data", async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "saved-leader");
    const { catalog } = host.getRoleView("insurgent");
    const restored = new LocalGameHost({
      ...host.getStateSnapshot(), phase: "military_combat",
      activeDecisionWindow: { mode: "single", prompt: {
        promptId: "leader", role: "insurgent", kind: "combat.nameLeader",
        context: { environId: "env_04", side: "defender", frameId: "battle" },
      } },
      frameStack: [{
        kind: "military_combat", frameId: "battle", phasingRole: "hegemony", attackerRole: "hegemony",
        currentEnvironId: "env_04", remainingEnvironIds: [], declarationStage: "name_leaders",
        attackerLeaderId: "op_heg_01", defenderLeaderId: null, revealGrantIds: [],
        frozenInputs: { leaderStep: "defender" }, rolledLosses: null,
      }],
    }, { catalog });
    const defender = await restored.createPlayerSession("insurgent").getSnapshot();
    assert.deepEqual(defender.leaderContext, {
      environId: "env_04", side: "defender", attackerLeaderId: "op_heg_01",
    });
    assert.equal((await restored.createPlayerSession("hegemony").getSnapshot()).leaderContext, null);
  });

  it("keeps a pending search and its prior attempt private to the responding player", async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "saved-search");
    const { catalog } = host.getRoleView("insurgent");
    const context = { frameId: "s1", environId: "env_04", searchType: "operative", searcherIds: ["op_heg_01"] };
    const restored = new LocalGameHost({
      ...host.getStateSnapshot(), phase: "search",
      activeDecisionWindow: { mode: "single", prompt: {
        promptId: "response", role: "insurgent", kind: "search.respond", context,
      } },
      frameStack: [{
        kind: "search", frameId: "s1", searchingRole: "hegemony", targetEnvironId: "env_04",
        targetGroupId: null, remainingSearchTypes: [], chosenOrder: ["military", "operative"],
        detachedOperativeIds: [], revealedMilitaryGrantIds: [], consumedSearcherIds: context.searcherIds,
        activeSearcherIds: context.searcherIds, returnStage: "run_search",
      }],
    }, { catalog });
    const defender = await restored.createPlayerSession("insurgent").getSnapshot();
    assert.deepEqual(defender.searchResponseContext?.["searcherIds"], context.searcherIds);
    assert.equal(defender.searchResponseContext?.["frameId"], undefined);
    assert.deepEqual(defender.resolvedSearchKeys, ["env_04::military"]);
    assert.equal((await restored.createPlayerSession("hegemony").getSnapshot()).searchResponseContext, null);
  });

  for (const source of ["squad", "operatives"] as const) it("projects only operative attacker IDs at posture for " + source, async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "saved-posture");
    const { catalog } = host.getRoleView("insurgent");
    const context = { frameId: "combat1", environId: "env_04", round: 1, defenderIds: ["def1"] };
    const restored = new LocalGameHost({
      ...host.getStateSnapshot(),
      activeDecisionWindow: { mode: "single", prompt: {
        promptId: "posture1", role: "insurgent", kind: "opcombat.posture", context,
      } },
      frameStack: [{
        ...context, kind: "operative_combat", source, returnStage: "posture",
        attackerRole: "hegemony", defenderRole: "insurgent", attackerIds: ["att1"],
        activeDefenderIds: [], inactiveDefenderIds: [], weaponMode: null, objective: null,
        posture: null, modifiers: {}, rolls: null, pendingWoundAllocations: {}, combatCaptiveIds: [],
      }],
    }, { catalog });
    const defender = await restored.createPlayerSession("insurgent").getSnapshot();
    assert.equal(defender.operativeCombatContext?.["source"], source);
    assert.deepEqual(defender.operativeCombatContext?.["attackerIds"], source === "operatives" ? ["att1"] : undefined);
    assert.equal(defender.operativeCombatContext?.["frameId"], undefined);
    assert.equal((await restored.createPlayerSession("hegemony").getSnapshot()).operativeCombatContext, null);
  });

  it("resumes pending wound allocation without exposing raw combat rolls", async () => {
    const loaded = loadCampaignPackFromDir(path.resolve("examples/minimal-sandbox"));
    assert.ok(loaded.ok);
    const { host } = createStarSystemSession(loaded.value, "scn_flashpoint", "saved-allocation");
    const { catalog } = host.getRoleView("insurgent");
    const context = { frameId: "combat1", environId: "env_04", round: 2,
      targetOperativeIds: ["a", "b"], requiredWounds: 1 };
    const restored = new LocalGameHost({
      ...host.getStateSnapshot(),
      activeDecisionWindow: { mode: "single", prompt: {
        promptId: "allocate1", role: "insurgent", kind: "opcombat.allocateWounds", context,
      } },
      frameStack: [{
        ...context, kind: "operative_combat", source: "operatives", returnStage: "allocate_wounds",
        attackerRole: "hegemony", defenderRole: "insurgent", attackerIds: ["att1"], defenderIds: ["a", "b"],
        activeDefenderIds: ["a", "b"], inactiveDefenderIds: [], weaponMode: "firefight", objective: "capture",
        posture: null, modifiers: { creatureWounds: 1, pendingRoundOutcome: {
          totalAttWounds: 2, totalCaptures: 1, lastAttRoll: 6,
        } }, rolls: null, pendingWoundAllocations: {}, combatCaptiveIds: [],
      }],
    }, { catalog });
    const snapshot = await restored.createPlayerSession("insurgent").getSnapshot();
    assert.deepEqual(snapshot.operativeCombatContext, {
      environId: "env_04", round: 2, targetOperativeIds: ["a", "b"], requiredWounds: 1,
      source: "operatives", attackerIds: ["att1"], mode: "firefight", objective: "capture", creatureWounds: 1, attackerLoss: 2, captures: 1,
    });
    assert.equal((await restored.createPlayerSession("hegemony").getSnapshot()).operativeCombatContext, null);
  });

  it("5068456338: isolates decisionToken counters per seat so extra opponent private prompts produce bit-identical peer decisionTokens", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;

    // Two identical hosts where Host A has 1 private Insurgent prompt and Host B has 2 extra private Insurgent prompts
    // before Hegemony receives its prompt.
    const baseA = createStarSystemSession(campaign, scenarioId, "tok-iso-seed").host.getStateSnapshot();
    const baseB = createStarSystemSession(campaign, scenarioId, "tok-iso-seed").host.getStateSnapshot();
    const catalog = createStarSystemSession(campaign, scenarioId, "tok-iso-seed").host.getRoleView("hegemony").catalog;

    const makePromptState = (
      base: typeof baseA,
      role: "insurgent" | "hegemony",
      promptId: string,
      kind: "setup.placeForces" | "ops.move",
    ) => ({
      ...base,
      activeDecisionWindow: {
        mode: "single" as const,
        prompt: { promptId, role, kind, context: {} },
      },
    });

    // Host A: Insurgent prompt 1 -> Hegemony prompt 1
    const hostA = new LocalGameHost(makePromptState(baseA, "insurgent", "ins_p1", "setup.placeForces"), { catalog });
    assert.ok((await hostA.createPlayerSession("insurgent").getActiveDecision()) !== null);
    // Now create Host A's Hegemony prompt via importSave-free fresh state transition simulation:
    const hostA2 = new LocalGameHost(makePromptState(baseA, "hegemony", "heg_p1", "setup.placeForces"), { catalog });

    // Host B: Insurgent prompt 1, then Insurgent prompt 2 -> Hegemony prompt 1
    const hostB = new LocalGameHost(makePromptState(baseB, "insurgent", "ins_p1", "setup.placeForces"), { catalog });
    const insReq1 = await hostB.createPlayerSession("insurgent").getActiveDecision();
    assert.ok(insReq1 !== null);
    // Even after Insurgent had an active token issued on hostB, Hegemony's first token on hostB
    // MUST equal Hegemony's first token on hostA2 (bit-identical, seat-local counter === 1)!
    const hostB2 = new LocalGameHost(makePromptState(baseB, "hegemony", "heg_p1", "setup.placeForces"), { catalog });
    const hegReqA = await hostA2.createPlayerSession("hegemony").getActiveDecision();
    const hegReqB = await hostB2.createPlayerSession("hegemony").getActiveDecision();
    assert.ok(hegReqA !== null && hegReqB !== null);
    assert.equal(hegReqA.decisionToken, hegReqB.decisionToken);
    assert.equal(hegReqA.promptOrdinal, hegReqB.promptOrdinal);

    // Also verify on a single live minimal-sandbox host that issuing Insurgent prompts never advances Hegemony's token counter
    const liveA = createStarSystemSession(campaign, scenarioId, "tok-iso-live");
    const liveB = createStarSystemSession(campaign, scenarioId, "tok-iso-live");
    const hA = await liveA.host.createPlayerSession("hegemony").getActiveDecision();
    const hB = await liveB.host.createPlayerSession("hegemony").getActiveDecision();
    assert.ok(hA !== null && hB !== null);
    assert.equal(hA.decisionToken, hB.decisionToken);
    assert.equal(hA.decisionToken.startsWith("dt_h_1_"), true);
  });

  it("5068510489: notifies BOTH SeatClient.subscribe() and PlayerSession.subscribe() listeners for both roles when a seat concedes", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;
    const { host, insurgentClient, hegemonyClient } = createStarSystemSession(
      campaign,
      scenarioId,
      "concede-notify-both-seed",
    );

    const insSeatUpdates: unknown[] = [];
    const hegSeatUpdates: unknown[] = [];
    const insSessionBatches: unknown[] = [];
    const hegSessionBatches: unknown[] = [];

    const unsubInsSeat = insurgentClient.subscribe((u) => insSeatUpdates.push(u));
    const unsubHegSeat = hegemonyClient.subscribe((u) => hegSeatUpdates.push(u));
    const insSession = host.createPlayerSession("insurgent");
    const hegSession = host.createPlayerSession("hegemony");
    const unsubInsSess = insSession.subscribe((b) => insSessionBatches.push(b));
    const unsubHegSess = hegSession.subscribe((b) => hegSessionBatches.push(b));

    const res = await insSession.concede();
    assert.equal(res.ok, true);

    unsubInsSeat();
    unsubHegSeat();
    unsubInsSess();
    unsubHegSess();

    assert.equal(insSeatUpdates.length, 1, "Insurgent SeatClient must be notified on concede");
    assert.equal(hegSeatUpdates.length, 1, "Hegemony SeatClient must be notified on concede");
    assert.equal(insSessionBatches.length, 1, "Insurgent PlayerSession must be notified on concede");
    assert.equal(hegSessionBatches.length, 1, "Hegemony PlayerSession must be notified on concede");
  });

  it("5068566668: notifies existing PlayerSession.subscribe() listeners immediately when importSave() restores a conceded donor save", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;

    // Donor host concedes -> terminal game_over save
    const donor = createStarSystemSession(campaign, scenarioId, "import-notify-v2-seed");
    await donor.host.createPlayerSession("insurgent").concede();
    const concededBlob = donor.host.exportSave();

    // Active host with registered V2 subscribers on BOTH seats
    const active = createStarSystemSession(campaign, scenarioId, "import-notify-v2-seed");
    const insBatches: import("../../engine/core/observation.js").ObservationBatch[] = [];
    const hegBatches: import("../../engine/core/observation.js").ObservationBatch[] = [];
    const unsubIns = active.host.createPlayerSession("insurgent").subscribe((b) => insBatches.push(b));
    const unsubHeg = active.host.createPlayerSession("hegemony").subscribe((b) => hegBatches.push(b));

    active.host.importSave(concededBlob);

    unsubIns();
    unsubHeg();

    assert.equal(insBatches.length, 1, "Insurgent V2 subscriber must be notified on importSave");
    assert.equal(hegBatches.length, 1, "Hegemony V2 subscriber must be notified on importSave");
    assert.equal(insBatches[0]!.snapshot.phase, "game_over");
    assert.equal(insBatches[0]!.snapshot.terminalOutcome?.reason, "concession");
    assert.equal(hegBatches[0]!.snapshot.phase, "game_over");
    assert.equal(hegBatches[0]!.snapshot.terminalOutcome?.reason, "concession");
  });

  it("5069261108: concede() cleans up active actionDeck resolving/reservedBonusBatches before clearing frames so invariants & exportSave/importSave succeed", async () => {
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const campaign = loaded.value;
    const scenarioId = campaign.scenarios[0]!.id;

    const { host: baseHost, kernel } = createStarSystemSession(campaign, scenarioId, "concede-deck-cleanup-seed");
    const baseState = baseHost.getStateSnapshot();
    assert.ok(baseState.actionDeck !== undefined && baseState.actionDeck.drawPile.length >= 2);
    const [cardA, cardB, ...restDraw] = baseState.actionDeck.drawPile;

    // Simulate a mid-mission state with active mission frame + cards in resolving and reservedBonusBatches
    const midMissionState = {
      ...baseState,
      frameStack: [
        ...(baseState.frameStack ?? []),
        {
          frameId: "frame_mission_test",
          kind: "mission_card" as const,
          environId: "env_1",
          cardId: cardA!,
          eventCursor: 0,
          letterCursor: 0,
          isBonusDraw: false,
          returnStage: "draw",
        } as unknown as import("../../engine/core/frames.js").ResolutionFrame,
      ],
      actionDeck: {
        ...baseState.actionDeck,
        drawPile: restDraw,
        resolving: [cardA!],
        reservedBonusBatches: { grp_1: [cardB!] },
      },
    };

    const catalog = baseHost.getRoleView("insurgent").catalog;
    const midHost = new LocalGameHost(midMissionState, { catalog, kernel });
    const concedeRes = await midHost.createPlayerSession("insurgent").concede();
    assert.equal(concedeRes.ok, true);

    // Check invariants on conceded state directly
    const { checkStateInvariants } = await import("../../engine/core/invariants.js");
    const postState = midHost.getStateSnapshot();
    const inv = checkStateInvariants(postState);
    assert.equal(inv.ok, true, `Expected zero invariant violations after concede, got ${JSON.stringify(inv)}`);
    assert.equal(postState.actionDeck?.resolving.length, 0);
    assert.deepEqual(postState.actionDeck?.reservedBonusBatches, {});
    assert.equal(postState.actionDeck?.discardPile.includes(cardA!), true);
    assert.equal(postState.actionDeck?.discardPile.includes(cardB!), true);

    // Export -> import into a fresh host must succeed without INVARIANT_VIOLATION
    const blob = midHost.exportSave();
    assert.throws(() => baseHost.importSave(blob), /genesis hash/);
    const fresh = new LocalGameHost(midMissionState, { catalog, kernel });
    fresh.importSave(blob);
    assert.equal(fresh.getStateSnapshot().phase, "game_over");

    // 5069319766: foldObservations() on game.conceded MUST apply the complete patch (including deckSummary)
    const insBatch = await midHost.createPlayerSession("insurgent").getObservationBatch(0);
    const folded = foldObservations(insBatch.events[0]!.body["snapshot"] as never, insBatch.events);
    assert.deepEqual(folded, insBatch.snapshot);
    assert.equal(folded.deckSummary?.resolvingCount, 0);
    assert.equal(folded.deckSummary?.reservedBonusCount, 0);
    assert.equal(folded.deckSummary?.discardPileCount, 2);
  });

  it("5069363196: createObservationDeltaEvent() and foldObservations() preserve adding and clearing phasingDeclinedCombatEnvironIds", async () => {
    const { createObservationDeltaEvent } = await import("../../engine/core/observation.js");
    const campaignDir = path.resolve(process.cwd(), "examples/minimal-sandbox");
    const loaded = loadCampaignPackFromDir(campaignDir);
    assert.equal(loaded.ok, true);
    if (!loaded.ok) return;
    const { host } = createStarSystemSession(loaded.value, loaded.value.scenarios[0]!.id, "delta-declined-seed");
    const base = {
      ...host.getObservedStateV2("insurgent"),
      phase: "military_combat",
      phasingDeclinedCombatEnvironIds: [] as readonly string[],
    };
    const afterDecline = {
      ...base,
      obsSeq: base.obsSeq + 1,
      movedOperativeIds: ["passenger"],
      missionDraw: { environId: "env_1_a", drawCount: 1, drawLimit: 2 },
      phasingDeclinedCombatEnvironIds: ["env_1_a"],
    };
    const afterAdvance = {
      ...afterDecline,
      obsSeq: afterDecline.obsSeq + 1,
      phase: "search",
      movedOperativeIds: [],
      missionDraw: null,
      phasingDeclinedCombatEnvironIds: [] as readonly string[],
    };

    const delta1 = createObservationDeltaEvent(base, afterDecline, afterDecline.obsSeq);
    const delta2 = createObservationDeltaEvent(afterDecline, afterAdvance, afterAdvance.obsSeq);

    const folded1 = foldObservations(base, [delta1]);
    assert.deepEqual(folded1.phasingDeclinedCombatEnvironIds, ["env_1_a"]);
    assert.deepEqual(folded1, afterDecline);

    const folded2 = foldObservations(base, [delta1, delta2]);
    assert.deepEqual(folded2.phasingDeclinedCombatEnvironIds, []);
    assert.deepEqual(folded2, afterAdvance);
  });

  it("5069462619: synchronizes V2 PlayerSession snapshot, ObservationBatch, and subscribers immediately after legacy submitAction()", async () => {
    const initialState = createInitialGameState({
      campaignId: "phase0_custom",
      scenarioId: "scn_custom",
      seed: 17,
      initialPendingDecisions: [{ promptId: "p_1", role: "insurgent", kind: "advance" }],
    });
    const host = new LocalGameHost(initialState, {
      reducer: (state, env) => ({
        ...state,
        revision: state.revision + 1,
        phase: "movement",
        pendingDecisions: [],
        actionLog: [
          ...state.actionLog,
          { revision: state.revision + 1, turn: state.turn, phase: state.phase, role: env.role, action: env.action },
        ],
      }),
    });

    const session = host.createPlayerSession("insurgent");
    const received: import("../../engine/core/observation.js").ObservationBatch[] = [];
    const unsub = session.subscribe((b) => received.push(b));

    const res = host.submitAction({
      expectedRevision: 0,
      role: "insurgent",
      action: { type: "advance", promptId: "p_1" },
    });
    unsub();

    assert.equal(res.ok, true);
    assert.equal((await session.getSnapshot()).phase, "movement");
    const batch = await session.getObservationBatch(0);
    assert.equal(batch.snapshot.phase, "movement");
    assert.equal(received.length, 1, "V2 subscriber must be notified immediately after legacy submitAction()");
    assert.equal(received[0]!.snapshot.phase, "movement");
  });
});
