import type { GameAction } from "../core/actions.js";
import type { CampaignPack } from "../core/campaign.js";
import type { ObservedState, PublicCatalog } from "../core/client.js";
import type { ResolvedRuleset, RulesTier } from "../core/config.js";
import type { DecisionKind, VisiblePrompt } from "../core/decisions.js";
import type { FrameResult, ResolutionFrame, ResolutionFrameKind, StepResult, Tier1FrameKind, Tier2FrameKind } from "../core/frames.js";
import type { Role } from "../core/ids.js";
import type { GameState } from "../core/state.js";
import type { IntentKernel, IntentValidation, LegalActionSet } from "./legal/types.js";
import type { RulesQuerySet } from "./queries/types.js";

export type { IntentKernel, IntentValidation, LegalActionSet };

export interface RuleContext {
  readonly ruleset: ResolvedRuleset;
  readonly campaign: CampaignPack;
}

export type FrameStepInput =
  | { readonly kind: "enter" }
  | { readonly kind: "action"; readonly role: Role; readonly action: GameAction }
  | { readonly kind: "simultaneous"; readonly actions: Readonly<Record<Role, GameAction>> }
  | { readonly kind: "child_complete"; readonly result: FrameResult };

export interface HandlerServices {
  readonly context: RuleContext;
  readonly profiles: Readonly<ProfileProviders>;
  readonly modifiers: ModifierRegistry;
}

export type FrameHandler<K extends ResolutionFrameKind = ResolutionFrameKind> = (
  state: GameState,
  frame: Extract<ResolutionFrame, { readonly kind: K }>,
  services: HandlerServices,
  input: FrameStepInput,
) => { readonly state: GameState; readonly step: StepResult };

export type HandlerMap = {
  readonly [K in ResolutionFrameKind]: FrameHandler<K>;
};

export interface RulesCompositionOptions {
  readonly tier?: RulesTier;
}

export type HandlerRegistry = Pick<HandlerMap, Tier1FrameKind> & Partial<Pick<HandlerMap, Tier2FrameKind>>;

export type ProfileProviderFn = (
  state: GameState,
  params: Readonly<Record<string, unknown>>,
  context: RuleContext,
) => Readonly<Record<string, unknown>>;

export interface ProfileProviders {
  readonly movement?: ProfileProviderFn;
  readonly detection?: ProfileProviderFn;
  readonly defenseFire?: ProfileProviderFn;
  readonly military?: ProfileProviderFn;
  readonly politics?: ProfileProviderFn;
  readonly search?: ProfileProviderFn;
  readonly operativeCombat?: ProfileProviderFn;
  readonly missions?: ProfileProviderFn;
}

export type RulesQueryFactory = (profiles: Readonly<ProfileProviders>) => RulesQuerySet;

export type ModifierHookPoint =
  | "detection"
  | "defense_fire"
  | "military_combat"
  | "search"
  | "operative_combat"
  | "mission_bonus"
  | "loyalty_shift";

export interface ModifierProvider {
  readonly id: string;
  readonly hook: ModifierHookPoint;
  readonly priority: number;
  evaluate(
    state: GameState,
    params: Readonly<Record<string, unknown>>,
    context: RuleContext,
  ): Readonly<Record<string, unknown>>;
}

export interface ModifierRegistry {
  forHook(hook: ModifierHookPoint): readonly ModifierProvider[];
  readonly all: readonly ModifierProvider[];
}

export type IntentValidator = (
  view: ObservedState,
  prompt: VisiblePrompt,
  action: GameAction,
  catalog: PublicCatalog,
) => IntentValidation;

export type IntentValidatorMap = Partial<Record<DecisionKind, IntentValidator>>;

export interface PhaseDriver {
  advance(
    state: GameState,
    services: HandlerServices,
    input?: FrameStepInput,
  ): { readonly state: GameState; readonly step: StepResult };
}

/**
 * Dependency-neutral domain module contract implemented independently by WS-3A and WS-3B.
 */
export interface DomainModule {
  readonly id: string;
  readonly handlers: Partial<HandlerMap>;
  readonly profiles: Partial<ProfileProviders>;
  readonly modifiers: readonly ModifierProvider[];
  readonly intentValidators: IntentValidatorMap;
  readonly phaseDriver?: PhaseDriver;
}

/**
 * Immutable composed rules kernel returned by `composeRulesKernel`.
 */
export interface RulesKernel {
  readonly evaluateProvinceVictory?: (state: GameState) => {
    readonly insurgentVp: number;
    readonly vpThreshold: number;
    readonly terminalCapturedCountsByRole?: Readonly<Record<Role, number>>;
    readonly terminalScoreContributions?: Readonly<Record<string, number>>;
  } | null;
  readonly context: RuleContext;
  readonly handlers: HandlerRegistry;
  readonly profiles: Readonly<ProfileProviders>;
  readonly modifiers: ModifierRegistry;
  readonly intents: IntentKernel;
  readonly phaseDriver: PhaseDriver;
}
