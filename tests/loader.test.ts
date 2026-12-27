import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ActionCardDef, CampaignPack, Effect } from "../engine/core/campaign.js";
import { loadCampaignManifestFromDir, validateCampaignManifest } from "../engine/loader/manifest.js";
import { loadCampaignPackFromDir } from "../engine/loader/node.js";
import {
  filterActionCardLettersForTier,
  type RawCampaignPackInput,
  validateCampaignPack,
} from "../engine/loader/validate.js";

function toRawInput(pack: CampaignPack): RawCampaignPackInput {
  return {
    manifest: structuredClone(pack.manifest),
    galaxy: structuredClone(pack.galaxy),
    factions: structuredClone(pack.factions),
    characters: { characters: structuredClone(pack.characters) },
    units: { units: structuredClone(pack.units) },
    missions: { missions: structuredClone(pack.missions) },
    events: { actionCards: structuredClone(pack.events) },
    possessions: structuredClone(pack.possessions),
    scenarios: { scenarios: structuredClone(pack.scenarios) },
  };
}

function loadMinimalSandboxOrThrow(): CampaignPack {
  const res = loadCampaignPackFromDir(path.join("examples", "minimal-sandbox"));
  assert.equal(res.ok, true, res.ok ? "" : `Expected minimal-sandbox to load cleanly: ${res.errors.join("; ")}`);
  return res.value;
}

test("loads and validates examples/minimal-sandbox manifest", () => {
  const result = loadCampaignManifestFromDir(path.join("examples", "minimal-sandbox"));
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.manifest.id, "minimal-sandbox");
    assert.equal(result.manifest.defaultPlayerRole, "insurgent");
    assert.equal(result.manifest.paths.possessions, "data/possessions");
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

test("loads and validates complete examples/minimal-sandbox campaign pack", () => {
  const pack = loadMinimalSandboxOrThrow();

  assert.equal(pack.galaxy.systems.length, 1);
  assert.equal(pack.galaxy.systems[0]!.id, "sys_alpha");
  assert.equal(pack.galaxy.systems[0]!.planets.length, 2);

  const environs = pack.galaxy.systems[0]!.planets.flatMap((p) => p.environs);
  assert.equal(environs.length, 6);
  const envTypes = new Set(environs.map((e) => e.environType));
  assert.deepEqual(
    Array.from(envTypes).sort(),
    ["air", "fire", "liquid", "subterranean", "urban", "wild"],
  );

  assert.equal(pack.galaxy.speciesProfiles.length, 4);
  assert.equal(pack.galaxy.creatures.length, 5);
  assert.equal(pack.factions.factions.length, 2);

  const insurgentChars = pack.characters.filter((c) => c.role === "insurgent");
  const hegemonyChars = pack.characters.filter((c) => c.role === "hegemony");
  assert.equal(insurgentChars.length, 6);
  assert.equal(hegemonyChars.length, 4);

  assert.equal(pack.possessions.possessions.length, 12);
  assert.equal(pack.possessions.transports.length, 4);
  assert.equal(pack.events.length, 30);
  assert.equal(pack.scenarios.length, 2);
  assert.deepEqual(
    pack.scenarios.map((s) => s.id),
    ["scn_flashpoint", "scn_spark"],
  );

  // Verify all 12 Star System mission entries (11 insurgent + 8 hegemony = 19 unique (code, role) entries)
  assert.equal(pack.missions.length, 19);
  const stopRebellion = pack.missions.find((m) => m.code === "R" && m.role === "hegemony");
  assert.ok(stopRebellion);
  assert.equal(stopRebellion.minLetters, 2);
});

test("rejects schema violations including additionalProperties and invalid non_combat creature", () => {
  const pack = loadMinimalSandboxOrThrow();
  const raw = toRawInput(pack);

  // Additional property on a character
  (raw.characters as { characters: Record<string, unknown>[] }).characters[0]!["unexpectedField"] = true;
  const res1 = validateCampaignPack(raw);
  assert.equal(res1.ok, false);
  if (!res1.ok) {
    assert.ok(res1.errors.some((e) => e.includes("characters")));
  }

  // Non-combat creature with combat !== 0
  const raw2 = toRawInput(pack);
  const creatures = (raw2.galaxy as { creatures: Record<string, unknown>[] }).creatures;
  const hazard = creatures.find((c) => c["combatMode"] === "non_combat")!;
  hazard["combat"] = 2;
  const res2 = validateCampaignPack(raw2);
  assert.equal(res2.ok, false);
  if (!res2.ok) {
    assert.ok(res2.errors.some((e) => e.includes("galaxy")));
  }
});

test("rejects referential integrity violations across domains", () => {
  const pack = loadMinimalSandboxOrThrow();
  const raw = toRawInput(pack);

  // Unknown creatureId, unknown signatureTransportId, unknown unitTemplateId in scenario
  const galaxy = raw.galaxy as { systems: { planets: { environs: { creatureId: string | null }[] }[] }[] };
  galaxy.systems[0]!.planets[0]!.environs[0]!.creatureId = "cr_does_not_exist";

  const chars = (raw.characters as { characters: { signatureTransportId?: string }[] }).characters;
  chars[0]!.signatureTransportId = "tr_missing";

  const scenarios = (raw.scenarios as {
    scenarios: { startingForces: { hegemony: { units: { unitTemplateId: string }[] } } }[];
  }).scenarios;
  scenarios[0]!.startingForces.hegemony.units[0]!.unitTemplateId = "unit_missing";

  const res = validateCampaignPack(raw);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes("cr_does_not_exist")));
    assert.ok(res.errors.some((e) => e.includes("tr_missing")));
    assert.ok(res.errors.some((e) => e.includes("unit_missing")));
  }
});

test("rejects invalid roll_table partition nested inside mission/event effects", () => {
  const pack = loadMinimalSandboxOrThrow();
  const raw = toRawInput(pack);
  const missions = (raw.missions as { missions: { code: string; onFailureEffects?: Effect[] }[] }).missions;
  const assassination = missions.find((m) => m.code === "A")!;
  assassination.onFailureEffects = [
    {
      kind: "roll_table",
      die: "d6",
      rows: [
        { from: 1, to: 3, effects: [] },
        { from: 5, to: 6, effects: [] }, // gap on face 4!
      ],
    },
  ];

  const res = validateCampaignPack(raw);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.errors.some((e) => e.includes("missing d6 face 4")));
  }
});

test("validates ignore_event tags against static tags U fallbackTags and rejects unknown tags", () => {
  const pack = loadMinimalSandboxOrThrow();

  // Valid fallbackTag ("security_drones") should pass
  const rawValid = toRawInput(pack);
  const possessionsValid = (rawValid.possessions as {
    possessions: { id: string; modes: { effects: Effect[] }[] }[];
  }).possessions;
  const bodyguard = possessionsValid.find((p) => p.id === "bodyguard_bot")!;
  bodyguard.modes[1]!.effects = [{ kind: "ignore_event", eventTags: ["security_drones"], uses: "first" }];
  const resValid = validateCampaignPack(rawValid);
  assert.equal(resValid.ok, true, resValid.ok ? "" : resValid.errors.join("; "));

  // Unknown tag should fail
  const rawInvalid = toRawInput(pack);
  const possessionsInvalid = (rawInvalid.possessions as {
    possessions: { id: string; modes: { effects: Effect[] }[] }[];
  }).possessions;
  const bodyguardBad = possessionsInvalid.find((p) => p.id === "bodyguard_bot")!;
  bodyguardBad.modes[1]!.effects = [{ kind: "ignore_event", eventTags: ["unknown_event_tag"], uses: "first" }];
  const resInvalid = validateCampaignPack(rawInvalid);
  assert.equal(resInvalid.ok, false);
  if (!resInvalid.ok) {
    assert.ok(resInvalid.errors.some((e) => e.includes("unknown_event_tag")));
  }
});

test("filterActionCardLettersForTier strips out-of-tier letters cleanly", () => {
  const pack = loadMinimalSandboxOrThrow();
  const filtered = filterActionCardLettersForTier(pack.events, pack.missions, "star_system");
  assert.equal(filtered.length, 30);

  const outOfTier = new Set(["E", "H", "J", "Q"]);
  for (const card of filtered) {
    for (const sec of [card.urban, card.special, card.wild] as const) {
      for (const code of sec.letters) {
        assert.equal(outOfTier.has(code), false, `Out-of-tier letter ${code} should be filtered out`);
      }
    }
  }
});

test("minimal-sandbox 30-card Action Deck matches exact Appendix C.1, C.2, and C.3 distributions", () => {
  const pack = loadMinimalSandboxOrThrow();
  const cards: readonly ActionCardDef[] = pack.events;
  assert.equal(cards.length, 30);

  // Appendix C.1 per-section letter frequencies
  const expectedLetters: Record<"urban" | "special" | "wild", Record<string, number>> = {
    urban: { A: 2, B: 3, C: 5, D: 4, F: 5, G: 5, I: 4, P: 4, R: 4, S: 5, T: 2, E: 3, H: 3, J: 1, Q: 1 },
    special: { A: 1, B: 4, C: 5, D: 3, F: 6, G: 4, I: 3, P: 4, R: 5, S: 5, T: 2, E: 3, H: 3, J: 1, Q: 1 },
    wild: { A: 1, B: 5, C: 4, D: 3, F: 5, G: 4, I: 3, P: 5, R: 5, S: 5, T: 2, E: 3, H: 3, J: 1, Q: 1 },
  };

  for (const section of ["urban", "special", "wild"] as const) {
    const counts: Record<string, number> = {};
    for (const card of cards) {
      for (const letter of card[section].letters) {
        counts[letter] = (counts[letter] ?? 0) + 1;
      }
    }
    assert.deepEqual(counts, expectedLetters[section], `Letter distribution mismatch in ${section}`);
  }

  // Appendix C.2 per-section event counts (grouping creature_attack_* and abort_coup_detected_*)
  const normalizeEventGroup = (id: string): string => {
    if (id.startsWith("creature_attack_")) return id;
    if (id.startsWith("abort_coup_detected_")) return "abort_coup_detected";
    return id;
  };

  const expectedEvents: Record<"urban" | "special" | "wild", Record<string, number>> = {
    urban: {
      creature_attack_0_drones: 1,
      creature_attack_1_drones: 1,
      creature_attack_2_drones: 1,
      hostile_residents: 2,
      detected: 1,
      detected_enemy_search: 3,
      no_searches: 2,
      civil_war: 1,
      abort_diplomacy_loyalty: 1,
      difficult_diplomacy: 1,
      abort_mission_detected: 1,
      abort_rebellion_detected: 1,
      abort_coup_detected: 3,
      abort_subversion_detected: 1,
      extra_bonus_draw: 3,
      no_bonus_draws: 2,
      locals_raid_enemy: 2,
      popular_surge: 2,
      hegemony_atrocity: 1,
    },
    special: {
      creature_attack_0_drones: 1,
      creature_attack_1_drones: 2,
      creature_attack_2_drones: 1,
      hostile_residents: 1,
      enemy_squad_attack: 1,
      detected: 1,
      detected_enemy_search: 2,
      no_searches: 3,
      civil_war: 1,
      abort_diplomacy_loyalty: 1,
      difficult_diplomacy: 1,
      abort_mission_detected: 1,
      abort_rebellion_detected: 1,
      abort_coup_detected: 3,
      abort_subversion_detected: 1,
      accident_wound: 1,
      extra_bonus_draw: 2,
      no_bonus_draws: 2,
      locals_raid_enemy: 1,
      popular_surge: 2,
      hegemony_atrocity: 1,
    },
    wild: {
      creature_attack_0_drones: 1,
      creature_attack_1_drones: 1,
      creature_attack_2_drones: 2,
      no_creatures: 1,
      hostile_residents: 1,
      enemy_squad_attack: 1,
      detected: 1,
      detected_enemy_search: 2,
      no_searches: 3,
      civil_war: 1,
      abort_diplomacy_loyalty: 2,
      difficult_diplomacy: 1,
      abort_mission_detected: 1,
      abort_rebellion_detected: 1,
      abort_coup_detected: 2,
      abort_subversion_detected: 1,
      extra_bonus_draw: 2,
      no_bonus_draws: 2,
      locals_raid_enemy: 1,
      popular_surge: 2,
      hegemony_atrocity: 1,
    },
  };

  for (const section of ["urban", "special", "wild"] as const) {
    const counts: Record<string, number> = {};
    for (const card of cards) {
      const key = normalizeEventGroup(card[section].event.id);
      counts[key] = (counts[key] ?? 0) + 1;
    }
    assert.deepEqual(counts, expectedEvents[section], `Event distribution mismatch in ${section}`);
  }

  // Appendix C.3 Coup Abort P1..P7 exact presence by section
  const coupIds = {
    urban: cards.map((c) => c.urban.event.id).filter((id) => id.startsWith("abort_coup_detected_")).sort(),
    special: cards.map((c) => c.special.event.id).filter((id) => id.startsWith("abort_coup_detected_")).sort(),
    wild: cards.map((c) => c.wild.event.id).filter((id) => id.startsWith("abort_coup_detected_")).sort(),
  };
  assert.deepEqual(coupIds.urban, ["abort_coup_detected_p1", "abort_coup_detected_p2", "abort_coup_detected_p3"]);
  assert.deepEqual(coupIds.special, ["abort_coup_detected_p1", "abort_coup_detected_p4", "abort_coup_detected_p5"]);
  assert.deepEqual(coupIds.wild, ["abort_coup_detected_p6", "abort_coup_detected_p7"]);
});

test("Node loader rejects symlinks and path traversal in campaign directories", (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "starcell-loader-test-"));
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const outsideFile = path.join(tmpDir, "outside.json");
  writeFileSync(outsideFile, '{"factions":[]}', "utf8");

  const packDir = path.join(tmpDir, "pack");
  mkdirSync(path.join(packDir, "data", "galaxy"), { recursive: true });
  mkdirSync(path.join(packDir, "data", "factions"), { recursive: true });

  // Manifest with traversal
  writeFileSync(
    path.join(packDir, "campaign.json"),
    JSON.stringify({
      schemaVersion: "0.1.0",
      id: "symlink-test",
      name: "Symlink Test",
      version: "0.1.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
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
    }),
    "utf8",
  );

  // Create a symlink (use junction on Windows if file symlink fails without privilege)
  const linkPath = path.join(packDir, "data", "factions", "linked.json");
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, linkPath, "file");
    symlinkCreated = true;
  } catch {
    // Fallback to directory junction on Windows without SeCreateSymbolicLinkPrivilege
    const outsideDir = path.join(tmpDir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(path.join(outsideDir, "factions.json"), '{"factions":[]}', "utf8");
    symlinkSync(outsideDir, path.join(packDir, "data", "factions", "linked-dir"), "junction");
    symlinkCreated = true;
  }

  assert.equal(symlinkCreated, true);
  const res = loadCampaignPackFromDir(packDir);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(
      res.errors.some((e) => e.toLowerCase().includes("symbolic link")),
      `Expected symlink rejection error, got: ${res.errors.join("; ")}`,
    );
  }
});
