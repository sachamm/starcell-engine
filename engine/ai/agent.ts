import type { ActionPayload } from "../core/actions.js";
import { canonicalStringify, compareOrdinal, deepCloneJson } from "../core/canonical.js";
import type {
  GameAction,
  ObservedState,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../core/client.js";
import type { ActionBuilder, LegalActionSet } from "../rules/legal/types.js";
import type { RulesQuerySet } from "../rules/queries/types.js";
import type { ConcealedStackBeliefSnapshot } from "./belief.js";
import type { AgentRngState } from "./rng.js";

/**
 * Dual-side AI contract (Phase 0 compatibility).
 * Intentionally accepts ONLY ObservedState (never raw GameState) so AI planners
 * cannot peek at unrevealed opponent secrets.
 */
export interface PlayerAgent {
  readonly id: string;
  readonly role: Role;
  chooseAction(
    observed: ObservedState,
    legalActions: readonly ActionPayload[],
  ): ActionPayload | Promise<ActionPayload>;
}

/**
 * Phase 1 Star System bound-seat decision input.
 * Every field is strictly public or viewer-projected (never raw GameState or host RNG).
 */
export interface AgentDecisionInput {
  readonly observed: ObservedState;
  readonly prompt: VisiblePrompt;
  readonly legal: LegalActionSet;
  readonly catalog: PublicCatalog;
  readonly queries?: RulesQuerySet;
}

/**
 * Serializable autonomous agent memory snapshot for deterministic replay continuation.
 */
export interface AgentMemorySnapshot {
  readonly policyVersion: string;
  readonly agentId: string;
  readonly role: Role;
  readonly rng: AgentRngState;
  readonly belief?: ConcealedStackBeliefSnapshot;
}

/**
 * Phase 1 Star System dual-side AI interface extending PlayerAgent.
 */
export interface StarSystemAgent extends PlayerAgent {
  readonly policyVersion: string;
  selectDecision(input: AgentDecisionInput): GameAction;
  snapshotMemory(): AgentMemorySnapshot;
  restoreMemory(snapshot: AgentMemorySnapshot): void;
}

/**
 * Deterministically enumerates candidate GameActions from either an enumerated or
 * composed LegalActionSet (bounded DFS over ActionBuilder.describe/build).
 */
export function enumerateCandidateActions(
  legal: LegalActionSet,
  maxComposedCandidates = 64,
): readonly GameAction[] {
  if (legal.mode === "enumerated") {
    return legal.actions
      .map((a) => deepCloneJson(a))
      .sort((a, b) => compareOrdinal(canonicalStringify(a), canonicalStringify(b)));
  }

  const collected: GameAction[] = [];
  const seen = new Set<string>();
  const builder: ActionBuilder = legal.builder;

  function pushIfValid(draft: Readonly<Record<string, unknown>>): void {
    if (collected.length >= maxComposedCandidates) {
      return;
    }
    const built = builder.build(draft);
    if (built === null) {
      return;
    }
    const cloned = deepCloneJson(built);
    const key = canonicalStringify(cloned);
    if (!seen.has(key)) {
      seen.add(key);
      collected.push(cloned);
    }
  }

  const queue: Readonly<Record<string, unknown>>[] = [{}];
  const visitedDrafts = new Set<string>([canonicalStringify({})]);

  while (queue.length > 0 && collected.length < maxComposedCandidates) {
    const draft = queue.shift()!;
    const opts = builder.describe(draft);
    if (opts.canCommit) {
      pushIfValid(draft);
    }

    const enabledEntries = [...opts.options]
      .filter((entry) => entry.enabled)
      .sort((a, b) => compareOrdinal(a.id, b.id));

    for (const entry of enabledEntries) {
      if (collected.length >= maxComposedCandidates) {
        break;
      }
      const nextDraft: Record<string, unknown> = {
        ...draft,
        [opts.step]: entry.id,
        ...(entry.data ?? {}),
      };
      const draftKey = canonicalStringify(nextDraft);
      if (!visitedDrafts.has(draftKey)) {
        visitedDrafts.add(draftKey);
        queue.push(nextDraft);
      }
    }
  }

  return collected.sort((a, b) => compareOrdinal(canonicalStringify(a), canonicalStringify(b)));
}
