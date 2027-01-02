import { compareOrdinal } from "../core/canonical.js";
import { ALL_FRAME_KINDS, TIER1_FRAME_KINDS, type ResolutionFrameKind } from "../core/frames.js";
import type {
  DomainModule,
  HandlerMap,
  HandlerRegistry,
  IntentKernel,
  IntentValidatorMap,
  ModifierHookPoint,
  ModifierProvider,
  ModifierRegistry,
  PhaseDriver,
  ProfileProviders,
  RuleContext,
  RulesCompositionOptions,
  RulesKernel,
} from "./contracts.js";

export class RulesCompositionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RulesCompositionError";
  }
}

/**
 * Composition root combining independent DomainModules (e.g., WS-3A and WS-3B),
 * validating exhaustive registration of every frame required by the selected tier, rejecting
 * duplicate handlers/profiles/modifiers, sorting modifier providers deterministically,
 * and returning an immutable RulesKernel.
 */
export function composeRulesKernel(
  modules: readonly DomainModule[],
  context: RuleContext,
  baseIntents: IntentKernel,
  { tier = "star_system" }: RulesCompositionOptions = {},
): RulesKernel {
  const handlers: Partial<Record<ResolutionFrameKind, HandlerMap[ResolutionFrameKind]>> = {};
  const handlerOwners = new Map<ResolutionFrameKind, string>();

  const profiles: Record<string, ProfileProviders[keyof ProfileProviders]> = {};
  const profileOwners = new Map<string, string>();

  const modifiers: ModifierProvider[] = [];
  const modifierIds = new Set<string>();

  const intentValidators: IntentValidatorMap = {};
  const validatorOwners = new Map<string, string>();

  let phaseDriver: PhaseDriver | undefined;
  let phaseDriverOwner: string | undefined;

  for (const mod of modules) {
    if (mod.phaseDriver !== undefined) {
      if (phaseDriver !== undefined) {
        throw new RulesCompositionError(
          `Duplicate phaseDriver registered by "${mod.id}" (already owned by "${phaseDriverOwner}").`,
        );
      }
      phaseDriver = mod.phaseDriver;
      phaseDriverOwner = mod.id;
    }
    for (const [rawKind, handler] of Object.entries(mod.handlers)) {
      if (handler === undefined) {
        continue;
      }
      const kind = rawKind as ResolutionFrameKind;
      const existingOwner = handlerOwners.get(kind);
      if (existingOwner !== undefined) {
        throw new RulesCompositionError(
          `Duplicate handler for frame kind "${kind}" registered by "${mod.id}" (already owned by "${existingOwner}").`,
        );
      }
      handlerOwners.set(kind, mod.id);
      (handlers as Record<string, unknown>)[kind] = handler;
    }

    for (const [key, provider] of Object.entries(mod.profiles)) {
      if (provider === undefined) {
        continue;
      }
      const existingOwner = profileOwners.get(key);
      if (existingOwner !== undefined) {
        throw new RulesCompositionError(
          `Duplicate profile provider "${key}" registered by "${mod.id}" (already owned by "${existingOwner}").`,
        );
      }
      profileOwners.set(key, mod.id);
      profiles[key] = provider;
    }

    for (const modifier of mod.modifiers) {
      if (modifierIds.has(modifier.id)) {
        throw new RulesCompositionError(
          `Duplicate modifier provider id "${modifier.id}" registered by "${mod.id}".`,
        );
      }
      modifierIds.add(modifier.id);
      modifiers.push(modifier);
    }

    for (const [kind, validator] of Object.entries(mod.intentValidators)) {
      if (validator === undefined) {
        continue;
      }
      const existingOwner = validatorOwners.get(kind);
      if (existingOwner !== undefined) {
        throw new RulesCompositionError(
          `Duplicate intent validator for "${kind}" registered by "${mod.id}" (already owned by "${existingOwner}").`,
        );
      }
      validatorOwners.set(kind, mod.id);
      (intentValidators as Record<string, unknown>)[kind] = validator;
    }
  }

  const missingKinds: ResolutionFrameKind[] = [];
  const requiredKinds = tier === "province" ? ALL_FRAME_KINDS : TIER1_FRAME_KINDS;
  for (const kind of requiredKinds) {
    if (handlers[kind] === undefined) {
      missingKinds.push(kind);
    }
  }
  if (missingKinds.length > 0) {
    throw new RulesCompositionError(
      `Missing handler registration for ResolutionFrame kind(s): ${missingKinds.join(", ")}.`,
    );
  }

  if (phaseDriver === undefined) {
    throw new RulesCompositionError("Missing required phaseDriver registration across domain modules.");
  }

  // Deterministic ordering: priority ascending, then ordinal ID ascending.
  const sortedModifiers = Object.freeze(
    [...modifiers].sort((a, b) => {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      return compareOrdinal(a.id, b.id);
    }),
  );

  const byHook = new Map<ModifierHookPoint, readonly ModifierProvider[]>();
  const modifierRegistry: ModifierRegistry = Object.freeze({
    all: sortedModifiers,
    forHook(hook: ModifierHookPoint): readonly ModifierProvider[] {
      const cached = byHook.get(hook);
      if (cached !== undefined) {
        return cached;
      }
      const filtered = Object.freeze(sortedModifiers.filter((m) => m.hook === hook));
      byHook.set(hook, filtered);
      return filtered;
    },
  });

  const composedIntentsImpl: IntentKernel = {
    legalFor(view, prompt, catalog) {
      return baseIntents.legalFor(view, prompt, catalog);
    },
    validateIntent(view, prompt, action, catalog) {
      const baseResult = baseIntents.validateIntent(view, prompt, action, catalog);
      if (!baseResult.valid) {
        return baseResult;
      }
      const domainValidator = intentValidators[prompt.kind];
      if (domainValidator !== undefined) {
        return domainValidator(view, prompt, action, catalog);
      }
      return baseResult;
    },
  };
  const composedIntents: IntentKernel = Object.freeze(composedIntentsImpl);

  return Object.freeze({
    context,
    handlers: Object.freeze(handlers) as HandlerRegistry,
    profiles: Object.freeze(profiles) as Readonly<ProfileProviders>,
    modifiers: modifierRegistry,
    intents: composedIntents,
    phaseDriver,
  });
}
