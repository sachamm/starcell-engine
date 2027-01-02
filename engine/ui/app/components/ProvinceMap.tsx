import { useMemo, useState } from "preact/hooks";
import type { PublicCatalog } from "../../../core/client.js";
import type { PlanetId, SystemId } from "../../../core/ids.js";
import type { ObservedStateV2 } from "../../../core/observation.js";

export const PROVINCE_MAP_MIN_ZOOM = 50;
export const PROVINCE_MAP_MAX_ZOOM = 250;
export const PROVINCE_MAP_ZOOM_STEP = 25;

export function clampProvinceZoom(zoomPercent: number): number {
  return Math.max(PROVINCE_MAP_MIN_ZOOM, Math.min(PROVINCE_MAP_MAX_ZOOM, Math.round(zoomPercent)));
}

export interface ProvinceMapProps {
  readonly observed: ObservedStateV2;
  readonly catalog: PublicCatalog;
  readonly selectedSystemId?: SystemId | null | undefined;
  readonly waypointSystemIds?: readonly SystemId[] | undefined;
  readonly onSelectSystem?: (systemId: SystemId) => void;
  readonly onSelectOrbit?: (planetId: PlanetId) => void;
  readonly onToggleWaypoint?: (systemId: SystemId) => void;
  readonly onClearWaypoints?: () => void;
}

interface SystemNodeLayout {
  readonly systemId: SystemId;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly planetIds: readonly PlanetId[];
  readonly driftCount: number;
  readonly isEntrySystem: boolean;
}

export function ProvinceMap({
  observed,
  catalog,
  selectedSystemId = null,
  waypointSystemIds = [],
  onSelectSystem,
  onSelectOrbit,
  onToggleWaypoint,
  onClearWaypoints,
}: ProvinceMapProps) {
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [pan, setPan] = useState<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const [focusedIndex, setFocusedIndex] = useState<number>(0);

  const entrySystemSet = useMemo(
    () => new Set((catalog.entrySystems ?? []).map((e) => e.systemId)),
    [catalog.entrySystems],
  );

  const driftCountBySystem = useMemo(() => {
    const map = new Map<SystemId, number>();
    for (const stack of observed.driftStacks ?? []) {
      map.set(stack.systemId, (map.get(stack.systemId) ?? 0) + 1);
    }
    return map;
  }, [observed.driftStacks]);

  const layouts: readonly SystemNodeLayout[] = useMemo(() => {
    const count = Math.max(1, catalog.systems.length);
    const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
    return catalog.systems.map((sys, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      return {
        systemId: sys.id,
        name: sys.name,
        x: 110 + col * 180,
        y: 90 + row * 150,
        planetIds: sys.planets.map((p) => p.id),
        driftCount: driftCountBySystem.get(sys.id) ?? 0,
        isEntrySystem: entrySystemSet.has(sys.id),
      };
    });
  }, [catalog.systems, driftCountBySystem, entrySystemSet]);

  const layoutById = useMemo(
    () => new Map(layouts.map((l) => [l.systemId, l])),
    [layouts],
  );

  const lanes = useMemo(() => {
    const seen = new Set<string>();
    const result: {
      readonly key: string;
      readonly from: SystemNodeLayout;
      readonly to: SystemNodeLayout;
      readonly distance: number;
      readonly hazard: number;
    }[] = [];
    for (const sys of catalog.systems) {
      const from = layoutById.get(sys.id);
      if (!from) continue;
      for (const route of sys.spaceRoutes ?? []) {
        const to = layoutById.get(route.toSystemId);
        if (!to) continue;
        const pairKey = [sys.id, route.toSystemId].sort().join("::");
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);
        result.push({
          key: pairKey,
          from,
          to,
          distance: route.jumpDistance,
          hazard: route.hazardModifier ?? 0,
        });
      }
    }
    return result;
  }, [catalog.systems, layoutById]);

  const waypointSet = useMemo(() => new Set(waypointSystemIds), [waypointSystemIds]);

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClearWaypoints?.();
      return;
    }
    if (e.shiftKey && e.key.startsWith("Arrow")) {
      e.preventDefault();
      const step = 32;
      setPan((prev) => ({
        x: prev.x + (e.key === "ArrowLeft" ? step : e.key === "ArrowRight" ? -step : 0),
        y: prev.y + (e.key === "ArrowUp" ? step : e.key === "ArrowDown" ? -step : 0),
      }));
      return;
    }
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      if (layouts.length === 0) return;
      const next = (focusedIndex + 1) % layouts.length;
      setFocusedIndex(next);
      const target = layouts[next];
      if (target) onSelectSystem?.(target.systemId);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      if (layouts.length === 0) return;
      const next = (focusedIndex - 1 + layouts.length) % layouts.length;
      setFocusedIndex(next);
      const target = layouts[next];
      if (target) onSelectSystem?.(target.systemId);
    }
  };

  const viewWidth = Math.max(480, Math.ceil(Math.sqrt(Math.max(1, layouts.length))) * 190 + 120);
  const viewHeight = Math.max(320, Math.ceil(layouts.length / Math.max(1, Math.ceil(Math.sqrt(Math.max(1, layouts.length))))) * 160 + 100);
  const scale = zoomPercent / 100;

  return (
    <section
      class="sp-map-stage sp-province-map"
      data-testid="province-map"
      aria-label="Province strategic star map"
      tabIndex={0}
      onKeyDown={handleKeyDown}
    >
      <div class="sp-map-toolbar" role="toolbar" aria-label="Province map zoom controls">
        <button
          type="button"
          class="sp-btn-xs"
          style="min-height:36px;min-width:36px;"
          aria-label="Zoom out"
          aria-disabled={zoomPercent <= PROVINCE_MAP_MIN_ZOOM ? "true" : undefined}
          onClick={() => setZoomPercent((z) => clampProvinceZoom(z - PROVINCE_MAP_ZOOM_STEP))}
        >
          −
        </button>
        <span class="sp-pill" data-testid="province-map-zoom">
          {zoomPercent}%
        </span>
        <button
          type="button"
          class="sp-btn-xs"
          style="min-height:36px;min-width:36px;"
          aria-label="Zoom in"
          aria-disabled={zoomPercent >= PROVINCE_MAP_MAX_ZOOM ? "true" : undefined}
          onClick={() => setZoomPercent((z) => clampProvinceZoom(z + PROVINCE_MAP_ZOOM_STEP))}
        >
          +
        </button>
        <button
          type="button"
          class="sp-btn-xs"
          style="min-height:36px;min-width:36px;"
          onClick={() => {
            setZoomPercent(100);
            setPan({ x: 0, y: 0 });
          }}
        >
          Reset
        </button>
        {waypointSystemIds.length > 0 && (
          <button
            type="button"
            class="sp-btn-xs"
            style="min-height:36px;min-width:36px;"
            onClick={() => onClearWaypoints?.()}
          >
            Clear Waypoints ({waypointSystemIds.length})
          </button>
        )}
      </div>

      <svg
        class="sp-province-svg"
        viewBox={`0 0 ${viewWidth} ${viewHeight}`}
        role="group"
        aria-label="Province star systems and space lanes"
      >
        <g transform={`translate(${pan.x} ${pan.y}) scale(${scale})`}>
          {lanes.map((lane) => (
            <g key={lane.key} class="sp-space-lane">
              <line
                x1={lane.from.x}
                y1={lane.from.y}
                x2={lane.to.x}
                y2={lane.to.y}
                stroke="currentColor"
                stroke-width="2"
                stroke-dasharray={lane.hazard > 0 ? "5 4" : undefined}
              />
              <text
                x={(lane.from.x + lane.to.x) / 2}
                y={(lane.from.y + lane.to.y) / 2 - 6}
                text-anchor="middle"
                font-size="11"
              >
                D{lane.distance}{lane.hazard !== 0 ? ` (${lane.hazard > 0 ? `+${lane.hazard}` : lane.hazard})` : ""}
              </text>
            </g>
          ))}

          {layouts.map((node, idx) => {
            const isSelected = selectedSystemId === node.systemId;
            const isWaypoint = waypointSet.has(node.systemId);
            const orbitCount = node.planetIds.reduce((sum, pid) => {
              const orbit = observed.orbits?.[pid];
              return sum + (orbit ? orbit.military.length + orbit.operatives.length : 0);
            }, 0);
            return (
              <g
                key={node.systemId}
                class={`sp-system-node${isSelected ? " sp-selected" : ""}${isWaypoint ? " sp-waypoint" : ""}`}
                data-system-id={node.systemId}
                role="button"
                tabIndex={idx === focusedIndex ? 0 : -1}
                aria-label={`${node.name}${node.isEntrySystem ? ", off-map entry system" : ""}${node.driftCount > 0 ? `, ${node.driftCount} drift stack` : ""}`}
                aria-pressed={isSelected}
                onClick={() => {
                  setFocusedIndex(idx);
                  onSelectSystem?.(node.systemId);
                }}
                onDblClick={() => onToggleWaypoint?.(node.systemId)}
              >
                {/* >= 36 CSS px hit target (r=22 => 44x44) */}
                <circle cx={node.x} cy={node.y} r="22" class="sp-system-hit" />
                <text x={node.x} y={node.y + 36} text-anchor="middle" font-size="12">
                  {node.name}
                </text>
                {node.isEntrySystem && (
                  <text x={node.x} y={node.y - 28} text-anchor="middle" font-size="10" class="sp-entry-badge">
                    OFF-MAP ENTRY
                  </text>
                )}
                {orbitCount > 0 && (
                  <g
                    role="button"
                    tabIndex={-1}
                    aria-label={`Inspect orbit in ${node.name}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const firstPid = node.planetIds[0];
                      if (firstPid) onSelectOrbit?.(firstPid);
                    }}
                  >
                    <rect x={node.x + 24} y={node.y - 18} width="36" height="36" rx="6" class="sp-orbit-badge" />
                    <text x={node.x + 42} y={node.y + 4} text-anchor="middle" font-size="10">
                      ORB {orbitCount}
                    </text>
                  </g>
                )}
                {node.driftCount > 0 && (
                  <g class="sp-drift-badge" data-testid={`drift-badge-${node.systemId}`}>
                    <rect x={node.x - 60} y={node.y - 18} width="36" height="36" rx="6" />
                    <text x={node.x - 42} y={node.y + 4} text-anchor="middle" font-size="10">
                      DRF {node.driftCount}
                    </text>
                  </g>
                )}
              </g>
            );
          })}
        </g>
      </svg>
    </section>
  );
}
