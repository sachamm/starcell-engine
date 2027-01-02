import { useLayoutEffect, useRef } from "preact/hooks";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import type { HqMode, RulesTier } from "../../../core/config.js";
import type { ProvincePhase } from "../../../core/phases.js";
import { buildPhaseTooltip } from "../../view-model/rules-glossary.js";
import { Tooltip } from "./Tooltip.js";

export interface ProvincePhaseRailEntry {
  readonly phase: ProvincePhase;
  readonly code: string;
  readonly label: string;
  readonly group: "ops" | "search" | "missions" | "interphase";
}

const PROVINCE_PHASE_SET = new Set<string>([
  "setup_purchase_deploy",
  "setup_characters_possessions",
  "setup_hq_select",
  "reinforcements_and_fp",
  "active_healing",
  "interplanetary_movement",
  "stationary_interception",
  "space_combat",
  "hq_transit_init",
  "character_movement",
  "surface_movement_and_landings",
  "enemy_reaction",
  "environ_military_combat",
  "orbit_reorganization",
  "opposing_search",
  "active_missions",
  "end_of_player_turn",
  "control_checkpoint_recheck",
  "control_checkpoint_cleanup",
  "control_checkpoint_victory",
  "control_checkpoint_cooldown",
]);

const PROVINCE_INSTRUCTIONS: Readonly<Record<ProvincePhase, string>> = {
  setup_purchase_deploy: "Spend starting Force Points and deploy forces onto eligible worlds.",
  setup_characters_possessions: "Assign starting possessions and transports among your operatives.",
  setup_hq_select: "Secretly select your Hidden HQ environ before Turn 1 begins.",
  reinforcements_and_fp: "Receive scheduled reinforcements, purchase new units, and upgrade Planetary Defense Bases.",
  active_healing: "Use a medic or medical gear to treat wounded operatives before movement.",
  interplanetary_movement: "Move fleets across space lanes, execute hyperjumps, and recover drifting stacks.",
  stationary_interception: "Commit eligible orbital interceptors against stationary enemy orbital forces.",
  space_combat: "Resolve orbital interception battles, open fleet engagements, and PDB orbital attacks.",
  hq_transit_init: "At the start of Insurgent character movement, optionally initiate a Hidden HQ relocation.",
  character_movement: "Move operatives between environs, orbits, and transports.",
  surface_movement_and_landings: "Land orbital forces onto planetary environs, resolve blockades, and maneuver on the surface.",
  enemy_reaction: "The opposing side may react into destinations where reaction rules permit.",
  environ_military_combat: "Resolve surface military engagements in contested environs.",
  orbit_reorganization: "Reorganize orbital and surface stacks and assign character attachments.",
  opposing_search: "The non-phasing side conducts operative searches, military sweeps, and HQ sweeps.",
  active_missions: "Repair possessions, summon sovereigns, assign missions, and resolve draws.",
  end_of_player_turn: "Resolve end-of-turn recovery and pass initiative to the next side.",
  control_checkpoint_recheck: "Recheck Hidden HQ relocation destinations and courier arrivals.",
  control_checkpoint_cleanup: "Clean up temporary turn markers and update planetary control states.",
  control_checkpoint_victory: "Evaluate instant victory predicates and end-of-game scoring.",
  control_checkpoint_cooldown: "Advance Hidden HQ relocation cooldowns before the next Game Turn.",
  game_over: "Operation complete.",
};

/**
 * Pure UI-safe mirror of the Province phase rail (RULES_SPEC_T2 §1.2).
 * Displays static label `"HQ Transit Init"` unconditionally whenever
 * `turnSlot === 1 && hqMode === "relocatable_extension"`.
 */
export function getProvincePhaseRailEntries(
  hqMode: HqMode,
  turnSlot: 1 | 2,
  allowStationaryOrbitalInterception = false,
): readonly ProvincePhaseRailEntry[] {
  const entries: ProvincePhaseRailEntry[] = [
    { phase: "reinforcements_and_fp", code: "FP", label: "Reinforcements and Force Points", group: "ops" },
    { phase: "active_healing", code: "H1", label: "Active Healing", group: "ops" },
    { phase: "interplanetary_movement", code: "S1", label: "Interplanetary Movement", group: "ops" },
  ];
  if (allowStationaryOrbitalInterception) {
    entries.push({ phase: "stationary_interception", code: "S2", label: "Stationary Interception", group: "ops" });
  }
  entries.push({ phase: "space_combat", code: "S3", label: "Space Combat", group: "ops" });
  if (turnSlot === 1 && hqMode === "relocatable_extension") {
    entries.push({ phase: "hq_transit_init", code: "HQ", label: "HQ Transit Init", group: "ops" });
  }
  entries.push(
    { phase: "character_movement", code: "S4", label: "Character Movement", group: "ops" },
    { phase: "surface_movement_and_landings", code: "S5", label: "Surface Movement & Landings", group: "ops" },
    { phase: "enemy_reaction", code: "S6", label: "Enemy Reaction", group: "ops" },
    { phase: "environ_military_combat", code: "S7", label: "Environ Military Combat", group: "ops" },
    { phase: "orbit_reorganization", code: "S8", label: "Orbit Reorganization", group: "ops" },
    { phase: "opposing_search", code: "B", label: "Opposing Search", group: "search" },
    { phase: "active_missions", code: "C", label: "Active Missions", group: "missions" },
    { phase: "end_of_player_turn", code: "End", label: "End of Player Turn", group: "interphase" },
  );
  return Object.freeze(entries);
}

const PROVINCE_SETUP_ENTRIES: readonly ProvincePhaseRailEntry[] = Object.freeze([
  { phase: "setup_purchase_deploy", code: "Set 1", label: "Setup Forces", group: "ops" },
  { phase: "setup_characters_possessions", code: "Set 2", label: "Gear & Ships", group: "ops" },
  { phase: "setup_hq_select", code: "Set 3", label: "Select HQ", group: "ops" },
]);

const PROVINCE_CHECKPOINT_ENTRIES: readonly ProvincePhaseRailEntry[] = Object.freeze([
  { phase: "control_checkpoint_recheck", code: "CP1", label: "HQ Recheck", group: "interphase" },
  { phase: "control_checkpoint_cleanup", code: "CP2", label: "Control Cleanup", group: "interphase" },
  { phase: "control_checkpoint_victory", code: "CP3", label: "Victory Check", group: "interphase" },
  { phase: "control_checkpoint_cooldown", code: "CP4", label: "Cooldown", group: "interphase" },
]);

const sequence = [
  ["setup", "Setup", "Deployment", "ops"],
  ["turn_start_heal", "Start", "Healing", "ops"],
  ["movement", "A1", "Movement", "ops"],
  ["reaction", "A2", "Reaction", "ops"],
  ["military_combat", "A3", "Combat", "ops"],
  ["search", "B", "Search", "search"],
  ["mission", "C", "Preparation", "missions"],
  ["assign", "C1", "Teams", "missions"],
  ["draw", "C2", "Action", "missions"],
  ["bonus", "C3", "Bonus", "missions"],
  ["turn_end_heal", "End", "Healing", "missions"],
  ["interphase", "Check", "Control", "interphase"],
] as const;

const instructions: Record<typeof sequence[number][0], string> = {
  setup: "Place forces on controlled worlds. If you start in orbit, pick one landing site during movement.",
  turn_start_heal: "Use a medic or suitable equipment to treat wounded operatives before movement.",
  movement: "Choose a piece and destination. Check passengers and detection risk before committing, then organize stacks.",
  reaction: "The opposing side can respond to movement where the reaction rules allow it.",
  military_combat: "Resolve clashes between opposing military forces in the same location.",
  search: "The opposing side can hunt detected operatives who lack military protection.",
  mission: "Review equipment and transport assignments before forming mission teams.",
  assign: "Choose a location, mission, leader and team. Check who is still available before committing.",
  draw: "Draw cards for the location. Track progress toward the mission and decide when to stop.",
  bonus: "Choose the order in which eligible teams take their bonus draws.",
  turn_end_heal: "Resolve end-of-turn recovery before passing play to the next side.",
  interphase: "Check which worlds changed hands and whether either side has won.",
};

function currentStep(phase: string, prompt: VisiblePrompt | null) {
  if (phase === "ops" || phase === "base") return "movement";
  if (phase === "combat") return "military_combat";
  if (phase === "opcombat") return "search";
  if (phase !== "mission" && phase !== "missions") return phase;
  switch (prompt?.kind) {
    case "missions.rearrange":
    case "camp.sweep": return "mission";
    case "missions.chooseEnviron":
    case "missions.assign": return "assign";
    case "missions.drawOrStop":
    case "missions.bankOrContinue":
    case "missions.chooseTarget":
    case "event.chooseOption":
    case "event.chooseForce":
    case "rebellion.purchase":
    case "rebellion.attack":
    case "reward.assign": return "draw";
    case "missions.bonusOrder": return "bonus";
    default: return "mission";
  }
}

export interface TurnSequenceProps {
  readonly observed: ObservedState;
  readonly prompt: VisiblePrompt | null;
  readonly tooltips: boolean;
  readonly catalog?: PublicCatalog | undefined;
  readonly tier?: RulesTier | undefined;
  readonly hqMode?: HqMode | undefined;
  readonly turnSlot?: 1 | 2 | undefined;
  readonly allowStationaryOrbitalInterception?: boolean | undefined;
}

export function TurnSequence({
  observed,
  prompt,
  tooltips,
  catalog,
  tier,
  hqMode,
  turnSlot,
  allowStationaryOrbitalInterception,
}: TurnSequenceProps) {
  const resolvedTier: RulesTier =
    tier ??
    catalog?.ruleset.tier ??
    (PROVINCE_PHASE_SET.has(observed.phase) ? "province" : "star_system");
  const isProvince = resolvedTier === "province";
  const current = isProvince ? observed.phase : currentStep(observed.phase, prompt);
  const rail = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const track = rail.current;
    const active = track?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!active || !track) return;
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(() => {
      track.scrollLeft = active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2;
    });
    resize.observe(track);
    return () => resize.disconnect();
  }, [current]);
  if (observed.phase === "game_over") return <strong>Operation complete</strong>;

  if (isProvince) {
    const resolvedHqMode: HqMode = hqMode ?? catalog?.ruleset.hqMode ?? "disabled";
    const resolvedTurnSlot: 1 | 2 =
      turnSlot ?? (observed.turnContext?.activeTurnRole === "hegemony" ? 2 : 1);
    const resolvedStationary =
      allowStationaryOrbitalInterception ??
      catalog?.ruleset.allowStationaryOrbitalInterception === true;
    const isSetupPhase =
      observed.phase === "setup_purchase_deploy" ||
      observed.phase === "setup_characters_possessions" ||
      observed.phase === "setup_hq_select";
    const isCheckpointPhase =
      observed.phase === "control_checkpoint_recheck" ||
      observed.phase === "control_checkpoint_cleanup" ||
      observed.phase === "control_checkpoint_victory" ||
      observed.phase === "control_checkpoint_cooldown";

    const railEntries: readonly ProvincePhaseRailEntry[] = isSetupPhase
      ? PROVINCE_SETUP_ENTRIES.filter(
          (entry) => entry.phase !== "setup_hq_select" || resolvedHqMode !== "disabled",
        )
      : isCheckpointPhase
        ? [
            ...getProvincePhaseRailEntries(resolvedHqMode, resolvedTurnSlot, resolvedStationary),
            ...PROVINCE_CHECKPOINT_ENTRIES,
          ]
        : getProvincePhaseRailEntries(resolvedHqMode, resolvedTurnSlot, resolvedStationary);

    return (
      <ol ref={rail} class="sp-phase-steps" data-tier="province" aria-label="Province turn phases">
        {railEntries.map((entry) => {
          const tip = buildPhaseTooltip(entry.group, catalog);
          return (
            <li
              class="sp-phase-step"
              key={entry.phase}
              data-stage={entry.phase}
              aria-current={entry.phase === current ? "step" : undefined}
            >
              <Tooltip
                enabled={tooltips}
                content={{
                  title: `${entry.code} · ${entry.label}`,
                  body: PROVINCE_INSTRUCTIONS[entry.phase],
                  badge: tip.title,
                }}
              >
                <span tabIndex={0}>
                  <small>{entry.code}</small>
                  {entry.label}
                </span>
              </Tooltip>
            </li>
          );
        })}
      </ol>
    );
  }

  const visibleSequence = observed.turn >= 1 && current !== "setup"
    ? sequence.filter(([id]) => id !== "setup")
    : sequence;
  return (
    <ol ref={rail} class="sp-phase-steps" aria-label="Turn phases">
      {visibleSequence.map(([id, code, label, group]) => {
        const tip = buildPhaseTooltip(group);
        return (
          <li class="sp-phase-step" key={id} data-stage={id} aria-current={id === current ? "step" : undefined}>
            <Tooltip enabled={tooltips} content={{
              title: `${code} · ${label}`,
              body: instructions[id],
              badge: id === "setup" ? "Before turn one" : tip.title,
              ...(id === "setup" ? { hint: "Use Assign gear to review starting equipment." } : {}),
            }}>
              <span tabIndex={0}><small>{code}</small>{label}</span>
            </Tooltip>
          </li>
        );
      })}
    </ol>
  );
}
