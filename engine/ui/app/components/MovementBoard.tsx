import { resolveCharacterDefById } from "../../../core/character-resolve.js";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import type { ObservedOperative } from "../../../core/projection/types.js";
import type { CharacterDef, TransportDef } from "../../../core/campaign.js";
import { computeEvasionRating } from "../../../rules/queries/tables.js";
import {
  forecastDestinationMissions,
  type DestinationMissionForecast,
} from "../../view-model/mission-dossier.js";
import { Portrait } from "./Artwork.js";
import { dragSource } from "./drag.js";
import "../../styles/movement.css";

export interface MoverInfo {
  readonly key: string;
  readonly kind: "transport" | "foot" | "military";
  readonly label: string;
  readonly origin: string;
  readonly operative?: CharacterDef | undefined;
  readonly observedOp?: ObservedOperative | undefined;
  readonly transport?: TransportDef | undefined;
  readonly transportDamaged?: boolean | undefined;
  readonly unitName?: string | undefined;
  readonly unitSp?: number | undefined;
}

export function computeEffectiveEvasion(
  ship: TransportDef,
  pilot: CharacterDef | undefined,
  damaged = false,
): number {
  const nav = Math.max(1, pilot?.navigation ?? 1);
  const base = computeEvasionRating(ship.maneuver, nav, ship.ignorePilotNavCap === true);
  return Math.max(1, base - (damaged ? 1 : 0));
}

export function moverForRoute(
  data: Readonly<Record<string, unknown>> | undefined,
  catalog: PublicCatalog,
  view: ObservedState,
): MoverInfo | undefined {
  const source = data?.["originEnvironId"];
  if (typeof source !== "string") return;
  const here = catalog.systems.flatMap(s => s.planets).flatMap(p => p.environs).find(e => e.id === source);
  if (!here) return;
  const origin = here.name;
  const obsEnv = view.planets?.flatMap(p => p.environs).find(e => e.id === source);

  switch (data?.["mode"]) {
    case "transport": {
      const ship = catalog.transports.find(t => t.id === data["transportId"]);
      const pilotId = typeof data["pilotId"] === "string" ? data["pilotId"] : undefined;
      const pilot = pilotId ? resolveCharacterDefById(catalog, pilotId) : undefined;
      const obsOp = pilotId ? obsEnv?.operatives.find(o => o.id === pilotId) : undefined;
      if (ship) {
        return {
          key: "ship-" + ship.id,
          kind: "transport",
          label: "Fly " + ship.name,
          origin,
          operative: pilot,
          observedOp: obsOp,
          transport: ship,
          transportDamaged: obsOp?.transportDamaged === true,
        };
      }
      break;
    }
    case "foot": {
      const walkers = data["passengerIds"];
      const opId = Array.isArray(walkers) && typeof walkers[0] === "string" ? walkers[0] : undefined;
      const op = opId ? resolveCharacterDefById(catalog, opId) : undefined;
      const obsOp = opId ? obsEnv?.operatives.find(o => o.id === opId) : undefined;
      if (op) {
        return {
          key: "walk-" + op.id,
          kind: "foot",
          label: "Walk " + op.name,
          origin,
          operative: op,
          observedOp: obsOp,
        };
      }
      break;
    }
    case "military_escort": {
      const ids = data["escortUnitIds"];
      const unit = obsEnv?.military.find(
        u => u.kind === "revealed_unit" && Array.isArray(ids) && u.unitId === ids[0],
      );
      if (unit?.kind === "revealed_unit") {
        const template = catalog.units.find(t => t.id === unit.templateId);
        const ordinal = obsEnv!.military
          .filter(u => u.kind === "revealed_unit" && u.templateId === unit.templateId)
          .indexOf(unit);
        return {
          key: "march-" + unit.unitId,
          kind: "military",
          label: (template?.name ?? "Unit") + " · " + (ordinal + 1),
          origin,
          unitName: template?.name ?? "Unit",
          unitSp: unit.environCombat,
        };
      }
    }
  }
  return undefined;
}

export function extractLandingOperativeIds(prompt: VisiblePrompt | null): string[] {
  if (!prompt) return [];
  const ctx = prompt.context;
  const ids = new Set<string>();
  if (typeof ctx["pilotId"] === "string") ids.add(ctx["pilotId"]);
  if (Array.isArray(ctx["memberIds"])) {
    for (const id of ctx["memberIds"]) if (typeof id === "string") ids.add(id);
  }
  if (Array.isArray(ctx["remainingArrivals"])) {
    for (const rec of ctx["remainingArrivals"] as readonly { operativeId?: unknown }[]) {
      if (typeof rec?.operativeId === "string") ids.add(rec.operativeId);
    }
  }
  return [...ids];
}

export function extractMovingOperativeIds(
  data: Readonly<Record<string, unknown>> | undefined,
  prompt: VisiblePrompt | null,
): string[] {
  if (data?.["sharedLanding"] === true || (!data?.["originEnvironId"] && prompt?.context["hasInTransitOperatives"] === true)) {
    return extractLandingOperativeIds(prompt);
  }
  const ids = new Set<string>();
  if (typeof data?.["pilotId"] === "string") ids.add(data["pilotId"]);
  if (Array.isArray(data?.["passengerIds"])) {
    for (const id of data["passengerIds"]) if (typeof id === "string") ids.add(id);
  }
  return [...ids];
}

export function moveDestinationDetail(
  data: Readonly<Record<string, unknown>> | undefined,
  observed: ObservedState,
  catalog: PublicCatalog,
  prompt: VisiblePrompt | null = null,
): string | undefined {
  const destId = typeof data?.["destinationEnvironId"] === "string"
    ? data["destinationEnvironId"]
    : typeof data?.["environId"] === "string"
      ? data["environId"]
      : null;
  if (!destId) return undefined;

  const destPlanetDef = catalog.systems.flatMap(s => s.planets).find(p => p.environs.some(e => e.id === destId));
  const destEnvDef = destPlanetDef?.environs.find(e => e.id === destId);
  const destPlanetObs = observed.planets?.find(p => p.id === destPlanetDef?.id);
  const destEnvObs = destPlanetObs?.environs.find(e => e.id === destId);
  if (!destEnvDef || !destPlanetDef) return undefined;

  const originId = typeof data?.["originEnvironId"] === "string" ? data["originEnvironId"] : null;
  const originPlanetId = originId
    ? catalog.systems.flatMap(s => s.planets).find(p => p.environs.some(e => e.id === originId))?.id ?? null
    : null;
  const mode = typeof data?.["mode"] === "string" ? data["mode"] : null;

  const parts: string[] = [`${destEnvDef.environType} · Size ${destEnvDef.size}`];

  if (mode === "foot" || mode === "military_escort") {
    parts.push("Surface move · no detection");
  } else if (originPlanetId !== null && originPlanetId === destPlanetDef.id) {
    parts.push("Same planet · no detection");
  } else if (destPlanetObs) {
    const enemyBaseUp =
      destPlanetObs.actualController !== null &&
      destPlanetObs.actualController !== observed.viewerRole &&
      destPlanetObs.pdbStatus === "up" &&
      destPlanetObs.pdbLevel > 0;
    if (enemyBaseUp) {
      parts.push(`Enemy Defense L${destPlanetObs.pdbLevel} UP · detection check`);
    } else {
      parts.push("No active enemy defense");
    }
  }

  if (destEnvObs) {
    const enemyUnits = destEnvObs.military.reduce(
      (n, m) => (m.role !== observed.viewerRole ? n + (m.kind === "revealed_unit" ? 1 : m.count) : n),
      0,
    );
    const friendlyOps = destEnvObs.operatives.filter(
      o => o.role === observed.viewerRole && (o.lane === "mission_stack" || o.lane === "military_stack"),
    ).length;
    if (friendlyOps > 0) parts.push(`${friendlyOps} friendly ${friendlyOps === 1 ? "op" : "ops"}`);
    if (enemyUnits > 0) parts.push(`${enemyUnits} enemy unit${enemyUnits === 1 ? "" : "s"}`);
  }

  const movingOps = extractMovingOperativeIds(data, prompt);
  if (movingOps.length > 0 || mode !== "military_escort") {
    const forecast = forecastDestinationMissions(observed, catalog, destId, movingOps);
    if (forecast && (forecast.eligible.length > 0 || forecast.unknown.length > 0)) {
      const top = [
        ...forecast.eligible.slice(0, 4).map(m => `${m.code} ${m.hitChancePct}%`),
        ...forecast.unknown.slice(0, 2).map(m => `${m.code} Unknown`),
      ].join(" · ");
      parts.push(`Missions: ${top}`);
    }
  }

  return parts.join(" · ");
}

export function DestinationMissionForecastCard({
  forecast,
}: {
  readonly forecast: DestinationMissionForecast;
}) {
  return (
    <section
      class="sp-move-mission-forecast"
      data-testid="move-mission-forecast"
      aria-label={`Mission likelihoods at ${forecast.environName}`}
    >
      <header class="sp-move-forecast-head">
        <div>
          <span class="sp-move-forecast-kicker">Mission Likelihoods Here</span>
          <strong>
            {forecast.planetName} · {forecast.environName}
          </strong>
        </div>
        <span class="sp-spec-chip sp-spec-eva">
          {forecast.actionSection} · {forecast.baseDraws} base draw{forecast.baseDraws === 1 ? "" : "s"}
        </span>
      </header>
      <small class="sp-muted">
        {forecast.locationOnly
          ? "Base-draw deck estimate (no friendly operatives here yet; bonus draws add on top)."
          : forecast.crewCount === 0
            ? "Camp-only base-draw deck estimate."
            : "Full-deck estimate with the eligible operatives here."}
      </small>

      {forecast.eligible.length > 0 ? (
        <ul class="sp-move-forecast-list">
          {forecast.eligible.map((item) => {
            const tone =
              item.hitChancePct >= 65 ? "high" : item.hitChancePct >= 40 ? "mid" : "low";
            const unitLabel = item.drawMode === "dice_table" ? "dice outcomes" : "cards";
            return (
              <li key={item.code} class="sp-move-forecast-item">
                <div class="sp-move-forecast-row">
                  <b class="sp-mission-code-badge">{item.code}</b>
                  <span class="sp-move-forecast-name">
                    <strong>{item.name}</strong>
                    <small>
                      {item.baseDraws} base
                      {item.bonusDraws > 0 ? ` + ${item.bonusDraws} bonus` : ""}
                      {" · "}
                      {item.deckMatches}/{item.deckTotal} {unitLabel}
                      {item.note ? ` · ${item.note}` : ""}
                    </small>
                  </span>
                  <span class="sp-move-forecast-pct" data-tone={tone}>
                    ~{item.hitChancePct}%
                  </span>
                </div>
                <div class="sp-move-forecast-bar" aria-hidden="true">
                  <span style={{ width: `${item.hitChancePct}%` }} data-tone={tone} />
                </div>
              </li>
            );
          })}
        </ul>
      ) : forecast.unknown.length === 0 ? (
        <p class="sp-muted">No missions eligible with this group at this location.</p>
      ) : null}

      {forecast.unknown.length > 0 && (
        <ul class="sp-move-forecast-list sp-move-unknown-list" data-testid="move-forecast-unknown">
          {forecast.unknown.map((item) => (
            <li key={item.code} class="sp-move-forecast-item">
              <div class="sp-move-forecast-row">
                <b class="sp-mission-code-badge">{item.code}</b>
                <span class="sp-move-forecast-name">
                  <strong>{item.name}</strong>
                  <small>{item.drawMode === "dice_table" ? "36-row dice table" : "Action deck"}</small>
                </span>
                <span class="sp-move-forecast-pct" data-tone="low">
                  {item.reason}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}

      {forecast.blocked.length > 0 && (
        <details class="sp-move-forecast-blocked">
          <summary>Unavailable here ({forecast.blocked.length})</summary>
          <ul class="sp-move-forecast-list sp-move-blocked-list">
            {forecast.blocked.map((item) => {
              const unitLabel = item.drawMode === "dice_table" ? "dice outcomes" : "cards";
              return (
                <li key={item.code} class="sp-move-forecast-item sp-move-blocked-item">
                  <div class="sp-move-forecast-row">
                    <b class="sp-mission-code-badge">{item.code}</b>
                    <span class="sp-move-forecast-name">
                      <strong>{item.name}</strong>
                      <small>
                        {item.baseDraws} base
                        {item.bonusDraws > 0 ? ` + ${item.bonusDraws} bonus` : ""}
                        {" · "}
                        {item.deckMatches}/{item.deckTotal} {unitLabel}
                      </small>
                      <small class="sp-move-blocked-reason">
                        {item.blockedReason ?? "Unavailable"}
                      </small>
                    </span>
                    <span class="sp-move-forecast-pct" data-tone="low">
                      ~{item.hitChancePct}%
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </details>
      )}
    </section>
  );
}

export function PilotStatStrip({
  operative,
  observedOp,
  highlightNav = false,
}: {
  readonly operative: CharacterDef;
  readonly observedOp?: ObservedOperative | undefined;
  readonly highlightNav?: boolean;
}) {
  const wounds = observedOp?.wounds ?? 0;
  const effCombat = Math.max(0, operative.combat - wounds);
  return (
    <span class="sp-pilot-stats" aria-label={`Navigation ${operative.navigation}, Combat ${effCombat}, Intelligence ${operative.intelligence}, Diplomacy ${operative.diplomacy}, Leadership ${operative.leadership}`}>
      <span class={highlightNav ? "sp-stat-pill sp-stat-nav" : "sp-stat-pill"}>
        NAV <b>{operative.navigation}</b>
      </span>
      <span class="sp-stat-pill">CMB <b>{effCombat}</b></span>
      <span class="sp-stat-pill">INT <b>{operative.intelligence}</b></span>
      <span class="sp-stat-pill">DIP <b>{operative.diplomacy}</b></span>
      <span class="sp-stat-pill">LDR <b>{operative.leadership}</b></span>
      <span class="sp-stat-pill">END <b>{operative.endurance}</b></span>
      {wounds > 0 && <span class="sp-stat-pill sp-stat-warn">{wounds}W</span>}
      {observedOp?.detected && <span class="sp-stat-pill sp-stat-warn">Detected</span>}
    </span>
  );
}

export function ShipPilotSummary({
  ship,
  pilot,
  observedOp,
  assetMap,
  seatsText,
  damaged = false,
}: {
  readonly ship: TransportDef;
  readonly pilot: CharacterDef | undefined;
  readonly observedOp?: ObservedOperative | undefined;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly seatsText?: string;
  readonly damaged?: boolean;
}) {
  const portrait = pilot?.assetRefs?.portrait ? assetMap[pilot.assetRefs.portrait] : undefined;
  const evasion = computeEffectiveEvasion(ship, pilot, damaged);
  return (
    <div class="sp-pilot-card" data-testid="pilot-ship-card">
      <div class="sp-pilot-card-top">
        {portrait && <Portrait src={portrait} size={40} />}
        <div class="sp-pilot-card-id">
          <div class="sp-pilot-card-title">
            <strong>{ship.name}</strong>
            <span class="sp-ship-specs">
              <span class="sp-spec-chip">MAN <b>{ship.maneuver}</b></span>
              <span
                class="sp-spec-chip sp-spec-eva"
                title={
                  ship.ignorePilotNavCap
                    ? "Evasion = Ship Maneuver + Pilot Navigation"
                    : "Evasion = min(Maneuver, Navigation + 1) + min(Navigation, Maneuver + 1)"
                }
              >
                EVA <b>{evasion}</b>
              </span>
              <span class="sp-spec-chip">{seatsText ?? `${ship.passengers} seats`}</span>
              {damaged && <span class="sp-spec-chip sp-spec-danger">Damaged</span>}
            </span>
          </div>
          <div class="sp-pilot-name-row">
            <span>Pilot · <strong>{pilot?.name ?? "Pilot"}</strong></span>
            {ship.ignorePilotNavCap && <small class="sp-spec-note">No NAV cap</small>}
          </div>
        </div>
      </div>
      {pilot && <PilotStatStrip operative={pilot} observedOp={observedOp} highlightNav />}
    </div>
  );
}

export function LandingManifest({
  prompt,
  catalog,
  assetMap,
  canDrag,
  guidanceLead,
}: {
  readonly prompt: VisiblePrompt;
  readonly catalog: PublicCatalog;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly canDrag: boolean;
  readonly guidanceLead?: string | undefined;
}) {
  const ctx = prompt.context;
  const leadShip = catalog.transports.find(t => t.id === ctx["transportId"]);
  const leadPilotId = typeof ctx["pilotId"] === "string" ? ctx["pilotId"] : null;
  const leadPilot = leadPilotId ? resolveCharacterDefById(catalog, leadPilotId) : undefined;
  const memberIds = Array.isArray(ctx["memberIds"])
    ? (ctx["memberIds"] as unknown[]).filter((id): id is string => typeof id === "string")
    : [];
  const passengerIds = memberIds.filter(id => id !== leadPilotId);
  const grounded = Array.isArray(ctx["groundedTransportIds"])
    ? (ctx["groundedTransportIds"] as unknown[]).filter((id): id is string => typeof id === "string")
    : [];
  const arrivals = Array.isArray(ctx["remainingArrivals"])
    ? (ctx["remainingArrivals"] as readonly { operativeId?: string; transportId?: string }[])
    : [];

  return (
    <div
      class="sp-landing-manifest"
      data-testid="landing-party"
      {...dragSource("move", "flight", guidanceLead ?? leadShip?.name ?? "Landing party", canDrag)}
    >
      <header class="sp-landing-head">
        <span class="sp-landing-kicker">Orbital Landing Manifest</span>
        <span class="sp-landing-hint">
          {canDrag ? "Drag onto a map location or pick below" : "Choose a landing site below"}
        </span>
      </header>
      {leadShip ? (
        <ShipPilotSummary
          ship={leadShip}
          pilot={leadPilot}
          assetMap={assetMap}
          seatsText={`${memberIds.length}/${leadShip.passengers} aboard`}
        />
      ) : (
        <div class="sp-landing-fallback">
          <strong>{guidanceLead ?? "Landing party"}</strong>
        </div>
      )}
      {passengerIds.length > 0 && (
        <div class="sp-landing-crew">
          <small class="sp-crew-kicker">Passengers aboard {leadShip?.name ?? "lead ship"}</small>
          <div class="sp-crew-chips">
            {passengerIds.map(id => {
              const op = resolveCharacterDefById(catalog, id);
              if (!op) return null;
              const portrait = op.assetRefs?.portrait ? assetMap[op.assetRefs.portrait] : undefined;
              return (
                <span key={id} class="sp-crew-chip">
                  {portrait && <Portrait src={portrait} size={22} />}
                  <strong>{op.name}</strong>
                  <small>CMB {op.combat} · INT {op.intelligence} · DIP {op.diplomacy} · NAV {op.navigation}</small>
                </span>
              );
            })}
          </div>
        </div>
      )}
      {arrivals.length > 0 && (
        <div class="sp-landing-crew">
          <small class="sp-crew-kicker">Additional arriving flights (separate detection checks)</small>
          <div class="sp-crew-chips">
            {arrivals.map((rec, idx) => {
              const op = rec.operativeId ? resolveCharacterDefById(catalog, rec.operativeId) : undefined;
              const ship = rec.transportId && !grounded.includes(rec.transportId)
                ? catalog.transports.find(t => t.id === rec.transportId)
                : undefined;
              const portrait = op?.assetRefs?.portrait ? assetMap[op.assetRefs.portrait] : undefined;
              const eva = ship ? computeEffectiveEvasion(ship, op) : null;
              return (
                <span key={idx} class="sp-crew-chip">
                  {portrait && <Portrait src={portrait} size={22} />}
                  <strong>{op?.name ?? "Operative"}</strong>
                  {ship && <small>{ship.name} · MAN {ship.maneuver} · NAV {op?.navigation ?? 1} → EVA {eva}</small>}
                </span>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function MoverSelector({
  movers,
  activeMover,
  onSelectMover,
  kindFilter,
  onKindFilter,
  dockOpen,
  locked,
  assetMap,
}: {
  readonly movers: readonly MoverInfo[];
  readonly activeMover: string | null;
  readonly onSelectMover: (key: string | null) => void;
  readonly kindFilter: "all" | "transport" | "foot" | "military";
  readonly onKindFilter: (kind: "all" | "transport" | "foot" | "military") => void;
  readonly dockOpen: boolean;
  readonly locked: boolean;
  readonly assetMap: Readonly<Record<string, string>>;
}) {
  const hasTransport = movers.some(m => m.kind === "transport");
  const hasFoot = movers.some(m => m.kind === "foot");
  const hasMilitary = movers.some(m => m.kind === "military");
  const kindCount = Number(hasTransport) + Number(hasFoot) + Number(hasMilitary);
  const effectiveFilter =
    (kindFilter === "transport" && !hasTransport) ||
    (kindFilter === "foot" && !hasFoot) ||
    (kindFilter === "military" && !hasMilitary)
      ? "all"
      : kindFilter;
  const shown = effectiveFilter === "all" ? movers : movers.filter(m => m.kind === effectiveFilter);

  return (
    <section aria-label="Available moves" class="sp-movers sp-movers-rework" data-testid="movement-selector">
      <div class="sp-movers-top">
        <p>{dockOpen ? "Drag a unit or ship onto the map, or click one to filter its destinations." : "Select a ship or operative to inspect its stats and destinations."}</p>
        <div class="sp-movers-filter-row">
          <button type="button" class="sp-btn-xs" aria-pressed={!activeMover && effectiveFilter === "all"}
            onClick={() => { onKindFilter("all"); onSelectMover(null); }}>
            All routes ({movers.length})
          </button>
          {kindCount > 1 && hasTransport && (
            <button type="button" class="sp-btn-xs" aria-pressed={effectiveFilter === "transport"}
              onClick={() => { onKindFilter("transport"); onSelectMover(null); }}>
              Flights
            </button>
          )}
          {kindCount > 1 && hasFoot && (
            <button type="button" class="sp-btn-xs" aria-pressed={effectiveFilter === "foot"}
              onClick={() => { onKindFilter("foot"); onSelectMover(null); }}>
              On Foot
            </button>
          )}
          {kindCount > 1 && hasMilitary && (
            <button type="button" class="sp-btn-xs" aria-pressed={effectiveFilter === "military"}
              onClick={() => { onKindFilter("military"); onSelectMover(null); }}>
              Military
            </button>
          )}
        </div>
      </div>

      <div class="sp-mover-cards">
        {shown.map(mover => {
          const selected = mover.key === activeMover;
          const portrait = mover.operative?.assetRefs?.portrait
            ? assetMap[mover.operative.assetRefs.portrait]
            : undefined;
          const eva = mover.transport
            ? computeEffectiveEvasion(mover.transport, mover.operative, mover.transportDamaged)
            : null;
          return (
            <button
              key={mover.key}
              type="button"
              class="sp-mover-card"
              data-mover-kind={mover.kind}
              data-mover={mover.key}
              aria-pressed={selected}
              onClick={() => onSelectMover(selected ? null : mover.key)}
              {...dragSource(
                "move",
                mover.key,
                mover.label,
                dockOpen && !locked,
                () => onSelectMover(mover.key),
              )}
            >
              <div class="sp-mover-card-head">
                {portrait && <Portrait src={portrait} size={34} />}
                <div class="sp-mover-card-titles">
                  <div class="sp-mover-card-row">
                    <strong>{mover.label}</strong>
                    <span class="sp-mover-origin">{mover.origin}</span>
                  </div>
                  {mover.kind === "transport" && mover.transport && (
                    <div class="sp-mover-sub">
                      <span>Pilot: <b>{mover.operative?.name ?? "Operative"}</b></span>
                      <span class="sp-spec-chip">MAN <b>{mover.transport.maneuver}</b></span>
                      <span class="sp-spec-chip sp-spec-eva">EVA <b>{eva}</b></span>
                      <span class="sp-spec-chip">{mover.transport.passengers} seats</span>
                      {mover.transportDamaged && <span class="sp-spec-chip sp-spec-danger">Damaged</span>}
                    </div>
                  )}
                  {mover.kind === "military" && (
                    <div class="sp-mover-sub">
                      <span class="sp-spec-chip sp-spec-eva">{mover.unitSp ?? 1} SP</span>
                      <span class="sp-spec-chip">Mobile unit</span>
                    </div>
                  )}
                </div>
              </div>
              {mover.operative && (
                <PilotStatStrip
                  operative={mover.operative}
                  observedOp={mover.observedOp}
                  highlightNav={mover.kind === "transport"}
                />
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
