/**
 * Phase 3.0 `ChanceSource` implementations:
 * - `RngChanceSource` (backed by opaque `AgentRng` for Monte Carlo rollouts / MCTS)
 * - `EnumeratingChanceSource` (exact finite outcome & probability enumeration for 1–2 ply Expectimax)
 *
 * Strictly browser-safe & AI-safe (zero `node:*` imports, zero host RNG).
 */

import type { AgentRng, ChanceNode, ChanceOutcome, ChanceSource } from "./types.js";

/**
 * Helper constructing a uniform `sides`-sided die roll `ChanceNode<number>`.
 */
export function makeDieRollNode(id: string, sides: number): ChanceNode<number> {
  if (!Number.isInteger(sides) || sides < 2) {
    throw new RangeError("sides must be an integer >= 2.");
  }
  const p = 1 / sides;
  const outcomes: ChanceOutcome<number>[] = [];
  for (let i = 1; i <= sides; i += 1) {
    outcomes.push({ value: i, probability: p });
  }
  return { id, kind: "die_roll", outcomes };
}

/**
 * Helper constructing a Bernoulli trial `ChanceNode<boolean>`.
 */
export function makeBernoulliNode(id: string, trueProbability: number): ChanceNode<boolean> {
  if (!Number.isFinite(trueProbability) || trueProbability < 0 || trueProbability > 1) {
    throw new RangeError("trueProbability must be in [0, 1].");
  }
  if (trueProbability === 0) {
    return { id, kind: "bernoulli", outcomes: [{ value: false, probability: 1 }] };
  }
  if (trueProbability === 1) {
    return { id, kind: "bernoulli", outcomes: [{ value: true, probability: 1 }] };
  }
  return {
    id,
    kind: "bernoulli",
    outcomes: [
      { value: true, probability: trueProbability },
      { value: false, probability: 1 - trueProbability },
    ],
  };
}

/**
 * Helper constructing a uniform discrete choice `ChanceNode<T>`.
 */
export function makeUniformDiscreteNode<T>(
  id: string,
  values: readonly T[],
  kind: "discrete" | "draw_card" = "discrete",
): ChanceNode<T> {
  if (values.length === 0) {
    throw new RangeError("Discrete chance node requires at least one outcome.");
  }
  const p = 1 / values.length;
  return {
    id,
    kind,
    outcomes: values.map((value) => ({ value, probability: p })),
  };
}

/**
 * `ChanceSource` backed by an opaque `AgentRng` for stochastic forward-model rollouts.
 */
export class RngChanceSource implements ChanceSource {
  readonly #rng: AgentRng;

  constructor(rng: AgentRng) {
    this.#rng = rng;
  }

  resolve<T>(node: ChanceNode<T>): T {
    if (node.outcomes.length === 0) {
      throw new RangeError(`ChanceNode "${node.id}" has no outcomes.`);
    }
    if (node.outcomes.length === 1) {
      return node.outcomes[0]!.value;
    }
    const u = this.#rng.nextFloat();
    let cumulative = 0;
    for (let i = 0; i < node.outcomes.length - 1; i += 1) {
      cumulative += node.outcomes[i]!.probability;
      if (u < cumulative) {
        return node.outcomes[i]!.value;
      }
    }
    return node.outcomes[node.outcomes.length - 1]!.value;
  }
}

export interface EnumeratedBranch<R> {
  readonly result: R;
  readonly probability: number;
  readonly choices: readonly number[];
}

/**
 * Exact finite chance enumerator for 1–2 ply Expectimax.
 * Re-executes a deterministic transition function across every combination of outcomes
 * resolved at `ChanceNode`s and returns exact branch results with exact joint probabilities.
 */
export class EnumeratingChanceSource {
  /**
   * Enumerates all finite chance paths taken by `fn(chance)` in deterministic outcome order.
   */
  enumerateBranches<R>(fn: (chance: ChanceSource) => R): readonly EnumeratedBranch<R>[] {
    const exploredKeys = new Set<string>();
    const fullResults: EnumeratedBranch<R>[] = [];

    const dfs = (fixedPrefix: readonly number[]): void => {
      const nodesAtDepth: number[] = [];
      let stepIndex = 0;
      let pathProbability = 1;
      const chosenIndices: number[] = [];

      const source: ChanceSource = {
        resolve<T>(node: ChanceNode<T>): T {
          if (node.outcomes.length === 0) {
            throw new RangeError(`ChanceNode "${node.id}" has no outcomes.`);
          }
          const idx = stepIndex < fixedPrefix.length ? fixedPrefix[stepIndex]! : 0;
          nodesAtDepth.push(node.outcomes.length);
          const outcome = node.outcomes[idx]!;
          pathProbability *= outcome.probability;
          chosenIndices.push(idx);
          stepIndex += 1;
          return outcome.value;
        },
      };

      const result = fn(source);
      const key = chosenIndices.join(",");
      if (!exploredKeys.has(key)) {
        exploredKeys.add(key);
        fullResults.push({
          result,
          probability: pathProbability,
          choices: chosenIndices,
        });
      }

      for (let depth = fixedPrefix.length; depth < nodesAtDepth.length; depth += 1) {
        const arity = nodesAtDepth[depth]!;
        for (let alt = 1; alt < arity; alt += 1) {
          const nextPrefix = [...chosenIndices.slice(0, depth), alt];
          dfs(nextPrefix);
        }
      }
    };

    dfs([]);
    return fullResults;
  }

  /**
   * Creates a single-path `ChanceSource` pinned to explicit outcome indices (useful for replay/debugging).
   */
  static withFixedChoices(choices: readonly number[]): ChanceSource {
    let cursor = 0;
    return {
      resolve<T>(node: ChanceNode<T>): T {
        if (node.outcomes.length === 0) {
          throw new RangeError(`ChanceNode "${node.id}" has no outcomes.`);
        }
        const idx = cursor < choices.length ? choices[cursor]! : 0;
        cursor += 1;
        return node.outcomes[Math.min(idx, node.outcomes.length - 1)]!.value;
      },
    };
  }
}
