import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateCampaignPack } from "../../engine/loader/validate.js";
import { createStarSystemSession } from "../../engine/rules/star-system.js";

const SANDBOX_DIR = path.resolve(process.cwd(), "examples/minimal-sandbox");

test("LocalGameHost.concede records authoritative outcome and game.conceded event", async () => {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const session = createStarSystemSession(loaded.value, "scn_spark", "concede-test-seed", {
    sessionMode: "solo",
    humanRole: "insurgent",
  });
  const res = session.host.concede("insurgent");
  assert.equal(res.ok, true);

  const insView = await session.insurgentClient.getView();
  const hegView = await session.hegemonyClient.getView();
  assert.equal(insView.observed.phase, "game_over");
  assert.equal(hegView.observed.phase, "game_over");
  assert.equal(insView.observed.terminalOutcome?.winner, "hegemony");
  assert.equal(insView.observed.terminalOutcome?.reason, "concession");

  // Authoritative v2 stream records the concession event
  const v2Batch = session.host.getObservationBatch("insurgent", 0);
  const conceded = v2Batch.events.find((e) => e.kind === "game.conceded");
  assert.ok(conceded !== undefined, "Expected game.conceded event in v2 stream after concede");

  // Second concede after terminal outcome is rejected
  const second = session.host.concede("hegemony");
  assert.equal(second.ok, false);
});

test("campaign schemas accept optional prose/briefing/steamCapsules and reject unknown keys", () => {
  const loaded = loadCampaignPackFromDir(SANDBOX_DIR);
  assert.equal(loaded.ok, true);
  if (!loaded.ok) return;

  const base = loaded.value;
  const enrichedRaw = {
    manifest: {
      ...base.manifest,
      assetRefs: {
        titleKeyArt: "assets/ui/title.svg",
        steamCapsules: {
          main: "assets/ui/capsule_main.svg",
          header: "assets/ui/capsule_header.svg",
          vertical: "assets/ui/capsule_vertical.svg",
          hero: "assets/ui/hero.svg",
        },
      },
    },
    galaxy: base.galaxy,
    factions: base.factions,
    characters: { characters: base.characters },
    units: { units: base.units },
    missions: { missions: base.missions },
    events: { actionCards: base.events },
    possessions: base.possessions,
    scenarios: {
      scenarios: base.scenarios.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              description: "Optional scenario prose.",
              difficultyLabel: "Introductory",
              recommendedTutorial: true,
              estimatedMinutes: "20-35 min",
              briefing: {
                summary: "Briefing summary.",
                insurgentObjective: "Spark unrest.",
                hegemonyObjective: "Hold order.",
                historicalNote: "Archive entry.",
              },
            }
          : s,
      ),
    },
  };
  const okRes = validateCampaignPack(enrichedRaw);
  assert.equal(okRes.ok, true, okRes.ok ? "" : okRes.errors.join("; "));

  // Unknown key on briefing must fail additionalProperties: false
  const invalidRaw = {
    ...enrichedRaw,
    scenarios: {
      scenarios: enrichedRaw.scenarios.scenarios.map((s, idx) =>
        idx === 0
          ? {
              ...s,
              briefing: {
                ...s.briefing,
                unexpectedExtraField: "should-fail",
              },
            }
          : s,
      ),
    },
  };
  const badRes = validateCampaignPack(invalidRaw);
  assert.equal(badRes.ok, false);
});
