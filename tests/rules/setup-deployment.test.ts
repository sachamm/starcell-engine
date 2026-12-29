import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { projectPromptContext } from "../../engine/core/projection/index.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { createIntentKernel } from "../../engine/rules/legal/index.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";

function loadSandbox() {
  const loaded = loadCampaignPackFromDir(path.resolve(process.cwd(), "examples/minimal-sandbox"));
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("Failed to load minimal-sandbox");
  return loaded.value;
}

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
