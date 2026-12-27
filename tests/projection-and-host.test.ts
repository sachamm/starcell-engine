import assert from "node:assert/strict";
import test from "node:test";
import { createInitialGameState, LocalGameHost } from "../engine/core/host.js";
import { projectStateForSide } from "../engine/core/projection.js";

test("projectStateForSide hides unrevealed secret base from hegemony but shows it to insurgent", () => {
  const state = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 99,
    secretBaseLocationId: "planet-alpha-env-2",
  });

  const insurgentView = projectStateForSide(state, "insurgent");
  const hegemonyView = projectStateForSide(state, "hegemony");

  assert.equal(insurgentView.knownSecretBaseLocationId, "planet-alpha-env-2");
  assert.equal(hegemonyView.knownSecretBaseLocationId, null);
  assert.equal(hegemonyView.secretBaseRevealed, false);

  // Confirm raw RNG internals are never exposed on ObservedState
  assert.equal("rng" in hegemonyView, false);
  assert.equal("rng" in insurgentView, false);

  const revealedState = {
    ...state,
    secretBase: { ...state.secretBase, revealed: true },
  };
  assert.equal(
    projectStateForSide(revealedState, "hegemony").knownSecretBaseLocationId,
    "planet-alpha-env-2",
  );
});

test("LocalGameHost enforces expectedRevision, pendingDecisions role ownership, and logs actions", () => {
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

  // Reject stale revision
  const stale = host.submitAction({
    expectedRevision: 5,
    role: "insurgent",
    action: { type: "commit_missions", promptId: "p-insurgent" },
  });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.code, "STALE_REVISION");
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

  // Valid insurgent submission advances revision and resolves only insurgent's prompt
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
  }

  // Insurgent cannot act again until prompted
  const duplicateRole = host.submitAction({
    expectedRevision: 1,
    role: "insurgent",
    action: { type: "commit_missions" },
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

test("LocalGameHost requires promptId when multiple prompts are pending for the same role", () => {
  const initial = createInitialGameState({
    campaignId: "minimal-sandbox",
    scenarioId: "smoke",
    seed: 202,
    initialPendingDecisions: [
      { role: "insurgent", kind: "mission_commit", promptId: "p1" },
      { role: "insurgent", kind: "reaction", promptId: "p2" },
    ],
  });

  const host = new LocalGameHost(initial);

  const ambiguous = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "commit_missions" },
  });
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.equal(ambiguous.code, "UNEXPECTED_PROMPT");
  }

  const resolvedFirst = host.submitAction({
    expectedRevision: 0,
    role: "insurgent",
    action: { type: "commit_missions", promptId: "p1" },
  });
  assert.equal(resolvedFirst.ok, true);
  if (resolvedFirst.ok) {
    assert.equal(resolvedFirst.observed.pendingDecisions.length, 1);
    assert.equal(resolvedFirst.observed.pendingDecisions[0]?.promptId, "p2");
  }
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

  // Mutate caller's object after submission
  (mutableData["target"] as Record<string, unknown>)["system"] = "corrupted";

  const logSnapshot = host.getActionLog();
  assert.equal(logSnapshot.length, 1);
  assert.deepEqual(logSnapshot[0]?.action.data, { target: { system: "alpha" } });

  // Mutating the returned log snapshot also does not affect internal host state
  const returnedData = logSnapshot[0]?.action.data as Record<string, Record<string, unknown>>;
  returnedData["target"]!["system"] = "mutated-log";
  assert.deepEqual(host.getActionLog()[0]?.action.data, { target: { system: "alpha" } });
});
