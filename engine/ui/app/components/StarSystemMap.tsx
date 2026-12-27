import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import type { ObservedEnviron, ObservedPlanet } from "../../../core/projection/types.js";
import { formatLoyaltyLevel } from "../../view-model/odds-card.js";

export interface StarSystemMapProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly selectedPlanetId: string;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
}

interface StackChip {
  readonly id: string;
  readonly role: "insurgent" | "hegemony" | "neutral";
  readonly label: string;
}

function buildEnvironChips(env: ObservedEnviron): readonly StackChip[] {
  const chips: StackChip[] = [];

  let insMilSp = 0;
  let hegMilSp = 0;
  let hegConcealed = 0;

  for (const m of env.military) {
    if (m.kind === "concealed_stack") {
      hegConcealed += m.count;
    } else if (m.role === "insurgent") {
      insMilSp += m.environCombat;
    } else {
      hegMilSp += m.environCombat;
    }
  }

  if (insMilSp > 0) {
    chips.push({ id: `${env.id}_ins_mil`, role: "insurgent", label: `INS ${insMilSp}SP` });
  }
  if (hegMilSp > 0) {
    chips.push({ id: `${env.id}_heg_mil`, role: "hegemony", label: `HEG ${hegMilSp}SP` });
  }
  if (hegConcealed > 0) {
    chips.push({ id: `${env.id}_heg_con`, role: "hegemony", label: `HEG ?×${hegConcealed}` });
  }

  const insOps = env.operatives.filter((o) => o.role === "insurgent").length;
  const hegOps = env.operatives.filter((o) => o.role === "hegemony").length;
  if (insOps > 0) {
    chips.push({ id: `${env.id}_ins_op`, role: "insurgent", label: `INS ${insOps}OP` });
  }
  if (hegOps > 0) {
    chips.push({ id: `${env.id}_heg_op`, role: "hegemony", label: `HEG ${hegOps}OP` });
  }
  if (env.hasInsurgentCamp) {
    chips.push({ id: `${env.id}_camp`, role: "insurgent", label: "INS CAMP" });
  }

  // Enforce max 4 stack chips per wedge (v5 §5.1)
  if (chips.length > 4) {
    const visible = chips.slice(0, 3);
    visible.push({
      id: `${env.id}_more`,
      role: "neutral",
      label: `+${chips.length - 3} more`,
    });
    return visible;
  }
  return chips;
}

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number): { readonly x: number; readonly y: number } {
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

function PlanetOrbitalRing({
  planet,
  planetName,
  environNames,
  selectedEnvironId,
  onSelectEnviron,
}: {
  readonly planet: ObservedPlanet;
  readonly planetName: string;
  readonly environNames: ReadonlyMap<string, string>;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
}) {
  const count = planet.environs.length;
  const cx = 160;
  const cy = 150;
  const innerR = 52;
  const outerR = 132;
  const step = 360 / Math.max(1, count);

  return (
    <svg
      class="sp-orbital-svg"
      viewBox="0 0 320 300"
      role="group"
      aria-label={`${planetName} orbital ring map`}
    >
      {/* Static concentric survey-plate reference rings */}
      <circle cx={cx} cy={cy} r={outerR + 8} fill="none" stroke="#283746" stroke-width="1" stroke-dasharray="4 4" />
      <circle cx={cx} cy={cy} r={outerR} fill="none" stroke="#3B5064" stroke-width="1.5" />
      <circle cx={cx} cy={cy} r={innerR} fill="#141C24" stroke="#4A637A" stroke-width="1.5" />

      {planet.environs.map((env, index) => {
        const startAngle = index * step + 2;
        const endAngle = (index + 1) * step - 2;
        const midAngle = (startAngle + endAngle) / 2;
        const labelPt = polarToCartesian(cx, cy, (innerR + outerR) / 2, midAngle);
        const isSelected = env.id === selectedEnvironId;
        const envName = environNames.get(env.id) ?? env.id;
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
              fill={isSelected ? "#263646" : "#1B2632"}
              stroke={isSelected ? "#EDF2F5" : "#3E5468"}
              stroke-width={isSelected ? "2.5" : "1.2"}
            />
            <text
              x={labelPt.x}
              y={labelPt.y - 10}
              text-anchor="middle"
              fill="#EDF2F5"
              font-size="11"
              font-weight="700"
            >
              {envName}
            </text>
            <text
              x={labelPt.x}
              y={labelPt.y + 6}
              text-anchor="middle"
              fill="#B2C3D1"
              font-size="9.5"
            >
              {`Rct: ${reactionText(env.reactionStatus)}`}
            </text>
            <text
              x={labelPt.x}
              y={labelPt.y + 20}
              text-anchor="middle"
              fill="#EDF2F5"
              font-size="9"
            >
              {chips.slice(0, 2).map((c) => c.label).join(" · ") || "Empty"}
            </text>
          </g>
        );
      })}

      <text x={cx} y={cy - 4} text-anchor="middle" fill="#EDF2F5" font-size="11.5" font-weight="700">
        {planetName}
      </text>
      <text x={cx} y={cy + 12} text-anchor="middle" fill="#B2C3D1" font-size="9.5">
        {`PDB L${planet.pdbLevel} ${planet.pdbStatus.toUpperCase()}`}
      </text>
    </svg>
  );
}

export function StarSystemMap({
  observed,
  catalog,
  selectedPlanetId,
  selectedEnvironId,
  onSelectEnviron,
}: StarSystemMapProps) {
  const system = catalog.systems[0];
  const planetNames = new Map<string, string>();
  const environNames = new Map<string, string>();
  if (system !== undefined) {
    for (const p of system.planets) {
      planetNames.set(p.id, p.name);
      for (const e of p.environs) {
        environNames.set(e.id, e.name);
      }
    }
  }

  return (
    <section class="sp-map-stage" aria-label="Star System Orbital Map">
      {(observed.planets ?? []).map((planet) => {
        const planetName = planetNames.get(planet.id) ?? planet.id;
        const isExpandedCards = planet.environs.length >= 5;
        const isSelectedPlanet = planet.id === selectedPlanetId;

        return (
          <article
            key={planet.id}
            class={`sp-planet-card${isSelectedPlanet ? " sp-selected" : ""}`}
            data-planet-id={planet.id}
            data-layout-mode={isExpandedCards ? "focused-cards" : "orbital-ring"}
          >
            <header class="sp-planet-header">
              <div>
                <h2 class="sp-planet-title">{planetName}</h2>
                <div class="sp-muted">
                  {formatLoyaltyLevel(planet.loyalty)} · PDB L{planet.pdbLevel} {planet.pdbStatus.toUpperCase()}
                  {planet.coupMarker ? " · Coup Marker" : ""}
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
                {planet.actualController === "insurgent"
                  ? "INS CONTROL"
                  : planet.actualController === "hegemony"
                    ? "HEG CONTROL"
                    : "CONTESTED"}
              </span>
            </header>

            {!isExpandedCards && (
              <PlanetOrbitalRing
                planet={planet}
                planetName={planetName}
                environNames={environNames}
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
                const envName = environNames.get(env.id) ?? env.id;
                const chips = buildEnvironChips(env);
                const statusLabel = reactionText(env.reactionStatus);
                return (
                  <button
                    key={env.id}
                    type="button"
                    class="sp-environ-card"
                    data-environ-id={env.id}
                    aria-pressed={env.id === selectedEnvironId}
                    onClick={() => onSelectEnviron(planet.id, env.id)}
                  >
                    <div style="display:flex;justify-content:space-between;width:100%;gap:6px;align-items:center;">
                      <strong>{envName}</strong>
                      <span class="sp-reaction-badge" data-status={env.reactionStatus}>
                        {statusLabel}
                      </span>
                    </div>
                    <div class="sp-chip-row">
                      {chips.length === 0 ? (
                        <span class="sp-muted">No forces</span>
                      ) : (
                        chips.map((chip) => (
                          <span
                            key={chip.id}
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
                        ))
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </article>
        );
      })}
    </section>
  );
}
