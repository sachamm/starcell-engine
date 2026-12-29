import { useState } from "preact/hooks";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import type { EnvironDef, PlanetDef } from "../../../core/campaign.js";
import type { ObservedEnviron, ObservedPlanet } from "../../../core/projection/types.js";
import { formatLoyaltyLevel } from "../../view-model/odds-card.js";
import {
  buildEnvironTooltip,
  buildForceChipTooltip,
  buildPdbTooltip,
  buildPlanetTooltip,
} from "../../view-model/rules-glossary.js";
import { Tooltip } from "./Tooltip.js";

export interface StarSystemMapProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly selectedPlanetId: string;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
  readonly assetMap?: Readonly<Record<string, string>>;
  readonly tooltipsEnabled?: boolean;
  readonly activePrompt?: VisiblePrompt | null;
  readonly highlightTarget?: boolean;
}

interface StackChip {
  readonly id: string;
  readonly role: "insurgent" | "hegemony" | "neutral";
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
      label: `INS ${insMilSp}SP`,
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
      label: `HEG ${hegMilSp}SP`,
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
      label: `INS ${insOps}OP`,
    });
  }
  if (hegOps > 0) {
    chips.push({
      id: `${env.id}_heg_op`,
      role: "hegemony",
      kind: "operatives",
      count: hegOps,
      label: `HEG ${hegOps}OP`,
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

  // Enforce max 4 stack chips per wedge (v5 §5.1)
  if (chips.length > 4) {
    const visible = chips.slice(0, 3);
    visible.push({
      id: `${env.id}_more`,
      role: "neutral",
      kind: "operatives",
      count: chips.length - 3,
      label: `+${chips.length - 3} more`,
    });
    return visible;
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
  planet,
  planetDef,
  planetName,
  envDefById,
  selectedEnvironId,
  onSelectEnviron,
}: {
  readonly planet: ObservedPlanet;
  readonly planetDef: PlanetDef | undefined;
  readonly planetName: string;
  readonly envDefById: ReadonlyMap<string, EnvironDef>;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
}) {
  const count = planet.environs.length;
  const cx = 160;
  const cy = 150;
  const innerR = 52;
  const outerR = 132;
  const step = 360 / Math.max(1, count);
  const patPrefix = `pat_${planet.id}`;

  return (
    <svg
      class="sp-orbital-svg"
      viewBox="0 0 320 300"
      role="group"
      aria-label={`${planetName} orbital ring map`}
    >
      <defs>
        <pattern id={`${patPrefix}_urban`} width="8" height="8" patternUnits="userSpaceOnUse">
          <rect width="8" height="8" fill="#18212A" />
          <path d="M0,4 H8 M4,0 V8" stroke="#74B4FF" stroke-width="0.7" stroke-opacity="0.32" />
        </pattern>
        <pattern
          id={`${patPrefix}_wild`}
          width="8"
          height="8"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(45)"
        >
          <rect width="8" height="8" fill="#18212A" />
          <line x1="0" y1="0" x2="0" y2="8" stroke="#4CC38A" stroke-width="1" stroke-opacity="0.34" />
        </pattern>
        <pattern id={`${patPrefix}_special`} width="10" height="10" patternUnits="userSpaceOnUse">
          <rect width="10" height="10" fill="#18212A" />
          <circle cx="5" cy="5" r="1.2" fill="#B78FE0" fill-opacity="0.42" />
        </pattern>
      </defs>

      {/* Static concentric survey-plate reference rings */}
      <circle
        cx={cx}
        cy={cy}
        r={outerR + 8}
        fill="none"
        stroke={planet.controlState === "rebellion" ? "#F16A6F" : "#283746"}
        stroke-width={planet.controlState === "rebellion" ? "1.6" : "1"}
        stroke-dasharray="4 4"
      />
      <circle cx={cx} cy={cy} r={outerR} fill="none" stroke="#3B5064" stroke-width="1.5" />
      <circle
        cx={cx}
        cy={cy}
        r={innerR}
        fill={planet.pdbStatus === "up" ? "#162432" : "#1D1B22"}
        stroke={
          planet.actualController === "insurgent"
            ? "#F0A43A"
            : planet.actualController === "hegemony"
              ? "#74B4FF"
              : "#4A637A"
        }
        stroke-width="2"
      />

      {planet.environs.map((env, index) => {
        const startAngle = index * step + 2;
        const endAngle = (index + 1) * step - 2;
        const midAngle = (startAngle + endAngle) / 2;
        const labelPt = polarToCartesian(cx, cy, (innerR + outerR) / 2, midAngle);
        const isSelected = env.id === selectedEnvironId;
        const envDef = envDefById.get(env.id);
        const envName = envDef?.name ?? env.id;
        const section = envDef?.actionSection ?? "urban";
        const chips = buildEnvironChips(env);

        return (
          <g
            key={env.id}
            class="sp-wedge"
            role="button"
            tabIndex={0}
            aria-label={`${planetName} ${envName}, reaction ${reactionText(env.reactionStatus)}`}
            aria-pressed={isSelected}
            onClick={() => onSelectEnviron(planet.id, env.id)}
            onKeyDown={(e: KeyboardEvent) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectEnviron(planet.id, env.id);
              }
            }}
          >
            <path
              d={describeRingWedge(cx, cy, innerR, outerR, startAngle, endAngle)}
              fill={isSelected ? "#26384B" : `url(#${patPrefix}_${section})`}
              stroke={isSelected ? "#F2B94B" : "#3E5468"}
              stroke-width={isSelected ? "2.6" : "1.2"}
            />
            <text
              x={labelPt.x}
              y={labelPt.y - 12}
              text-anchor="middle"
              fill="#EDF2F5"
              font-size="9.5"
              font-weight="700"
            >
              {envName.length > 18 ? envName.split(" ").slice(0, 2).join(" ") : envName}
            </text>
            <text
              x={labelPt.x}
              y={labelPt.y + 3}
              text-anchor="middle"
              fill="#B2C3D1"
              font-size="9"
            >
              {`${section.toUpperCase()} S${envDef?.size ?? 2} · ${reactionText(env.reactionStatus)}`}
            </text>
            <text
              x={labelPt.x}
              y={labelPt.y + 18}
              text-anchor="middle"
              fill="#EDF2F5"
              font-size="9"
              font-weight="600"
            >
              {chips.slice(0, 2).map((c) => c.label).join(" · ") || "Empty"}
            </text>
          </g>
        );
      })}

      <text x={cx} y={cy - 8} text-anchor="middle" fill="#EDF2F5" font-size="11" font-weight="700">
        {planetName.length > 14 ? `${planetName.slice(0, 13)}…` : planetName}
      </text>
      <text x={cx} y={cy + 8} text-anchor="middle" fill="#B2C3D1" font-size="9.5">
        {`PDB L${planet.pdbLevel} ${planet.pdbStatus.toUpperCase()}`}
      </text>
      <text x={cx} y={cy + 22} text-anchor="middle" fill={planetDef && planet.loyalty === -2 ? "#F2B94B" : "#B2C3D1"} font-size="8.5">
        {planet.controlState === "rebellion" ? "REBELLION" : planet.controlState === "insurgent_controlled" ? "INS HELD" : formatLoyaltyLevel(planet.loyalty)}
      </text>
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

export function StarSystemMap({
  observed,
  catalog,
  selectedPlanetId,
  selectedEnvironId,
  onSelectEnviron,
  assetMap = {},
  tooltipsEnabled = true,
  highlightTarget = false,
}: StarSystemMapProps) {
  const [zoom, setZoom] = useState<number>(100);
  const system = catalog.systems[0];
  const planetDefById = new Map<string, PlanetDef>();
  const envDefById = new Map<string, EnvironDef>();
  if (system !== undefined) {
    for (const p of system.planets) {
      planetDefById.set(p.id, p);
      for (const e of p.environs) {
        envDefById.set(e.id, e);
      }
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
      aria-label="Star System Orbital Map"
    >
      <div class="sp-map-toolbar">
        <div style="display:flex;align-items:center;gap:8px;min-width:0;">
          <span class="sp-role-label">{system?.name ?? "Star System"}</span>
          {system?.description !== undefined && (
            <span class="sp-muted" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
              {system.description}
            </span>
          )}
        </div>
        <div class="sp-map-zoom-controls" aria-label="Map zoom controls">
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Zoom out"
            onClick={() => setZoom((z) => Math.max(75, z - 15))}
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
            onClick={() => setZoom((z) => Math.min(130, z + 15))}
          >
            +
          </button>
          <button
            type="button"
            class="sp-btn-xs"
            aria-label="Reset zoom"
            onClick={() => setZoom(100)}
          >
            Fit
          </button>
        </div>
      </div>

      <div
        class="sp-map-stage"
        style={zoom !== 100 ? `font-size:${zoom}%;grid-template-columns:repeat(auto-fit,minmax(${Math.round(280 * (zoom / 100))}px,1fr));` : undefined}
      >
        {(observed.planets ?? []).map((planet) => {
          const planetDef = planetDefById.get(planet.id);
          const planetName = planetDef?.name ?? planet.id;
          const isExpandedCards = planet.environs.length >= 5;
          const isSelectedPlanet = planet.id === selectedPlanetId;
          const loyaltyLocked =
            planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled";
          const backdropUrl = planetDef?.assetRefs?.backdrop
            ? assetMap[planetDef.assetRefs.backdrop]
            : undefined;
          const ctrlCrest =
            planet.actualController === "insurgent" && insCrest
              ? assetMap[insCrest]
              : planet.actualController === "hegemony" && hegCrest
                ? assetMap[hegCrest]
                : undefined;

          return (
            <article
              key={planet.id}
              class={`sp-planet-card${isSelectedPlanet ? " sp-selected" : ""}${planet.controlState === "rebellion" ? " sp-planet-rebellion" : ""}`}
              data-planet-id={planet.id}
              data-layout-mode={isExpandedCards ? "focused-cards" : "orbital-ring"}
            >
              {backdropUrl !== undefined && (
                <img src={backdropUrl} alt="" aria-hidden="true" class="sp-planet-card-banner" />
              )}

              <header class="sp-planet-header">
                <div>
                  <Tooltip content={buildPlanetTooltip(planet, planetDef, catalog)} enabled={tooltipsEnabled}>
                    <h2 class="sp-planet-title" tabIndex={0}>
                      {planetName}
                    </h2>
                  </Tooltip>
                  <div class="sp-muted" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;">
                    <span>{formatLoyaltyLevel(planet.loyalty)}</span>
                    <Tooltip content={buildPdbTooltip(planet, catalog)} enabled={tooltipsEnabled}>
                      <span class="sp-inline-icon-pill" tabIndex={0}>
                        {(planet.pdbStatus === "up" ? pdbUpBadge : pdbDownBadge) !== undefined && (
                          <img
                            src={planet.pdbStatus === "up" ? pdbUpBadge : pdbDownBadge}
                            alt=""
                            aria-hidden="true"
                            width="14"
                            height="14"
                          />
                        )}
                        {`PDB L${planet.pdbLevel} ${planet.pdbStatus.toUpperCase()}`}
                      </span>
                    </Tooltip>
                    {planet.coupMarker && <span class="sp-pill">Coup Marker</span>}
                    {planet.controlState === "rebellion" && rebBadge !== undefined && (
                      <img src={rebBadge} alt="In Rebellion" width="16" height="16" />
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

              <LoyaltyPipBar loyalty={planet.loyalty} locked={loyaltyLocked} />

              {!isExpandedCards && (
                <PlanetOrbitalRing
                  planet={planet}
                  planetDef={planetDef}
                  planetName={planetName}
                  envDefById={envDefById}
                  selectedEnvironId={selectedEnvironId}
                  onSelectEnviron={onSelectEnviron}
                />
              )}

              <div
                class="sp-environ-cards-grid"
                aria-label={
                  isExpandedCards
                    ? `${planetName} expanded environ cards`
                    : `${planetName} environ summary chips`
                }
              >
                {planet.environs.map((env) => {
                  const envDef = envDefById.get(env.id);
                  const envName = envDef?.name ?? env.id;
                  const chips = buildEnvironChips(env);
                  const statusLabel = reactionText(env.reactionStatus);
                  const terrainIcon = resolveTerrainIcon(envDef, assetMap);
                  const creature =
                    envDef?.creatureId !== null && envDef?.creatureId !== undefined
                      ? catalog.creatures.find((c) => c.id === envDef.creatureId)
                      : undefined;
                  const creatureIcon =
                    creature !== undefined ? assetMap[`assets/icons/${creature.id}.svg`] : undefined;

                  return (
                    <Tooltip
                      key={env.id}
                      content={buildEnvironTooltip(env, envDef, catalog)}
                      enabled={tooltipsEnabled}
                    >
                      <button
                        type="button"
                        class="sp-environ-card"
                        data-environ-id={env.id}
                        aria-pressed={env.id === selectedEnvironId}
                        onClick={() => onSelectEnviron(planet.id, env.id)}
                      >
                        <div style="display:flex;justify-content:space-between;width:100%;gap:4px;align-items:flex-start;flex-wrap:wrap;">
                          <span style="display:flex;align-items:center;gap:5px;min-width:0;">
                            {terrainIcon !== undefined && (
                              <img src={terrainIcon} alt="" aria-hidden="true" width="16" height="16" />
                            )}
                            <strong style="line-height:1.2;">{envName}</strong>
                          </span>
                          <span class="sp-reaction-badge" data-status={env.reactionStatus}>
                            {statusLabel}
                          </span>
                        </div>
                        <div class="sp-muted" style="font-size:10.5px;display:flex;gap:6px;align-items:center;">
                          <span>{`${(envDef?.actionSection ?? "urban").toUpperCase()} · Size ${envDef?.size ?? 2} · Res ${envDef?.resourceRating ?? 1}`}</span>
                          {creature !== undefined && (
                            <span class="sp-creature-tag">
                              {creatureIcon !== undefined && (
                                <img src={creatureIcon} alt="" aria-hidden="true" width="12" height="12" />
                              )}
                              {creature.name}
                            </span>
                          )}
                        </div>
                        <div class="sp-chip-row">
                          {chips.length === 0 ? (
                            <span class="sp-muted">No forces</span>
                          ) : (
                            chips.map((chip) => (
                              <Tooltip
                                key={chip.id}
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
                                      : chip.role === "hegemony"
                                        ? "sp-chip sp-chip-hegemony"
                                        : "sp-chip sp-chip-neutral"
                                  }
                                >
                                  {chip.label}
                                </span>
                              </Tooltip>
                            ))
                          )}
                        </div>
                      </button>
                    </Tooltip>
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
