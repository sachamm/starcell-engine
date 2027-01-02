import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import type { VictoryConditionAstDef } from "../../../core/campaign.js";
import type { ObservedState, PublicCatalog } from "../../../core/client.js";
import { explainVictory } from "../../../rules/queries/index.js";
import type { VictoryExplanation } from "../../../rules/queries/types.js";

function signed(n: number) {
  return n > 0 ? `+${n}` : String(n);
}

export interface ProvinceScheduleDisplayRow {
  readonly id: string;
  readonly label: string;
  readonly weightText: string;
}

export function describeProvinceVictorySchedule(
  ast: VictoryConditionAstDef | undefined,
): readonly ProvinceScheduleDisplayRow[] {
  if (!ast?.endOfGameScoring?.schedules) return [];
  const rows: ProvinceScheduleDisplayRow[] = [];
  ast.endOfGameScoring.schedules.forEach((entry, index) => {
    const capSuffix = entry.cap !== undefined ? ` (cap ${entry.cap})` : "";
    let label: string;
    switch (entry.metric) {
      case "controlled_planets_weighted":
        label = "Insurgent-controlled worlds (weighted)";
        break;
      case "named_planet_subset_controlled":
        label = "Key strategic worlds controlled";
        break;
      case "planets_in_control_state":
        label = `Worlds in ${(entry.controlStates ?? []).join(" / ") || "state"}`;
        break;
      case "planets_at_loyalty":
        label = `Worlds at loyalty ${entry.loyalty !== undefined ? signed(entry.loyalty) : ""}`.trim();
        break;
      case "rebellions_active":
        label = "Active rebellions";
        break;
      case "political_loyalty_delta":
        label = "Political loyalty shift";
        break;
      case "operatives_captured":
        label = `Captured ${"role" in entry.subject ? entry.subject.role : "enemy"} operatives`;
        break;
      case "operatives_eliminated":
        label = `Eliminated ${"role" in entry.subject ? entry.subject.role : "enemy"} operatives`;
        break;
      case "intel_mission_vp_capped":
        label = "Intelligence objective";
        break;
      case "hq_revealed_status":
        label = "Revealed Hidden HQ";
        break;
      default:
        label = String(entry.metric);
    }
    rows.push({
      id: `${entry.scoringRole}_${entry.metric}_${index}`,
      label,
      weightText: `${signed(entry.weight)} VP${capSuffix}`,
    });
  });
  return rows;
}

export interface ObjectivesProps {
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly score: { readonly vp: number; readonly threshold: number };
  readonly objective: string;
  readonly contributions: VictoryExplanation["contributions"];
  readonly onClose: () => void;
  readonly victoryExplanation?: VictoryExplanation | undefined;
}

export function Objectives({
  observed,
  catalog,
  score,
  objective,
  contributions,
  onClose,
  victoryExplanation,
}: ObjectivesProps) {
  const close = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => close.current?.focus({ preventScroll: true }), []);

  const isProvince = catalog.ruleset.tier === "province";
  const resolvedExplanation = useMemo<VictoryExplanation | null>(() => {
    if (victoryExplanation !== undefined) return victoryExplanation;
    if (!isProvince) return null;
    const preview = explainVictory(observed, catalog);
    return preview.kind === "exact" ? preview.value : null;
  }, [victoryExplanation, isProvince, observed, catalog]);

  const vp = isProvince && resolvedExplanation !== null ? resolvedExplanation.insurgentVp : score.vp;
  const threshold =
    isProvince && resolvedExplanation !== null ? resolvedExplanation.vpThreshold : score.threshold;
  const resolvedContributions =
    contributions ?? (isProvince ? resolvedExplanation?.contributions : undefined);

  const s = catalog.victorySchedule;
  const worlds = observed.planets ?? [];
  const held = worlds.filter(p => p.actualController === observed.viewerRole).length;
  const gap = threshold - vp;
  const margin = gap > 0 ? `${gap} VP short` : gap === 0 ? "Target met" : `${-gap} VP over target`;
  const ast = catalog.victoryConditionAst;
  const provinceRows = useMemo(
    () => (isProvince ? describeProvinceVictorySchedule(ast) : []),
    [isProvince, ast],
  );
  const instantPredicates = ast?.instantPredicates ?? [];

  return (
    <section
      class="sp-objectives"
      id="sp-objectives"
      data-tier={catalog.ruleset.tier}
      aria-label="Victory objectives"
      onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}
    >
      <div>
        <h3>Your objective · {catalog.scenarioName}</h3>
        <p>{objective}</p>
        <strong>You control {held} of {worlds.length} worlds</strong>
      </div>
      <div>
        <h3>Insurgent VP · {vp} / {threshold}</h3>
        <progress aria-label="Insurgent score" value={Math.max(0, vp)} max={Math.max(1, threshold)} />
        <p>{margin} · Turn {observed.turn} of {observed.turnContext?.turnLimit ?? catalog.turnLimit}</p>
        {resolvedContributions && <div class="sp-score-parts">
          <span>Worlds <b>{signed(resolvedContributions.worlds)}</b></span>
          <span>Captives <b>{signed(resolvedContributions.captives)}</b></span>
          <span>Losses <b>{signed(resolvedContributions.losses)}</b></span>
          <span>Intel <b>{signed(resolvedContributions.intelligence)}</b></span>
        </div>}
      </div>
      {isProvince && ast !== undefined ? (
        <div data-testid="province-victory-schedule">
          <h3>Province scoring schedule</h3>
          {provinceRows.length > 0 ? (
            <div class="sp-score-parts">
              {provinceRows.map(row => (
                <span key={row.id}>
                  {row.label} <b>{row.weightText}</b>
                </span>
              ))}
            </div>
          ) : (
            <p class="sp-muted">End-of-game scoring uses scenario victory predicates.</p>
          )}
          {ast.runningTerritorialSchedule !== undefined && (
            <p class="sp-muted">
              Territorial weights: Capital {ast.runningTerritorialSchedule.weights.firstProvinceCapital},
              Homeworld {ast.runningTerritorialSchedule.weights.starFaringHomeworld},
              Standard {ast.runningTerritorialSchedule.weights.standardPlanet}.
            </p>
          )}
          {instantPredicates.length > 0 && (
            <div data-testid="province-instant-predicates">
              <h4>Instant victory conditions</h4>
              <ul class="sp-orders-effects">
                {instantPredicates.map(pred => (
                  <li key={pred.id}>
                    <strong>{pred.winner === "insurgent" ? "Insurgent" : "Hegemony"}:</strong>{" "}
                    {pred.condition.kind} ({pred.evaluationWindow})
                  </li>
                ))}
              </ul>
            </div>
          )}
          {resolvedExplanation !== null && (
            <div class="sp-score-parts" data-testid="province-instant-status">
              {resolvedExplanation.insurgentInstantVictoryStatus.map((line, i) => (
                <span key={`ins_${i}`}>{line}</span>
              ))}
              {resolvedExplanation.hegemonyInstantVictoryStatus.map((line, i) => (
                <span key={`heg_${i}`}>{line}</span>
              ))}
            </div>
          )}
        </div>
      ) : (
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
      )}
      <button type="button" aria-label="Close objectives" ref={close} onClick={onClose}>Close</button>
    </section>
  );
}
