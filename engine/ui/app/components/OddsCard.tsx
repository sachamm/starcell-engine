import type { Role } from "../../../core/client.js";
import type { OddsCardModel } from "../../view-model/odds-card.js";

export interface OddsCardProps {
  readonly model: OddsCardModel;
  readonly viewerRole: Role;
  readonly onCommit?: () => void;
  readonly controlPlanetName?: string | undefined;
  readonly hideCommitButton?: boolean;
}

export function OddsCard({
  model,
  viewerRole,
  onCommit,
  controlPlanetName,
  hideCommitButton = false,
}: OddsCardProps) {
  const { outcomeBar, knowledge, working, commitAction } = model;
  const incomplete = knowledge.tier === "unknown";
  // Avoid repeating identical outcome probabilities already shown in the segment legend.
  const segmentPrefixes = outcomeBar.segments.map((seg) => seg.label.toLowerCase());
  const visibleConsequences = outcomeBar.segments.length > 0
    ? model.consequences.filter((line) => {
        const lower = line.toLowerCase();
        return !segmentPrefixes.some((prefix) =>
          lower.startsWith(prefix) && lower.includes("%") && lower.includes("("));
      })
    : model.consequences;
  return (
    <section class="sp-odds-card" aria-label="Order forecast">
      {incomplete && (
        <p class="sp-muted" data-knowledge-tier={knowledge.tier}>
          {outcomeBar.label.replace(/^Preview unavailable: (.)/, (_, first: string) =>
            first.toUpperCase(),
          )}
        </p>
      )}
      {!incomplete && (
        <>
          <div class="sp-knowledge-row">
            <span data-knowledge-tier={knowledge.tier}>
              {controlPlanetName ? `Current control · ${controlPlanetName}` : knowledge.label}
            </span>
            {knowledge.personalVisibilityBadge && (
              <span class="sp-private-badge">{knowledge.personalVisibilityBadge}</span>
            )}
          </div>
          <strong>{outcomeBar.label}</strong>
          {outcomeBar.fractionText && !outcomeBar.label.includes(outcomeBar.fractionText) && (
            <span>{outcomeBar.fractionText}</span>
          )}
          {outcomeBar.segments.length > 0 && (
            <div>
              <div class="sp-odds-bar-track" aria-hidden="true">
                {outcomeBar.segments.map((seg) => (
                  <div
                    key={seg.label}
                    class={`sp-odds-bar-seg-${seg.tone}`}
                    style={{ width: Math.max(0, seg.percentage) + "%" }}
                  />
                ))}
              </div>
              <dl class="sp-orders-odds">
                {outcomeBar.segments.map((seg) => (
                  <div key={seg.label} data-zero={seg.percentage === 0}>
                    <dt>
                      <i class={`sp-odds-bar-seg-${seg.tone}`} />
                      {seg.label}
                    </dt>
                    <dd>
                      {seg.percentage}%
                      {seg.percentage > 0 && seg.fractionText && (
                        <> <span class="sp-muted">({seg.fractionText})</span></>
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {visibleConsequences.length > 0 && (
            <ul class="sp-orders-effects">
              {visibleConsequences.map((line, idx) => (
                <li key={idx}>
                  {line
                    .replace(" (consumes 0 RNG draws)", " (no roll)")
                    .replace("Base repair parity:", "Base repairs:")}
                </li>
              ))}
            </ul>
          )}
          <details>
            <summary>How it works · {working.finalTarget}</summary>
            <p>{working.baseLabel}</p>
            <ol>
              {working.orderedSteps.map((step, idx) => (
                <li key={idx}>
                  {step.label} · {step.deltaText}
                  {step.privateToViewer && (
                    <span class="sp-private-badge">Only you can see this</span>
                  )}
                </li>
              ))}
            </ol>
            {working.notes.map((note, idx) => (
              <p key={idx} class="sp-muted">
                {note}
              </p>
            ))}
          </details>
        </>
      )}
      {!hideCommitButton && onCommit !== undefined && (
        <div class="sp-orders-commit">
          {!commitAction.enabled && commitAction.disabledReason && (
            <p class="sp-muted sp-commit-hint">{commitAction.disabledReason}</p>
          )}
          <button
            type="button"
            class="sp-btn-primary"
            data-role={viewerRole}
            disabled={!commitAction.enabled}
            onClick={onCommit}
          >
            {commitAction.label}
          </button>
        </div>
      )}
    </section>
  );
}
