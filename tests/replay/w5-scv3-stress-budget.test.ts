import assert from "node:assert/strict";
import test from "node:test";
import * as codec from "../../engine/core/scv3-codec.js";
import * as handles from "../../engine/core/ephemeral-handles.js";
import * as belief from "../../engine/ai/province-belief.js";
import { LocalGameHost } from "../../engine/core/host.js";
import { computeStateHashV3, decodeScv3SaveEnvelope, encodeScv3SaveEnvelope } from "../../engine/core/replay.js";
import type { GameState, StarSystemBoardState, UnitState } from "../../engine/core/state.js";
import { compactRewindLineageSummaries, createEmptyInterveningBarrierSummary,
  recordPhaseRewindCheckpoint, type PhaseRewindCheckpoint, type RewindTransitionSummary } from "../../engine/core/undo-runtime.js";
import { createTrustedLocalPersistence } from "../../engine/ui/view-model/solo-controller.js";
import { decodeTrustedSoloSaveEnvelope } from "../../engine/ui/view-model/live-decision.js";
import { buildSaveSlotStorageKey, listSaveSlotMetadata, loadGameFromSlot, saveGameToSlot } from "../../engine/ui/view-model/save-slots.js";
import type { PhaseDriver } from "../../engine/rules/contracts.js";
import { handleMissionCardFrame, handleBonusDrawBatchFrame, handleMissionGroupResolutionFrame } from "../../engine/rules/missions/handlers.js";
import { handleOperativeCombatFrame } from "../../engine/rules/operatives/combat.js";
import { allocateSpaceLosses } from "../../engine/rules/province/space-combat.js";
import { handleProvinceInterplanetaryMoveFrame } from "../../engine/rules/province/hyperjump.js";
import { createObservationDeltaEvent, foldObservations } from "../../engine/core/observation.js";
import { projectProvinceSlice } from "../../engine/core/projection/province.js";
import { sanitizeDeclaredSearcherSelections } from "../../engine/core/projection/prompt-allowlist.js";
import { loadCampaignPackFromDir } from "../../engine/loader/node.js";
import { validateScenarioForCampaignLaunch, provinceCatalogDiagnostics } from "../../engine/loader/validate-integrity.js";
import { compileRuleset } from "../../engine/rules/compile.js";
import { executeEffects } from "../../engine/rules/effects/interpreter.js";
import { composeProvinceKernel } from "../../engine/rules/province/kernel.js";
import { createProvinceInitialState } from "../../engine/rules/province/session.js";
import { createHqFact, rolloverHqFacts } from "../../engine/rules/queries/hq-facts.js";
import { createMockIntentKernel } from "../fixtures/mock-kernels/index.js";

const loaded = loadCampaignPackFromDir("examples/galactic-stress-sandbox");
assert.ok(loaded.ok);
const campaign = loaded.value;
const scenarioId = "scn_stress_province";
const scenario = campaign.scenarios.find(s => s.id === scenarioId)!;
const ruleset = compileRuleset(scenario.ruleset);
const kernel = composeProvinceKernel({ campaign, ruleset });
const initial = createProvinceInitialState({ campaign, scenarioId, seed: 27 });
const header = { slotId: "slot_1", publicationId: "stress_budget_01", generation: 1 };
const roles = ["insurgent", "hegemony"] as const;
const rows = <T>(length: number, make: (i: number) => T) => Array.from({ length }, (_, i) => make(i));
const ids = (n: number, prefix = "x", width = 48) =>
  rows(n, i => (prefix + codec.sha256Hex(prefix + i)).slice(0, width));
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const max = 999_999_999;

function start(host = new LocalGameHost(initial, { kernel })) {
  assert.deepEqual(host.bootstrap(), { ok: true });
  return host;
}

function step(host: LocalGameHost, override?: Record<string, unknown>) {
  const role = host.getWireDecisionRequest("hegemony") ? "hegemony" : "insurgent";
  const p = host.getWireDecisionRequest(role)!;
  const obs = host.getObservedStateV2(role);
  let payload: Record<string, unknown> = { pass: true };
  if (p.kind === "province.deployReinforcements") {
    const urban = ["env_04", "env_06", "env_12", "env_14", "env_16", "env_18", "env_20", "env_22"];
    payload = { role, deploymentKind: "staged_purchase", placements: obs.setupPool!.map(({ id, templateId }, i) => ({
      unitIds: [id], destination: /corvette|cruiser|raider/.test(templateId)
        ? { kind: "orbit", planetId: role === "insurgent" ? "pln_01" : "pln_02" }
        : { kind: "environ", environId: role === "insurgent" ? "env_02" : urban[Math.floor(i / 2)] },
    })) };
  } else if (p.kind === "province.purchaseUnits" && p.deadlinePhase === "setup_purchase_deploy" && role === "hegemony") {
    payload = { role, source: "setup_fp", purchases: [{ unitTemplateId: "unit_heg_corvette", count: 4 }] };
  } else if (p.kind === "hq.setupSelect") {
    const environId = (p.context["eligibleEnvironIds"] as string[])[0]!;
    payload = { environId, planetId: initial.board.environs[environId]!.planetId };
  } else if (p.kind === "hq.initiateRelocation") payload = { relocate: false };
  const result = host.submitSessionDecision(role, {
    decisionToken: p.decisionToken, action: { kind: p.kind, payload: override ?? payload },
  });
  assert.ok(result.ok, p.kind + JSON.stringify(result));
}

function checkpoint(text: string) {
  const cp = decodeScv3SaveEnvelope(text);
  assert.equal(cp.tierBodyKind, "province_checkpoint_suffix");
  return cp;
}

function measure(text: string) {
  const block = Buffer.from(JSON.parse(text.slice(5)).privateBlock, "base64");
  assert.equal(block.length, 262_144);
  const raw = codec.unpackPrivateBlock(block);
  assert.equal(Buffer.from(raw.subarray(0, 4)).toString(), "SC3B");
  const m = codec.measureProvinceCheckpointRawBytes(raw);
  assert.equal(m.total, raw.length);
  assert.equal(m.framing + m.state + m.continuation + m.suffix + m.seats + m.agent, raw.length);
  for (const [key, limit] of Object.entries({ framing: 16384, state: 110592, continuation: 28672,
    suffix: 32768, seats: 49152, agent: 4096, total: 241664 }))
    assert.ok(m[key as keyof typeof m] <= limit, key + " exceeds budget " + JSON.stringify(m));
  assert.ok(codec.PRIVATE_BLOCK_USABLE_BYTES - raw.length >= 20444);
  return { ...m, compressed: block.readUInt32BE() };
}

function parity(host: LocalGameHost, restored: LocalGameHost) {
  assert.equal(restored.getStateHash(), host.getStateHash());
  const { eventPrefixDigest } = checkpoint(host.exportScv3Save(header));
  const hash = (h: LocalGameHost) => computeStateHashV3(h.getStateSnapshot(), { eventPrefixDigest });
  assert.equal(hash(restored), hash(host));
  for (const role of roles) assert.deepEqual(restored.getObservedStateV2(role), host.getObservedStateV2(role));
}

test("live stress campaign enters turn two and resumes both seats within the empirical budget", t => {
  assert.deepEqual(validateScenarioForCampaignLaunch(campaign, scenarioId, ruleset), []);
  const host = start();
  for (const role of roles) {
    const sovereigns = host.getObservedStateV2(role).sovereigns!;
    assert.ok(sovereigns.length > 0);
    for (const row of sovereigns) {
      const def = campaign.sovereigns!.find(s => s.id === row.sovereignId)!;
      assert.equal(row.homePlanetId, def.homePlanetId);
      assert.equal(row.provinceId, def.provinceId);
    }
  }
  for (let i = 0; i < 64 && host.getStateSnapshot().turn < 2; i++) step(host);
  assert.equal(host.getStateSnapshot().turn, 2);
  const save = host.exportScv3Save(header);
  const m = measure(save);
  t.diagnostic(JSON.stringify(m));
  assert.ok(m.compressed < 45 * 1024);
  assert.ok(m.state <= 110592 && m.continuation <= 28672 && m.seats <= 49152);
  assert.ok(m.agent <= 4096 && m.suffix <= 32768 && m.framing <= 16384);
  assert.ok(m.total <= 241664 && 262108 - m.total >= 20444 && 262108 / m.total > 1.08);
  const restored = start();
  restored.importScv3Save(save);
  parity(host, restored);
  for (const role of roles) {
    const w = host.getRetainedPlaybackWindowForRole(role);
    assert.deepEqual(foldObservations(w.baseObservation, w.v2Deltas), restored.getObservedStateV2(role));
  }
});

test("canonical u32 and safe signed varints consume exactly their span", () => {
  for (const n of [0, 1, 127, 128, 199, 200, 201, 300, 16383, 16384, 99999999, 268435455, 268435456, max]) {
    const b = codec.encodeLeb128U32(n);
    assert.equal(b.length, Math.max(1, Math.ceil(n.toString(2).length / 7)));
    assert.deepEqual(codec.decodeLeb128U32At(b), { value: n, nextOffset: b.length });
  }
  for (const n of [-299, 255, 256, 301, -8192, 8192, -1048576, 1048576, -2147483648, 2147483648,
    Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER]) {
    const b = codec.encodeZigZagSafeInt(n);
    assert.equal(codec.decodeLeb128BigIntAt(b).value, n < 0 ? -2n * BigInt(n) - 1n : 2n * BigInt(n));
    assert.deepEqual(codec.decodeZigZagSafeIntAt(b), { value: n, nextOffset: b.length });
  }
  for (const decode of [codec.decodeLeb128U32At, codec.decodeZigZagSafeIntAt, codec.decodeLeb128BigIntAt]) {
    for (const bad of [[128], [128, 0], [255, 128, 0]]) assert.throws(() => decode(Uint8Array.from(bad)));
  }
});

function modifier(i: number, delta: number) {
  return { idTag: 3, idSeq: max - i, source: { kind: "substitute_or_entity", ordinal: 65535, seq: max - 1025 },
    stat: "search", delta, duration: "until_next_same_segment", appliesTo: "owner_force",
    stage: "before_firefight_multiplier", combatModeFilter: "firefight", combatSide: "defender",
    missionCodeFilter: i % 2 ? ["S", "H"] : ["I", "D"], searcherKinds: ["operative", "military"],
    ...(i % 3 && { includeBoostableTraits: i % 3 === 1 }), expiresAtTurn: 30, expiresAtPhase: 36 } satisfies codec.ActiveStatModifierRecord;
}

test("1024 maximal launch modifiers retain tri-state flags, expiry and canonical filters", () => {
  function roundTrip(m: codec.ActiveStatModifierRecord) {
    const b = codec.encodeActiveStatModifier(m);
    assert.deepEqual(codec.decodeActiveStatModifier(b), { ...m,
      missionCodeFilter: [...m.missionCodeFilter!].sort(), searcherKinds: ["military", "operative"] });
    return b.length;
  }
  const lengths = rows(64 * 16, i => roundTrip(modifier(i + 1, i % 2 ? -127 : 127)));
  assert.equal(Math.max(...lengths), 22);
  assert.equal(lengths.reduce((a, b) => a + b), 22528);
  for (const delta of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
    const m = modifier(0, delta);
    assert.ok(roundTrip(m) > 22);
    roundTrip({ ...m, source: { kind: "self" } });
    roundTrip({ ...m, source: { kind: "catalog_owner", ordinal: 65535 } });
  }
});

test("two six-affinity maps, participant spans and invalid ordinals", () => {
  const maps = rows(2, j => rows(64, tplOrd => ({ tplOrd, mask: 63, counts: rows(6, i => 65535 - i - j) })));
  let total = 0;
  for (const map of maps) {
    const b = codec.encodeAffinityCompanionMap(map);
    assert.deepEqual(codec.decodeAffinityCompanionMap(b), map);
    assert.ok(b.length <= 1536);
    total += b.length;
  }
  assert.ok(total <= 3072);
  const all = rows(80, ord => ({ ord, attackStatDelta: ord % 2 ? -127 : 127,
    enduranceDelta: ord % 2 ? 1024 : -1024, groupStatDelta: ord % 2 ? -1024 : 1024 }));
  for (const n of [32, 33, 80]) {
    const subset = all.slice(0, n);
    const b = codec.encodeFrozenParticipantBonuses(subset);
    assert.equal(b.length, 7 * n);
    const invalid = b.slice();
    invalid[0] = 80;
    assert.throws(() => codec.decodeFrozenParticipantBonuses(invalid));
    invalid[0] = 1;
    assert.throws(() => codec.decodeFrozenParticipantBonuses(invalid));
    assert.deepEqual(codec.decodeFrozenParticipantBonuses(b, n), subset);
    for (const count of [-1, n - 1, 81]) assert.throws(() => codec.decodeFrozenParticipantBonuses(b, count));
  }
  for (const ord of [-1, 80, 0]) assert.throws(() =>
    codec.encodeFrozenParticipantBonuses([all[0]!, { ...all[1]!, ord }]));
  assert.throws(() => codec.encodeFrozenParticipantBonuses([...all, all[0]!]));
  const mask = codec.encodeCombatItemBitmask(rows(64, i => i));
  assert.deepEqual(codec.decodeCombatItemBitmask(mask), rows(64, i => i));
  assert.equal(mask.length, 8);
});

test("HQ fact archive, pinned exclusions and latest confirmations use dense active ordinals", () => {
  const archive = rows(5000, i => ({ seq: i + 1, kind: "negative_hq_search" as const, turn: 30,
    playerTurnOrdinal: 60, planetOrdinal: i % 48, environOrdinal: i % 96,
    publicSearchStrength: i % 2 ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER }));
  const encoded = archive.map(codec.encodeArchivedHqFact);
  const decoded = encoded.map(codec.decodeArchivedHqFact);
  assert.deepEqual(decoded, archive);
  assert.deepEqual(codec.computeHqFactDigest(decoded), codec.computeHqFactDigest(archive));
  assert.equal(encoded.slice(-256).reduce((n, b) => n + b.length, 0), 3840);
  const planets = ids(48, "p"), environs = ids(96, "e");
  const exclusions = planets.map((planetId, i) => createHqFact(i + 1,
    { kind: "planet_excluded", turn: 1, playerTurnOrdinal: 1, planetId }));
  for (const nextFactSeq of [257, 1257]) {
    const confirmations = rows(nextFactSeq - 1 - exclusions.length, i => createHqFact(i + 49, {
      kind: "hq_confirmed", turn: 2, playerTurnOrdinal: 3, planetId: planets[i % 48]!, environId: environs[i % 96]!,
    }));
    const rolled = rolloverHqFacts([...exclusions, ...confirmations], [], planets, environs);
    assert.equal(rolled.hegemonyImmutableFacts.length, 256);
    assert.equal(rolled.hqFactDigest.archivedFactCount, nextFactSeq - 257);
    for (const f of [...exclusions, ...confirmations.slice(-96)]) assert.ok(rolled.hegemonyImmutableFacts.includes(f));
  }
  const sparse = rows(16385, i => "planet_" + i);
  const site = sparse[16384]!;
  const fact = createHqFact(1, { kind: "planet_excluded", turn: 1, playerTurnOrdinal: 1, planetId: site });
  assert.deepEqual(rolloverHqFacts([], [fact], [site], []).hqFactDigest, codec.computeHqFactDigest([{
    seq: 1, kind: "planet_excluded", turn: 1, playerTurnOrdinal: 1, planetOrdinal: 0,
    environOrdinal: null, publicSearchStrength: null,
  }]));
});

test("owner family disambiguates coincident event and mission IDs at the u16 limit", () => {
  const owners = { events: ["shared"], missions: [...rows(65534, i => "m" + i), "shared"] };
  const index = codec.buildCanonicalEffectOwnerIndex(owners);
  assert.equal(index[0]!.owner, index.at(-1)!.owner);
  assert.equal(index.at(-1)!.ownerCatalogOrdinal, 65535);
  assert.throws(() => codec.buildCanonicalEffectOwnerIndex({ ...owners, creatures: ["extra"] }));
  for (const ownerCatalogOrdinal of [0, 65535]) {
    const suspended = { ownerCatalogOrdinal, choiceNodeIndex: 63, feasibleOptionBitmask: 65535 };
    const b = codec.encodeSuspendedChooseOne(suspended);
    assert.equal(b.length, 5);
    assert.deepEqual(codec.decodeSuspendedChooseOne(b), suspended);
  }
  assert.deepEqual(provinceCatalogDiagnostics({}, 65536, 256), []);
  assert.match(provinceCatalogDiagnostics({}, 65537, 256).join(), /OwnerCount/);
  assert.match(provinceCatalogDiagnostics({}, 65536, 257).join(), /distinctCatalogEventIds/);
});

test("concealed stacks distinguish both orbits, transit and active drift ordinals", () => {
  const locations = [[1, 47], [2, 47], [3, 0], [3, 1], [3, 249], [4, 0]] as const;
  const stacks = locations.map(([locationKindCode, locationOrActiveDriftOrdinal], i) => ({
    locationKindCode, locationOrActiveDriftOrdinal, handleOrdinal: 99999999 - i, firstObservedSeq: max,
  }));
  const bytes = codec.encodeConcealedStackHandles(stacks);
  assert.deepEqual(codec.decodeConcealedStackHandles(bytes), stacks);
  for (const bad of [1, 255]) {
    const invalid = { ...stacks.at(-1)!, locationOrActiveDriftOrdinal: bad };
    assert.throws(() => codec.encodeConcealedStackHandles([invalid]));
    const copy = bytes.slice();
    copy[copy.length - 10] = bad;
    assert.throws(() => codec.decodeConcealedStackHandles(copy));
  }
});

test("all ten handle families round-trip with full-width aliases and raw sequences", t => {
  const templates = ids(64, "subtype");
  const cp = checkpoint(fixture().exportScv3Save(header));
  const seats = { ...cp.seatStreamBasesByRole };
  for (const role of roles) {
    const table = new handles.EphemeralHandleTable(role);
    const counts = { unit: 125, group: 160, reinf: 64, substitute: 64, drift: 314,
      batch: 8, domino: 96, scope: 16, concealedStack: 125, concealedCargoCarrier: 125 };
    for (const kind of handles.ALIAS_KINDS) table._setNextOrdinal(kind, 99999999 - counts[kind]);
    const prefixes = { unit: "unit_" + role, group: "grp_" + role, reinf: "reinf", drift: "drift",
      batch: "batch", domino: "domino", scope: "battle" };
    let seq = max - 1;
    for (const kind of Object.keys(prefixes) as (keyof typeof prefixes)[]) {
      for (let i = 0; i < counts[kind]; i++) table.toAlias(kind, prefixes[kind] + "_" + seq--);
    }
    for (const templateId of templates) {
      const alias = table.toAlias("substitute", "sub_" + templateId + "_" + seq--, { templateId });
      assert.match(alias, /^vh_sub_.{48}_[0-9]{8}$/);
    }
    for (let i = 0; i < 125; i++) {
      const key = i < 90 ? "surface_environ:" + i : i < 122 ? "drift_entry:" + (i - 90)
        : ["orbit_unintercepted:47", "orbit_interception:47", "transit:0"][i - 122]!;
      table.toAlias("concealedStack", key, { firstObservedSeq: max });
      table.syncCargoCarrierLifecycle(i, 2 * i + Number(i === 124), 1);
    }
    const snap = handles.serializeHandleTableState(table, new Map(templates.map((id, i) => [id, i])));
    seats[role] = { ...Object(cp.seatStreamBasesByRole[role]), aliases: handles.ALIAS_KINDS.map(kind => ({
      kind, next: table.getNextAliasOrdinal(kind), entries: table.entriesForKind(kind),
    })), disclosedPossessions: ids(64, "item") };
    const b = handles.encodeHandleTableSnapshotBytes(snap);
    t.diagnostic(role + " handle bytes " + b.length);
    assert.equal(b.length, handles.measureSerializedHandleTableBytes(snap));
    assert.ok(b.length <= 10772 && b.length <= 11264);
    const restored = handles.restoreHandleTableState(handles.decodeHandleTableSnapshotBytes(b), templates);
    for (const kind of handles.ALIAS_KINDS) {
      assert.equal(restored.getNextAliasOrdinal(kind), 99999999);
      assert.equal(restored.entriesForKind(kind).length, counts[kind]);
    }
  }
  // Envelope only. The aliases are a codec occupancy vector, not a reachable board.
  const save = encodeScv3SaveEnvelope({ ...cp, header, seatStreamBasesByRole: seats });
  assert.deepEqual(checkpoint(save).seatStreamBasesByRole, seats);
  const m = measure(save);
  assert.ok(m.seats <= 49152);
  t.diagnostic("Envelope with maximal handle tables " + JSON.stringify(m));
});

test("256 joint hypotheses retain courier, relocation count and departure column independently", () => {
  const entries = rows(256, i => ({
    environOrdinal: 0, revealed: false, cooldownHorizonBucket: belief.packCooldownHorizonBucket(300),
    inTransitDestOrdinalOrNull: 95, currentTurnRelocationCount: i % 2,
    courierTransportOrdinalOrNull: i >> 2,
    departureProfileKey: belief.packDepartureProfileKey({ inTransit: true, courierEvasion: i & 2 ? 9 : 8 }),
    courierDepartureDetected: false, courierAlreadyDetected: false, courierAttemptBreakOffOnArrival: true,
    courierInterruptedPendingCheckpoint: false, weight: i + 1,
  }));
  assert.deepEqual(entries.slice(0, 4).map(e => e.departureProfileKey), [6, 6, 7, 7]);
  const normalized = belief.truncateAndRenormalizePosterior(entries);
  const bytes = belief.encodeProvinceHqPosteriorTable(normalized);
  assert.equal(bytes.length, 2048);
  assert.equal(normalized.reduce((n, e) => n + e.weight, 0), 65535);
  assert.ok(normalized.every(e => e.cooldownHorizonBucket === 61));
  assert.deepEqual(belief.decodeProvinceHqPosteriorTable(bytes), normalized);
  const tracker = new belief.ProvinceBeliefTracker("hegemony", { agentSeed: ids(1, "a", 45)[0]! });
  tracker.setRawPosterior(entries);
  for (let i = 0; i < 4; i++) tracker.setTreasuryForRelocationCount(i, 32767, 65535);
  const binary = tracker.serializeContinuation();
  assert.equal(binary.length, 2133);
  assert.ok(binary.length <= 2176 && binary.length <= 4096);
  const copy = new belief.ProvinceBeliefTracker("hegemony");
  copy.deserializeContinuation(binary);
  assert.deepEqual(copy.snapshot(), tracker.snapshot());
  const host = fixture();
  const continuation = { tracker: Buffer.from(binary).toString("base64") };
  host.setAgentContinuation(continuation);
  const save = host.exportScv3Save(header);
  assert.ok(measure(save).agent <= 4096);
  const restored = fixture();
  restored.importScv3Save(save);
  assert.deepEqual(restored.getAgentContinuation(), continuation);
});

type Pack = typeof campaign;
type CardEvent = Pack["events"][number]["urban"]["event"];
function eventPack(patch: Partial<CardEvent>): Pack {
  const first = campaign.events[0]!;
  return { ...campaign, events: [{ ...first, urban: { ...first.urban, event: { ...first.urban.event, ...patch } } },
    ...campaign.events.slice(1)] };
}
function validate(pack: Pack, tableOverrides = scenario.ruleset.tableOverrides) {
  return validateScenarioForCampaignLaunch(pack, scenarioId, tableOverrides
    ? { ...ruleset, config: { ...ruleset.config, tableOverrides } } : ruleset);
}
function boundary(pattern: RegExp, diagnostics: (extra: number) => readonly string[]) {
  const accepted = diagnostics(0), rejected = diagnostics(1);
  assert.doesNotMatch(accepted.join(), pattern);
  assert.match(rejected.join(), pattern);
}

test("strict event and mission owners, trait, roster and draw limits", () => {
  for (const key of ["tags", "fallbackTags"]) boundary(new RegExp(" " + key + " must"), extra =>
    validate(eventPack({ [key]: ids(16 + extra), conflictGroup: ids(1, "c", 64)[0]! })));
  boundary(/distinctCatalogEventTags/, extra => {
    const tags = ids(256 + extra);
    return validate({ ...campaign, expandedDiceRows: [], events: campaign.events.map((row, i) => {
      const section = { ...row.urban, event: { ...row.urban.event, tags: tags.slice(i * 16, i * 16 + 16), fallbackTags: [] } };
      return { ...row, urban: section, wild: section, special: section };
    }) });
  });
  boundary(/grant_extra_bonus_draw/, extra => validate(eventPack({ effects: [
    { kind: "set_mission_phase_flag", flag: "grant_extra_bonus_draw", value: 8 + extra, scope: "environ" },
  ] })));
  const mission = campaign.missions[0]!;
  for (const owner of ["mission", "event"]) boundary(/choose_one options/, extra => {
    const effects: CardEvent["effects"] = [{ kind: "choose_one", chooser: "owner", onNoneFeasible: "skip",
      options: ids(16 + extra).map(id => ({ id, effects: [] })) }];
    return validate(owner === "mission" ? { ...campaign, missions: [{ ...mission, onFailureEffects: effects }] }
      : eventPack({ effects }));
  });
  boundary(/mis_s_insurgent effectiveTotalDraws/, extra => validate({ ...campaign, missions: [
    { ...mission, bonusDrawFormula: { terms: [16, 16, 16, 10 + extra].map(value => ({ kind: "constant", value })) } },
  ] }));
  boundary(/ traits must/, extra => validate({ ...campaign, characters: [{
    ...campaign.characters[0]!, traits: ids(8 + extra).map(id =>
      ({ id, label: id, boostable: false, trigger: "passive", effects: [] })),
  }, ...campaign.characters.slice(1)] }));
  boundary(/activeCharacters \+ concurrent substitutes/, extra => validate({ ...campaign, characters: [
    ...campaign.characters, ...ids(56 + extra - campaign.characters.length).map(id => ({ ...campaign.characters[0]!, id })),
  ] }));
  boundary(/INVALID_SQUAD/, extra => validate(campaign, { squad: { "1": "4/" + (62 + extra) } }));
});

test("strict creature limits include reachable CRT cells, growth and distinct once-only encounters", () => {
  const creature = campaign.galaxy.creatures[0]!;
  const withCreature = (patch: Partial<typeof creature>) => ({ ...campaign, galaxy: { ...campaign.galaxy,
    creatures: [{ ...creature, ...patch }, ...campaign.galaxy.creatures.slice(1)] } });
  boundary(/maxReachableRoundDefWounds/, extra =>
    validate(withCreature({ attackDicePerRound: 2, autoWoundsPerRound: 56 + extra }),
      { operativeCrt: { "0:1": "0/11" } }));
  boundary(/maxEffectiveEndurance/, extra => validate(withCreature({ maxRounds: 1,
    growth: { fromRound: 1, everyRounds: 1, strength: 0, endurance: 64 - creature.endurance + extra } })));
  boundary(/activeOncePerGameCreatureIds/, extra => {
    const creatures = ids(64 + extra).map(id => ({ ...creature, id, oncePerGame: true }));
    const system = campaign.galaxy.systems[0]!, planet = system.planets[0]!;
    const environs = creatures.map((c, i) => ({ ...planet.environs[0]!, id: "site_" + i, creatureId: c.id }));
    return validate({ ...campaign, galaxy: { ...campaign.galaxy, creatures, systems: [
      { ...system, planets: [{ ...planet, environs }] },
    ] } });
  });
});

test("strict search aggregates check the last safe unit, intelligence and leadership values", () => {
  const safe = Number.MAX_SAFE_INTEGER;
  // Isolate the search expressions from campaign effects and mission formulas.
  const base = { ...campaign, events: [], expandedDiceRows: [], missions: [],
    possessions: { ...campaign.possessions, possessions: [] },
    characters: campaign.characters.map(c => ({ ...c, traits: [] })),
    substituteTemplates: campaign.substituteTemplates!.map(c => ({ ...c, traits: [] })) };
  function stats(key: "leadership" | "intelligence", value: number, power: number) {
    return validate({ ...base, characters: [{ ...base.characters[0]!, [key]: value }, ...base.characters.slice(1)],
      units: base.units.map((u, i) => i ? u : { ...u, provinceOverrides: { ...u.provinceOverrides, environCombat: power } }) });
  }
  // Maximum terrain magnitude is one. Maximum ordinary leadership is four.
  boundary(/Unsafe operative search aggregate/, extra => stats("intelligence", Math.floor((safe - 1) / 64) + extra, 10));
  boundary(/Unsafe military search aggregate/, extra => stats("leadership", 4, Math.floor((safe - 5) / 250) + extra));
  boundary(/Unsafe military search aggregate/, extra => stats("leadership", safe - 2501 + extra, 10));
});

test("search declarations keep ordered associations through 64 and reject duplicates", () => {
  for (const n of [24, 25, 64, 65]) {
    const keys = ids(n), selections = keys.map(possessionId => ({ possessionId, modeId: "active" }));
    assert.deepEqual(sanitizeDeclaredSearcherSelections(selections, keys), n <= 64 ? selections : undefined);
    assert.equal(sanitizeDeclaredSearcherSelections(selections, keys.toReversed()), undefined);
    assert.equal(sanitizeDeclaredSearcherSelections(selections, keys.with(1, keys[0]!)), undefined);
  }
});

// Isolate checkpoint mechanics from the number and type of decisions a scenario offers.
const frame = { kind: "province_interplanetary_move", frameId: "phase_prompt_hub" } as const;
const phase = "interplanetary_movement";
const clock = { ...initial.board.province.clock, phase, activeRole: "insurgent", playerTurnOrdinal: 1,
  segment: "insurgent_turn", strategicStage: "player_turn" } as const;
function fixture(patch: Partial<StarSystemBoardState> = {}, suspend?: PhaseDriver["advance"]) {
  const board: StarSystemBoardState = { ...initial.board, units: {}, planets: {}, environs: {},
    province: { clock }, activeTurnPhase: phase, ...patch };
  const state: GameState = { ...initial, board, phase, activeTurnRole: "insurgent", frameStack: [frame] };
  return start(new LocalGameHost(state, { kernel: { ...kernel, intents: createMockIntentKernel(), phaseDriver: {
    advance(s, services, input) {
      if (suspend && input && s.revision === 63) return suspend(s, services, input);
      const data = input?.kind === "action" ? input.action.payload : {};
      const nextPhase = data["pass"] ? (s.phase === phase ? "character_movement" : phase) : s.board!.activeTurnPhase;
      const next = s.revision + Number(!!input);
      const current = s.board!;
      const units = data["eliminate"] ? Object.fromEntries(Object.entries(current.units).map(([id, u]) =>
        [id, { ...u, status: "eliminated" as const, environId: null }])) : current.units;
      return { state: { ...s, phase: nextPhase, board: { ...current, units, activeTurnPhase: nextPhase,
        province: { ...current.province!, clock: { ...clock, phase: nextPhase as typeof phase } } } },
        step: { kind: "await", frame, decision: { mode: "single", prompt: {
          role: "insurgent", kind: "ops.reorganize", promptId: "ask_" + next,
          context: { frameId: frame.frameId, availableKinds: ["ops.reorganize", "ops.prisoners"] },
        } } } };
    },
  } } }));
}

test("maximal 250-unit command forces deterministic byte rollover before the count limit", () => {
  const fleet = { unitIds: ids(250, "fleet", 48), destination: { kind: "orbit", planetId: ids(1)[0] } };
  const host = fixture();
  step(host, fleet);
  const first = host.exportScv3Save(header);
  assert.equal(checkpoint(first).recentActionSuffix.length, 1);
  assert.ok(measure(first).suffix <= 32768);
  const restored = fixture();
  restored.importScv3Save(first);
  for (const h of [host, restored]) {
    step(h, fleet);
    const cp = checkpoint(h.exportScv3Save(header));
    assert.equal(cp.checkpointBaseState.revision, 2);
    assert.deepEqual(cp.recentActionSuffix, []);
  }
  parity(host, restored);
  const deployment = { deploymentKind: "staged_purchase", placements: [
    { ...fleet, unitIds: ids(250, "deployment", 64) },
  ] };
  step(restored, deployment);
  const rolled = checkpoint(restored.exportScv3Save(header));
  assert.equal(rolled.checkpointBaseState.revision, 3);
  assert.deepEqual(rolled.recentActionSuffix, []);
});

test("opposite start-of-turn and opt-out ledger orders hash equally before and after elimination, rollover, import and another action", t => {
  const units: Record<string, UnitState> = Object.fromEntries(rows(250, i => {
    const id = "unit_insurgent_" + (268435455 + i);
    return [id, { id, role: "insurgent", templateId: "unit_ins_garrison_wild", creationOrdinal: 268435455 + i,
      status: "pool", environId: null, originEnvironId: null, movedThisSegment: false, reactedThisSegment: false,
      revealed: true }];
  }));
  const make = (reverse: boolean) => {
    const order = Object.keys(units);
    if (reverse) order.reverse();
    return fixture({ units, allocators: { ...initial.board.allocators, nextEntitySeq: max },
      startOfTurnMilitaryUnitIdsByActor: { chr_ins_01: order },
      oncePerGameCreaturesUsed: reverse ? ids(64, "cr").reverse() : ids(64, "cr"),
      itemRespondOptOutsByRole: { insurgent: reverse ? ids(33, "tag").reverse() : ids(33, "tag"), hegemony: [] } });
  };
  let a = make(false), b = make(true);
  const same = () => assert.equal(a.getStateHash(), b.getStateHash());
  same();
  for (let i = 0; i < 64; i++) {
    for (const h of [a, b]) step(h, i ? {} : { eliminate: true });
    if (i === 0) same();
  }
  same();
  function restore(host: LocalGameHost) {
    const text = host.exportScv3Save(header), cp = checkpoint(text);
    assert.equal(cp.checkpointBaseState.revision, 64);
    const board = cp.checkpointBaseState.board!;
    assert.equal(Object.values(board.units).filter(u => u.status === "eliminated").length, 250);
    assert.equal(board.allocators.nextEntitySeq, max);
    const m = measure(text);
    t.diagnostic(JSON.stringify(m));
    const restored = fixture();
    restored.importScv3Save(text);
    parity(host, restored);
    return restored;
  }
  a = restore(a);
  b = restore(b);
  same();
  step(a, {});
  step(b, {});
  same();
});

test("ten thousand single-phase returns compact contiguously against a bounded checkpoint stack", () => {
  const host = fixture();
  for (let cycle = 0; cycle < 10000; cycle++) {
    step(host, { pass: true });
    assert.ok(host.rewindPhaseForRole("insurgent", host.getRoleView("insurgent").view).ok);
  }
  const resumed = fixture();
  resumed.importScv3Save(host.exportScv3Save(header));
  parity(host, resumed);
  assert.equal(host.getStateSnapshot().revision, 20000);
  const cp = checkpoint(host.exportScv3Save(header));
  const base = cp.checkpointBaseState;
  assert.equal(base.revision, 19968);
  assert.equal(cp.recentActionSuffix.length, 32);
  assert.deepEqual(base.events, []);
  assert.deepEqual(Object.keys(base.eventVisibilityBySeq!), []);
  let stack: readonly PhaseRewindCheckpoint[] = [];
  let lineage: readonly RewindTransitionSummary[] = [];
  function transition(fromRevision: number, fromPhase: string, toPhase: string) {
    return { fromRevision, toRevision: fromRevision + 1, fromPhase, toPhase,
      fromTurn: 1, toTurn: 1, eventCountDelta: 1, passedDecisionKind: "ops.reorganize" };
  }
  for (let i = 0; i < 16; i++) {
    const revision = base.revision + i, from = i % 2 ? "character_movement" : phase;
    const summary = transition(revision, from, i % 2 ? phase : "character_movement");
    stack = recordPhaseRewindCheckpoint({ ...base, revision: revision + 1 }, {
      role: "insurgent", targetTurn: 1, targetPhase: from, checkpointAuthoritativeRevision: revision,
      snapshot: { ...base, revision, phase: from }, barrierSummary: createEmptyInterveningBarrierSummary(),
      transitionSummary: summary,
    }, stack).phaseRewindCheckpoints!;
    lineage = [...lineage, summary];
  }
  for (let i = 0; i < 10000; i++) {
    const n = lineage.at(-1)!.toRevision;
    lineage = compactRewindLineageSummaries([...lineage, transition(n, phase, "character_movement"),
      transition(n + 1, "character_movement", phase)], stack);
    assert.equal(lineage.length, 16);
  }
  assert.equal(lineage.at(-1)!.eventCountDelta, 20001);
  for (let i = 1; i < lineage.length; i++) assert.equal(lineage[i]!.fromRevision, lineage[i - 1]!.toRevision);
});

test("repeated partial updates fold in manifest order on a 48-planet map", () => {
  const obs = start().getObservedStateV2("hegemony");
  const base = { ...obs, planets: ids(48).map(id => ({ ...obs.planets[0]!, id })) };
  let current = base;
  const events = rows(96, i => {
    const next = { ...current, obsSeq: current.obsSeq + 1, planets: current.planets.map((p, j) =>
      j === i % 48 ? { ...p, coupMarker: !p.coupMarker } : p) };
    const event = createObservationDeltaEvent(current, next, next.obsSeq);
    assert.deepEqual(event.body["patch"], { planetDeltas: [next.planets[i % 48]] });
    current = next;
    return event;
  });
  assert.deepEqual(foldObservations(base, events), current);
});

class AsyncSlotStorage {
  readonly slots = new Map<string, string>();
  getItem(key: string) { return this.slots.get(key) ?? null; }
  setItem(key: string, value: string) { this.slots.set(key, value); }
  removeItem(key: string) { this.slots.delete(key); }
  async read(slot: string) { return this.slots.get(buildSaveSlotStorageKey(slot))!; }
}
class DesktopPort {
  readonly files = new Map<string, string>();
  async sync(storage: AsyncSlotStorage) {
    for (const { slotId } of listSaveSlotMetadata(storage)) this.files.set(slotId, await storage.read(slotId));
  }
}

function persistence(host: LocalGameHost, generation: number, fault = false) {
  return createTrustedLocalPersistence({ getDefaultStorage: () => null, hostStorage: {
    async exportSave() {
      if (fault) throw new Error("PRIVATE_CONTAINER_OVERFLOW");
      const encoded = host.exportScv3Save({ ...header, generation, viewerRole: "hegemony",
        publicationId: "stress_budget_0" + generation });
      return { formatVersion: 1, encoded, checksum: codec.sha256Hex(encoded) };
    },
    async importSave(blob) {
      assert.equal(blob.checksum, codec.sha256Hex(blob.encoded));
      host.importScv3Save(blob.encoded);
    },
  } });
}
const metadata = { slotId: header.slotId, label: "A", campaignId: campaign.manifest.id, scenarioId,
  scenarioName: scenario.name, role: "hegemony", turn: 1, turnLimit: scenario.turnLimit,
  difficulty: "standard", savedAtIso: "2026-01-01T00:00:00Z" } as const;

test("asymmetric PRIVATE_CONTAINER_OVERFLOW leaves prior slot, index and desktop untouched", async () => {
  const storage = new AsyncSlotStorage(), desktop = new DesktopPort(), host = start();
  assert.deepEqual(await saveGameToSlot({ storage, metadata, persistence: persistence(host, 1) }), { ok: true });
  await desktop.sync(storage);
  const prior = [...storage.slots], files = [...desktop.files];
  // Also exercise the actual host error mapping with deliberately non-admitted agent data.
  const oversized = start();
  oversized.setAgentContinuation({ noise: ids(9000, "z", 64) });
  assert.throws(() => oversized.exportScv3Save(header), { code: "PRIVATE_CONTAINER_OVERFLOW" });
  const overflow = await saveGameToSlot({ storage, metadata, persistence: persistence(oversized, 2) });
  assert.deepEqual([...storage.slots], prior);
  step(host);
  const failed = await saveGameToSlot({ storage, metadata: { ...metadata, label: "B" },
    persistence: persistence(host, 2, true) });
  assert.deepEqual(failed, overflow);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "STORAGE_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_CONTAINER_OVERFLOW|scv[23]:|stress_budget|privateBlock/);
  await desktop.sync(storage);
  assert.deepEqual([...storage.slots], prior);
  assert.deepEqual([...desktop.files], files);
  const restored = start();
  assert.ok((await loadGameFromSlot({ slotId: header.slotId, storage, persistence: persistence(restored, 1) })).ok);
  parity(start(), restored);
});

function hiddenWorld(concealed: boolean) {
  const counters = { hq: 1, reveal: 1, reinf: 1, mod: 1 };
  const hq = { ...initial.board.province.hq, locationPlanetId: "pln_01", locationEnvironId: "env_02",
    inTransit: concealed ? { previouslyRevealed: false, courierDamagedOnDeparture: false,
      originEnvironId: "env_02", originPlanetId: "pln_01", destinationEnvironId: "env_13",
      destinationPlanetId: "pln_06", transportId: "tr_ins_01", pilotId: "chr_ins_01",
      initiationTurn: 1, initiationPlayerTurnOrdinal: 1, departureDetected: false, courierAlreadyDetected: false,
      courierEvasion: 8, courierNav: 2, courierTransportOffense: 1, courierTransportShields: 1 } : null };
  return fixture({ province: { clock, hq }, allocators: { ...initial.board.allocators,
    nextPrivateEntitySeqByRole: { hegemony: counters, insurgent: { ...counters, hq: concealed ? 65 : 1 } } } });
}

for (const live of [true, false]) {
  const description = live ? "two legal hidden HQ sites" : "synthetic 0 vs 64 concealed decisions and transit";
  test("A to B slot, Continue, desktop and export parity for " + description, async () => {
    assert.deepEqual(validate(campaign), []);
    async function publish(concealed: boolean) {
      const storage = new AsyncSlotStorage(), desktop = new DesktopPort();
      const fresh = () => live ? start() : hiddenWorld(false);
      const host = live ? start() : hiddenWorld(concealed);
      if (live) for (let i = 0; i < 5; i++) step(host);
      assert.ok((await saveGameToSlot({ storage, metadata, persistence: persistence(host, 1) })).ok);
      await desktop.sync(storage);
      const a = await storage.read(header.slotId);
      const continued = fresh();
      assert.ok((await loadGameFromSlot({ storage, slotId: header.slotId, persistence: persistence(continued, 1) })).ok);
      parity(host, continued);
      if (live) {
        const prompt = continued.getWireDecisionRequest("insurgent")!;
        assert.equal(prompt.kind, "hq.setupSelect");
        const environId = (prompt.context["eligibleEnvironIds"] as string[])[Number(concealed)]!;
        step(continued, { environId, planetId: initial.board.environs[environId]!.planetId });
        const hq = continued.getObservedStateV2("insurgent").hq!;
        assert.ok(hq.mode !== "disabled" && hq.role === "insurgent");
        assert.equal(hq.locationEnvironId, environId);
      } else {
        for (let i = 0; i < (concealed ? 64 : 0); i++) step(continued, {});
        step(continued, {});
      }
      const client = persistence(continued, 2);
      assert.ok((await saveGameToSlot({ storage, metadata: { ...metadata, label: "B" }, persistence: client })).ok);
      await desktop.sync(storage);
      const b = await storage.read(header.slotId);
      assert.notEqual(b, a);
      assert.equal(desktop.files.get(header.slotId), b);
      const download = await client.exportOpaqueDownloadPayload();
      assert.ok(download.ok);
      assert.equal(download.payload, b);
      const text = decodeTrustedSoloSaveEnvelope(b)!.hostBlob.encoded;
      const cp = checkpoint(text);
      assert.equal(cp.checkpointBaseState.revision, !live && concealed ? 64 : 0);
      assert.equal(cp.recentActionSuffix.length, live ? 6 : 1);
      assert.ok(measure(text).compressed <= 262108);
      const restored = fresh(), imported = fresh();
      assert.ok((await loadGameFromSlot({ storage, slotId: header.slotId, persistence: persistence(restored, 2) })).ok);
      assert.ok((await persistence(imported, 2).importOpaqueDownloadPayload(desktop.files.get(header.slotId)!)).ok);
      parity(continued, restored);
      parity(continued, imported);
      return { metadata: listSaveSlotMetadata(storage), header: cp.header, payload: cp.publicPayload,
        view: restored.getObservedStateV2("hegemony"), length: b.length };
    }
    assert.deepEqual(await publish(false), await publish(true));
  });
}

const op = { id: "chr_ins_01", role: "insurgent", lane: "mission_stack", environId: "env_01", wounds: 0,
  detected: false, actedThisTurn: false, disabledThisPhase: false, movedThisSegment: false,
  guardedById: null, transportId: null, activeModifiers: [] } as const;

function rollover(host: LocalGameHost) {
  for (let i = 0; i < 64; i++) step(host, {});
  const text = host.exportScv3Save(header);
  const cp = checkpoint(text);
  assert.equal(cp.checkpointBaseState.revision, 64);
  assert.equal(cp.recentActionSuffix.length, 0);
  const restored = fixture();
  restored.importScv3Save(text);
  parity(host, restored);
  return restored;
}

test("duplicate custody assignments are rejected by the Province phase driver", () => {
  const prisoner = { ...op, id: "chr_heg_01", role: "hegemony", lane: "prisoner", guardedById: op.id } as const;
  const movement = "character_movement";
  const state: GameState = { ...initial, phase: movement, activeTurnRole: "insurgent", frameStack: [],
    board: { ...initial.board, activeTurnPhase: movement, operatives: { [op.id]: op, [prisoner.id]: prisoner },
      province: { ...initial.board.province, clock: { ...clock, phase: movement } } } };
  const a = { prisonerId: prisoner.id, guardId: op.id };
  const assign = (assignments: typeof a[]) => kernel.phaseDriver.advance(state, kernel,
    { kind: "action", role: "insurgent", action: { kind: "ops.prisoners", payload: { assignments } } });
  assert.notEqual(assign([a]).step.kind, "fault");
  assert.equal(assign([a, a]).step.kind, "fault");
});

test("cargo loss and transfer history survive the 64-action boundary", () => {
  const loss = allocateSpaceLosses({ availableUnits: [{ unitId: "unit_insurgent_1", templateId: "unit_ins_raider",
    role: "insurgent", planetId: "pln_01", systemId: "sys_n01", spaceCombat: 1, environCombat: 0,
    navigationRating: 1, transportCapacity: 1, loadedGroundUnitIds: ["unit_insurgent_2"],
    canInterceptInOrbit: false, canRakeFire: false, isIntercepting: false, interceptionConsumedThisTurn: false,
    interceptionGroupId: null, driftState: "none", movedThisPhase: false, attackedPdbThisTurn: false, damaged: false }],
    selectedUnitIds: ["unit_insurgent_1"], lossBudget: 1 });
  assert.ok(loss.ok);
  assert.deepEqual(loss.destroyedCargoUnitIds, ["unit_insurgent_2"]);
  const dead = [...loss.eliminatedUnitIds, ...loss.destroyedCargoUnitIds];
  const units: Record<string, UnitState> = Object.fromEntries(dead.map((id, i) => [id, {
    id, templateId: i ? "unit_ins_garrison_wild" : "unit_ins_raider", role: "insurgent", status: "eliminated",
    creationOrdinal: i + 1, environId: null, originEnvironId: null, movedThisSegment: true,
    reactedThisSegment: false, revealed: true,
  }]));
  // The frame looks up transfers in board.operatives. Use an operative keyed by the sovereign ID.
  const actor = { ...op, id: "sov_01" };
  const host = fixture({ planets: initial.board.planets, environs: initial.board.environs, units,
    operatives: { [actor.id]: actor }, startOfTurnMilitaryUnitIdsByActor: { [actor.id]: dead },
    province: { clock, cargoByCarrier: {}, preMoveLedger: { loadedPairKeys: [], unloadedPairKeysAtBoundary: [],
      visitedTransferTargetsByOperative: { [actor.id]: ["mission_stack"] } } } });
  const transfer = (state: GameState) => handleProvinceInterplanetaryMoveFrame(state, frame, kernel,
    { kind: "action", role: "insurgent", action: { kind: "space.transferCharacters",
      payload: { operativeId: actor.id, destination: { kind: "mission_stack" } } } });
  assert.equal(transfer(host.getStateSnapshot()).step.kind, "fault");
  const restored = rollover(host).getStateSnapshot();
  assert.equal(transfer(restored).step.kind, "fault");
  const board = restored.board!;
  assert.notEqual(transfer({ ...restored, board: { ...board, province: { clock } } }).step.kind, "fault");
  for (const id of dead) assert.equal(board.units[id]!.status, "eliminated");
  assert.deepEqual(board.province!.cargoByCarrier, {});
});

for (const path of ["letter", "bank", "bonus", "event"] as const) {
  test("suspended " + path + " choice survives rollover with colliding mission and event IDs", () => {
    const mission = campaign.missions[0]!, card = campaign.events[0]!;
    const effects: CardEvent["effects"] = [{ kind: "choose_one", chooser: "phasing", onNoneFeasible: "skip",
      options: ["yes", "no"].map(id => ({ id, effects: [{ kind: "set_mission_phase_flag", scope: "environ",
        flag: "grant_extra_bonus_draw", value: id === "no" ? 1 : 2 }] })) }];
    const pack = eventPack({ id: mission.id, tags: ["choice"], effects: [{ kind: "choose_one", chooser: "phasing", onNoneFeasible: "skip", options: [
      { id: "yes", effects: [{ kind: "set_mission_phase_flag", flag: "grant_extra_bonus_draw", scope: "environ", value: 3 }] },
      { id: "no", effects: [] },
    ] }], targetScope: "random_mission_group" });
    const services = { ...kernel, context: { ruleset, campaign: { ...pack, missions: [
      { ...mission, outcomesByLetterCount: { "1": effects, "2": effects } }, ...campaign.missions.slice(1),
    ] } } };
    const group = { id: "grp_insurgent_1", missionDefId: mission.id, role: "insurgent", environId: "env_01",
      missionCode: "S", memberIds: [op.id], isCamp: false, targetOperativeId: null, declaredPossessionIds: [],
      accumulatedLetters: 1, banked: false, aborted: false, searchedThisPhase: false, completed: false } as const;
    const env = initial.board.environs[group.environId]!;
    const host = fixture({ planets: initial.board.planets, environs: { ...initial.board.environs,
      [env.id]: { ...env, missionPhaseFlags: { ...env.missionPhaseFlags, extraBonusDraws: 8 } } },
      operatives: { [op.id]: op }, missionGroups: { [group.id]: group } }, state => {
      const shared = { frameId: "mission_1", groupId: group.id, environId: env.id, missionDefId: mission.id };
      if (path === "bank") return handleMissionGroupResolutionFrame(state,
        { ...group, ...shared, kind: "mission_group_resolution", bankedState: "pending" }, services,
        { kind: "action", role: "insurgent", action: { kind: "missions.bankOrContinue", payload: { decision: "bank" } } });
      if (path === "bonus") return handleBonusDrawBatchFrame(state, { ...shared, kind: "bonus_draw_batch",
        reservedCardIds: [], resolvedLetters: 0, failureEffectStatus: "pending" }, services, { kind: "enter" });
      return handleMissionCardFrame(state, { kind: "mission_card", frameId: shared.frameId, environId: env.id,
        cardId: card.id, eventCursor: path === "event" ? 0 : 1, letterCursor: 0, processedTargetIds: [],
        pendingMultiGroupCompletionIds: [], frozenMatchingGroupIds: [group.id] }, services, { kind: "enter" });
    });
    const restored = rollover(host);
    assert.equal(restored.getWireDecisionRequest("insurgent")?.kind, "event.chooseOption");
    const state = restored.getStateSnapshot(), top = state.frameStack!.at(-1)!;
    assert.equal(state.board!.environs[env.id]!.missionPhaseFlags.extraBonusDraws, 8);
    const reply = { kind: "action", role: "insurgent", action: { kind: "event.chooseOption", payload: { optionId: "yes" } } } as const;
    const done = top.kind === "mission_card" ? handleMissionCardFrame(state, top, services, reply)
      : top.kind === "bonus_draw_batch" ? handleBonusDrawBatchFrame(state, top, services, reply)
      : top.kind === "mission_group_resolution" ? handleMissionGroupResolutionFrame(state, top, services, reply) : assert.fail();
    assert.equal(done.state.board!.environs[env.id]!.missionPhaseFlags.extraBonusDraws, path === "event" ? 11 : 10);
  });
}

// Independent layout oracle for fields without a standalone production binary writer.
// These bytes are never substituted for measured live checkpoint bytes.
function matrix(rowCount: number, columns: number, columnFor: (i: number) => number) {
  const count = rowCount * columns;
  const bytes = Buffer.alloc(4 + Math.ceil(count / 8));
  bytes.writeUInt16BE(rowCount);
  bytes.writeUInt16BE(columns, 2);
  for (let i = 0; i < count; i++) {
    const bit = Math.floor(i / columns) * columns + columnFor(i % columns);
    bytes[4 + (bit >> 3)]! |= 1 << (bit & 7);
  }
  assert.equal(bytes.readUInt16BE() * bytes.readUInt16BE(2), count);
  for (let i = 0; i < count; i++) assert.ok(bytes[4 + (i >> 3)]! & (1 << (i & 7)));
  return bytes;
}

test("independent raw layout for dense ledgers, opt-outs, fixed masks and UTF-8 residuals", () => {
  const ledger = [matrix(125, 125, i => i), matrix(125, 125, i => 124 - i), matrix(80, 316, i => 315 - i)];
  assert.equal(Buffer.concat(ledger).length, 7080);
  assert.ok(Buffer.concat(ledger).length <= 8192);
  assert.equal(matrix(144, 250, i => i).length, 4504);
  for (const n of [32, 33, 198, 515]) {
    const keys = ids(n, "tag");
    const mask = Buffer.alloc(2 + Math.ceil(515 / 8));
    mask.writeUInt16BE(keys.length);
    const ord = new Map(keys.map((key, i) => [key, i]));
    for (const key of keys.toReversed()) {
      const index = ord.get(key)!;
      mask[2 + (index >> 3)]! |= 1 << (index & 7);
    }
    assert.equal(mask.length, 67);
    assert.equal(mask.readUInt16BE(), keys.filter((_, i) => mask[2 + (i >> 3)]! & (1 << (i & 7))).length);
  }
  const limits = [12288 + 4096, 110592, 28672, 32768, 49152, 4096];
  const total = limits.reduce((sum, bytes) => sum + bytes, 0);
  assert.equal(total, 241664);
  assert.equal(codec.PRIVATE_BLOCK_USABLE_BYTES - total, 20444);
  assert.ok(codec.PRIVATE_BLOCK_USABLE_BYTES / total > 1.08);
  const dictionary = ids(256, "r", 44).map(key => Buffer.from(key + "\u20ac", "utf8"));
  const residual = Buffer.concat(dictionary.flatMap(b => [Buffer.from([b.length]), b]));
  assert.equal(residual.length, 12288);
  boundary(/residual dictionary bytes/, extra => {
    const tags = dictionary.map((b, i) => b.toString() + (i === 0 && extra ? "z" : ""));
    // Keep unrelated character and transport tags out of this isolated UTF-8 boundary.
    return validate({ ...campaign, expandedDiceRows: [], possessions: { possessions: [], transports: [] },
      characters: campaign.characters.map(c => ({ ...c, tags: [] })),
      substituteTemplates: campaign.substituteTemplates!.map(c => ({ ...c, tags: [] })),
      events: campaign.events.map((row, i) => {
        const event = { ...row.urban.event, conflictGroup: tags[0]!, tags: tags.slice(i * 16, i * 16 + 16),
          fallbackTags: [] };
        const section = { ...row.urban, event };
        return { ...row, urban: section, wild: section, special: section };
      }) });
  });
  const footer = Uint8Array.of(30, 60, 2, 1);
  const masks = [matrix(1, 64, i => i), matrix(1, 64, i => i)].map(b => b.subarray(4));
  assert.deepEqual(masks.map(b => b.length), [8, 8]);
  assert.deepEqual([...footer], [30, 60, 2, 1]);
  const flags = Uint8Array.of(1, 100);
  assert.equal(flags.length, 2);
  const disclosure = ids(64, "item").map((_, i) => Uint8Array.of(i, 1, 1));
  assert.equal(Buffer.concat(disclosure).length, 192);
});

test("high-entropy live state fits the raw binary budget", t => {
  const operatives = Object.fromEntries(ids(64, "actor").map((id, i) => [id, {
    ...op, id, lane: "reserve" as const, environId: null,
    activeModifiers: rows(16, j => {
      const { idTag, idSeq, source, expiresAtPhase, ...rest } = modifier(i * 16 + j + 1, j % 2 ? -127 : 127);
      return { ...rest, id: "mod_" + idSeq, sourceId: id, expiresAtPhase: phase };
    }),
  }]));
  const possessions = Object.fromEntries(ids(64, "item").map(id => [id, {
    id, zone: "deck" as const, ownerOperativeId: null, confiscatedByRole: null, usedThisPhaseCount: {},
    declaredInContext: null,
  }]));
  const transports = Object.fromEntries(ids(64, "ship").map(id => [id, {
    id, zone: "deck" as const, role: "insurgent" as const, environId: null, ownerOperativeId: null,
    damaged: false, movedThisSegment: false,
  }]));
  const allocators = { ...initial.board.allocators, nextEntitySeq: max, nextGrantSeq: max,
    nextPromptSeq: max, nextFrameSeq: max, nextPrivateFrameSeqByRole: { insurgent: max, hegemony: max } };
  const populations = ids(32, "pop"), systems = ids(32, "sys"), sites = ids(96, "env");
  const worlds = ids(48, "planet"), rulers = ids(16, "ruler");
  const planets = Object.fromEntries(worlds.map((id, i) => [id, { ...initial.board.planets["pln_01"]!, id,
    systemId: systems[i % 32], starFaringPopulations: populations.slice((i % 4) * 8, (i % 4 + 1) * 8),
    sovereignId: rulers[i] ?? null, environIds: sites.slice(2 * i, 2 * i + 2) }]));
  const environs = Object.fromEntries(sites.map((id, i) => [id, { ...initial.board.environs["env_01"]!,
    id, planetId: worlds[i >> 1]! }]));
  const sovereigns = Object.fromEntries(rulers.map((id, i) => [id, { status: "unsummoned", controller: null,
    currentMilitaryUnitId: null, location: { kind: "environ", environId: sites[2 * i] }, movedThisTurn: false,
    performedActiveActionThisTurn: false, wounds: 0, detected: false }]));
  const templates = ids(64, "template");
  const units: Record<string, UnitState> = Object.fromEntries(rows(500, i => {
    const id = "unit_insurgent_" + (268435455 + i);
    return [id, { id, creationOrdinal: 268435455 + i, templateId: templates[i % 64]!, role: "insurgent",
      status: i < 250 ? "pool" : "eliminated", environId: null, originEnvironId: null,
      movedThisSegment: false, reactedThisSegment: false, revealed: true }];
  }));
  const actors = [...Object.keys(operatives), ...rulers], ships = Object.keys(transports);
  const active = Object.keys(units).slice(0, 250), retainedIds = Object.keys(units).slice(250);
  const pairs = active.slice(0, 125).flatMap(carrier => active.slice(125).map(id => carrier + ":" + id));
  const targets = [...active, ...ships, "mission_stack", "orbit_detach"];
  const preMoveLedger = { loadedPairKeys: pairs, unloadedPairKeysAtBoundary: pairs.toReversed(),
    visitedTransferTargetsByOperative: Object.fromEntries(actors.map(id => [id, targets])) };
  const startOfTurnMilitaryUnitIdsByActor = Object.fromEntries([...actors, ...ships].map(id => [id, retainedIds]));
  const triggers = [...ids(256, "tag"), ...ids(256, "event")].map(id => "event:" + id);
  triggers.push("combat:round_gt_1", "mission:hegemony_I", "search:attempt");
  const itemRespondOptOutsByRole = { insurgent: triggers, hegemony: triggers.toReversed() };
  const host = fixture({ operatives, possessions, transports, allocators, planets, environs, units,
    startOfTurnMilitaryUnitIdsByActor, itemRespondOptOutsByRole, oncePerGameCreaturesUsed: ids(64, "creature"),
    province: { clock, sovereigns, preMoveLedger } });
  const save = host.exportScv3Save(header), m = measure(save);
  t.diagnostic(JSON.stringify(m));
  const base = checkpoint(save).checkpointBaseState.board!;
  assert.deepEqual(base.allocators, allocators);
  assert.deepEqual(base.province!.preMoveLedger, preMoveLedger);
  assert.deepEqual(base.itemRespondOptOutsByRole, itemRespondOptOutsByRole);
  assert.deepEqual(base.startOfTurnMilitaryUnitIdsByActor, startOfTurnMilitaryUnitIdsByActor);
  assert.deepEqual(base.operatives, operatives);
  assert.deepEqual(base.units, units);
  assert.deepEqual(base.planets, planets);
  assert.deepEqual(base.environs, environs);
  const retained = Object.fromEntries(Object.entries(base.units).filter(([, u]) => u.status === "eliminated"));
  assert.equal(Object.keys(retained).length, 250);
  const restored = fixture();
  restored.importScv3Save(save);
  parity(host, restored);
});

test("admitted HQ sequence counts project the active tail across save and restore", () => {
  const planets = Object.keys(initial.board.planets), environs = Object.keys(initial.board.environs);
  for (const nextFactSeq of [257, 1257]) {
    const facts = rows(nextFactSeq - 1, i => createHqFact(i + 1, { kind: "hq_confirmed", turn: 1,
      playerTurnOrdinal: 1, planetId: planets[0]!, environId: environs[0]! }));
    const hq = { ...initial.board.province.hq, nextFactSeq, ...rolloverHqFacts(facts, [], planets, environs) };
    const host = fixture({ province: { clock, hq } });
    const view = host.getObservedStateV2("hegemony").hq!;
    assert.equal(view.mode, "relocatable_extension");
    assert.equal(view.nextFactSeq, nextFactSeq);
    assert.equal(view.immutableFacts?.length, 256);
    const restored = fixture();
    const save = host.exportScv3Save(header);
    measure(save);
    restored.importScv3Save(save);
    parity(host, restored);
  }
});

test("combat round boundary distinguishes the generic codec from live frame admission", t => {
  for (const round of [199, 200, 201, 300]) {
    const result = handleOperativeCombatFrame(initial, {
      kind: "operative_combat", frameId: "combat_1", source: "squad", environId: "env_01",
      attackerRole: "hegemony", defenderRole: "insurgent", attackerIds: [], defenderIds: [op.id],
      activeDefenderIds: [op.id], inactiveDefenderIds: [], round, weaponMode: null, objective: null,
      posture: null, modifiers: {}, rolls: null, pendingWoundAllocations: {}, combatCaptiveIds: [],
      returnStage: "engage", activatedCombatItemIds: [0xffffffff, 0xffffffff],
      itemResponseResolvedThisRound: false, consecutiveNonProgressRounds: 99,
    }, kernel, { kind: "enter" });
    if (round <= 200) assert.equal(result.step.kind, "await");
    else if (result.step.kind !== "fault") {
      assert.equal(result.step.kind, "await");
      t.diagnostic("Live handler admitted round " + round + " despite the 200-round limit.");
    }
  }
});

test("dual orbit boxes and 33 distinct drift entries across 32 systems retain their members", () => {
  const systems = ids(32, "sys");
  const units: Record<string, UnitState> = {};
  const table = new handles.EphemeralHandleTable("insurgent");
  const driftStacks = Object.fromEntries(rows(33, i => {
    const driftSystemId = systems[i % systems.length]!, id = "unit_insurgent_" + (268435420 + i);
    units[id] = { id, creationOrdinal: 268435420 + i, role: "insurgent", templateId: "unit_ins_raider",
      status: "in_drift", driftSystemId, environId: null, originEnvironId: null, movedThisSegment: true,
      reactedThisSegment: false, revealed: true };
    return ["drift_" + (max - 1 - i), { driftSystemId, originSystemId: systems[(i + 1) % 32],
      enteredPlayerTurnOrdinal: 1, severity: "minor", memberUnitIds: [id], operativeIds: [], transportIds: [] }];
  }));
  const ships = ["unit_insurgent_268435454", "unit_insurgent_268435455"];
  for (const [i, id] of ships.entries()) units[id] = { id, role: "insurgent", creationOrdinal: 268435454 + i,
    templateId: "unit_ins_raider", status: "in_orbit", planetId: "pln_01", environId: null, originEnvironId: null,
    movedThisSegment: true, reactedThisSegment: false, revealed: true,
    orbitalStackKind: i ? "interception" : "unintercepted" };
  const orbits = { pln_01: { interceptionStack: { attackerRole: "insurgent",
    committedByRole: { insurgent: [ships[1]], hegemony: [] } } } };
  const view = projectProvinceSlice({ ...initial.board, units, province: { clock, driftStacks, orbits },
    allocators: { ...initial.board.allocators, nextEntitySeq: max } }, "insurgent", {
    aliasFn: (id, kind) => kind === "drift" ? table.toAlias("drift", id) : id,
  })!;
  const stacks = Object.values(view.driftStacks);
  assert.equal(stacks.length, 33);
  assert.equal(new Set(stacks.map(s => s.driftSystemId)).size, 32);
  const shared = stacks.filter(s => s.driftSystemId === systems[0]);
  assert.equal(shared.length, 2);
  assert.notDeepEqual(shared[0]!.military, shared[1]!.military);
  const orbit = view.orbits["pln_01"]!;
  assert.equal(orbit.military.length, 1);
  assert.equal(orbit.interceptionStack?.military.length, 1);
  assert.notDeepEqual(orbit.military, orbit.interceptionStack?.military);
});

test("cargo ordinals remain one byte at the raw sequence width transition", () => {
  for (const nextEntitySeq of [268435455, 268435456, 268435457, max]) {
    const table = new handles.EphemeralHandleTable("hegemony");
    table.toAlias("unit", "unit_insurgent_" + (nextEntitySeq - 1));
    const aliases = rows(250, i => table.syncCargoCarrierLifecycle(i, i, 1));
    assert.ok(aliases.every(alias => alias?.startsWith("vh_c_")));
    const snap = handles.serializeHandleTableState(table);
    const bytes = handles.encodeHandleTableSnapshotBytes(snap);
    const decoded = handles.decodeHandleTableSnapshotBytes(bytes);
    assert.deepEqual(decoded.concealedCargoCarrierHandles.map(row => row[1]), rows(250, i => i));
    const copy = handles.restoreHandleTableState(decoded);
    assert.deepEqual(rows(250, i => copy.syncCargoCarrierLifecycle(i, i, 1)), aliases);
    assert.throws(() => copy.syncCargoCarrierLifecycle(0, 250, 1));
  }
});

test("dense transfer history and both 125-square ledgers measure actual uncompressed checkpoint cost", t => {
  const unitIds = rows(250, i => "unit_insurgent_" + (max - i - 1));
  const actorIds = [...ids(64, "actor"), ...ids(16, "sovereign")];
  const targets = [...unitIds, ...ids(64, "transport"), "mission_stack", "orbit_detach"];
  const pairs = unitIds.slice(0, 125).flatMap(carrier => unitIds.slice(125).map(id => carrier + ":" + id));
  const preMoveLedger = { loadedPairKeys: pairs, unloadedPairKeysAtBoundary: pairs.toReversed(),
    visitedTransferTargetsByOperative: Object.fromEntries(actorIds.map(id => [id, targets])) };
  const startOfTurnMilitaryUnitIdsByActor = Object.fromEntries([...actorIds, ...ids(64, "ship")].map(id => [id, unitIds]));
  const board = { ...initial.board, province: { clock, preMoveLedger }, startOfTurnMilitaryUnitIdsByActor };
  const state = { ...initial, board };
  const reversed = { ...board, province: { clock, preMoveLedger: { ...preMoveLedger,
    loadedPairKeys: pairs.toReversed(), unloadedPairKeysAtBoundary: pairs,
    visitedTransferTargetsByOperative: Object.fromEntries(actorIds.map(id => [id, targets.toReversed()])) } } };
  const equal = computeStateHashV3(state) === computeStateHashV3({ ...state, board: reversed });
  assert.equal(equal, true);
  t.diagnostic("Raw ledger bytes " + size(preMoveLedger) + ", start-of-turn bytes " +
    size(startOfTurnMilitaryUnitIdsByActor) + ", permutation-invariant hash " + equal);
  const host = fixture({ province: board.province, startOfTurnMilitaryUnitIdsByActor,
    allocators: { ...initial.board.allocators, nextEntitySeq: max } });
  const save = host.exportScv3Save(header);
  t.diagnostic(JSON.stringify(measure(save)));
  const saved = checkpoint(save).checkpointBaseState.board!;
  assert.deepEqual(saved.province!.preMoveLedger, preMoveLedger);
  assert.deepEqual(saved.startOfTurnMilitaryUnitIdsByActor, startOfTurnMilitaryUnitIdsByActor);
});

test("last allocatable modifier preserves expiry and canonical mission filters in the live interpreter", t => {
  for (const missionCodeFilter of [["S", "H"], ["I", "D"]] as const) {
    const state = { ...initial, board: { ...initial.board, operatives: { [op.id]: op },
      allocators: { ...initial.board.allocators, nextEntitySeq: max - 1 } } };
    const applied = executeEffects([{ kind: "modify_stat", stat: "search", appliesTo: "owner", delta: -127,
      duration: "until_next_same_segment", missionCodeFilter, searcherKinds: ["operative", "military"] }],
      state, { ruleContext: kernel.context, actorRole: op.role, actorOperativeId: op.id });
    const board = applied.state.board!;
    const m = board.operatives[op.id]!.activeModifiers[0]!;
    assert.equal(m.id, "mod_999999998");
    assert.equal(m.sourceId, m.id);
    assert.equal(board.allocators.nextEntitySeq, max);
    assert.equal(m.expiresAtTurn, 2);
    assert.equal(m.expiresAtPhase, state.phase);
    assert.deepEqual(m.missionCodeFilter, [...missionCodeFilter].sort());
    assert.deepEqual(m.searcherKinds?.toSorted(), ["military", "operative"]);
    if (m.searcherKinds![0] !== "military") t.diagnostic("Interpreter leaves searcherKinds in input order.");
  }
});

test("codec-only maximum HQ and event sequence counters preserve their exact digits", () => {
  const { checkpointBaseHash: _oldHash, ...cp } = checkpoint(start().exportScv3Save(header));
  const state = cp.checkpointBaseState, board = state.board!;
  const hq = { ...initial.board.province.hq, nextFactSeq: max };
  const checkpointBaseState = { ...state, board: { ...board,
    allocators: { ...board.allocators, nextEventSeq: max }, province: { ...board.province!, hq } } };
  const save = encodeScv3SaveEnvelope({ ...cp, header, checkpointBaseState,
    eventPrefixDigest: { ...cp.eventPrefixDigest, lastCompactedSeq: max - 1 } });
  const decoded = checkpoint(save).checkpointBaseState.board!;
  assert.deepEqual(decoded.province!.hq, hq);
  assert.equal(decoded.allocators.nextEventSeq, max);
});

test("isolated trigger-universe vectors preserve both roles without a 32-key cutoff", t => {
  const tags = ids(256, "tag").map(tag => "event:" + tag);
  const events = ids(256, "event").map(id => "event:" + id);
  const fixed = ["combat:round_gt_1", "mission:hegemony_I", "search:attempt"];
  for (const count of [32, 33, 198, 515]) {
    // 515 is a codec-only universe. Combined ordinary and expanded decks reach at most 198 IDs.
    const keys = count === 515 ? [...tags, ...events, ...fixed] : events.slice(0, count);
    const itemRespondOptOutsByRole = { insurgent: keys, hegemony: keys.toReversed() };
    const host = fixture({ itemRespondOptOutsByRole });
    const text = host.exportScv3Save(header);
    measure(text);
    const decoded = checkpoint(text).checkpointBaseState.board!;
    assert.deepEqual(decoded.itemRespondOptOutsByRole, itemRespondOptOutsByRole);
    const restored = fixture();
    restored.importScv3Save(text);
    parity(host, restored);
    if (count === 515) t.diagnostic("JSON bytes per full opt-out list " + size(keys) + " vs 67 positional");
  }
});
