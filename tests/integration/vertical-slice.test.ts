import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { RandomLegalAgent, StarSystemHeuristicAgent, type StarSystemAgent } from "../../engine/ai/index.js";
import type { CampaignPack } from "../../engine/core/campaign.js";
import type { SeatClient } from "../../engine/core/client.js";
import { checkStateInvariants } from "../../engine/core/invariants.js";
import type { Role, ScenarioId } from "../../engine/core/ids.js";
import { verifyReplay } from "../../engine/core/replay.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { clearDanglingPrisonerGuards } from "../../engine/rules/effects/helpers.js";
import {
  buildPublicCatalog,
  createStarSystemKernel,
  createStarSystemSession,
  type StarSystemSession,
} from "../../engine/rules/star-system.js";
import { buildLiveOddsCard } from "../../engine/ui/view-model/live-decision.js";

const SANDBOX_DIR = path.resolve(process.cwd(), "examples/minimal-sandbox");

function loadSandboxCampaign(): CampaignPack {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true, loaded.ok ? "" : `Failed to load minimal-sandbox: ${loaded.errors.join("; ")}`);
  return loaded.value;
}

async function driveMatchToCompletion(
  session: StarSystemSession,
  insurgentAgent: StarSystemAgent,
  hegemonyAgent: StarSystemAgent,
  maxDecisions = 600,
): Promise<{
  readonly decisions: number;
  readonly decisionKinds: ReadonlySet<string>;
  readonly eventKinds: ReadonlySet<string>;
  readonly simultaneousSeen: boolean;
}> {
  const clients: Record<Role, SeatClient<Role>> = {
    insurgent: session.insurgentClient as SeatClient<Role>,
    hegemony: session.hegemonyClient as SeatClient<Role>,
  };
  const agents: Record<Role, StarSystemAgent> = {
    insurgent: insurgentAgent,
    hegemony: hegemonyAgent,
  };

  const decisionKinds = new Set<string>();
  const eventKinds = new Set<string>();
  let simultaneousSeen = false;
  let decisions = 0;

  while (decisions < maxDecisions) {
    const snap = session.host.getStateSnapshot();
    const inv = checkStateInvariants(snap);
    assert.equal(
      inv.ok,
      true,
      `Invariant violation at rev ${snap.revision}: ${inv.ok ? "" : inv.violations.map((v) => v.message).join("; ")}`,
    );

    if (snap.board?.outcome !== null && snap.board?.outcome !== undefined) {
      break;
    }

    const win = snap.activeDecisionWindow;
    assert.ok(
      win !== null && win !== undefined,
      `Stalled without decision window or terminal outcome at turn=${snap.turn}, phase=${snap.phase}, boardPhase=${snap.board?.activeTurnPhase}`,
    );

    const activeRoles: Role[] =
      win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
    if (win.mode === "simultaneous") {
      simultaneousSeen = true;
    }

    let submitted = false;
    for (const role of activeRoles) {
      const rv = await clients[role].getView();
      const prompt = rv.observed.visiblePrompts?.[0];
      if (prompt === null || prompt === undefined) continue;

      const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
      const action = agents[role].selectDecision({
        observed: rv.observed,
        prompt,
        legal,
        catalog: rv.catalog,
        queries: session.queries,
      });

      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: prompt.promptId,
        action,
      });
      assert.equal(
        res.ok,
        true,
        `Submission failed for role=${role}, kind=${prompt.kind}, payload=${JSON.stringify(action.payload)}: ${
          res.ok ? "" : `${res.code}: ${res.message}`
        }`,
      );
      decisionKinds.add(prompt.kind);
      decisions += 1;
      submitted = true;
    }

    assert.equal(submitted, true, "No eligible role could submit in active decision window.");
  }

  const finalSnap = session.host.getStateSnapshot();
  for (const evt of finalSnap.events ?? []) {
    eventKinds.add(evt.kind);
  }
  assert.ok(
    finalSnap.board?.outcome !== null && finalSnap.board?.outcome !== undefined,
    `Match did not reach terminal outcome within ${maxDecisions} decisions (turn=${finalSnap.turn}, phase=${finalSnap.phase})`,
  );

  return { decisions, decisionKinds, eventKinds, simultaneousSeen };
}

test("Gate I.0: createStarSystemKernel and buildPublicCatalog compose all 16 handlers, 1 phaseDriver, and 8 profiles cleanly", () => {
  const campaign = loadSandboxCampaign();
  const kernel = createStarSystemKernel(campaign);
  assert.equal(Object.keys(kernel.handlers).length, 16);
  assert.equal(Object.keys(kernel.profiles).length, 8);
  assert.ok(kernel.modifiers.all.length > 0);

  const catalog = buildPublicCatalog(campaign, "scn_flashpoint");
  assert.equal(catalog.scenarioId, "scn_flashpoint");
  assert.equal(catalog.systems.length, 1);
  assert.equal(catalog.characters.length, 10);
  assert.equal(catalog.units.length, 15);
  assert.equal("events" in (catalog as unknown as Record<string, unknown>), false);
});

test("Gate I.1: Movement -> Reaction -> Military Combat -> Simultaneous loss.allocate (RUL-21 both commit orders) -> Post-Elimination Squad Combat", async () => {
  const campaign = loadSandboxCampaign();

  // Run the exact same combat scenario twice, flipping the simultaneous loss.allocate commit order
  const semanticSnapshots: unknown[] = [];
  for (const commitOrder of [
    ["insurgent", "hegemony"] as const,
    ["hegemony", "insurgent"] as const,
  ]) {
    const session = createStarSystemSession(campaign, "scn_flashpoint", 4);
    const heg = session.hegemonyClient;
    const ins = session.insurgentClient;

    // 1. Setup: Hegemony places forces in env_01; Insurgent places forces in env_04
    const hegSetupView = await heg.getView();
    assert.equal(hegSetupView.observed.visiblePrompts?.[0]?.kind, "setup.placeForces");
    const r1 = await heg.submit({
      expectedView: hegSetupView.view,
      promptId: hegSetupView.observed.visiblePrompts?.[0]!.promptId,
      action: { kind: "setup.placeForces", payload: { operativeEnvironId: "env_01" } },
    });
    assert.equal(r1.ok, true, r1.ok ? "" : `${r1.code}: ${r1.message}`);

    const insSetupView = await ins.getView();
    assert.equal(insSetupView.observed.visiblePrompts?.[0]?.kind, "setup.placeForces");
    const r2 = await ins.submit({
      expectedView: insSetupView.view,
      promptId: insSetupView.observed.visiblePrompts?.[0]!.promptId,
      action: { kind: "setup.placeForces", payload: { operativeEnvironId: "env_04" } },
    });
    assert.equal(r2.ok, true, r2.ok ? "" : `${r2.code}: ${r2.message}`);

    // 2. Insurgent ops.begin_movement
    const insBeginView = await ins.getView();
    assert.equal(insBeginView.observed.visiblePrompts?.[0]?.kind, "ops.begin_movement");
    const r3 = await ins.submit({
      expectedView: insBeginView.view,
      promptId: insBeginView.observed.visiblePrompts?.[0]!.promptId,
      action: { kind: "ops.begin_movement", payload: {} },
    });
    assert.equal(r3.ok, true);

    // 3. Insurgent moves 2 military units into an environ occupied by Hegemony to trigger Reaction + Military Combat + Simultaneous loss.allocate
    const snapBeforeMove = session.host.getStateSnapshot();
    const hegOccupiedEnv = Object.values(snapBeforeMove.board!.units).find(
      (u) => u.role === "hegemony" && u.status === "on_map" && u.environId !== null,
    )?.environId;
    const mobileTemplateIds = new Set(
      campaign.units.filter((t) => t.mobile).map((t) => t.id),
    );
    const insUnits = Object.values(snapBeforeMove.board!.units)
      .filter(
        (u) =>
          u.role === "insurgent" &&
          u.status === "on_map" &&
          u.environId !== null &&
          mobileTemplateIds.has(u.templateId),
      )
      .slice(0, 2);
    assert.ok(hegOccupiedEnv !== undefined && insUnits.length >= 1);

    const insMoveView = await ins.getView();
    assert.equal(insMoveView.observed.visiblePrompts?.[0]?.kind, "ops.move");
    const r4 = await ins.submit({
      expectedView: insMoveView.view,
      promptId: insMoveView.observed.visiblePrompts?.[0]!.promptId,
      action: {
        kind: "ops.move",
        payload: {
          originEnvironId: insUnits[0]!.environId,
          destinationEnvironId: hegOccupiedEnv,
          cohortIds: insUnits.map((u) => u.id),
          escortUnitIds: insUnits.map((u) => u.id),
          mode: "military_escort",
        },
      },
    });
    assert.equal(r4.ok, true);

    // Step through any defense fire, then end movement, pass reaction, declare combat, and verify simultaneous loss.allocate
    const insAgent = new RandomLegalAgent({ role: "insurgent", policy: "aggressive", seed: "i1-ins" });
    const hegAgent = new RandomLegalAgent({ role: "hegemony", policy: "aggressive", seed: "i1-heg" });
    const clients: Record<Role, SeatClient<Role>> = {
      insurgent: ins as SeatClient<Role>,
      hegemony: heg as SeatClient<Role>,
    };
    const agents: Record<Role, StarSystemAgent> = { insurgent: insAgent, hegemony: hegAgent };

    let sawMilitaryCombatOrLoss = false;
    let sawSimultaneousLoss = false;
    for (let step = 0; step < 80; step += 1) {
      const snap = session.host.getStateSnapshot();
      if (snap.board?.outcome !== null || snap.turn > 1) break;
      const win = snap.activeDecisionWindow;
      if (win === null || win === undefined) break;

      if (win.mode === "simultaneous") {
        sawSimultaneousLoss = true;
        // Submit in the exact commit order under test (insurgent-first vs hegemony-first)
        for (const role of commitOrder) {
          const rv = await clients[role].getView();
          const prompt = rv.observed.visiblePrompts?.[0];
          if (prompt === null || prompt === undefined) continue;
          const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
          const action = agents[role].selectDecision({
            observed: rv.observed,
            prompt,
            legal,
            catalog: rv.catalog,
          });
          const res = await clients[role].submit({
            expectedView: rv.view,
            promptId: prompt.promptId,
            action,
          });
          assert.equal(res.ok, true);
        }
        sawMilitaryCombatOrLoss = true;
        break;
      }

      const role = win.prompt.role;
      const rv = await clients[role].getView();
      const prompt = rv.observed.visiblePrompts?.[0]!;
      let action;
      if (prompt.kind === "ops.move") {
        action = { kind: "ops.move" as const, payload: { done: true } };
      } else if (prompt.kind === "reaction.move") {
        action = { kind: "reaction.move" as const, payload: { pass: true } };
      } else if (prompt.kind === "combat.declare") {
        sawMilitaryCombatOrLoss = true;
        action = { kind: "combat.declare" as const, payload: { attack: true } };
      } else if (prompt.kind === "base.fire") {
        action = { kind: "base.fire" as const, payload: { fire: false } };
      } else {
        const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
        action = agents[role].selectDecision({
          observed: rv.observed,
          prompt,
          legal,
          catalog: rv.catalog,
        });
      }
      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: prompt.promptId,
        action,
      });
      assert.equal(res.ok, true, `Failed on ${prompt.kind}: ${res.ok ? "" : res.message}`);
    }

    assert.equal(sawMilitaryCombatOrLoss, true, "Expected military combat sequence to trigger.");
    if (sawSimultaneousLoss) {
      const s = session.host.getStateSnapshot();
      semanticSnapshots.push({
        board: s.board,
        rng: s.rng,
        events: s.events,
        frameStack: s.frameStack,
        activeDecisionWindow: s.activeDecisionWindow,
      });
    }
  }

  assert.equal(
    semanticSnapshots.length,
    2,
    "Expected simultaneous loss.allocate (RUL-21) to execute in both commit orders.",
  );
  assert.deepEqual(
    semanticSnapshots[0],
    semanticSnapshots[1],
    "Simultaneous loss.allocate (RUL-21) must produce identical board/RNG/events regardless of commit order.",
  );
});

test("Gate I.2: Mission Assignment -> 30-Card Action Draw -> Events/Search/Rebellion -> Cleanup -> Interphase -> Victory", async () => {
  const campaign = loadSandboxCampaign();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "gate-i-missions-seed-42");

  const insAgent = new StarSystemHeuristicAgent({ role: "insurgent", seed: "m-ins-42" });
  const hegAgent = new StarSystemHeuristicAgent({ role: "hegemony", seed: "m-heg-42" });

  const result = await driveMatchToCompletion(session, insAgent, hegAgent, 800);
  assert.ok(result.decisions > 10, `Expected multi-turn match, got ${result.decisions} decisions`);
  assert.ok(result.decisionKinds.has("setup.placeForces"));
  assert.ok(result.decisionKinds.has("ops.begin_movement"));
  assert.ok(result.decisionKinds.has("ops.move"));
  assert.ok(result.decisionKinds.has("missions.assign"), "Expected missions.assign in live match");
  assert.ok(
    result.decisionKinds.has("missions.drawOrStop"),
    "Expected 30-card action draw loop (missions.drawOrStop) in live match",
  );
});

test("Gate I.3: Deterministic Replay (verifyReplay) & Mid-Interrupt Save/Load round-trip hash equality", async () => {
  const campaign = loadSandboxCampaign();
  const seed = "gate-i-replay-seed-99";
  const session = createStarSystemSession(campaign, "scn_flashpoint", seed);

  const insAgent = new StarSystemHeuristicAgent({ role: "insurgent", seed: "rep-ins" });
  const hegAgent = new RandomLegalAgent({ role: "hegemony", policy: "uniform", seed: "rep-heg" });

  // Advance partway through the match, export save, import into a fresh session, verify hash equality, then finish
  const clients: Record<Role, SeatClient<Role>> = {
    insurgent: session.insurgentClient as SeatClient<Role>,
    hegemony: session.hegemonyClient as SeatClient<Role>,
  };
  const agents: Record<Role, StarSystemAgent> = { insurgent: insAgent, hegemony: hegAgent };

  let savedBlob = null;
  let savedHash = "";
  for (let i = 0; i < 20; i += 1) {
    const snap = session.host.getStateSnapshot();
    if (snap.board?.outcome !== null) break;
    const win = snap.activeDecisionWindow!;
    const roles: Role[] = win.mode === "single" ? [win.prompt.role] : win.prompts.map((p) => p.role);
    for (const role of roles) {
      const rv = await clients[role].getView();
      const prompt = rv.observed.visiblePrompts?.[0];
      if (!prompt) continue;
      const legal = session.kernel.intents.legalFor(rv.observed, prompt, rv.catalog);
      const action = agents[role].selectDecision({
        observed: rv.observed,
        prompt,
        legal,
        catalog: rv.catalog,
      });
      const res = await clients[role].submit({
        expectedView: rv.view,
        promptId: prompt.promptId,
        action,
      });
      assert.equal(res.ok, true);
    }
    if (i === 10) {
      savedHash = session.host.getStateHash();
      savedBlob = await session.storageClient.exportSave();
    }
  }

  assert.ok(savedBlob !== null, "Expected mid-match save blob.");

  // Import save into fresh session and verify bit-exact state hash parity
  const loadedSession = createStarSystemSession(campaign, "scn_flashpoint", seed);
  await loadedSession.storageClient.importSave(savedBlob);
  assert.equal(loadedSession.host.getStateHash(), savedHash);

  // Full deterministic replay verification on the original session's ReplayRecord
  const replay = session.host.getReplayRecord();
  const replaySession = createStarSystemSession(campaign, "scn_flashpoint", seed);
  const verified = verifyReplay(replay, replaySession.host);
  assert.equal(
    verified.ok,
    true,
    verified.ok ? "" : `Replay failed at rev ${verified.failedAtRevision}: ${verified.code}: ${verified.message}`,
  );
  if (verified.ok) {
    assert.equal(replaySession.host.getStateHash(), session.host.getStateHash());
  }
});

test("Gate I.4: Full Autonomous Matches (RandomLegalAgent vs StarSystemHeuristicAgent) on both scn_spark and scn_flashpoint", async () => {
  const campaign = loadSandboxCampaign();
  const scenarios: readonly ScenarioId[] = ["scn_spark", "scn_flashpoint"];

  for (const scenarioId of scenarios) {
    const session = createStarSystemSession(campaign, scenarioId, `gate-i-auto-${scenarioId}`);
    const insAgent = new StarSystemHeuristicAgent({ role: "insurgent", seed: `auto-ins-${scenarioId}` });
    const hegAgent = new RandomLegalAgent({ role: "hegemony", policy: "aggressive", seed: `auto-heg-${scenarioId}` });

    const stats = await driveMatchToCompletion(session, insAgent, hegAgent, 800);
    const outcome = session.host.getStateSnapshot().board?.outcome;
    assert.ok(outcome !== null && outcome !== undefined);
    assert.ok(outcome.winner === "insurgent" || outcome.winner === "hegemony");
    assert.ok(stats.decisions > 0);
  }
});

test("Cross-Track Integration Regressions: prisoner guard cleanup, 0-unit military search gating, ops.move hasInTransitOperatives, and multi-step missions.assign odds", async () => {
  const campaign = loadSandboxCampaign();
  const session = createStarSystemSession(campaign, "scn_flashpoint", "cross-track-reg-1");

  // 1. Eliminating a guard clears dangling guardedById so Track A checkStateInvariants passes cleanly
  const snap = session.host.getStateSnapshot();
  const board = snap.board!;
  const stateWithKilledGuard = clearDanglingPrisonerGuards({
    ...snap,
    board: {
      ...board,
      operatives: {
        ...board.operatives,
        op_heg_01: { ...board.operatives["op_heg_01"]!, lane: "eliminated", environId: null, transportId: null },
        op_ins_05: { ...board.operatives["op_ins_05"]!, lane: "prisoner", environId: "env_01", guardedById: "op_heg_01" },
      },
    },
  });
  assert.equal(stateWithKilledGuard.board!.operatives["op_ins_05"]!.guardedById, null);
  const inv = checkStateInvariants(stateWithKilledGuard);
  assert.equal(inv.ok, true, inv.ok ? "" : inv.violations.map((v) => v.message).join("; "));

  // 2. search.declare disables "military" when searchingRole has 0 friendly military units in target environ
  const hegView = await session.hegemonyClient.getView();
  const emptyMilView = {
    ...hegView.observed,
    planets: (hegView.observed.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) => (e.id === "env_03" ? { ...e, military: [] } : e)),
    })),
  };
  const searchPrompt = {
    promptId: "prm_test_search",
    role: "hegemony" as const,
    kind: "search.declare" as const,
    context: { environId: "env_03", remainingSearchTypes: ["military", "operative"] },
  };
  const searchLegal = session.kernel.intents.legalFor(emptyMilView, searchPrompt, hegView.catalog);
  assert.equal(searchLegal.mode, "composed");
  if (searchLegal.mode === "composed") {
    const milOpt = searchLegal.builder.describe({}).options.find((o) => o.id === "military");
    assert.equal(milOpt?.enabled, false);
    assert.equal(searchLegal.builder.build({ searchType: "military" }), null);
  }

  // 3. ops.move does NOT offer no-op Turn 1 destinations when hasInTransitOperatives is false
  const movePrompt = {
    promptId: "prm_test_move",
    role: "hegemony" as const,
    kind: "ops.move" as const,
    context: { role: "hegemony", movedEntityIds: [], hasInTransitOperatives: false },
  };
  const emptyBoardMoveView = {
    ...hegView.observed,
    turn: 1,
    planets: (hegView.observed.planets ?? []).map((p) => ({
      ...p,
      environs: p.environs.map((e) => ({ ...e, military: [], operatives: [] })),
    })),
  };
  const moveLegal = session.kernel.intents.legalFor(emptyBoardMoveView, movePrompt, hegView.catalog);
  assert.equal(moveLegal.mode, "composed");
  if (moveLegal.mode === "composed") {
    const optIds = moveLegal.builder.describe({}).options.map((o) => o.id);
    assert.deepEqual(optIds, ["end_movement"]);
  }

  // 4. buildLiveOddsCard renders exact Mission Summary for Track B multi-step missions.assign payload
  const insView = await session.insurgentClient.getView();
  const missionPrompt = {
    promptId: "prm_test_assign",
    role: "insurgent" as const,
    kind: "missions.assign" as const,
    context: { environId: "env_01" },
  };
  const missionCard = buildLiveOddsCard(
    missionPrompt,
    insView.observed,
    insView.catalog,
    session.queries,
    {
      assignments: [{ environId: "env_01", missionCode: "R", memberIds: ["op_ins_01"] }],
    },
    {
      kind: "missions.assign",
      payload: {
        assignments: [{ environId: "env_01", missionCode: "R", memberIds: ["op_ins_01"] }],
      },
    },
    "Commit Mission Assignments",
    true,
    null,
  );
  assert.notEqual(missionCard.knowledge.tier, "unknown");
  assert.equal(missionCard.outcomeBar.label.includes("Preview unavailable"), false);
});
