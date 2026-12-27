import assert from "node:assert/strict";
import { deepFreeze, isDeepFrozen } from "../../engine/ai/freeze.js";
import { canonicalStringify, deepCloneJson } from "../../engine/core/canonical.js";
import type {
  GameAction,
  ObservedState,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../../engine/core/client.js";
import { createSyntheticPublicCatalog, DECISION_FIXTURES } from "../fixtures/observed/index.js";

export interface HiddenWorldSecrets {
  readonly concealedUnitStrengths: readonly number[];
  readonly opponentPossessionIds: readonly string[];
  readonly actionDeckOrder: readonly string[];
}

export interface TwinWorldScenario {
  readonly label: string;
  readonly viewerRole: Role;
  readonly prompt: VisiblePrompt;
  readonly catalog: PublicCatalog;
  readonly worldA: {
    readonly secrets: HiddenWorldSecrets;
    readonly observed: ObservedState;
  };
  readonly worldB: {
    readonly secrets: HiddenWorldSecrets;
    readonly observed: ObservedState;
  };
}

/**
 * Constructs a twin-world observation pair where hidden opponent secrets differ
 * radically between World A and World B, while the viewer's ObservedState is
 * canonically identical (Gate A: Observation Non-Interference).
 */
export function createTwinWorldPair(
  viewerRole: Role = "insurgent",
  promptKind: VisiblePrompt["kind"] = "missions.assign",
): TwinWorldScenario {
  const catalog = createSyntheticPublicCatalog();
  const baseFixture = DECISION_FIXTURES[promptKind];
  const prompt: VisiblePrompt = {
    ...deepCloneJson(baseFixture.prompt),
    role: viewerRole,
  };

  const baseObserved: ObservedState = {
    ...deepCloneJson(baseFixture.observed),
    viewerRole,
    pendingDecisions: [{ role: viewerRole, kind: promptKind, promptId: prompt.promptId }],
    visiblePrompts: [prompt],
    planets: [
      {
        id: "planet_01",
        controlState: "hegemony_controlled",
        actualController: "hegemony",
        loyalty: -1,
        coupMarker: false,
        pdbLevel: 1,
        pdbStatus: "up",
        popularSurgeEnvironId: null,
        environs: [
          {
            id: "env_01",
            planetId: "planet_01",
            military: [
              {
                kind: "concealed_stack",
                environId: "env_01",
                role: viewerRole === "insurgent" ? "hegemony" : "insurgent",
                count: 2,
              },
            ],
            operatives: [
              {
                id: "op_viewer_1",
                role: viewerRole,
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: false,
                actedThisTurn: false,
                disabledThisPhase: false,
                ownedPossessionIds: viewerRole === "insurgent" ? ["pos_scanner"] : null,
                possessionCount: viewerRole === "insurgent" ? 1 : null,
                transportId: null,
                guardedById: null,
              },
              {
                id: "op_opponent_1",
                role: viewerRole === "insurgent" ? "hegemony" : "insurgent",
                environId: "env_01",
                lane: "mission_stack",
                wounds: 0,
                detected: false,
                actedThisTurn: false,
                disabledThisPhase: false,
                ownedPossessionIds: null,
                possessionCount: null,
                transportId: null,
                guardedById: null,
              },
            ],
            missionGroups: [],
            hasInsurgentCamp: false,
            reactionStatus: "available",
          },
        ],
      },
    ],
  };

  const secretsA: HiddenWorldSecrets = {
    concealedUnitStrengths: [1, 1],
    opponentPossessionIds: [],
    actionDeckOrder: ["card_01", "card_02", "card_03"],
  };

  const secretsB: HiddenWorldSecrets = {
    concealedUnitStrengths: [3, 3],
    opponentPossessionIds: ["pos_stealth_blade", "pos_ecm_scrambler", "pos_valuables_cache"],
    actionDeckOrder: ["card_30", "card_29", "card_28"],
  };

  return {
    label: `twin_${viewerRole}_${promptKind}`,
    viewerRole,
    prompt,
    catalog,
    worldA: {
      secrets: secretsA,
      observed: deepCloneJson(baseObserved),
    },
    worldB: {
      secrets: secretsB,
      observed: deepCloneJson(baseObserved),
    },
  };
}

export function assertObservationNonInterference(
  worldA: ObservedState,
  worldB: ObservedState,
): void {
  assert.equal(
    canonicalStringify(worldA),
    canonicalStringify(worldB),
    "Twin-world observations diverged despite identical public state.",
  );
}

export function assertTraceNonInterference(
  traceA: readonly GameAction[],
  traceB: readonly GameAction[],
): void {
  assert.equal(
    canonicalStringify(traceA),
    canonicalStringify(traceB),
    "Agent action trace diverged across observationally equivalent twin worlds.",
  );
}

export function assertDeepFrozenTree(value: unknown, label = "value"): void {
  assert.equal(isDeepFrozen(value), true, `Expected ${label} to be deeply frozen.`);
}

export { deepFreeze };
