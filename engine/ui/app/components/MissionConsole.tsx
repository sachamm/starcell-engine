import { useContext, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { resolveCharacterDefById } from "../../../core/character-resolve.js";
import type { ActionCardDef, Effect, MissionDef } from "../../../core/campaign.js";
import type { EventLogEntry, ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import type { DecisionOptionEntry } from "../../../rules/legal/types.js";
import { resolveEffectiveMissionMinLetters } from "../../../rules/queries/tables.js";
import type { MissionSummaryPreview, RulesQuerySet } from "../../../rules/queries/types.js";
import { provinceObservation } from "../../view-model/deployment.js";
import { buildMissionDossier } from "../../view-model/mission-dossier.js";
import { formatFraction } from "../../view-model/odds-card.js";
import type { PlaybackLogEntry } from "../../view-model/playback.js";
import { Artwork } from "./Artwork.js";
import { dragSource, dropTarget } from "./drag.js";
import "../../styles/mission-console.css";

type Draft = Readonly<Record<string, unknown>>;
type MissionProps = { catalog: PublicCatalog; prompt: VisiblePrompt; observed: ObservedState };

export interface NormalizedEventRecord {
  readonly seq: number;
  readonly kind: string;
  readonly data: Readonly<Record<string, unknown>>;
}

export function mergePublicEvents(
  seededEvents?: readonly EventLogEntry[],
  playbackLog?: readonly PlaybackLogEntry[],
): NormalizedEventRecord[] {
  const bySeq = new Map<number, NormalizedEventRecord>();
  for (const ev of seededEvents ?? []) {
    bySeq.set(ev.seq, { seq: ev.seq, kind: ev.kind, data: ev.data });
  }
  for (const beat of playbackLog ?? []) {
    bySeq.set(beat.seq, { seq: beat.seq, kind: beat.kind, data: beat.detail });
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

export function formatEventTitle(eventId: string | null | undefined): string {
  if (!eventId) return "Clear Passage";
  const cleaned = eventId.replace(/^[a-z]{1,4}_(?:ev|event)_/i, "").replace(/^(?:ev|event)_/i, "");
  return cleaned
    .split(/[_-]+/)
    .filter(Boolean)
    .map(w => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

// Summaries describe the printed possibilities, not the result of a hidden roll or choice.
export function effectsText(effects: readonly Effect[]): string {
  return effects.map((effect): string => {
    switch (effect.kind) {
      case "shift_loyalty": {
        const toward = { toward_actor: "your side", toward_opponent: "the enemy",
          toward_insurgent: "Insurgents", toward_hegemony: "Hegemony" }[effect.direction];
        return `Shift loyalty ${effect.delta} toward ${toward}` + (effect.placeCoupMarker ? " and mark a coup" : "");
      }
      case "set_loyalty": return `Set planet loyalty to ${effect.level}`;
      case "choose_one": return effect.options.map(option => effectsText(option.effects)).join(" or ");
      case "set_pdb_status": return effect.status === "down" ? "Disable the defense base" : "Restore the defense base";
      case "modify_pdb_level": return `Base level ${effect.delta > 0 ? "+" : ""}${effect.delta}`;
      case "eliminate_enemy_units": return `Remove up to ${effect.maxUnits} ${effect.staticMilitiaOnly ? "static militia" : effect.maxUnits === 1 ? "enemy unit" : "enemy units"}`;
      case "start_rebellion": return "Start a rebellion at Unrest";
      case "stop_rebellion": return "End the rebellion";
      case "reveal_enemy_military": return "Reveal enemy forces this turn";
      case "record_popular_surge": return "Trigger a popular surge here";
      case "detect_operatives": return effect.scope.startsWith("enemy") ? "Detect enemy operatives" : "Expose operatives";
      case "set_intel_objective": return "Secure the intelligence objective";
      case "free_prisoners": return `Free up to ${effect.maxCount} prisoner${effect.maxCount === 1 ? "" : "s"}`;
      case "kill_operatives": return effect.scope === "designated_target" ? "Eliminate the target" : "Eliminate mission operatives";
      case "wound_operative": return `Deal ${effect.wounds} wound${effect.wounds === 1 ? "" : "s"} to a mission operative`;
      case "heal_operatives": return effect.amount === "all" ? "Heal all wounds in stack" : `Heal ${effect.amount} wound${effect.amount === 1 ? "" : "s"}`;
      case "capture_mission_group": return effect.requireEnemyPresenceInEnviron ? "Capture mission team if enemies are present" : "Capture mission team";
      case "disable_enemy_operative": return "Disable a detected enemy operative this phase";
      case "establish_camp": return "Establish a camp";
      case "subvert_enemy_units": return "Turn enemy forces into " + (effect.spawnUnitCategory === "insurgent_mobile" ? "mobile troops" : "a garrison");
      case "recruit_operative": return `Recruit ${effect.count} operative${effect.count === 1 ? "" : "s"}`;
      case "acquire_possession": return `Gain ${effect.count} item${effect.count === 1 ? "" : "s"}`;
      case "lose_possession": return `Lose ${effect.count} item${effect.count === 1 ? "" : "s"}`;
      case "claim_transport": return "Claim an available transport";
      case "damage_transport": return effect.severity === "destroyed" ? "Destroy mission transport" : "Damage mission transport";
      case "trigger_search": return effect.allowTwoSearches ? "Enemy conducts up to two searches" : "Enemy searches this mission team";
      case "found_attack": return effect.attackers === "squad" ? "Enemy squad ambushes mission team" : "Enemy operatives ambush mission team";
      case "trigger_creature_encounter": return "Local hazard or creature encounter";
      case "trigger_residents_encounter": return "Hostile local residents confront the team";
      case "abort_mission": return effect.targetMissionCodes === "all_in_group"
        ? "Abort active missions here"
        : `Abort ${effect.targetMissionCodes.join("/")} mission`;
      case "negate_mission": return `Negate ${effect.codes.join("/")} mission here`;
      case "set_mission_phase_flag": {
        const labels: Record<string, string> = {
          block_enemy_search: "Block enemy searches here",
          block_creatures: "Block creature encounters here",
          block_bonus_draws: "No bonus draws here this phase",
          grant_extra_bonus_draw: "+1 extra bonus draw here",
        };
        return labels[effect.flag] ?? effect.flag.replaceAll("_", " ");
      }
      case "modify_bonus_draws": return `${effect.delta > 0 ? "+" : ""}${effect.delta} bonus draw${Math.abs(effect.delta) === 1 ? "" : "s"}`;
      case "adjust_resource": return `${effect.delta > 0 ? "+" : ""}${effect.delta} ${effect.currency.replaceAll("_", " ")}`;
      case "open_atrocity_opportunity": return "Open reprisal decision";
      case "summon_sovereign": return "Summon faction leadership to the planet";
      case "conditional": return effectsText(effect.then) || "Conditional outcome";
      case "roll_table": return "Roll d6 for event outcome";
      default: return effect.kind.replaceAll("_", " ");
    }
  }).filter(Boolean).join(" · ");
}

export function missionDetail(mission: MissionDef, loyalty: -2 | -1 | 0 | 1 | 2 | null = null) {
  const count = resolveEffectiveMissionMinLetters(mission, loyalty);
  const effect = effectsText(mission.outcomesByLetterCount[String(count)] ?? []);
  return [`${count} × ${mission.code}`, effect || mission.description].filter(Boolean).join(" · ");
}

type TypedMissionSummary = MissionSummaryPreview & {
  readonly effectiveRequiredLetters?: number;
  readonly drawMode?: "action_deck" | "dice_table";
  readonly remainingLetters?: number;
};

export function formatTypedMissionPreviewSummary(
  preview: ReturnType<RulesQuerySet["previewMissionSummary"]> | undefined | false,
  fallbackRequiredLetters: number,
  accumulatedLetters: number,
  missionCode: string,
  diceMode: boolean,
): {
  readonly bonusDrawsText: string | null;
  readonly requiredLetters: number;
  readonly remainingLetters: number;
  readonly oddsText: string | null;
  readonly drawMode: "action_deck" | "dice_table";
} {
  const defaultMode: "action_deck" | "dice_table" = diceMode ? "dice_table" : "action_deck";
  if (!preview || preview.kind === "unknown") {
    const remaining = Math.max(0, fallbackRequiredLetters - accumulatedLetters);
    return {
      bonusDrawsText: null,
      requiredLetters: fallbackRequiredLetters,
      remainingLetters: remaining,
      oddsText: preview && preview.kind === "unknown" ? "Unknown" : null,
      drawMode: defaultMode,
    };
  }
  if (preview.kind === "bounded") {
    const lo = preview.lower as TypedMissionSummary;
    const hi = preview.upper as TypedMissionSummary;
    const req = hi.effectiveRequiredLetters ?? fallbackRequiredLetters;
    const rem = hi.remainingLetters ?? Math.max(0, req - accumulatedLetters);
    const minB = Math.min(lo.bonusDraws, hi.bonusDraws);
    const maxB = Math.max(lo.bonusDraws, hi.bonusDraws);
    const loFrac = lo.exactFraction ?? lo.singleLetterProbabilities.find((p) => p.letters === rem)?.probability;
    const hiFrac = hi.exactFraction ?? hi.singleLetterProbabilities.find((p) => p.letters === rem)?.probability;
    const loPct = loFrac ? formatFraction(loFrac).percentage : null;
    const hiPct = hiFrac ? formatFraction(hiFrac).percentage : null;
    return {
      bonusDrawsText: minB === maxB ? String(minB) : `${minB}–${maxB}`,
      requiredLetters: req,
      remainingLetters: rem,
      oddsText: loPct !== null && hiPct !== null ? `${Math.min(loPct, hiPct)}–${Math.max(loPct, hiPct)}% for ≥${rem} ${missionCode}` : null,
      drawMode: hi.drawMode ?? defaultMode,
    };
  }
  const val = preview.value as TypedMissionSummary;
  const req = val.effectiveRequiredLetters ?? fallbackRequiredLetters;
  const rem = val.remainingLetters ?? Math.max(0, req - accumulatedLetters);
  const frac = val.exactFraction ?? val.singleLetterProbabilities.find((p) => p.letters === rem)?.probability;
  const formatted = frac ? formatFraction(frac) : null;
  return {
    bonusDrawsText: String(Math.max(0, val.bonusDraws)),
    requiredLetters: req,
    remainingLetters: rem,
    oddsText: formatted ? `${formatted.percentage}% (${formatted.fractionText})` : null,
    drawMode: val.drawMode ?? defaultMode,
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

export function MissionDossierCard({
  mission,
  catalog,
  environId,
}: {
  readonly mission: MissionDef;
  readonly catalog: PublicCatalog;
  readonly environId?: string | null | undefined;
}) {
  const dossier = buildMissionDossier(mission, catalog, environId);
  return (
    <section class="sp-mission-dossier" data-testid="mission-dossier" aria-label={`${dossier.name} briefing`}>
      <header class="sp-dossier-head">
        <b class="sp-mission-code-badge">{dossier.code}</b>
        <strong>{dossier.name}</strong>
        {dossier.deckMatchCount !== null && dossier.actionSection && (
          <span class="sp-dossier-odds">
            {dossier.deckMatchCount}/{dossier.deckTotal} {dossier.actionSection} cards
          </span>
        )}
        {dossier.campEligible && <span class="sp-dossier-tag">Camp OK</span>}
      </header>

      {dossier.description && <p class="sp-dossier-desc">{dossier.description}</p>}

      <div class="sp-dossier-row">
        <span class="sp-dossier-kicker">Bonus Draws</span>
        <span>{dossier.bonusSummary}</span>
      </div>

      <div class="sp-dossier-row">
        <span class="sp-dossier-kicker">Outcomes</span>
        <dl class="sp-dossier-tiers">
          {dossier.tiers.map((tier) => (
            <div key={tier.count}>
              <dt>{tier.count} × {dossier.code}</dt>
              <dd>{tier.summary}</dd>
            </div>
          ))}
        </dl>
      </div>

      {dossier.requirements.length > 0 && (
        <div class="sp-dossier-row">
          <span class="sp-dossier-kicker">Requirements</span>
          <ul class="sp-dossier-list">
            {dossier.requirements.map((req, idx) => (
              <li key={idx}>{req}</li>
            ))}
          </ul>
        </div>
      )}

      {dossier.consequences.length > 0 && (
        <div class="sp-dossier-row sp-dossier-consequences">
          <span class="sp-dossier-kicker">Consequences &amp; Rules</span>
          <ul class="sp-dossier-list">
            {dossier.consequences.map((note, idx) => (
              <li key={idx}>{note}</li>
            ))}
          </ul>
        </div>
      )}

      {dossier.tacticalHint && (
        <small class="sp-dossier-hint">Tip: {dossier.tacticalHint}</small>
      )}
    </section>
  );
}

export function MissionReferenceGuide({
  missions,
  catalog,
  environId,
}: {
  readonly missions: readonly MissionDef[];
  readonly catalog: PublicCatalog;
  readonly environId?: string | null | undefined;
}) {
  if (missions.length === 0) return null;
  return (
    <details class="sp-mission-ref-guide" data-testid="mission-reference-guide">
      <summary>Mission rules, requirements &amp; consequences ({missions.length})</summary>
      <div class="sp-mission-ref-list">
        {missions.map((mission) => (
          <MissionDossierCard
            key={mission.id}
            mission={mission}
            catalog={catalog}
            environId={environId}
          />
        ))}
      </div>
    </details>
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

interface DrawnCardInfo {
  readonly seq: number;
  readonly cardId: string;
  readonly cardNumber: number | null;
  readonly actionSection: "urban" | "wild" | "special";
  readonly letters: readonly string[];
  readonly eventId: string | null;
  readonly drawNumber: number | null;
  readonly drawLimit: number | null;
  readonly cardDef: ActionCardDef | undefined;
  readonly completedCodes: readonly string[];
  readonly blockedByLoyalty: boolean;
}

interface BonusBatchInfo {
  readonly seq: number;
  readonly groupId: string;
  readonly missionCode: string;
  readonly cardIds: readonly string[];
  readonly matchedCount: number;
  readonly newTotalLetters: number | null;
  readonly blockedByLoyalty: boolean;
}

function extractMissionDraws(
  events: readonly NormalizedEventRecord[],
  environId: string,
  catalog: PublicCatalog,
): { readonly drawn: DrawnCardInfo[]; readonly bonuses: BonusBatchInfo[] } {
  const cardIndex = new Map<string, { def: ActionCardDef; num: number }>();
  (catalog.actionCards ?? []).forEach((def, idx) => cardIndex.set(def.id, { def, num: idx + 1 }));

  // Isolate the latest mission resolution pass for this environ.
  let startIdx = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (
      ev.kind === "turn.started" ||
      ev.kind === "phase.started" ||
      ev.kind === "action.missions.assign" ||
      (ev.kind === "mission.action_card_drawn" && ev.data["environId"] === environId && ev.data["drawNumber"] === 1)
    ) {
      startIdx = i;
      break;
    }
  }

  const drawn: DrawnCardInfo[] = [];
  const bonuses: BonusBatchInfo[] = [];

  for (let i = startIdx; i < events.length; i++) {
    const ev = events[i]!;
    if (ev.kind === "mission.action_card_drawn" && ev.data["environId"] === environId) {
      const cardId = String(ev.data["cardId"] ?? "");
      const found = cardIndex.get(cardId);
      const sectionRaw = ev.data["actionSection"];
      const actionSection: "urban" | "wild" | "special" =
        sectionRaw === "wild" || sectionRaw === "special" ? sectionRaw : "urban";
      const letters = Array.isArray(ev.data["letters"])
        ? (ev.data["letters"] as unknown[]).filter((l): l is string => typeof l === "string")
        : found?.def[actionSection].letters ?? [];
      drawn.push({
        seq: ev.seq,
        cardId,
        cardNumber: typeof ev.data["cardNumber"] === "number" ? ev.data["cardNumber"] : found?.num ?? null,
        actionSection,
        letters,
        eventId: typeof ev.data["eventId"] === "string" ? ev.data["eventId"] : found?.def[actionSection].event.id ?? null,
        drawNumber: typeof ev.data["drawNumber"] === "number" ? ev.data["drawNumber"] : drawn.length + 1,
        drawLimit: typeof ev.data["drawLimit"] === "number" ? ev.data["drawLimit"] : null,
        cardDef: found?.def,
        completedCodes: [],
        blockedByLoyalty: false,
      });
    } else if (
      (ev.kind === "mission.letter_ignored_loyalty" || ev.kind === "mission.letter_ignored") &&
      (!ev.data["environId"] || ev.data["environId"] === environId)
    ) {
      const latest = drawn.at(-1);
      if (latest) {
        drawn[drawn.length - 1] = { ...latest, blockedByLoyalty: true };
      }
    } else if (ev.kind === "mission.completed" && ev.data["environId"] === environId) {
      const code = typeof ev.data["missionCode"] === "string" ? ev.data["missionCode"] : null;
      const latest = drawn.at(-1);
      if (latest && code && !latest.completedCodes.includes(code)) {
        drawn[drawn.length - 1] = { ...latest, completedCodes: [...latest.completedCodes, code] };
      }
    } else if (ev.kind === "mission.bonus_draw_resolved" && ev.data["environId"] === environId) {
      const cardIds = Array.isArray(ev.data["cardIds"])
        ? (ev.data["cardIds"] as unknown[]).filter((id): id is string => typeof id === "string")
        : [];
      bonuses.push({
        seq: ev.seq,
        groupId: String(ev.data["groupId"] ?? ""),
        missionCode: String(ev.data["missionCode"] ?? ""),
        cardIds,
        matchedCount: typeof ev.data["matchedCount"] === "number" ? ev.data["matchedCount"] : 0,
        newTotalLetters: typeof ev.data["newTotalLetters"] === "number" ? ev.data["newTotalLetters"] : null,
        blockedByLoyalty: ev.data["blockedByLoyalty"] === true,
      });
    }
  }
  return { drawn, bonuses };
}

export function DrawnCardBanner({
  catalog,
  observed,
  prompt,
  seededEvents,
  playbackLog,
}: MissionProps & {
  seededEvents?: readonly EventLogEntry[] | undefined;
  playbackLog?: readonly PlaybackLogEntry[] | undefined;
}) {
  const environId = typeof prompt.context["environId"] === "string" ? prompt.context["environId"] : null;
  const latest = useMemo(() => {
    if (!environId) return null;
    const events = mergePublicEvents(seededEvents, playbackLog);
    const { drawn } = extractMissionDraws(events, environId, catalog);
    return drawn.at(-1) ?? null;
  }, [environId, seededEvents, playbackLog, catalog]);

  if (!latest) return null;
  const promptEventId = typeof prompt.context["eventId"] === "string" ? prompt.context["eventId"] : null;
  const isCardTrigger = prompt.kind === "item.respond" && prompt.context["trigger"] === "on_action_card_drawn";
  if (!isCardTrigger && promptEventId !== null && latest.eventId !== promptEventId) return null;
  if (!isCardTrigger && promptEventId === null && prompt.kind === "missions.chooseTarget") return null;
  const section = latest.cardDef?.[latest.actionSection];
  const eventSummary = section ? effectsText(section.event.effects) : "";
  const totalDeck = catalog.actionCards?.length ?? 30;
  return (
    <article class="sp-action-card sp-action-card-compact" data-testid="action-card-reveal" aria-label="Drawn action card">
      <header class="sp-card-top">
        <span class="sp-card-number">
          {latest.cardNumber !== null ? `Card #${latest.cardNumber} / ${totalDeck}` : "Action Card"}
        </span>
        <span class="sp-card-section">{latest.actionSection}</span>
        {latest.drawNumber !== null && latest.drawLimit !== null && (
          <span class="sp-card-draw">Draw {latest.drawNumber} of {latest.drawLimit}</span>
        )}
      </header>
      <div class="sp-card-event">
        <strong>{formatEventTitle(latest.eventId)}</strong>
        <p>{eventSummary || "No event effect — clear passage."}</p>
      </div>
      <div class="sp-card-letters" aria-label="Printed letters">
        {latest.letters.length > 0 ? latest.letters.map((letter, idx) => (
          <span key={idx} class="sp-letter-tile" data-match="neutral">
            <b>{letter}</b>
          </span>
        )) : <span class="sp-card-no-letters">No mission letters on this card</span>}
      </div>
    </article>
  );
}

interface ConsoleProps extends MissionProps {
  queries: RulesQuerySet | null;
  draft: Draft;
  locked: boolean;
  bonusChoices: readonly DecisionOptionEntry[];
  onOrder: (option: DecisionOptionEntry, label: string) => void;
  seededEvents?: readonly EventLogEntry[] | undefined;
  playbackLog?: readonly PlaybackLogEntry[] | undefined;
}

export function MissionConsole({
  prompt,
  observed,
  catalog,
  queries,
  draft,
  locked,
  bonusChoices,
  onOrder,
  seededEvents,
  playbackLog,
}: ConsoleProps) {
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
  const environId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
  const planetIdFromCtx = typeof ctx["planetId"] === "string" ? ctx["planetId"] : null;
  const planet = environId
    ? observed.planets?.find(p => p.environs.some(e => e.id === environId))
    : planetIdFromCtx
      ? observed.planets?.find(p => p.id === planetIdFromCtx)
      : undefined;
  const area = environId ? planet?.environs.find(e => e.id === environId) : undefined;
  const orbitalStack = !area && planet ? provinceObservation(observed).orbits?.[planet.id] : undefined;
  const world = catalog.systems.flatMap(s => s.planets).find(p => p.id === planet?.id);
  const env = area ? world?.environs.find(e => e.id === area.id) : undefined;

  const diceMode =
    catalog.ruleset.variantFlags.actionResolutionMode === "dice_table" ||
    catalog.ruleset.variantFlags.diceBasedMissionResolution === true;
  const resolutionRows = useMemo(
    () => [...(catalog.actionCards ?? []), ...(diceMode ? (catalog.expandedDiceRows ?? []) : [])],
    [catalog.actionCards, catalog.expandedDiceRows, diceMode],
  );
  const mergedEvents = useMemo(
    () => mergePublicEvents(seededEvents, playbackLog),
    [seededEvents, playbackLog],
  );
  const { drawn: drawnCards, bonuses: bonusBatches } = useMemo(
    () => (env ? extractMissionDraws(mergedEvents, env.id, catalog) : { drawn: [], bonuses: [] }),
    [mergedEvents, env, catalog],
  );
  const [inspectedCardIdx, setInspectedCardIdx] = useState<number | null>(null);
  useLayoutEffect(() => {
    setInspectedCardIdx(null);
  }, [drawnCards.length, env?.id]);
  const cards = resolutionRows;
  const cardById = useMemo(() => {
    const map = new Map<string, { def: ActionCardDef; num: number }>();
    (catalog.actionCards ?? []).forEach((def, idx) => map.set(def.id, { def, num: idx + 1 }));
    return map;
  }, [catalog.actionCards]);

  if ((!area && !orbitalStack) || !planet || !world) return null;

  const sourceGroups = area ? area.missionGroups : (orbitalStack?.missionGroups ?? []);
  const groups = sourceGroups.filter(g => g.role === observed.viewerRole && !g.aborted);
  const pending = bonus ? order.flatMap(id => groups.filter(g => g.id === id))
    : bank ? groups.filter(g => g.id === ctx["groupId"]) : groups;
  const count = ctx["drawCount"];
  const limit = ctx["drawLimit"];
  const hasCursor = typeof count === "number" && typeof limit === "number";
  const totalDeck = diceMode ? 36 : (catalog.actionCards?.length ?? 30);
  const uprising = groups.some(g => g.role === "insurgent" && g.missionCode === "R");
  const blocked = uprising && planet.loyalty !== -2 && planet.loyalty != null;
  const canShift = pending.some(g => g.missionCode === "C" || g.missionCode === "D");
  const unlock = bank && blocked && canShift && env && pending[0] && queries?.previewContinueMission(observed, catalog, {
    environId: env.id, groupId: pending[0].id,
  });
  const optionFor = (id: string) => bonusChoices.find(option =>
    option.enabled && Array.isArray(option.data?.["groupIds"]) && option.data["groupIds"][0] === id);
  function reorderGroupTo(id: string, targetIndex: number, focus = false) {
    const clampedTarget = Math.max(0, Math.min(order.length - 1, targetIndex));
    const exactOption = bonusChoices.find((opt) => {
      if (!opt.enabled || !Array.isArray(opt.data?.["groupIds"])) return false;
      const ids = opt.data["groupIds"] as readonly string[];
      return ids[clampedTarget] === id;
    });
    const option = exactOption ?? (clampedTarget === 0 ? optionFor(id) : undefined);
    const group = pending.find(g => g.id === id);
    if (!group || !option || locked) return;
    const mission = catalog.missions.find(m => m.code === group.missionCode && m.role === group.role);
    focusAfterSelection.current = focus;
    onOrder(option, `Position #${clampedTarget + 1} · ${mission?.name ?? group.missionCode}`);
  }
  function promote(id: string, focus = false) {
    if (order[0] === id) return;
    reorderGroupTo(id, 0, focus);
  }

  const activeCodes = new Set<string>(groups.map(g => g.missionCode));
  const shownCard = drawnCards.length > 0
    ? drawnCards[inspectedCardIdx !== null && inspectedCardIdx < drawnCards.length ? inspectedCardIdx : drawnCards.length - 1]
    : null;
  const shownSection = shownCard?.cardDef?.[shownCard.actionSection];
  const shownEventDesc = shownSection ? effectsText(shownSection.event.effects) : "";
  const latestBonus = bonusBatches.at(-1) ?? null;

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
          <small>
            {world.name} · {env ? `${env.actionSection} ${diceMode ? "dice table" : "cards"}` : "Orbit"}
          </small>
          <strong>{env?.name ?? `${world.name} Orbit`}</strong>
          {hasCursor && (
            <span>
              {diceMode ? `Ordinary dice rolls · ${count} of ${limit}` : `Ordinary cards · ${count} of ${limit} drawn`}
            </span>
          )}
          {bonus && <span>Bonus draws · {pending.length} {pending.length === 1 ? "group" : "groups"} left</span>}
        </div>
        {diceMode ? (
          <div class="sp-deck-size">
            <strong>36</strong><small>Dice rows</small>
          </div>
        ) : observed.deckSummary && (
          <div class="sp-deck-size">
            <strong>{observed.deckSummary.drawPileCount}</strong><small>In deck</small>
          </div>
        )}
      </header>
      {hasCursor && <progress max={limit} value={count} aria-label="Ordinary cards drawn" />}

      {/* Tactile Action Card Stage */}
      {shownCard ? (
        <article
          key={shownCard.seq}
          class="sp-action-card"
          data-testid="action-card-reveal"
          aria-label="Latest drawn action card"
        >
          <header class="sp-card-top">
            <span class="sp-card-number">
              {shownCard.cardNumber !== null ? `Card #${shownCard.cardNumber} / ${totalDeck}` : "Action Card"}
            </span>
            <span class="sp-card-section">{shownCard.actionSection}</span>
            {shownCard.drawNumber !== null && shownCard.drawLimit !== null && (
              <span class="sp-card-draw">Draw {shownCard.drawNumber} of {shownCard.drawLimit}</span>
            )}
          </header>

          <div class="sp-card-letters" aria-label="Card mission letters">
            {shownCard.letters.length > 0 ? shownCard.letters.map((letter, idx) => {
              const isSeeking = activeCodes.has(letter) || shownCard.completedCodes.includes(letter);
              const isBlockedR = letter === "R" && isSeeking && (shownCard.blockedByLoyalty || blocked);
              const matchState = isBlockedR ? "blocked" : isSeeking ? "hit" : "miss";
              const missionName = catalog.missions.find(m => m.code === letter && m.role === observed.viewerRole)?.name;
              return (
                <span key={idx} class="sp-letter-tile" data-match={matchState}>
                  <b>{letter}</b>
                  {matchState === "hit" && <small>{missionName ? `✓ ${missionName}` : "✓ Match"}</small>}
                  {matchState === "blocked" && <small>Needs Unrest</small>}
                </span>
              );
            }) : <span class="sp-card-no-letters">No mission letters on this face</span>}
          </div>

          <div class="sp-card-event">
            <span class="sp-card-event-kicker">Card Event</span>
            <strong>{formatEventTitle(shownCard.eventId)}</strong>
            <p>{shownEventDesc || "No event — clear passage."}</p>
          </div>

          {drawnCards.length > 1 && (
            <nav class="sp-drawn-strip" aria-label="Cards drawn in this environ">
              {drawnCards.map((card, idx) => {
                const active = card === shownCard;
                const hasHit = card.letters.some(l => activeCodes.has(l) || card.completedCodes.includes(l));
                return (
                  <button
                    key={card.seq}
                    type="button"
                    class="sp-drawn-pill"
                    aria-pressed={active}
                    data-hit={hasHit || undefined}
                    onClick={() => setInspectedCardIdx(idx)}
                  >
                    <span>#{card.drawNumber ?? idx + 1}</span>
                    <b>{card.letters.length > 0 ? card.letters.join("·") : "—"}</b>
                  </button>
                );
              })}
            </nav>
          )}
        </article>
      ) : hasCursor && count === 0 ? (
        <div class="sp-card-ready" data-testid="action-card-ready">
          <div class="sp-card-back-mini" aria-hidden="true">?</div>
          <div>
            <strong>Ready to flip card 1 of {limit}</strong>
            <small>
              Seeking:{" "}
              {[...activeCodes].map(code => {
                const name = catalog.missions.find(m => m.code === code && m.role === observed.viewerRole)?.name;
                return name ? `${code} (${name})` : code;
              }).join(" · ")}
            </small>
          </div>
        </div>
      ) : null}

      {/* Bonus Draw Batch Reveal */}
      {bonus && latestBonus && (
        <section class="sp-bonus-reveal" data-testid="bonus-batch-reveal" aria-label="Latest bonus draw results">
          <header>
            <strong>
              {catalog.missions.find(m => m.code === latestBonus.missionCode && m.role === observed.viewerRole)?.name ?? latestBonus.missionCode}
              {" bonus draw"}
            </strong>
            <span class="sp-bonus-tally" data-hit={latestBonus.matchedCount > 0 || undefined}>
              {latestBonus.blockedByLoyalty
                ? "Blocked until Unrest"
                : `+${latestBonus.matchedCount} match${latestBonus.matchedCount === 1 ? "" : "es"}`}
            </span>
          </header>
          <div class="sp-bonus-fan">
            {latestBonus.cardIds.map((cid, idx) => {
              const info = cardById.get(cid);
              const letters = env && info ? info.def[env.actionSection].letters : [];
              const hit = !latestBonus.blockedByLoyalty && (letters as readonly string[]).includes(latestBonus.missionCode);
              return (
                <span key={`${cid}-${idx}`} class="sp-bonus-card" data-hit={hit || undefined}>
                  <small>{info ? `#${info.num}` : "Card"}</small>
                  <b>{letters.length > 0 ? letters.join(" ") : "—"}</b>
                </span>
              );
            })}
          </div>
        </section>
      )}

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
            resolveCharacterDefById(catalog, id)?.name ?? "Operative").join(", ");
          const fallbackMinLetters = resolveEffectiveMissionMinLetters(mission, planet.loyalty);
          const preview = !group.isCamp && queries?.previewMissionSummary(observed, catalog, {
            ...(env ? { environId: env.id } : { planetId: planet.id }),
            missionCode: group.missionCode,
            memberIds: group.memberIds,
            ...(group.declaredPossessionIds && { declaredItemIds: group.declaredPossessionIds }),
            ...(group.bonusDrawDelta !== undefined && { bonusDrawDelta: group.bonusDrawDelta }),
            ...(diceMode && catalog.expandedDiceRows ? { expandedDiceRows: catalog.expandedDiceRows } : {}),
          });
          const typedSummary = formatTypedMissionPreviewSummary(
            preview,
            fallbackMinLetters,
            letters,
            mission.code,
            diceMode,
          );
          const first = bonus && index === 0;
          const draggable = bonus && !first && !locked && !!optionFor(group.id);
          const matches = env
            ? cards.filter(card => card[env.actionSection].letters.includes(mission.code)).length
            : undefined;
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
                {bonus && pending.length > 1 && (
                  <div class="sp-chip-row" role="group" aria-label={`Reorder ${mission.name}`}>
                    {index > 0 && (
                      <button
                        type="button"
                        class="sp-btn-xs"
                        aria-label={`Move ${mission.name} up`}
                        disabled={locked || !optionFor(group.id)}
                        onClick={() => reorderGroupTo(group.id, index - 1, true)}
                      >
                        Move up
                      </button>
                    )}
                    {index < pending.length - 1 && (
                      <button
                        type="button"
                        class="sp-btn-xs"
                        aria-label={`Move ${mission.name} down`}
                        disabled={locked || !optionFor(pending[index + 1]!.id)}
                        onClick={() => reorderGroupTo(pending[index + 1]!.id, index, true)}
                      >
                        Move down
                      </button>
                    )}
                    <label class="sp-sr-only" htmlFor={`bonus-pos-${group.id}`}>
                      {`Move ${mission.name} to position`}
                    </label>
                    <select
                      id={`bonus-pos-${group.id}`}
                      class="sp-btn-xs"
                      aria-label={`Move ${mission.name} to position`}
                      value={String(index + 1)}
                      disabled={locked}
                      onChange={(e) => {
                        const pos = Number((e.currentTarget as HTMLSelectElement).value) - 1;
                        if (Number.isInteger(pos) && pos !== index) {
                          reorderGroupTo(group.id, pos, true);
                        }
                      }}
                    >
                      {pending.map((_, posIdx) => (
                        <option key={posIdx} value={String(posIdx + 1)}>
                          {`Move to position #${posIdx + 1}`}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
              <div class="sp-letter-progress">
                <span>{letters} / {mission.maxLetters} {mission.maxLetters === 1 ? "letter" : "letters"}</span>
                <span>
                  {typedSummary.remainingLetters > 0
                    ? `${typedSummary.remainingLetters} needed (min ${typedSummary.requiredLetters})`
                    : "Minimum met"}
                </span>
                {typedSummary.bonusDrawsText !== null && <span>Est. bonus · {typedSummary.bonusDrawsText}</span>}
                {typedSummary.oddsText !== null && <span>{typedSummary.oddsText}</span>}
              </div>
              {bank ? <Outcomes mission={mission} letters={letters} /> : (
                <details>
                  <summary>Possible effects</summary>
                  <Outcomes mission={mission} letters={letters} />
                  {matches !== undefined && cards.length > 0 && (
                    <small>
                      {`${matches} of ${totalDeck} ${typedSummary.drawMode === "dice_table" ? "dice outcomes" : "cards"} show ${mission.code} here.`}
                    </small>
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
