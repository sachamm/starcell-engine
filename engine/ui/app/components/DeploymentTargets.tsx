import {
  type DeploymentEnvironSummary,
  type DeploymentRoster,
  type DeploymentTokenRef,
  unitPlacementBlock,
} from "../../view-model/deployment.js";
import { dragSource, dropTarget } from "./drag.js";

export interface DeploymentBoard {
  readonly active: boolean;
  readonly entersFromSpace: boolean;
  readonly editable: boolean;
  readonly roster: DeploymentRoster;
  readonly selectedToken: DeploymentTokenRef | null;
  readonly selectedLabel: string | null;
  readonly summariesByEnvironId: Readonly<Record<string, DeploymentEnvironSummary>>;
  readonly onClickEnvironForDeploy: (planetId: string, environId: string) => void;
  readonly onAssignToken: (token: DeploymentTokenRef, environId: string) => void;
  readonly onUnassignToken: (token: DeploymentTokenRef) => void;
  readonly onSelectToken: (token: DeploymentTokenRef) => void;
  readonly onOpenMobileStaging?: () => void;
}

export function tokenSource(
  token: DeploymentTokenRef, name: string, enabled: boolean,
  select: DeploymentBoard["onSelectToken"], fromRoster = false,
) {
  const key = `${fromRoster ? "tray:" : ""}${token.kind}:${token.id}`;
  return dragSource("deploy", key, name, enabled, () => select(token));
}

function readToken(source: string): DeploymentTokenRef {
  const key = source.replace(/^tray:/, "");
  return key.startsWith("unit:")
    ? { kind: "unit", id: key.slice("unit:".length) }
    : { kind: "operative", id: key.slice("operative:".length) };
}

export function locationTarget(
  board: DeploymentBoard | null, target: DeploymentEnvironSummary | undefined,
) {
  if (!board?.active || !board.editable || !target?.eligible || board.entersFromSpace) return {};
  // A drag can start on a different piece from the current keyboard selection.
  return dropTarget("deploy", (key) => {
    const token = readToken(key);
    if (token.kind === "operative") {
      return !target.stagedOperativeIds.includes(token.id) &&
        board.roster.operatives.some((op) => op.operativeId === token.id && op.lane === "mission_stack");
    }
    const unit = board.roster.units.find((u) => u.unitId === token.id);
    return !!unit && !target.stagedUnitIds.includes(token.id) && !unitPlacementBlock(unit, target);
  }, (key) => board.onAssignToken(readToken(key), target.environId));
}

export function unstageTarget(
  staged: (token: DeploymentTokenRef) => boolean, unassign: DeploymentBoard["onUnassignToken"],
  isRoster = false,
) {
  // A small slip inside the roster must not recall a placed force.
  return dropTarget("deploy",
    (key) => !(isRoster && key.startsWith("tray:")) && staged(readToken(key)),
    (key) => unassign(readToken(key)),
  );
}

export function StagedPieces({ board, target }: {
  readonly board: DeploymentBoard;
  readonly target: DeploymentEnvironSummary;
}) {
  if (!target.stagedUnitIds.length && !target.stagedOperativeIds.length) return null;
  function piece(token: DeploymentTokenRef, name: string) {
    const selected = board.selectedToken?.kind === token.kind && board.selectedToken.id === token.id;
    return (
      <button
        key={`${token.kind}:${token.id}`}
        type="button"
        class="sp-staged-piece"
        aria-pressed={selected}
        aria-label={`Move ${name} from ${target.environName}`}
        title={`Drag ${name} or choose another location`}
        disabled={!board.editable}
        onClick={() => board.onSelectToken(token)}
        {...tokenSource(token, name, board.editable, board.onSelectToken)}
      >
        <span aria-hidden="true" class="sp-deploy-grip" />
        {name}
      </button>
    );
  }
  return (
    <div class="sp-staged-pieces" role="group" aria-label={`Staged in ${target.environName}`}>
      {board.roster.units.map((u) =>
        target.stagedUnitIds.includes(u.unitId) && piece({ kind: "unit", id: u.unitId }, u.name))}
      {board.roster.operatives.map((op) =>
        target.stagedOperativeIds.includes(op.operativeId) &&
          piece({ kind: "operative", id: op.operativeId }, op.name))}
    </div>
  );
}

export function DeploymentBanner({ board, list = false }: {
  readonly board: DeploymentBoard;
  readonly list?: boolean;
}) {
  const token = board.selectedToken;
  const sites = Object.values(board.summariesByEnvironId);
  const isHere = (site: DeploymentEnvironSummary, piece: DeploymentTokenRef) =>
    (piece.kind === "unit" ? site.stagedUnitIds : site.stagedOperativeIds).includes(piece.id);
  const staged = (piece: DeploymentTokenRef) => sites.some((env) => isHere(env, piece));
  const available = sites.filter((site) => site.canAcceptSelected && token && !isHere(site, token));
  return (
    <div
      class="sp-deploy-banner"
      data-testid={list ? "list-deployment-banner" : "map-deployment-banner"}
      data-space={board.entersFromSpace}
      data-role={board.roster.role}
    >
      {board.entersFromSpace
        ? <strong>Entry from space · Choose a landing site during turn one.</strong>
        : token && board.selectedLabel ? (
          <>
            <span class="sp-deploy-active"
              {...tokenSource(token, board.selectedLabel, board.editable, board.onSelectToken)}
            >
              <span aria-hidden="true" class="sp-deploy-grip" />
              <strong>{board.selectedLabel}</strong>
            </span>
            <span class="sp-deploy-instruction">
              {available.length === 0 ? "No other compatible locations"
                : available.length === 1
                  ? `Drag or select ${available[0]!.environName} on ${available[0]!.planetName}`
                  : `Drag or select one of ${available.length} highlighted locations`}
            </span>
          </>
        ) : <strong>All forces staged · Review your placements</strong>}
      {!board.entersFromSpace && (
        <button
          type="button"
          class="sp-btn-xs sp-deploy-return"
          disabled={!board.editable || !token || !staged(token)}
          title="Drag a staged piece here or select it to recall it"
          aria-label="Return to staging"
          onClick={() => token && board.onUnassignToken(token)}
          {...(board.editable && unstageTarget(staged, board.onUnassignToken))}
        >
          <span>Return to staging</span>
        </button>
      )}
      {board.onOpenMobileStaging && (
        <button type="button" class="sp-btn-xs sp-panel-drawer-toggle" onClick={board.onOpenMobileStaging}>
          Staging Tray
        </button>
      )}
    </div>
  );
}
