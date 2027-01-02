import type { PublicCatalog } from "../../core/catalog.js";
import type { EnvironType, Role } from "../../core/ids.js";
import type { ObservedMilitaryEntryV2, ObservedStateV2 } from "../../core/observation.js";
import {
  resolveEffectiveProvincePoolLimit, resolveEffectiveUnitTemplate, unitCanOccupySurface,
  templateSupportsEnvironType, type EffectiveUnitTemplate as Template,
} from "../../core/unit-resolve.js";
import { canPurchaseProvinceTemplateCount } from "../queries/economy.js";
import type { BeliefParticle } from "./types.js";

type Counts = Record<string, number>;
type Catalog = PublicCatalog & {
  readonly startingForcePoints?: Partial<Record<Role, number>>;
  readonly eventGrantedTemplateIds?: readonly string[];
};
type View = ObservedStateV2 & {
  readonly currentTurnAccrualByRole?: Partial<Record<Role, number>>;
  readonly publicTurnAccrualHistoryByRole?: Partial<Record<Role, Readonly<Counts>>>;
};
type Policy = NonNullable<Catalog["ruleset"]["corrections"]["cargoCapacityPolicy"]>;
export interface ProvinceSolveOptions {
  readonly strictLaunch?: boolean;
  readonly maxSearchNodes?: number;
}
export type ProvinceStackResult = {
  ok: true;
  assignmentsByStackKey: Record<string, string[]>;
  remainingPhysicalPool: Counts;
  actualMaxFlowRuns: number;
} | { ok: false; code: "INFEASIBLE_OBSERVATION" | "FP_SEARCH_EXHAUSTED"; reason: string };

const MAX_AFF_FB_NODES = 4096;
const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const ordinary = (t: Template) => t.unitClass !== "specialist_ambush";
const ship = (t: Template) => ordinary(t) && t.mobile && t.spaceCapable && t.spaceCombat > 0;
const ground = (t: Template) => ordinary(t) && !t.mobile && !t.spaceCapable &&
  t.environCombat === 1 && t.spaceCombat === 0;
function capacity(t: Template, policy: Policy) {
  return t.mobile && ordinary(t) && t.environCombat > 0
    ? policy === "template_capacity" ? t.transportCapacity ?? 0 : 1 : 0;
}

export function resolveRecurringTurnFpAndRoutes(role: Role, turn: number, catalog: Catalog, obs?: View) {
  const schedule = catalog.provinceSetup?.recurringFpSchedule;
  const open = (fp: number) => ({ fp, hasEntryRoute: true, burstFloor: 0, burstBlocked: false });
  if (!schedule) return open(Infinity);
  if (schedule.mode === "controlled_planet_fp_sum") {
    if (turn === 1 && schedule.turn1Zero) return open(0);
    const economy = obs?.economy as (View["economy"] & Pick<View, "currentTurnAccrualByRole">) | undefined;
    const known = obs?.publicTurnAccrualHistoryByRole?.[role]?.[turn]
      ?? (obs?.turn === turn ? obs.currentTurnAccrualByRole?.[role] ?? economy?.currentTurnAccrualByRole?.[role] : undefined);
    // Earlier control is unknown. Use a public upper bound, never today's ownership.
    const controlled = obs?.turn === turn ? new Set(obs.planets
      .filter(p => p.controlState === role + "_controlled").map(p => p.id)) : undefined;
    const total = known ?? sum(catalog.systems.flatMap(s => s.planets.map(p =>
      !controlled || controlled.has(p.id) ? p.forcePointValue ?? 0 : 0)));
    return open(Math.min(schedule.cap ?? Infinity, total));
  }
  if (role === "hegemony") {
    const h = schedule.hegemony;
    return open(h.overridesByTurn?.[turn] ?? (turn === 1 ? h.turn1 : h.perTurnAfterTurn1));
  }
  const i = schedule.insurgent;
  const burst = i.burstTurn?.turn === turn ? i.burstTurn : undefined;
  const routes = burst?.allowedEntrySystemIds ?? i.allowedEntrySystemIds;
  const fp = i.overridesByTurn?.[turn] ?? burst?.fp ?? (turn === 1 ? i.turn1 :
    i.burstTurn ? turn < i.burstTurn.turn ? i.preBurstPerTurn ?? 0 :
      i.perTurnAfterBurst ?? i.perTurnAfterTurn1 ?? 0 : i.perTurnAfterTurn1 ?? 0);
  const burstFloor = burst ? burst.entryGroupCount * burst.minFpPerGroup : 0;
  const hasEntryRoute = routes.length > 0 &&
    (!burst?.requireDistinctRoutes || new Set(routes).size >= burst.entryGroupCount);
  const burstBlocked = !!burst && (!hasEntryRoute || fp < burstFloor);
  return { fp: hasEntryRoute && !burstBlocked ? fp : 0, hasEntryRoute, burstFloor, burstBlocked };
}

interface Meter { runs: number; left: number }
interface Edge { to: number; cap: number; cost: number; reverse: Edge }
class Network {
  private graph: Edge[][] = [];
  node() { return this.graph.push([]) - 1; }
  edge(from: number, to: number, cap: number, cost = 0) {
    const forward = { to, cap, cost } as Edge;
    const reverse = { to: from, cap: 0, cost: -cost, reverse: forward };
    forward.reverse = reverse;
    this.graph[from]!.push(forward);
    this.graph[to]!.push(reverse);
    return forward;
  }
  maxFlow(source: number, sink: number, meter: Meter) {
    meter.runs++;
    let total = 0;
    const level = new Int32Array(this.graph.length);
    const next = new Int32Array(this.graph.length);
    const send = (u: number, limit: number): number => {
      if (u === sink) return limit;
      const edges = this.graph[u]!;
      while (next[u]! < edges.length) {
        const e = edges[next[u]!]!;
        if (e.cap && level[e.to] === level[u]! + 1) {
          const n = send(e.to, Math.min(limit, e.cap));
          if (n) { e.cap -= n; e.reverse.cap += n; return n; }
        }
        next[u]!++;
      }
      return 0;
    };
    for (;;) {
      level.fill(-1);
      level[source] = 0;
      const queue = [source];
      for (const u of queue) for (const e of this.graph[u]!) {
        if (e.cap && level[e.to] === -1) {
          level[e.to] = level[u]! + 1;
          queue.push(e.to);
        }
      }
      if (level[sink] === -1) return total;
      next.fill(0);
      let n;
      while ((n = send(source, Infinity))) total += n;
    }
  }

  // Successive shortest residual paths. Reverse arcs can undo earlier affinity choices.
  solveTemplateAffinityMCMF(source: number, sink: number, meter: Meter) {
    meter.runs++;
    let flow = 0, cost = 0;
    for (;;) {
      const d = this.graph.map(() => Infinity);
      const prev: Edge[] = [];
      const queue = [source];
      d[source] = 0;
      for (const u of queue) for (const e of this.graph[u]!) {
        if (e.cap && d[u]! + e.cost < d[e.to]!) {
          d[e.to] = d[u]! + e.cost;
          prev[e.to] = e;
          queue.push(e.to);
        }
      }
      if (!prev[sink]) return { flow, cost };
      let n = Infinity;
      for (let v = sink; v !== source; v = prev[v]!.reverse.to) n = Math.min(n, prev[v]!.cap);
      for (let v = sink; v !== source; v = prev[v]!.reverse.to) {
        prev[v]!.cap -= n;
        prev[v]!.reverse.cap += n;
      }
      cost += n * d[sink]!;
      flow += n;
    }
  }
}

type Window = { turn: number; fp: number; source: "setup_fp" | "turn_fp" | "off_map_fp" };
function windows(obs: View, catalog: Catalog, role: Role) {
  const result: Window[] = [];
  const setup = obs.phase.startsWith("setup");
  if (!setup || role === "hegemony" || obs.activeTurnRole === role) {
    result.push({ turn: 0, fp: catalog.startingForcePoints?.[role] ?? Infinity, source: "setup_fp" });
  }
  if (setup) return result;
  const before = role === "hegemony" ? obs.activeTurnRole === "insurgent" && obs.turnSlot !== 2 :
    obs.activeTurnRole === "insurgent" && ["active_healing", "reinforcements_and_fp"].includes(obs.phase);
  for (let turn = 1; turn <= obs.turn - Number(before); turn++) {
    const w = resolveRecurringTurnFpAndRoutes(role, turn, catalog, obs);
    if (w.hasEntryRoute && !w.burstBlocked) {
      result.push({ turn, fp: w.fp, source: role === "hegemony" ? "turn_fp" : "off_map_fp" });
    }
  }
  return result;
}

interface Item { cost: number; bins: number[] }
class Exhausted extends Error {}
function visit(meter: Meter) {
  if (--meter.left < 0) throw new Exhausted("Affinity or FP search budget reached");
}
function pack(items: Item[], windows: Window[], meter: Meter) {
  if (items.some(i => !i.bins.length)) return false;
  const jobs = items.filter(i => i.cost && !i.bins.some(b => windows[b]!.fp === Infinity));
  jobs.sort((a, b) => a.bins.length - b.bins.length || b.cost - a.cost);
  const balance = windows.map(w => w.fp);
  const signatures = windows.map((_, b) => jobs.map(j => +j.bins.includes(b)).join(""));
  const seen = new Set<string>();
  function place(index: number): boolean {
    if (index === jobs.length) return true;
    const key = index + "/" + balance.join(",");
    if (seen.has(key)) return false;
    seen.add(key);
    visit(meter);
    const job = jobs[index]!;
    const tried = new Set<string>();
    for (const b of job.bins) {
      const sig = signatures[b] + "/" + balance[b];
      if (balance[b]! < job.cost || tried.has(sig)) continue;
      tried.add(sig);
      balance[b]! -= job.cost;
      if (place(index + 1)) return true;
      balance[b]! += job.cost;
    }
    return false;
  }
  return place(0);
}

class Invalid extends Error {}
function requireValid(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Invalid(reason);
}
interface Stack {
  key: string;
  handle: string;
  role: Role;
  count: number;
  surface: boolean;
  needsGround: boolean;
  needsSpace: boolean;
  room: number;
  cargo: number[];
  witness: boolean;
  interceptor: boolean;
  entry: boolean;
}
interface Known { affinity: EnvironType | undefined; entry: boolean }
type Revealed = Extract<ObservedMilitaryEntryV2, { kind: "revealed_unit" }>;

function collect(obs: View, catalog: Catalog, templates: Map<string, Template>, policy: Policy) {
  const stacks: Stack[] = [];
  const known = new Map<string, Known[]>();
  const seen = new Set<string>();
  const handles = new Set<string>();
  const environments = new Map(catalog.systems.flatMap(s => s.planets.flatMap(p =>
    p.environs.map(e => [e.id, e] as const))));
  function record(id: string, tpl: string, role: Role, affinity?: EnvironType, entry = false) {
    const t = templates.get(tpl);
    requireValid(t?.role === role && !seen.has(id), "Invalid or repeated revealed unit");
    seen.add(id);
    const list = known.get(tpl) ?? [];
    list.push({ affinity, entry });
    known.set(tpl, list);
    return t;
  }
  function location(kind: string, id: string, entries: readonly ObservedMilitaryEntryV2[],
    interceptor = false, entry = false) {
    const surface = kind === "environ";
    const env = surface ? environments.get(id) : undefined;
    requireValid(!surface || env, "Surface location missing from public catalog");
    const visible = entries.filter((u): u is Revealed => u.kind === "revealed_unit");
    const loaded = new Map(visible.filter(u => u.status === "loaded_cargo").map(u => [u.unitId, u]));
    function claim(ids: readonly string[], role: Role) {
      for (const cargoId of ids) {
        const u = loaded.get(cargoId);
        requireValid(u?.role === role && ground(templates.get(u.templateId)!), "Invalid cargo claim");
        loaded.delete(cargoId);
      }
    }
    for (const u of visible) {
      const t = record(u.unitId, u.templateId, u.role, u.environAffinity, entry);
      if (u.loadedGroundUnitIds?.length) {
        requireValid(u.status !== "loaded_cargo" && capacity(t, policy) >= u.loadedGroundUnitIds.length,
          "Revealed carrier overloaded");
        claim(u.loadedGroundUnitIds, u.role);
      }
    }
    for (const s of entries) {
      if (s.kind !== "concealed_stack") continue;
      const cargo = (s.cargoGroups ?? []).map(g => {
        requireValid(g.carrierHandle && !handles.has(g.carrierHandle) && g.cargoUnitIds.length,
          "Invalid carrier group");
        handles.add(g.carrierHandle);
        claim(g.cargoUnitIds, s.role);
        return g.cargoUnitIds.length;
      });
      requireValid(Number.isSafeInteger(s.count) && s.count >= cargo.length, "Invalid stack size");
      const own = visible.filter(u => u.role === s.role);
      const hosts = own.filter(u => u.status !== "loaded_cargo").map(u => templates.get(u.templateId)!);
      // Every cargo id has a revealed record. Group membership never adds another counter.
      const room = (env?.size ?? Infinity) - own.filter(u => ordinary(templates.get(u.templateId)!)).length;
      const key = surface ? id + "::" + s.role : kind + ":" + id + ":" + s.role;
      requireValid(!stacks.some(stack => stack.key === key), "Duplicate stack");
      const fromGround = kind === "transit" && obs.transit?.origin?.kind === "environ";
      const toGround = kind === "transit" && obs.transit?.destination?.kind === "environ";
      stacks.push({ role: s.role, key, handle: s.handle, count: s.count, surface, room,
        needsGround: surface || fromGround || toGround, needsSpace: !surface && !(fromGround && toGround),
        cargo, entry,
        interceptor: interceptor && !hosts.some(t => ship(t) && t.canInterceptInOrbit),
        witness: !!s.hasAttachedMilitaryUnits && !cargo.length &&
          !hosts.some(t => surface ? ordinary(t) && unitCanOccupySurface(t) : ship(t)) });
    }
    requireValid(!loaded.size, "Unclaimed loaded cargo");
  }
  for (const p of obs.planets) for (const e of p.environs) location("environ", e.id, e.military);
  for (const box of Object.values(obs.orbits ?? {})) {
    location("orbit", box.planetId, box.military);
    const i = box.interceptionStack;
    if (i?.unitCount) location("orbit_interception", box.planetId, [{
      kind: "concealed_stack", role: i.role, count: i.unitCount, handle: i.stackHandle ?? "",
      firstObservedSeq: obs.obsSeq, environId: box.planetId,
    }], !i.battleResolved);
  }
  for (const d of obs.driftStacks ?? []) location("drift", d.id, d.military);
  for (const u of obs.withheldUnits ?? []) record(u.unitId, u.templateId, u.role, u.environAffinity);
  const tr = obs.transit;
  if (tr?.moverRole) {
    const role = tr.moverRole;
    const entries: ObservedMilitaryEntryV2[] = [...tr.loadedCargoUnits ?? []];
    for (const u of tr.units ?? []) entries.push({ ...u, kind: "revealed_unit", role, unitId: u.id,
      environCombat: 0, mobile: true });
    const count = tr.cohortCount - (tr.units?.length ?? 0);
    requireValid(count >= 0, "Invalid transit count");
    if (count || tr.cargoGroups?.length || tr.hasEscorts) entries.push({ kind: "concealed_stack", role, count,
      handle: "", firstObservedSeq: obs.obsSeq, environId: tr.destinationEnvironId,
      cargoGroups: tr.cargoGroups ?? [], hasAttachedMilitaryUnits: !!tr.hasEscorts });
    location("transit", "__transit__", entries, false,
      tr.parentContinuationKind === "off_map_entry" || tr.origin?.kind === "off_map");
  }
  return { stacks, known };
}

type Tag = "elite" | "specialist_ambush" | "atrocity";
const tags: Tag[] = ["elite", "specialist_ambush", "atrocity"];
function purchaseTags(t: Template) {
  return tags.filter(g => g === t.unitClass || g === "atrocity" && t.atrocityCapabilities?.length);
}
interface Supply {
  t: Template;
  physical: number;
  min: number;
  free: number;
  paid: number;
  exempt: boolean;
  bins: number[];
  mask: Tag[];
  known: Known[];
  fixed: number;
  fixedAff: Map<EnvironType, number>;
}
function supplies(role: Role, obs: View, catalog: Catalog, templates: Map<string, Template>,
  known: Map<string, Known[]>, ws: Window[], strict: boolean) {
  const caps = catalog.specialPurchaseCapsByRole?.[role];
  const left = { elite: caps?.elite ?? Infinity, specialist_ambush: caps?.specialist_ambush ?? Infinity,
    atrocity: caps?.atrocity === undefined ? 0 : caps.atrocity ?? Infinity };
  const rows: Supply[] = [];
  const setup = obs.phase === "setup" || obs.phase === "setup_purchase_deploy" &&
    (role === "insurgent" || obs.activeTurnRole === role);
  const pending = role === "insurgent" && catalog.provinceSetup?.insurgentStartsOffMap &&
    obs.turn === 1 && obs.activeTurnRole === role &&
    ["active_healing", "reinforcements_and_fp", "interplanetary_movement"].includes(obs.phase);
  for (const t of templates.values()) {
    if (t.role !== role) continue;
    const limit = resolveEffectiveProvincePoolLimit(catalog, role, t.id);
    requireValid(limit === undefined ? !strict : Number.isSafeInteger(limit) && limit >= 0, "Invalid physical limit");
    const live = known.get(t.id) ?? [];
    const reserve = obs.viewerRole === role ? obs.ownerUnplacedOrOffMapFixedCounts?.[t.id] ?? 0 : 0;
    const lost = obs.publicEliminatedUnitCountsByTemplate?.[role][t.id] ?? 0;
    const delivered = obs.publicScheduledReinforcementsDeliveredByTemplate?.[role][t.id] ?? 0;
    const start = catalog.startingForceCountsByRole?.[role][t.id] ?? 0;
    const fixed = start + delivered - reserve;
    const physical = (limit ?? Infinity) - live.length - reserve;
    const exempt = !!catalog.eventGrantedTemplateIds?.includes(t.id) ||
      !!t.recruitmentSources?.some(s => s === "local_rebellion" || s === "uprising" || s === "sovereign_local");
    const mask = purchaseTags(t).filter(g => Number.isFinite(left[g]));
    const bins = ws.flatMap((w, b) => {
      if (role === "insurgent" && w.source === "setup_fp" && t.unitClass === "elite") return [];
      if (role === "insurgent" && (w.turn || catalog.provinceSetup?.insurgentStartsOffMap) &&
        (!(ship(t) || ground(t)) || !(templateSupportsEnvironType(t, "urban") ||
          templateSupportsEnvironType(t, "wild")))) return [];
      return canPurchaseProvinceTemplateCount({ template: t, role, source: w.source, count: 1,
        poolRemaining: limit ?? Infinity, balance: Number.isFinite(w.fp) ? w.fp : Number.MAX_SAFE_INTEGER,
        caps: caps ?? {} }) ? [b] : [];
    });
    const fixedAff = new Map<EnvironType, number>();
    const deliveredAff = obs.publicScheduledReinforcementsDeliveredByAffinity?.[role][t.id];
    const lostAff = obs.publicEliminatedUnitCountsByAffinity?.[role][t.id];
    for (const [map, count] of [[deliveredAff, delivered], [lostAff, lost]] as const) {
      if (map || strict && (t.purchasableEnvironTypes?.length ?? 0) > 1) {
        requireValid(sum(Object.values(map ?? {})) === count, "Inconsistent public affinity counts");
      }
    }
    for (const [map, sign] of [
      [catalog.startingForceAffinitiesByRole?.[role][t.id], 1],
      [deliveredAff, 1],
      [lostAff, -1],
      [obs.viewerRole === role ? obs.ownerUnplacedFixedAffinities?.[t.id] : undefined, -1],
    ] as const) for (const [key, n] of Object.entries(map ?? {})) {
      const a = key as EnvironType;
      fixedAff.set(a, Math.max(0, (fixedAff.get(a) ?? 0) + n * sign));
    }
    // A loss of a purchased terrain cannot extinguish a different fixed terrain.
    const unmatched = new Map(fixedAff);
    let anonymous = 0;
    for (const u of live) {
      if (!u.affinity) anonymous++;
      else unmatched.set(u.affinity, Math.max(0, (unmatched.get(u.affinity) ?? 0) - 1));
    }
    const free = Math.max(0, fixed - live.length - lost, sum([...unmatched.values()]) - anonymous);
    const min = Math.max(0, free - (setup || pending ? start : 0));
    const paid = exempt ? 0 : Math.max(0, live.length + lost + free - fixed);
    requireValid(physical >= free && fixed >= 0, "Physical pool overflow for " + t.id);
    requireValid(!paid || bins.length, "No open acquisition source for " + t.id);
    for (const g of mask) requireValid((left[g] -= paid) >= 0, "Public purchase cap exceeded");
    if (limit === 0) continue;
    rows.push({ t, physical, free, min,
      paid, bins, mask, exempt, known: live, fixed, fixedAff });
  }
  return { rows, left };
}

interface Lane {
  stack: Stack;
  slots: number[];
  load: number;
  kind: "cargo" | "ordinary" | "specialist" | "interceptor" | "flex";
}
type Picks = Map<Stack, Supply[]>;

function lanesFor(stacks: Stack[], rows: Supply[], pins: Picks, policy: Policy) {
  const lanes: Lane[] = [];
  for (const stack of stacks) {
    const selected = pins.get(stack)!;
    let slot = selected.length;
    const add = (kind: Lane["kind"], count: number, load = 0) => {
      if (count > 0) lanes.push({ stack, kind, load,
        slots: Array.from({ length: count }, () => slot++) });
    };
    const levels = [...new Set(rows.filter(r => accepts(r, stack, 0, policy))
      .map(r => capacity(r.t, policy)).filter(Boolean))].sort((a, b) => a - b);
    const groups = new Map<number, Lane>();
    for (; slot < stack.cargo.length; slot++) {
      const load = levels.find(n => n >= stack.cargo[slot]!);
      if (!load) return;
      const group = groups.get(load) ?? { stack, slots: [], kind: "cargo", load } as Lane;
      group.slots.push(slot);
      groups.set(load, group);
    }
    lanes.push(...groups.values());
    const room = stack.room - selected.filter(r => ordinary(r.t)).length -
      Math.max(0, stack.cargo.length - selected.length);
    if (room < 0) return;
    if (stack.interceptor && !selected.some(r => r.t.canInterceptInOrbit && ship(r.t))) {
      add("interceptor", 1);
    } else if (stack.witness && !selected.some(r => ordinary(r.t))) {
      // WitnessOrdSurface must consume a real surface slot before specialist overflow.
      if (room < 1) return;
      add("ordinary", 1);
    }
    if (stack.surface) add("specialist", stack.count - Math.max(selected.length, stack.cargo.length) - room);
    if (slot > stack.count) return;
    add("flex", stack.count - slot);
  }
  return lanes;
}
function accepts(row: Supply, stack: Stack, load: number, policy: Policy) {
  const t = row.t;
  if (stack.needsGround && !unitCanOccupySurface(t)) return false;
  if (stack.needsSpace && !(t.mobile && t.spaceCapable && (!ordinary(t) || t.spaceCombat > 0))) return false;
  if (!stack.surface && !t.mobile) return false;
  return capacity(t, policy) >= load;
}

interface Trial { flow: number; picks: Picks }
function solveConcave1D(lo: number, hi: number, demand: number, evaluate: (x: number) => Trial): Trial {
  // Each cut is affine in the split. Its pointwise minimum has nonincreasing differences.
  const cache = new Map<number, Trial>();
  const at = (x: number) => {
    if (!cache.has(x)) cache.set(x, evaluate(x));
    return cache.get(x)!;
  };
  while (lo < hi) {
    const m = Math.floor((lo + hi) / 2);
    const a = at(m);
    if (a.flow === demand) return a;
    if (a.flow < at(m + 1).flow) lo = m + 1;
    else hi = m;
  }
  return at(lo);
}

// Integer frontier for two overlapping masks. A relaxed rectangle gives both
// masks their upper endpoints and reserves only the lower endpoints from the third.
function solveExact2DIntBnB(a: number, b: number, budget: number, demand: number,
  evaluate: (x: number, y: number, rest: number) => Trial): Trial {
  function search(lo: number, hi: number): Trial {
    const bound = solveConcave1D(0, Math.min(b, budget - lo), demand,
      y => evaluate(hi, y, budget - lo - y));
    if (bound.flow < demand || lo === hi) return bound;
    const mid = Math.floor((lo + hi) / 2);
    const left = search(lo, mid);
    return left.flow === demand ? left : search(mid + 1, hi);
  }
  return search(0, Math.min(a, budget));
}

type Quotas = Map<string, number>;
function jointFlow(rows: Supply[], lanes: Lane[], pins: Picks, caps: Record<Tag, number>,
  limits: Quotas, policy: Policy, meter: Meter, hidden: boolean): Picks | undefined {
  const demand = sum(lanes.map(l => l.slots.length));
  const used = new Map<Supply, number>();
  for (const list of pins.values()) for (const r of list) used.set(r, (used.get(r) ?? 0) + 1);
  const left = { ...caps };
  const groups = new Map<string, number>();
  let minimum = 0;
  const supply = rows.map(r => {
    const n = used.get(r) ?? 0;
    const min = Math.max(0, r.min - n);
    const free = Math.max(0, r.free - n);
    const max = Math.min(r.physical, limits.get(r.t.id) ?? Infinity,
      r.bins.length || r.exempt ? Infinity : r.free, hidden && r.t.hiddenStrength !== true ? 0 : Infinity) - n;
    const mask = r.exempt ? "" : r.mask.join("+");
    if (!r.exempt) for (const g of r.mask) left[g] -= Math.max(0, n - r.free);
    minimum += min;
    const optional = Math.min(demand, Math.max(0, max - free));
    groups.set(mask, (groups.get(mask) ?? 0) + optional);
    return { r, min, free: Math.min(free, max) - min, optional, mask, max };
  });
  if (minimum > demand || supply.some(s => s.max < s.min || s.free < 0) || tags.some(g => left[g] < 0)) return;
  const run = (x: number, y: number, rest: number): Trial => {
    const net = new Network();
    const source = net.node(), opt = net.node(), sink = net.node();
    net.edge(source, opt, demand - minimum);
    const tagNodes = new Map<Tag, number>();
    for (const g of tags) {
      const node = net.node();
      tagNodes.set(g, node);
      net.edge(opt, node, Math.min(demand, g === "atrocity" ? rest : left[g]));
    }
    const masks = new Map<string, number>([["", opt]]);
    for (const [mask, total] of groups) {
      if (!mask) continue;
      const tag = mask.split("+")[0] as Tag;
      const node = net.node();
      masks.set(mask, node);
      net.edge(tagNodes.get(tag)!, node, !mask.includes("+") ? total :
        Math.min(total, tag === "elite" ? x : y));
    }
    const targets = lanes.map(l => {
      const node = net.node();
      net.edge(node, sink, l.slots.length);
      return { l, node, incoming: [] as { r: Supply; edge: Edge }[] };
    });
    for (const { r, min, free, optional, mask, max } of supply) {
      if (!max) continue;
      const node = net.node();
      net.edge(source, node, min);
      net.edge(opt, node, free);
      net.edge(masks.get(mask)!, node, optional);
      const entryLimit = limits.get("entry:" + r.t.id);
      const entryNode = entryLimit === undefined ? node : net.node();
      if (entryLimit !== undefined) net.edge(node, entryNode, entryLimit);
      for (const target of targets) {
        const { l } = target;
        if (!accepts(r, l.stack, l.load, policy) ||
          l.kind === "ordinary" && !ordinary(r.t) ||
          l.kind === "specialist" && ordinary(r.t) ||
          l.kind === "interceptor" && !(ship(r.t) && r.t.canInterceptInOrbit)) continue;
        target.incoming.push({ r, edge: net.edge(l.stack.entry ? entryNode : node, target.node, demand) });
      }
    }
    const flow = net.maxFlow(source, sink, meter);
    const picks: Picks = new Map();
    if (flow === demand) {
      for (const [s, list] of pins) picks.set(s, [...list]);
      for (const { l, incoming } of targets) {
        let index = 0;
        for (const { r, edge } of incoming) for (let i = 0; i < edge.reverse.cap; i++) {
          picks.get(l.stack)![l.slots[index++]!] = r;
        }
      }
    }
    return { flow, picks };
  };
  const a = groups.get("elite+atrocity") ?? 0;
  const b = groups.get("specialist_ambush+atrocity") ?? 0;
  const budget = Math.min(demand, left.atrocity);
  const result = !a && !b || budget === demand ? run(budget, budget, budget) :
    solveExact2DIntBnB(Math.min(a, b), Math.max(a, b), budget, demand,
      (x, y, rest) => a <= b ? run(x, y, rest) : run(y, x, rest));
  return result.flow === demand ? result.picks : undefined;
}

// Check lift for fixed starting ground counters before accepting a proposed world.
// Keep the two expiring budgets separate, even when the same ship can use either.
function affordableLift(obs: View, catalog: Catalog, rows: Supply[], policy: Policy, meter: Meter) {
  if (!catalog.provinceSetup?.insurgentStartsOffMap) return true;
  const starts = catalog.startingForceCountsByRole?.insurgent ?? {};
  let need = sum(rows.map(r => ground(r.t) ? starts[r.t.id] ?? 0 : 0));
  if (!need) return true;
  const first = resolveRecurringTurnFpAndRoutes("insurgent", 1, catalog, obs);
  const caps = catalog.specialPurchaseCapsByRole?.insurgent ?? {};
  const setup = catalog.startingForcePoints?.insurgent ?? Infinity;
  const offers = rows.flatMap(({ t, mask }) => {
    const lift = capacity(t, policy);
    if (!ship(t) || !lift || !(templateSupportsEnvironType(t, "urban") || templateSupportsEnvironType(t, "wild"))) return [];
    const due = sum((catalog.scheduledReinforcements ?? []).map(r => r.unitTemplateId === t.id &&
      r.trigger.kind === "on_turns" && r.trigger.turns.includes(1) ? r.count : 0));
    const pool = resolveEffectiveProvincePoolLimit(catalog, t.role, t.id) ?? Infinity;
    const fixed = Math.min(pool, (starts[t.id] ?? 0) + due);
    need -= fixed * lift;
    const can = (source: "setup_fp" | "off_map_fp") => canPurchaseProvinceTemplateCount({
      template: t, role: t.role, source, count: 1, poolRemaining: pool - fixed,
      balance: Number.MAX_SAFE_INTEGER, caps,
    });
    const a = t.unitClass !== "elite" && can("setup_fp") && t.forcePointCost <= setup;
    const b = first.hasEntryRoute && !first.burstBlocked && can("off_map_fp") && t.forcePointCost <= first.fp;
    return a || b ? [{ lift, mask, cost: t.forcePointCost, count: pool - fixed, a, b }] : [];
  });
  if (need <= 0) return true;
  const onlySetup = offers.every(o => o.a);
  if ((onlySetup && offers.every(o => !o.b) || offers.every(o => !o.a)) && offers.every(o => !o.mask.length)) {
    const dp = Array<number>(need + 1).fill(Infinity);
    dp[0] = 0;
    for (const o of offers) {
      let count = Math.min(o.count, need);
      for (let size = 1; count > 0; size *= 2) {
        const n = Math.min(size, count);
        count -= n;
        for (let v = need; v > 0; v--) {
          dp[v] = Math.min(dp[v]!, dp[Math.max(0, v - n * o.lift)]! + n * o.cost);
        }
      }
    }
    return Number.isFinite(dp[need]) && dp[need]! <= (onlySetup ? setup : first.fp);
  }
  const remaining = { elite: caps.elite ?? Infinity, specialist_ambush: caps.specialist_ambush ?? Infinity,
    atrocity: caps.atrocity ?? Infinity };
  const upper = offers.map(() => 0);
  for (let i = offers.length - 1; i >= 0; i--) upper[i] = (upper[i + 1] ?? 0) + offers[i]!.count * offers[i]!.lift;
  function buy(index: number, debt: number, a: number, b: number): boolean {
    if (debt <= 0) return true;
    if ((upper[index] ?? 0) < debt) return false;
    visit(meter);
    const o = offers[index]!;
    const max = Math.min(o.count, Math.ceil(debt / o.lift), ...o.mask.map(g => remaining[g]));
    for (let n = max; n >= 0; n--) {
      for (const g of o.mask) remaining[g] -= n;
      for (let x = o.a ? n : 0; x >= (o.b ? 0 : n); x--) {
        if (x * o.cost <= a && (n - x) * o.cost <= b &&
          buy(index + 1, debt - n * o.lift, a - x * o.cost, b - (n - x) * o.cost)) return true;
      }
      for (const g of o.mask) remaining[g] += n;
    }
    return false;
  }
  return buy(0, need, setup, first.fp);
}

// Match surviving fixed affinities to public identities and anonymous positions.
// An off-map position can take only a terrain supported by the entry route.
function affinitiesFit(r: Supply, units: Known[], meter: Meter) {
  if (!r.fixedAff.size) return true;
  const net = new Network();
  const src = net.node(), sink = net.node();
  const slots = units.map(u => {
    const node = net.node();
    net.edge(node, sink, 1);
    return { node, u };
  });
  let total = 0;
  for (const [a, n] of r.fixedAff) {
    const node = net.node();
    net.edge(src, node, n);
    total += n;
    for (const { node: target, u } of slots) {
      if ((!u.affinity || u.affinity === a) && (!u.entry || a === "urban" || a === "wild")) {
        net.edge(node, target, 1, u.affinity ? 0 : 1);
      }
    }
  }
  return net.solveTemplateAffinityMCMF(src, sink, meter).flow >= Math.min(total, units.length);
}

function complete(rows: Supply[], stacks: Stack[], caps: Record<Tag, number>, pins: Picks,
  policy: Policy, meter: Meter, hidden: boolean, ws: Window[], obs: View, catalog: Catalog) {
  const lanes = lanesFor(stacks, rows, pins, policy);
  if (!lanes) return;
  const seen = new Set<string>();
  function search(limits: Quotas): Picks | undefined {
    const key = rows.flatMap(r => [limits.get(r.t.id), limits.get("entry:" + r.t.id)]).join(",");
    if (seen.has(key)) return;
    seen.add(key);
    const picks = jointFlow(rows, lanes!, pins, caps, limits, policy, meter, hidden);
    if (!picks) return;
    const items: Item[] = [];
    const cuts: Quotas = new Map();
    const remaining = { ...caps };
    let valid = true;
    for (const r of rows) {
      const units = [...r.known];
      for (const [stack, list] of picks) for (const pick of list) {
        if (pick === r) units.push({ affinity: undefined, entry: stack.entry });
      }
      const n = units.length - r.known.length;
      const entryCount = units.filter(u => u.entry).length;
      const delivered = obs.publicScheduledReinforcementsDeliveredByTemplate?.[r.t.role][r.t.id] ?? 0;
      const entryFixed = obs.turn === 1 && catalog.provinceSetup?.insurgentStartsOffMap &&
        r.t.role === "insurgent" ? r.fixed : delivered;
      const current = Math.max(0, entryCount - entryFixed);
      const assignedEntry = entryCount - r.known.filter(u => u.entry).length;
      if (n - assignedEntry + Math.min(assignedEntry, entryFixed) < r.min) valid = false;
      const paid = Math.max(current, r.paid + (r.exempt ? 0 : Math.max(0, n - r.free)));
      for (const g of r.mask) if ((remaining[g] -= paid - r.paid) < 0) valid = false;
      if (!affinitiesFit(r, units, meter)) valid = false;
      for (let j = 0; j < paid; j++) {
        const bins = j < current ? r.bins.filter(b => ws[b]!.turn === obs.turn) : r.bins;
        items.push({ cost: r.t.forcePointCost, bins });
      }
      let freeEntry = assignedEntry;
      for (const [s, list] of pins) if (s.entry) freeEntry -= list.filter(p => p === r).length;
      if (freeEntry) cuts.set("entry:" + r.t.id, freeEntry - 1);
      if (n && (paid || r.fixedAff.size)) cuts.set(r.t.id, n - 1);
    }
    if (valid && pack(items, ws, meter)) return picks;
    // A cheaper multiset must reduce at least one currently charged count.
    for (const [id, bound] of cuts) {
      visit(meter);
      const result = search(new Map(limits).set(id, bound));
      if (result) return result;
    }
  }
  return search(new Map());
}

/**
 * Reconstruct one public-information world. Surface keys match BeliefParticle,
 * other keys are location-kind:location-id:role. Cargo slots follow the public
 * group order. The returned stock excludes living and still-reserved counters.
 */
export function solveProvinceStackFeasibility(
  obs: View, catalog: Catalog, pinnedByStack: BeliefParticle["concealedUnits"] = {},
  policy: Policy = catalog.ruleset.corrections.cargoCapacityPolicy ?? "one_non_mobile_per_mobile",
  options: ProvinceSolveOptions = {},
): ProvinceStackResult {
  const meter = { runs: 0, left: Math.min(MAX_AFF_FB_NODES, options.maxSearchNodes ?? MAX_AFF_FB_NODES) };
  const strict = options.strictLaunch ?? true;
  const assignmentsByStackKey: Record<string, string[]> = {};
  const remainingPhysicalPool: Counts = {};
  try {
    const templates = new Map(catalog.units.map(t => resolveEffectiveUnitTemplate(t, "province"))
      .filter(t => t.availableTiers.includes("province")).map(t => [t.id, t]));
    const { stacks, known } = collect(obs, catalog, templates, policy);
    // Validate both roles, including zero-limit templates, before any flow.
    const problems = (["insurgent", "hegemony"] as const).map(role => {
      const ws = windows(obs, catalog, role);
      return { role, ws, ...supplies(role, obs, catalog, templates, known, ws, strict) };
    });
    for (const { role, ws, rows, left } of problems) {
      if (role === "insurgent") requireValid(affordableLift(obs, catalog, rows, policy, meter),
        "Starting cargo exceeds affordable carrier lift");
      const group = stacks.filter(s => s.role === role);
      const hidden = role !== obs.viewerRole && (strict || rows.some(r => r.t.hiddenStrength === true));
      const pins: Picks = new Map(group.map(s => [s, []]));
      const solve = () => complete(rows, group, left, pins, policy, meter, hidden, ws, obs, catalog);
      let result = solve();
      requireValid(result, "No joint assignment for " + role);
      for (const s of group) {
        const list = pins.get(s)!;
        const preferred = pinnedByStack[s.key] ?? pinnedByStack[s.handle] ?? [];
        for (const [index, id] of preferred.slice(0, s.count).entries()) {
          // A skipped pin must not shift a later pin onto a different cargo group.
          while (list.length < Math.min(index, s.cargo.length)) list.push(result.get(s)![list.length]!);
          const row = rows.find(r => r.t.id === id);
          if (!row || hidden && row.t.hiddenStrength !== true ||
            !accepts(row, s, s.cargo[list.length] ?? 0, policy)) continue;
          list.push(row);
          const trial = solve();
          if (trial) result = trial;
          else list.pop();
        }
      }
      for (const r of rows) remainingPhysicalPool[r.t.id] = r.physical;
      for (const [s, list] of result) {
        assignmentsByStackKey[s.key] = list.map(r => r.t.id);
        for (const r of list) remainingPhysicalPool[r.t.id]!--;
      }
      for (const r of rows) {
        remainingPhysicalPool[r.t.id] = Math.min(remainingPhysicalPool[r.t.id]!, r.physical - r.free);
      }
    }
    return { ok: true, assignmentsByStackKey, remainingPhysicalPool, actualMaxFlowRuns: meter.runs };
  } catch (error) {
    if (!(error instanceof Invalid || error instanceof Exhausted)) throw error;
    return { ok: false, code: error instanceof Invalid ? "INFEASIBLE_OBSERVATION" : "FP_SEARCH_EXHAUSTED",
      reason: error.message };
  }
}

export const determinizeProvinceConcealedStacks = solveProvinceStackFeasibility;
