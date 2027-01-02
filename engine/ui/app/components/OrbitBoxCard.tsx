import { useMemo } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type { PublicCatalog } from "../../../core/client.js";
import type { PlanetId } from "../../../core/ids.js";
import type { ObservedOrbitBoxV2, ObservedPlanetV2 } from "../../../core/observation.js";
import { resolveEffectiveUnitTemplate } from "../../../core/unit-resolve.js";

export interface OrbitBoxCardProps {
  readonly planetId: PlanetId;
  readonly orbit: ObservedOrbitBoxV2;
  readonly planet?: ObservedPlanetV2 | undefined;
  readonly catalog: PublicCatalog;
  readonly onInspectStack?: (stackKind: "unintercepted" | "interception") => void;
}

export function OrbitBoxCard({
  planetId,
  orbit,
  planet,
  catalog,
  onInspectStack,
}: OrbitBoxCardProps) {
  const planetName = useMemo(() => {
    for (const sys of catalog.systems) {
      const found = sys.planets.find((p) => p.id === planetId);
      if (found) return found.name;
    }
    return planetId;
  }, [catalog.systems, planetId]);

  const unitTplById = useMemo(
    () => new Map(catalog.units.map((u) => [u.id, resolveEffectiveUnitTemplate(u, "province")])),
    [catalog.units],
  );

  const transportById = useMemo(
    () => new Map(catalog.transports.map((t) => [t.id, t])),
    [catalog.transports],
  );

  const revealedUnits = orbit.military.filter((m) => m.kind === "revealed_unit");
  const concealedStacks = orbit.military.filter((m) => m.kind === "concealed_stack");
  const activeOperatives = orbit.operatives.filter((op) => op.lane !== "prisoner");
  const prisoners = orbit.operatives.filter((op) => op.lane === "prisoner");
  const interception = orbit.interceptionStack ?? null;

  return (
    <section
      class="sp-section sp-orbit-box-card"
      data-testid="orbit-box-card"
      data-planet-id={planetId}
      aria-label={`${planetName} Orbit Box`}
    >
      <header class="sp-orbit-box-head">
        <h3>{planetName} · Orbit Box</h3>
        {planet && (
          <span class="sp-pill" data-testid="orbit-pdb-summary">
            PDB L{planet.pdbLevel} · {planet.pdbStatus === "up" ? "UP" : "DOWN"}
          </span>
        )}
      </header>

      <div class="sp-orbit-stack-block" data-testid="orbit-unintercepted-stack">
        <div class="sp-orbit-stack-head">
          <h4>Unintercepted Orbital Stack</h4>
          {onInspectStack && (
            <button
              type="button"
              class="sp-btn-xs"
              style="min-height:32px;min-width:32px;"
              onClick={() => onInspectStack("unintercepted")}
            >
              Inspect
            </button>
          )}
        </div>

        <div class="sp-chip-row">
          {revealedUnits.map((u) => {
            const tpl = unitTplById.get(u.templateId);
            return (
              <span key={u.unitId} class="sp-unit-chip" data-role={u.role}>
                {tpl?.name ?? u.templateId} ({u.environCombat}-{u.spaceCombat ?? tpl?.spaceCombat ?? 0})
                {u.loadedGroundUnitIds && u.loadedGroundUnitIds.length > 0 && (
                  <small> · Cargo ×{u.loadedGroundUnitIds.length}</small>
                )}
              </span>
            );
          })}

          {concealedStacks.map((stack) => (
            <div key={stack.handle} class="sp-unit-chip sp-unit-concealed" data-role={stack.role}>
              <span>Withheld ×{stack.count}</span>
              {stack.cargoGroups && stack.cargoGroups.length > 0 && (
                <small data-testid="orbit-cargo-groups">
                  {" "}
                  ({stack.cargoGroups.map((cg) => `${cg.carrierHandle}: ${cg.cargoUnitIds.length}`).join(", ")})
                </small>
              )}
            </div>
          ))}

          {revealedUnits.length === 0 && concealedStacks.length === 0 && (
            <span class="sp-muted">No orbital military units</span>
          )}
        </div>
      </div>

      {interception !== null && (
        <div class="sp-orbit-stack-block sp-orbit-interception" data-testid="orbit-interception-stack">
          <div class="sp-orbit-stack-head">
            <h4>Interception Stack</h4>
            <span
              class="sp-chip"
              data-testid="orbit-battle-resolved-badge"
            >
              {interception.battleResolved ? "Battle Resolved" : "Battle Pending"}
            </span>
            {onInspectStack && (
              <button
                type="button"
                class="sp-btn-xs"
                style="min-height:32px;min-width:32px;"
                onClick={() => onInspectStack("interception")}
              >
                Inspect
              </button>
            )}
          </div>
          <p class="sp-muted">
            {interception.role === "insurgent" ? "Insurgent" : "Hegemony"} · {interception.unitCount} unit
            {interception.unitCount === 1 ? "" : "s"}
            {interception.stackHandle ? ` (${interception.stackHandle})` : ""}
          </p>
        </div>
      )}

      {(activeOperatives.length > 0 || prisoners.length > 0 || orbit.transports.length > 0) && (
        <div class="sp-orbit-attachments">
          {activeOperatives.length > 0 && (
            <div class="sp-chip-row" data-testid="orbit-operatives">
              <span class="sp-lane-title">Operatives:</span>
              {activeOperatives.map((op) => {
                const def = resolveCharacterDef(catalog, op);
                return (
                  <span key={op.id} class="sp-leader-badge" data-role={op.role}>
                    {def?.name ?? op.id}
                    {op.detected ? " · Detected" : ""}
                  </span>
                );
              })}
            </div>
          )}

          {prisoners.length > 0 && (
            <div class="sp-chip-row" data-testid="orbit-prisoners">
              <span class="sp-lane-title">Prisoners:</span>
              {prisoners.map((op) => {
                const def = resolveCharacterDef(catalog, op);
                return (
                  <span key={op.id} class="sp-chip">
                    {def?.name ?? op.id} (Captive)
                  </span>
                );
              })}
            </div>
          )}

          {orbit.transports.length > 0 && (
            <div class="sp-chip-row" data-testid="orbit-transports">
              <span class="sp-lane-title">Transports:</span>
              {orbit.transports.map((tr) => {
                const def = transportById.get(tr.id);
                return (
                  <span key={tr.id} class="sp-chip">
                    {def?.name ?? tr.id}
                    {tr.damaged ? " · Damaged" : ""}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
