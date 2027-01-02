import { Portrait } from "./Artwork.js";
import { useRef } from "preact/hooks";
import { resolveCharacterDefById } from "../../../core/character-resolve.js";
import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import {
  personalOffMapRoster,
  type DeploymentCommitState,
  type DeploymentDraftState,
  type DeploymentEnvironSummary,
  type DeploymentRoster,
  type DeploymentTokenRef,
  type StagedOperativeEntry,
  type StagedUnitEntry,
  unitPlacementBlock,
} from "../../view-model/deployment.js";
import { tokenSource, unstageTarget } from "./DeploymentTargets.js";
import "../../styles/deployment.css";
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
  readonly onReviewGear?: () => void;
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
  onReviewGear,
}: DeploymentPanelProps) {
  const military = useRef<HTMLElement>(null);
  const operatives = useRef<HTMLElement>(null);
  function jumpToGroup(section: HTMLElement | null) {
    if (!section) return;
    const first = section.querySelector<HTMLButtonElement>(
      ".sp-force-card:not(.sp-deploy-card-placed) button:enabled",
    ) ?? section.querySelector<HTMLButtonElement>(".sp-force-card button:enabled");
    const target = first ?? section;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
  }
  const unitTplById = new Map(catalog.units.map((u) => [u.id, u]));
  const eligibleSummaries = environSummaries.filter((s) => s.eligible);
  const editable = inputUnlocked && !submitting;
  const placed = commitState.placedUnits + commitState.placedOperatives;
  const total = commitState.totalPlaceableUnits + commitState.totalPlaceableOperatives;
  const unplaceableSet = new Set(commitState.unplaceableUnitIds);
  const heldInReserveSet = new Set(commitState.heldInReserveUnitIds);
  const offMapManifest = personalOffMapRoster(observed);
  const hasPersonalOffMapManifest =
    offMapManifest !== undefined &&
    (offMapManifest.operativeIds.length > 0 || offMapManifest.transportIds.length > 0);

  function stagedCard(entry: StagedUnitEntry | StagedOperativeEntry) {
    const { name } = entry;
    const unit = "unitId" in entry ? entry : undefined;
    const op = "operativeId" in entry ? entry : undefined;
    const token: DeploymentTokenRef = "unitId" in entry
      ? { kind: "unit", id: entry.unitId }
      : { kind: "operative", id: entry.operativeId };
    const template = unit && unitTplById.get(unit.templateId);
    const iconPath = unit?.counterIcon ?? op?.portrait;
    const icon = iconPath && assetMap[iconPath];
    const selected = draft.selectedToken?.kind === token.kind && draft.selectedToken.id === token.id;
    const assigned = (unit ? draft.unitAssignments : draft.operativeAssignments)[token.id] ?? "";
    const inReserve = unit !== undefined && heldInReserveSet.has(unit.unitId);
    const transit = op?.lane === "in_transit";
    const enabled = editable && !inReserve && !transit;
    const summary = unit
      ? [unit.mobile ? "Mobile" : "Static", unit.concealed ? "Concealed" : "Revealed",
        unit.environAffinity && `${unit.environAffinity} only`].filter(Boolean).join(" · ")
      : op?.transportName ?? "Operative";
    const tip = template ? buildUnitTooltip(template) : op && {
      title: op.name,
      body: summary,
      details: [
        `Combat ${op.stats.combat} · Endurance ${op.stats.endurance} · Intelligence ${op.stats.intelligence}`,
        `Leadership ${op.stats.leadership} · Diplomacy ${op.stats.diplomacy} · Navigation ${op.stats.navigation}`,
        ...op.traits,
      ],
    };

    return (
      <div
        key={token.id}
        class={`sp-deploy-card sp-force-card${selected ? " sp-selected" : ""}${assigned ? " sp-deploy-card-placed" : ""}`}
        data-testid={unit ? "staged-unit-card" : "staged-operative-card"}
        data-unit-id={unit?.unitId}
        data-operative-id={op?.operativeId}
      >
        <Tooltip content={tip} enabled={tooltipsEnabled}>
          <button
            type="button"
            class="sp-deploy-card-select-btn"
            aria-pressed={selected}
            disabled={!enabled}
            onClick={() => onSelectToken(token)}
            {...tokenSource(token, name, enabled, onSelectToken, true)}
          >
            {enabled && <span aria-hidden="true" class="sp-deploy-grip" />}
            {icon && <Portrait src={icon} size={32} />}
            <span class="sp-force-identity">
              <strong>{name}</strong>
              <span>{summary}</span>
            </span>
            {unit && <span class="sp-pill">{unit.environCombat} SP</span>}
          </button>
        </Tooltip>
        {inReserve || transit ? (
          <span class="sp-muted" data-testid={inReserve ? "unit-held-in-reserve" : undefined}>
            {transit ? "In transit" : unplaceableSet.has(token.id)
              ? `Reserve · Requires ${unit?.environAffinity ?? "matching terrain"}`
              : "Reserve · All compatible locations full"}
          </span>
        ) : (
          <div class="sp-deploy-select-row">
            <select
              aria-label={`Deploy ${name}`}
              value={assigned}
              disabled={!editable}
              onChange={(event) => {
                const destination = event.currentTarget.value;
                if (destination) onAssignToken(token, destination);
                else onUnassignToken(token);
              }}
            >
              <option value="">Choose location…</option>
              {eligibleSummaries.map((env) => {
                const reason = unit && unitPlacementBlock(unit, env);
                const capacity = unit ? ` · MIL ${env.totalMilCount}/${env.milCap}` : "";
                return (
                  <option key={env.environId} value={env.environId} disabled={!!reason}>
                    {`${env.environName} · ${env.planetName}${reason ? ` · ${reason}` : capacity}`}
                  </option>
                );
              })}
            </select>
            {assigned && (
              <button type="button" class="sp-btn-xs" disabled={!editable}
                aria-label={`Unassign ${name}`} title="Return to staging"
                onClick={() => onUnassignToken(token)}
              >×</button>
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <section
      class="sp-deploy-panel"
      data-testid="deployment-panel"
      {...(!roster.entersFromSpace && editable && unstageTarget(
        (token) => !!(token.kind === "unit" ? draft.unitAssignments : draft.operativeAssignments)[token.id],
        onUnassignToken,
        true,
      ))}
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

        <div class="sp-deploy-progress" data-testid="deployment-progress" aria-live="polite" aria-atomic="true">
          {roster.entersFromSpace
            ? "Ready for entry · No controlled worlds"
            : <>
                <button type="button" disabled={!roster.units.length} title="Jump to military units"
                  onClick={() => jumpToGroup(military.current)}>
                  {`${commitState.placedUnits}/${commitState.totalPlaceableUnits} Military`}
                </button>
                {" · "}
                <button type="button" disabled={!roster.operatives.length} title="Jump to operatives"
                  onClick={() => jumpToGroup(operatives.current)}>
                  {`${commitState.placedOperatives}/${commitState.totalPlaceableOperatives} Operatives`}
                </button>
              </>}
        </div>

        {!roster.entersFromSpace && (
          <>
            <progress class="sp-deployment-track" value={placed} max={total || 1} aria-label="Forces placed" />
            <div class="sp-deploy-rule-note">
              <strong>Drag a force</strong> to the map or pick a location below.
              Drag it back here to unassign.
            </div>
          </>
        )}
      </div>

      {roster.entersFromSpace ? (
        <div class="sp-section" data-testid="orbital-staging-card">
          <h4>Turn one · Movement</h4>
          <p class="sp-muted" style="margin:0;font-size:12px;">
            Your operatives and ships land together. Pick a site during movement.
            {roster.units.length > 0 && " Troops stay in reserve."}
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
                        <Portrait src={portrait} size={40} class="sp-portrait-mini" />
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
            <button type="button" class="sp-btn-xs" onClick={onAutoDeploy}
              title="Fill remaining slots and keep your placements" disabled={!editable || commitState.canCommit}>
              Auto-Deploy
            </button>
            <button
              type="button"
              class="sp-btn-xs"
              disabled={!editable || draft.history.length === 0}
              onClick={onUndo}
            >
              Undo
            </button>
            <button
              type="button"
              class="sp-btn-xs"
              disabled={!editable || placed === 0}
              onClick={onClear}
            >
              Clear
            </button>
            <button type="button" class="sp-btn-xs" disabled={!editable || !draft.history.length} title="Clear placements and undo history" onClick={onReset}>
              Reset
            </button>
          </div>

          {roster.units.length > 0 && (
            <section ref={military} tabIndex={-1} class="sp-section sp-staging-group" data-testid="deployment-units-list">
              <h4>Military <small>One unit per size point</small></h4>
              {roster.units.map(stagedCard)}
            </section>
          )}
          {roster.operatives.length > 0 && (
            <section ref={operatives} tabIndex={-1} class="sp-section sp-staging-group" data-testid="deployment-operatives-list">
              <h4>Operatives <small>No stacking cap</small></h4>
              {roster.operatives.map(stagedCard)}
            </section>
          )}
        </>
      )}

      {hasPersonalOffMapManifest && offMapManifest && (
        <section
          class="sp-section"
          data-testid="personal-off-map-manifest"
          aria-label="Personal off-map manifest"
        >
          <h4>Personal Off-Map Manifest</h4>
          <p class="sp-muted" style="margin:0;font-size:12px;">
            Assign off-map operatives and transports to entry flights before deployment.
          </p>
          <div class="sp-chip-row" style="margin-top:6px;">
            {offMapManifest.operativeIds.map((opId) => (
              <span key={opId} class="sp-pill">
                {resolveCharacterDefById(catalog, opId)?.name ?? opId}
              </span>
            ))}
            {offMapManifest.transportIds.map((trpId) => (
              <span key={trpId} class="sp-pill">
                {catalog.transports.find((t) => t.id === trpId)?.name ?? trpId}
              </span>
            ))}
          </div>
        </section>
      )}

      <div class="sp-deploy-footer">
        {onReviewGear && commitState.canCommit && (
          <span class="sp-muted">Both options lock in placements.</span>
        )}
        <div class="sp-deploy-actions">
          {onReviewGear && (
            <button
              type="button"
              aria-disabled={!commitState.canCommit || !editable ? "true" : undefined}
              onClick={() => {
                if (!commitState.canCommit || !editable) return;
                onReviewGear();
              }}
              title="Confirm placements, then assign starting gear"
            >
              Assign gear
            </button>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={observed.viewerRole}
            data-testid="deployment-confirm-btn"
            aria-disabled={!commitState.canCommit || !editable ? "true" : undefined}
            aria-describedby={
              !commitState.canCommit && commitState.disabledReason !== null
                ? "deployment-disabled-reason"
                : undefined
            }
            onClick={() => {
              if (!commitState.canCommit || !editable) return;
              onCommit();
            }}
          >
            {hasPersonalOffMapManifest
              ? "Confirm Personal Manifest"
              : roster.entersFromSpace
                ? "Confirm Orbital Staging"
                : "Confirm Deployment"}
          </button>
        </div>
        {!commitState.canCommit && commitState.disabledReason !== null && (
          <div
            id="deployment-disabled-reason"
            class="sp-muted"
            style="font-size:11px;"
            data-testid="deployment-disabled-reason"
          >
            {commitState.disabledReason}
          </div>
        )}
      </div>
    </section>
  );
}
