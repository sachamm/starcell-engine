import type { GameAction } from "../actions.js";
import { deepCloneJson } from "../canonical.js";
import type { DecisionWindow } from "../decisions.js";
import type { Role } from "../ids.js";
import { CANONICAL_ROLE_ORDER, type BarrierCommitments } from "./types.js";

export type SimultaneousDecisionWindow = Extract<DecisionWindow, { readonly mode: "simultaneous" }>;

/**
 * Returns true if `role` has already submitted a commitment for the active simultaneous barrier.
 */
export function hasRoleCommitted(
  barrier: BarrierCommitments | null,
  barrierId: string,
  role: Role,
): boolean {
  if (barrier === null || barrier.barrierId !== barrierId) {
    return false;
  }
  return barrier.actions[role] !== undefined;
}

/**
 * Returns the set of roles that have committed to the specified barrier.
 */
export function getCommittedRoles(
  barrier: BarrierCommitments | null,
  barrierId: string,
): ReadonlySet<Role> {
  const out = new Set<Role>();
  if (barrier === null || barrier.barrierId !== barrierId) {
    return out;
  }
  for (const role of CANONICAL_ROLE_ORDER) {
    if (barrier.actions[role] !== undefined) {
      out.add(role);
    }
  }
  return out;
}

/**
 * Records a private commitment for `role` against the active simultaneous barrier.
 * Does not mutate the input barrier object.
 */
export function recordBarrierCommitment(
  barrier: BarrierCommitments | null,
  window: SimultaneousDecisionWindow,
  role: Role,
  action: GameAction,
): BarrierCommitments {
  const baseActions: Partial<Record<Role, GameAction>> =
    barrier !== null && barrier.barrierId === window.barrierId
      ? deepCloneJson(barrier.actions)
      : {};

  return {
    barrierId: window.barrierId,
    actions: {
      ...baseActions,
      [role]: deepCloneJson(action),
    },
  };
}

/**
 * Returns true iff every role listed in `window.prompts` has committed to the barrier.
 */
export function isBarrierComplete(
  barrier: BarrierCommitments | null,
  window: SimultaneousDecisionWindow,
): boolean {
  if (barrier === null || barrier.barrierId !== window.barrierId) {
    return false;
  }
  for (const prompt of window.prompts) {
    if (barrier.actions[prompt.role] === undefined) {
      return false;
    }
  }
  return true;
}

/**
 * Materializes the completed barrier's actions in canonical role order (`insurgent` then `hegemony`).
 */
export function collectCanonicalBarrierActions(
  barrier: BarrierCommitments,
  window: SimultaneousDecisionWindow,
): Readonly<Record<Role, GameAction>> {
  const ordered: Partial<Record<Role, GameAction>> = {};
  const promptRoles = new Set(window.prompts.map((p) => p.role));

  for (const role of CANONICAL_ROLE_ORDER) {
    if (!promptRoles.has(role)) {
      continue;
    }
    const committed = barrier.actions[role];
    if (committed === undefined) {
      throw new Error(`Incomplete simultaneous barrier "${window.barrierId}": missing role "${role}".`);
    }
    ordered[role] = deepCloneJson(committed);
  }

  return ordered as Readonly<Record<Role, GameAction>>;
}
