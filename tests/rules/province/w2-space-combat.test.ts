import assert from "node:assert/strict";
import { test } from "node:test";
import { EphemeralHandleTable, resolveAliasedActionFields } from "../../../engine/core/ephemeral-handles.js";
import { createRngForTier, rollDieRouted } from "../../../engine/core/rng-adapter.js";
import type { GameState } from "../../../engine/core/state.js";
import type { Role } from "../../../engine/core/ids.js";
import type { FrameStepInput, HandlerServices } from "../../../engine/rules/contracts.js";
import { MILITARY_CRT_COLUMNS } from "../../../engine/rules/tables/military-crt.js";
import { classifyOrbitalLanding } from "../../../engine/rules/province/landings.js";
import {
  handleProvinceOrbitalInterceptFrame, handleProvinceSpaceCombatFrame, type SpaceCombatResolution,
} from "../../../engine/rules/province/space-combat.js";

type Ship = [id: string, strength: number, locked?: boolean, specialist?: boolean];
const planetId = "planet";
const A = "insurgent", D = "hegemony";
const roleOf = (id: string) => id.startsWith("a") ? A : D;
interface Options {
  unified?: boolean;
  scale?: boolean;
  stationary?: boolean;
  persist?: boolean;
  level?: number;
  down?: boolean;
  uncontrolled?: boolean;
  losses?: string;
  leaders?: Record<string, number>;
  royal?: string;
}

function fixture(ships: Ship[], options: Options = {}) {
  const locked = (role: Role) => ships.filter(([id,, lock]) => roleOf(id) === role && lock).map(([id]) => id);
  const committedByRole = { insurgent: locked(A), hegemony: locked(D) };
  const stack = ships.some(s => s[2]) ? { committedByRole, attackerRole: D } : null;
  const units = ships.map(([id, spaceCombat, intercepted, specialist], creationOrdinal) => ({
    id, templateId: id, creationOrdinal, role: roleOf(id), status: "in_orbit", planetId, revealed: false,
    orbitalStackKind: intercepted ? "interception" : "unintercepted",
    spaceCombat, mobile: true, canInterceptInOrbit: true, environCombat: 1,
    unitClass: specialist ? "specialist_ambush" : "space",
  }));
  const characters = Object.entries(options.leaders ?? {}).map(([host, spaceLeadership]) => ({
    id: host + "_leader", role: roleOf(host), spaceLeadership, currentMilitaryUnitId: host,
    lane: "military_stack", planetId, activeModifiers: [], actedThisTurn: false,
    royalHomePlanetIds: options.royal === host ? [planetId] : [],
  }));
  const militaryCrt = Object.fromEntries(MILITARY_CRT_COLUMNS.flatMap(key =>
    [1, 2, 3, 4, 5, 6].map(die => [key + ":" + die, options.losses ?? "0/0"])));
  const services = { context: {
    campaign: { units, characters, galaxy: { systems: [{ id: "system", planets: [{ id: planetId }] }] } },
    ruleset: { config: {
      allowStationaryOrbitalInterception: options.stationary, corrections: {}, tableOverrides: { militaryCrt },
      variantFlags: { largeBattleCasualtyScaling: options.scale, persistInspectedMobileVisibility: options.persist,
        unifiedOrbitalBattlesAndPdbParticipation: options.unified },
    } },
  } } as unknown as HandlerServices;
  const state = { rng: createRngForTier("province", 93), board: {
    allocators: { nextPromptSeq: 1, nextGrantSeq: 1, nextEntitySeq: 1 },
    planets: { planet: { id: planetId, environIds: ["surface"], pdbLevel: options.level ?? 0,
      pdbStatus: options.down ? "down" : "up", controlState: options.uncontrolled ? "rebellion" : "hegemony_controlled" } },
    units: Object.fromEntries(units.map(u => [u.id, u])), operatives: Object.fromEntries(characters.map(c => [c.id, c])),
    transports: {}, missionGroups: {}, possessions: {},
    province: { clock: { activeRole: A, phase: "space_combat" }, orbits: { planet: { interceptionStack: stack } } },
  } } as unknown as GameState;
  return { state, services };
}

type Run = ReturnType<typeof fixture>;
type Output = ReturnType<typeof handleProvinceSpaceCombatFrame>;
function run({ services, state }: Run, input: FrameStepInput = { kind: "enter" },
  frame: { kind: "province_space_combat" | "province_orbital_intercept"; frameId: string;
    enteringStackId?: string; enteringUnitIds?: string[]; planetId?: string } =
    { kind: "province_space_combat", frameId: "frame_1" }): Output {
  for (let i = 0; i < 40; i++) {
    const result = frame.kind === "province_space_combat"
      ? handleProvinceSpaceCombatFrame(state, { ...frame, kind: frame.kind }, services, input)
      : handleProvinceOrbitalInterceptFrame(state, { ...frame, kind: frame.kind }, services, input);
    if (result.step.kind !== "continue") return result;
    assert.ok(result.step.frame.kind === "province_space_combat" || result.step.frame.kind === "province_orbital_intercept");
    state = result.state;
    frame = JSON.parse(JSON.stringify(result.step.frame));
    input = { kind: "enter" };
  }
  throw new Error("Frame failed to advance");
}

function single(out: Output) {
  assert.ok(out.step.kind === "await" && out.step.decision.mode === "single");
  return out.step.decision.prompt;
}
function answer(f: Run, out: Output, payload: Record<string, unknown> = {}) {
  const { role, kind, context } = single(out);
  assert.ok(out.step.kind === "await" && (out.step.frame.kind === "province_space_combat" ||
    out.step.frame.kind === "province_orbital_intercept"));
  return run({ ...f, state: out.state }, { kind: "action", role, action: { kind, payload: { ...context, ...payload } } },
    out.step.frame);
}
function resolution(out: Output) {
  assert.ok(out.step.kind === "await" && out.step.decision.mode === "simultaneous");
  assert.equal(out.step.decision.prompts.length, 2);
  return (out.step.frame as unknown as { resolution: SpaceCombatResolution }).resolution;
}
function allocate(f: Run, out: Output, insurgent: string[] = [], hegemony: string[] = []) {
  assert.ok(out.step.kind === "await" && out.step.decision.mode === "simultaneous" &&
    out.step.frame.kind === "province_space_combat");
  const source = out.step.decision.prompts[0]!.context["lossSource"];
  const action = (selectedUnitIds: string[]) => ({ kind: "space.allocateLosses" as const, payload: { source, selectedUnitIds } });
  return run({ ...f, state: out.state }, { kind: "simultaneous", actions: {
    insurgent: action(insurgent), hegemony: action(hegemony),
  } }, out.step.frame);
}
const pass = { pass: true };

test("stationary interception authenticates the scope, commits all escorts and follows hosts", () => {
  const f = fixture([["a", 1], ["d", 2], ["ds", 1, false, true]], { stationary: true, leaders: { d: 2 } });
  const board = f.state.board!;
  f.state = { ...f.state, board: { ...board, transports: {
    t: { id: "t", currentMilitaryUnitId: "d", planetId, zone: "in_orbit", role: D,
      ownerOperativeId: null, environId: null, damaged: false, movedThisSegment: false },
  }, units: { ...board.units, c: { ...board.units["d"]!, id: "c", status: "loaded_cargo", carrierUnitId: "d" } } } };
  const frame = { kind: "province_orbital_intercept" as const, frameId: "frame_2" };
  const offer = run(f, undefined, frame);
  const prompt = single(offer);
  assert.equal(prompt.kind, "space.interceptStationary");
  assert.deepEqual(prompt.context["eligibleUnitIds"], ["d", "ds"]);
  const raw = prompt.context["targetStackId"] as string;
  const table = new EphemeralHandleTable(D);
  const alias = table.toAlias("scope", raw);
  assert.equal(alias, "vh_t_1");
  const resolve = (targetStackId: string) => resolveAliasedActionFields(table, { targetStackId },
    [{ path: "targetStackId", expectedKinds: ["scope"] }]);
  assert.equal(resolve(raw).ok, false);
  const resolved = resolve(alias);
  assert.ok(resolved.ok);
  assert.equal(answer(f, offer, { interceptorUnitIds: ["d"] }).step.kind, "fault");
  const done = answer(f, offer, { ...resolved.canonicalAction, interceptorUnitIds: ["d", "ds"] });
  assert.equal(done.step.kind, "complete");
  const result = done.state.board!;
  for (const actor of [...Object.values(result.units), result.operatives["d_leader"]!, result.transports["t"]!])
    assert.equal(actor.orbitalStackKind, "interception");
  assert.equal(board.units["d"]!.orbitalStackKind, "unintercepted");
  assert.equal(run(fixture([["a", 1], ["d", 1]]), undefined, frame).step.kind, "complete");
});

test("entry interception targets only the crossing units and does not draw reserves", () => {
  const f = fixture([["a", 1], ["ar", 2], ["d", 1]]);
  const offer = run(f, undefined, { kind: "province_orbital_intercept", frameId: "frame_1", planetId,
    enteringUnitIds: ["a"], enteringStackId: "entering_stack_1" });
  assert.equal(single(offer).kind, "space.interceptEntryExit");
  const done = answer(f, offer, { interceptorUnitIds: ["d"] });
  assert.equal(done.state.board!.units["ar"]!.orbitalStackKind, "unintercepted");
  assert.equal(done.state.board!.units["a"]!.orbitalStackKind, "interception");
  assert.deepEqual((done.state.board!.province as unknown as Record<string, unknown>)["interceptionConsumedUnitIdsThisTurn"], ["d"]);
});

test("baseline isolates interception, releases survivors on wipeout, then gates PDB after open combat", () => {
  const f = fixture([["a", 2, true], ["d", 1, true], ["dr", 2]], { losses: "1/0", level: 2 });
  const start = run(f);
  assert.equal(single(start).role, D);
  assert.equal(answer(f, start, pass).step.kind, "fault");
  const losses = answer(f, start);
  assert.equal(resolution(losses).profile.attackerStrength, 1);
  assert.equal(resolution(losses).profile.totalShift, 0);
  assert.equal(allocate(f, losses).step.kind, "fault");
  const open = allocate(f, losses, [], ["d"]);
  assert.equal(single(open).context["targetKind"], "open_fleet");
  assert.equal(open.state.board!.units["a"]!.orbitalStackKind, "unintercepted");
  const posture = answer(f, open);
  assert.deepEqual(posture.state.board!.province!.openFleetBattleFoughtPlanetIds, [planetId]);
  const fleet = answer(f, posture, { usePdbAid: true });
  assert.equal(resolution(fleet).profile.totalShift, -3);
  const done = allocate(f, fleet);
  assert.equal(done.step.kind, "complete");
  assert.deepEqual(done.state.board!.province!.openFleetBattleFoughtPlanetIds, []);
  const pdb = answer(f, answer(f, open, pass), pass);
  assert.equal(single(pdb).context["targetKind"], "pdb");
});

test("surviving interception stacks stay locked until compulsory reorganization, including pass", () => {
  const f = fixture([["a", 2, true], ["d", 1, true]]);
  const done = allocate(f, answer(f, run(f)));
  assert.equal(done.step.kind, "complete");
  assert.equal(done.state.board!.units["a"]!.orbitalStackKind, "interception");
  const ack = reorganization(f, done.state);
  assert.equal(single(ack).kind, "space.reorganizeOrbit");
  const merged = answer(f, ack, pass);
  assert.deepEqual(merged, answer(f, ack));
  assert.equal(merged.state.board!.units["d"]!.orbitalStackKind, "unintercepted");
});

function reorganization(f: Run, state: GameState, landing = false) {
  const board = state.board!, slice = board.province!;
  return run({ ...f, state: { ...state, board: { ...board, units: { ...board.units, ...(landing && {
    ground: { ...board.units["a"]!, id: "ground", status: "on_map" as const, environId: "surface" },
  }) }, province: { ...slice, clock: { ...slice.clock, phase: "orbit_reorganization" } } } } });
}

test("unified A includes reserves, selects the offensive side, releases both and closes the box", () => {
  for (const [ships, role] of [
    [[["a", 1, true], ["d", 2, true]], D],
    [[["a", 1, true], ["ar", 1], ["d", 2, true]], A],
    [[["a", 1, true, true], ["ar", 1, false, true], ["d", 2, true]], D],
    [[["a", 1, true], ["d", 1, true, true]], A],
  ] as [Ship[], Role][]) {
    const f = fixture(ships, { unified: true });
    const offer = run(f);
    assert.equal(single(offer).role, role);
    assert.equal(answer(f, offer, pass).step.kind, "fault");
    const loss = answer(f, offer);
    assert.equal(loss.state.revealGrants!.length, ships.length);
    const done = allocate(f, loss);
    assert.equal(done.step.kind, "complete");
    assert.ok(Object.values(done.state.board!.units).every(u => u.orbitalStackKind === "unintercepted"));
  }
  const neither = fixture([["a", 1, true, true], ["d", 1, true, true]], { unified: true });
  assert.equal(run(neither).step.kind, "complete");
});

test("unified B offers either side fleet combat, then PDB with defender-selected ships and leader", () => {
  const f = fixture([["a", 4], ["d", 2], ["dr", 1]], { unified: true, leaders: { d: 1, dr: 2 }, level: 1 });
  const first = run(f);
  assert.equal(single(first).role, A);
  const second = answer(f, first, pass);
  assert.equal(single(second).role, D);
  const fleet = answer(f, answer(f, second), { leaderId: null });
  assert.equal(resolution(fleet).profile.attackerStrength, 3);
  assert.equal(allocate(f, fleet).step.kind, "complete");
  const pdb = answer(f, second, pass);
  const posture = answer(f, pdb);
  assert.equal(single(posture).context["mode"], "fleet_aid_for_pdb");
  const leader = answer(f, posture, { aidingUnitIds: ["d"] });
  assert.deepEqual(single(leader).context["eligibleOperativeIds"], ["d_leader"]);
  const loss = answer(f, leader, { leaderId: "d_leader" });
  assert.equal(resolution(loss).profile.defenderStrength, 6);
  assert.equal(resolution(loss).profile.totalShift, -1);
  assert.equal(allocate(f, loss, [], ["d"]).step.kind, "fault");
  assert.equal(allocate(f, loss).step.kind, "complete");
});

test("VAR-EO-06 widens blockers only, excluding specialists and cargo", () => {
  const units = ["ordinary", "locked", "specialist", "cargo"].map((id, index) => ({
    id, role: D as Role, orbitalStackKind: index === 0 ? "unintercepted" : "interception",
    status: index === 3 ? "loaded_cargo" : "in_orbit",
    template: { unitClass: index === 2 ? "specialist_ambush" as const : "space" as const, mobile: true, environCombat: 1 },
  }));
  assert.equal(classifyOrbitalLanding(units, A).availableBlockers, 1);
  assert.equal(classifyOrbitalLanding(units, A, true).availableBlockers, 2);
});

test("live PDB damage B=0..8 clamps level, suppresses through Seg 6 and resolves both surface cases", () => {
  for (const down of [false, true]) for (const level of [0, 1, 2]) for (let b = 0; b <= 8; b++) {
    const f = fixture([["a", 5]], { down, level, losses: "0/" + b });
    const loss = answer(f, run(f));
    const profile = resolution(loss).profile;
    assert.equal(profile.defenderStrength, [1, 4, 8][level]);
    assert.equal(profile.totalShift, down ? 2 : 0);
    const done = allocate(f, loss);
    const planet = done.state.board!.planets[planetId]!;
    assert.equal(planet.pdbLevel, Math.max(0, level - Math.floor(Math.max(0, b - (down ? 0 : 2)) / 3)));
    assert.equal(planet.pdbStatus, down || b >= 2 ? "down" : "up");
    for (const landing of [false, true]) {
      const ack = reorganization(f, done.state, landing);
      const after = !down && b >= 2 ? answer(f, ack) : ack;
      assert.equal(after.step.kind, "complete");
      assert.equal(after.state.board!.planets[planetId]!.pdbStatus, down || (landing && b >= 2) ? "down" : "up");
    }
  }
  const f = fixture([["a", 5]], { uncontrolled: true });
  assert.equal(resolution(answer(f, run(f))).profile.totalShift, 2);
});

test("PDB aid and assault shifts combine before clamping, with two independently routed combat dice", () => {
  const f = fixture([["a", 4, true], ["ar", 4], ["d", 2, true]], { level: 1, unified: true });
  const posture = answer(f, run(f));
  assert.equal(single(posture).role, D);
  const assault = answer(f, posture, { usePdbAid: true });
  assert.equal(single(assault).kind, "landing.determinedAssault");
  const loss = answer(f, assault, { declare: true });
  const r = resolution(loss);
  assert.equal(r.profile.finalColumnIndex, 5);
  const route = { legacyStream: "dice", v3Domain: "combat" } as const;
  const one = rollDieRouted(f.state.rng, 6, route), two = rollDieRouted(one.next, 6, route);
  assert.deepEqual([r.attackerDie, r.defenderDie, loss.state.rng], [one.value, two.value, two.next]);
});

test("VAR-EO-02 scales both losses exactly at 20 and 40, multiplied by Determined Assault", () => {
  for (const total of [19, 20, 39, 40]) for (const declare of [true, false]) {
    const f = fixture([["a", 9], ["d", total - 9]], { scale: true, losses: "1/2" });
    const offer = answer(f, run(f));
    assert.equal(single(offer).role, A);
    const r = resolution(answer(f, offer, { declare }));
    const scale = (total >= 40 ? 3 : total >= 20 ? 2 : 1) * (declare ? 2 : 1);
    assert.equal(r.profile.totalShift, declare ? -2 : 0);
    assert.deepEqual([r.attackerLossBudget, r.defenderLossBudget], [scale, 2 * scale]);
  }
});

test("live exact strengths and leadership retain single-point differences past safe integer totals", () => {
  const m = Number.MAX_SAFE_INTEGER;
  const f = fixture([["a", m], ["ab", 1], ["d", m], ["db", 2]]);
  assert.equal(resolution(answer(f, run(f))).profile.baseColumnIndex, 4);
  const g = fixture([["a", 2], ["d", 2]], { leaders: { a: m + 1, d: m + 1 }, royal: "a" });
  const attack = answer(g, run(g));
  const defense = answer(g, attack, { leaderId: "a_leader" });
  const loss = answer(g, defense, { leaderId: "d_leader" });
  assert.equal(resolution(loss).profile.finalColumnIndex, 6);
  assert.equal(loss.state.board!.operatives["a_leader"]!.actedThisTurn, true);
  assert.equal(loss.state.board!.operatives["d_leader"]!.actedThisTurn, false);
});

test("simultaneous allocation expires only this battle's grants and preserves VAR-OB-01 visibility", () => {
  for (const persist of [false, true]) {
    const f = fixture([["a", 2], ["d", 2]], { persist });
    const prior = { id: "grant_0", targetEntityId: "a", viewerRole: D as Role,
      expiry: { kind: "end_of_combat" as const, combatId: "battle_0" } };
    f.state = { ...f.state, revealGrants: [prior] };
    const loss = answer(f, run(f));
    assert.deepEqual(loss.state.revealGrants!.slice(1).map(g => g.expiry),
      Array(2).fill({ kind: "end_of_combat", combatId: "battle_1" }));
    assert.equal(loss.state.board!.units["a"]!.revealed, false);
    const invalid = allocate(f, loss, ["a"]);
    assert.equal(invalid.step.kind, "fault");
    assert.deepEqual(invalid.state, loss.state);
    const done = allocate(f, loss);
    assert.equal(done.state.board!.units["a"]!.revealed, false);
    assert.deepEqual(done.state.revealGrants!.filter(g => g.expiry.kind !== "permanent"), [prior]);
    assert.equal(done.state.revealGrants!.length, persist ? 3 : 1);
  }
});

test("resolved variants override explicit settings and a surviving host takes over after a carrier loss", () => {
  const f = fixture([["a", 1, true], ["ar", 10], ["d", 9, true]], { leaders: { a: 1 }, losses: "1/0" });
  const board = f.state.board!;
  f.state = { ...f.state, board: { ...board, units: { ...board.units,
    cargo: { ...board.units["a"]!, id: "cargo", status: "loaded_cargo", carrierUnitId: "a" },
  } } };
  const context = f.services.context;
  f.services = { ...f.services, context: { ...context, ruleset: { ...context.ruleset,
    variants: { flags: { unifiedOrbitalBattlesAndPdbParticipation: true, largeBattleCasualtyScaling: true } } as unknown as NonNullable<typeof context.ruleset.variants>,
  } } };
  const start = run(f);
  assert.equal(single(start).role, A);
  const loss = answer(f, answer(f, start), { leaderId: null });
  assert.equal(resolution(loss).attackerLossBudget, 2);
  const done = allocate(f, loss, ["a"]);
  assert.equal(done.state.board!.units["cargo"]!.status, "eliminated");
  assert.equal(done.state.board!.operatives["a_leader"]!.currentMilitaryUnitId, "ar");
  assert.equal(done.state.board!.operatives["a_leader"]!.orbitalStackKind, "unintercepted");
});
