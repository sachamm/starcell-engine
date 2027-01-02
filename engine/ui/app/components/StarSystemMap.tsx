import { useMoveTarget } from "./MoveTargets.js";
import { useRef, useState } from "preact/hooks";
import type { ObservedState, PublicCatalog, Role, VisiblePrompt } from "../../../core/client.js";
import type { EnvironDef, PlanetDef } from "../../../core/campaign.js";
import type { ObservedEnviron, ObservedPlanet } from "../../../core/projection/types.js";
import { resolveEffectiveMissionMinLetters } from "../../../rules/queries/tables.js";
import {
  DeploymentBanner, type DeploymentBoard, locationTarget, StagedPieces,
} from "./DeploymentTargets.js";
import { deploymentMapState, provinceObservation } from "../../view-model/deployment.js";
import type { LocationKey } from "../../view-model/list-view.js";
import { formatLoyaltyLevel } from "../../view-model/odds-card.js";
import {
  buildEnvironTooltip,
  buildForceChipTooltip,
  buildPdbTooltip,
  buildPlanetTooltip,
} from "../../view-model/rules-glossary.js";
import { PlanetGlobe } from "./PlanetGlobe.js";
import { Tooltip } from "./Tooltip.js";

export interface StarSystemMapDeploymentProps extends DeploymentBoard {
  readonly role: Role;
  readonly selectedKind: "unit" | "operative" | null;
}

export interface StarSystemMapProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly selectedPlanetId: string;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
  readonly selectedLocation?: LocationKey | null;
  readonly onSelectLocation?: (location: LocationKey) => void;
  readonly assetMap?: Readonly<Record<string, string>>;
  readonly tooltipsEnabled?: boolean;
  readonly activePrompt?: VisiblePrompt | null;
  readonly highlightTarget?: boolean;
  readonly deployment?: StarSystemMapDeploymentProps | null;
  readonly recentActivityEnvironIds?: ReadonlySet<string>;
}

interface StackChip {
  readonly id: string;
  readonly role: "insurgent" | "hegemony";
  readonly kind: "insurgent_mil" | "hegemony_mil" | "concealed_stack" | "operatives" | "camp";
  readonly count: number;
  readonly label: string;
}

function buildEnvironChips(env: ObservedEnviron): readonly StackChip[] {
  const chips: StackChip[] = [];

  let insMilSp = 0;
  let hegMilSp = 0;
  let hegConcealed = 0;
  let insConcealed = 0;

  for (const m of env.military) {
    if (m.kind === "concealed_stack") {
      if (m.role === "insurgent") insConcealed += m.count;
      else hegConcealed += m.count;
    } else if (m.role === "insurgent") {
      insMilSp += m.environCombat;
    } else {
      hegMilSp += m.environCombat;
    }
  }

  if (insMilSp > 0) {
    chips.push({
      id: `${env.id}_ins_mil`,
      role: "insurgent",
      kind: "insurgent_mil",
      count: insMilSp,
      label: `INS ${insMilSp} SP`,
    });
  }
  if (insConcealed > 0) {
    chips.push({
      id: `${env.id}_ins_con`,
      role: "insurgent",
      kind: "concealed_stack",
      count: insConcealed,
      label: `INS ?×${insConcealed}`,
    });
  }
  if (hegMilSp > 0) {
    chips.push({
      id: `${env.id}_heg_mil`,
      role: "hegemony",
      kind: "hegemony_mil",
      count: hegMilSp,
      label: `HEG ${hegMilSp} SP`,
    });
  }
  if (hegConcealed > 0) {
    chips.push({
      id: `${env.id}_heg_con`,
      role: "hegemony",
      kind: "concealed_stack",
      count: hegConcealed,
      label: `HEG ?×${hegConcealed}`,
    });
  }

  const insOps = env.operatives.filter((o) => o.role === "insurgent").length;
  const hegOps = env.operatives.filter((o) => o.role === "hegemony").length;
  if (insOps > 0) {
    chips.push({
      id: `${env.id}_ins_op`,
      role: "insurgent",
      kind: "operatives",
      count: insOps,
      label: `INS ${insOps} OP`,
    });
  }
  if (hegOps > 0) {
    chips.push({
      id: `${env.id}_heg_op`,
      role: "hegemony",
      kind: "operatives",
      count: hegOps,
      label: `HEG ${hegOps} OP`,
    });
  }
  if (env.hasInsurgentCamp) {
    chips.push({
      id: `${env.id}_camp`,
      role: "insurgent",
      kind: "camp",
      count: 1,
      label: "INS CAMP",
    });
  }

  return chips;
}

function polarToCartesian(
  cx: number,
  cy: number,
  r: number,
  angleDeg: number,
): { readonly x: number; readonly y: number } {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeRingWedge(
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startAngle: number,
  endAngle: number,
): string {
  const outerStart = polarToCartesian(cx, cy, outerR, startAngle);
  const outerEnd = polarToCartesian(cx, cy, outerR, endAngle);
  const innerEnd = polarToCartesian(cx, cy, innerR, endAngle);
  const innerStart = polarToCartesian(cx, cy, innerR, startAngle);
  const largeArc = endAngle - startAngle <= 180 ? "0" : "1";
  return [
    `M ${outerStart.x.toFixed(1)} ${outerStart.y.toFixed(1)}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${outerEnd.x.toFixed(1)} ${outerEnd.y.toFixed(1)}`,
    `L ${innerEnd.x.toFixed(1)} ${innerEnd.y.toFixed(1)}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${innerStart.x.toFixed(1)} ${innerStart.y.toFixed(1)}`,
    "Z",
  ].join(" ");
}

function reactionText(status: ObservedEnviron["reactionStatus"]): "available" | "used" | "not eligible" {
  return status === "not_eligible" ? "not eligible" : status;
}

function resolveTerrainIcon(
  envDef: EnvironDef | undefined,
  assetMap: Readonly<Record<string, string>>,
): string | undefined {
  if (!envDef) return undefined;
  const slug =
    envDef.environType === "urban"
      ? envDef.name.toLowerCase().includes("dock") || envDef.name.toLowerCase().includes("pad")
        ? "foundry"
        : "arcology"
      : envDef.environType === "wild"
        ? "canopy"
        : envDef.environType === "fire"
          ? "badlands"
          : envDef.environType === "liquid"
            ? "submerged"
            : "citadel";
  return assetMap[`assets/icons/terrain_${slug}.svg`];
}

function PlanetOrbitalRing({
  planet, planetName, envDefById, selectedEnvironId, activeOrderEnvironId, onSelectEnviron, deployment,
}: {
  readonly planet: ObservedPlanet;
  readonly planetName: string;
  readonly envDefById: ReadonlyMap<string, EnvironDef>;
  readonly selectedEnvironId: string;
  readonly activeOrderEnvironId: string | null;
  readonly onSelectEnviron: StarSystemMapProps["onSelectEnviron"];
  readonly deployment: StarSystemMapDeploymentProps | null;
}) {
  const moveTarget = useMoveTarget();
  const step = 360 / Math.max(1, planet.environs.length);
  const hasBase = planet.pdbLevel > 0;
  const baseUp = planet.pdbStatus === "up";
  return (
    <svg class="sp-orbital-svg" viewBox="0 0 220 220" role="group" aria-label={`${planetName} orbital ring map`}>
      <circle cx="110" cy="110" r="106" fill="none" stroke="currentColor" stroke-dasharray="1 6" />
      {hasBase && (
        <circle
          cx="110"
          cy="110"
          r="73"
          fill="none"
          class={baseUp ? "sp-pdb-ring sp-pdb-ring-up" : "sp-pdb-ring sp-pdb-ring-down"}
          stroke-dasharray={baseUp ? `${Math.max(12, 36 - planet.pdbLevel * 4)} 6` : "4 7"}
        />
      )}
      {planet.environs.map((env, index) => {
        const midAngle = step * (index + 0.5);
        const point = polarToCartesian(110, 110, 91, midAngle);
        const name = envDefById.get(env.id)?.name ?? env.id;
        const target = deployment?.summariesByEnvironId[env.id];
        const move = moveTarget(env.id);
        const isActiveOrder = env.id === activeOrderEnvironId;
        const hasIns = env.military.some(m => m.role === "insurgent") ||
          env.operatives.some(o => o.role === "insurgent") || env.hasInsurgentCamp;
        const hasHeg = env.military.some(m => m.role === "hegemony") ||
          env.operatives.some(o => o.role === "hegemony");
        const hasDetected = env.operatives.some(o => o.detected);
        const pipAngles = [
          ...(hasIns ? [{ cls: "sp-wedge-pip-ins", offset: -8 }] : []),
          ...(hasHeg ? [{ cls: "sp-wedge-pip-heg", offset: 8 }] : []),
          ...(hasDetected ? [{ cls: "sp-wedge-pip-det", offset: 0 }] : []),
        ];
        const order = "data-move-target" in move ? (move["data-move-hint"] ?? "Preview movement here") : target?.eligible && deployment?.selectedLabel && !deployment.entersFromSpace
          ? target.rejectSelectedReason ?? `Deploy ${deployment.selectedLabel}`
          : `Inspect, reaction ${reactionText(env.reactionStatus)}`;
        const select = () => onSelectEnviron(planet.id, env.id);
        return (
          <g
            key={env.id}
            class="sp-wedge"
            data-active-order={isActiveOrder || undefined}
            {...locationTarget(deployment, target)} {...move}
            role="button"
            tabindex={0}
            aria-label={`${planetName} ${name}, ${order}`}
            aria-pressed={env.id === selectedEnvironId}
            onClick={select}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                select();
              }
            }}
          >
            <title>{`${name} · ${order}`}</title>
            <path d={describeRingWedge(110, 110, 79, 103, index * step + 2, (index + 1) * step - 2)} />
            <text x={point.x} y={point.y} text-anchor="middle" dy=".35em">{index + 1}</text>
            {pipAngles.map((pip) => {
              const pos = polarToCartesian(110, 110, 101, midAngle + pip.offset);
              return <circle key={pip.cls} cx={pos.x} cy={pos.y} r="2.7" class={pip.cls} />;
            })}
          </g>
        );
      })}
    </svg>
  );
}

function LoyaltyPipBar({ loyalty, locked }: { readonly loyalty: number | null; readonly locked: boolean }) {
  const levels = [-2, -1, 0, 1, 2] as const;
  return (
    <div
      class="sp-loyalty-pips"
      aria-label={locked ? "Loyalty locked" : `Loyalty ${formatLoyaltyLevel(loyalty)}`}
    >
      {levels.map((lvl) => {
        const active = !locked && loyalty === lvl;
        const tone = lvl <= -1 ? "ins" : lvl === 0 ? "neu" : "heg";
        return (
          <span
            key={lvl}
            class={`sp-loyalty-pip sp-pip-${tone}${active ? " sp-active" : ""}${locked ? " sp-locked" : ""}`}
          >
            {lvl > 0 ? `+${lvl}` : String(lvl)}
          </span>
        );
      })}
    </div>
  );
}

export const MAP_ZOOM_MIN = 50;
export const MAP_ZOOM_MAX = 250;
const MAP_PAN_STEP = 48;

export function ascendLocationKey(
  location: LocationKey | null | undefined,
  catalog: PublicCatalog,
): LocationKey | null {
  if (!location) return null;
  switch (location.kind) {
    case "environ": {
      const planet = catalog.systems
        .flatMap((s) => s.planets)
        .find((p) => p.environs.some((e) => e.id === location.environId));
      return planet ? { kind: "planet", planetId: planet.id } : null;
    }
    case "orbit":
      return { kind: "planet", planetId: location.planetId };
    case "planet": {
      const sys = catalog.systems.find((s) => s.planets.some((p) => p.id === location.planetId));
      return sys ? { kind: "system", systemId: sys.id } : null;
    }
    case "lane":
      return { kind: "system", systemId: location.fromSystemId };
    case "drift":
    case "off_map":
    case "system":
      return null;
  }
}

export function StarSystemMap({
  observed,
  catalog,
  selectedPlanetId,
  selectedEnvironId,
  onSelectEnviron,
  selectedLocation = null,
  onSelectLocation,
  assetMap = {},
  tooltipsEnabled = true,
  activePrompt = null,
  highlightTarget = false,
  deployment = null,
  recentActivityEnvironIds,
}: StarSystemMapProps) {
  const moveTarget = useMoveTarget();
  const tooltipGroup = useRef<(() => void) | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [zoom, setZoom] = useState<number>(100);
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const activeOrderEnvironId =
    typeof activePrompt?.context["environId"] === "string"
      ? activePrompt.context["environId"]
      : null;
  const activeOrderPlanetId =
    typeof activePrompt?.context["planetId"] === "string"
      ? activePrompt.context["planetId"]
      : null;

  const planetDefById = new Map<string, PlanetDef>();
  const envDefById = new Map<string, EnvironDef>();
  const systemByPlanetId = new Map<string, (typeof catalog.systems)[number]>();
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      planetDefById.set(p.id, p);
      systemByPlanetId.set(p.id, sys);
      for (const e of p.environs) {
        envDefById.set(e.id, e);
      }
    }
  }
  const activeSystem =
    systemByPlanetId.get(selectedPlanetId) ??
    (selectedLocation?.kind === "system"
      ? catalog.systems.find((s) => s.id === selectedLocation.systemId)
      : undefined) ??
    catalog.systems.find((s) => s.planets.length > 0);
  const mapTitle =
    catalog.systems.length > 1
      ? (catalog.provinces?.[0]?.name ?? catalog.scenarioName)
      : (activeSystem?.name ?? "Star System");
  const province = provinceObservation(observed);
  const withheldCount = province.withheldUnits?.length ?? 0;
  const orbitsByPlanetId = province.orbits ?? {};
  const driftEntries = Object.entries(province.driftStacks ?? {});
  const diceMode =
    catalog.ruleset.variantFlags.actionResolutionMode === "dice_table" ||
    catalog.ruleset.variantFlags.diceBasedMissionResolution === true;

  function panBy(dx: number, dy: number) {
    setPan((prev) => ({ x: prev.x + dx, y: prev.y + dy }));
  }

  function resetCamera() {
    setZoom(100);
    setPan({ x: 0, y: 0 });
  }

  function handleMapKeyDown(e: KeyboardEvent) {
    if (e.shiftKey && e.key === "ArrowUp") {
      e.preventDefault();
      panBy(0, MAP_PAN_STEP);
    } else if (e.shiftKey && e.key === "ArrowDown") {
      e.preventDefault();
      panBy(0, -MAP_PAN_STEP);
    } else if (e.shiftKey && e.key === "ArrowLeft") {
      e.preventDefault();
      panBy(MAP_PAN_STEP, 0);
    } else if (e.shiftKey && e.key === "ArrowRight") {
      e.preventDefault();
      panBy(-MAP_PAN_STEP, 0);
    } else if (e.key === "Escape" && !e.defaultPrevented) {
      const currentLoc: LocationKey | null =
        selectedLocation ??
        (selectedEnvironId
          ? { kind: "environ", environId: selectedEnvironId }
          : selectedPlanetId
            ? { kind: "planet", planetId: selectedPlanetId }
            : null);
      const parentLoc = ascendLocationKey(currentLoc, catalog);
      if (parentLoc && onSelectLocation) {
        e.preventDefault();
        onSelectLocation(parentLoc);
      } else if (zoom !== 100 || pan.x !== 0 || pan.y !== 0) {
        e.preventDefault();
        resetCamera();
      }
    }
  }

  function selectLocation(planetId: string, environId: string) {
    if (deployment?.active && !deployment.entersFromSpace && deployment.selectedKind !== null &&
        deployment.summariesByEnvironId[environId]?.eligible) {
      if (deployment.editable) deployment.onClickEnvironForDeploy(planetId, environId);
    } else {
      onSelectEnviron(planetId, environId);
      onSelectLocation?.({ kind: "environ", environId });
    }
  }

  const insCrest = catalog.factions.find((f) => f.role === "insurgent")?.assetRefs?.crest;
  const hegCrest = catalog.factions.find((f) => f.role === "hegemony")?.assetRefs?.crest;
  const pdbUpBadge = assetMap["assets/ui/badge_pdb_up.svg"];
  const pdbDownBadge = assetMap["assets/ui/badge_pdb_down.svg"];
  const rebBadge = assetMap["assets/ui/badge_rebellion.svg"];

  return (
    <section
      class={`sp-map-wrapper${highlightTarget ? " sp-tutorial-spot" : ""}`}
      aria-label={catalog.systems.length > 1 ? "Province Star Map" : "Star System Orbital Map"}
      onKeyDown={handleMapKeyDown}
    >
      <div class="sp-map-toolbar">
        <div class="sp-map-heading">
          <strong title={activeSystem?.description}>{mapTitle}</strong>
          <span>{catalog.scenarioName}</span>
          {withheldCount > 0 && (
            <button
              type="button"
              class="sp-pill sp-withheld-badge"
              data-testid="withheld-units-badge"
              aria-pressed={selectedLocation?.kind === "off_map"}
              onClick={() => onSelectLocation?.({ kind: "off_map", role: observed.viewerRole })}
            >
              {`Withheld ×${withheldCount}`}
            </button>
          )}
        </div>
        <div class="sp-map-zoom-controls" aria-label="Map zoom and pan controls">
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Pan up"
            onClick={() => panBy(0, MAP_PAN_STEP)}
          >
            ↑
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Pan down"
            onClick={() => panBy(0, -MAP_PAN_STEP)}
          >
            ↓
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Pan left"
            onClick={() => panBy(MAP_PAN_STEP, 0)}
          >
            ←
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Pan right"
            onClick={() => panBy(-MAP_PAN_STEP, 0)}
          >
            →
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(MAP_ZOOM_MIN, z - 25))}
            disabled={zoom <= MAP_ZOOM_MIN}
          >
            −
          </button>
          <span class="sp-muted" style="font-family:var(--sp-font-mono);font-size:11px;min-width:36px;text-align:center;">
            {`${zoom}%`}
          </span>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Zoom in"
            onClick={() => setZoom((z) => Math.min(MAP_ZOOM_MAX, z + 25))}
            disabled={zoom >= MAP_ZOOM_MAX}
          >
            +
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Reset zoom"
            onClick={resetCamera}
          >
            Fit
          </button>
        </div>
      </div>

      {deployment?.active && <DeploymentBanner board={deployment} />}

      {catalog.systems.length > 1 && (
        <nav class="sp-chip-row sp-system-strip" aria-label="Star Systems and Jump Lanes">
          {catalog.systems.map((sys) => (
            <button
              key={sys.id}
              type="button"
              class={`sp-btn-xs${selectedLocation?.kind === "system" && selectedLocation.systemId === sys.id ? " sp-btn-active" : ""}`}
              aria-pressed={selectedLocation?.kind === "system" && selectedLocation.systemId === sys.id}
              onClick={() => {
                onSelectLocation?.({ kind: "system", systemId: sys.id });
                const firstPlanet = sys.planets[0];
                const firstEnv = firstPlanet?.environs[0];
                if (firstPlanet && firstEnv) onSelectEnviron(firstPlanet.id, firstEnv.id);
              }}
            >
              {sys.name}
            </button>
          ))}
          {catalog.systems.flatMap((sys) =>
            (sys.spaceRoutes ?? []).map((route) => {
              const selected =
                selectedLocation?.kind === "lane" &&
                selectedLocation.fromSystemId === sys.id &&
                selectedLocation.toSystemId === route.toSystemId;
              return (
                <button
                  key={`${sys.id}-${route.toSystemId}`}
                  type="button"
                  class={`sp-btn-xs${selected ? " sp-btn-active" : ""}`}
                  aria-pressed={selected}
                  onClick={() =>
                    onSelectLocation?.({
                      kind: "lane",
                      fromSystemId: sys.id,
                      toSystemId: route.toSystemId,
                    })
                  }
                >
                  {`${sys.name} → ${catalog.systems.find((s) => s.id === route.toSystemId)?.name ?? route.toSystemId}`}
                </button>
              );
            }),
          )}
          {driftEntries.map(([key, stack]) => {
            const driftId = stack.id ?? key;
            const selected = selectedLocation?.kind === "drift" && selectedLocation.driftId === driftId;
            return (
              <button
                key={driftId}
                type="button"
                class={`sp-btn-xs${selected ? " sp-btn-active" : ""}`}
                aria-pressed={selected}
                onClick={() => onSelectLocation?.({ kind: "drift", driftId })}
              >
                {`Drift · ${driftId}`}
              </button>
            );
          })}
        </nav>
      )}

      <div
        class="sp-map-stage"
        style={{
          "--map-zoom": zoom / 100,
          ...(pan.x !== 0 || pan.y !== 0 ? { transform: `translate(${pan.x}px, ${pan.y}px)` } : {}),
        }}
      >
        {(deploymentMapState(observed, deployment?.roster).planets ?? []).map((planet, planetIndex) => {
          const planetDef = planetDefById.get(planet.id);
          const planetName = planetDef?.name ?? planet.id;
          const isExpandedCards = planet.environs.length >= 5;
          const isSelectedPlanet = planet.id === selectedPlanetId;
          const hasEligibleDeployEnv =
            deployment?.active && !deployment.entersFromSpace
              ? planet.environs.some((e) => deployment.summariesByEnvironId[e.id]?.eligible)
              : false;
          const loyaltyLocked =
            planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled";
          const ctrlCrest =
            planet.actualController === "insurgent" && insCrest
              ? assetMap[insCrest]
              : planet.actualController === "hegemony" && hegCrest
                ? assetMap[hegCrest]
                : undefined;

          return (
            <article
              key={planet.id}
              class={`sp-planet-card${isSelectedPlanet ? " sp-selected" : ""}${planet.controlState === "rebellion" ? " sp-planet-rebellion" : ""}${
                deployment?.active && !deployment.entersFromSpace
                  ? hasEligibleDeployEnv
                    ? " sp-planet-deploy-eligible"
                    : " sp-planet-deploy-ineligible"
                  : ""
              }`}
              data-planet-id={planet.id}
              data-active-order={planet.id === activeOrderPlanetId || undefined}
              data-layout-mode={isExpandedCards ? "focused-cards" : "orbital-ring"}
              data-deploy-eligible={deployment?.active ? String(hasEligibleDeployEnv) : undefined}
            >
              <div class={`sp-sky${planet.controlState === "rebellion" ? " sp-sky-rebellion" : ""}`}>
                <PlanetGlobe index={planetIndex} />
                {!isExpandedCards && (
                  <PlanetOrbitalRing
                    planet={planet}
                    planetName={planetName}
                    envDefById={envDefById}
                    selectedEnvironId={selectedEnvironId}
                    activeOrderEnvironId={activeOrderEnvironId}
                    onSelectEnviron={selectLocation}
                    deployment={deployment}
                  />
                )}
              </div>
              <header class="sp-planet-header">
                <div class="sp-planet-identity">
                  <Tooltip group={tooltipGroup} content={buildPlanetTooltip(planet, planetDef, catalog)} enabled={tooltipsEnabled}>
                    <h2 class="sp-planet-title">
                      {planetName}
                    </h2>
                  </Tooltip>
                  <div class="sp-base-line">
                    <Tooltip group={tooltipGroup} content={buildPdbTooltip(planet, catalog)} enabled={tooltipsEnabled}>
                      <span class="sp-inline-icon-pill">
                        {(planet.pdbStatus === "up" ? pdbUpBadge : pdbDownBadge) !== undefined && (
                          <img
                            src={planet.pdbStatus === "up" ? pdbUpBadge : pdbDownBadge}
                            alt=""
                            aria-hidden="true"
                            width="14"
                            height="14"
                          />
                        )}
                        {`Defense L${planet.pdbLevel} ${planet.pdbStatus.toUpperCase()}`}
                      </span>
                    </Tooltip>
                    {planet.coupMarker && <span class="sp-pill">Coup Marker</span>}
                    {planet.controlState === "rebellion" && (
                      <strong class="sp-revolt">
                        {rebBadge && <img src={rebBadge} alt="" width="16" height="16" />}
                        Rebellion
                      </strong>
                    )}
                  </div>
                </div>
                <span
                  class={
                    planet.actualController === "insurgent"
                      ? "sp-chip sp-chip-insurgent"
                      : planet.actualController === "hegemony"
                        ? "sp-chip sp-chip-hegemony"
                        : "sp-chip sp-chip-neutral"
                  }
                >
                  {ctrlCrest !== undefined && (
                    <img src={ctrlCrest} alt="" aria-hidden="true" width="14" height="14" />
                  )}
                  {planet.actualController === "insurgent"
                    ? "INS CONTROL"
                    : planet.actualController === "hegemony"
                      ? "HEG CONTROL"
                      : "CONTESTED"}
                </span>
              </header>

              <div class="sp-loyalty-line">
                <span>{loyaltyLocked ? "Loyalty locked" : formatLoyaltyLevel(planet.loyalty)}</span>
                <LoyaltyPipBar loyalty={planet.loyalty} locked={loyaltyLocked} />
                {orbitsByPlanetId[planet.id] &&
                  (orbitsByPlanetId[planet.id]!.military.length > 0 ||
                    orbitsByPlanetId[planet.id]!.operatives.length > 0 ||
                    (orbitsByPlanetId[planet.id]!.missionGroups?.length ?? 0) > 0) && (
                    <button
                      type="button"
                      class={`sp-btn-xs${selectedLocation?.kind === "orbit" && selectedLocation.planetId === planet.id ? " sp-btn-active" : ""}`}
                      aria-pressed={selectedLocation?.kind === "orbit" && selectedLocation.planetId === planet.id}
                      onClick={() => onSelectLocation?.({ kind: "orbit", planetId: planet.id })}
                    >
                      {`Orbit · ${orbitsByPlanetId[planet.id]!.military.length}M / ${orbitsByPlanetId[planet.id]!.operatives.length}OP`}
                    </button>
                  )}
              </div>

              <div
                class="sp-environ-cards-grid"
                aria-label={
                  isExpandedCards
                    ? `${planetName} expanded environ cards`
                    : `${planetName} environ summary chips`
                }
              >
                {planet.environs.map((env, envIndex) => {
                  const envDef = envDefById.get(env.id);
                  const envName = envDef?.name ?? env.id;
                  const deploySummary =
                    deployment?.active ? deployment.summariesByEnvironId[env.id] : undefined;
                  const deployEligible = Boolean(
                    deploySummary?.eligible && !deployment?.entersFromSpace,
                  );
                  const deployBlocked =
                    deployEligible &&
                    deployment?.selectedKind !== null &&
                    deployment?.selectedKind !== undefined &&
                    !deploySummary?.canAcceptSelected;

                  const move = moveTarget(env.id);
                  const chips = buildEnvironChips(env);
                  const isExpanded = expanded.has(env.id);
                  const visibleChips = isExpanded || chips.length <= 4 ? chips : chips.slice(0, 3);
                  const statusLabel = reactionText(env.reactionStatus);
                  const terrainIcon = resolveTerrainIcon(envDef, assetMap);
                  const isActiveOrder = env.id === activeOrderEnvironId;
                  const isRecentActivity = recentActivityEnvironIds?.has(env.id) === true;
                  const detectedCount = env.operatives.filter(o => o.detected).length;
                  const prisonerCount = env.operatives.filter(o => o.lane === "prisoner").length;
                  const activeMissions = env.missionGroups.filter(g => !g.aborted);
                  const isSurge = planet.popularSurgeEnvironId === env.id;
                  return (
                    <div
                      class="sp-location"
                      key={env.id}
                      data-active-order={isActiveOrder || undefined}
                      data-recent-activity={isRecentActivity || undefined}
                      {...locationTarget(deployment, deploySummary)}
                      {...move}
                    >
                      <Tooltip
                        group={tooltipGroup}
                        content={buildEnvironTooltip(env, envDef, catalog)}
                        enabled={tooltipsEnabled && !deployEligible}
                      >
                        <button
                          type="button"
                          class={`sp-environ-card${deployEligible && deployment?.selectedLabel ? deployBlocked ? " sp-environ-deploy-blocked" : " sp-environ-deploy-target" : ""}`}
                          data-environ-id={env.id}
                          data-terrain={envDef?.environType}
                          aria-description={deployEligible && deployment?.selectedLabel
                            ? deploySummary?.rejectSelectedReason ?? `Deploy ${deployment.selectedLabel}`
                            : "data-move-target" in move ? (move["data-move-hint"] ?? "Preview movement here") : "Inspect location"}
                          aria-pressed={env.id === selectedEnvironId}
                          onClick={() => selectLocation(planet.id, env.id)}
                        >
                          {envDef && <span class="sp-terrain" aria-hidden="true" />}
                          <span class="sp-location-heading">
                            <span class="sp-location-number" aria-hidden="true">{envIndex + 1}</span>
                            <strong>{envName}</strong>
                            {isActiveOrder && <span class="sp-active-order-pill">Active</span>}
                            {!isActiveOrder && isRecentActivity && <span class="sp-recent-pill">Recent</span>}
                          </span>
                          <span class="sp-location-details">
                            {terrainIcon && <img src={terrainIcon} alt="" width="16" height="16" />}
                            {envDef && <span>{`${envDef.environType} · Size ${envDef.size} · Res ${envDef.resourceRating}`}</span>}
                            {deployEligible && deploySummary ? (
                              <span
                                class={`sp-deploy-meter${deploySummary.totalMilCount >= deploySummary.milCap ? " sp-deploy-meter-full" : ""}`}
                                data-testid="environ-deploy-meter"
                                title={deployBlocked ? deploySummary.rejectSelectedReason ?? undefined : undefined}
                              >
                                {`MIL ${deploySummary.totalMilCount}/${deploySummary.milCap}`}
                              </span>
                            ) : (
                              <span class="sp-reaction-badge" data-status={env.reactionStatus}>
                                Reaction {statusLabel}
                              </span>
                            )}
                          </span>
                          <span class="sp-chip-row">
                            {deployBlocked && deploySummary?.rejectSelectedReason && (
                              <span class="sp-deploy-blocked-reason">{deploySummary.rejectSelectedReason}</span>
                            )}
                            {deployEligible && deploySummary &&
                              (deploySummary.stagedUnitIds.length > 0 || deploySummary.stagedOperativeIds.length > 0) && (
                                <span class="sp-deploy-preview-chip" data-testid="environ-staged-preview">
                                  {[
                                    deploySummary.stagedUnitIds.length > 0 &&
                                      `+${deploySummary.stagedUnitIds.length} MIL (${deploySummary.stagedUnitSp} SP)`,
                                    deploySummary.stagedOperativeIds.length > 0 &&
                                      `+${deploySummary.stagedOperativeIds.length} OP`,
                                  ].filter(Boolean).join(" · ")}
                                </span>
                              )}
                            {chips.length === 0 && !deployBlocked ? (
                              deployEligible && deploySummary
                                ? deploySummary.stagedUnitIds.length + deploySummary.stagedOperativeIds.length === 0 &&
                                  <span class={deployment?.selectedLabel ? "sp-deploy-here" : "sp-muted"}>{deployment?.selectedLabel ? "Deploy here" : "No visible forces"}</span>
                                : <span class="sp-muted">No visible forces</span>
                            ) : (
                              visibleChips.map((chip) => (
                                <Tooltip
                                  key={chip.id}
                                  group={tooltipGroup}
                                  content={buildForceChipTooltip({
                                    kind: chip.kind,
                                    count: chip.count,
                                    roleLabel: chip.role === "insurgent" ? "INS" : "HEG",
                                  })}
                                  enabled={tooltipsEnabled}
                                >
                                  <span
                                    class={
                                      chip.role === "insurgent"
                                        ? "sp-chip sp-chip-insurgent"
                                        : "sp-chip sp-chip-hegemony"
                                    }
                                  >
                                    {chip.label}
                                  </span>
                                </Tooltip>
                              ))
                            )}
                            {detectedCount > 0 && (
                              <span class="sp-chip sp-chip-alert" title={`${detectedCount} detected operative${detectedCount === 1 ? "" : "s"}`}>
                                {detectedCount === 1 ? "DETECTED" : `DETECTED ×${detectedCount}`}
                              </span>
                            )}
                            {prisonerCount > 0 && (
                              <span class="sp-pill">{`${prisonerCount} PRIS`}</span>
                            )}
                            {isSurge && (
                              <span class="sp-chip sp-chip-insurgent">2× SURGE</span>
                            )}
                            {activeMissions.map((group) => {
                              const mDef = catalog.missions.find(m => m.code === group.missionCode && m.role === group.role);
                              const requiredLetters = mDef
                                ? resolveEffectiveMissionMinLetters(mDef, planet.loyalty)
                                : 1;
                              const modeLabel = diceMode ? "dice" : "letters";
                              return (
                                <span
                                  key={group.id}
                                  class="sp-mission-badge"
                                  data-role={group.role}
                                  title={`${mDef?.name ?? group.missionCode}: ${group.accumulatedLetters}/${requiredLetters} ${modeLabel}`}
                                >
                                  {`${group.missionCode} ${group.accumulatedLetters}/${requiredLetters}`}
                                </span>
                              );
                            })}
                          </span>
                        </button>
                      </Tooltip>
                    {deployment && deploySummary?.eligible && (
                      <StagedPieces board={deployment} target={deploySummary} />
                    )}
                    {chips.length > 4 && (
                      <button
                        class="sp-btn-xs sp-force-toggle"
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => setExpanded((prev) => {
                          const next = new Set(prev);
                          if (isExpanded) next.delete(env.id);
                          else next.add(env.id);
                          return next;
                        })}
                      >
                        {isExpanded ? "Show fewer forces" : `+${chips.length - 3} more forces`}
                      </button>
                    )}
                    </div>
                  );
                })}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
