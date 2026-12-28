/**
 * Phase 3.0 `adaptV1Agent(v1Agent)` adapter bridging Phase 0 `PlayerAgent` and
 * Phase 1 `StarSystemAgent` into the full `PlayerAgentV2` (`contractVersion: 2`) contract
 * with deterministic `snapshot()`/`restore()`, batch-partition-invariant `observe()`, and
 * `continuousPlay === snapshotPlusTail === fullRebuild` parity.
 */

import type { ActionPayload } from "../../core/actions.js";
import { deepCloneJson } from "../../core/canonical.js";
import type { ObservationBatch, ObservationEvent, ObservedStateV2 } from "../../core/observation.js";
import type { PublicRules } from "../../rules/forward-model/types.js";
import type { AgentMemorySnapshot, PlayerAgent, StarSystemAgent } from "../agent.js";
import { hashCanonicalSha256 } from "./rng.js";
import type {
  AgentDecisionContext,
  AgentSnapshot,
  AiProfileConfig,
  DecisionRecord,
  DecisionRequest,
  DecisionResult,
  ObserveContext,
  PlayerAgentV2,
  RoleSetup,
} from "./types.js";

function isStarSystemAgent(agent: PlayerAgent | StarSystemAgent): agent is StarSystemAgent {
  return (
    "selectDecision" in agent &&
    typeof agent.selectDecision === "function" &&
    "snapshotMemory" in agent &&
    typeof agent.snapshotMemory === "function"
  );
}

export interface AdaptV1AgentOptions {
  /**
   * Explicitly opt a stateless Phase 0 `PlayerAgent` into deterministic restore without
   * policy-memory hooks. Stateful Phase 0 agents MUST provide `exportPolicyState`/`importPolicyState`.
   */
  readonly stateless?: boolean;
  readonly exportPolicyState?: () => Readonly<Record<string, unknown>>;
  readonly importPolicyState?: (state: Readonly<Record<string, unknown>>) => void;
}

interface Phase0StatefulHooks {
  readonly exportPolicyState?: () => Readonly<Record<string, unknown>>;
  readonly importPolicyState?: (state: Readonly<Record<string, unknown>>) => void;
}

interface V1AdapterState {
  rulesHash: string;
  obsSeq: number;
  beliefDigest: string;
  decisionCount: number;
  lastDecisionActionHash: string | null;
  v1Memory: AgentMemorySnapshot | null;
  policyMemory: Readonly<Record<string, unknown>> | null;
}

/**
 * Adapts a Phase 0 `PlayerAgent` or Phase 1 `StarSystemAgent` into `PlayerAgentV2`.
 *
 * Non-`StarSystemAgent` Phase 0 agents MUST either supply `exportPolicyState` /
 * `importPolicyState` hooks (on the agent or in `options`) OR explicitly opt into
 * `{ stateless: true }` so stateful Phase 0 agents never silently lose memory on `restore()`.
 */
export function adaptV1Agent(
  v1Agent: PlayerAgent | StarSystemAgent,
  options?: AdaptV1AgentOptions,
): PlayerAgentV2 {
  const starAgent = isStarSystemAgent(v1Agent) ? v1Agent : null;
  const agentHooks = v1Agent as unknown as Phase0StatefulHooks;
  const exportPolicyHook =
    options?.exportPolicyState ??
    (typeof agentHooks.exportPolicyState === "function"
      ? () => agentHooks.exportPolicyState!()
      : undefined);
  const importPolicyHook =
    options?.importPolicyState ??
    (typeof agentHooks.importPolicyState === "function"
      ? (s: Readonly<Record<string, unknown>>) => agentHooks.importPolicyState!(s)
      : undefined);

  if (starAgent === null) {
    const hasBothHooks = exportPolicyHook !== undefined && importPolicyHook !== undefined;
    if (!hasBothHooks && options?.stateless !== true) {
      throw new Error(
        `adaptV1Agent: Phase 0 PlayerAgent "${v1Agent.id}" must provide both exportPolicyState and importPolicyState hooks or explicitly opt into { stateless: true }.`,
      );
    }
  }

  const agentVersion =
    starAgent !== null ? `v1-adapter:${starAgent.policyVersion}` : "v1-adapter:phase0";

  let publicRules: PublicRules | null = null;
  let state: V1AdapterState = {
    rulesHash: "",
    obsSeq: -1,
    beliefDigest: hashCanonicalSha256({ init: v1Agent.id, role: v1Agent.role }),
    decisionCount: 0,
    lastDecisionActionHash: null,
    v1Memory: starAgent !== null ? starAgent.snapshotMemory() : null,
    policyMemory: exportPolicyHook !== undefined ? deepCloneJson(exportPolicyHook()) : null,
  };

  function applySingleEvent(evt: ObservationEvent, ctx: ObserveContext): void {
    if (evt.seq <= state.obsSeq) {
      return;
    }
    // Fork strictly per individual event seq -> guarantees batch-partition invariance.
    const eventRng = ctx.rngForEvent(evt.seq);
    const sampleRoll = eventRng.nextU32();
    state = {
      ...state,
      obsSeq: evt.seq,
      beliefDigest: hashCanonicalSha256({
        prev: state.beliefDigest,
        seq: evt.seq,
        kind: evt.kind,
        turn: evt.turn,
        phase: evt.phase,
        sampleRoll,
      }),
    };
  }

  function applyDecisionRecord(rec: DecisionRecord): void {
    const recV1Mem = rec.planAfter?.metadata?.["v1Memory"] as AgentMemorySnapshot | undefined;
    const recPolicyMem = rec.planAfter?.metadata?.["policyMemory"] as
      | Readonly<Record<string, unknown>>
      | undefined;

    let nextV1Mem = state.v1Memory;
    let nextPolicyMem = state.policyMemory;

    if (recV1Mem !== undefined) {
      nextV1Mem = deepCloneJson(recV1Mem);
      if (starAgent !== null) {
        starAgent.restoreMemory(nextV1Mem);
      }
    }
    if (recPolicyMem !== undefined) {
      nextPolicyMem = deepCloneJson(recPolicyMem);
      if (importPolicyHook !== undefined) {
        importPolicyHook(nextPolicyMem);
      }
    }
    state = {
      ...state,
      decisionCount: state.decisionCount + 1,
      lastDecisionActionHash: hashCanonicalSha256(rec.action),
      v1Memory: nextV1Mem,
      policyMemory: nextPolicyMem,
    };
  }

  function computeStateHash(s: V1AdapterState): string {
    return hashCanonicalSha256({
      agentVersion,
      id: v1Agent.id,
      role: v1Agent.role,
      rulesHash: s.rulesHash,
      obsSeq: s.obsSeq,
      beliefDigest: s.beliefDigest,
      decisionCount: s.decisionCount,
      lastDecisionActionHash: s.lastDecisionActionHash,
      v1Memory: s.v1Memory,
      policyMemory: s.policyMemory,
    });
  }

  return {
    contractVersion: 2,
    id: v1Agent.id,
    role: v1Agent.role,

    init(rules: PublicRules, roleSetup: RoleSetup, _profile: AiProfileConfig): void {
      publicRules = rules;
      state = {
        rulesHash: rules.rulesHash,
        obsSeq: roleSetup.initialObserved.obsSeq,
        beliefDigest: hashCanonicalSha256({
          init: v1Agent.id,
          role: roleSetup.role,
          campaignId: roleSetup.campaignId,
          scenarioId: roleSetup.scenarioId,
          rulesHash: rules.rulesHash,
        }),
        decisionCount: 0,
        lastDecisionActionHash: null,
        v1Memory: starAgent !== null ? starAgent.snapshotMemory() : null,
        policyMemory: exportPolicyHook !== undefined ? deepCloneJson(exportPolicyHook()) : null,
      };
    },

    observe(batch: ObservationBatch, ctx: ObserveContext): void {
      const sorted = [...batch.events].sort((a, b) => a.seq - b.seq);
      for (const evt of sorted) {
        applySingleEvent(evt, ctx);
      }
      if (batch.toSeq > state.obsSeq) {
        state = { ...state, obsSeq: batch.toSeq };
      }
    },

    async decide(request: DecisionRequest, ctx: AgentDecisionContext): Promise<DecisionResult> {
      let selected: ActionPayload;
      let workConsumed = 1;

      if (
        starAgent !== null &&
        publicRules !== null &&
        request.legacyPrompt !== undefined &&
        request.legacyLegal !== undefined &&
        request.legacyObserved !== undefined
      ) {
        const chosenGameAction = starAgent.selectDecision({
          observed: request.legacyObserved,
          prompt: request.legacyPrompt,
          legal: request.legacyLegal,
          catalog: publicRules.catalog,
        });
        selected = {
          type: chosenGameAction.kind,
          data: deepCloneJson(chosenGameAction.payload),
        };
        state = {
          ...state,
          v1Memory: starAgent.snapshotMemory(),
        };
      } else {
        const candidates = request.legalActions.enumerate(
          request.legalActions.categories().some(c => [
            "opcombat.allocateWounds", "missions.rearrange", "ops.move", "missions.assign", "missions.bonusOrder",
          ].includes(c.category))
            ? Math.max(2, ctx.work.maxSearchNodes) : undefined,
        );
        if (candidates.length === 0) {
          selected = { type: "advance_phase", data: { fromPhase: request.observed.phase } };
        } else if (request.legacyObserved !== undefined) {
          selected = await v1Agent.chooseAction(request.legacyObserved, candidates);
        } else {
          // Pure V2 path: construct a minimal legacy-compatible view without any hidden data
          // and pass to V1 chooseAction; fall back to ctx.rng if chooseAction returns invalid.
          const compatObserved = toMinimalCompatObserved(request.observed);
          const candidate = await v1Agent.chooseAction(compatObserved, candidates);
          selected = request.legalActions.contains(candidate)
            ? deepCloneJson(candidate)
            : deepCloneJson(request.legalActions.sample(ctx.rng));
        }
        workConsumed = Math.min(candidates.length, Math.max(1, ctx.work.maxSearchNodes));
      }

      const updatedV1Mem = starAgent !== null ? starAgent.snapshotMemory() : null;
      const updatedPolicyMem =
        exportPolicyHook !== undefined ? deepCloneJson(exportPolicyHook()) : null;
      const planAfter =
        updatedV1Mem !== null || updatedPolicyMem !== null
          ? {
              planVersion: 1,
              steps: [] as readonly ActionPayload[],
              metadata: {
                ...(updatedV1Mem !== null ? { v1Memory: deepCloneJson(updatedV1Mem) } : {}),
                ...(updatedPolicyMem !== null
                  ? { policyMemory: deepCloneJson(updatedPolicyMem) }
                  : {}),
              },
            }
          : null;

      ctx.onBestAction?.(selected);
      ctx.traceSink?.({
        agentId: v1Agent.id,
        role: v1Agent.role,
        promptOrdinal: request.promptOrdinal,
        obsSeq: state.obsSeq,
        kind: request.kind,
        selectedAction: selected,
        workConsumed,
      });

      applyDecisionRecord({
        obsSeq: state.obsSeq,
        promptOrdinal: request.promptOrdinal,
        action: selected,
        workConsumed,
        aborted: ctx.signal.aborted,
        planAfter,
      });

      return {
        action: selected,
        workConsumed,
        planAfter,
      };
    },

    snapshot(): AgentSnapshot {
      const payload: Readonly<Record<string, unknown>> = deepCloneJson({
        rulesHash: state.rulesHash,
        obsSeq: state.obsSeq,
        beliefDigest: state.beliefDigest,
        decisionCount: state.decisionCount,
        lastDecisionActionHash: state.lastDecisionActionHash,
        v1Memory: state.v1Memory,
        policyMemory: state.policyMemory,
      });
      return {
        agentVersion,
        rulesHash: state.rulesHash,
        obsSeq: state.obsSeq,
        stateHash: computeStateHash(state),
        payload,
      };
    },

    restore(
      snapshot: AgentSnapshot,
      tail: ObservationBatch,
      tailDecisions: readonly DecisionRecord[],
      ctx: ObserveContext,
    ): void {
      if (snapshot.agentVersion !== agentVersion) {
        throw new RangeError(
          `AgentSnapshot version mismatch: expected "${agentVersion}", got "${snapshot.agentVersion}".`,
        );
      }
      const p = snapshot.payload;
      const restored: V1AdapterState = {
        rulesHash: typeof p["rulesHash"] === "string" ? p["rulesHash"] : snapshot.rulesHash,
        obsSeq: typeof p["obsSeq"] === "number" ? p["obsSeq"] : snapshot.obsSeq,
        beliefDigest: typeof p["beliefDigest"] === "string" ? p["beliefDigest"] : "",
        decisionCount: typeof p["decisionCount"] === "number" ? p["decisionCount"] : 0,
        lastDecisionActionHash:
          typeof p["lastDecisionActionHash"] === "string" ? p["lastDecisionActionHash"] : null,
        v1Memory:
          p["v1Memory"] !== null && p["v1Memory"] !== undefined
            ? deepCloneJson(p["v1Memory"] as AgentMemorySnapshot)
            : null,
        policyMemory:
          p["policyMemory"] !== null && p["policyMemory"] !== undefined
            ? deepCloneJson(p["policyMemory"] as Readonly<Record<string, unknown>>)
            : null,
      };
      state = restored;

      if (starAgent !== null && restored.v1Memory !== null) {
        starAgent.restoreMemory(deepCloneJson(restored.v1Memory));
      }
      if (importPolicyHook !== undefined && restored.policyMemory !== null) {
        importPolicyHook(deepCloneJson(restored.policyMemory));
      }

      // Interleave tail observation events and tail decision records deterministically by obsSeq.
      const sortedEvents = [...tail.events]
        .filter((e) => e.seq > state.obsSeq)
        .sort((a, b) => a.seq - b.seq);
      const sortedDecisions = [...tailDecisions]
        .filter((d) => d.obsSeq >= state.obsSeq)
        .sort((a, b) => a.obsSeq - b.obsSeq || a.promptOrdinal - b.promptOrdinal);

      let eIdx = 0;
      let dIdx = 0;
      while (eIdx < sortedEvents.length || dIdx < sortedDecisions.length) {
        const nextEvt = sortedEvents[eIdx];
        const nextDec = sortedDecisions[dIdx];
        if (nextEvt !== undefined && (nextDec === undefined || nextEvt.seq <= nextDec.obsSeq)) {
          applySingleEvent(nextEvt, ctx);
          eIdx += 1;
        } else if (nextDec !== undefined) {
          applyDecisionRecord(nextDec);
          dIdx += 1;
        }
      }

      if (tail.toSeq > state.obsSeq) {
        state = { ...state, obsSeq: tail.toSeq };
      }
    },
  };
}

function toMinimalCompatObserved(obs: ObservedStateV2): import("../../core/projection/types.js").ObservedState {
  const planets: import("../../core/projection/types.js").ObservedPlanet[] = obs.planets.map(
    (p) => ({
      id: p.id,
      controlState: p.controlState as import("../../core/ids.js").PlanetControlState,
      actualController: p.actualController as import("../../core/ids.js").ActualController,
      loyalty: p.loyalty as import("../../core/ids.js").LoyaltyLevel | null,
      coupMarker: p.coupMarker,
      pdbLevel: p.pdbLevel as import("../../core/ids.js").PdbLevel,
      pdbStatus: p.pdbStatus as import("../../core/ids.js").PdbStatus,
      popularSurgeEnvironId: p.popularSurgeEnvironId,
      environs: p.environs.map((e) => ({
        id: e.id,
        planetId: e.planetId,
        military: e.military.map((m) =>
          m.kind === "revealed_unit"
            ? {
                kind: "revealed_unit" as const,
                unitId: m.unitId,
                templateId: m.templateId,
                role: m.role,
                environCombat: m.environCombat,
                mobile: m.mobile,
              }
            : {
                kind: "concealed_stack" as const,
                role: m.role,
                environId: m.environId,
                count: m.count,
              },
        ),
        operatives: deepCloneJson(e.operatives),
        missionGroups: deepCloneJson(e.missionGroups),
        hasInsurgentCamp: e.hasInsurgentCamp,
        reactionStatus: e.reactionStatus,
      })),
    }),
  );

  const knownSecretBaseLocationId =
    obs.hq.mode === "disabled"
      ? null
      : obs.hq.role === "insurgent"
        ? obs.hq.locationEnvironId
        : obs.hq.mode === "fixed_baseline"
          ? obs.hq.disclosedLocationEnvironId
          : null;
  const secretBaseRevealed =
    obs.hq.mode === "disabled"
      ? false
      : obs.hq.role === "insurgent"
        ? obs.hq.hqRevealed
        : obs.hq.mode === "fixed_baseline"
          ? obs.hq.disclosedLocationEnvironId !== null
          : false;

  return {
    viewerRole: obs.viewerRole,
    campaignId: obs.campaignId,
    scenarioId: obs.scenarioId,
    revision: obs.obsSeq,
    viewRevision: obs.obsSeq,
    turn: obs.turn,
    phase: obs.phase,
    pendingDecisions: [],
    knownSecretBaseLocationId,
    secretBaseRevealed,
    actionCount: obs.obsSeq,
    turnContext: {
      turn: obs.turn,
      turnLimit: obs.turnLimit,
      activeTurnRole: obs.activeTurnRole,
      phase: obs.phase,
      intelObjective: {
        insurgent: obs.intelObjective.insurgent,
        hegemony: obs.intelObjective.hegemony,
      },
    },
    planets,
    ...(obs.deckSummary !== null ? { deckSummary: deepCloneJson(obs.deckSummary) } : {}),
    ...(obs.terminalOutcome !== null
      ? { terminalOutcome: deepCloneJson(obs.terminalOutcome) }
      : {}),
  };
}
