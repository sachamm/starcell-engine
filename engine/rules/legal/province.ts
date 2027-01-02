import { resolveCharacterDef, resolveCharacterDefById } from "../../core/character-resolve.js";
import { getEffectiveOperativeStat } from "../../core/operative-stats.js";
import { getHqRelocationCost } from "../queries/hq-config.js";
import type { ObservedHqViewV2 } from "../../core/observation.js";
import type { GameAction, ObservedState, PublicCatalog, VisiblePrompt } from "../../core/client.js";
import type { EnvironType, Role } from "../../core/ids.js";
import type { ObservedProvinceEconomyV2, ObservedSovereignV2 } from "../../core/observation.js";
import { resolveEffectiveProvincePoolLimit, resolveEffectiveUnitTemplate, templateSupportsEnvironType,
  type EffectiveUnitTemplate } from "../../core/unit-resolve.js";
import { canPurchaseProvinceTemplateCount } from "../queries/economy.js";
import { computeEnvironStackingUsage } from "../queries/stacking.js";
import { findShortestSpaceRoute, provinceLossMultiplier } from "../queries/province-queries.js";
import { unitCanDescendFromOrbitToSurface, unitCanOccupySurface, validateAttachmentPartition,
  resolveLoadTransportCause4Reassignment, type PartitionAttachment, type PartitionUnit } from "./boarding.js";
import type { DecisionOptionEntry, LegalActionSet } from "./types.js";
import type { PendingOffMapEntry } from "../province/types.js";

type Draft = Readonly<Record<string, unknown>>;
type Area = NonNullable<ObservedState["planets"]>[number]["environs"][number];
type Stack = Pick<Area, "operatives" | "military"> & {
  readonly transports?: readonly { id?: string; transportId?: string; role: Role; damaged: boolean;
    ownerOperativeId: string | null; currentMilitaryUnitId?: string | null }[];
};
type Drift = Stack & { id?: string; systemId?: string; driftSystemId?: string; severity?: string;
  driftState?: string; enteredPlayerTurnOrdinal?: number };
type Sovereign = { status: string; controller: Role | null; location: { environId?: string; planetId?: string };
  currentMilitaryUnitId?: string | null };
interface ProvinceObservation {
  readonly hq?: ObservedHqViewV2;
  readonly searchersConsumedThisPhase?: readonly string[];
  readonly hqSearchGroupsUsedThisPhase?: readonly string[];
  readonly closedHqSweepEnvironIds?: readonly string[];
  readonly planetsById?: Readonly<Record<string, { orbitalRescueUsedThisPhase?: boolean }>>;
  readonly orbits?: Readonly<Record<string, Stack & { orbitalRescueUsedThisPhase?: boolean; missionGroups?: Area["missionGroups"]; interceptionStack?: Stack | null }>>;
  readonly driftStacks?: Readonly<Record<string, Drift>> | readonly Drift[];
  readonly sovereigns?: Readonly<Record<string, Sovereign>> | readonly ObservedSovereignV2[];
  readonly economy?: Partial<Omit<ObservedProvinceEconomyV2, "pdbUpgradesThisTurn">> & {
    unitPoolRemaining?: Readonly<Record<string, number>>;
    pdbUpgradesThisTurn?: Readonly<Record<string, number | { fpSpent: number; levelsRaised: number }>>;
  };
  readonly pendingOffMapEntryByRole?: Partial<Record<Role, PendingOffMapEntry>>;
  readonly inoperativePossessionIds?: readonly string[];
  readonly interceptionConsumedUnitIdsThisTurn?: readonly string[];
  readonly movedUnitIds?: readonly string[];
  readonly movedOperativeIds?: readonly string[];
  readonly playerTurnOrdinal?: number;
  readonly openFleetBattleFoughtPlanetIds?: readonly string[];
  readonly concealedNav2DeclaredThisSegment?: boolean | null;
  readonly preMoveLedger?: { loadedPairKeys?: readonly string[]; unloadedPairKeysAtBoundary?: readonly string[];
    visitedTransferTargetsByOperative?: Readonly<Record<string, readonly string[]>> };
  readonly setupPool?: readonly { id: string; templateId: string; environAffinity?: EnvironType }[];
}

// The seat snapshot nests the projection. V2 consumers expose its fields directly.
export function provinceObservation(view: object): ProvinceObservation {
  const observed = view as ProvinceObservation & { province?: ProvinceObservation };
  return observed.province ? { ...observed, ...observed.province } : observed;
}

export function provinceStacks(view: object) {
  const slice = provinceObservation(view);
  const locations: { kind: "orbit" | "drift"; id: string; stack: Stack; intercepted: boolean }[] = [];
  for (const [id, box] of Object.entries(slice.orbits ?? {})) {
    locations.push({ kind: "orbit", id, stack: box, intercepted: false });
    if (box.interceptionStack?.military)
      locations.push({ kind: "orbit", id, stack: box.interceptionStack, intercepted: true });
  }
  for (const [key, entry] of Object.entries(slice.driftStacks ?? {}))
    locations.push({ kind: "drift", id: entry.id ?? key, stack: entry, intercepted: false });
  return locations;
}

export function provinceSovereigns(view: object, role: Role) {
  const result: { id: string; environId?: string | null; planetId?: string | null; host: string | null }[] = [];
  for (const [key, s] of Object.entries<Sovereign | ObservedSovereignV2>(provinceObservation(view).sovereigns ?? {})) {
    if ("sovereignId" in s) {
      if (s.activeRole === role && s.activated && !s.capturedOrRemoved && !s.assassinated)
        result.push({ id: s.sovereignId, ...s, host: s.attachedMilitaryUnitId ?? null });
    } else if (s.status === "summoned" && s.controller === role)
      result.push({ id: key, ...s.location, host: s.currentMilitaryUnitId ?? null });
  }
  return result;
}

function record(x: unknown): x is Draft {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}
export function onlyKeys(x: unknown, ...keys: string[]): x is Draft {
  return record(x) && Object.keys(x).every(k => keys.includes(k));
}
function id(x: unknown): x is string {
  return typeof x === "string" && x.length > 0;
}
function ids(x: unknown, nonempty = false): x is string[] {
  return Array.isArray(x) && (!nonempty || x.length > 0) && x.every(id) && new Set(x).size === x.length;
}
function offered(x: unknown, list: unknown): x is string {
  return id(x) && Array.isArray(list) && list.includes(x);
}
function subset(x: unknown, list: unknown, all = false): x is string[] {
  return ids(x, true) && Array.isArray(list) && (!all || x.length === list.length) && x.every(v => list.includes(v));
}
function natural(x: unknown): x is number {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}
function take(set: Set<string>, values: string[]) {
  return values.every(v => !set.has(v) && set.add(v));
}
function capacity(t: EffectiveUnitTemplate, catalog: PublicCatalog) {
  if (!t.mobile || !t.spaceCapable || t.unitClass === "specialist_ambush" || t.environCombat < 1) return 0;
  return catalog.ruleset.corrections.cargoCapacityPolicy === "template_capacity" ? t.transportCapacity ?? 0 : 1;
}

export function legalForProvince(view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog,
  searchItems?: (env: string, owners: readonly string[]) => readonly string[]): LegalActionSet {
  const { kind, role, context: ctx } = prompt;
  const slice = provinceObservation(view);
  const economy = slice.economy;
  const roster = slice.pendingOffMapEntryByRole?.[role];
  const setup = view.phase.startsWith("setup");
  const templates = new Map(catalog.units.map(t => [t.id, resolveEffectiveUnitTemplate(t, "province")]));
  const planets = catalog.systems.flatMap(s => s.planets);
  const planet = (p: unknown) => planets.find(a => a.id === p);
  const system = (p: unknown) => catalog.systems.find(s => s.planets.some(a => a.id === p))?.id;
  const parent = (e: unknown) => planets.find(p => p.environs.some(a => a.id === e));
  const routes = catalog.systems.flatMap(s => s.offMapEntryRoutes ?? []).concat(
    catalog.entrySystems?.flatMap(s => s.routes) ?? []);
  const route = (key: unknown) => routes.find(r => r.routeId === key && (!r.role || r.role === role));
  const eligible = ctx["eligibleUnitIds"];
  const matches = (value: unknown, key: string) => id(value) && (ctx[key] === undefined || value === ctx[key]);
  const areas = [
    ...view.planets?.flatMap(p => p.environs.map(stack => ({
      kind: "environ" as const, id: stack.id, stack: stack as Stack, intercepted: false,
    }))) ?? [],
    ...provinceStacks(view),
  ];
  type Location = typeof areas[number];
  const units = new Map<string, { area: Location; unit: PartitionUnit; loaded: readonly string[] }>();
  for (const area of areas) for (const entry of area.stack.military) {
    if (entry.kind !== "revealed_unit") continue;
    const t = templates.get(entry.templateId);
    const status = area.kind === "orbit" ? "in_orbit" : area.kind === "drift" ? "in_drift" : "on_map";
    units.set(entry.unitId, { area, loaded: entry.loadedGroundUnitIds ?? [], unit: {
      ...t, id: entry.unitId, role: entry.role, status: entry.status ?? status,
      orbitalStackKind: area.intercepted ? "interception" : "unintercepted",
      mobile: t?.mobile ?? entry.mobile, spaceCombat: t?.spaceCombat ?? entry.spaceCombat ?? 0,
      environCombat: t?.environCombat ?? entry.environCombat, creationOrdinal: entry.creationRank ?? units.size,
    } });
  }
  const stacking = [...units.values()].map(({ area, unit, loaded }) => ({
    ...unit, environId: area.kind === "environ" ? area.id : null, loadedGroundUnitIds: loaded,
  }));
  const freeSlots = (env: string) => (parent(env)?.environs.find(e => e.id === env)?.size ?? 0) -
    computeEnvironStackingUsage(stacking, env, role);
  const staged = new Map(slice.setupPool?.map(u => [u.id, u]));
  const sovereigns = provinceSovereigns(view, role);
  const actorArea = (key: unknown) => areas.find(a => a.stack.operatives.some(o => o.id === key));
  const observedActor = (key: unknown) => actorArea(key)?.stack.operatives.find(o => o.id === key);
  const ordinary = (u: PartitionUnit) => u.unitClass !== "specialist_ambush";
  const ours = (key: string) => units.get(key)?.unit.role === role;
  const selectable = (key: string) => eligible === undefined ? ours(key) : offered(key, eligible);
  const busy = (key: string) => slice.movedUnitIds?.includes(key) || offered(key, ctx["seg4MovedUnitIds"]);
  const fp = ctx["availableFp"];
  const options: DecisionOptionEntry[] = [];
  const option = (label: string, data: Draft) => options.push({ id: String(options.length), enabled: true, label, data });

  function purchase(d: Draft): boolean {
    const source = setup ? "setup_fp" : role === "hegemony" ? "turn_fp" : "off_map_fp";
    if (!onlyKeys(d, "role", "source", "purchases") || d["role"] !== role || d["source"] !== source ||
        !natural(fp) || ctx["turn"] !== view.turn || !Array.isArray(d["purchases"])) return false;
    const pool = economy?.unitPoolRemaining ?? economy?.poolRemainingByTemplate;
    const counts = new Map<string, number>();
    const seen = new Set<string>();
    const caps = catalog.specialPurchaseCapsByRole?.[role];
    const used = { ...economy?.purchasedCaps?.[role] };
    const remote = source === "off_map_fp" || (setup && role === "insurgent" && catalog.provinceSetup?.insurgentStartsOffMap);
    let balance = Math.min(fp, economy?.forcePointsByRole?.[role] ?? fp);
    let slots = 0, cargo = 0, mobile = 0, totalCost = 0;
    for (const line of d["purchases"]) {
      if (!onlyKeys(line, "unitTemplateId", "count", "environType")) return false;
      const key = line["unitTemplateId"], n = line["count"];
      const t = id(key) && templates.get(key);
      if (!t || !natural(n) || !n || n > 10000 || (setup && role === "insurgent" && t.unitClass === "elite")) return false;
      const terrain = line["environType"];
      if (terrain !== undefined && !offered(terrain, ["urban", "wild", "air", "fire", "liquid", "subterranean"])) return false;
      const affinity = (terrain as EnvironType | undefined) ?? t.purchasableEnvironTypes?.[0] ?? t.environAffinity;
      if (((t.purchasableEnvironTypes?.length ?? 0) > 1 && !terrain) ||
          (affinity && (!templateSupportsEnvironType(t, affinity) ||
            (source === "off_map_fp" && affinity !== "urban" && affinity !== "wild"))) ||
          !take(seen, [JSON.stringify([t.id, affinity])])) return false;
      const available = pool ? pool[t.id] ?? 0 : resolveEffectiveProvincePoolLimit(catalog, role, t.id) ?? 0;
      const previous = counts.get(t.id) ?? 0;
      if (!canPurchaseProvinceTemplateCount({ template: t, role, source, count: n, balance,
        poolRemaining: available - previous, purchasedCaps: used, ...(caps && { caps }) })) return false;
      counts.set(t.id, previous + n);
      if (t.unitClass === "elite" || t.unitClass === "specialist_ambush")
        used[t.unitClass] = (used[t.unitClass] ?? 0) + n;
      if (t.atrocityCapabilities?.length) used["atrocity"] = (used["atrocity"] ?? 0) + n;
      balance -= n * t.forcePointCost;
      totalCost += n * t.forcePointCost;
      if (remote) {
        if (!t.mobile && t.environCombat === 1 && t.spaceCombat === 0) cargo += n;
        else if (!t.mobile || !t.spaceCapable) return false;
        else mobile += n;
        slots += capacity(t, catalog) * n;
      } else if (setup && role === "insurgent" && starred(t) && !planets.some(p =>
        view.planets?.some(v => v.id === p.id && ["rebellion", "insurgent_controlled"].includes(v.controlState)) &&
        p.environs.some(e => e.resourceStarred && (!affinity || affinity === e.environType) &&
          templateSupportsEnvironType(t, e.environType)))) return false;
    }
    if (remote && d["purchases"].length > 0) {
      const schedule = catalog.provinceSetup?.recurringFpSchedule;
      const ins = schedule?.mode === "scenario_schedule" && role === "insurgent" ? schedule.insurgent : undefined;
      const burst = source === "off_map_fp" && ins?.burstTurn?.turn === view.turn ? ins.burstTurn : undefined;
      const allowed = burst?.allowedEntrySystemIds ?? ins?.allowedEntrySystemIds;
      const activeSystemIds = new Set(catalog.systems.map((s) => s.id));
      const roleRoutes = routes.filter((r) =>
        (!r.role || r.role === role) && activeSystemIds.has(r.entrySystemId) &&
        (!allowed || allowed.includes(r.entrySystemId)));
      const groups = burst?.entryGroupCount ?? 1;
      if (!roleRoutes.length || (burst?.requireDistinctRoutes && roleRoutes.length < groups)) return false;
      if (mobile < groups || totalCost < groups * (burst?.minFpPerGroup ?? 0)) return false;
    }
    return cargo <= slots && (d["purchases"].length > 0 || canPass());
  }

  function starred(t: EffectiveUnitTemplate) {
    return t.spaceCombat === 3 && (t.environCombat === 2 || t.environCombat === 4);
  }

  function upgrade(d: Draft) {
    const key = d["planetId"], action = d["action"];
    const p = view.planets?.find(a => a.id === key);
    if (setup || !onlyKeys(d, "role", "planetId", "action") || d["role"] !== role || !p ||
        !offered(key, ctx["eligiblePdbPlanetIds"]) || !natural(fp)) return false;
    const exception = action === "place_up" && role === "insurgent" && p.controlState === "rebellion" &&
      !p.environs.some(e => e.military.some(m => m.role === "hegemony" && (m.kind === "revealed_unit" || m.count > 0)));
    if (p.actualController !== role && !exception) return false;
    if (action === "reduce_level") return p.pdbLevel > 0;
    if (catalog.ruleset.corrections.capitalLossLocksPdbPosture && !view.planets?.some(a =>
      a.actualController === role && (planet(a.id)?.isProvincialCapital || planet(a.id)?.isCentralGovernmentSeat ||
        catalog.provinces?.some(s => s.capitalPlanetId === a.id)))) return false;
    const prior = economy?.pdbUpgradesThisTurn?.[key] ?? 0;
    const spent = typeof prior === "number" ? prior : prior.fpSpent;
    const cost = action === "place_up" ? 1 : 3;
    return spent + cost <= 4 && Math.min(fp, economy?.forcePointsByRole?.[role] ?? fp) >= cost &&
      (action === "place_up" ? p.pdbStatus === "down" :
        action === "raise_level" && p.pdbLevel < 2 && (typeof prior === "number" || !prior.levelsRaised));
  }

  function destination(x: unknown): x is Draft & { planetId: string; kind: "orbit" | "environ" } {
    return record(x) && !!planet(x["planetId"]) && (x["kind"] === "orbit" ? onlyKeys(x, "kind", "planetId") :
      x["kind"] === "environ" && onlyKeys(x, "kind", "planetId", "environId") &&
        parent(x["environId"])?.id === x["planetId"]);
  }

  function personal(m: Draft, manifest: boolean, allowDamaged = false) {
    const pilot = m["pilotId"], ship = m["transportId"], passengers = m["passengerIds"];
    if (!id(pilot) || !id(ship) || !ids(passengers) || passengers.includes(pilot)) return false;
    const owner = observedActor(pilot);
    const def = catalog.transports.find(t => t.id === ship);
    const char = resolveCharacterDefById(catalog, owner?.characterDefId ?? pilot);
    if (!def || !char || char.navigation < 1 || (owner && (owner.transportId !== ship || (owner.transportDamaged && !allowDamaged)))) return false;
    const origin = actorArea(pilot);
    let seats = 0;
    for (const key of [pilot, ...passengers]) {
      const op = observedActor(key);
      if ((manifest && roster && !roster.operativeIds.includes(key)) ||
          (op && (op.role !== role || op.disabledThisPhase || (key !== pilot && op.transportId) ||
            actorArea(key) !== origin || (!manifest && op.lane !== "mission_stack"))) ||
          (!manifest && (slice.movedOperativeIds?.includes(key) || offered(key, ctx["movedEntityIds"])))) return false;
      seats += 1 + (op?.ownedPossessionIds ?? []).filter(item => catalog.possessions.find(p => p.id === item)
        ?.classificationByProfile[catalog.ruleset.corrections.possessionClassification].countsAsPassenger).length;
    }
    return seats <= def.passengers && (!manifest || !roster || roster.transportIds.includes(ship));
  }

  function deploy(d: Draft) {
    const mode = d["deploymentKind"], placements = d["placements"], orders = d["personalEntryOrders"];
    if (!onlyKeys(d, "role", "deploymentKind", "instanceId", "placements", "personalEntryOrders") ||
        d["role"] !== role || !Array.isArray(placements) || (orders !== undefined && !Array.isArray(orders)) ||
        (d["instanceId"] !== undefined && !id(d["instanceId"])) ||
        (typeof ctx["deploymentKind"] === "string" && mode !== ctx["deploymentKind"]) ||
        (typeof ctx["instanceId"] === "string" && d["instanceId"] !== undefined && d["instanceId"] !== ctx["instanceId"])) return false;
    if (mode === "personal_off_map_manifest") {
      if (placements.length || !Array.isArray(orders)) return false;
    } else if (!placements.length || (mode !== "staged_purchase" && mode !== "scheduled_reinforcement")) return false;
    const surfaceCounts = new Map<string, number>();
    const placed = new Set<string>(), actors = new Set<string>(), ships = new Set<string>();
    for (const o of orders ?? []) {
      if (!onlyKeys(o, "transportId", "pilotId", "passengerIds") || !personal(o, true) ||
          !id(o["pilotId"]) || !id(o["transportId"]) || !ids(o["passengerIds"]) ||
          !take(actors, [o["pilotId"], ...o["passengerIds"]]) || !take(ships, [o["transportId"]])) return false;
    }
    let escortCapacity = false;
    const insurgentHasControlled = view.planets?.some(
      v => v.controlState === "insurgent_controlled" || v.controlState === "rebellion",
    ) ?? false;
    for (const placement of placements) {
      if (!onlyKeys(placement, "unitIds", "destination")) return false;
      const keys = placement["unitIds"], dest = placement["destination"];
      if (!ids(keys, true) || !take(placed, keys) || !record(dest) ||
          keys.some(k => (staged.size && !staged.has(k)) || (eligible !== undefined && !offered(k, eligible)))) return false;
      const template = (k: string) => templates.get(staged.get(k)?.templateId ?? "");
      if (dest["kind"] !== "off_map_entry") {
        const orbit = dest["kind"] === "orbit";
        const p = orbit ? planet(dest["planetId"]) : parent(dest["environId"]);
        if (!p || (!orbit && dest["kind"] !== "environ") ||
            !onlyKeys(dest, "kind", orbit ? "planetId" : "environId") ||
            (orbit && catalog.ruleset.purchaseDeploymentMode === "surface_only")) return false;
        const observed = view.planets?.find(v => v.id === p.id);
        if (observed && (setup
          ? observed.controlState !== role + "_controlled" &&
            !(role === "insurgent" && observed.controlState === "rebellion") &&
            !(role === "insurgent" && !insurgentHasControlled &&
              catalog.provinceSetup?.insurgentZeroControlledStartPolicy === "designated_planets" &&
              (catalog.provinceSetup.startingInsurgentDeploymentPlanetIds?.includes(p.id) ?? false))
          : observed.actualController !== role || !(p.isProvincialCapital || p.isCentralGovernmentSeat ||
              catalog.provinces?.some(a => a.capitalPlanetId === p.id)))) return false;
        for (const k of keys) {
          const t = template(k);
          const env = dest["environId"];
          if (!orbit && id(env) && t && t.unitClass !== "specialist_ambush") {
            const n = (surfaceCounts.get(env) ?? 0) + 1;
            if (n > freeSlots(env)) return false;
            surfaceCounts.set(env, n);
          }
          if (!t) continue;
          const affinity = staged.get(k)?.environAffinity ?? t.environAffinity;
          const needsStar = setup && role === "insurgent" && mode === "staged_purchase" &&
            ctx["isFixedStartingBatch"] !== true && starred(t);
          if (t.role !== role || (orbit ? !t.mobile || !t.spaceCapable : !unitCanOccupySurface(t)) ||
              ((!orbit || needsStar) && !p.environs.some(e => (orbit || e.id === dest["environId"]) &&
                (!needsStar || e.resourceStarred) && (!affinity || affinity === e.environType) &&
                templateSupportsEnvironType(t, e.environType)))) return false;
        }
        continue;
      }
      if (role !== "insurgent" || (setup && catalog.provinceSetup?.insurgentStartsOffMap === false)) return false;
      const end = dest["destination"], entry = route(dest["entryRouteId"]);
      const ops = dest["escortOperativeIds"] ?? [], transports = dest["escortTransportIds"] ?? [];
      const pairs = dest["cargoAssignments"] ?? [];
      if (!onlyKeys(dest, "kind", "entryRouteId", "entrySystemId", "targetSystemId", "targetPlanetId",
          "destination", "escortOperativeIds", "escortTransportIds", "cargoAssignments") ||
          !entry || entry.entrySystemId !== dest["entrySystemId"] || !destination(end) ||
          end.planetId !== dest["targetPlanetId"] || system(end.planetId) !== dest["targetSystemId"] ||
          !findShortestSpaceRoute(catalog.systems, entry.entrySystemId, system(end.planetId)!).reachable ||
          (end.kind === "environ" && catalog.ruleset.corrections.allowDirectDescentFromInterplanetary === false) ||
          !ids(ops) || !ids(transports) || !take(actors, ops) || !take(ships, transports) || !Array.isArray(pairs) ||
          ops.some(k => (roster && !roster.operativeIds.includes(k)) ||
            (observedActor(k)?.transportId && !transports.includes(observedActor(k)!.transportId!))) ||
          transports.some(k => roster && !roster.transportIds.includes(k))) return false;
      const cargo = new Set<string>(), used = new Map<string, number>();
      for (const pair of pairs) {
        if (!onlyKeys(pair, "carrierUnitId", "groundUnitId")) return false;
        const c = pair["carrierUnitId"], g = pair["groundUnitId"];
        if (!offered(c, keys) || !offered(g, keys) || c === g || !take(cargo, [g])) return false;
        const ship = template(c), ground = template(g);
        const n = (used.get(c) ?? 0) + 1;
        if ((ship && n > capacity(ship, catalog)) || (!ship && n > 1 &&
            catalog.ruleset.corrections.cargoCapacityPolicy !== "template_capacity") ||
            (ground && (ground.mobile || ground.environCombat !== 1 || ground.spaceCombat !== 0))) return false;
        used.set(c, n);
      }
      const moving = keys.filter(k => !cargo.has(k));
      if (!moving.length || [...used.keys()].some(k => cargo.has(k)) || moving.some(k => {
        const t = template(k);
        return t && (t.role !== role || !t.mobile || !t.spaceCapable || (end.kind === "environ" && !unitCanOccupySurface(t)));
      })) return false;
      if (moving.every(k => template(k)?.unitClass === "specialist_ambush")) {
        if (ops.length || transports.length) return false;
      } else if (moving.some(k => template(k) && template(k)?.unitClass !== "specialist_ambush")) escortCapacity = true;
    }
    if (setup && role === "hegemony" && catalog.ruleset.hqMode !== "disabled") {
      const homes = new Set(Object.values(catalog.populationHomeworlds ?? {}).flat());
      const hasHqSite = catalog.systems.some(sys =>
        !sys.hqForbidden && sys.planets.some(pl => {
          if (homes.has(pl.id)) return false;
          const obsPlanet = view.planets?.find(v => v.id === pl.id);
          return pl.environs.some(env => {
            if (env.isHqEligible === false || (surfaceCounts.get(env.id) ?? 0) > 0) return false;
            const obsEnv = obsPlanet?.environs.find(e => e.id === env.id);
            return !obsEnv?.military.some(m => m.role === "hegemony");
          });
        }));
      if (!hasHqSite) return false;
    }
    return (!roster || !escortCapacity || actors.size === roster.operativeIds.length) &&
      (ctx["queuedReinforcementCount"] === undefined || ctx["queuedReinforcementCount"] === placed.size);
  }

  function partition(
    area: Location,
    requestedOps: readonly string[] = [],
    requestedTransports: readonly string[] = [],
  ) {
    const originUnits = [...units.values()].filter(x => x.area === area && x.unit.role === role &&
      x.unit.status !== "loaded_cargo").map(x => x.unit);
    const attachments: PartitionAttachment[] = [];
    const links = (actor: object) => actor as Pick<PartitionAttachment, "startOfTurnMilitaryUnitIds"> &
      { currentMilitaryUnitId?: string | null };
    for (const op of area.stack.operatives) {
      if (op.role !== role) continue;
      if (
        op.lane !== "military_stack" &&
        !(area.kind === "environ" && op.lane === "mission_stack") &&
        !(area.kind === "orbit" && op.lane === "mission_stack" && requestedOps.includes(op.id))
      ) continue;
      attachments.push({ ...links(op), id: op.id, role, kind: "operative", lane: op.lane,
        currentMilitaryUnitId: links(op).currentMilitaryUnitId ?? null });
      if (area.kind === "environ" && op.transportId) attachments.push({ id: op.transportId, role,
        kind: "transport", zone: "on_map", currentMilitaryUnitId: null, ownerOperativeId: op.id });
    }
    for (const tr of area.stack.transports ?? []) {
      const key = tr.id ?? tr.transportId;
      const attachedHost = typeof tr.currentMilitaryUnitId === "string" ? tr.currentMilitaryUnitId : null;
      if (key && tr.role === role && (attachedHost !== null || requestedTransports.includes(key)))
        attachments.push({ ...links(tr), id: key, role, kind: "transport", zone: "in_orbit",
          currentMilitaryUnitId: attachedHost });
    }
    for (const s of sovereigns) if (area.kind === "orbit" ? s.planetId === area.id && s.host : s.environId === area.id)
      attachments.push({ id: s.id, role, kind: "sovereign", currentMilitaryUnitId: s.host });
    return { originUnits, attachments };
  }

  function moving(keys: string[], ops: unknown, transports: unknown, end: "orbit" | "environ", landing: boolean) {
    if (!ids(ops) || !ids(transports) || !ids([...ops, ...transports]) ||
        !keys.every(k => selectable(k) && !busy(k))) return false;
    const area = units.get(keys[0]!)?.area;
    if (!area) return keys.every(k => !units.has(k));
    if (area.intercepted || area.kind === "drift" || keys.some(k => {
      const u = units.get(k);
      return !u || u.area !== area || !ours(k) || !u.unit.mobile || u.unit.status === "loaded_cargo" ||
        ((!landing || area.kind === "orbit") && !u.unit.spaceCapable);
    })) return false;
    const { originUnits, attachments } = partition(area, ops, transports);
    return validateAttachmentPartition({ originKind: area.kind, destinationKind: end,
      movementDomain: landing && area.kind === "environ" ? "surface" : "space", isReaction: false,
      originUnits, departingUnitIds: keys, allOriginAttachments: attachments,
      accompanyingOperativeIds: ops, escortTransportIds: transports }).ok;
  }

  function landing(d: Draft) {
    const origin = d["origin"], keys = d["landingUnitIds"], target = d["targetEnvironId"];
    if (!onlyKeys(d, "planetId", "origin", "targetEnvironId", "landingUnitIds", "accompanyingOperativeIds",
        "escortTransportIds") || !ids(keys, true) || !matches(d["planetId"], "planetId") ||
        parent(target)?.id !== d["planetId"] || !record(origin)) return false;
    const area = units.get(keys[0]!)?.area;
    const orbit = origin["kind"] === "orbit";
    const key = orbit ? origin["planetId"] : origin["environId"];
    if (!onlyKeys(origin, "kind", orbit ? "planetId" : "environId") ||
        (area && (area.kind !== origin["kind"] || area.id !== key)) ||
        (orbit ? key !== d["planetId"] : origin["kind"] !== "environ" || key === target ||
          parent(key)?.id !== d["planetId"])) return false;
    const incoming = keys.reduce((n, k) => {
      const ship = units.get(k);
      return n + (ship ? Number(ordinary(ship.unit)) + ship.loaded.length : 0);
    }, 0);
    if (!id(target) || incoming > freeSlots(target)) return false;
    return moving(keys, d["accompanyingOperativeIds"] ?? [], d["escortTransportIds"] ?? [], "environ", true);
  }

  function flight(d: Draft): boolean {
    const jump = kind === "space.hyperjump", recovery = kind === "space.recoverDrift";
    const ops = kind === "ops.move";
    const flat = !jump && !recovery && d["mover"] === undefined;
    const m = flat ? d : d["mover"];
    const end = d["destination"];
    if (!record(m) || !destination(end) || (!flat && !onlyKeys(d, "mover", "destination",
      ...(jump ? ["fromSystemId", "toSystemId", "waypointSystemIds"] :
        recovery ? ["targetSystemId", "waypointSystemIds"] : ["origin", "stopInOrbit"])))) return false;
    const personalShip = m["kind"] === "personal_transport" || (flat && ops);
    const fields = flat ? ["origin", "destination", "stopInOrbit", ...(ops ? ["mode"] : [])] : ["kind", "declaredItemIds"];
    const declared = m["declaredItemIds"] === undefined ? [] : m["declaredItemIds"];
    if (!ids(declared) || declared.some(k => {
      const owner = areas.flatMap(a => a.stack.operatives).find(o => o.ownedPossessionIds?.includes(k));
      return slice.inoperativePossessionIds?.includes(k) || !catalog.possessions.some(item => item.id === k) ||
        (owner && (owner.role !== role || owner.disabledThisPhase || (personalShip ?
          owner.id !== m["pilotId"] && !offered(owner.id, m["passengerIds"]) : !offered(owner.id, m["escortOperativeIds"]))));
    })) return false;
    let area: Location | undefined;
    let start: string | undefined;
    const entry = route(m["entryRouteId"]);
    if (personalShip) {
      const pilotArea = actorArea(m["pilotId"]);
      const descent = ops && end.kind === "environ" && pilotArea?.kind === "orbit" && pilotArea.id === end.planetId &&
        catalog.ruleset.corrections.damagedShipCanDescendOrbitToEnviron === true;
      if (kind === "space.move" || (flat && m["mode"] !== undefined && m["mode"] !== "transport") || !onlyKeys(m, ...fields, "pilotId", "transportId", "passengerIds",
          ...(jump ? ["entryRouteId"] : [])) || !personal(m, !!entry, descent) ||
          (m["entryRouteId"] !== undefined && !entry)) return false;
      area = pilotArea;
      if (!entry && !area && (slice.orbits || recovery && slice.driftStacks)) return false;
      if (area && (area.intercepted || (area.kind === "drift") !== recovery)) return false;
      const committed = roster?.committedPersonalEntryOrders;
      if (committed?.length && (!entry || !committed.some(o => o.transportId === m["transportId"] &&
          o.pilotId === m["pilotId"] && ids(m["passengerIds"]) && o.passengerIds.length === m["passengerIds"].length &&
          o.passengerIds.every(k => offered(k, m["passengerIds"]))))) return false;
      if (recovery && area && (!area.stack.transports?.some(t => (t.id ?? t.transportId) === m["transportId"] && !t.damaged) ||
          area.stack.operatives.some(o => o.role === role && o.id !== m["pilotId"] && !offered(o.id, m["passengerIds"])))) return false;
    } else {
      const keys = m["unitIds"], nav = m["useConcealedNav2"];
      const lock = ctx["concealedNav2DeclaredThisSegment"] ?? slice.concealedNav2DeclaredThisSegment;
      if (ops || (!flat && m["kind"] !== "military_stack") || !ids(keys, true) ||
          m["escortOperativeIds"] === null || m["escortTransportIds"] === null ||
          !onlyKeys(m, ...fields, "unitIds", ...(jump || recovery ? ["useConcealedNav2"] : []),
            ...(!recovery ? ["escortOperativeIds", "escortTransportIds"] : [])) ||
          (nav !== undefined && (typeof nav !== "boolean" || (nav && role !== "hegemony") ||
            (lock != null && lock !== nav))) ||
          (end.kind === "environ" && catalog.ruleset.corrections.allowDirectDescentFromInterplanetary === false)) return false;
      area = units.get(keys[0]!)?.area;
      if (recovery) {
        if (area) {
          const members = area.stack.military.flatMap(u => u.kind === "revealed_unit" && u.role === role &&
            u.status !== "loaded_cargo" ? [u.unitId] : []);
          if (area.kind !== "drift" || !subset(keys, members, true) || keys.some(k => !selectable(k) ||
              (end.kind === "environ" && !unitCanOccupySurface(units.get(k)!.unit)))) return false;
        } else if (!subset(keys, eligible, true)) return false;
      } else if (!moving(keys, m["escortOperativeIds"] ?? [], m["escortTransportIds"] ?? [], end.kind, false)) return false;
    }
    const to = system(end.planetId)!;
    if (area?.kind === "drift") {
      const drift = area.stack as Drift;
      start = drift.systemId ?? drift.driftSystemId;
      if ((ctx["eligibleStackIds"] !== undefined && !offered(area.id, ctx["eligibleStackIds"])) ||
          (drift.enteredPlayerTurnOrdinal !== undefined && slice.playerTurnOrdinal !== undefined &&
            drift.enteredPlayerTurnOrdinal >= slice.playerTurnOrdinal) ||
          ((drift.severity === "deep" || drift.driftState === "deep_drift") && start !== to)) return false;
    } else if (area) {
      const fromPlanet = area.kind === "orbit" ? area.id : parent(area.id)?.id;
      start = system(fromPlanet);
      if (kind === "space.move" && fromPlanet === end.planetId && area.kind === "environ" && end.kind === "environ") return false;
    }
    if (!jump && !recovery) {
      const origin = d["origin"];
      return (!start || start === to) && (d["stopInOrbit"] === undefined || d["stopInOrbit"] === (end.kind === "orbit")) &&
        (origin === undefined || (record(origin) && (origin["kind"] === "orbit" ?
          onlyKeys(origin, "kind", "planetId") && !!planet(origin["planetId"]) :
          origin["kind"] === "environ" && onlyKeys(origin, "kind", "environId") && !!parent(origin["environId"])) &&
          (!area || (area.kind === origin["kind"] && area.id === (origin["planetId"] ?? origin["environId"])))));
    }
    if (jump) {
      if (!id(d["fromSystemId"]) || d["toSystemId"] !== to ||
          (entry ? entry.externalSystemId !== d["fromSystemId"] : (start && start !== d["fromSystemId"]) ||
            d["fromSystemId"] === to)) return false;
      start = entry?.entrySystemId ?? d["fromSystemId"];
    } else if (d["targetSystemId"] !== to) return false;
    const via = d["waypointSystemIds"] === undefined ? [] : d["waypointSystemIds"];
    if (!ids(via) || via.includes(to)) return false;
    if (!start) return !via.length;
    const shortest = findShortestSpaceRoute(catalog.systems, start, to);
    if (!shortest.reachable || via.includes(start)) return false;
    let distance = 0n;
    for (const next of [...via, to]) {
      const leg = findShortestSpaceRoute(catalog.systems, start, next);
      if (!leg.reachable) return false;
      distance += leg.exactDifficulty;
      start = next;
    }
    return distance === shortest.exactDifficulty;
  }

  function transport(d: Draft) {
    const c = d["carrierUnitId"], g = d["groundUnitId"];
    if (!onlyKeys(d, "carrierUnitId", "groundUnitId") || !id(c) || !id(g) || c === g || !selectable(c)) return false;
    const carrier = units.get(c), ground = units.get(g);
    const pair = c + ":" + g, ledger = slice.preMoveLedger;
    if (!carrier || !ours(c) || carrier.area.kind !== "environ" || carrier.unit.status !== "on_map") return false;
    if (kind === "space.unloadTransport")
      return carrier.loaded.includes(g) && !ledger?.unloadedPairKeysAtBoundary?.includes(pair);
    if (!ground || !ours(g) || ground.area !== carrier.area || ground.unit.status !== "on_map" ||
        ground.unit.mobile || ground.unit.environCombat !== 1 || ground.unit.spaceCombat !== 0 ||
        busy(c) || busy(g) || ledger?.loadedPairKeys?.includes(pair)) return false;
    const t = carrier.area.stack.military.find(u => u.kind === "revealed_unit" && u.unitId === c);
    const template = t?.kind === "revealed_unit" && templates.get(t.templateId);
    if (!template || carrier.loaded.length >= capacity(template, catalog)) return false;
    const { originUnits, attachments } = partition(carrier.area);
    return resolveLoadTransportCause4Reassignment(originUnits, g, attachments)
      .every(a => a.demoted || a.hostUnitId !== g);
  }

  function transfer(d: Draft) {
    const key = d["operativeId"], dest = d["destination"];
    if (!onlyKeys(d, "operativeId", "destination") || !id(key) || !record(dest) ||
        (ctx["eligibleOperativeIds"] !== undefined && !offered(key, ctx["eligibleOperativeIds"])) ||
        slice.movedOperativeIds?.includes(key)) return false;
    const area = actorArea(key), op = observedActor(key);
    const sov = sovereigns.find(s => s.id === key);
    if (op ? op.role !== role || !["military_stack", "mission_stack"].includes(op.lane) :
        !sov && !offered(key, ctx["eligibleOperativeIds"])) return false;
    const visited = slice.preMoveLedger?.visitedTransferTargetsByOperative?.[key];
    if (dest["kind"] !== "military_unit") return onlyKeys(dest, "kind") &&
      dest["kind"] === (area?.kind === "orbit" || sov?.planetId ? "orbit_detach" : "mission_stack") &&
      !visited?.includes(String(dest["kind"]));
    const target = dest["unitId"];
    if (!onlyKeys(dest, "kind", "unitId") || !id(target) || !selectable(target) || busy(target) ||
        visited?.includes(target)) return false;
    const host = units.get(target);
    const start = (op as Partial<PartitionAttachment> | undefined)?.startOfTurnMilitaryUnitIds;
    return (!start || start.includes(target)) && (!host || (ours(target) && ordinary(host.unit) &&
      host.unit.mobile && !!host.unit.spaceCapable && (!area || host.area === area)));
  }

  function loss(d: Draft) {
    const selected = d["selectedUnitIds"], expected = ctx["lossSource"] ?? ctx["source"];
    const source = d["source"], ceiling = ctx["lossCeiling"] ?? ctx["lossBudget"];
    const max = ctx["maxFeasibleRemoval"];
    if (!onlyKeys(d, "source", "selectedUnitIds", "battleId") || !ids(selected) || !natural(ceiling) ||
        selected.some(k => !offered(k, eligible) || (units.has(k) && !ours(k)))) return false;
    if (record(source)) {
      if (!expected && ctx["battleId"] !== undefined && source["kind"] !== "space_battle") return false;
      const field = source["kind"] === "space_battle" ? "battleId" : source["kind"] === "hyperjump" ?
        "transitId" : source["kind"] === "raking_fire" ? "crossingId" : null;
      if (!field || !onlyKeys(source, "kind", field) || !matches(source[field], field) || d["battleId"] !== undefined ||
          (record(expected) && (source["kind"] !== expected["kind"] || source[field] !== expected[field]))) return false;
      if (source["kind"] === "hyperjump") return selected.length === ceiling;
    } else if (source !== undefined || !id(ctx["battleId"]) || d["battleId"] !== ctx["battleId"] ||
        (record(expected) && expected["kind"] !== "space_battle")) return false;
    if (!ids(eligible)) return false;
    let sum = 0, unknown = 0;
    for (const key of selected) {
      const u = units.get(key)?.unit;
      if (!u) unknown++;
      else if (!ordinary(u) || u.status === "loaded_cargo") return false;
      else sum += u.spaceCombat;
    }
    if (max === undefined && !unknown && ceiling <= 10000 && eligible.every(k => units.has(k))) {
      let attainable = 1n;
      const mask = (1n << BigInt(ceiling + 1)) - 1n;
      for (const k of eligible) {
        const u = units.get(k)!.unit;
        if (ordinary(u) && u.spaceCombat > 0 && u.spaceCombat <= ceiling)
          attainable |= (attainable << BigInt(u.spaceCombat)) & mask;
      }
      return sum === attainable.toString(2).length - 1;
    }
    return sum + unknown <= ceiling && (max === undefined ||
      (natural(max) && max <= ceiling && (unknown ? sum + unknown <= max : sum === max)));
  }

  function assault(d: Draft) {
    if (!onlyKeys(d, "declare", "battleId") || typeof d["declare"] !== "boolean" ||
        (ctx["battleId"] !== undefined && ctx["battleId"] !== d["battleId"])) return false;
    if (!d["declare"]) return true;
    if (ctx["targetKind"] === "pdb" || (ctx["attackerRole"] && ctx["attackerRole"] !== role)) return false;
    const space = ctx["domain"] === "space" || !ctx["environId"];
    const attacking = ctx["attackingUnitIds"] ?? eligible;
    const keys = ids(attacking) ? attacking : [...units].filter(([, u]) => u.unit.role === role &&
      u.area.id === (space ? ctx["planetId"] : ctx["environId"])).map(([k]) => k);
    const participants = keys.map(k => units.get(k)?.unit).filter(u => !u || (ordinary(u) && u.status !== "loaded_cargo"));
    // Casualty scaling affects the subsequent roll, never the declaration threshold.
    return participants.length > 0 && participants.every(u => !u ||
      (u.role === role && (space ? u.spaceCombat : u.environCombat) >= 3));
  }

  const corrections = catalog.ruleset.corrections;
  const maintenance = corrections.driftAllowsMaintenanceActions ?? corrections.clarificationProfile !== "strict_baseline";
  const character = (op: Area["operatives"][number]) => resolveCharacterDef(catalog, op);
  const active = (op: Area["operatives"][number]) => op.role === role && !op.disabledThisPhase &&
    (op.lane === "mission_stack" || op.lane === "military_stack");

  function repairs() {
    const choices: { repairer: Draft; itemId: string; itemKind: string; automatic: boolean }[] = [];
    for (const area of areas) {
      if ((area.kind === "drift" && !maintenance) ||
          (ctx["environId"] && (area.kind !== "environ" || area.id !== ctx["environId"])) ||
          (ctx["planetId"] && (area.kind === "environ" ? parent(area.id)?.id : area.id) !== ctx["planetId"])) continue;
      const ops = area.stack.operatives.filter(active);
      for (const op of ops) {
        if (ctx["eligibleOperativeIds"] && !offered(op.id, ctx["eligibleOperativeIds"])) continue;
        const repairer = { kind: "operative", operativeId: op.id };
        const automatic = !!character(op)?.autoRepairAllStacked;
        if (role === "insurgent") for (const owner of ops) {
          if (owner.id !== op.id && (!automatic || op.lane !== owner.lane ||
              ("currentMilitaryUnitId" in op ? op.currentMilitaryUnitId : null) !==
              ("currentMilitaryUnitId" in owner ? owner.currentMilitaryUnitId : null))) continue;
          for (const itemId of owner.ownedPossessionIds ?? []) {
            const def = catalog.possessions.find(p => p.id === itemId);
            if (def?.lifecycleMode === "repairable" && !def.nonRepairable &&
                offered(itemId, slice.inoperativePossessionIds ?? ctx["possessionIds"]) &&
                (!ctx["possessionIds"] || offered(itemId, ctx["possessionIds"])))
              choices.push({ repairer, itemId, itemKind: "possession", automatic });
          }
        }
        const itemId = op.transportId;
        if (itemId && op.transportDamaged && catalog.transports.some(t => t.id === itemId && !t.nonRepairable))
          choices.push({ repairer, itemId, itemKind: "transport", automatic });
      }
      for (const tr of area.stack.transports ?? []) {
        const itemId = tr.transportId ?? tr.id, unitId = tr.currentMilitaryUnitId;
        if (!itemId || tr.role !== role || !tr.damaged || !catalog.transports.some(t => t.id === itemId && !t.nonRepairable)) continue;
        if (unitId && units.get(unitId)?.area === area && ours(unitId) && units.get(unitId)?.unit.unitClass === "elite")
          choices.push({ repairer: { kind: "elite_unit", unitId }, itemId, itemKind: "transport", automatic: false });
      }
    }
    return choices;
  }
  const repairChoices = kind === "province.repairPossession" ? repairs() : [];
  const home = ctx["environId"];
  const grantId = ctx["sovereignId"] ?? catalog.sovereigns?.find(s => s.homeEnvironId === home &&
    sovereigns.some(active => active.id === s.id && active.environId === home))?.id;
  function grant(d: Draft) {
    const env = parent(home)?.environs.find(e => e.id === home);
    if (!env || (ctx["planetId"] && parent(home)?.id !== ctx["planetId"]) ||
        !onlyKeys(d, "role", "sovereignId", "environId", "purchases") || d["role"] !== role ||
        d["sovereignId"] !== grantId || d["environId"] !== home || !Array.isArray(d["purchases"]) ||
        !sovereigns.some(s => s.id === grantId && s.environId === home) ||
        !catalog.sovereigns?.some(s => s.id === grantId && s.homeEnvironId === home &&
          s.sovereignConfig.alignmentEligibility.includes(role))) return false;
    let budget = BigInt(env.resourceRating), slots = freeSlots(env.id);
    const seen = new Set<string>(), used = { ...economy?.purchasedCaps?.[role] };
    const pool = economy?.unitPoolRemaining ?? economy?.poolRemainingByTemplate;
    for (const line of d["purchases"]) {
      if (!onlyKeys(line, "unitTemplateId", "count")) return false;
      const key = line["unitTemplateId"], n = line["count"];
      const t = id(key) && templates.get(key);
      if (!t || !take(seen, [t.id]) || !natural(n) || !n || n > 250 || n > (pool?.[t.id] ?? 0) ||
          t.role !== role || !t.availableTiers.includes("province") || !templateSupportsEnvironType(t, env.environType) ||
          !unitCanOccupySurface(t) || (t.recruitmentSources && !t.recruitmentSources.includes("sovereign_local")) ||
          (role === "insurgent" && (t.unitClass === "elite" ||
            (!env.resourceStarred && t.spaceCombat === 3 && [2, 4].includes(t.environCombat))))) return false;
      budget -= BigInt(n) * BigInt(t.forcePointCost);
      if (t.unitClass !== "specialist_ambush") slots -= n;
      for (const tag of ["elite", "specialist_ambush", "atrocity"] as const) {
        if (tag === "atrocity" ? !t.atrocityCapabilities?.length : t.unitClass !== tag) continue;
        const cap = catalog.specialPurchaseCapsByRole?.[role]?.[tag];
        used[tag] = (used[tag] ?? 0) + n;
        if (used[tag] > (cap ?? (tag === "atrocity" && cap === undefined ? 0 : Infinity))) return false;
      }
    }
    return budget >= 0n && slots >= 0;
  }

  function pilotEligible(d: Draft, rescue: boolean) {
    const area = actorArea(d["pilotId"]), op = observedActor(d["pilotId"]);
    const def = op && character(op);
    const tr = area?.stack.transports?.find(t => (t.id ?? t.transportId) === d["transportId"]);
    return !!area && area.kind !== "drift" && !!op && !!def && active(op) && !op.transportDamaged &&
      (!tr || (!tr.damaged && tr.role === role && tr.ownerOperativeId === op.id)) &&
      !!op.transportId && op.transportId === d["transportId"] && catalog.transports.some(t => t.id === op.transportId) &&
      getEffectiveOperativeStat({ wounds: op.wounds, activeModifiers: op.statModifiers ?? [] }, def, "navigation") >= (rescue ? 2 : 1);
  }

  function publicSite(e: unknown) {
    const p = parent(e);
    return !!p && matches(e, "environId") && matches(p.id, "planetId") &&
      offered(e, ctx["eligibleEnvironIds"] ?? [ctx["environId"]]) &&
      !catalog.systems.find(s => s.id === system(p.id))?.hqForbidden &&
      !Object.values(catalog.populationHomeworlds ?? {}).some(ids => ids.includes(p.id)) &&
      p.environs.find(a => a.id === e)?.isHqEligible !== false;
  }

  function canPass() {
    if (ctx["mandatory"] === true || ctx["canPass"] === false) return false;
    switch (kind) {
      case "province.purchaseUnits": return !(setup && role === "hegemony" && natural(fp) && fp > 0 &&
        [...templates.values()].some(t => t.forcePointCost <= fp && t.role === role && t.availableTiers.includes("province") &&
          (t.purchasableEnvironTypes ?? [t.environAffinity]).some(environType => purchase({ role, source: "setup_fp",
            purchases: [{ unitTemplateId: t.id, count: 1, environType }] }))));
      case "province.repairPossession": return ctx["canPass"] === true || Array.isArray(ctx["eligibleOperativeIds"]) ||
        Array.isArray(ctx["possessionIds"]) || repairChoices.length > 0;
      case "province.orbitalRescue": return !!planet(ctx["planetId"]);
      case "province.summonSovereign": return grant({ role, sovereignId: grantId, environId: home, purchases: [] });
      case "hq.sweep": case "hq.initiateRelocation": return catalog.ruleset.hqMode === "relocatable_extension" &&
        role === (kind === "hq.sweep" ? "hegemony" : "insurgent");
      case "province.upgradePdb": return !setup;
      case "space.declareBattle": return ctx["targetKind"] !== "interception";
      case "space.hyperjump": case "ops.move": return !roster?.committedPersonalEntryOrders?.length;
      case "space.move": case "space.interceptEntryExit": case "space.interceptStationary":
      case "space.nameLeader": case "space.combatPosture": case "space.rakeFire": case "space.reorganizeOrbit":
      case "space.loadTransport": case "space.unloadTransport": case "space.transferCharacters":
      case "landing.surfaceMove": case "landing.determinedAssault": return true;
      default: return false;
    }
  }

  function battleAllowed(p: string, target: unknown) {
    if (slice.openFleetBattleFoughtPlanetIds?.includes(p) || !matches(target, "targetKind") ||
        !offered(target, ["interception", "open_fleet", "pdb"])) return false;
    const unified = catalog.ruleset.variantFlags.unifiedOrbitalBattlesAndPdbParticipation;
    const box = slice.orbits?.[p];
    if (unified && box?.interceptionStack && target !== "interception") return false;
    if (ctx["attackerRole"] !== undefined && ctx["attackerRole"] !== role) return false;
    return eligible === undefined || (ids(eligible, true) && eligible.some(k => {
      const candidate = units.get(k);
      return !candidate || (candidate.area.id === p && candidate.unit.role === role &&
        candidate.unit.status === "in_orbit" && ordinary(candidate.unit) && candidate.unit.spaceCombat > 0 &&
        (unified || candidate.area.intercepted === (target === "interception")));
    }));
  }

  function valid(d: Draft): boolean {
    if (!record(d) || role !== view.viewerRole || (ctx["role"] !== undefined && ctx["role"] !== role)) return false;
    if (kind === "province.purchaseUnits" && (!natural(fp) || ctx["turn"] !== view.turn || ctx["role"] !== role))
      return false;
    if (kind === "hq.sweep" && d["pass"] === true && "environId" in d)
      return canPass() && onlyKeys(d, "pass", "environId") && publicSite(d["environId"]);
    if (d["pass"] !== undefined) return onlyKeys(d, "pass") && d["pass"] === true && canPass();
    const p = d["planetId"], battle = d["battleId"];
    const atPlanet = matches(p, "planetId") && !!planet(p);
    switch (kind) {
      case "province.repairPossession": {
        const r = d["repairer"], items = d["declaredItemIds"] ?? [];
        if (!onlyKeys(d, "repairer", "itemId", "itemKind", "declaredItemIds") || !record(r) || !ids(items)) return false;
        const same = (o: typeof repairChoices[number]) => onlyKeys(r, ...Object.keys(o.repairer)) &&
          Object.entries(o.repairer).every(([k,v]) => r[k] === v);
        return repairChoices.some(o => same(o) && o.itemId === d["itemId"] && o.itemKind === d["itemKind"]) &&
          items.every(k => repairChoices.some(o => same(o) && o.automatic && o.itemKind === "possession" && o.itemId === k));
      }
      case "province.summonSovereign": return grant(d);
      case "province.orbitalRescue": {
        const area = actorArea(d["pilotId"]), passengers = d["passengerIds"];
        return onlyKeys(d, "planetId", "pilotId", "transportId", "passengerIds") && id(p) && atPlanet &&
          matches(d["pilotId"], "pilotId") && matches(d["transportId"], "transportId") &&
          area?.kind === "orbit" && area.id === p && pilotEligible(d, true) &&
          (!corrections.enforceSingleOrbitalRescuePerOrbit || !(slice.orbits?.[p]?.orbitalRescueUsedThisPhase ||
            slice.planetsById?.[p]?.orbitalRescueUsedThisPhase || ctx["orbitalRescueUsedThisPhase"])) &&
          areas.some(a => a.kind === "orbit" && a.id === p && a.stack.operatives.some(o => o.role === role && o.lane === "prisoner")) &&
          ids(passengers) && passengers.length + 2 <= (catalog.transports.find(t => t.id === d["transportId"])?.passengers ?? 0) &&
          passengers.every(k => k !== d["pilotId"] && area.stack.operatives.some(o => o.id === k && active(o)) &&
            (!ctx["eligibleOperativeIds"] || offered(k, ctx["eligibleOperativeIds"])));
      }
      case "hq.initiateRelocation": {
        if (d["relocate"] === false) return canPass() && onlyKeys(d, "relocate");
        const hq = slice.hq, e = d["destinationEnvironId"], dest = parent(e);
        if (role !== "insurgent" || catalog.ruleset.hqMode !== "relocatable_extension" ||
            hq?.mode !== "relocatable_extension" || hq.role !== role || hq.destroyed || hq.inTransit ||
            hq.inTransitDestinationPlanetId || hq.cooldownRemainingPlayerTurns || !hq.locationEnvironId ||
            (economy?.forcePointsByRole?.insurgent ?? hq.privateBalance ?? 0) < getHqRelocationCost("province") ||
            !dest || !publicSite(e) || e === hq.locationEnvironId || dest.id !== d["destinationPlanetId"] ||
            !onlyKeys(d, "relocate", "destinationPlanetId", "destinationEnvironId", "transportId", "pilotId",
              "attemptBreakOffOnDeparture", "attemptBreakOffOnArrival") || d["relocate"] !== true ||
            !pilotEligible(d, false) || ["attemptBreakOffOnDeparture", "attemptBreakOffOnArrival"].some(k =>
              k in d && typeof d[k] !== "boolean")) return false;
        const from = system(hq.locationPlanetId), to = system(dest.id);
        return !!from && !!to && findShortestSpaceRoute(catalog.systems, from, to).reachable &&
          !areas.find(a => a.id === e)?.stack.military.some(m => m.role === "hegemony");
      }
      case "hq.sweep": {
        const e = d["environId"], mode = d["mode"], ops = d["operativeIds"];
        const stack = areas.find(a => a.kind === "environ" && a.id === e)?.stack;
        const items = "declaredItemIds" in d ? d["declaredItemIds"] : [];
        if (!onlyKeys(d, "environId", "mode", "operativeIds", "declaredItemIds") || !id(e) || !publicSite(e) ||
            role !== "hegemony" || catalog.ruleset.hqMode !== "relocatable_extension" || !stack || !ids(items) ||
            slice.closedHqSweepEnvironIds?.includes(e) || (mode !== "character" && mode !== "military") ||
            slice.hqSearchGroupsUsedThisPhase?.includes(e + "::" + mode)) return false;
        if (mode === "military") return !("operativeIds" in d) && !items.length && stack.military.some(m => m.role === role);
        return ids(ops, true) && ops.every(k => stack.operatives.some(o => o.id === k && active(o)) &&
          !slice.searchersConsumedThisPhase?.includes(k) && (!ctx["searcherIds"] || offered(k, ctx["searcherIds"]))) &&
          items.every(k => searchItems?.(e, ops).includes(k));
      }
      case "province.purchaseUnits": return purchase(d);
      case "province.upgradePdb": return upgrade(d);
      case "province.deployReinforcements": return deploy(d);
      case "hq.setupSelect": return role === "insurgent" && onlyKeys(d, "planetId", "environId") && atPlanet &&
        offered(d["environId"], ctx["eligibleEnvironIds"]) && parent(d["environId"])?.id === p;
      case "space.hyperjump": case "space.recoverDrift": case "space.move": return flight(d);
      case "ops.move": {
        if (d["mode"] !== "foot") return flight(d);
        const from = d["originEnvironId"], to = d["destinationEnvironId"], group = d["passengerIds"];
        return onlyKeys(d, "mode", "passengerIds", "originEnvironId", "destinationEnvironId") && from !== to &&
          !!parent(from) && parent(from) === parent(to) && ids(group, true) && group.every(k => {
            const op = observedActor(k);
            return op?.role === role && op.lane === "mission_stack" && !op.disabledThisPhase && op.environId === from &&
              !slice.movedOperativeIds?.includes(k) && !offered(k, ctx["movedEntityIds"]);
          });
      }
      case "space.interceptEntryExit": case "space.interceptStationary": {
        const stationary = kind === "space.interceptStationary";
        const target = d["targetStackId"], interceptors = d["interceptorUnitIds"];
        if (!atPlanet || !subset(interceptors, eligible, true) || interceptors.some(k => {
              const ship = units.get(k);
              return slice.interceptionConsumedUnitIdsThisTurn?.includes(k) || (ship && (!ours(k) || ship.area.id !== p ||
                ship.area.intercepted || ship.unit.status !== "in_orbit" || !ship.unit.mobile ||
                (ordinary(ship.unit) && ship.unit.spaceCombat < 1)));
            }) ||
            interceptors.every(k => units.get(k)?.unit.unitClass === "specialist_ambush")) return false;
        if (stationary) return catalog.ruleset.allowStationaryOrbitalInterception !== false &&
          onlyKeys(d, "planetId", "interceptorUnitIds", "targetStackId") &&
          offered(target, ctx["eligibleTargetStackIds"]) && /^vh_t_[1-9][0-9]{0,7}$/.test(target);
        return onlyKeys(d, "planetId", "interceptorUnitIds", "enteringStackId", "crossingId") &&
          (id(ctx["enteringStackId"]) || id(ctx["crossingId"])) &&
          d["enteringStackId"] === ctx["enteringStackId"] && d["crossingId"] === ctx["crossingId"];
      }
      case "space.declareBattle":
        return onlyKeys(d, "planetId", "targetKind") && atPlanet && id(p) &&
          battleAllowed(p, d["targetKind"]);
      case "space.nameLeader":
        return onlyKeys(d, "battleId", "leaderId", "declaredItemIds") && id(battle) && battle === ctx["battleId"] &&
          (d["leaderId"] === null || offered(d["leaderId"], ctx["eligibleOperativeIds"])) &&
          (d["declaredItemIds"] === undefined || (ids(d["declaredItemIds"]) && d["declaredItemIds"].every(k =>
            !slice.inoperativePossessionIds?.includes(k) && catalog.possessions.some(t => t.id === k))));
      case "space.combatPosture":
        if (!id(battle) || battle !== ctx["battleId"] || !matches(d["mode"], "mode")) return false;
        return d["mode"] === "pdb_aid_for_fleet" ?
          onlyKeys(d, "battleId", "mode", "usePdbAid") && typeof d["usePdbAid"] === "boolean" :
          d["mode"] === "fleet_aid_for_pdb" && onlyKeys(d, "battleId", "mode", "aidingUnitIds") &&
          subset(d["aidingUnitIds"], eligible) && d["aidingUnitIds"].every(k => {
            const u = units.get(k)?.unit;
            return !u || (ordinary(u) && u.role === role && u.status === "in_orbit");
          });
      case "space.allocateLosses": return loss(d);
      case "space.fleetDetachAttack":
        return atPlanet && matches(d["targetTransportId"], "transportId") &&
          onlyKeys(d, "planetId", "targetTransportId", "attemptBreakOff", "withdrawRequested") &&
          (typeof d["attemptBreakOff"] === "boolean" || typeof d["withdrawRequested"] === "boolean") &&
          (d["attemptBreakOff"] === undefined || d["withdrawRequested"] === undefined ||
            d["attemptBreakOff"] === d["withdrawRequested"]);
      case "space.rakeFire":
        return atPlanet && onlyKeys(d, "planetId", "crossingId", "fire") &&
          d["crossingId"] === ctx["crossingId"] && typeof d["fire"] === "boolean";
      case "space.reorganizeOrbit": return atPlanet && onlyKeys(d, "planetId");
      case "space.loadTransport": case "space.unloadTransport": return transport(d);
      case "space.transferCharacters": return transfer(d);
      case "landing.surfaceMove": return landing(d);
      case "landing.blockadeSelect": {
        const order = d["landingPriorityOrder"];
        return atPlanet && onlyKeys(d, "planetId", "landingPriorityOrder") &&
          subset(order, ctx["landingUnitIds"] ?? eligible, true) && order.every(k => {
            const u = units.get(k)?.unit;
            return !u || (u.role === role && unitCanDescendFromOrbitToSurface(u, u));
          });
      }
      case "combat.declare": case "landing.determinedAssault": return assault(d);
      default: return false;
    }
  }

  if (valid({ pass: true })) option("Pass", { pass: true });
  const planetId = ctx["planetId"], battleId = ctx["battleId"];
  const suggest = (label: string, data: Draft) => { if (valid(data)) option(label, data); };
  if (kind === "province.repairPossession") for (const { repairer, itemId, itemKind } of repairChoices)
    suggest(itemId, { repairer, itemId, itemKind });
  if (kind === "province.summonSovereign") for (const t of templates.values())
    suggest(t.name, { role, sovereignId: grantId, environId: home, purchases: [{ unitTemplateId: t.id, count: 1 }] });
  if (kind === "hq.sweep") for (const a of areas) if (a.kind === "environ") {
    suggest(a.id, { environId: a.id, mode: "military" });
    for (const o of a.stack.operatives) suggest(o.id, { environId: a.id, mode: "character", operativeIds: [o.id] });
  }
  if (kind === "province.orbitalRescue" || kind === "hq.initiateRelocation")
    for (const a of areas) for (const op of a.stack.operatives) if (op.transportId && active(op)) {
      const pilot = { pilotId: op.id, transportId: op.transportId };
      if (kind === "province.orbitalRescue") suggest(op.id, { ...pilot, planetId: a.id, passengerIds: [] });
      else if (ids(ctx["eligibleEnvironIds"])) for (const e of ctx["eligibleEnvironIds"])
        suggest(e, { ...pilot, relocate: true, destinationEnvironId: e, destinationPlanetId: parent(e)?.id });
    }
  if (kind === "province.purchaseUnits") {
    const source = setup ? "setup_fp" : role === "hegemony" ? "turn_fp" : "off_map_fp";
    for (const t of templates.values()) for (const terrain of t.purchasableEnvironTypes ?? [t.environAffinity]) {
      const line = { unitTemplateId: t.id, count: 1, ...(terrain && { environType: terrain }) };
      suggest(t.name + (terrain ? " (" + terrain + ")" : ""), { role, source, purchases: [line] });
    }
  }
  if (kind === "province.upgradePdb" && ids(ctx["eligiblePdbPlanetIds"]))
    for (const key of ctx["eligiblePdbPlanetIds"]) for (const action of ["place_up", "raise_level", "reduce_level"])
      suggest(key + " " + action, { role, planetId: key, action });
  if (kind === "space.interceptEntryExit") {
    const { enteringStackId, crossingId } = ctx;
    suggest("Intercept", { planetId, interceptorUnitIds: eligible, ...(id(enteringStackId) && { enteringStackId }),
      ...(id(crossingId) && { crossingId }) });
  }
  if (kind === "space.declareBattle")
    for (const targetKind of ["interception", "open_fleet", "pdb"]) suggest(targetKind, { planetId, targetKind });
  if (kind === "space.combatPosture") {
    suggest("Commit base", { battleId, mode: "pdb_aid_for_fleet", usePdbAid: true });
    suggest("Commit fleet", { battleId, mode: "fleet_aid_for_pdb", aidingUnitIds: eligible });
  }
  if (kind === "space.fleetDetachAttack") for (const attemptBreakOff of [true, false])
    suggest(attemptBreakOff ? "Break off" : "Continue", { planetId, targetTransportId: ctx["transportId"], attemptBreakOff });
  if (kind === "space.rakeFire") suggest("Fire", { planetId, ...(ctx["crossingId"] !== undefined &&
    { crossingId: ctx["crossingId"] }), fire: true });
  if (kind === "space.reorganizeOrbit") suggest("Reorganize", { planetId });
  if (kind === "landing.blockadeSelect")
    suggest("Keep order", { planetId, landingPriorityOrder: ctx["landingUnitIds"] ?? eligible });
  if (kind === "hq.setupSelect" && ids(ctx["eligibleEnvironIds"]))
    for (const environId of ctx["eligibleEnvironIds"]) option(environId, { planetId: parent(environId)?.id, environId });
  if (kind === "space.interceptStationary" && ids(ctx["eligibleTargetStackIds"]))
    for (const targetStackId of ctx["eligibleTargetStackIds"]) {
      const data = { planetId, targetStackId, interceptorUnitIds: eligible };
      if (valid(data)) option("Intercept", data);
    }
  if (kind === "space.nameLeader" && ids(ctx["eligibleOperativeIds"]))
    for (const leaderId of ctx["eligibleOperativeIds"]) option(leaderId, { battleId, leaderId });
  if (kind === "landing.determinedAssault") {
    const data = { declare: true, ...(battleId !== undefined && { battleId }) };
    if (valid(data)) {
      const total = ctx["totalStrength"];
      const scaled = catalog.ruleset.variantFlags.largeBattleCasualtyScaling;
      const factor = natural(total) ? provinceLossMultiplier(BigInt(total), scaled, true) : undefined;
      option("Declare determined assault" + (factor ? " (" + factor + "× losses)" : ""), data);
    }
  }
  return { mode: "composed", builder: {
    kind,
    describe(draft) {
      const canCommit = valid(draft);
      return { step: kind, options, canCommit, ...(!canCommit && { commitDisabledReason: "Invalid selection for " + kind }) };
    },
    build(draft): GameAction | null {
      if (!valid(draft)) return null;
      if (draft["pass"] && kind === "hq.initiateRelocation") return { kind, payload: { relocate: false } };
      if (draft["pass"] && kind === "province.summonSovereign")
        return { kind, payload: { role, sovereignId: grantId, environId: home, purchases: [] } };
      if (kind === "province.purchaseUnits" && Array.isArray(draft["purchases"]) && !draft["purchases"].length)
        return { kind, payload: { pass: true } };
      if (kind === "space.fleetDetachAttack" && draft["attemptBreakOff"] !== undefined)
        return { kind, payload: { ...draft, withdrawRequested: draft["attemptBreakOff"] } };
      return { kind, payload: { ...draft } };
    },
  } };
}
