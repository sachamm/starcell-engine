import type {
  GameAction,
  ObservedState,
  PublicCatalog,
  VisiblePrompt,
} from "../../core/client.js";

export interface DecisionOptionEntry {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface DecisionOptions {
  readonly step: string;
  readonly canCommit: boolean;
  readonly commitDisabledReason?: string;
  readonly options: readonly DecisionOptionEntry[];
}

export interface ActionBuilder {
  readonly kind: GameAction["kind"];
  describe(draft: Readonly<Record<string, unknown>>): DecisionOptions;
  build(draft: Readonly<Record<string, unknown>>): GameAction | null;
}

export type LegalActionSet =
  | {
      readonly mode: "enumerated";
      readonly actions: readonly GameAction[];
    }
  | {
      readonly mode: "composed";
      readonly builder: ActionBuilder;
    };

export type IntentValidation =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

export interface IntentKernel {
  legalFor(view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog): LegalActionSet;
  validateIntent(
    view: ObservedState,
    prompt: VisiblePrompt,
    action: GameAction,
    catalog: PublicCatalog,
  ): IntentValidation;
}
