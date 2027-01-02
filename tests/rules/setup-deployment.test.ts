import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { DecisionKind, SeatClient } from "../../engine/core/client.js";
import { projectPromptContext } from "../../engine/core/projection/index.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import { listBoardingCandidates } from "../../engine/rules/legal/boarding.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";

function loadSandbox() {
  const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load minimal-sandbox");
  return loaded.value;
}

async function submit<R extends "insurgent" | "hegemony">(
  client: SeatClient<R>, kind: DecisionKind, payload: Record<string, unknown> = {}, expected = true,
) {
  const { view, observed } = await client.getView();
  const prompt = observed.visiblePrompts?.[0];
  assert.equal(prompt?.kind, kind);
  const result = await client.submit({
    expectedView: view, promptId: prompt!.promptId, action: { kind, payload },
  });
  assert.equal(result.ok, expected, result.ok ? "Should have rejected the order" : result.message);
  if (!result.ok) assert.equal(result.code, "INVALID_ACTION");
}

test("starting gear review is private, supports atomic swaps, and rejects overloading a recipient", async () => {
  const sandbox = loadSandbox();
  const campaign = { ...sandbox, scenarios: sandbox.scenarios.map(s => ({
    ...s, startingForces: { ...s.startingForces, insurgent: {
      ...s.startingForces.insurgent, possessionIds: ["bodyguard_bot", "mind_disruptor_bot"],
    } },
  })) };
  const session = createStarSystemSession(campaign, "scn_spark", "gear");
  const { hegemonyClient: heg, insurgentClient: ins } = session;
  await submit(heg, "setup.placeForces", { reviewPossessions: true }, false);
  await submit(heg, "setup.placeForces");
  await submit(ins, "setup.placeForces", { reviewPossessions: true });
  const { observed } = await ins.getView();
  const ctx = observed.visiblePrompts?.[0]?.context;
  assert.deepEqual(ctx?.["initialAssignments"], { bodyguard_bot: "op_ins_01", mind_disruptor_bot: "op_ins_02" });
  assert.deepEqual((await heg.getView()).observed.visiblePrompts, []);
  assert.deepEqual(projectPromptContext("setup.assignPossessions", {
    possessionIds: ["a", "b"], operativeIds: ["x"],
    initialAssignments: { a: "x", b: "hidden", leak: "x" },
  })["initialAssignments"], { a: "x" });
  await submit(ins, "setup.assignPossessions", { assignments: { bodyguard_bot: "op_ins_02" } }, false);
  await submit(ins, "setup.assignPossessions", { assignments: { field_medikit: "op_ins_03" } }, false);
  const swap = { bodyguard_bot: "op_ins_02", mind_disruptor_bot: "op_ins_01" };
  await submit(ins, "setup.assignPossessions", { assignments: swap });
  for (const [id, owner] of Object.entries(swap)) {
    assert.equal(session.host.getStateSnapshot().board!.possessions[id]!.ownerOperativeId, owner);
  }
  const resumed = createStarSystemSession(campaign, "scn_spark", "gear");
  await resumed.storageClient.importSave(await session.storageClient.exportSave());
  assert.equal(resumed.host.getStateHash(), session.host.getStateHash());
});

test("one orbital order covers both flights and resumes through each optional detection window", async () => {
  const sandbox = loadSandbox();
  const campaign = {
    ...sandbox,
    possessions: {
      ...sandbox.possessions,
      transports: sandbox.possessions.transports.map(t =>
        t.id === "tr_ins_uncapped_proto" ? { ...t, ownerOperativeId: "op_ins_04" } : t),
    },
  };
  const ruleset = sandbox.scenarios.find(s => s.id === "scn_spark")!.ruleset;
  const create = () => createStarSystemSession(campaign, "scn_spark", "flight", {
    rulesetConfig: {
      ...ruleset,
      corrections: { ...ruleset.corrections, detectionDeclineMode: "optional_decline_clears_on_departure" },
    },
  });
  async function deployed() {
    const session = create();
    await submit(session.hegemonyClient, "setup.placeForces");
    await submit(session.insurgentClient, "setup.placeForces");
    await submit(session.insurgentClient, "ops.begin_movement");
    return session;
  }
  const session = await deployed();
  const { observed, catalog } = await session.insurgentClient.getView();
  const prompt = observed.visiblePrompts![0]!;
  assert.deepEqual(prompt.context["remainingArrivals"], [
    { operativeId: "op_ins_04", lane: "in_transit", transportId: "tr_ins_uncapped_proto" },
  ]);
  assert.deepEqual((await session.hegemonyClient.getView()).observed.visiblePrompts, []);
  const legal = session.kernel.intents.legalFor(observed, prompt, catalog);
  assert.equal(legal.mode, "composed");
  const options = legal.builder.describe({}).options;
  assert.ok(options.every(o => o.data?.["sharedLanding"] === true));
  const landing = options.find(o => o.id === "env_05")!.data!;
  await submit(session.insurgentClient, "ops.move", { ...landing, passengerIds: ["op_ins_02"] }, false);
  await submit(session.insurgentClient, "ops.move", landing);
  await submit(session.hegemonyClient, "base.detect", { attempt: false });
  const resumed = create();
  await resumed.storageClient.importSave(await session.storageClient.exportSave());
  await submit(resumed.hegemonyClient, "base.detect", { attempt: false });
  const board = resumed.host.getStateSnapshot().board!;
  assert.equal(board.sharedLandingEnvironId, undefined);
  const arrived = Object.values(board.operatives).filter(o => o.role === "insurgent" && o.lane !== "reserve");
  assert.equal(arrived.length, 5);
  assert.ok(arrived.every(o => o.environId === "env_05" && o.movedThisSegment));
  assert.equal((await resumed.insurgentClient.getView()).observed.visiblePrompts?.[0]?.context["hasInTransitOperatives"], false);

  // Legacy command logs specified destinations flight by flight.
  const old = await deployed();
  for (const destinationEnvironId of ["env_04", "env_01"]) {
    await submit(old.insurgentClient, "ops.move", { destinationEnvironId });
    await submit(old.hegemonyClient, "base.detect", { attempt: false });
  }
  const replay = create();
  await replay.storageClient.importSave(await old.storageClient.exportSave());
  assert.equal(replay.host.getStateHash(), old.host.getStateHash());
  assert.equal(replay.host.getStateSnapshot().board!.operatives["op_ins_04"]!.environId, "env_01");
});

test("orbital manifests reserve companion seats and retain legacy flight allocations on replay", async () => {
  const sandbox = loadSandbox();
  const campaign = {
    ...sandbox,
    scenarios: sandbox.scenarios.map(s => ({
      ...s, startingForces: { ...s.startingForces, insurgent: {
        ...s.startingForces.insurgent, possessionIds: ["bodyguard_bot"],
      } },
    })),
    possessions: { ...sandbox.possessions,
      transports: sandbox.possessions.transports.map(t => t.id === "tr_ins_explorer" ? { ...t, passengers: 3 } : t),
    },
  };
  const ruleset = campaign.scenarios.find(s => s.id === "scn_spark")!.ruleset;
  const create = () => createStarSystemSession(campaign, "scn_spark", "companion-landing", {
    rulesetConfig: { ...ruleset,
      corrections: { ...ruleset.corrections, detectionDeclineMode: "optional_decline_clears_on_departure" },
    },
  });
  for (const shared of [true, false]) {
    const session = create();
    const { hegemonyClient: heg, insurgentClient: ins } = session;
    await submit(heg, "setup.placeForces");
    await submit(ins, "setup.placeForces");
    await submit(ins, "ops.begin_movement");
    const ctx = (await ins.getView()).observed.visiblePrompts![0]!.context;
    assert.deepEqual(ctx["memberIds"], ["op_ins_01", "op_ins_02"]);
    assert.equal((ctx["remainingArrivals"] as unknown[]).length, 3);
    await submit(ins, "ops.move", { destinationEnvironId: "env_05", ...(shared && { sharedLanding: true }) });
    await submit(heg, "base.detect", { attempt: false });
    const state = session.host.getStateSnapshot();
    const landed = state.events?.find(e => e.kind === "movement.transport_landed");
    assert.deepEqual(landed?.payload["survivorIds"], shared
      ? ["op_ins_01", "op_ins_02"] : ["op_ins_01", "op_ins_02", "op_ins_03"]);
    assert.equal(state.board!.operatives["op_ins_05"]!.lane, shared ? "mission_stack" : "in_transit");
    const resumed = create();
    await resumed.storageClient.importSave(await session.storageClient.exportSave());
    assert.equal(resumed.host.getStateHash(), session.host.getStateHash());
  }
});

test("a pilot arriving independently cannot deliver a grounded ship past detection", async () => {
  const sandbox = loadSandbox();
  const campaign = {
    ...sandbox,
    scenarios: sandbox.scenarios.map(s => ({
      ...s, startingForces: { ...s.startingForces, insurgent: {
        ...s.startingForces.insurgent, possessionIds: ["bodyguard_bot"],
      } },
    })),
    possessions: { ...sandbox.possessions,
      transports: sandbox.possessions.transports.map(t => t.id === "tr_ins_explorer" ? { ...t, passengers: 1 } : t),
    },
  };
  const session = createStarSystemSession(campaign, "scn_spark", "grounded");
  const { insurgentClient: ins, hegemonyClient: heg } = session;
  await submit(heg, "setup.placeForces");
  await submit(ins, "setup.placeForces");
  await submit(ins, "ops.begin_movement");
  const ctx = (await ins.getView()).observed.visiblePrompts![0]!.context;
  assert.deepEqual(ctx["groundedTransportIds"], ["tr_ins_explorer"]);
  assert.equal(ctx["pilotId"], undefined);
  assert.equal(ctx["transportId"], undefined);
  assert.deepEqual((await heg.getView()).observed.visiblePrompts, []);
  await submit(ins, "ops.move", { sharedLanding: true, destinationEnvironId: "env_05" });
  await submit(ins, "ops.move", { done: true });
  const board = session.host.getStateSnapshot().board!;
  assert.equal(board.operatives["op_ins_01"]!.environId, "env_05");
  assert.equal(board.operatives["op_ins_01"]!.transportId, null);
  const ship = board.transports["tr_ins_explorer"]!;
  assert.equal(ship.zone, "deck");
  assert.equal(ship.ownerOperativeId, null);
  assert.equal(ship.environId, null);
});

test("movement names the chosen operative, lets passengers stay behind and charges companions for seats", async () => {
  const sandbox = loadSandbox();
  const campaign = { ...sandbox, possessions: { ...sandbox.possessions,
    transports: sandbox.possessions.transports.map(t => t.id === "tr_ins_explorer" ? { ...t, passengers: 3 } : t),
  } };
  const session = createStarSystemSession(campaign, "scn_flashpoint", "passengers");
  const { insurgentClient: ins } = session;
  await submit(session.hegemonyClient, "setup.placeForces");
  await submit(ins, "setup.placeForces", { operativeEnvironId: "env_04" });
  await submit(ins, "ops.begin_movement");
  const { observed, catalog } = await ins.getView();
  const prompt = observed.visiblePrompts![0]!;
  const legal = session.kernel.intents.legalFor(observed, prompt, catalog);
  assert.equal(legal.mode, "composed");
  const options = legal.builder.describe({}).options;
  const crew = listBoardingCandidates(observed, catalog, prompt, "op_ins_01");
  assert.equal(crew[0]?.seats, 2);
  const flight = options.find(o => o.id === "transport_op_ins_01_to_env_01")!.data!;
  assert.deepEqual(flight["passengerIds"], ["op_ins_01", "op_ins_02"]);
  const localFlight = options.find(o => o.id === "transport_op_ins_01_to_env_05")!.data!;
  assert.ok(legal.builder.build(localFlight));
  assert.match(options.find(o => o.id === "walk_op_ins_01_to_env_05")!.label, /Leave .* behind/);
  for (const party of [
    ["op_ins_01", "op_ins_02", "op_ins_03"],
    ["op_ins_02"],
    ["op_ins_01", "op_ins_01"],
  ]) {
    await submit(ins, "ops.move", { ...flight, passengerIds: party, cohortIds: party }, false);
  }
  const walk = options.find(o => o.id === "walk_op_ins_03_to_env_06")!.data!;
  await submit(ins, "ops.move", walk);
  assert.equal(session.host.getStateSnapshot().board!.operatives["op_ins_03"]!.environId, "env_06");
  const party = ["op_ins_01", "op_ins_05"];
  await submit(ins, "ops.move", { ...flight, passengerIds: party, cohortIds: party });
  const ops = session.host.getStateSnapshot().board!.operatives;
  assert.equal(ops["op_ins_02"]!.environId, "env_04");
  assert.equal(ops["op_ins_05"]!.environId, "env_01");
});

test("setup.placeForces emits viewer-only staging context and leaks nothing to opponent", async () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_spark", "deploy-privacy-1");

  const hegView = await session.hegemonyClient.getView();
  const insView = await session.insurgentClient.getView();

  const hegPrompt = hegView.observed.visiblePrompts?.[0];
  assert.equal(hegPrompt?.kind, "setup.placeForces");
  assert.ok(Array.isArray(hegPrompt?.context["stagingUnits"]));
  assert.ok((hegPrompt?.context["stagingUnits"] as unknown[]).length > 0);
  assert.ok(Array.isArray(hegPrompt?.context["stagingOperatives"]));
  assert.ok(Array.isArray(hegPrompt?.context["controlledPlanetIds"]));
  assert.ok(Array.isArray(hegPrompt?.context["eligibleEnvironIds"]));
  assert.equal(hegPrompt?.context["entersFromSpace"], false);

  // Opponent MUST NOT see any visiblePrompts or staging unit IDs
  assert.deepEqual(insView.observed.visiblePrompts ?? [], []);
  const insJson = JSON.stringify(insView.observed);
  for (const unit of hegPrompt?.context["stagingUnits"] as { unitId: string }[]) {
    assert.equal(insJson.includes(unit.unitId), false, `Leaked unitId ${unit.unitId} to opponent`);
  }
  assert.equal(insJson.includes("stagingUnits"), false);
  assert.equal(insJson.includes("stagingOperatives"), false);
});

test("projectPromptContext sanitizes stagingUnits and stagingOperatives strictly", () => {
  const cleaned = projectPromptContext("setup.placeForces", {
    controlledPlanetIds: ["pln_a", 123, ""],
    eligibleEnvironIds: ["env_1"],
    entersFromSpace: false,
    stagingUnits: [
      { unitId: "u1", templateId: "tpl_1", concealed: true, secretLeak: "DROP_ME" },
      { unitId: "", templateId: "bad", concealed: true },
    ],
    stagingOperatives: [
      { operativeId: "op_1", lane: "mission_stack", transportId: "trp_1", extra: "DROP_ME" },
      { operativeId: "op_2", lane: "eliminated", transportId: null },
    ],
    unlistedSecret: "NOPE",
  });

  assert.deepEqual(cleaned, {
    controlledPlanetIds: ["pln_a"],
    eligibleEnvironIds: ["env_1"],
    entersFromSpace: false,
    stagingUnits: [{ unitId: "u1", templateId: "tpl_1", concealed: true }],
    stagingOperatives: [{ operativeId: "op_1", lane: "mission_stack", transportId: "trp_1" }],
  });
});

test("setup.placeForces splits operatives via operativePlacements and co-locates owner transports", async () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_spark", "deploy-split-ops-1");

  const hegView = await session.hegemonyClient.getView();
  const prompt = hegView.observed.visiblePrompts![0]!;
  const eligibleEnvIds = prompt.context["eligibleEnvironIds"] as string[];
  const ops = prompt.context["stagingOperatives"] as {
    operativeId: string;
    lane: string;
    transportId: string | null;
  }[];
  assert.ok(eligibleEnvIds.length >= 2);
  assert.ok(ops.length >= 2);

  const envA = eligibleEnvIds[0]!;
  const envB = eligibleEnvIds[1]!;
  const operativePlacements = ops.map((op, idx) => ({
    operativeId: op.operativeId,
    environId: idx === 0 ? envA : envB,
  }));

  const res = await session.hegemonyClient.submit({
    expectedView: hegView.view,
    promptId: prompt.promptId,
    action: {
      kind: "setup.placeForces",
      payload: { operativePlacements },
    },
  });
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.ok(!("awaitingPeer" in res));
  const placedByOp = new Map<string, string>();
  for (const p of res.observed.planets ?? []) {
    for (const e of p.environs) {
      for (const o of e.operatives) {
        if (o.role === "hegemony") {
          placedByOp.set(o.id, e.id);
        }
      }
    }
  }
  assert.equal(placedByOp.get(ops[0]!.operativeId), envA);
  assert.equal(placedByOp.get(ops[1]!.operativeId), envB);
});

test("legalFor enforces military stacking cap and accepts unlimited operatives in full environ", async () => {
  const campaign = loadSandbox();
  const session = createStarSystemSession(campaign, "scn_spark", "deploy-legal-cap-1");
  const hegView = await session.hegemonyClient.getView();
  const prompt = hegView.observed.visiblePrompts![0]!;
  const units = prompt.context["stagingUnits"] as { unitId: string; templateId: string }[];
  const ops = prompt.context["stagingOperatives"] as { operativeId: string }[];
  const eligibleEnvIds = prompt.context["eligibleEnvironIds"] as string[];

  const envSizeById = new Map<string, number>();
  for (const sys of hegView.catalog.systems) {
    for (const p of sys.planets) {
      for (const e of p.environs) {
        envSizeById.set(e.id, e.size);
      }
    }
  }
  const smallEnvId = eligibleEnvIds.reduce((best, eid) =>
    (envSizeById.get(eid) ?? 99) < (envSizeById.get(best) ?? 99) ? eid : best,
  );
  const smallSize = envSizeById.get(smallEnvId)!;
  assert.ok(units.length > smallSize, "Expected enough starting units to exceed smallest environ");

  const kernel = createIntentKernel();
  const legal = kernel.legalFor(hegView.observed, prompt, hegView.catalog);
  assert.equal(legal.mode, "composed");

  // Exceeding military stacking cap must be rejected
  const overUnits = units.slice(0, smallSize + 1).map((u) => ({
    unitId: u.unitId,
    environId: smallEnvId,
  }));
  const overRes = kernel.validateIntent(
    hegView.observed,
    prompt,
    { kind: "setup.placeForces", payload: { unitPlacements: overUnits } },
    hegView.catalog,
  );
  assert.equal(overRes.valid, false);

  // Filling military to exact cap + putting ALL operatives into the same environ must PASS
  const validUnits = units.slice(0, smallSize).map((u) => ({
    unitId: u.unitId,
    environId: smallEnvId,
  }));
  const allOpsHere = ops.map((o) => ({
    operativeId: o.operativeId,
    environId: smallEnvId,
  }));
  const okRes = kernel.validateIntent(
    hegView.observed,
    prompt,
    {
      kind: "setup.placeForces",
      payload: { unitPlacements: validUnits, operativePlacements: allOpsHere },
    },
    hegView.catalog,
  );
  assert.equal(okRes.valid, true);
});
