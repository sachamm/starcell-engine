import assert from "node:assert/strict";
import test from "node:test";
import { createInitialGameState, LocalGameHost } from "../engine/core/host.js";
import { projectStateForSide } from "../engine/core/projection/index.js";
import { composeRulesKernel } from "../engine/rules/compose.js";
import {
  createMockDomainModuleA,
  createMockDomainModuleB,
  createMockIntentKernel,
  createMockRuleContext,
} from "./fixtures/mock-kernels/index.js";

test("projectStateForSide hides unrevealed secret base and masks opponent pendingDecisions", () => {
  const state = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 99,
    secretBaseLocationId: "planet-alpha-env-2",
    initialPendingDecisions: [
      { role: "insurgent", kind: "ops.move", promptId: "p-ins-secret" },
      { role: "hegemony", kind: "reaction.move", promptId: "p-heg-secret" },
    ],
  });

  const insurgentView = projectStateForSide(state, "insurgent");
  const hegemonyView = projectStateForSide(state, "hegemony");

  assert.equal(insurgentView.knownSecretBaseLocationId, "planet-alpha-env-2");
  assert.equal(hegemonyView.knownSecretBaseLocationId, null);
  assert.equal(hegemonyView.secretBaseRevealed, false);

  // Confirm raw RNG internals are never exposed on ObservedState
  assert.equal("rng" in hegemonyView, false);
  assert.equal("rng" in insurgentView, false);

  // Confirm opponent pendingDecisions are masked (kind + promptId redacted)
  const insOwn = insurgentView.pendingDecisions.find((d) => d.role === "insurgent");
  const insOpp = insurgentView.pendingDecisions.find((d) => d.role === "hegemony");
  assert.deepEqual(insOwn, { role: "insurgent", kind: "ops.move", promptId: "p-ins-secret" });
  assert.deepEqual(insOpp, { role: "hegemony", kind: "hidden", promptId: "redacted" });

  const hegOwn = hegemonyView.pendingDecisions.find((d) => d.role === "hegemony");
  const hegOpp = hegemonyView.pendingDecisions.find((d) => d.role === "insurgent");
  assert.deepEqual(hegOwn, { role: "hegemony", kind: "reaction.move", promptId: "p-heg-secret" });
  assert.deepEqual(hegOpp, { role: "insurgent", kind: "hidden", promptId: "redacted" });

  const revealedState = {
    ...state,
    secretBase: { ...state.secretBase, revealed: true },
  };
  assert.equal(
    projectStateForSide(revealedState, "hegemony").knownSecretBaseLocationId,
    "planet-alpha-env-2",
  );
});

test("LocalGameHost enforces expectedRevision, promptId, role ownership, and non-leaking errors", () => {
  const initial = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 101,
    initialPendingDecisions: [
      { role: "insurgent", kind: "mission_commit", promptId: "p-insurgent" },
      { role: "hegemony", kind: "patrol_commit", promptId: "p-hegemony" },
    ],
    secretBaseLocationId: "planet-beta-env-1",
  });

  const host = new LocalGameHost(initial);

  // Reject stale revision without leaking authoritative revision number
  const stale = host.submitAction({
    expectedRevision: 5,
    role: "insurgent",
    action: { type: "commit_missions", promptId: "p-insurgent" },
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.code, "STALE_REVISION");
    assert.equal(stale.message.includes("0"), false);
    assert.equal(stale.message.includes("5"), false);
  }

  // Require promptId even when only one prompt is pending for the role
  const missingPrompt = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "commit_missions" },
  });
  assert.equal(missingPrompt.ok, false);
  if (!missingPrompt.ok) {
    assert.equal(missingPrompt.code, "UNEXPECTED_PROMPT");
  }

  // Reject wrong promptId
  const wrongPrompt = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "commit_missions", promptId: "p-hegemony" },
  });
  assert.equal(wrongPrompt.ok, false);
  if (!wrongPrompt.ok) {
    assert.equal(wrongPrompt.code, "UNEXPECTED_PROMPT");
  }

  // Valid insurgent submission advances revision by +1 and resolves only insurgent's prompt
  const first = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "commit_missions", promptId: "p-insurgent" },
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.revision, 1);
    assert.equal(first.observed.knownSecretBaseLocationId, "planet-beta-env-1");
    assert.equal(first.observed.pendingDecisions.length, 1);
    assert.equal(first.observed.pendingDecisions[0]?.role, "hegemony");
    assert.equal(first.observed.pendingDecisions[0]?.kind, "hidden");
    assert.equal(first.observed.pendingDecisions[0]?.promptId, "redacted");
  }

  // Insurgent cannot act again until prompted
  const duplicateRole = host.submitAction({
    expectedRevision: 1,
    role: "insurgent",
    action: { type: "commit_missions", promptId: "p-insurgent" },
  });
  assert.equal(duplicateRole.ok, false);
  if (!duplicateRole.ok) {
    assert.equal(duplicateRole.code, "UNEXPECTED_ROLE");
  }

  // Hegemony acts next and still cannot see unrevealed secret base
  const second = host.submitAction({
    expectedRevision: 1,
    role: "hegemony",
    action: { type: "commit_patrols", promptId: "p-hegemony" },
  });
  assert.equal(second.ok, true);
  if (second.ok) {
    assert.equal(second.revision, 2);
    assert.equal(second.observed.knownSecretBaseLocationId, null);
    assert.equal(second.observed.pendingDecisions.length, 0);
  }

  assert.equal(host.getActionLog().length, 2);
});

test("LocalGameHost rolls back atomically on reducer throw and never leaks exception text", () => {
  const initial = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 202,
  });

  const host = new LocalGameHost(initial, (workingState) => {
    // Mutate working state before throwing to verify complete isolation
    (workingState.pendingDecisions as unknown[]).pop();
    throw new Error("SECRET_INTERNAL_STACK_DETAIL_42");
  });

  const before = host.getObservedState("insurgent");
  const result = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "deploy", promptId: "initial-setup" },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "ENGINE_FAULT");
    assert.equal(result.message.includes("SECRET_INTERNAL_STACK_DETAIL_42"), false);
  }

  assert.deepEqual(host.getObservedState("insurgent"), before);
  assert.equal(host.getActionLog().length, 0);
});

test("LocalGameHost rejects reducers that skip revisions or violate legality seam", () => {
  const initial = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 203,
  });

  const skipHost = new LocalGameHost(initial, (state) => ({
    ...state,
    revision: state.revision + 2,
  }));

  const skipped = skipHost.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "deploy", promptId: "initial-setup" },
  });
  assert.equal(skipped.ok, false);
  if (!skipped.ok) {
    assert.equal(skipped.code, "INVALID_ACTION");
  }
  assert.equal(skipHost.getObservedState("insurgent").revision, 0);

  const guardedHost = new LocalGameHost(initial, {
    validateAction: (_observed, envelope) => ({ valid: envelope.action.type === "allowed_type" }),
  });

  const denied = guardedHost.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "forbidden_type", promptId: "initial-setup" },
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.code, "INVALID_ACTION");
  }

  const allowed = guardedHost.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "allowed_type", promptId: "initial-setup" },
  });
  assert.equal(allowed.ok, true);
});

test("LocalGameHost snapshots action payloads so caller mutations cannot corrupt the actionLog", () => {
  const initial = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 303,
  });

  const host = new LocalGameHost(initial);
  const mutableData: Record<string, unknown> = { target: { system: "alpha" } };

  const res = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "deploy", promptId: "initial-setup", data: mutableData },
  });
  assert.equal(res.ok, true);

  (mutableData["target"] as Record<string, unknown>)["system"] = "corrupted";

  const logSnapshot = host.getActionLog();
  assert.equal(logSnapshot.length, 1);
  assert.deepEqual(logSnapshot[0]?.action.data, { target: { system: "alpha" } });

  const returnedData = logSnapshot[0]?.action.data as Record<string, Record<string, unknown>>;
  returnedData["target"]!["system"] = "mutated-log";
  assert.deepEqual(host.getActionLog()[0]?.action.data, { target: { system: "alpha" } });
});

test("C-P1-7: legacy submitAction is disabled whenever a RulesKernel is installed", () => {
  const initial = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 404,
  });
  const kernel = composeRulesKernel(
    [createMockDomainModuleA(), createMockDomainModuleB()],
    createMockRuleContext(),
    createMockIntentKernel(),
  );
  const host = new LocalGameHost(initial, { kernel });
  const before = host.getStateSnapshot();

  const res = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "deploy", promptId: "initial-setup" },
  });
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "INVALID_ACTION");
  }
  assert.deepEqual(host.getStateSnapshot(), before);
  assert.equal(host.getActionLog().length, 0);
});
