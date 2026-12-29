import { useMoveTarget } from "./MoveTargets.js";
import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import {
  DeploymentBanner, type DeploymentBoard, locationTarget, StagedPieces,
} from "./DeploymentTargets.js";
import { deploymentMapState } from "../../view-model/deployment.js";
import { buildStarSystemListView } from "../../view-model/list-view.js";

export type ListViewDeploymentProps = DeploymentBoard;

export interface ListViewTableProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly selectedEnvironId: string;
  readonly onSelectEnviron: (planetId: string, environId: string) => void;
  readonly deployment?: ListViewDeploymentProps | null;
}

export function ListViewTable({
  observed,
  catalog,
  selectedEnvironId,
  onSelectEnviron,
  deployment = null,
}: ListViewTableProps) {
  const moveTarget = useMoveTarget();
  const vm = buildStarSystemListView(deploymentMapState(observed, deployment?.roster), catalog);
  const deployActive = Boolean(deployment?.active && !deployment.entersFromSpace);

  return (
    <section aria-label="Accessible Star System List View" style="display:flex;flex-direction:column;gap:14px;">
      {deployment?.active && <DeploymentBanner board={deployment} list />}
      <div class="sp-table-wrap">
        <table class="sp-table" aria-label="Planets table">
          <thead>
            <tr>
              <th scope="col">Planet</th>
              <th scope="col">Control State</th>
              <th scope="col">Controlled By</th>
              <th scope="col">Loyalty</th>
              <th scope="col">Defense Base</th>
              <th scope="col">Coup Marker</th>
              <th scope="col">Popular Surge</th>
            </tr>
          </thead>
          <tbody>
            {vm.planets.map((p) => (
              <tr key={p.planetId}>
                <th scope="row">{p.planetName}</th>
                <td>{p.controlStateLabel}</td>
                <td>{p.actualControllerLabel}</td>
                <td>{p.loyaltyLabel}</td>
                <td>{p.pdbLabel}</td>
                <td>{p.coupMarker ? "Active" : "None"}</td>
                <td>{p.popularSurgeLabel}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div class="sp-table-wrap">
        <table class="sp-table" aria-label="Environs table">
          <thead>
            <tr>
              <th scope="col">Environ</th>
              {deployActive && <th scope="col">Deployment</th>}
              <th scope="col">Planet</th>
              <th scope="col">Type / Size</th>
              <th scope="col">Reaction</th>
              <th scope="col">Military</th>
              <th scope="col">Operative Lanes</th>
              <th scope="col">Prisoners</th>
              <th scope="col">Missions</th>
              <th scope="col">Insurgent Camp</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {vm.environs.map((e) => {
              const deploySummary =
                deployActive && deployment !== null
                  ? deployment.summariesByEnvironId[e.environId]
                  : undefined;
              return (
                <tr key={e.environId} data-environ-id={e.environId} {...locationTarget(deployment, deploySummary)} {...moveTarget(e.environId)}>
                  <th scope="row">{e.environName}</th>
                  {deployActive && (
                    <td class="sp-deploy-cell">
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
                  <td>{e.planetName}</td>
                  <td>{`${e.environType} (Size ${e.size})`}</td>
                  <td>{e.reactionStatusLabel}</td>
                  <td>{e.militarySummary}</td>
                  <td>{`With Military: ${e.withMilitaryCount} · Mission-Ready: ${e.missionReadyCount}`}</td>
                  <td>{e.prisonerCount}</td>
                  <td>{e.missionSummary}</td>
                  <td>{e.hasInsurgentCamp ? "Present" : "None"}</td>
                  <td>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button
                        type="button"
                        aria-pressed={e.environId === selectedEnvironId}
                        class={e.environId === selectedEnvironId ? "sp-btn-active" : ""}
                        onClick={() => onSelectEnviron(e.planetId, e.environId)}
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
        <table class="sp-table" aria-label="Operatives table">
          <thead>
            <tr>
              <th scope="col">Operative</th>
              <th scope="col">Faction</th>
              <th scope="col">Location</th>
              <th scope="col">Lane</th>
              <th scope="col">Wounds</th>
              <th scope="col">Detection</th>
              <th scope="col">Healing</th>
            </tr>
          </thead>
          <tbody>
            {deployment?.roster.operatives.map((op) => {
              const site = Object.values(deployment.summariesByEnvironId)
                .find((env) => env.stagedOperativeIds.includes(op.operativeId));
              return (
                <tr key={op.operativeId}>
                  <th scope="row">{op.name}</th>
                  <td>{deployment.roster.role === "hegemony" ? "Hegemony" : "Insurgent"}</td>
                  <td>{site ? `${site.planetName} — ${site.environName}` :
                    op.lane === "in_transit" ? "In transit" : "Awaiting placement"}</td>
                  <td colSpan={4}>Staging{op.transportName && ` · ${op.transportName}`}</td>
                </tr>
              );
            })}
            {vm.operatives.map((op) => (
              <tr key={op.operativeId}>
                <th scope="row">{op.operativeName}</th>
                <td>{op.roleLabel}</td>
                <td>{op.locationLabel}</td>
                <td>{op.laneLabel}</td>
                <td>{op.wounds}</td>
                <td>{op.detectionLabel}</td>
                <td>{op.healingReadinessLabel}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
