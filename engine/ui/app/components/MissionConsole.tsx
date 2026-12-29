import { useContext, useLayoutEffect, useRef } from "preact/hooks";
import type { Effect, MissionDef } from "../../../core/campaign.js";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import type { DecisionOptionEntry } from "../../../rules/legal/types.js";
import type { RulesQuerySet } from "../../../rules/queries/types.js";
import type { OddsCardModel } from "../../view-model/odds-card.js";
import { Artwork } from "./Artwork.js";
import { dragSource, dropTarget } from "./drag.js";
import "../../styles/mission-console.css";

type Draft = Readonly<Record<string, unknown>>;
type MissionProps = { catalog: PublicCatalog; prompt: VisiblePrompt; observed: ObservedState };

// Summaries describe the printed possibilities, not the result of a hidden roll or choice.
function effectsText(effects: readonly Effect[]): string {
  return effects.map((effect): string => {
    switch (effect.kind) {
      case "shift_loyalty": {
        const toward = { toward_actor: "your side", toward_opponent: "the enemy",
          toward_insurgent: "Insurgents", toward_hegemony: "Hegemony" }[effect.direction];
        return `Shift loyalty ${effect.delta} toward ${toward}` + (effect.placeCoupMarker ? " and mark a coup" : "");
      }
      case "choose_one": return effect.options.map(option => effectsText(option.effects)).join(" or ");
      case "set_pdb_status": return effect.status === "down" ? "Disable the defense base" : "Restore the defense base";
      case "modify_pdb_level": return `Base level ${effect.delta > 0 ? "+" : ""}${effect.delta}`;
      case "eliminate_enemy_units": return `Remove up to ${effect.maxUnits} ${effect.staticMilitiaOnly ? "static militia" : effect.maxUnits === 1 ? "enemy unit" : "enemy units"}`;
      case "start_rebellion": return "Start a rebellion at Unrest";
      case "stop_rebellion": return "End the rebellion";
      case "reveal_enemy_military": return "Reveal enemy forces this turn";
      case "detect_operatives": return effect.scope.startsWith("enemy") ? "Detect enemy operatives" : "Expose operatives";
      case "set_intel_objective": return "Secure the intelligence objective";
      case "free_prisoners": return `Free up to ${effect.maxCount} prisoner${effect.maxCount === 1 ? "" : "s"}`;
      case "kill_operatives": return effect.scope === "designated_target" ? "Eliminate the target" : "Eliminate mission operatives";
      case "establish_camp": return "Establish a camp";
      case "subvert_enemy_units": return "Turn enemy forces into " + (effect.spawnUnitCategory === "insurgent_mobile" ? "mobile troops" : "a garrison");
      case "recruit_operative": return `Recruit ${effect.count} operative${effect.count === 1 ? "" : "s"}`;
      case "acquire_possession": return `Gain ${effect.count} item${effect.count === 1 ? "" : "s"}`;
      case "conditional": return "Conditional outcome";
      case "roll_table": return "Roll for the outcome";
      default: return effect.kind.replaceAll("_", " ");
    }
  }).join(" · ");
}

export function missionDetail(mission: MissionDef) {
  const count = mission.minLetters;
  const effect = effectsText(mission.outcomesByLetterCount[String(count)] ?? []);
  return [`${count} × ${mission.code}`, effect || mission.description].filter(Boolean).join(" · ");
}

function hypergeometricAtLeastOne(deckSize: number, matchingCards: number, draws: number): number {
  if (deckSize <= 0 || matchingCards <= 0 || draws <= 0) return 0;
  if (draws > deckSize - matchingCards) return 100;
  let probMiss = 1;
  for (let i = 0; i < draws; i++) {
    probMiss *= (deckSize - matchingCards - i) / (deckSize - i);
  }
  return Math.round((1 - probMiss) * 100);
}

// The summary query uses a generic letter frequency. Surface its draw
// breakdown, but use the actual public deck for the printed frequencies.
export function assignmentForecast(model: OddsCardModel, catalog: PublicCatalog, draft: Draft): OddsCardModel {
  if (model.knowledge.tier !== "exact") return model;
  const latest = (draft["assignments"] as readonly Draft[] | undefined)?.at(-1);
  const env = catalog.systems.flatMap(s => s.planets).flatMap(p => p.environs)
    .find(e => e.id === (latest?.["environId"] ?? draft["_envId"]));
  const code = latest?.["missionCode"] ?? draft["_code"];
  const cards = catalog.actionCards;
  const matches = env && cards?.filter(card => card[env.actionSection].letters.some(c => c === code)).length;
  const draws = model.working.baseLabel.replaceAll("draw(s)", "draws").replace(/\b1 (base|bonus) draws/g, "1 $1 draw");
  const drawMatch = draws.match(/(\d+)\s+base\s+draw[s]?(?:\s*\+\s*(\d+)\s+bonus\s+draw[s]?)?/i);
  const totalDraws = drawMatch ? Number(drawMatch[1]) + Number(drawMatch[2] ?? 0) : 0;
  const hitPct = matches !== undefined && cards?.length && totalDraws > 0
    ? hypergeometricAtLeastOne(cards.length, matches, totalDraws)
    : null;
  return {
    ...model,
    knowledge: { ...model.knowledge, label: "Estimated draws · " + model.working.title },
    working: { ...model.working, baseLabel: draws },
    outcomeBar: hitPct !== null
      ? {
          label: draws,
          percentage: hitPct,
          fractionText: `~${hitPct}% chance of ≥1 ${String(code)}`,
          segments: [
            { label: `≥1 ${String(code)} letter`, percentage: hitPct, fractionText: `${matches}/${cards!.length} deck`, tone: "ready" },
            { label: "No match", percentage: 100 - hitPct, fractionText: "", tone: "muted" },
          ],
        }
      : { label: draws, percentage: null, fractionText: null, segments: [] },
    consequences: matches !== undefined && cards?.length
      ? [`${matches} of ${cards.length} cards in the full deck show ${code} here.`] : [],
  };
}

export function continueDetail(prompt: VisiblePrompt) {
  const { drawCount, drawLimit } = prompt.context;
  return typeof drawLimit === "number" && drawCount === drawLimit
    ? "No ordinary draws remain. Keep your letters for final resolution."
    : "Keep your letters in play. A later event could abort the mission.";
}

export function missionReview({ prompt, catalog, observed }: MissionProps, decision: unknown) {
  const ctx = prompt.context;
  if (prompt.kind === "missions.bonusOrder") return "Only matching letters count. Bonus cards skip events.";
  if (prompt.kind === "missions.drawOrStop") {
    if (decision === "stop") return "Stop for every team here. You give up all remaining ordinary and bonus draws.";
    return ctx["canStopEarly"] ? "Check the next card for all active teams here."
      : "Draw the first card. Its event resolves before matching letters count.";
  }
  if (decision === "continue") return "Defer the effect. Further matches can improve the outcome.";
  const group = observed.planets?.flatMap(p => p.environs).find(e => e.id === ctx["environId"])
    ?.missionGroups.find(g => g.id === ctx["groupId"] && g.role === prompt.role);
  const mission = group && catalog.missions.find(m => m.code === group.missionCode && m.role === group.role);
  const effects = mission?.outcomesByLetterCount[String(group?.accumulatedLetters)];
  return effects?.length ? "Bank now · " + effectsText(effects) : "Finish this mission with the current letters.";
}

export function eventChoiceLabel({ catalog, observed, prompt }: MissionProps, id: unknown): string | undefined {
  if (prompt.kind !== "event.chooseOption" || typeof id !== "string") return;
  const ctx = prompt.context;
  const area = observed.planets?.flatMap(p => p.environs).find(e => e.id === ctx["environId"]);
  const group = area?.missionGroups.find(g => g.id === ctx["groupId"]);
  const mission = group && catalog.missions.find(m => m.role === group.role && m.code === group.missionCode);
  // A completed mission can already have left the observer's active list.
  // In that case require the same meaning across every public use of the ID.
  const choices = ctx["groupId"] ? (mission ? [mission] : catalog.missions)
    .flatMap(m => Object.values(m.outcomesByLetterCount).flat()) :
    catalog.actionCards?.flatMap(c => [c.urban, c.wild, c.special])
      .filter(section => section.event.id === ctx["eventId"]).flatMap(s => s.event.effects) ?? [];
  const labels = new Set(choices.flatMap(e => e.kind === "choose_one"
    ? e.options.filter(o => o.id === id).map(o => effectsText(o.effects)) : []));
  // Reused IDs can have different effects at different letter counts.
  const fallback = id.replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
  return labels.size === 1 ? [...labels][0] || fallback : fallback;
}

export function MissionSteps({ step, draft, prompt, catalog }: Omit<MissionProps, "observed"> & { step: string; draft: Draft }) {
  const area = draft["_envId"] ?? prompt.context["environId"];
  const location = catalog.systems.flatMap(s => s.planets).flatMap(p => p.environs).find(e => e.id === area);
  const count = Array.isArray(draft["assignments"]) ? draft["assignments"].length : 0;
  const steps = [
    ...(step === "select_environ" ? [["select_environ", "Location"]] : []),
    ["select_mission", "Mission"], ["select_members", "Team"],
    ...(step === "select_target" || (draft["_code"] === "A" && step !== "select_mission") ? [["select_target", "Target"]] : []),
    ["confirm_or_add", "Review"],
  ];
  return (
    <section class="sp-mission-steps" aria-label="Mission assignment progress">
      <strong>{location?.name ?? "Mission planning"}</strong>
      <span>{count} {count === 1 ? "group" : "groups"} ready</span>
      <ol>
        {steps.map(([key, name]) => (
          <li key={key} aria-current={step === key ? "step" : undefined}>{name}</li>
        ))}
      </ol>
    </section>
  );
}

function Outcomes({ mission, letters }: { mission: MissionDef; letters: number }) {
  return (
    <dl class="sp-mission-effects">
      {Object.entries(mission.outcomesByLetterCount).map(([count, effects]) => (
        <div key={count} data-reached={letters === Number(count)}>
          <dt>{count} × {mission.code}{letters === Number(count) && <span>Current</span>}</dt>
          <dd>{effectsText(effects) || "Complete mission"}</dd>
        </div>
      ))}
    </dl>
  );
}

interface ConsoleProps extends MissionProps {
  queries: RulesQuerySet | null;
  draft: Draft;
  locked: boolean;
  bonusChoices: readonly DecisionOptionEntry[];
  onOrder: (option: DecisionOptionEntry, label: string) => void;
}

export function MissionConsole({ prompt, observed, catalog, queries, draft, locked, bonusChoices, onOrder }: ConsoleProps) {
  const illustrated = useContext(Artwork) !== null;
  const ctx = prompt.context;
  const order = (draft["groupIds"] ?? ctx["groupIds"] ?? []) as readonly string[];
  const firstRow = useRef<HTMLSpanElement>(null);
  const focusAfterSelection = useRef(false);
  useLayoutEffect(() => {
    if (focusAfterSelection.current) firstRow.current?.focus();
    focusAfterSelection.current = false;
  }, [order[0]]);
  const bonus = prompt.kind === "missions.bonusOrder";
  const bank = prompt.kind === "missions.bankOrContinue";
  const planet = observed.planets?.find(p => p.environs.some(e => e.id === ctx["environId"]));
  const area = planet?.environs.find(e => e.id === ctx["environId"]);
  const world = catalog.systems.flatMap(s => s.planets).find(p => p.id === planet?.id);
  const env = world?.environs.find(e => e.id === area?.id);
  if (!area || !planet || !world || !env) return null;

  const groups = area.missionGroups.filter(g => g.role === observed.viewerRole && !g.aborted);
  const pending = bonus ? order.flatMap(id => groups.filter(g => g.id === id))
    : bank ? groups.filter(g => g.id === ctx["groupId"]) : groups;
  const count = ctx["drawCount"];
  const limit = ctx["drawLimit"];
  const hasCursor = typeof count === "number" && typeof limit === "number";
  const cards = catalog.actionCards;
  const uprising = groups.some(g => g.role === "insurgent" && g.missionCode === "R");
  const blocked = uprising && planet.loyalty !== -2 && planet.loyalty != null;
  const canShift = pending.some(g => g.missionCode === "C" || g.missionCode === "D");
  const unlock = bank && blocked && canShift && pending[0] && queries?.previewContinueMission(observed, catalog, {
    environId: env.id, groupId: pending[0].id,
  });
  const optionFor = (id: string) => bonusChoices.find(option =>
    option.enabled && Array.isArray(option.data?.["groupIds"]) && option.data["groupIds"][0] === id);
  function promote(id: string, focus = false) {
    const option = optionFor(id);
    const group = pending.find(g => g.id === id);
    if (!group || !option || locked || order[0] === id) return;
    const mission = catalog.missions.find(m => m.code === group.missionCode && m.role === group.role);
    focusAfterSelection.current = focus;
    onOrder(option, "Next · " + (mission?.name ?? group.missionCode));
  }

  return (
    <section class="sp-mission-console" aria-label="Mission progress" data-testid="mission-console">
      <header class="sp-deck-header" data-illustrated={illustrated || undefined}>
        <svg viewBox="0 0 64 76" width="52" height="62" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <path d="M7 64 2 12 41 7M11 68 8 8 46 5" opacity=".55" />
          <rect x="14" y="4" width="46" height="66" rx="4"/>
          <path d="M18 16V9h8m22 0h8v7M18 58v7h8m22 0h8v-7" />
          <circle cx="37" cy="37" r="13" opacity=".5" />
          <path d="m37 16 3 17 12 4-12 3-3 18-3-18-12-3 12-4Z" fill="currentColor"/>
        </svg>
        <div>
          <small>{world.name} · {env.actionSection} cards</small>
          <strong>{env.name}</strong>
          {hasCursor && <span>Ordinary cards · {count} of {limit} drawn</span>}
          {bonus && <span>Bonus draws · {pending.length} {pending.length === 1 ? "group" : "groups"} left</span>}
        </div>
        {observed.deckSummary && (
          <div class="sp-deck-size">
            <strong>{observed.deckSummary.drawPileCount}</strong><small>In deck</small>
          </div>
        )}
      </header>
      {hasCursor && <progress max={limit} value={count} aria-label="Ordinary cards drawn" />}
      {bonus && pending.length > 1 && (
        <p>Drag a team to the top or choose <strong>Next</strong>. Only the first team resolves. Pick again after each group.</p>
      )}
      {blocked && (
        <p class="sp-mission-lock" role="status">
          {bonus && canShift && pending[0]?.missionCode === "R" && <strong>Resolve a loyalty mission first. </strong>}
          R letters need Unrest (−2). Current loyalty is {planet.loyalty}.
          {unlock && unlock.kind === "exact" && unlock.value.stepsToUnrest > 0 &&
            unlock.value.bankedShift >= unlock.value.stepsToUnrest && <strong> Banking now unlocks R.</strong>}
        </p>
      )}
      <div class="sp-mission-groups" data-testid={bonus ? "bonus-order" : "active-groups"}>
        {pending.map((group, index) => {
          const mission = catalog.missions.find(m => m.code === group.missionCode && m.role === group.role);
          if (!mission) return null;
          const letters = group.accumulatedLetters;
          const team = group.isCamp ? "Camp" : group.memberIds.map(id =>
            catalog.characters.find(c => c.id === id)?.name ?? "Operative").join(", ");
          const preview = !group.isCamp && queries?.previewMissionSummary(observed, catalog, {
            environId: env.id, missionCode: group.missionCode, memberIds: group.memberIds,
            ...(group.declaredPossessionIds && { declaredItemIds: group.declaredPossessionIds }),
          });
          const extra = preview && preview.kind === "exact"
            ? Math.max(0, preview.value.bonusDraws + (group.bonusDrawDelta ?? 0)) : null;
          const first = bonus && index === 0;
          const draggable = bonus && !first && !locked && !!optionFor(group.id);
          const matches = cards?.filter(card => card[env.actionSection].letters.includes(mission.code)).length;
          return (
            <article key={group.id} data-mission={mission.code} class="sp-mission-group" data-next={first}
              {...(first ? dropTarget("bonus", id => !locked && id !== group.id && !!optionFor(id), promote) : {})}>
              <div class="sp-mission-row">
                <div class="sp-mission-party" {...dragSource("bonus", group.id, mission.name, draggable)}>
                  <b>{mission.code}</b>
                  <div>
                    <strong>{mission.name}</strong>
                    <small>{team}</small>
                  </div>
                </div>
                {first && <span class="sp-next-up" role="status" ref={firstRow} tabIndex={-1}
                  aria-label={mission.name + " up next"}>Up next</span>}
                {bonus && !first && <button type="button" aria-label={`Resolve ${mission.name} next`}
                  disabled={!draggable} onClick={() => promote(group.id, true)}>Next ↑</button>}
              </div>
              <div class="sp-letter-progress">
                <span>{letters} / {mission.maxLetters} {mission.maxLetters === 1 ? "letter" : "letters"}</span>
                <span>{letters < mission.minLetters ? `${mission.minLetters - letters} needed` : "Minimum met"}</span>
                {extra !== null && <span>Est. bonus · {extra}</span>}
              </div>
              {bank ? <Outcomes mission={mission} letters={letters} /> : (
                <details>
                  <summary>Possible effects</summary>
                  <Outcomes mission={mission} letters={letters} />
                  {cards && matches !== undefined && cards.length > 0 && (
                    <small>{matches} of {cards.length} cards in the full deck show {mission.code} here.</small>
                  )}
                </details>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
