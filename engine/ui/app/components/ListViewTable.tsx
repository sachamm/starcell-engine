import { useMoveTarget } from "./MoveTargets.js";
import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import {
  DeploymentBanner, type DeploymentBoard, locationTarget, StagedPieces,
} from "./DeploymentTargets.js";
import { deploymentMapState, provinceObservation } from "../../view-model/deployment.js";
import {
  buildStarSystemListView,
  LIST_GROUPS,
  type LocationKey,
} from "../../view-model/list-view.js";

export type ListViewDeploymentProps = DeploymentBoard;

export interface ListViewTableProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
  readonly selectedLocation?: LocationKey | null;
  readonly onSelectLocation?: (location: LocationKey) => void;
  readonly deployment?: ListViewDeploymentProps | null;
}

function formatLocationSummary(loc: LocationKey): string {
  switch (loc.kind) {
    case "system": return `System · ${loc.systemId}`;
    case "lane": return `Lane · ${loc.fromSystemId} ↔ ${loc.toSystemId}`;
    case "orbit": return `Orbit · ${loc.planetId}`;
    case "planet": return `Planet · ${loc.planetId}`;
    case "drift": return `Drift · ${loc.driftId}`;
    case "environ": return `Environ · ${loc.environId}`;
    case "off_map": return `Off-map · ${loc.role === "insurgent" ? "Insurgent" : "Hegemony"}`;
  }
}

export function ListViewTable({
  observed,
  catalog,
  selectedEnvironId,
  onSelectEnviron,
  selectedLocation = null,
  onSelectLocation,
  deployment = null,
}: ListViewTableProps) {
  const moveTarget = useMoveTarget();
  const vm = buildStarSystemListView(deploymentMapState(observed, deployment?.roster), catalog);
  const deployActive = Boolean(deployment?.active && !deployment.entersFromSpace);
  const withheldUnits = provinceObservation(observed).withheldUnits ?? [];
  const isProvince = catalog.ruleset.tier === "province";
  const unitNameById = new Map(catalog.units.map((u) => [u.id, u.name]));

  return (
    <section aria-label="Accessible Star System List View" style="display:flex;flex-direction:column;gap:14px;">
      {deployment?.active && <DeploymentBanner board={deployment} list />}
      <div class="sp-table-wrap">
        <table class="sp-table" role="table" aria-label="Planets table">
          <thead>
            <tr role="row">
              <th scope="col" role="columnheader">Planet</th>
              <th scope="col" role="columnheader">Control State</th>
              <th scope="col" role="columnheader">Controlled By</th>
              <th scope="col" role="columnheader">Loyalty</th>
              <th scope="col" role="columnheader">Defense Base</th>
              <th scope="col" role="columnheader">Coup Marker</th>
              <th scope="col" role="columnheader">Popular Surge</th>
            </tr>
          </thead>
          <tbody>
            {vm.planets.map((p) => (
              <tr key={p.planetId} role="row">
                <th scope="row" role="rowheader" data-col-label="Planet">{p.planetName}</th>
                <td role="cell" data-col-label="Control State"><span class="sp-cell-label" aria-hidden="true">Control State: </span>{p.controlStateLabel}</td>
                <td role="cell" data-col-label="Controlled By"><span class="sp-cell-label" aria-hidden="true">Controlled By: </span>{p.actualControllerLabel}</td>
                <td role="cell" data-col-label="Loyalty"><span class="sp-cell-label" aria-hidden="true">Loyalty: </span>{p.loyaltyLabel}</td>
                <td role="cell" data-col-label="Defense Base"><span class="sp-cell-label" aria-hidden="true">Defense Base: </span>{p.pdbLabel}</td>
                <td role="cell" data-col-label="Coup Marker"><span class="sp-cell-label" aria-hidden="true">Coup Marker: </span>{p.coupMarker ? "Active" : "None"}</td>
                <td role="cell" data-col-label="Popular Surge"><span class="sp-cell-label" aria-hidden="true">Popular Surge: </span>{p.popularSurgeLabel}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div class="sp-table-wrap">
        <table class="sp-table" role="table" aria-label="Environs table">
          <thead>
            <tr role="row">
              <th scope="col" role="columnheader">Environ</th>
              {deployActive && <th scope="col" role="columnheader">Deployment</th>}
              <th scope="col" role="columnheader">Planet</th>
              <th scope="col" role="columnheader">Type / Size</th>
              <th scope="col" role="columnheader">Reaction</th>
              <th scope="col" role="columnheader">Military</th>
              <th scope="col" role="columnheader">Operative Lanes</th>
              <th scope="col" role="columnheader">Prisoners</th>
              <th scope="col" role="columnheader">Missions</th>
              <th scope="col" role="columnheader">Insurgent Camp</th>
              <th scope="col" role="columnheader">Action</th>
            </tr>
          </thead>
          <tbody>
            {vm.environs.map((e) => {
              const deploySummary =
                deployActive && deployment !== null
                  ? deployment.summariesByEnvironId[e.environId]
                  : undefined;
              return (
                <tr key={e.environId} role="row" data-environ-id={e.environId} {...locationTarget(deployment, deploySummary)} {...moveTarget(e.environId)}>
                  <th scope="row" role="rowheader" data-col-label="Environ">{e.environName}</th>
                  {deployActive && (
                    <td role="cell" class="sp-deploy-cell" data-col-label="Deployment">
                      <span class="sp-cell-label" aria-hidden="true">Deployment: </span>
                      {deploySummary?.eligible && deployment ? (
                        <>
                          <div class="sp-chip-row">
                            <span class="sp-deploy-meter">
                              {`MIL ${deploySummary.totalMilCount}/${deploySummary.milCap}`}
                            </span>
                            {deployment.selectedLabel && (
                              <button
                                type="button"
                                class="sp-btn-xs"
                                disabled={!deployment.editable || !deploySummary.canAcceptSelected}
                                title={deploySummary.rejectSelectedReason ?? "Deploy selected force here"}
                                onClick={() => deployment.onClickEnvironForDeploy(e.planetId, e.environId)}
                              >
                                {deploySummary.canAcceptSelected
                                  ? "Deploy Here"
                                  : (deploySummary.rejectSelectedReason ?? "Blocked")}
                              </button>
                            )}
                          </div>
                          <StagedPieces board={deployment} target={deploySummary} />
                        </>
                      ) : <span class="sp-muted">No control</span>}
                    </td>
                  )}
                  <td role="cell" data-col-label="Planet"><span class="sp-cell-label" aria-hidden="true">Planet: </span>{e.planetName}</td>
                  <td role="cell" data-col-label="Type / Size"><span class="sp-cell-label" aria-hidden="true">Type / Size: </span>{`${e.environType} (Size ${e.size})`}</td>
                  <td role="cell" data-col-label="Reaction"><span class="sp-cell-label" aria-hidden="true">Reaction: </span>{e.reactionStatusLabel}</td>
                  <td role="cell" data-col-label="Military"><span class="sp-cell-label" aria-hidden="true">Military: </span>{e.militarySummary}</td>
                  <td role="cell" data-col-label="Operative Lanes"><span class="sp-cell-label" aria-hidden="true">Operative Lanes: </span>{`With Military: ${e.withMilitaryCount} · Mission-Ready: ${e.missionReadyCount}`}</td>
                  <td role="cell" data-col-label="Prisoners"><span class="sp-cell-label" aria-hidden="true">Prisoners: </span>{e.prisonerCount}</td>
                  <td role="cell" data-col-label="Missions"><span class="sp-cell-label" aria-hidden="true">Missions: </span>{e.missionSummary}</td>
                  <td role="cell" data-col-label="Insurgent Camp"><span class="sp-cell-label" aria-hidden="true">Insurgent Camp: </span>{e.hasInsurgentCamp ? "Present" : "None"}</td>
                  <td role="cell" data-col-label="Action">
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button
                        type="button"
                        aria-pressed={e.environId === selectedEnvironId}
                        class={e.environId === selectedEnvironId ? "sp-btn-active" : ""}
                        onClick={() => {
                          onSelectEnviron(e.planetId, e.environId);
                          onSelectLocation?.({ kind: "environ", environId: e.environId });
                        }}
                      >
                        {e.environId === selectedEnvironId ? "Selected" : "Inspect"}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div class="sp-table-wrap">
        <table class="sp-table" role="table" aria-label="Operatives table">
          <thead>
            <tr role="row">
              <th scope="col" role="columnheader">Operative</th>
              <th scope="col" role="columnheader">Faction</th>
              <th scope="col" role="columnheader">Location</th>
              <th scope="col" role="columnheader">Lane</th>
              <th scope="col" role="columnheader">Wounds</th>
              <th scope="col" role="columnheader">Detection</th>
              <th scope="col" role="columnheader">Healing</th>
            </tr>
          </thead>
          <tbody>
            {deployment?.roster.operatives.map((op) => {
              const site = Object.values(deployment.summariesByEnvironId)
                .find((env) => env.stagedOperativeIds.includes(op.operativeId));
              return (
                <tr key={op.operativeId} role="row">
                  <th scope="row" role="rowheader" data-col-label="Operative">{op.name}</th>
                  <td role="cell" data-col-label="Faction"><span class="sp-cell-label" aria-hidden="true">Faction: </span>{deployment.roster.role === "hegemony" ? "Hegemony" : "Insurgent"}</td>
                  <td role="cell" data-col-label="Location"><span class="sp-cell-label" aria-hidden="true">Location: </span>{site ? `${site.planetName} — ${site.environName}` :
                    op.lane === "in_transit" ? "In transit" : "Awaiting placement"}</td>
                  <td role="cell" colSpan={4} data-col-label="Lane"><span class="sp-cell-label" aria-hidden="true">Lane: </span>Staging{op.transportName && ` · ${op.transportName}`}</td>
                </tr>
              );
            })}
            {vm.operatives.map((op) => (
              <tr key={op.operativeId} role="row">
                <th scope="row" role="rowheader" data-col-label="Operative">{op.operativeName}</th>
                <td role="cell" data-col-label="Faction"><span class="sp-cell-label" aria-hidden="true">Faction: </span>{op.roleLabel}</td>
                <td role="cell" data-col-label="Location"><span class="sp-cell-label" aria-hidden="true">Location: </span>{op.locationLabel}</td>
                <td role="cell" data-col-label="Lane"><span class="sp-cell-label" aria-hidden="true">Lane: </span>{op.laneLabel}</td>
                <td role="cell" data-col-label="Wounds"><span class="sp-cell-label" aria-hidden="true">Wounds: </span>{op.wounds}</td>
                <td role="cell" data-col-label="Detection"><span class="sp-cell-label" aria-hidden="true">Detection: </span>{op.detectionLabel}</td>
                <td role="cell" data-col-label="Healing"><span class="sp-cell-label" aria-hidden="true">Healing: </span>{op.healingReadinessLabel}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {withheldUnits.length > 0 && (
        <div class="sp-table-wrap">
          <table class="sp-table" role="table" aria-label="Withheld units table" data-testid="withheld-units-table">
            <thead>
              <tr role="row">
                <th scope="col" role="columnheader">Unit</th>
                <th scope="col" role="columnheader">Status</th>
                <th scope="col" role="columnheader">Release Order</th>
              </tr>
            </thead>
            <tbody>
              {withheldUnits.map((unit, idx) => (
                <tr key={unit.unitId ?? `withheld_${idx}`} role="row">
                  <th scope="row" role="rowheader" data-col-label="Unit">
                    {unitNameById.get(unit.templateId) ?? unit.templateId}
                  </th>
                  <td role="cell" data-col-label="Status">
                    <span class="sp-cell-label" aria-hidden="true">Status: </span>Withheld
                  </td>
                  <td role="cell" data-col-label="Release Order">
                    <span class="sp-cell-label" aria-hidden="true">Release Order: </span>
                    {`#${unit.creationRank + 1}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isProvince && (
        <section class="sp-province-list-groups" aria-label="Province entities by category" data-testid="province-list-groups">
          {LIST_GROUPS.map((groupName) => {
            const rows = vm.groups[groupName];
            return (
              <div key={groupName} class="sp-table-wrap" data-list-group={groupName}>
                <table class="sp-table" role="table" aria-label={groupName}>
                  <thead>
                    <tr role="row">
                      <th scope="col" role="columnheader">{groupName}</th>
                      <th scope="col" role="columnheader">Location</th>
                      <th scope="col" role="columnheader">Status</th>
                      {onSelectLocation && <th scope="col" role="columnheader">Action</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.length === 0 ? (
                      <tr role="row">
                        <td role="cell" colSpan={onSelectLocation ? 4 : 3} class="sp-muted">
                          No entries
                        </td>
                      </tr>
                    ) : (
                      rows.map((row) => {
                        const isSelected =
                          selectedLocation !== null &&
                          JSON.stringify(selectedLocation) === JSON.stringify(row.location);
                        return (
                          <tr key={`${groupName}_${row.id}`} role="row">
                            <th scope="row" role="rowheader" data-col-label={groupName}>{row.label}</th>
                            <td role="cell" data-col-label="Location">
                              <span class="sp-cell-label" aria-hidden="true">Location: </span>
                              {formatLocationSummary(row.location)}
                            </td>
                            <td role="cell" data-col-label="Status">
                              <span class="sp-cell-label" aria-hidden="true">Status: </span>
                              {row.status ?? "Active"}
                            </td>
                            {onSelectLocation && (
                              <td role="cell" data-col-label="Action">
                                <button
                                  type="button"
                                  class={isSelected ? "sp-btn-xs sp-btn-active" : "sp-btn-xs"}
                                  aria-pressed={isSelected}
                                  onClick={() => onSelectLocation(row.location)}
                                >
                                  {isSelected ? "Selected" : "Focus"}
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            );
          })}
        </section>
      )}
    </section>
  );
}
