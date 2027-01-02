import type {
  BonusDrawFormula,
  CharacterDef,
  CreatureDef,
  EnvironDef,
  MissionDef,
  PlanetDef,
  PossessionDef,
  SpeciesProfileDef,
  TransportDef,
  UnitTemplateDef,
} from "../../core/campaign.js";
import type {
  DecisionKind,
  ObservedState,
  PublicCatalog,
  UndoBarrierReason,
} from "../../core/client.js";
import type { RulesetConfig, RulesTier } from "../../core/config.js";
import type { LoyaltyLevel } from "../../core/ids.js";
import type { ObservedEnviron, ObservedOperative, ObservedPlanet } from "../../core/projection/types.js";
import { resolveEffectiveMissionMinLetters } from "../../rules/queries/tables.js";
import { formatLoyaltyLevel } from "./odds-card.js";

/**
 * Pure structured tooltip builders, UndoBarrier copy, and Rules Codex content.
 * Strictly simulation-isolated (compiles under `tsconfig.sim.json`) and
 * fog-of-war safe: concealed enemy stacks and undeclared enemy items NEVER leak.
 */

export interface TooltipContent {
  readonly title: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly body: string;
  readonly details?: readonly string[];
  readonly hint?: string;
}

export interface GlossarySection {
  readonly id: string;
  readonly title: string;
  readonly summary: string;
  readonly bullets: readonly string[];
}

export const UNDO_BARRIER_TOOLTIPS: Readonly<Record<UndoBarrierReason, string>> = {
  no_reversible_checkpoint: "No reversible action earlier in this turn.",
  rng_consumed: "Undo unavailable: random outcome already rolled.",
  card_accessed: "Undo unavailable: deck card already accessed.",
  opponent_disclosure: "Undo unavailable: information already disclosed to your opponent.",
  opponent_or_ai_acted: "Undo unavailable: opponent turn or reaction already resolved.",
  simultaneous_commitment: "Undo unavailable: simultaneous choice already committed.",
  terminal_outcome: "Undo unavailable: match has already ended.",
  irreversible_effect: "Undo unavailable: irreversible rule effect already applied.",
  phase_boundary_barrier: "Rewind unavailable: cannot cross a turn, checkpoint, or HQ transit boundary.",
  remote_session: "Undo is only available in Solo matches.",
};

export function formatUndoBlockedTooltip(reason: UndoBarrierReason | null | undefined): string {
  if (!reason) {
    return "No reversible action earlier in this turn.";
  }
  return UNDO_BARRIER_TOOLTIPS[reason] ?? "Undo unavailable for the current step.";
}

export function formatBonusDrawFormulaText(formula: BonusDrawFormula): string {
  if (formula.terms.length === 0) {
    return "No base bonus draws (traits & items may add draws).";
  }
  const parts = formula.terms.map((t) => {
    switch (t.kind) {
      case "constant":
        return `${t.value >= 0 ? "+" : ""}${t.value}`;
      case "max_group_stat":
        return `${t.coefficient}× highest ${t.stat}`;
      case "evasion_plus_transport_offense":
        return "Evasion + transport offense";
      case "extra_operatives":
        return `${t.coefficient}× extra operative(s)`;
      case "actor_relative_loyalty":
        return `${t.coefficient}× favorable loyalty`;
      case "environ_coup_rating":
        return `${t.coefficient >= 0 ? "+" : ""}${t.coefficient}× Coup Rating`;
    }
  });
  return parts.join(" + ");
}

export const ALTERNATE_CONTROL_CONVERSION_COPY =
  "Rebelling planets convert only when Insurgent military alone is present (defense base status ignored)";

export const STANDARD_CONTROL_CONVERSION_COPY =
  "A planet In Rebellion with Defense Base UP and zero Hegemony troops converts to Insurgent Controlled at Interphase.";

export function isAlternateControlConversionEnabled(
  config?: Pick<RulesetConfig, "variantFlags"> | null,
): boolean {
  return (
    config?.variantFlags.alternateControlConversion ??
    config?.variantFlags.rebellionControlIgnoresPdb
  ) === true;
}

export function formatControlConversionRule(
  config?: Pick<RulesetConfig, "variantFlags"> | null,
): string {
  return isAlternateControlConversionEnabled(config)
    ? ALTERNATE_CONTROL_CONVERSION_COPY
    : STANDARD_CONTROL_CONVERSION_COPY;
}

export function formatOperativeVpRule(tier: RulesTier): string {
  return tier === "province"
    ? "Captured operatives score +1/-1 VP; eliminated operatives score 0 VP."
    : "Captured operatives score +2/-2 VP; eliminated operatives score +1/-1 VP.";
}

export function buildPhaseTooltip(
  phaseStep: "ops" | "search" | "missions" | "interphase",
  catalog?: PublicCatalog | null,
): TooltipContent {
  const isProvince = catalog?.ruleset.tier === "province";
  switch (phaseStep) {
    case "ops":
      return {
        title: "A. Operations Phase",
        badge: "Movement & Combat",
        body: isProvince
          ? "Reinforcements & Force Point purchases/base upgrades, active healing, interplanetary movement, orbital interception, space combat, surface landings, reactions, and Environ Military Combat."
          : "Start-of-turn Defense Base repair/reduction, optional reinforcements, prisoner reassignment, movement (with PDB Detection), stack reorganization, enemy reactions, and Environ Military Combat.",
        hint: "Foot moves within the same planet stay safe from Detection and clear existing Detected status.",
      };
    case "search":
      return {
        title: "B. Opposing Search Phase",
        badge: "Counter-Insurgency",
        body: "Strictly conducted by the non-phasing player against the active player's detected, unaccompanied operatives. Military Search reveals all friendly military units in the environ.",
        hint: "Operative searchers become Detected automatically — even when the search fails.",
      };
    case "missions":
      return {
        title: "C. Active Missions Phase",
        badge: "Action Deck & Healing",
        body: "Begins with Insurgent equipment transfers (or Hegemony standard transport swap), Camp Sweep, mission assignment, ordinary Action Deck draws (by Environ Size), bonus draws, and Healing.",
        hint: "Bank Diplomacy/Coup once Unrest (-2) is reached so Start Rebellion (R) letters count.",
      };
    case "interphase":
      return {
        title: "Interphase & Control Check",
        badge: "Turn Boundary",
        body: `Resolves planet control conversions (${formatControlConversionRule(catalog?.ruleset)}), instant victory checks, and end-of-game VP scoring.`,
        hint: "Simultaneous instant victories during a Player Turn favor the active turn owner; during Interphase, VP threshold breaks ties.",
      };
  }
}

function formatSignedVp(value: number): string {
  return value > 0 ? `+${value}` : `${value}`;
}

function buildProvincePlanetAstVpLine(
  planet: ObservedPlanet,
  sysPlanet: PlanetDef | undefined,
  catalog: PublicCatalog,
): string {
  const ast = catalog.victoryConditionAst;
  if (ast === undefined) {
    return "VP Values: Derived from scenario victory schedule.";
  }
  const homeworldPlanetIds = new Set(Object.values(catalog.populationHomeworlds ?? {}).flat());
  const firstCapitalId = catalog.provinces?.[0]?.capitalPlanetId;
  const capitalIds = new Set((catalog.provinces ?? []).map((pr) => pr.capitalPlanetId));

  let currentVp = 0;
  const parts: string[] = [];

  for (const entry of ast.endOfGameScoring?.schedules ?? []) {
    if (entry.scoringRole !== "insurgent") continue;
    if (entry.subject.kind === "named_planet_ids" && !entry.subject.planetIds.includes(planet.id)) {
      continue;
    }
    switch (entry.metric) {
      case "controlled_planets_weighted": {
        const w = entry.planetClassWeights ?? ast.runningTerritorialSchedule?.weights;
        const unitWeight = w
          ? sysPlanet?.isCentralGovernmentSeat
            ? w.centralSeat
            : firstCapitalId === planet.id
              ? w.firstProvinceCapital
              : (sysPlanet?.isProvincialCapital ?? capitalIds.has(planet.id))
                ? w.otherCapital
                : homeworldPlanetIds.has(planet.id)
                  ? w.starFaringHomeworld
                  : w.standardPlanet
          : 1;
        const vp = unitWeight * entry.weight;
        parts.push(`Insurgent Controlled ${formatSignedVp(vp)}`);
        if (planet.actualController === "insurgent") currentVp += vp;
        break;
      }
      case "named_planet_subset_controlled": {
        parts.push(`Target Controlled ${formatSignedVp(entry.weight)}`);
        if (planet.actualController === "insurgent") currentVp += entry.weight;
        break;
      }
      case "planets_in_control_state": {
        const states = entry.controlStates ?? [];
        const label = states.includes("insurgent_controlled")
          ? "Insurgent Controlled"
          : states.includes("rebellion")
            ? "Rebellion"
            : states.join("/");
        parts.push(`${label} ${formatSignedVp(entry.weight)}`);
        if (states.includes(planet.controlState)) currentVp += entry.weight;
        break;
      }
      case "rebellions_active": {
        parts.push(`Rebellion ${formatSignedVp(entry.weight)}`);
        if (planet.controlState === "rebellion") currentVp += entry.weight;
        break;
      }
      case "planets_at_loyalty": {
        if (entry.loyalty !== undefined) {
          const label = formatLoyaltyLevel(entry.loyalty);
          parts.push(`${label} ${formatSignedVp(entry.weight)}`);
          if (
            planet.loyalty === entry.loyalty &&
            !entry.excludeControlStates?.includes(planet.controlState)
          ) {
            currentVp += entry.weight;
          }
        }
        break;
      }
      case "political_loyalty_delta": {
        const init = catalog.initialLoyaltyByPlanet?.[planet.id];
        if (planet.loyalty !== null && init !== undefined) {
          const delta = (planet.loyalty - init) * -1 * entry.weight;
          currentVp += delta;
          parts.push(`Loyalty Shift ${formatSignedVp(delta)}`);
        }
        break;
      }
      default:
        break;
    }
  }

  const uniqueParts = [...new Set(parts)];
  const currentText = `Current AST VP: ${formatSignedVp(currentVp)}`;
  return uniqueParts.length > 0
    ? `${currentText} (${uniqueParts.join(", ")})`
    : currentText;
}

export function buildPlanetTooltip(
  planet: ObservedPlanet,
  sysPlanet: PlanetDef | undefined,
  catalog: PublicCatalog,
): TooltipContent {
  const loyaltyLocked =
    planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled";
  const vpLine =
    catalog.ruleset.tier === "province" && catalog.victoryConditionAst !== undefined
      ? buildProvincePlanetAstVpLine(planet, sysPlanet, catalog)
      : (() => {
          const s = catalog.victorySchedule;
          return `VP Values: Insurgent Controlled ${s.insurgentControlledPlanet}, Rebellion ${s.rebellionPlanet}, Unrest ${s.unrestNonRebellionPlanet}, Patriotic ${s.patrioticPlanet}`;
        })();
  const details: string[] = [
    `Loyalty: ${formatLoyaltyLevel(planet.loyalty)}${loyaltyLocked ? " (Locked)" : ""}`,
    `Defense Base: Level ${planet.pdbLevel} (${planet.pdbStatus.toUpperCase()})`,
    vpLine,
  ];
  if (planet.coupMarker) {
    details.push("Coup Marker active on this planet.");
  }
  if (planet.popularSurgeEnvironId !== null) {
    details.push("Popular Surge active — doubles uprising Force Points on the surged environ.");
  }
  return {
    title: sysPlanet?.name ?? planet.id,
    subtitle: planet.controlState.replaceAll("_", " "),
    badge:
      planet.actualController === "insurgent"
        ? "INS Control"
        : planet.actualController === "hegemony"
          ? "HEG Control"
          : "Contested",
    body: sysPlanet?.description ?? "Active star system planet.",
    details,
    ...(sysPlanet?.tacticalHint !== undefined ? { hint: sysPlanet.tacticalHint } : {}),
  };
}

export function buildPdbTooltip(
  planet: ObservedPlanet,
  catalog: PublicCatalog,
): TooltipContent {
  const isProvince = catalog.ruleset.tier === "province";
  if (isProvince) {
    return {
      title: `Planetary Defense Base — L${planet.pdbLevel} ${planet.pdbStatus.toUpperCase()}`,
      badge: planet.pdbStatus === "up" ? "Operational" : "Suppressed / Down",
      body: "Defense Bases govern orbital arrival Detection checks, orbital raking fire, and can trade return fire against incoming transports.",
      details: [
        "Level 0 UP: Downgrades Dd and E detection hits to ordinary D.",
        "Level 1–2 UP: Full detection lethality (includes Dd damage and E elimination).",
        "DOWN: Skips arrival Detection checks until restored.",
        "Province Upgrades & Restoration: Purchased with Force Points during Reinforcements & FP (max 1 upgrade step per planet per turn).",
      ],
      hint: "Sabotage (1 S) flips a base DOWN; Sabotage (2 S) drops its level by 1. Fixed-HQ upgrades at the HQ planet disclose HQ.",
    };
  }
  const parityOwner =
    planet.actualController === "insurgent" || planet.controlState === "rebellion"
      ? "Insurgent (Odd Game Turns)"
      : planet.actualController === "hegemony"
        ? "Hegemony (Even Game Turns)"
        : "Uncontrolled (no repairs)";
  const insFaction = catalog.factions.find((f) => f.role === "insurgent")?.name ?? "Insurgent";
  return {
    title: `Planetary Defense Base — L${planet.pdbLevel} ${planet.pdbStatus.toUpperCase()}`,
    badge: planet.pdbStatus === "up" ? "Operational" : "Suppressed / Down",
    body: "Defense Bases govern orbital arrival Detection checks and can trade return fire against incoming transports.",
    details: [
      "Level 0 UP: Downgrades Dd and E detection hits to ordinary D.",
      "Level 1–2 UP: Full detection lethality (includes Dd damage and E elimination).",
      "DOWN: Skips arrival Detection checks in Star System play.",
      `Repair Parity: ${parityOwner} (${insFaction} may restore DOWN bases in Rebellion).`,
    ],
    hint: "Sabotage (1 S) flips a base DOWN; Sabotage (2 S) drops its level by 1!",
  };
}

export function buildEnvironTooltip(
  environ: ObservedEnviron,
  sysEnv: EnvironDef | undefined,
  catalog: PublicCatalog,
): TooltipContent {
  const creature =
    sysEnv?.creatureId !== null && sysEnv?.creatureId !== undefined
      ? catalog.creatures.find((c) => c.id === sysEnv.creatureId)
      : undefined;
  const details = [
    `Terrain: ${sysEnv?.environType ?? "urban"} · Action Deck: ${(sysEnv?.actionSection ?? "urban").toUpperCase()}`,
    `Size ${sysEnv?.size ?? 2} (ordinary mission card draws) · Resource Rating ${sysEnv?.resourceRating ?? 1}`,
    `Coup Rating: ${sysEnv?.coupRating !== null && sysEnv?.coupRating !== undefined ? sysEnv.coupRating : "None"}`,
    `Reaction Status: ${environ.reactionStatus.replaceAll("_", " ")}`,
  ];
  if (creature !== undefined) {
    details.push(`Unique Creature: ${creature.name} (CMB ${creature.combat} / END ${creature.endurance})`);
  }
  return {
    title: sysEnv?.name ?? environ.id,
    subtitle: `Deck Section: ${(sysEnv?.actionSection ?? "urban").toUpperCase()}`,
    badge: `Size ${sysEnv?.size ?? 2}`,
    body: sysEnv?.description ?? "Planetary operations environ.",
    details,
    ...(sysEnv?.tacticalHint !== undefined ? { hint: sysEnv.tacticalHint } : {}),
  };
}

/**
 * Strictly fog-of-war-safe tooltip for force chips.
 * Concealed enemy stacks expose ONLY count and public rules on revealing stacks!
 */
export function buildForceChipTooltip(params: {
  readonly kind: "insurgent_mil" | "hegemony_mil" | "concealed_stack" | "operatives" | "camp";
  readonly count: number;
  readonly roleLabel: string;
}): TooltipContent {
  switch (params.kind) {
    case "concealed_stack":
      return {
        title: `Concealed ${params.roleLabel} Stack`,
        badge: `${params.count} Unrevealed`,
        body: "Exact unit classes and combat strength are hidden by fog of war until revealed.",
        details: [
          "Revealed by: Military Search, Combat, 2 S Sabotage, or turn-duration 1 I Intelligence.",
          "Eliminated concealed units reveal only themselves, leaving survivors concealed.",
        ],
        hint: "Never assume a concealed stack is weak — check Bounded odds ranges before attacking!",
      };
    case "insurgent_mil":
    case "hegemony_mil":
      return {
        title: `Revealed ${params.roleLabel} Military`,
        badge: `${params.count} SP`,
        body: "Visible combined environ combat strength from revealed military units here.",
        hint: "Losses are fulfilled using whole units without exceeding the rolled loss budget.",
      };
    case "operatives":
      return {
        title: `${params.roleLabel} Operatives`,
        badge: `${params.count} Present`,
        body: "Operatives in this environ. Check the Inspect tab for With Military vs. Mission-Ready lanes.",
      };
    case "camp":
      return {
        title: "Insurgent Safehouse Camp",
        badge: "Active",
        body: "Can perform restricted camp-eligible missions autonomously until swept by superior enemy strength (Size + 3 SP) or removed by loyalty shifts to Dissent/Unrest.",
      };
  }
}

export function buildOperativeTooltip(
  op: ObservedOperative,
  charDef: CharacterDef | undefined,
  catalog: PublicCatalog,
): TooltipContent {
  const details: string[] = [];
  if (charDef !== undefined) {
    details.push(
      `CMB ${charDef.combat} · END ${charDef.endurance} · INT ${charDef.intelligence} · LDR ${charDef.leadership} · DIP ${charDef.diplomacy} · NAV ${charDef.navigation}`,
    );
    if (charDef.traits && charDef.traits.length > 0) {
      details.push(`Traits: ${charDef.traits.map((t) => t.label).join("; ")}`);
    }
  }
  details.push(
    `Lane: ${op.lane === "military_stack" ? "With Military" : op.lane === "mission_stack" ? "Mission-Ready" : op.lane}`,
  );
  details.push(`Wounds: ${op.wounds} · ${op.detected ? "Detected" : "Undetected"}`);
  details.push(
    op.wounds === 0
      ? "Healthy"
      : op.actedThisTurn
        ? "Acted this turn — will NOT heal naturally."
        : "Idle so far — heals all wounds if kept inactive.",
  );
  // Strictly show possessions ONLY when authorized (viewer's own seat)
  if (op.ownedPossessionIds !== null && op.ownedPossessionIds.length > 0) {
    const names = op.ownedPossessionIds.map(
      (id) => catalog.possessions.find((p) => p.id === id)?.name ?? id,
    );
    details.push(`Possessions (Private): ${names.join(", ")}`);
  }
  return {
    title: charDef?.name ?? op.id,
    subtitle: charDef?.title ?? (op.role === "insurgent" ? "Operative" : "Commander"),
    badge: op.role === "insurgent" ? "Insurgent" : "Hegemony",
    body: charDef?.bio ?? "Field operative deployed in the active star system.",
    details,
    ...(charDef?.tacticalHint !== undefined ? { hint: charDef.tacticalHint } : {}),
  };
}

export function buildMissionTooltip(
  mission: MissionDef,
  loyalty?: LoyaltyLevel | null,
): TooltipContent {
  const lettersText =
    mission.code === "E"
      ? "1 friendly / 2 neutral letter(s)"
      : `${mission.minLetters}–${mission.maxLetters} letter(s)`;
  const effectiveRequired =
    loyalty !== undefined ? resolveEffectiveMissionMinLetters(mission, loyalty) : null;
  return {
    title: `${mission.code} — ${mission.name}`,
    subtitle: `${mission.role === "insurgent" ? "Insurgent" : "Hegemony"} Mission · ${lettersText}`,
    badge: mission.allowedForCamp ? "Camp OK" : "Operative Only",
    body: mission.description ?? "Declarative campaign mission resolved via the Action Deck.",
    details: [
      ...(effectiveRequired !== null && mission.code === "E"
        ? [`Current Effective Requirement: ${effectiveRequired} letter${effectiveRequired === 1 ? "" : "s"}`]
        : []),
      `Bonus Draws: ${formatBonusDrawFormulaText(mission.bonusDrawFormula)}`,
      `Multi-letter: ${mission.multiLetterBehavior === "bank_or_continue" ? "May bank or push your luck" : "Single immediate check"}`,
    ],
    ...(mission.tacticalHint !== undefined ? { hint: mission.tacticalHint } : {}),
  };
}

export function buildPossessionTooltip(pos: PossessionDef): TooltipContent {
  const cls = pos.classificationByProfile.faq;
  const details = [
    `Class: ${cls.kind}${cls.countsAsPassenger ? " (counts as ship passenger)" : ""}${cls.countsForHidingPenalty ? "" : " (no hiding penalty)"}`,
    ...pos.modes.map((m) => `${m.label} [${m.durability.kind}]`),
  ];
  return {
    title: pos.name,
    subtitle: pos.lifecycleMode?.replaceAll("_", " ") ?? "equipment",
    badge: cls.kind.toUpperCase(),
    body: pos.description ?? "Concealed operative possession.",
    details,
    ...(pos.tacticalHint !== undefined ? { hint: pos.tacticalHint } : {}),
  };
}

export function buildTransportTooltip(trp: TransportDef): TooltipContent {
  const details = [
    `Maneuver ${trp.maneuver} · Passengers ${trp.passengers}`,
    `Shields ${trp.shields ?? 0} · Offense ${trp.offense ?? 0}`,
    ...(trp.ignorePilotNavCap ? ["Ignores pilot Navigation cap!"] : []),
    ...(trp.nonRepairable ? ["Non-repairable prototype hull."] : []),
    ...(trp.genericHegemonyPool ? ["Generic reusable officer pool transport."] : []),
  ];
  return {
    title: trp.name,
    subtitle: trp.role === "insurgent" ? "Insurgent Transport" : "Hegemony Transport",
    badge: `M${trp.maneuver} / P${trp.passengers}`,
    body: trp.description ?? "Personal interplanetary transport.",
    details,
    ...(trp.tacticalHint !== undefined ? { hint: trp.tacticalHint } : {}),
  };
}

export function buildUnitTooltip(unit: UnitTemplateDef): TooltipContent {
  return {
    title: unit.name,
    subtitle: `${unit.role === "insurgent" ? "Insurgent" : "Hegemony"} · ${unit.category.replaceAll("_", " ")}`,
    badge: `${unit.environCombat} SP`,
    body: unit.description ?? "Military detachment or garrison unit.",
    details: [
      `Ground SP: ${unit.environCombat} · Space SP: ${unit.spaceCombat}`,
      `${unit.mobile ? "Mobile" : "Static Garrison"} · ${unit.hiddenStrength ? "Concealed until revealed" : "Always visible"}`,
      ...(unit.environAffinity !== undefined ? [`Environ Affinity: ${unit.environAffinity}`] : []),
    ],
    ...(unit.tacticalHint !== undefined ? { hint: unit.tacticalHint } : {}),
  };
}

export function buildCreatureTooltip(c: CreatureDef): TooltipContent {
  return {
    title: c.name,
    subtitle: c.oncePerGame ? "Unique Creature (does not recur)" : "Security Fallback Encounter",
    badge: `CMB ${c.combat} / END ${c.endurance}`,
    body: c.description ?? "Hostile encounter triggered by Action Deck events.",
    details: [
      `Mode: ${c.combatMode.replaceAll("_", " ")} · Attack Stat: ${c.attackStat}`,
      ...(c.surpriseShift !== undefined ? [`Surprise Shift: +${c.surpriseShift}`] : []),
      `Break Off: ${c.breakOff.replaceAll("_", " ")}`,
    ],
    ...(c.tacticalHint !== undefined ? { hint: c.tacticalHint } : {}),
  };
}

export function buildSpeciesTooltip(sp: SpeciesProfileDef): TooltipContent {
  return {
    title: sp.name,
    subtitle: "Local Populace Profile",
    badge: `CMB ${sp.combat} / END ${sp.endurance}`,
    body: sp.description ?? "Indigenous planetary populace encountered via Action Deck events.",
    details: [`Combat Mode: ${sp.combatMode.replaceAll("_", " ")}`],
    ...(sp.tacticalHint !== undefined ? { hint: sp.tacticalHint } : {}),
  };
}

export function buildDecisionHint(kind: DecisionKind, catalog?: PublicCatalog | null): string {
  const isProvince = catalog?.ruleset.tier === "province";
  switch (kind) {
    case "setup.placeForces":
      return "Size 3 environs give the highest mission draw count; keep mobile troops ready to contest low-loyalty worlds.";
    case "setup.assignPossessions":
      return "Match weapons to combat specialists and hiding/diplomacy gear to solo mission runners. Items stay hidden until used.";
    case "turn.heal":
      return "Active healing uses abilities/items right now. Unwounded or idle operatives heal naturally at turn end.";
    case "ops.begin_movement":
      return isProvince
        ? "Defense Base upgrades and restorations are purchased with Force Points during Reinforcements & FP. Voluntary reduction is permanent for the turn."
        : "Defense Bases repair on Odd turns (Insurgent) or Even turns (Hegemony). Voluntary reduction is permanent for the turn.";
    case "ops.move":
      return "Foot moves stay on the same planet, never roll Detection, and clear Detected status. Flights roll against UP Defense Bases.";
    case "ops.reorganize":
      return "Operatives With Military cannot be targeted by operative search, while Mission-Ready operatives can run Action Deck missions.";
    case "reaction.move":
      return "Reactions consume the origin's eligibility for the turn and let you reinforce threatened worlds or ambush lone agents.";
    case "base.detect":
      return "Rolling against an UP Defense Base can damage or eliminate incoming transports (Level 0 downgrades Dd/E to D).";
    case "base.fire":
      return "Defense Fire is reciprocal — check the Odds Card for the risk of flipping or dropping your own Defense Base!";
    case "combat.declare":
      return "All friendly military units participate together. Losses fulfill whole units without exceeding the budget.";
    case "combat.nameLeader":
      return "Leadership shifts the combat column after odds round in the defender's favor — but exposes the leader to combat.";
    case "search.declare":
      return "Operative search auto-detects the searcher even on a miss. Military search reveals ALL friendly military units in the environ.";
    case "search.respond":
      return "Hiding items apply before rolling the Search Table. Check 'Only you can see this' items before committing.";
    case "opcombat.engage":
      return isProvince
        ? "Capture shifts the Operative CRT 2 columns left; captured operatives score +1/-1 VP while eliminated operatives score 0 VP."
        : "Capture shifts the Operative CRT 2 columns left, yet captured operatives score +2/-2 VP compared to +1/-1 VP for kills.";
    case "opcombat.posture":
      return "Active defenders absorb wounds and fight back; inactive defenders take lighter risk. Shields apply BEFORE Firefight 2×.";
    case "opcombat.resolveDisabled":
      return isProvince
        ? "A disabled sole enemy combatant lets the victor choose Capture (+1/-1 VP) or Eliminate (0 VP)."
        : "A disabled sole enemy combatant lets the victor choose Capture (+2/-2 VP) or Eliminate (+1/-1 VP).";
    case "item.respond":
      return "Item windows fire strictly on public triggers. Use 'Don't ask again this turn' to silence a single trigger type cleanly.";
    case "missions.rearrange":
      return "Transfer gear and ships between operatives at the same location. The Hegemony can exchange standard transports. All transfers take effect together.";
    case "missions.assign":
      return "One mission per operative, max one instance per code per environ. Check mission tooltips for bonus draw formulas.";
    case "missions.bankOrContinue":
      return "Once Diplomacy/Coup reaches Unrest (-2), bank it so subsequent Start Rebellion (R) letters count immediately!";
    case "missions.bonusOrder":
      return "Always schedule Diplomacy/Coup unlockers BEFORE Start Rebellion (R) so loyalty unlocks before R is evaluated.";
    case "rebellion.purchase":
      return "Spend Rebellion Force Points on local garrison militia. Overflow units are withheld rather than destroyed.";
    case "rebellion.attack":
      return "Immediate Rebellion Combat excludes leader column bonuses. Pass if the garrison heavily outnumbers your militia.";
    default:
      return "Review the 5-Part Odds Card and expandable ordered working before committing your decision.";
  }
}

export const GLOSSARY_SECTIONS: readonly GlossarySection[] = [
  {
    id: "turn_structure",
    title: "Turn sequence",
    summary: "Every Star System Game Turn gives the Insurgent and Hegemony one symmetric Player Turn each, followed by Interphase.",
    bullets: [
      "A. Operations: Active Healing → Movement Start (PDB repairs & reinforcements) → Movement (Detection & Fire) → Reorganize → Enemy Reaction → Environ Military Combat.",
      "B. Opposing Search: Only the non-phasing player searches detected, unaccompanied enemy operatives (plus optional all-in Military Search).",
      "C. Active Missions: Rearrange (Insurgent items / Hegemony pool transports) → Camp Sweep → Assign Missions → Ordinary Action Deck Draws → Bonus Draws → Natural Healing.",
      "Interphase: Control transitions run BEFORE instant victory checks and final VP scoring.",
    ],
  },
  {
    id: "deployment",
    title: "Deployment and first landing",
    summary: "Drag a force to a highlighted location or select a force and then its destination. You can change placements until you confirm.",
    bullets: [
      "On controlled worlds, split units and operatives across eligible locations. Each military unit uses one point of size.",
      "Without a controlled world, your operatives start in space. During the first movement segment pick one shared landing site. Each ship faces detection separately.",
      "Assign gear confirms your placements and opens the equipment board. Select an item and its new owner, or drag it directly.",
      "Later, split the team by choosing individual moves or editing the passenger list before a flight.",
    ],
  },
  {
    id: "fog_of_war",
    title: "Fog of War & Hidden Information",
    summary: "Both human players and the AI obey a strict zero-cheat information barrier.",
    bullets: [
      "Concealed mobile military units appear as uniform '?' stacks until revealed by Search, Combat, 2 S Sabotage, or 1 I Intelligence.",
      "Personal possessions remain invisible to your opponent until declared or triggered.",
      "Companions count as ship passengers during flights, never toward hiding-group size during searches.",
      "Action Deck order is strictly hidden; the deck reshuffles cleanly after each environ finishes resolving.",
    ],
  },
  {
    id: "combat_and_losses",
    title: "Combat Odds, Shields & Whole-Unit Losses",
    summary: "Every odds bar inside the Decision Drawer executes the exact pure rules engine math.",
    bullets: [
      "Military odds round in the defender's favor BEFORE leader column shifts.",
      "Whole-unit loss fulfillment removes units maximizing SP without exceeding the budget (two 3-SP units suffering 2 SP loss take ZERO losses).",
      "Operative shields & wound reduction ALWAYS apply BEFORE Firefight 2× doubling.",
      "Eliminating all military in an environ triggers an immediate Squad Attack against unaccompanied operatives.",
    ],
  },
  {
    id: "rebellion_and_control",
    title: "Diplomacy, Start Rebellion & Planet Control",
    summary: "Planet Control decouples Loyalty, Political State, Military Presence, Defense Base posture, and Actual Controller.",
    bullets: [
      "Start Rebellion (R) requires Unrest (-2) at completion, yet can be co-assigned with Diplomacy/Coup in the same environ.",
      "Loyalty is LOCKED while a planet is In Rebellion or Insurgent Controlled.",
      "A planet In Rebellion with Defense Base UP and zero Hegemony troops converts to Insurgent Controlled at Interphase.",
      "Stop Rebellion (2 R) is legal on BOTH In Rebellion and Insurgent Controlled planets.",
    ],
  },
  {
    id: "future_directions",
    title: "Future Roadmap — Province, Galactic & Variants",
    summary: "Everything you master here scales directly into the larger campaign tiers already architected in Starcell Engine.",
    bullets: [
      "Tier 2 — Province (12 systems): Inter-system hyperjumps & drift, orbital fleet interception, raking fire, carriers, regional sovereigns, star-faring dominoes, and Relocatable Hidden HQ.",
      "Tier 3 — Galactic (32 systems, 4 provinces): Scheduled taxation, upkeep/elite replacement, 14-card Strategic Assignment queues, 10 Planetary Secrets, Galactic Events, Atrocity Protocols, and Fixed vs. Relocatable HQ presets.",
      "19 Typed Rules Variants: 5 Optional Balance toggles and 14 Extended Overhaul toggles (dice-based mission resolution, unified orbital battles, graduated endgame, and more) — previewable right inside Scenario Setup!",
      "Online PvP & Hegemony Companion Campaign: Bound-seat PlayerSession architecture is PvP-ready and role-symmetric.",
    ],
  },
];

/**
 * Returns tier- and variant-aware Rules Codex sections derived from the active catalog.
 */
export function getGlossarySections(catalog?: PublicCatalog | null): readonly GlossarySection[] {
  if (!catalog) {
    return GLOSSARY_SECTIONS;
  }
  const tier = catalog.ruleset.tier;
  const isProvince = tier === "province";
  const conversionRule = formatControlConversionRule(catalog.ruleset);
  const operativeVpRule = formatOperativeVpRule(tier);

  return GLOSSARY_SECTIONS.map((section) => {
    if (section.id === "turn_structure" && isProvince) {
      return {
        ...section,
        summary:
          "Every Province Game Turn gives the Insurgent and Hegemony one Player Turn each, followed by Control Checkpoint resolution.",
        bullets: [
          "A. Reinforcements & Operations: Force Point unit purchases & Defense Base upgrades/restorations → Active Healing → Interplanetary Movement & Hyperjumps → Orbital Interception & Space Combat → HQ Transit → Surface Landings & Reactions → Environ Military Combat.",
          "B. Opposing Search: Non-phasing player conducts Military Search, Operative Search, and public HQ Sweeps.",
          "C. Active Missions: Rearrange → Start-of-Mission Repair → Camp Sweep → Assign Missions (including Orbital Rescue & Sovereign Summon) → Ordinary & Bonus Draws (or VAR-EO-04 36-row dice table) → Natural Healing.",
          "Control Checkpoint: HQ destination recheck → Control conversion → Instant victory & VP scoring → Cooldown update.",
        ],
      };
    }
    if (section.id === "combat_and_losses") {
      return {
        ...section,
        bullets: [...section.bullets, operativeVpRule],
      };
    }
    if (section.id === "rebellion_and_control") {
      return {
        ...section,
        bullets: [
          "Start Rebellion (R) requires Unrest (-2) at completion, yet can be co-assigned with Diplomacy/Coup in the same environ.",
          "Loyalty is LOCKED while a planet is In Rebellion or Insurgent Controlled.",
          conversionRule,
          "Stop Rebellion (2 R) is legal on BOTH In Rebellion and Insurgent Controlled planets.",
        ],
      };
    }
    if (section.id === "future_directions" && isProvince) {
      return {
        ...section,
        title: "Campaign Tiers & Rules Variants",
        summary:
          "You are playing Tier 2 Province. All core mechanics scale seamlessly into Tier 3 Galactic campaigns.",
        bullets: [
          "Tier 2 — Province (Active): Inter-system hyperjumps & drift, orbital fleet interception, raking fire, carriers, regional sovereigns, star-faring dominoes, and Relocatable Hidden HQ.",
          "Tier 3 — Galactic (Roadmap): 32 systems across 4 provinces with scheduled taxation, upkeep/elite replacement, Strategic Assignment queues, Planetary Secrets, Galactic Events, and Atrocity Protocols.",
          "Typed Rules Variants: Configure Optional Balance and Extended Overhaul toggles (including VAR-OB-02 control conversion and VAR-EO-04 36-row dice mission resolution) in Scenario Setup.",
        ],
      };
    }
    return section;
  });
}
