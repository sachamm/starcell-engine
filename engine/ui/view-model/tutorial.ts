import type {
  DecisionKind,
  ObservedState,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../../core/client.js";
import type { RulesTier } from "../../core/config.js";
import {
  ALTERNATE_CONTROL_CONVERSION_COPY,
  isAlternateControlConversionEnabled,
} from "./rules-glossary.js";

/**
 * Pure, fog-of-war-safe 10-chapter Star System Guided Tutorial coach.
 * Compiles strictly under `tsconfig.sim.json` (zero DOM, Preact, or Node globals).
 * Reads exclusively from public catalog metadata and the viewer's own ObservedState.
 */

export type TutorialFocusTarget = "header" | "phase-rail" | "map" | "inspect" | "action-bar" | "drawer";

export interface TutorialChapter {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly summary: string;
  readonly keyRule: string;
  readonly bulletPoints: readonly string[];
  readonly focusTarget: TutorialFocusTarget;
  readonly triggerKinds: readonly DecisionKind[];
  readonly tipByRole?: Readonly<Record<Role, string>>;
}

export const TUTORIAL_CHAPTERS: readonly TutorialChapter[] = [
  {
    id: "welcome",
    number: 1,
    title: "Welcome to the Star System",
    summary:
      "The Star System game is the complete core ruleset on one 3-planet system. Master movement, detection, search, combat, and Action Deck missions here — every mechanic carries directly into Province and Galactic campaigns.",
    keyRule: "Two distinct badges in the Phase Rail show Whose Turn it is vs. Who Decides right now.",
    bulletPoints: [
      "Click any planetary wedge or environ card to inspect control state, terrain, forces, and operatives.",
      "Hover or focus any pill, badge, icon, or stat for instant rule tooltips and tactical hints.",
      "Switch to List View anytime for full keyboard-accessible tables showing every public fact.",
    ],
    focusTarget: "phase-rail",
    triggerKinds: [],
    tipByRole: {
      insurgent:
        "Your goal is to spark unrest and Rebellions across worlds before the Turn Limit expires.",
      hegemony:
        "Your goal is to suppress unrest, sweep detected operatives, and hold VP below the target.",
    },
  },
  {
    id: "setup_forces",
    number: 2,
    title: "Deploying Starting Forces",
    summary:
      "Control starts with where you anchor your military units and operatives. Environ Size (1–3) sets how many Action Deck cards you draw during missions, and Resource Rating determines uprising strength.",
    keyRule: "Hegemony deploys first; Insurgent deploys second. A side controlling 0 planets enters from space on Turn 1.",
    bulletPoints: [
      "Click highlighted environs on the Star System map — or use the Deploy staging panel — to split units and operatives.",
      "Military stacking caps (≤ Environ Size) apply strictly to military units per side; operatives and transports have no stacking cap.",
      "Size 3 environs draw 3 ordinary Action Deck cards — huge value for diplomacy, coups, or sabotage.",
      "Unrevealed opposing mobile units appear strictly as uniform '?' concealed stacks.",
    ],
    focusTarget: "map",
    triggerKinds: ["setup.placeForces"],
    tipByRole: {
      insurgent:
        "Target worlds nearest Unrest (-2) for fast Diplomacy/Rebellion leverage, or split across two worlds to stretch enemy sweeps.",
      hegemony:
        "Anchor troops on vulnerable low-loyalty worlds and high-size urban hubs to protect your Defense Base grid.",
    },
  },
  {
    id: "setup_gear",
    number: 3,
    title: "Possessions, Companions & Transports",
    summary:
      "Operatives carry private weapons, tactical objects, and companions — plus personal transports for interplanetary insertions. Your opponent never sees your undeclared gear.",
    keyRule: "Companions count as ship passengers, NOT toward hiding-group size during searches.",
    bulletPoints: [
      "Items tagged 'Only you can see this' remain hidden until you declare or activate them.",
      "Weapons boost combat; Objects jam searches, spoof Defense Bases, or heal; Transports determine Maneuver.",
      "Only a transport's current owner with Navigation ≥ 1 may pilot it.",
    ],
    focusTarget: "drawer",
    triggerKinds: ["setup.assignPossessions"],
    tipByRole: {
      insurgent:
        "Give diplomacy gear to your top diplomat, spoof beacons to scouts crossing fortified worlds, and combat weapons to your vanguard.",
      hegemony:
        "Assign search/intel gear to your hunter officers and guard key commanders with defensive items.",
    },
  },
  {
    id: "movement_detection",
    number: 4,
    title: "Movement, Defense Bases & Detection",
    summary:
      "At Movement Start, damaged Defense Bases may repair on their faction's parity (Odd turns: Insurgent, Even turns: Hegemony). Flying to another planet triggers a Detection Check against the planet's active Defense Base.",
    keyRule: "Foot moves within the same planet NEVER roll detection and CLEAR existing detected status.",
    bulletPoints: [
      "Evasion = min(Maneuver, Pilot Nav + 1) + min(Pilot Nav, Maneuver + 1).",
      "Detection outcomes: U (Undetected), D (Detected), Dd (Detected & Damaged), E (Eliminated).",
      "Effective Level 0 bases downgrade Dd and E to ordinary D. Level 0 DOWN skips detection.",
    ],
    focusTarget: "map",
    triggerKinds: ["ops.begin_movement", "ops.move", "base.detect", "base.fire"],
    tipByRole: {
      insurgent:
        "Use high-navigation pilots or a Defense Base spoof beacon when slipping into Level 1–2 worlds.",
      hegemony:
        "Keep Defense Bases UP on contested worlds to detect incoming couriers and trigger return fire.",
    },
  },
  {
    id: "dual_lanes",
    number: 5,
    title: "Dual-Lane Stacks & Contagion",
    summary:
      "Every environ separates operatives into two distinct lanes: With Military (protected from operative search, cannot run missions) and Mission-Ready (runs missions, vulnerable if detected).",
    keyRule: "Stacking an undetected operative with a detected operative spreads Detected status (contagion).",
    bulletPoints: [
      "Inspect the right-hand panel's Dual-Lane boxes to verify who is sheltered vs. mission-ready.",
      "Military units per side cannot exceed an environ's Size cap (overflow forces immediate elimination); operatives and their transports have no stacking limit.",
      "Reorganization lets you detach leaders right before missions or shield key diplomats behind troops.",
    ],
    focusTarget: "inspect",
    triggerKinds: ["ops.reorganize", "stack.overflow", "ops.prisoners"],
    tipByRole: {
      insurgent:
        "Keep wounded diplomats tucked With Military if you cannot heal them, or move them Mission-Ready only when ready to act.",
      hegemony:
        "Check whether your hunter officers need to detach from troops to run operative searches next turn.",
    },
  },
  {
    id: "reaction_combat",
    number: 6,
    title: "Reactions, Military Combat & Whole-Unit Losses",
    summary:
      "After movement, the non-phasing player may execute a Reaction Move into an eligible environ. When opposing military units occupy the same environ, Combat resolves on the Military CRT.",
    keyRule: "Whole-unit loss rule: fulfill SP loss WITHOUT exceeding the budget — two 3-SP units taking 2 SP loss take ZERO casualties!",
    bulletPoints: [
      "Each environ tracks Reaction status: available, used, or not eligible.",
      "Odds round in the defender's favor BEFORE named leader column shifts.",
      "Wiping out all defending military triggers an immediate Squad Attack against unaccompanied operatives.",
    ],
    focusTarget: "drawer",
    triggerKinds: ["reaction.move", "combat.order", "combat.declare", "combat.nameLeader", "loss.allocate", "loss.allocateTransit"],
    tipByRole: {
      insurgent:
        "Always check the 5-Part Odds Card before attacking — unfavorable odds eat irreplaceable mobile units.",
      hegemony:
        "Assign your strongest leader to shift combat columns and pin down exposed rebel detachments.",
    },
  },
  {
    id: "search_opcombat",
    number: 7,
    title: "Opposing Search & Operative Combat",
    summary:
      "Only the non-phasing player conducts Searches during the opponent's turn. You may run a Military Search (reveals ALL friendly military in the environ) and/or an Operative Search targeting detected, unaccompanied foes.",
    keyRule: "Personal shields and wound reduction apply BEFORE Firefight 2× doubling (Table 3 − 1 = 2 × 2 = 4).",
    bulletPoints: [
      "Operative searchers become Detected automatically even if the search misses.",
      "Item response windows fire only on public triggers — always offering Pass plus turn-scoped suppression.",
      "Capture shifts the Operative CRT 2 columns left; captured operatives award double VP vs. kills!",
    ],
    focusTarget: "drawer",
    triggerKinds: ["search.declare", "search.respond", "opcombat.engage", "opcombat.posture", "opcombat.allocateWounds", "opcombat.resolveDisabled", "item.respond", "custody.assignGuard", "custody.reassignTransport"],
    tipByRole: {
      insurgent:
        "Declare defensive hiding items (such as stealth or counter-detection gear) carefully; once revealed, your opponent knows you carry them.",
      hegemony:
        "Check Search odds before committing an all-in Military Search, because revealing your concealed stack gives away its strength.",
    },
  },
  {
    id: "missions_deck",
    number: 8,
    title: "Rearranging Gear & Action Deck Missions",
    summary:
      "Insurgent Mission Phase opens with your sole atomic Rearrange window (possessions & transports). Next, assemble Mission Groups and draw ordinary Action Deck cards equal to Environ Size, then optional bonus draws.",
    keyRule: "Stopping ordinary draws early forfeits bonus draws. The Action Deck reshuffles after each environ completes.",
    bulletPoints: [
      "One mission per operative and max one instance of each mission code per environ.",
      "Action Deck cards carry random events (security drones, local populace, unique creatures) alongside mission letters.",
      "Always inspect the mission tooltip for bonus draw formulas and 1-letter vs. 2-letter outcomes.",
    ],
    focusTarget: "drawer",
    triggerKinds: ["missions.rearrange", "missions.assign", "missions.chooseEnviron", "missions.drawOrStop", "missions.chooseTarget", "camp.sweep", "reward.assign", "event.chooseForce", "event.chooseOption"],
    tipByRole: {
      insurgent:
        "Assign your strongest diplomats and saboteurs to Size 3 environs for maximum draw efficiency.",
      hegemony:
        "Run Camp Sweeps when revealed strength exceeds Environ Size + 3, and prioritize Stop Rebellion (2 R) on rebellious worlds.",
    },
  },
  {
    id: "rebellion_combo",
    number: 9,
    title: "Diplomacy, Banking & Start Rebellion",
    summary:
      "Start Rebellion (R) requires the planet to be at Unrest (-2) when completed — but you can co-assign it alongside a capable Diplomacy (D) or Coup (C) mission in the SAME environ!",
    keyRule: "Bank Diplomacy/Coup once it reaches Unrest so subsequent 'R' letters count — wasted 'R' draws are logged!",
    bulletPoints: [
      "In Bonus Order, ALWAYS schedule unlockers (D/C) BEFORE Start Rebellion (R).",
      "Popular Surge doubles uprising Force Points on the surged environ and grants 1× on others.",
      "Immediate Rebellion Combat allows no leader column bonuses.",
    ],
    focusTarget: "drawer",
    triggerKinds: ["missions.bankOrContinue", "missions.bonusOrder", "rebellion.purchase", "rebellion.attack"],
    tipByRole: {
      insurgent:
        "Read the 4-branch unlock message on the Odds Card before pushing your luck — banking 1 step early often wins the planet!",
      hegemony:
        "Stop Rebellion (2 R) is legal on BOTH 'In Rebellion' and 'Insurgent Controlled' worlds.",
    },
  },
  {
    id: "lifecycle_victory",
    number: 10,
    title: "Control Lifecycle, Healing & Beyond",
    summary:
      "Wounded operatives who perform zero active actions all turn heal completely during Natural Healing. At Game Turn Interphase, control conversions resolve before Victory VP is checked.",
    keyRule: "A planet In Rebellion with Defense Base UP and zero Hegemony troops converts to Insurgent Controlled at Interphase.",
    bulletPoints: [
      "Check the Inspect tab's 4-stage Planet Control Lifecycle and 'Heals if idle' badges every turn.",
      "Undisturbed prisoners heal automatically in Star System play.",
      "Ready for more? Preview Tier 2 Province (12 systems + Relocatable HQ) and Tier 3 Galactic (32 systems + 19 Variants) in Scenario Setup!",
    ],
    focusTarget: "inspect",
    triggerKinds: ["turn.heal", "turn.replaceTransport"],
    tipByRole: {
      insurgent:
        "Keep a close eye on the VP target in the top header — instant victories resolve before end-of-turn scoring!",
      hegemony:
        "One uncontested turn of Defense Base UP hands a rebellious planet over to the insurgency — contest every uprising!",
    },
  },
];

export interface TutorialState {
  readonly enabled: boolean;
  readonly minimized: boolean;
  readonly autoFollow: boolean;
  readonly chapterIndex: number;
  readonly visitedChapterIds: readonly string[];
  readonly completed: boolean;
  readonly lessons: readonly string[];
  readonly recapOffered: boolean;
}

export function isTutorialSupportedForTier(tier: RulesTier | undefined): boolean {
  return tier === undefined || tier === "star_system";
}

export function getTutorialChapters(
  catalog?: PublicCatalog | null,
): readonly TutorialChapter[] {
  const altConversion = isAlternateControlConversionEnabled(catalog?.ruleset);
  if (!altConversion) {
    return TUTORIAL_CHAPTERS;
  }
  return TUTORIAL_CHAPTERS.map((chapter) => {
    if (chapter.id !== "lifecycle_victory") {
      return chapter;
    }
    return {
      ...chapter,
      keyRule: `${ALTERNATE_CONTROL_CONVERSION_COPY}.`,
      tipByRole: {
        insurgent:
          chapter.tipByRole?.insurgent ??
          "Keep a close eye on the VP target in the top header — instant victories resolve before end-of-turn scoring!",
        hegemony:
          "Under VAR-OB-02, Defense Base status is ignored for control conversion — keep military units present to contest every uprising!",
      },
    };
  });
}

export function createInitialTutorialState(
  enabled: boolean,
  tier?: RulesTier,
): TutorialState {
  const effectiveEnabled = enabled && isTutorialSupportedForTier(tier);
  return {
    enabled: effectiveEnabled,
    minimized: false,
    autoFollow: true,
    chapterIndex: 0,
    visitedChapterIds: effectiveEnabled ? [TUTORIAL_CHAPTERS[0]!.id] : [],
    completed: false,
    lessons: [],
    recapOffered: false,
  };
}

export function findTutorialChapterIndexForPrompt(
  promptKind: DecisionKind | null,
): number {
  if (promptKind === null) {
    return -1;
  }
  return TUTORIAL_CHAPTERS.findIndex((ch) => ch.triggerKinds.includes(promptKind));
}

export function syncTutorialToPrompt(
  state: TutorialState,
  promptKind: DecisionKind | null,
): TutorialState {
  if (!state.enabled || promptKind === null) return state;
  const idx = findTutorialChapterIndexForPrompt(promptKind);
  if (idx < 0) return state;
  // Keep the introduction visible until the first setup decision or manual navigation.
  if (promptKind === "setup.placeForces" && state.chapterIndex === 0 && state.autoFollow) return state;
  const chapter = TUTORIAL_CHAPTERS[idx]!;
  const visited = state.visitedChapterIds.includes(chapter.id)
    ? state.visitedChapterIds
    : [...state.visitedChapterIds, chapter.id];
  return {
    ...state,
    chapterIndex: idx,
    visitedChapterIds: visited,
    autoFollow: true,
  };
}

export function stepTutorialChapter(state: TutorialState, delta: number): TutorialState {
  const nextIndex = Math.max(0, Math.min(TUTORIAL_CHAPTERS.length - 1, state.chapterIndex + delta));
  const chapter = TUTORIAL_CHAPTERS[nextIndex]!;
  const visited = state.visitedChapterIds.includes(chapter.id)
    ? state.visitedChapterIds
    : [...state.visitedChapterIds, chapter.id];
  return {
    ...state,
    chapterIndex: nextIndex,
    autoFollow: false,
    visitedChapterIds: visited,
  };
}

const practice = {
  movement: "Movement · Choose an entry site, then check the passengers before committing.",
  detection: "Detection · A D result exposes the landing party. A foot move clears detection.",
  search: "Search · A detected operative outside military protection can be targeted on the opposing search.",
  draw: "Mission draws · At a size 2 site, draw two ordinary cards. Stopping after one forfeits bonus draws.",
  bank: "Bank or Continue · At Dissent (−1), a Diplomacy success can reach Unrest (−2). Bank it so a later R can count. Continuing risks losing that opening.",
};

export function missedLessons(state: TutorialState): string[] {
  return Object.entries(practice).filter(([key]) => !state.lessons.includes(key)).map(([, text]) => text);
}

export function followTutorial(
  state: TutorialState, kind: DecisionKind | null, turn: number, gameOver: boolean,
  events: readonly { readonly kind: string }[],
): TutorialState {
  if (!state.enabled) return state;
  const lessons = new Set(state.lessons);
  if (kind === "ops.move") lessons.add("movement");
  if (kind === "base.detect" || events.some(e => e.kind === "detection.resolved")) lessons.add("detection");
  if (kind === "search.declare" || kind === "search.respond" || events.some(e => e.kind === "search.resolved")) lessons.add("search");
  if (kind === "missions.drawOrStop") lessons.add("draw");
  if (kind === "missions.bankOrContinue") lessons.add("bank");
  const updated = { ...state, lessons: [...lessons] };
  if (gameOver || (turn > 1 && !state.recapOffered && kind)) {
    return { ...stepTutorialChapter(updated, TUTORIAL_CHAPTERS.length), recapOffered: true, minimized: gameOver ? false : state.minimized };
  }
  return syncTutorialToPrompt(updated, kind);
}

/**
 * Generates a concise, fog-of-war-safe "Right Now" coach hint derived strictly from
 * the viewer's own ObservedState, active prompt kind, and PublicCatalog.
 */
export function buildLiveTutorialActionHint(
  observed: ObservedState | null,
  activePrompt: VisiblePrompt | null,
  catalog: PublicCatalog | null,
): string {
  if (observed === null || catalog === null) {
    return "Select an operation to begin your guided walkthrough.";
  }
  if (!isTutorialSupportedForTier(catalog.ruleset.tier)) {
    return "Guided tutorial is available for Star System scenarios. Use the Rules Codex and Odds Card for Province and Galactic guidance.";
  }
  if (observed.phase === "game_over") {
    return "Match complete! Review the post-match debrief and step through your role-filtered Replay Scrubber.";
  }
  if (activePrompt === null) {
    const opp =
      catalog.factions.find((f) => f.role !== observed.viewerRole)?.name ?? "Opponent";
    return `Waiting for ${opp}. Watch the Phase Rail and Event Log beats to track public outcomes.`;
  }
  const role = observed.viewerRole;
  switch (activePrompt.kind) {
    case "setup.placeForces":
      if (!observed.planets?.some((planet) => planet.actualController === role)) {
        return "Choose Assign gear to equip the team yourself, or Confirm Orbital Staging to use the suggested loadout. Pick one landing site during movement.";
      }
      return role === "insurgent"
        ? "Choose a preferred starting location on a world you control."
        : "Deploy starting garrisons on vulnerable low-loyalty worlds and key Defense Base planets.";
    case "setup.assignPossessions":
      return "Review your orders to equip your operatives privately. Only you can see undeclared items.";
    case "ops.begin_movement":
      return "Review any base repairs or choose Confirm Movement Start to proceed.";
    case "ops.move":
      return activePrompt.context["hasInTransitOperatives"] === true
        ? "Open Review orders and pick a landing site. All flights share a landing site. Check the crew and detection odds before committing."
        : "Move locally to clear detection, fly to a new planet or choose End Movement.";
    case "missions.drawOrStop":
      return "Open Review orders to draw a card. Stopping early costs all bonus draws here.";
    case "search.respond":
      return "Review the chance of being found, then declare hiding items or commit without them.";
    case "rebellion.purchase":
      return "Review this location’s force points and choose which units to deploy.";
    case "ops.reorganize":
      return "Split operatives into With Military (sheltered from search) vs. Mission-Ready (eligible to draw mission cards).";
    case "search.declare":
      return "Declare a Military Search (reveals ALL friendly military here) or Operative Search (auto-detects searcher), or Skip.";
    case "missions.rearrange":
      return role === "insurgent"
        ? "This is your only window this turn to rearrange possessions and transports between co-located operatives."
        : "Reassign co-located standard pool transports if desired, excluding exclusive officer transports.";
    case "missions.assign":
      return role === "insurgent"
        ? "Try Diplomacy on a world near Unrest, then add an uprising group if eligible."
        : "Pair operatives with missions. Look for Stop Rebellion on threatened worlds.";
    case "missions.bankOrContinue":
      return "Read the Odds Card's yellow/green unlock message: bank Diplomacy/Coup once it hits Unrest (-2) so 'R' counts!";
    case "missions.bonusOrder":
      return "Keep Diplomacy/Coup BEFORE Start Rebellion (R) so loyalty unlocks before 'R' cards are evaluated.";
    default:
      return "Review your order and expand How it works to check any available forecast before committing.";
  }
}
