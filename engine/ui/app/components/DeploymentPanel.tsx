import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import type {
  DeploymentCommitState,
  DeploymentDraftState,
  DeploymentEnvironSummary,
  DeploymentRoster,
  DeploymentTokenRef,
} from "../../view-model/deployment.js";
import { buildUnitTooltip } from "../../view-model/rules-glossary.js";
import { Tooltip } from "./Tooltip.js";

export interface DeploymentPanelProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly roster: DeploymentRoster;
  readonly draft: DeploymentDraftState;
  readonly environSummaries: readonly DeploymentEnvironSummary[];
  readonly commitState: DeploymentCommitState;
  readonly inputUnlocked: boolean;
  readonly submitting: boolean;
  readonly assetMap?: Readonly<Record<string, string>>;
  readonly tooltipsEnabled?: boolean;
  readonly onSelectToken: (token: DeploymentTokenRef) => void;
  readonly onAssignToken: (token: DeploymentTokenRef, environId: string) => void;
  readonly onUnassignToken: (token: DeploymentTokenRef) => void;
  readonly onAutoDeploy: () => void;
  readonly onUndo: () => void;
  readonly onClear: () => void;
  readonly onReset: () => void;
  readonly onCommit: () => void;
}

export function DeploymentPanel({
  observed,
  catalog,
  roster,
  draft,
  environSummaries,
  commitState,
  inputUnlocked,
  submitting,
  assetMap = {},
  tooltipsEnabled = true,
  onSelectToken,
  onAssignToken,
  onUnassignToken,
  onAutoDeploy,
  onUndo,
  onClear,
  onReset,
  onCommit,
}: DeploymentPanelProps) {
  const unitTplById = new Map(catalog.units.map((u) => [u.id, u]));
  const eligibleSummaries = environSummaries.filter((s) => s.eligible);
  const summaryById = new Map(environSummaries.map((s) => [s.environId, s]));
  const unplaceableSet = new Set(commitState.unplaceableUnitIds);
  const heldInReserveSet = new Set(commitState.heldInReserveUnitIds);

  const isSelected = (kind: "unit" | "operative", id: string): boolean =>
    draft.selectedToken?.kind === kind && draft.selectedToken.id === id;

  return (
    <section
      class="sp-deploy-panel"
      data-testid="deployment-panel"
      aria-label={roster.entersFromSpace ? "Orbital Staging Roster" : "Starting Deployment Staging"}
    >
      <div class="sp-deploy-header">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
          <h3 style="margin:0;font-size:13.5px;">
            {roster.entersFromSpace ? "Orbital Staging" : "Starting Deployment"}
          </h3>
          <span
            class={
              observed.viewerRole === "insurgent"
                ? "sp-chip sp-chip-insurgent"
                : "sp-chip sp-chip-hegemony"
            }
          >
            {observed.viewerRole === "insurgent" ? "INSURGENT" : "HEGEMONY"}
          </span>
        </div>

        <div class="sp-deploy-progress" data-testid="deployment-progress">
          {roster.entersFromSpace
            ? "Ready for entry · No controlled worlds"
            : `${commitState.placedUnits}/${commitState.totalPlaceableUnits} Military · ${commitState.placedOperatives}/${commitState.totalPlaceableOperatives} Operatives`}
        </div>

        {!roster.entersFromSpace && (
          <div class="sp-deploy-rule-note">
            Each side may place up to <strong>one military unit per point of size</strong>.
            Operatives and transports have no stacking cap.
          </div>
        )}
      </div>

      {roster.entersFromSpace ? (
        <div class="sp-section" data-testid="orbital-staging-card">
          <h4>Turn one · Movement</h4>
          <p class="sp-muted" style="margin:0;font-size:12px;">
            Your operatives and transports begin in space. Choose where to land during Operations.
            {roster.units.length > 0 && " Starting military units stay in the reserve pool."}
          </p>

          {roster.operatives.length > 0 && (
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:6px;">
              <span class="sp-lane-title">{`Operatives in Transit (${roster.operatives.length})`}</span>
              {roster.operatives.map((op) => {
                const portrait = op.portrait ? assetMap[op.portrait] : undefined;
                return (
                  <div
                    key={op.operativeId}
                    class="sp-deploy-card sp-deploy-card-placed"
                    data-testid="staged-operative-card"
                    data-operative-id={op.operativeId}
                  >
                    <div style="display:flex;align-items:center;gap:8px;">
                      {portrait !== undefined && (
                        <img
                          src={portrait}
                          alt=""
                          aria-hidden="true"
                          width="36"
                          height="36"
                          class="sp-portrait-mini"
                        />
                      )}
                      <div style="min-width:0;flex:1;">
                        <div style="font-weight:700;font-size:12.5px;">{op.name}</div>
                        <div class="sp-muted" style="font-size:11px;">
                          {op.transportName ? `Aboard ${op.transportName}` : "Orbital transit"}
                        </div>
                      </div>
                      <span class="sp-pill">Transit</span>
                    </div>
                    <div class="sp-stat-mini-grid" aria-label={`${op.name} stats`}>
                      <span>{`CMB ${op.stats.combat}`}</span>
                      <span>{`END ${op.stats.endurance}`}</span>
                      <span>{`INT ${op.stats.intelligence}`}</span>
                      <span>{`LDR ${op.stats.leadership}`}</span>
                      <span>{`DIP ${op.stats.diplomacy}`}</span>
                      <span>{`NAV ${op.stats.navigation}`}</span>
                    </div>
                    {op.traits.length > 0 && (
                      <div class="sp-muted" style="font-size:11px;">
                        {`Traits: ${op.traits.join("; ")}`}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {roster.units.length > 0 && (
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:8px;">
              <span class="sp-lane-title">{`Reserve Military Pool (${roster.units.length})`}</span>
              {roster.units.map((u) => {
                const iconUrl = u.counterIcon ? assetMap[u.counterIcon] : undefined;
                return (
                  <div
                    key={u.unitId}
                    class="sp-deploy-card"
                    data-testid="staged-unit-card"
                    data-unit-id={u.unitId}
                  >
                    <div style="display:flex;align-items:center;gap:6px;justify-content:space-between;">
                      <span style="display:flex;align-items:center;gap:6px;min-width:0;">
                        {iconUrl !== undefined && (
                          <img src={iconUrl} alt="" aria-hidden="true" width="18" height="18" />
                        )}
                        <strong style="font-size:12px;">{u.name}</strong>
                      </span>
                      <span class="sp-pill">{`${u.environCombat} SP`}</span>
                    </div>
                    <div class="sp-chip-row">
                      <span class="sp-muted" style="font-size:11px;">
                        Unavailable for starting deployment
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          <div class="sp-deploy-toolbar" data-testid="deployment-toolbar" role="group" aria-label="Deployment draft controls">
            <button type="button" class="sp-btn-xs" onClick={onAutoDeploy}>
              Auto-Deploy
            </button>
            <button
              type="button"
              class="sp-btn-xs"
              disabled={draft.history.length === 0}
              onClick={onUndo}
            >
              Undo
            </button>
            <button
              type="button"
              class="sp-btn-xs"
              disabled={
                Object.keys(draft.unitAssignments).length === 0 &&
                Object.keys(draft.operativeAssignments).length === 0
              }
              onClick={onClear}
            >
              Clear
            </button>
            <button type="button" class="sp-btn-xs" onClick={onReset}>
              Reset
            </button>
          </div>

          {/* Military Units Staging */}
          {roster.units.length > 0 && (
            <div class="sp-section" data-testid="deployment-units-list">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <h4 style="margin:0;">{`Military Units (${commitState.placedUnits}/${commitState.totalPlaceableUnits})`}</h4>
                <span class="sp-pill">Cap &le; Size</span>
              </div>
              {roster.units.map((u) => {
                const tpl = unitTplById.get(u.templateId);
                const iconUrl = u.counterIcon ? assetMap[u.counterIcon] : undefined;
                const assignedEnvId = draft.unitAssignments[u.unitId] ?? "";
                const assignedSummary = assignedEnvId ? summaryById.get(assignedEnvId) : undefined;
                const unplaceable = unplaceableSet.has(u.unitId);
                const fullReserve = !unplaceable && assignedEnvId === "" && heldInReserveSet.has(u.unitId);
                const selected = isSelected("unit", u.unitId);

                return (
                  <Tooltip
                    key={u.unitId}
                    content={tpl ? buildUnitTooltip(tpl) : null}
                    enabled={tooltipsEnabled && !selected}
                  >
                    <div
                      class={`sp-deploy-card${selected ? " sp-selected" : ""}${assignedEnvId ? " sp-deploy-card-placed" : ""}`}
                      data-testid="staged-unit-card"
                      data-unit-id={u.unitId}
                    >
                      <button
                        type="button"
                        class="sp-deploy-card-select-btn"
                        aria-pressed={selected}
                        disabled={unplaceable || fullReserve}
                        onClick={() => onSelectToken({ kind: "unit", id: u.unitId })}
                      >
                        <span class="sp-deploy-card-title">
                          {iconUrl !== undefined && (
                            <img src={iconUrl} alt="" aria-hidden="true" width="18" height="18" />
                          )}
                          <span class="sp-deploy-card-name">
                            {u.name}
                          </span>
                        </span>
                        <span class="sp-pill sp-deploy-sp-pill">{`${u.environCombat} SP`}</span>
                      </button>

                      <div class="sp-chip-row">
                        <span class="sp-pill">{u.mobile ? "Mobile" : "Static"}</span>
                        <span class="sp-pill">{u.concealed ? "Concealed" : "Revealed"}</span>
                        {u.environAffinity !== undefined && (
                          <span class="sp-pill">{`${u.environAffinity} only`}</span>
                        )}
                      </div>

                      {unplaceable ? (
                        <div class="sp-muted" style="font-size:11px;">
                          {`Held in reserve (requires ${u.environAffinity ?? "matching"} environ)`}
                        </div>
                      ) : fullReserve ? (
                        <div
                          class="sp-muted"
                          data-testid="unit-held-in-reserve"
                          style="font-size:11px;"
                        >
                          Held in reserve (compatible environs full)
                        </div>
                      ) : (
                        <div class="sp-deploy-select-row">
                          <select
                            aria-label={`Deploy ${u.name}`}
                            value={assignedEnvId}
                            onChange={(e) => {
                              const nextEid = (e.currentTarget as HTMLSelectElement).value;
                              if (nextEid === "") {
                                onUnassignToken({ kind: "unit", id: u.unitId });
                              } else {
                                onAssignToken({ kind: "unit", id: u.unitId }, nextEid);
                              }
                            }}
                          >
                            <option value="">Choose environ…</option>
                            {eligibleSummaries.map((env) => {
                              const wrongTerrain =
                                u.environAffinity !== undefined &&
                                u.environAffinity !== env.environType;
                              const isHere = assignedEnvId === env.environId;
                              const full = !isHere && env.totalMilCount >= env.milCap;
                              const reason = wrongTerrain
                                ? ` · ${u.environAffinity} only`
                                : full
                                  ? ` · FULL`
                                  : "";
                              return (
                                <option
                                  key={env.environId}
                                  value={env.environId}
                                  disabled={wrongTerrain || full}
                                >
                                  {`${env.environName} · MIL ${env.totalMilCount}/${env.milCap} (S${env.size})${reason}`}
                                </option>
                              );
                            })}
                          </select>
                          {assignedEnvId !== "" && (
                            <button
                              type="button"
                              class="sp-btn-xs"
                              aria-label={`Unassign ${u.name}`}
                              onClick={() => onUnassignToken({ kind: "unit", id: u.unitId })}
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      )}

                      {assignedSummary !== undefined && (
                        <div class="sp-muted" style="font-size:11px;">
                          {`Staged: ${assignedSummary.environName} (${assignedSummary.planetName})`}
                        </div>
                      )}
                    </div>
                  </Tooltip>
                );
              })}
            </div>
          )}

          {/* Operatives Staging — Explicitly NO stacking cap */}
          {roster.operatives.length > 0 && (
            <div class="sp-section" data-testid="deployment-operatives-list">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                <h4 style="margin:0;">{`Operatives (${commitState.placedOperatives}/${commitState.totalPlaceableOperatives})`}</h4>
                <span class="sp-pill sp-deploy-unlimited-badge">No stacking cap</span>
              </div>
              {roster.operatives.map((op) => {
                const portrait = op.portrait ? assetMap[op.portrait] : undefined;
                const assignedEnvId = draft.operativeAssignments[op.operativeId] ?? "";
                const assignedSummary = assignedEnvId ? summaryById.get(assignedEnvId) : undefined;
                const selected = isSelected("operative", op.operativeId);
                const onMapEligible = op.lane === "mission_stack";

                return (
                  <div
                    key={op.operativeId}
                    class={`sp-deploy-card${selected ? " sp-selected" : ""}${assignedEnvId ? " sp-deploy-card-placed" : ""}`}
                    data-testid="staged-operative-card"
                    data-operative-id={op.operativeId}
                  >
                    <button
                      type="button"
                      class="sp-deploy-card-select-btn"
                      aria-pressed={selected}
                      disabled={!onMapEligible}
                      onClick={() => onSelectToken({ kind: "operative", id: op.operativeId })}
                    >
                      <span style="display:flex;align-items:center;gap:8px;min-width:0;">
                        {portrait !== undefined && (
                          <img
                            src={portrait}
                            alt=""
                            aria-hidden="true"
                            width="32"
                            height="32"
                            class="sp-portrait-mini"
                          />
                        )}
                        <span style="display:flex;flex-direction:column;align-items:flex-start;min-width:0;">
                          <span style="font-weight:700;font-size:12px;">{op.name}</span>
                          {op.transportName !== undefined && (
                            <span class="sp-muted" style="font-size:10.5px;">
                              {`Ship: ${op.transportName}`}
                            </span>
                          )}
                        </span>
                      </span>
                      <span class="sp-pill">
                        {onMapEligible ? (assignedEnvId ? "Placed" : "Stage") : "Transit"}
                      </span>
                    </button>

                    <div class="sp-stat-mini-grid" aria-label={`${op.name} stats`}>
                      <span>{`CMB ${op.stats.combat}`}</span>
                      <span>{`END ${op.stats.endurance}`}</span>
                      <span>{`INT ${op.stats.intelligence}`}</span>
                      <span>{`LDR ${op.stats.leadership}`}</span>
                      <span>{`DIP ${op.stats.diplomacy}`}</span>
                      <span>{`NAV ${op.stats.navigation}`}</span>
                    </div>

                    {op.traits.length > 0 && (
                      <div class="sp-muted" style="font-size:11px;">
                        {`Traits: ${op.traits.join("; ")}`}
                      </div>
                    )}

                    {onMapEligible && (
                      <div class="sp-deploy-select-row">
                        <select
                          aria-label={`Deploy ${op.name}`}
                          value={assignedEnvId}
                          onChange={(e) => {
                            const nextEid = (e.currentTarget as HTMLSelectElement).value;
                            if (nextEid === "") {
                              onUnassignToken({ kind: "operative", id: op.operativeId });
                            } else {
                              onAssignToken({ kind: "operative", id: op.operativeId }, nextEid);
                            }
                          }}
                        >
                          <option value="">Choose environ…</option>
                          {eligibleSummaries.map((env) => (
                            <option key={env.environId} value={env.environId}>
                              {`${env.environName} (${env.planetName}) · S${env.size}`}
                            </option>
                          ))}
                        </select>
                        {assignedEnvId !== "" && (
                          <button
                            type="button"
                            class="sp-btn-xs"
                            aria-label={`Unassign ${op.name}`}
                            onClick={() => onUnassignToken({ kind: "operative", id: op.operativeId })}
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    )}

                    {assignedSummary !== undefined && (
                      <div class="sp-muted" style="font-size:11px;">
                        {`Staged: ${assignedSummary.environName} (${assignedSummary.planetName})`}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      <div class="sp-deploy-footer">
        <button
          type="button"
          class="sp-btn-primary"
          data-role={observed.viewerRole}
          data-testid="deployment-confirm-btn"
          disabled={!commitState.canCommit || !inputUnlocked || submitting}
          onClick={onCommit}
          style="width:100%;"
        >
          {roster.entersFromSpace ? "Confirm Orbital Staging" : "Confirm Deployment"}
        </button>
        {!commitState.canCommit && commitState.disabledReason !== null && (
          <div class="sp-muted" style="font-size:11px;" data-testid="deployment-disabled-reason">
            {commitState.disabledReason}
          </div>
        )}
      </div>
    </section>
  );
}
