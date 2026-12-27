import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { loadCampaignManifestFromDir, validateCampaignManifest } from "../engine/loader/manifest.js";

test("loads and validates examples/minimal-sandbox manifest", () => {
  const result = loadCampaignManifestFromDir(path.join("examples", "minimal-sandbox"));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.manifest.id, "minimal-sandbox");
    assert.equal(result.manifest.defaultPlayerRole, "insurgent");
  }
});

test("rejects manifest missing required fields", () => {
  const result = validateCampaignManifest({ id: "broken" });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.errors.length > 0);
  }
});

test("rejects path traversal and backslash paths in manifest", () => {
  const result = validateCampaignManifest({
    schemaVersion: "0.1.0",
    id: "unsafe-pack",
    name: "Unsafe Pack",
    version: "0.1.0",
    engineVersion: "^0.1.0",
    license: "MIT",
    defaultPlayerRole: "insurgent",
    playableRoles: ["insurgent"],
    paths: {
      galaxy: "../outside",
      factions: "data\\factions",
      characters: "data/characters",
      missions: "data/missions",
      events: "data/events",
      units: "data/units",
      scenarios: "data/scenarios",
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.errors.some((e) => e.includes("/paths/galaxy")));
    assert.ok(result.errors.some((e) => e.includes("/paths/factions")));
  }
});

test("rejects defaultPlayerRole not included in playableRoles", () => {
  const result = validateCampaignManifest({
    schemaVersion: "0.1.0",
    id: "role-mismatch",
    name: "Role Mismatch",
    version: "0.1.0",
    engineVersion: "^0.1.0",
    license: "MIT",
    defaultPlayerRole: "hegemony",
    playableRoles: ["insurgent"],
    paths: {
      galaxy: "data/galaxy",
      factions: "data/factions",
      characters: "data/characters",
      missions: "data/missions",
      events: "data/events",
      units: "data/units",
      scenarios: "data/scenarios",
    },
  });

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.ok(result.errors.some((e) => e.includes("/defaultPlayerRole")));
  }
});
