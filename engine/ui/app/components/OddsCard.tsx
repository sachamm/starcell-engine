import type { Role } from "../../../core/client.js";
import type { OddsCardModel } from "../../view-model/odds-card.js";

export interface OddsCardProps {
  readonly model: OddsCardModel;
  readonly viewerRole: Role;
  readonly onCommit?: () => void;
  readonly hideCommitButton?: boolean;
}

export function OddsCard({
  model,
  viewerRole,
  onCommit,
  hideCommitButton = false,
}: OddsCardProps) {
  return (
    <section class="sp-odds-card" aria-label={`Odds preview: ${model.working.title}`}>
      {/* Part 1: Outcome Bar (% + exact fraction) */}
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <strong>{model.outcomeBar.label}</strong>
        {model.outcomeBar.fractionText !== null && (
          <span class="sp-pill sp-pill-vp">{model.outcomeBar.fractionText}</span>
        )}
      </div>

      {model.outcomeBar.segments.length > 0 && (
        <div class="sp-odds-bar-track" role="img" aria-label={model.outcomeBar.label}>
          {model.outcomeBar.segments.map((seg) => (
            <div
              key={seg.label}
              class={`sp-odds-bar-seg-${seg.tone}`}
              style={`width:${Math.max(0, seg.percentage)}%`}
              title={`${seg.label}: ${seg.percentage}% (${seg.fractionText})`}
            />
          ))}
        </div>
      )}

      {/* Part 2: Plain-language consequences */}
      <ul class="sp-list-clean">
        {model.consequences.map((line, idx) => (
          <li key={idx}>{line}</li>
        ))}
      </ul>

      {/* Part 3: Expandable ordered working */}
      <details>
        <summary style="cursor:pointer;font-weight:600;">
          {`Show ordered working (${model.working.finalTarget})`}
        </summary>
        <div style="margin-top:6px;display:flex;flex-direction:column;gap:4px;">
          <div class="sp-muted">{`Base: ${model.working.baseLabel}`}</div>
          <ol class="sp-list-clean">
            {model.working.orderedSteps.map((step, idx) => (
              <li key={idx}>
                {`${step.label}: ${step.deltaText}`}
                {step.privateToViewer && (
                  <span class="sp-private-badge" style="margin-left:6px;">
                    Only you can see this
                  </span>
                )}
              </li>
            ))}
          </ol>
          {model.working.notes.map((note, idx) => (
            <div key={idx} class="sp-muted">
              {note}
            </div>
          ))}
        </div>
      </details>

      {/* Part 4: Explicit knowledge tier & personal-item visibility */}
      <div class="sp-knowledge-row">
        <span class="sp-pill" data-knowledge-tier={model.knowledge.tier}>
          {model.knowledge.label}
        </span>
        {model.knowledge.personalVisibilityBadge !== null && (
          <span class="sp-private-badge">{model.knowledge.personalVisibilityBadge}</span>
        )}
      </div>

      {/* Part 5: Named commit button */}
      {!hideCommitButton && onCommit !== undefined && (
        <div style="display:flex;flex-direction:column;gap:4px;">
          <button
            type="button"
            class="sp-btn-primary"
            data-role={viewerRole}
            disabled={!model.commitAction.enabled}
            onClick={onCommit}
          >
            {model.commitAction.label}
          </button>
          {!model.commitAction.enabled && model.commitAction.disabledReason !== null && (
            <span class="sp-muted">{model.commitAction.disabledReason}</span>
          )}
        </div>
      )}
    </section>
  );
}
