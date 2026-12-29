import { useLayoutEffect, useRef } from "preact/hooks";
import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import type { VictoryExplanation } from "../../../rules/queries/types.js";

function signed(n: number) {
  return n > 0 ? `+${n}` : String(n);
}

export function Objectives({ observed, catalog, score, objective, contributions, onClose }: {
  observed: ObservedState;
  catalog: PublicCatalog;
  score: { vp: number; threshold: number };
  objective: string;
  contributions: VictoryExplanation["contributions"];
  onClose: () => void;
}) {
  const close = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => close.current?.focus({ preventScroll: true }), []);
  const { vp, threshold } = score;
  const s = catalog.victorySchedule;
  const worlds = observed.planets ?? [];
  const held = worlds.filter(p => p.actualController === observed.viewerRole).length;
  const gap = threshold - vp;
  const margin = gap > 0 ? `${gap} VP short` : gap === 0 ? "Target met" : `${-gap} VP over target`;
  return (
    <section class="sp-objectives" id="sp-objectives" aria-label="Victory objectives"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <div>
        <h3>Your objective · {catalog.scenarioName}</h3>
        <p>{objective}</p>
        <strong>You control {held} of {worlds.length} worlds</strong>
      </div>
      <div>
        <h3>Insurgent VP · {vp} / {threshold}</h3>
        <progress aria-label="Insurgent score" value={Math.max(0, vp)} max={Math.max(1, threshold)} />
        <p>{margin} · Turn {observed.turn} of {observed.turnContext?.turnLimit ?? catalog.turnLimit}</p>
        {contributions && <div class="sp-score-parts">
          <span>Worlds <b>{signed(contributions.worlds)}</b></span>
          <span>Captives <b>{signed(contributions.captives)}</b></span>
          <span>Losses <b>{signed(contributions.losses)}</b></span>
          <span>Intel <b>{signed(contributions.intelligence)}</b></span>
        </div>}
      </div>
      <div>
        <h3>Points per world</h3>
        <div class="sp-score-parts">
          <span>Insurgent control <b>{signed(s.insurgentControlledPlanet)}</b></span>
          <span>Rebellion <b>{signed(s.rebellionPlanet)}</b></span>
          <span>Unrest <b>{signed(s.unrestNonRebellionPlanet)}</b></span>
          <span>Patriotic <b>{signed(s.patrioticPlanet)}</b></span>
        </div>
        <p>Only the first matching condition scores on each world.</p>
      </div>
      <button type="button" aria-label="Close objectives" ref={close} onClick={onClose}>Close</button>
    </section>
  );
}
