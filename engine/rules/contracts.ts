import type { GameAction } from "../core/actions.js";
import type { CampaignPack } from "../core/campaign.js";
import type { ResolvedRuleset } from "../core/config.js";
import type { DecisionKind, VisiblePrompt } from "../core/decisions.js";
import type { ResolutionFrame, ResolutionFrameKind, StepResult } from "../core/frames.js";
import type { ObservedState, PublicCatalog } from "../core/client.js";
import type { GameState } from "../core/state.js";
import type { IntentKernel, IntentValidation, LegalActionSet } from "./legal/types.js";

export type { IntentKernel, IntentValidation, LegalActionSet };

export interface RuleContext {
  readonly ruleset: ResolvedRuleset;
  readonly campaign: CampaignPack;
}

export type FrameHandler<K extends ResolutionFrameKind = ResolutionFrameKind> = (
  state: GameState,
  frame: Extract<ResolutionFrame, { readonly kind: K }>,
  context: RuleContext,
  input?: GameAction,
) => { readonly state: GameState; readonly step: StepResult };

export type HandlerMap = {
  readonly [K in ResolutionFrameKind]: FrameHandler<K>;
};

export type HandlerRegistry = Readonly<HandlerMap>;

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

/**
 * Dependency-neutral domain module contract implemented independently by WS-3A and WS-3B.
 */
export interface DomainModule {
  readonly id: string;
  readonly handlers: Partial<HandlerMap>;
  readonly profiles: Partial<ProfileProviders>;
  readonly modifiers: readonly ModifierProvider[];
  readonly intentValidators: IntentValidatorMap;
}

/**
 * Immutable composed rules kernel returned by `composeRulesKernel`.
 */
export interface RulesKernel {
  readonly context: RuleContext;
  readonly handlers: HandlerRegistry;
  readonly profiles: Readonly<ProfileProviders>;
  readonly modifiers: ModifierRegistry;
  readonly intents: IntentKernel;
}
