import type { StatKey } from "../../core/campaign.js";
import type { Effect } from "../../core/campaign.js";
import type { DomainEvent } from "../../core/events.js";
import type { ResolutionFrame } from "../../core/frames.js";
import type {
  ActualController,
  CombatMode,
  EntityId,
  EnvironId,
  MissionCode,
  OperativeId,
  PlanetId,
  PossessionId,
  Role,
  TransportId,
  UnitId,
} from "../../core/ids.js";
import type { GameState } from "../../core/state.js";
import type { RuleContext } from "../contracts.js";

export interface EffectChoices {
  readonly chosenOptionId?: string;
  readonly chosenUnitIds?: readonly UnitId[];
  readonly chosenOperativeIds?: readonly OperativeId[];
  readonly chosenPossessionIds?: readonly PossessionId[];
  readonly chosenStat?: StatKey;
  readonly chosenTransportId?: TransportId;
  readonly chosenTargetOperativeId?: OperativeId;
  readonly chosenSubvertOptionIndex?: number;
}

export interface EffectEvalContext {
  readonly ruleContext: RuleContext;
  readonly actorRole: Role;
  readonly actorKind?: "operative_group" | "camp";
  readonly environId?: EnvironId;
  readonly planetId?: PlanetId;
  readonly groupId?: EntityId;
  readonly memberIds?: readonly OperativeId[];
  readonly coAssignedCodesInEnviron?: readonly MissionCode[];
  readonly actorOperativeId?: OperativeId;
  readonly missionCode?: MissionCode;
  readonly designatedTargetId?: OperativeId;
  readonly sourceId?: EntityId;
  readonly boundBaseController?: ActualController;
  readonly combatSide?: "attacker" | "defender";
  readonly combatMode?: CombatMode;
  readonly searcherKind?: "military" | "operative";
  readonly eventTags?: readonly string[];
  readonly choices?: EffectChoices;
  readonly deferPlayerChoices?: boolean;
  readonly deferInterrupts?: boolean;
}

export type EffectSideEffect =
  | { readonly kind: "effective_pdb_delta"; readonly planetId: PlanetId; readonly delta: number }
  | { readonly kind: "bonus_draws_delta"; readonly groupId: EntityId | null; readonly delta: number }
  | { readonly kind: "absorb_wounds"; readonly count: number; readonly sourceId: EntityId | null }
  | {
      readonly kind: "trigger_search";
      readonly environId: EnvironId;
      readonly onlyUnsearchedGroup: boolean;
      readonly allowTwoSearches: boolean;
    }
  | {
      readonly kind: "found_attack";
      readonly environId: EnvironId;
      readonly groupId: EntityId | null;
      readonly attackers: "squad" | "operatives" | "non_phasing_choice";
    }
  | {
      readonly kind: "trigger_creature_encounter";
      readonly environId: EnvironId;
      readonly groupId: EntityId | null;
      readonly fallbackDroneCount: 0 | 1 | 2;
      readonly fallbackRequiresOpponentControl: boolean;
    }
  | {
      readonly kind: "trigger_residents_encounter";
      readonly environId: EnvironId;
      readonly groupId: EntityId | null;
      readonly ignoreIfInsurgentOnRebelliousPlanet: boolean;
    }
  | {
      readonly kind: "negate_mission";
      readonly environId: EnvironId;
      readonly codes: readonly MissionCode[];
    }
  | {
      readonly kind: "ignore_event";
      readonly eventTags: readonly string[];
      readonly uses: "first" | "all";
      readonly consumed: boolean;
    }
  | {
      readonly kind: "scale_stat";
      readonly target: "hostile_residents_combat";
      readonly numerator: number;
      readonly denominator: number;
      readonly rounding: "down" | "up";
    }
  | {
      readonly kind: "choose_option_prompt";
      readonly chooserRole: Role;
      readonly options: readonly string[];
    }
  | {
      readonly kind: "reward_assign_prompt";
      readonly chooserRole: Role;
      readonly possessionId: PossessionId;
      readonly eligibleOperativeIds: readonly OperativeId[];
    }
  | {
      readonly kind: "choose_target_prompt";
      readonly chooserRole: Role;
      readonly targetKind: "unit" | "operative" | "prisoner";
      readonly eligibleTargetIds: readonly EntityId[];
      readonly requiredCount?: number;
      readonly subvertOptions?: readonly { readonly count: number; readonly unitIds: readonly UnitId[] }[];
      readonly revealScopeId?: EntityId;
    }
  | {
      readonly kind: "override_rule_flag";
      readonly flag:
        | "ignore_pilot_nav_maneuver_cap"
        | "immune_to_mental_creatures"
        | "negate_creature_surprise";
    }
  | {
      readonly kind: "disabled_sole_combatant";
      readonly targetOperativeId: OperativeId;
    }
  | {
      readonly kind: "rebellion_started";
      readonly planetId: PlanetId;
    }
  | {
      readonly kind: "pending_choice_needed";
      readonly effectKind: string;
      readonly chooserRole: Role;
      readonly options: readonly string[];
    }
  | {
      readonly kind: "summon_sovereign";
      readonly planetId: PlanetId;
      readonly sovereignId: EntityId | null;
      readonly activated: boolean;
      readonly triggersRebellion: false;
    }
  | {
      readonly kind: "adjust_resource";
      readonly role: Role;
      readonly currency: "force_points" | "resources";
      readonly delta: number;
      readonly before: number;
      readonly after: number;
      readonly cap: number;
    };

export interface EffectExecutionResult {
  readonly state: GameState;
  readonly sideEffects: readonly EffectSideEffect[];
  readonly pendingFrames: readonly ResolutionFrame[];
  readonly events: readonly DomainEvent[];
  readonly remainingEffects?: readonly Effect[];
  readonly boundBaseController?: ActualController;
}
