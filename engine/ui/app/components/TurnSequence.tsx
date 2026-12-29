import { useLayoutEffect, useRef } from "preact/hooks";
import type { ObservedState, VisiblePrompt } from "../../../core/client.js";
import { buildPhaseTooltip } from "../../view-model/rules-glossary.js";
import { Tooltip } from "./Tooltip.js";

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

export function TurnSequence({ observed, prompt, tooltips }: {
  observed: ObservedState;
  prompt: VisiblePrompt | null;
  tooltips: boolean;
}) {
  const current = currentStep(observed.phase, prompt);
  const rail = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const track = rail.current;
    const active = track?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!active || !track) return;
    const resize = new ResizeObserver(() => {
      track.scrollLeft = active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2;
    });
    resize.observe(track);
    return () => resize.disconnect();
  }, [current]);
  if (observed.phase === "game_over") return <strong>Operation complete</strong>;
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
