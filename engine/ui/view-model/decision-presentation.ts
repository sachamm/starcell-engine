import type { DecisionKind } from "../../core/client.js";
import { ALL_DECISION_KINDS } from "../../core/decisions.js";
import type { PreviewKind } from "../../rules/queries/types.js";

/**
 * Total exhaustive decision presentation matrix for Phase 1 Star System UI (v5 §5.3).
 * Zero hotseat fields, zero annex choreography — strictly bound to SeatClient<R>.
 */

export type DecisionSurface = "map" | "slideover" | "inspect" | "bar";
export type DecisionSlice = "U1" | "U2" | "U3" | "U4" | "U5";

export interface DecisionPresentation {
  readonly surface: DecisionSurface;
  readonly inlineItemPanel: boolean;
  readonly previews: readonly PreviewKind[];
  readonly passLabel: string | null;
  readonly consequenceKeys: readonly string[];
  readonly fixtureId: string;
  readonly slice: DecisionSlice;
}

export interface DecisionCopy {
  readonly title: string;
  readonly commitLabel: string;
  readonly description: string;
}

export const DECISION_PRESENTATION = {
  "setup.placeForces": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["explainPlanetControl"],
    passLabel: null,
    consequenceKeys: ["deployment_stacking", "starting_control"],
    fixtureId: "fixture_setup_placeForces",
    slice: "U1",
  },
  "setup.assignPossessions": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["explainPlanetControl"],
    passLabel: null,
    consequenceKeys: ["possession_ownership", "transport_capacity"],
    fixtureId: "fixture_setup_assignPossessions",
    slice: "U1",
  },
  "turn.heal": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["explainHealing", "previewItemUse"],
    passLabel: "Skip Active Healing",
    consequenceKeys: ["stack_wound_clear", "item_breakdown_risk"],
    fixtureId: "fixture_turn_heal",
    slice: "U2",
  },
  "ops.begin_movement": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["previewControlChange"],
    passLabel: "Confirm Movement Start",
    consequenceKeys: ["pdb_repair_parity", "reinforcement_placement", "voluntary_pdb_reduction"],
    fixtureId: "fixture_ops_begin_movement",
    slice: "U2",
  },
  "ops.prisoners": {
    surface: "inspect",
    inlineItemPanel: false,
    previews: ["explainMissionEligibility"],
    passLabel: "Keep Current Guards",
    consequenceKeys: ["prisoner_custody", "guard_mission_lock"],
    fixtureId: "fixture_ops_prisoners",
    slice: "U2",
  },
  "ops.move": {
    surface: "map",
    inlineItemPanel: true,
    previews: ["previewDetectionOdds", "previewDefenseFire", "previewExposure", "previewItemUse"],
    passLabel: "End Movement",
    consequenceKeys: ["detection_check", "defense_fire", "contagion_exposure", "acted_healing_cancel"],
    fixtureId: "fixture_ops_move",
    slice: "U2",
  },
  "ops.reorganize": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["previewReorganization"],
    passLabel: "Confirm Stacks",
    consequenceKeys: ["dual_lane_split", "stacking_limit", "mission_stack_contagion"],
    fixtureId: "fixture_ops_reorganize",
    slice: "U2",
  },
  "stack.overflow": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewLossAllocation"],
    passLabel: null,
    consequenceKeys: ["mandatory_overflow_elimination"],
    fixtureId: "fixture_stack_overflow",
    slice: "U2",
  },
  "loss.allocateTransit": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewLossAllocation"],
    passLabel: null,
    consequenceKeys: ["transit_military_loss", "escort_destruction_rule"],
    fixtureId: "fixture_loss_allocateTransit",
    slice: "U2",
  },
  "loss.allocate": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewLossAllocation"],
    passLabel: null,
    consequenceKeys: ["simultaneous_loss_allocation", "squad_interrupt_risk"],
    fixtureId: "fixture_loss_allocate",
    slice: "U3",
  },
  "reaction.move": {
    surface: "map",
    inlineItemPanel: true,
    previews: ["previewDetectionOdds", "previewExposure", "previewItemUse"],
    passLabel: "Pass Reaction",
    consequenceKeys: ["reaction_consumed", "intra_planet_detection", "surface_foot_clear"],
    fixtureId: "fixture_reaction_move",
    slice: "U2",
  },
  "base.detect": {
    surface: "bar",
    inlineItemPanel: false,
    previews: ["previewDetectionOdds"],
    passLabel: "Decline Detection",
    consequenceKeys: ["detection_roll", "decline_departure_clear"],
    fixtureId: "fixture_base_detect",
    slice: "U2",
  },
  "base.fire": {
    surface: "bar",
    inlineItemPanel: false,
    previews: ["previewDefenseFire"],
    passLabel: "Hold Fire",
    consequenceKeys: ["two_way_base_fire", "base_damage_risk"],
    fixtureId: "fixture_base_fire",
    slice: "U2",
  },
  "combat.order": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["previewMilitaryCombat"],
    passLabel: null,
    consequenceKeys: ["combat_resolution_sequence"],
    fixtureId: "fixture_combat_order",
    slice: "U3",
  },
  "combat.declare": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewMilitaryCombat", "previewItemUse"],
    passLabel: "Decline Attack",
    consequenceKeys: ["attacker_declaration", "all_units_participate"],
    fixtureId: "fixture_combat_declare",
    slice: "U3",
  },
  "combat.nameLeader": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewMilitaryCombat", "previewItemUse"],
    passLabel: "No Leader",
    consequenceKeys: ["leader_column_shift", "mission_stack_transfer"],
    fixtureId: "fixture_combat_nameLeader",
    slice: "U3",
  },
  "search.declare": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewSearchOdds", "previewItemUse"],
    passLabel: "Skip Search",
    consequenceKeys: ["sequential_search_order", "searcher_becomes_detected", "military_reveal"],
    fixtureId: "fixture_search_declare",
    slice: "U3",
  },
  "search.respond": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewSearchOdds", "previewItemUse"],
    passLabel: "Commit Hiding Response",
    consequenceKeys: ["hiding_item_disclosure", "personal_item_visibility"],
    fixtureId: "fixture_search_respond",
    slice: "U3",
  },
  "opcombat.engage": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewOperativeCombatRound", "previewItemUse"],
    passLabel: "Forfeit Engagement",
    consequenceKeys: ["locked_weapon_mode", "capture_column_shift"],
    fixtureId: "fixture_opcombat_engage",
    slice: "U3",
  },
  "opcombat.posture": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewOperativeCombatRound", "previewBreakOff", "previewItemUse"],
    passLabel: null,
    consequenceKeys: ["active_inactive_lanes", "break_off_penalty", "ordered_shield_math"],
    fixtureId: "fixture_opcombat_posture",
    slice: "U3",
  },
  "opcombat.allocateWounds": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewLossAllocation", "previewItemUse"],
    passLabel: null,
    consequenceKeys: ["wound_elimination", "capture_candidate_order"],
    fixtureId: "fixture_opcombat_allocateWounds",
    slice: "U3",
  },
  "opcombat.resolveDisabled": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewOperativeCombatRound"],
    passLabel: null,
    consequenceKeys: ["disabled_sole_combatant_outcome"],
    fixtureId: "fixture_opcombat_resolveDisabled",
    slice: "U3",
  },
  "item.respond": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewItemUse"],
    passLabel: "Pass Item Window",
    consequenceKeys: ["public_predicate_window", "explicit_suppress_toggle"],
    fixtureId: "fixture_item_respond",
    slice: "U3",
  },
  "custody.assignGuard": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["explainMissionEligibility"],
    passLabel: null,
    consequenceKeys: ["guard_assignment", "release_if_unguarded"],
    fixtureId: "fixture_custody_assignGuard",
    slice: "U3",
  },
  "custody.reassignTransport": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["explainMissionEligibility"],
    passLabel: null,
    consequenceKeys: ["transport_ownership_transfer", "deck_return_if_unclaimed"],
    fixtureId: "fixture_custody_reassignTransport",
    slice: "U3",
  },
  "missions.rearrange": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewMissionSummary", "explainMissionEligibility", "previewItemUse"],
    passLabel: "Keep Possessions",
    consequenceKeys: ["only_rearrange_window", "transport_reassignment"],
    fixtureId: "fixture_missions_rearrange",
    slice: "U4",
  },
  "missions.assign": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewMissionSummary", "explainMissionEligibility", "previewItemUse"],
    passLabel: "Skip Mission Assignment",
    consequenceKeys: ["mission_group_formation", "rebellion_unlock_prerequisite", "bonus_draw_preview"],
    fixtureId: "fixture_missions_assign",
    slice: "U4",
  },
  "reward.assign": {
    surface: "slideover",
    inlineItemPanel: true,
    previews: ["previewMissionSummary", "explainMissionEligibility", "previewItemUse"],
    passLabel: null,
    consequenceKeys: ["scavenged_possession_assignment"],
    fixtureId: "fixture_reward_assign",
    slice: "U4",
  },
  "camp.sweep": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewControlChange"],
    passLabel: "Skip Camp Sweep",
    consequenceKeys: ["military_reveal_sweep", "camp_removal_threshold"],
    fixtureId: "fixture_camp_sweep",
    slice: "U4",
  },
  "event.chooseForce": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewOperativeCombatRound"],
    passLabel: null,
    consequenceKeys: ["auto_found_force_selection"],
    fixtureId: "fixture_event_chooseForce",
    slice: "U4",
  },
  "event.chooseOption": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewControlChange"],
    passLabel: null,
    consequenceKeys: ["action_event_branch_outcome"],
    fixtureId: "fixture_event_chooseOption",
    slice: "U4",
  },
  "missions.chooseEnviron": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["previewMissionSummary"],
    passLabel: null,
    consequenceKeys: ["environ_mission_order"],
    fixtureId: "fixture_missions_chooseEnviron",
    slice: "U4",
  },
  "missions.drawOrStop": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewContinueMission", "previewMissionSummary"],
    passLabel: "Stop Drawing (Forfeit Bonus Draws)",
    consequenceKeys: ["action_card_draw", "early_stop_forfeits_c3"],
    fixtureId: "fixture_missions_drawOrStop",
    slice: "U4",
  },
  "missions.bankOrContinue": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewContinueMission", "previewMissionSummary"],
    passLabel: "Continue Drawing (Push Your Luck)",
    consequenceKeys: ["bank_loyalty_unlock", "defer_abort_risk"],
    fixtureId: "fixture_missions_bankOrContinue",
    slice: "U4",
  },
  "missions.bonusOrder": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewContinueMission", "previewMissionSummary"],
    passLabel: null,
    consequenceKeys: ["bonus_draw_order", "unlocker_before_rebellion_warning"],
    fixtureId: "fixture_missions_bonusOrder",
    slice: "U4",
  },
  "missions.chooseTarget": {
    surface: "slideover",
    inlineItemPanel: false,
    previews: ["previewMissionSummary"],
    passLabel: null,
    consequenceKeys: ["mission_target_selection"],
    fixtureId: "fixture_missions_chooseTarget",
    slice: "U4",
  },
  "rebellion.purchase": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["previewRebellion"],
    passLabel: null,
    consequenceKeys: ["rebellion_fp_spawn", "withhold_overflow_units"],
    fixtureId: "fixture_rebellion_purchase",
    slice: "U4",
  },
  "rebellion.attack": {
    surface: "map",
    inlineItemPanel: false,
    previews: ["previewRebellion", "previewMilitaryCombat"],
    passLabel: "Skip Rebellion Combat",
    consequenceKeys: ["immediate_rebellion_combat", "no_leader_column_bonus"],
    fixtureId: "fixture_rebellion_attack",
    slice: "U4",
  },
  "turn.replaceTransport": {
    surface: "bar",
    inlineItemPanel: false,
    previews: ["previewDetectionOdds"],
    passLabel: "Decline Replacement",
    consequenceKeys: ["elite_officer_transport_replacement"],
    fixtureId: "fixture_turn_replaceTransport",
    slice: "U5",
  },
} as const satisfies Record<DecisionKind, DecisionPresentation>;

export const DECISION_COPY: Readonly<Record<DecisionKind, DecisionCopy>> = {
  "setup.placeForces": {
    title: "Place Starting Forces",
    commitLabel: "Commit Force Placement",
    description: "Deploy starting military units and operatives onto eligible planetary environs.",
  },
  "setup.assignPossessions": {
    title: "Assign Starting Possessions",
    commitLabel: "Confirm Possession Assignment",
    description: "Distribute initial equipment and transports to your starting operatives.",
  },
  "turn.heal": {
    title: "Start-of-Turn Active Healing",
    commitLabel: "Apply Active Healing",
    description: "Use a Medic operative or declare a Field Medikit to clear wounds in the same stack.",
  },
  "ops.begin_movement": {
    title: "Movement Segment Start",
    commitLabel: "Commit Base & Reinforcements",
    description: "Optionally repair 1 eligible defense base, lower a base level, and place reinforcements.",
  },
  "ops.prisoners": {
    title: "Reassign Prisoner Guards",
    commitLabel: "Confirm Prisoner Custody",
    description: "Transfer guarded prisoners among co-located friendly operatives or military units.",
  },
  "ops.move": {
    title: "Move Units & Operatives",
    commitLabel: "Commit Move Order",
    description: "Move each military unit, operative, or transport at most once within the star system.",
  },
  "ops.reorganize": {
    title: "End-of-Movement Reorganization",
    commitLabel: "Confirm Environ Stacks",
    description: "Assign operatives between With Military and Mission-Ready lanes and check stacking limits.",
  },
  "stack.overflow": {
    title: "Resolve Stacking Overflow",
    commitLabel: "Eliminate Excess Units",
    description: "Remove excess military units until the environ meets its stacking capacity.",
  },
  "loss.allocateTransit": {
    title: "Allocate Transit Defense Fire Losses",
    commitLabel: "Apply Transit Losses",
    description: "Select moving military units whose combined strength best fulfills the rolled loss without exceeding it.",
  },
  "loss.allocate": {
    title: "Allocate Military Combat Losses",
    commitLabel: "Submit Loss Allocation",
    description: "Privately select military units to absorb your rolled combat losses simultaneously.",
  },
  "reaction.move": {
    title: "Enemy Reaction Movement",
    commitLabel: "Execute Reaction Move",
    description: "Move 1 eligible unit, unit + leader, or solo operative into an eligible environ on the same planet.",
  },
  "base.detect": {
    title: "Planetary Defense Detection",
    commitLabel: "Run Detection Check",
    description: "Attempt to detect the moving enemy transport with your active planetary defense base.",
  },
  "base.fire": {
    title: "Defense Base Two-Way Fire",
    commitLabel: "Fire Planetary Defenses",
    description: "Fire upon moving enemy military units; return fire may flip or degrade your defense base.",
  },
  "combat.order": {
    title: "Choose Military Combat Order",
    commitLabel: "Resolve Selected Environ Next",
    description: "Select which contested environ resolves military combat next.",
  },
  "combat.declare": {
    title: "Declare Military Attack",
    commitLabel: "Declare Attack",
    description: "Choose whether to attack in this environ. All military units of both sides must participate.",
  },
  "combat.nameLeader": {
    title: "Name Military Combat Leader",
    commitLabel: "Confirm Combat Leader",
    description: "Optionally name 1 operative with Leadership >= 1; mission-stack leaders transfer to With Military.",
  },
  "search.declare": {
    title: "Declare Environ Search",
    commitLabel: "Launch Search",
    description: "Choose military or operative search order against detected Mission-Ready enemy operatives.",
  },
  "search.respond": {
    title: "Hiding Search Response",
    commitLabel: "Commit Hiding Declaration",
    description: "Declare hiding or intelligence possessions before the search die is rolled.",
  },
  "opcombat.engage": {
    title: "Engage Operative Combat",
    commitLabel: "Engage in Combat",
    description: "Select weapon mode (Hand-to-Hand or Firefight) and objective (Kill or Capture), locked for the combat.",
  },
  "opcombat.posture": {
    title: "Set Operative Combat Posture",
    commitLabel: "Commit Combat Posture",
    description: "Designate Active vs Inactive operatives, break-off attempt, and any declared combat items.",
  },
  "opcombat.allocateWounds": {
    title: "Allocate Operative Wounds",
    commitLabel: "Apply Wound Allocation",
    description: "Distribute rolled wounds across your Active combatants before capture selection.",
  },
  "opcombat.resolveDisabled": {
    title: "Resolve Disabled Sole Combatant",
    commitLabel: "Confirm Disabled Outcome",
    description: "Choose whether to capture or eliminate the disabled sole opposing operative.",
  },
  "item.respond": {
    title: "Item Response Window",
    commitLabel: "Declare Selected Item",
    description: "Public-predicate window: declare an eligible item, pass, or opt out of this trigger for the rest of the turn.",
  },
  "custody.assignGuard": {
    title: "Assign Prisoner Guard",
    commitLabel: "Assign Guard",
    description: "Designate a co-located friendly unit or operative to guard the newly captured prisoner.",
  },
  "custody.reassignTransport": {
    title: "Reassign Unowned Transport",
    commitLabel: "Reassign Transport",
    description: "Transfer the unclaimed transport to a co-located friendly operative or return it to the deck.",
  },
  "missions.rearrange": {
    title: "Rearrange Possessions & Transports",
    commitLabel: "Commit Rearrangement",
    description: "Reassign possessions and standard transports among co-located friendly operatives.",
  },
  "missions.assign": {
    title: "Assign Mission Groups",
    commitLabel: "Commit Mission Assignments",
    description: "Form Mission Groups from eligible Mission-Ready operatives and pre-declare bonus-draw items.",
  },
  "reward.assign": {
    title: "Assign Mission Reward",
    commitLabel: "Assign Possession Reward",
    description: "Assign the newly acquired possession card to an operative in the completing Mission Group.",
  },
  "camp.sweep": {
    title: "Sweep Insurgent Camp",
    commitLabel: "Reveal Military for Sweep",
    description: "Reveal military units to remove an Insurgent Camp if revealed strength meets Environ Size + 3.",
  },
  "event.chooseForce": {
    title: "Choose Auto-Found Force",
    commitLabel: "Commit Intercepting Force",
    description: "Select whether enemy operatives or an enemy squad engages the auto-found Mission Group.",
  },
  "event.chooseOption": {
    title: "Resolve Action Event Option",
    commitLabel: "Commit Event Choice",
    description: "Choose one feasible resolution branch for the triggered Action Event.",
  },
  "missions.chooseEnviron": {
    title: "Choose Next Mission Environ",
    commitLabel: "Resolve Selected Environ",
    description: "Select which environ executes its Mission Action and Bonus Draw sequence next.",
  },
  "missions.drawOrStop": {
    title: "Draw Next Action Card",
    commitLabel: "Draw Action Card",
    description: "Draw the next Action Card or stop early (stopping early forfeits C3 Bonus Draws).",
  },
  "missions.bankOrContinue": {
    title: "Bank Completed Letters or Continue",
    commitLabel: "Bank Mission Now",
    description: "Apply your accumulated mission letters immediately or continue drawing for a higher tier.",
  },
  "missions.bonusOrder": {
    title: "Order C3 Bonus Draws",
    commitLabel: "Confirm Bonus Draw Order",
    description: "Order surviving Mission Groups for Bonus Draws. Keep Diplomacy/Coup unlockers before Start Rebellion.",
  },
  "missions.chooseTarget": {
    title: "Choose Mission Target",
    commitLabel: "Confirm Target",
    description: "Select the eligible unit, base, operative, or prisoner targeted by the completed mission.",
  },
  "rebellion.purchase": {
    title: "Spawn Rebellion Forces",
    commitLabel: "Deploy Rebellion Forces",
    description: "Spend Environ Resource Force Points to deploy Insurgent units (overflow units are withheld).",
  },
  "rebellion.attack": {
    title: "Immediate Rebellion Combat",
    commitLabel: "Launch Rebellion Attack",
    description: "Attack Hegemony military in environs where rebellion units were newly placed (+1 col if no leader).",
  },
  "turn.replaceTransport": {
    title: "Replace Elite Officer Transport",
    commitLabel: "Assign Replacement Transport",
    description: "Issue a standard Hegemony transport to an eligible Elite Officer on a Hegemony-controlled planet.",
  },
};

export function getDecisionPresentation(kind: DecisionKind): DecisionPresentation {
  return DECISION_PRESENTATION[kind];
}

export function getDecisionCopy(kind: DecisionKind): DecisionCopy {
  return DECISION_COPY[kind];
}

export function listDecisionPresentationsBySlice(slice: DecisionSlice): readonly DecisionKind[] {
  return ALL_DECISION_KINDS.filter((kind) => DECISION_PRESENTATION[kind].slice === slice);
}
