import type { CampaignPack } from "../../../engine/core/campaign.js";
import { DEFAULT_STAR_SYSTEM_RULESET_CONFIG } from "../../../engine/core/config.js";
import type { ResolutionFrameKind } from "../../../engine/core/frames.js";
import type {
  DomainModule,
  FrameHandler,
  HandlerMap,
  IntentKernel,
  PhaseDriver,
  RuleContext,
} from "../../../engine/rules/contracts.js";

function makeStubHandler<K extends ResolutionFrameKind>(kind: K): FrameHandler<K> {
  return (state, frame, _services, _input) => ({
    state,
    step: {
      kind: "complete",
      result: {
        frameId: frame.frameId,
        kind,
        status: "completed",
        payload: {},
      },
    },
  });
}

export function createMockPhaseDriver(): PhaseDriver {
  return {
    advance(state) {
      return {
        state,
        step: {
          kind: "complete",
          result: {
            frameId: "phase-driver-noop",
            kind: "stabilization",
            status: "completed",
            payload: {},
          },
        },
      };
    },
  };
}

export function createMockRuleContext(): RuleContext {
  const campaign: CampaignPack = {
    manifest: {
      schemaVersion: "0.1.0",
      id: "mock-campaign",
      name: "Mock Campaign",
      version: "0.1.0",
      engineVersion: "^0.1.0",
      license: "MIT",
      defaultPlayerRole: "insurgent",
      playableRoles: ["insurgent", "hegemony"],
      paths: {
        galaxy: "data/galaxy",
        factions: "data/factions",
        characters: "data/characters",
        missions: "data/missions",
        events: "data/events",
        units: "data/units",
        scenarios: "data/scenarios",
      },
    },
    galaxy: {
      systems: [],
      speciesProfiles: [],
      creatures: [],
      sentryFallbacks: { one: "sentry_1", two: "sentry_2" },
    },
    factions: { factions: [] },
    characters: [],
    units: [],
    missions: [],
    events: [],
    possessions: { possessions: [], transports: [] },
    scenarios: [],
  };

  return {
    ruleset: {
      config: DEFAULT_STAR_SYSTEM_RULESET_CONFIG,
      capabilities: {
        spaceMovement: false,
        spaceCombat: false,
        forcePointEconomy: false,
        secretBaseRelocation: false,
        provincialEvents: false,
        galacticAtrocity: false,
      },
      fingerprint: "mock-ruleset-fingerprint",
    },
    campaign,
  };
}

export function createMockIntentKernel(): IntentKernel {
  return {
    legalFor(_view, prompt) {
      return {
        mode: "enumerated",
        actions: [{ kind: prompt.kind, payload: {} }],
      };
    },
    validateIntent(_view, prompt, action) {
      if (action.kind !== prompt.kind) {
        return { valid: false, reason: "Action kind does not match active prompt." };
      }
      return { valid: true };
    },
  };
}

/**
 * Mock WS-3A DomainModule (Movement, Detection, Defense Fire, Reaction, Military, Politics, Stabilization).
 */
export function createMockDomainModuleA(): DomainModule {
  const handlers: Partial<HandlerMap> = {
    movement: makeStubHandler("movement"),
    detection: makeStubHandler("detection"),
    defense_fire: makeStubHandler("defense_fire"),
    reaction: makeStubHandler("reaction"),
    military_combat: makeStubHandler("military_combat"),
    loss_allocation: makeStubHandler("loss_allocation"),
    rebellion_spawn: makeStubHandler("rebellion_spawn"),
    rebellion_combat_sequence: makeStubHandler("rebellion_combat_sequence"),
    stabilization: makeStubHandler("stabilization"),
  };

  return {
    id: "mock-ws3a-military-politics",
    handlers,
    profiles: {
      movement: () => ({}),
      detection: () => ({}),
      defenseFire: () => ({}),
      military: () => ({}),
      politics: () => ({}),
    },
    modifiers: [
      {
        id: "mod_z_priority_20",
        hook: "detection",
        priority: 20,
        evaluate: () => ({ shift: -1 }),
      },
      {
        id: "mod_a_priority_10",
        hook: "detection",
        priority: 10,
        evaluate: () => ({ shift: 0 }),
      },
    ],
    intentValidators: {},
    phaseDriver: createMockPhaseDriver(),
  };
}

/**
 * Mock WS-3B DomainModule (Search, Operative Combat, Missions, Bonus Draws, Cleanup).
 */
export function createMockDomainModuleB(): DomainModule {
  const handlers: Partial<HandlerMap> = {
    search: makeStubHandler("search"),
    operative_combat: makeStubHandler("operative_combat"),
    mission_environ: makeStubHandler("mission_environ"),
    mission_card: makeStubHandler("mission_card"),
    mission_group_resolution: makeStubHandler("mission_group_resolution"),
    bonus_draw_batch: makeStubHandler("bonus_draw_batch"),
    mission_cleanup: makeStubHandler("mission_cleanup"),
  };

  return {
    id: "mock-ws3b-operatives-missions",
    handlers,
    profiles: {
      search: () => ({}),
      operativeCombat: () => ({}),
      missions: () => ({}),
    },
    modifiers: [
      {
        id: "mod_b_priority_10",
        hook: "detection",
        priority: 10,
        evaluate: () => ({ effectivePdbDelta: -1 }),
      },
    ],
    intentValidators: {},
  };
}
