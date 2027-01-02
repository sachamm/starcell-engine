/**
 * Concrete browser/Web-Worker AI closure root (`engine/ai/worker-entry.ts`).
 *
 * Verified by `scripts/check-boundaries.ts` (`isWorkerRoot`):
 * - Imports strictly from `engine/ai/**`, non-host `engine/core/**`,
 *   `engine/rules/{queries,forward-model,legal,tables}/**`, and `engine/rules/policies/index.ts`.
 * - ZERO `node:*`, ZERO DOM/React, ZERO host/`GameState`/projection/scheduler/host-RNG imports.
 */

import type { ActionPayload } from "../core/actions.js";
import { canonicalStringify, deepCloneJson } from "../core/canonical.js";
import type { DecisionKind } from "../core/decisions.js";
import type { ObservationBatch, ObservedStateV2 } from "../core/observation.js";
import type {
  ActionCategorySummary,
  AgentRng,
  LegalActionSpace,
  PublicRules,
} from "../rules/forward-model/types.js";
import { resolvePolicies } from "../rules/policies/index.js";
import { getHqCooldownConfig } from "../rules/queries/hq-config.js";
import { isCourierTransitIrreversiblyInterrupted } from "../rules/queries/hq-facts.js";
import {
  createProvinceAiAgent,
  createStarSystemAiAgent,
  type AiPersonality,
} from "./profiles.js";
import { ProvinceHeuristicAgentV2 } from "./province-agent.js";
import { ProvinceBeliefTracker } from "./province-belief.js";
import {
  adaptV1Agent,
  AggressiveRandomAgentV2,
  createDecisionContext,
  createObserveContext,
  UniformRandomAgentV2,
  type AgentSnapshot,
  type AiProfileConfig,
  type DecisionRecord,
  type DecisionResult,
  type PlayerAgentV2,
  type RoleSetup,
} from "./v2/index.js";

export type WorkerAiAgentKind =
  | "uniform_random_v2"
  | "aggressive_random_v2"
  | "star_system_heuristic"
  | "province_heuristic_v2";

export type WorkerAiRequest =
  | {
      readonly type: "ping";
      readonly requestId: string;
    }
  | {
      readonly type: "init";
      readonly requestId: string;
      readonly agentKind: WorkerAiAgentKind;
      readonly agentId?: string;
      readonly agentSeed: string;
      readonly publicRules: PublicRules;
      readonly roleSetup: RoleSetup;
      readonly profile: AiProfileConfig;
      readonly personality?: AiPersonality;
    }
  | {
      readonly type: "observe";
      readonly requestId: string;
      readonly batch: ObservationBatch;
      readonly sampleIndex?: number;
    }
  | {
      readonly type: "decide";
      readonly requestId: string;
      readonly promptOrdinal: number;
      readonly kind: DecisionKind;
      readonly deadlinePhase: string;
      readonly context: Readonly<Record<string, unknown>>;
      readonly observed: ObservedStateV2;
      /**
       * Either a live `LegalActionSpace` (in-process) OR a structured-cloneable list of
       * legal `ActionPayload` candidates (across `postMessage`).
       */
      readonly legalActions?: LegalActionSpace;
      readonly candidateActions?: readonly ActionPayload[];
      readonly sampleIndex?: number;
      readonly aborted?: boolean;
    }
  | {
      readonly type: "snapshot";
      readonly requestId: string;
    }
  | {
      readonly type: "restore";
      readonly requestId: string;
      readonly snapshot: AgentSnapshot;
      readonly tail: ObservationBatch;
      readonly tailDecisions: readonly DecisionRecord[];
      readonly sampleIndex?: number;
      readonly provinceBeliefContinuation?: Uint8Array | null;
    }
  | {
      readonly type: "dispose";
      readonly requestId: string;
    };

export type WorkerAiResponse =
  | {
      readonly type: "ok";
      readonly requestId: string;
      readonly op: "ping" | "init" | "observe" | "restore" | "dispose";
      readonly obsSeq?: number;
      readonly rulesHash?: string;
      readonly provinceBeliefBytes?: number;
    }
  | {
      readonly type: "decision";
      readonly requestId: string;
      readonly result: DecisionResult;
      readonly obsSeq: number;
    }
  | {
      readonly type: "snapshot";
      readonly requestId: string;
      readonly snapshot: AgentSnapshot;
      readonly provinceBeliefContinuation: Uint8Array | null;
    }
  | {
      readonly type: "error";
      readonly requestId: string;
      readonly code: "NOT_INITIALIZED" | "INVALID_REQUEST" | "EXECUTION_ERROR";
      readonly message: string;
    };

export interface WorkerAiRuntime {
  handleMessage(request: WorkerAiRequest): Promise<WorkerAiResponse>;
  getAgent(): PlayerAgentV2 | null;
  getProvinceBeliefTracker(): ProvinceBeliefTracker | null;
  isInitialized(): boolean;
}

/**
 * Pure structured-cloneable `LegalActionSpace` wrapper for candidate arrays passed over `postMessage`.
 */
export function createCandidateLegalActionSpace(
  candidates: readonly ActionPayload[],
): LegalActionSpace {
  const cloned = candidates.map((c) => deepCloneJson(c));
  const keys = new Set(cloned.map((c) => canonicalStringify(c)));
  const categoryCounts = new Map<string, number>();
  for (const action of cloned) {
    categoryCounts.set(action.type, (categoryCounts.get(action.type) ?? 0) + 1);
  }
  const summary: readonly ActionCategorySummary[] = [...categoryCounts.entries()].map(
    ([category, count]) => ({ category, count }),
  );

  return {
    categories(): readonly ActionCategorySummary[] {
      return summary;
    },
    contains(action: ActionPayload): boolean {
      return keys.has(canonicalStringify(action));
    },
    enumerate(limit?: number): readonly ActionPayload[] {
      if (limit !== undefined && limit < cloned.length) {
        return cloned.slice(0, Math.max(0, Math.trunc(limit))).map((c) => deepCloneJson(c));
      }
      return cloned.map((c) => deepCloneJson(c));
    },
    sample(rng: AgentRng): ActionPayload {
      if (cloned.length === 0) {
        throw new RangeError("Cannot sample from empty candidate LegalActionSpace.");
      }
      const idx = rng.nextInt(cloned.length);
      return deepCloneJson(cloned[idx]!);
    },
  };
}

/**
 * Creates a pure, browser/worker-safe stateful AI runtime suitable for Web Worker dispatch.
 */
export function createWorkerAiRuntime(): WorkerAiRuntime {
  let agent: PlayerAgentV2 | null = null;
  let publicRules: PublicRules | null = null;
  let profile: AiProfileConfig | null = null;
  let agentSeed = "";
  let provinceBelief: ProvinceBeliefTracker | null = null;

  async function handleMessage(request: WorkerAiRequest): Promise<WorkerAiResponse> {
    try {
      switch (request.type) {
        case "ping": {
          return {
            type: "ok",
            requestId: request.requestId,
            op: "ping",
          };
        }

        case "dispose": {
          agent = null;
          publicRules = null;
          profile = null;
          agentSeed = "";
          provinceBelief = null;
          return {
            type: "ok",
            requestId: request.requestId,
            op: "dispose",
          };
        }

        case "init": {
          const { agentKind, roleSetup, publicRules: rules, profile: cfg } = request;
          // Resolve policies & HQ cooldown config up front to ensure worker closure exercises approved rule subpaths.
          resolvePolicies(rules.ruleset);
          if (rules.ruleset.tier === "province") {
            getHqCooldownConfig("province", rules.ruleset);
          }

          let created: PlayerAgentV2;
          if (agentKind === "uniform_random_v2") {
            created = new UniformRandomAgentV2({
              ...(request.agentId !== undefined ? { id: request.agentId } : {}),
              role: roleSetup.role,
            });
          } else if (agentKind === "aggressive_random_v2") {
            created = new AggressiveRandomAgentV2({
              ...(request.agentId !== undefined ? { id: request.agentId } : {}),
              role: roleSetup.role,
            });
          } else if (agentKind === "province_heuristic_v2") {
            created = createProvinceAiAgent({
              ...(request.agentId !== undefined ? { id: request.agentId } : {}),
              role: roleSetup.role,
              agentSeed: request.agentSeed,
              difficulty: cfg.difficulty,
              ...(request.personality !== undefined ? { personality: request.personality } : {}),
            });
          } else {
            const v1 = createStarSystemAiAgent({
              ...(request.agentId !== undefined ? { id: request.agentId } : {}),
              role: roleSetup.role,
              seed: request.agentSeed,
              difficulty: cfg.difficulty,
              ...(request.personality !== undefined ? { personality: request.personality } : {}),
            });
            created = adaptV1Agent(v1);
          }

          created.init(rules, roleSetup, cfg);
          agent = created;
          publicRules = rules;
          profile = cfg;
          agentSeed = request.agentSeed;

          if (created instanceof ProvinceHeuristicAgentV2) {
            provinceBelief = created.getProvinceBeliefTracker();
          } else if (rules.ruleset.tier === "province") {
            provinceBelief = new ProvinceBeliefTracker(roleSetup.role, {
              agentSeed: request.agentSeed,
            });
            provinceBelief.update(roleSetup.initialObserved, rules.catalog);
          } else {
            provinceBelief = null;
          }

          return {
            type: "ok",
            requestId: request.requestId,
            op: "init",
            obsSeq: roleSetup.initialObserved.obsSeq,
            rulesHash: rules.rulesHash,
            ...(provinceBelief !== null
              ? { provinceBeliefBytes: provinceBelief.getContinuationByteLength() }
              : {}),
          };
        }

        case "observe": {
          if (agent === null || publicRules === null || profile === null) {
            return {
              type: "error",
              requestId: request.requestId,
              code: "NOT_INITIALIZED",
              message: "Worker AI runtime has not been initialized.",
            };
          }
          const ctx = createObserveContext(
            agentSeed,
            profile.budget.maxBeliefParticles,
            request.sampleIndex ?? 0,
          );
          agent.observe(request.batch, ctx);
          if (
            provinceBelief !== null &&
            !(agent instanceof ProvinceHeuristicAgentV2) &&
            request.batch.snapshot !== undefined
          ) {
            provinceBelief.update(
              request.batch.snapshot,
              publicRules.catalog,
              request.batch.events,
            );
          }
          return {
            type: "ok",
            requestId: request.requestId,
            op: "observe",
            obsSeq: request.batch.toSeq,
            ...(provinceBelief !== null
              ? { provinceBeliefBytes: provinceBelief.getContinuationByteLength() }
              : {}),
          };
        }

        case "decide": {
          if (agent === null || publicRules === null || profile === null) {
            return {
              type: "error",
              requestId: request.requestId,
              code: "NOT_INITIALIZED",
              message: "Worker AI runtime has not been initialized.",
            };
          }
          const legalSpace =
            request.legalActions ??
            (request.candidateActions !== undefined
              ? createCandidateLegalActionSpace(request.candidateActions)
              : null);
          if (legalSpace === null) {
            return {
              type: "error",
              requestId: request.requestId,
              code: "INVALID_REQUEST",
              message: "decide request must provide either legalActions or candidateActions.",
            };
          }
          const decisionCtx = createDecisionContext(
            agentSeed,
            request.observed.obsSeq,
            request.promptOrdinal,
            profile.budget,
            {
              sampleIndex: request.sampleIndex ?? 0,
              signal: { aborted: request.aborted === true },
            },
          );
          const result = await agent.decide(
            {
              promptOrdinal: request.promptOrdinal,
              kind: request.kind,
              deadlinePhase: request.deadlinePhase,
              context: request.context,
              legalActions: legalSpace,
              observed: request.observed,
            },
            decisionCtx,
          );
          return {
            type: "decision",
            requestId: request.requestId,
            result,
            obsSeq: request.observed.obsSeq,
          };
        }

        case "snapshot": {
          if (agent === null) {
            return {
              type: "error",
              requestId: request.requestId,
              code: "NOT_INITIALIZED",
              message: "Worker AI runtime has not been initialized.",
            };
          }
          return {
            type: "snapshot",
            requestId: request.requestId,
            snapshot: agent.snapshot(),
            provinceBeliefContinuation:
              provinceBelief !== null ? provinceBelief.serializeContinuation() : null,
          };
        }

        case "restore": {
          if (agent === null || publicRules === null || profile === null) {
            return {
              type: "error",
              requestId: request.requestId,
              code: "NOT_INITIALIZED",
              message: "Worker AI runtime has not been initialized.",
            };
          }
          const ctx = createObserveContext(
            agentSeed,
            profile.budget.maxBeliefParticles,
            request.sampleIndex ?? 0,
          );
          agent.restore(request.snapshot, request.tail, request.tailDecisions, ctx);
          if (provinceBelief !== null && !(agent instanceof ProvinceHeuristicAgentV2)) {
            if (
              request.provinceBeliefContinuation !== undefined &&
              request.provinceBeliefContinuation !== null
            ) {
              provinceBelief.deserializeContinuation(request.provinceBeliefContinuation);
            }
            if (request.tail.snapshot !== undefined) {
              provinceBelief.update(
                request.tail.snapshot,
                publicRules.catalog,
                request.tail.events,
              );
            }
          }
          return {
            type: "ok",
            requestId: request.requestId,
            op: "restore",
            obsSeq: Math.max(request.snapshot.obsSeq, request.tail.toSeq),
            ...(provinceBelief !== null
              ? { provinceBeliefBytes: provinceBelief.getContinuationByteLength() }
              : {}),
          };
        }
      }
    } catch (err) {
      return {
        type: "error",
        requestId: request.requestId,
        code: "EXECUTION_ERROR",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    handleMessage,
    getAgent: () => agent,
    getProvinceBeliefTracker: () => provinceBelief,
    isInitialized: () => agent !== null,
  };
}

/**
 * Pure message dispatch entrypoint for Web Worker wrappers (`handleAiWorkerMessage`).
 */
export async function handleAiWorkerMessage(
  runtime: WorkerAiRuntime,
  request: WorkerAiRequest,
): Promise<WorkerAiResponse> {
  return runtime.handleMessage(request);
}

export { isCourierTransitIrreversiblyInterrupted };
