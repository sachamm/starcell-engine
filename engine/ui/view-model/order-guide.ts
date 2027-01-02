import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../core/client.js";
import { resolveCharacterDefById } from "../../core/character-resolve.js";
import { resolveEffectiveMissionMinLetters } from "../../rules/queries/tables.js";

type Draft = Readonly<Record<string, unknown>>;

export function requiresLanding(prompt: VisiblePrompt | null): boolean {
  return prompt?.kind === "ops.move" && prompt.context["hasInTransitOperatives"] === true;
}

function ids(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
}

function crew(catalog: PublicCatalog, members: readonly string[]): string {
  return members.map(id => resolveCharacterDefById(catalog, id)?.name ?? "Operative").join(", ");
}

function groupLabel(view: ObservedState, catalog: PublicCatalog, id: string, progress = false): string {
  for (const planet of view.planets ?? []) {
    for (const env of planet.environs) {
      const g = env.missionGroups.find(group => group.id === id && group.role === view.viewerRole);
      if (!g) continue;
      const mission = catalog.missions.find(m => m.code === g.missionCode && m.role === g.role);
      const team = g.isCamp ? "Camp" : crew(catalog, g.memberIds);
      const requiredLetters = mission ? resolveEffectiveMissionMinLetters(mission, planet.loyalty) : null;
      const letters = progress && requiredLetters !== null ? ` · ${g.accumulatedLetters}/${requiredLetters} letters` : "";
      return `${g.missionCode} — ${mission?.name ?? "Mission"} (${team})${letters}`;
    }
  }
  return "Mission group";
}

export function orderOptionLabel(
  prompt: VisiblePrompt, view: ObservedState, catalog: PublicCatalog,
  option: { readonly id: string; readonly data?: Draft | undefined }, fallback: string,
): string {
  if (prompt.kind === "missions.bonusOrder") {
    const groups = ids(option.data?.["groupIds"]);
    if (!groups.length) return fallback;
    return option.id === "default_order"
      ? "Recommended order · " + groups.map(id => groupLabel(view, catalog, id)).join(" → ")
      : "Start with " + groupLabel(view, catalog, groups[0]!);
  }
  if (prompt.kind === "rebellion.purchase") {
    const units = ids(option.data?.["unitTemplateIds"]);
    if (!units.length) return "Skip this location";
    return [...new Set(units)].map(id => {
      const unit = catalog.units.find(u => u.id === id);
      const count = units.filter(x => x === id).length;
      return unit ? `${count} × ${unit.name} · ${unit.environCombat} SP each · ${count * unit.forcePointCost} FP` : fallback;
    }).join(" + ");
  }
  return fallback;
}

// Only the acting seat's prompt, its projection and the public catalog are available here.
export function orderGuide(prompt: VisiblePrompt, view: ObservedState, catalog: PublicCatalog, draft: Draft): string[] {
  const ctx = prompt.context;
  if (requiresLanding(prompt) && !draft["originEnvironId"]) {
    const ship = catalog.transports.find(t => t.id === ctx["transportId"]);
    const members = ids(ctx["memberIds"]);
    const pilot = ctx["pilotId"];
    const grounded = ids(ctx["groundedTransportIds"]);
    const warnings = grounded.map(id => {
      const name = catalog.transports.find(t => t.id === id)?.name ?? "Transport";
      return `${name} stays behind and returns to the deck. A flight requires a qualified pilot and seats for companions.`;
    });
    const arrivals = ctx["remainingArrivals"];
    const following = Array.isArray(arrivals) ? arrivals.map(record => {
      const name = crew(catalog, [record.operativeId]);
      const ship = catalog.transports.find(t => t.id === record.transportId);
      return ship && !grounded.includes(ship.id) ? name + " aboard " + ship.name : name;
    }) : [];
    if (!ship || typeof pilot !== "string") {
      return [`Choose a landing site for ${[crew(catalog, members), ...following].filter(Boolean).join(", ") || "the remaining operatives"}.`,
        ...warnings];
    }
    const others = members.filter(id => id !== pilot);
    return [`${ship.name} · Pilot ${crew(catalog, [pilot])}`,
      `Passengers · ${crew(catalog, others) || "None"}`,
      ...warnings,
      ...(following.length ? ["Also arriving · " + following.join(", "),
        "All flights land here. Detection is checked per ship. The forecast covers the lead flight."] :
        ["The whole crew lands together. You can split up on later turns."])];
  }

  const envId = ctx["environId"];
  const planet = view.planets?.find(p => p.environs.some(e => e.id === envId));
  const env = planet?.environs.find(e => e.id === envId);
  const world = catalog.systems.flatMap(s => s.planets).find(p => p.id === planet?.id);
  const location = world?.environs.find(e => e.id === envId);
  if (!env || !planet || !world || !location) return [];
  const place = `${world.name} — ${location.name}`;
  if (prompt.kind === "rebellion.purchase") {
    const budget = ctx["availableFp"];
    const budgetLabel = typeof budget === "number" ? budget + " FP" : "Unavailable";
    const here = env.military.reduce((n, u) => n + (u.role !== view.viewerRole ? 0 : u.kind === "revealed_unit" ? 1 : u.count), 0);
    const slots = Math.max(0, location.size - here);
    const lines = [place, `Local budget · ${budgetLabel} · ${slots} open military slots`];
    if (Array.isArray(draft["unitTemplateIds"])) {
      const units = ids(draft["unitTemplateIds"]);
      const cost = units.reduce((n, id) => n + (catalog.units.find(u => u.id === id)?.forcePointCost ?? 0), 0);
      lines.push(units.length
        ? `Cost · ${cost} FP · ${Math.min(slots, units.length)} deployed · ${Math.max(0, units.length - slots)} withheld`
        : "No forces will deploy here. Unspent points do not carry over.");
    }
    return lines;
  }
  if (prompt.kind !== "missions.bonusOrder" && prompt.kind !== "missions.drawOrStop") return [];
  const bonus = prompt.kind === "missions.bonusOrder";
  const isDiceMode =
    catalog.ruleset.variantFlags.actionResolutionMode === "dice_table" ||
    catalog.ruleset.variantFlags.diceBasedMissionResolution === true;
  const groups = env.missionGroups.filter(g => g.role === view.viewerRole && !g.aborted);
  const order = bonus ? ids(draft["groupIds"] ?? ctx["groupIds"]) : groups.map(g => g.id);
  const modeHeader = bonus
    ? isDiceMode
      ? "Bonus dice roll order (36-row dice table)"
      : "Bonus draw order"
    : isDiceMode
      ? `Ordinary dice rolls used · ${ctx["drawCount"]} of ${ctx["drawLimit"]} (36-row dice table)`
      : `Ordinary draws used · ${ctx["drawCount"]} of ${ctx["drawLimit"]}`;
  const lines = [place, modeHeader];
  order.forEach((id, i) => lines.push(`${i + 1}. ${groupLabel(view, catalog, id, true)}`));
  if (view.viewerRole === "insurgent" && groups.some(g => g.missionCode === "R")) {
    lines.push(planet.loyalty === -2 ? "Unrest reached. Uprising letters can count."
      : "Uprising locked. Resolve Diplomacy or Coup first to reach Unrest (−2).");
  }
  return lines;
}

export function orderInstruction(prompt: VisiblePrompt, reason: string | null): string | null {
  if (!reason) return null;
  if (requiresLanding(prompt)) return "Choose a landing site to preview this entry.";
  switch (prompt.kind) {
    case "ops.reorganize": return "Choose a stack arrangement or confirm the remaining stacks.";
    case "reaction.move": return "Choose a reaction or pass.";
    case "item.respond": return "Choose an available item or pass.";
    case "opcombat.allocateWounds": return "Choose how to distribute the wounds.";
    case "combat.declare": return "Choose whether to attack.";
    case "loss.allocate":
    case "loss.allocateTransit":
    case "stack.overflow": return "Select units to absorb the loss.";
    default: return /\b(?:undefined|null|true|false|array|payload|[a-z]+[A-Z]\w*)\b/.test(reason)
      ? "Review the available choices and select a valid order."
      : reason;
  }
}
