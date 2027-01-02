/**
 * Phase 3.0 Public-Only `LegalActionSpace` reconstructible strictly from
 * `(ObservedStateV2, PublicRules, activePrompt?)` without ever inspecting authoritative `GameState`.
 *
 * Guarantees V4 noninterference: legal actions, categories, and canonical ordering
 * depend ONLY on publicly observable state and manifest declaration order.
 */

import { resolveCharacterDef, resolveCharacterDefById } from "../../core/character-resolve.js";
import type { CharacterDef, StatKey, Condition, MissionDef } from "../../core/campaign.js";
import type { ObservedPlanetV2, ObservedEnvironV2 } from "../../core/observation.js";
import { isLoyaltyLocked, shiftLoyaltyValue } from "../queries/tables.js";
import type { LoyaltyLevel, PlanetControlState } from "../../core/ids.js";
import { canRepairBase } from "./control.js";
import { resolveEffectiveUnitTemplate, templateSupportsEnvironType, unitCanOccupySurface } from "../../core/unit-resolve.js";
import { ALL_DECISION_KINDS, TIER2_DECISION_KINDS } from "../../core/decisions.js";
import type { ObservedState } from "../../core/client.js";
import { evaluateObservedCondition as observedCondition } from "../../core/observed-conditions.js";
import { findShortestSpaceRoute, normalizeProvinceActiveDefenders } from "../queries/province-queries.js";
import { onlyKeys, provinceSovereigns } from "../legal/province.js";
import { evaluateObservedCondition } from "../legal/mission-prerequisites.js";
import type { ActionPayload } from "../../core/actions.js";
import { canonicalStringify, deepCloneJson } from "../../core/canonical.js";
import type { WireDecisionRequest } from "../../core/session.js";
import { createIntentKernel, buildCampSweepOptions, rebellionAttackChoices, listEligibleViewerItems, provinceSearchOwners, buildItemResponseOptions, buildReactionOptions, buildRebellionPurchaseOptions } from "../legal/index.js";
import type { ActionBuilder, LegalActionSet } from "../legal/types.js";
import type {
  ActionCategorySummary,
  AgentRng,
  LegalActionSpace,
  ObservedStateV2,
  PublicRules,
} from "./types.js";

function getBaseStat(character: CharacterDef, stat: StatKey): number {
  return stat === "combat" || stat === "endurance" || stat === "intelligence" || stat === "leadership" ||
    stat === "diplomacy" || stat === "navigation" ? character[stat] : 0;
}
const CAMP_ALLOWED_MISSIONS = ["C", "D", "F", "I", "S", "T"];

// Reject public contradictions. The host resolves unobservable prerequisites.
// Unknown facts (e.g. private reserve contents) stay unknown under negation.
function mayMeetMissionPrerequisites(
  rules: PublicRules, planet: ObservedPlanetV2, env: ObservedEnvironV2,
  mission: MissionDef, members: readonly string[], proposed?: readonly string[],
): boolean {
  const role = mission.role;
  const enemy = role === "insurgent" ? "hegemony" : "insurgent";
  const actor = members[0] === undefined ? undefined :
    resolveCharacterDefById(rules.catalog, env.operatives.find(op => op.id === members[0])?.characterDefId ?? members[0]);
  const def = rules.catalog.systems.flatMap(s => s.planets).find(p => p.id === planet.id)
    ?.environs.find(e => e.id === env.id);
  function check(c: Condition): boolean | undefined {
    switch (c.kind) {
      case "all_of":
      case "any_of": {
        const values = c.conditions.map(check);
        const decisive = c.kind === "any_of";
        return values.includes(decisive) ? decisive : values.includes(undefined) ? undefined : !decisive;
      }
      case "not": {
        const value = check(c.condition);
        return value === undefined ? undefined : !value;
      }
      case "actor_role": return role === c.role;
      case "actor_kind": return c.is === (members.length ? "operative_group" : "camp");
      case "actor_has_tag": return actor?.tags?.includes(c.tag) ?? false;
      case "actor_min_stat": return actor !== undefined && getBaseStat(actor, c.stat) >= c.min;
      case "group_any_min_stat": return members.some(id => {
        const op = env.operatives.find(o => o.id === id);
        const member = resolveCharacterDefById(rules.catalog, op?.characterDefId ?? id);
        if (!member) return false;
        const wounds = c.useEffective && c.stat === "combat"
          ? op?.wounds ?? 0 : 0;
        return Math.max(0, getBaseStat(member, c.stat) - wounds) >= c.min;
      });
      case "mission_code_in": return c.codes.includes(mission.code);
      case "planet_control_state": return c.states.some(s => s === planet.controlState);
      case "planet_controlled_by": return planet.actualController ===
        (c.controller === "actor" ? role : c.controller === "opponent" ? enemy :
          c.controller === "none" ? "neither" : c.controller);
      case "co_assigned_mission_can_reach_loyalty": {
        if (!proposed || planet.loyalty === null) return undefined;
        if (isLoyaltyLocked(planet.controlState as PlanetControlState)) return false;
        const codes = [...env.missionGroups.filter(g => g.role === role && !g.aborted).map(g => g.missionCode), ...proposed];
        const maxShift = c.codes.filter(code => codes.includes(code)).reduce((sum, code) =>
          sum + (rules.catalog.missions.find(m => m.role === role && m.code === code)?.maxLetters ?? 2), 0);
        if (!maxShift) return false;
        const level = shiftLoyaltyValue(planet.loyalty as LoyaltyLevel, maxShift, "toward_actor", role);
        return role === "insurgent" ? level <= c.level : level >= c.level;
      }
      case "co_located_with": return env.operatives.some(o => o.id === c.operativeId &&
        (o.lane === "military_stack" || o.lane === "mission_stack"));
      case "planet_loyalty_in": return planet.loyalty === null ? undefined : c.levels.some(l => l === planet.loyalty);
      case "has_coup_marker": return planet.coupMarker === c.expected;
      case "has_coup_rating": return def && (def.coupRating !== null) === c.expected;
      case "environ_type_in": return def && c.types.includes(def.environType);
      case "friendly_camp_in_environ": return env.hasInsurgentCamp === c.expected;
      case "base_state": return planet.actualController === (c.owner === "actor" ? role : enemy)
        && planet.pdbStatus === c.status && planet.pdbLevel >= (c.minLevel ?? 0);
      case "enemy_present_in_environ":
        return (c.unitKind !== "operative" && env.military.some(u => u.role === enemy)) ||
          (c.unitKind !== "military" && env.operatives.some(o => o.role === enemy &&
            (o.lane === "military_stack" || o.lane === "mission_stack")));
      case "friendly_prisoner_present":
      case "enemy_prisoner_present":
        return (c.scope === "planet" ? planet.environs : [env]).some(e => e.operatives.some(o =>
          o.lane === "prisoner" && o.role === (c.kind === "friendly_prisoner_present" ? role : enemy)));
      case "detected_enemy_operative_present":
        return (c.scope === "planet" ? planet.environs : [env]).some(e => e.operatives.some(o =>
          o.role === enemy && (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected))));
      default: return undefined;
    }
  }
  return mission.assignPrerequisites.every(c => check(c) !== false);
}

export type ActivePromptHint = Pick<WireDecisionRequest, "kind" | "context">;

/**
 * Constructs a `LegalActionSpace` from an ordered list of canonical `ActionPayload`s.
 */
export function createLegalActionSpace(actions: readonly ActionPayload[]): LegalActionSpace {
  const unique: ActionPayload[] = [];
  const keySet = new Set<string>();
  for (const action of actions) {
    const key = canonicalStringify(action);
    if (!keySet.has(key)) {
      keySet.add(key);
      unique.push(action);
    }
  }

  return {
    enumerate(limit?: number): readonly ActionPayload[] {
      if (limit === undefined) {
        return unique;
      }
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError("limit must be a non-negative integer.");
      }
      return unique.slice(0, limit);
    },

    contains(action: ActionPayload): boolean {
      return keySet.has(canonicalStringify(action));
    },

    sample(rng: AgentRng): ActionPayload {
      if (unique.length === 0) {
        throw new RangeError("Cannot sample from an empty LegalActionSpace.");
      }
      const idx = rng.nextInt(unique.length);
      return unique[idx]!;
    },

    categories(): readonly ActionCategorySummary[] {
      const counts = new Map<string, number>();
      const order: string[] = [];
      for (const action of unique) {
        const cat = action.type;
        if (!counts.has(cat)) {
          order.push(cat);
          counts.set(cat, 1);
        } else {
          counts.set(cat, counts.get(cat)! + 1);
        }
      }
      return order.map((category) => ({
        category,
        count: counts.get(category)!,
      }));
    },
  };
}

function sampleRank(rng: AgentRng, size: bigint): bigint {
  const radix = 0x100000000n;
  if (size <= radix) return BigInt(rng.nextInt(Number(size)));
  // Draw the high word first, rejecting the incomplete final block for uniform ranks.
  let block = 1n;
  while (block * radix < size) block *= radix;
  for (;;) {
    let rank = BigInt(rng.nextInt(Number((size - 1n) / block + 1n)));
    for (let scale = block; scale > 1n; scale /= radix) {
      rank = rank * radix + BigInt(rng.nextInt(Number(radix)));
    }
    if (rank < size) return rank;
  }
}

// Count weak compositions by remaining targets and wounds. Unrank just the
// requested candidates, trying a balanced split first at each position.
function woundAllocationSpace(targets: readonly string[], wounds: number): LegalActionSpace {
  const type = "opcombat.allocateWounds";
  const ways: bigint[][] = [Array.from({ length: wounds + 1 }, (_, w) => w === 0 ? 1n : 0n)];
  for (let n = 1; n <= targets.length; n++) {
    const row = [1n];
    for (let w = 1; w <= wounds; w++) row.push(row[w - 1]! + ways[n - 1]![w]!);
    ways.push(row);
  }
  const count = ways[targets.length]![wounds]!;
  function at(rank: bigint): ActionPayload {
    let left = wounds;
    const allocations: Record<string, number> = {};
    for (const [i, id] of targets.entries()) {
      const n = targets.length - i;
      const balanced = Math.ceil(left / n);
      for (let j = 0; j <= left; j++) {
        const assigned = (balanced + j) % (left + 1);
        const size = ways[n - 1]![left - assigned]!;
        if (rank < size) {
          if (assigned) allocations[id] = assigned;
          left -= assigned;
          break;
        }
        rank -= size;
      }
    }
    return { type, data: { allocations } };
  }
  return {
    enumerate(limit = Number(count)) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer.");
      return Array.from({ length: Math.min(limit, Number(count)) }, (_, i) => at(BigInt(i)));
    },
    contains(action) {
      const map = action.data?.["allocations"];
      if (action.type !== type || !map || typeof map !== "object" || Array.isArray(map)) return false;
      let sum = 0;
      for (const [id, value] of Object.entries(map)) {
        if (!targets.includes(id) || !Number.isInteger(value) || value < 0) return false;
        sum += value;
      }
      return sum === wounds;
    },
    sample: rng => at(sampleRank(rng, count)),
    categories: () => [{ category: type, count: Number(count) }],
  };
}

interface MissionAssignment {
  readonly environId: string;
  readonly missionCode: string;
  readonly declaredPossessionIds?: readonly string[];
  readonly memberIds: readonly string[];
  readonly isCamp?: boolean;
  readonly targetOperativeId?: string;
}

// Count continuations by mission code and occupied members. Each camp gets one
// slot too. Bounded enumeration never constructs all partitions of a stack.
function missionAssignmentSpace(groups: MissionAssignment[][],
  dependencies: Map<MissionAssignment, (prior: readonly string[]) => boolean>): LegalActionSpace {
  const choices = groups.map(group => {
    const members = [...new Set(group.flatMap(a => a.memberIds))];
    const dependent = new Set(group.filter(a => dependencies.has(a)).map(a => a.missionCode));
    const codes = [...new Set(group.map(a => a.missionCode))].sort((a, b) =>
      Number(dependent.has(a)) - Number(dependent.has(b)));
    const codeBits = codes.map((_, i) => dependent.size ? 2n << BigInt(members.length + i) : 0n);
    function eligible(a: MissionAssignment, used: bigint) {
      return dependencies.get(a)?.(codes.filter((_, i) => !!(used & codeBits[i]!))) ?? true;
    }
    const byCode = codes.map(code => group.filter(a => a.missionCode === code).map(a => ({
      assignment: a,
      mask: a.memberIds.reduce((mask, id) => mask | (2n << BigInt(members.indexOf(id))), a.isCamp ? 1n : 0n),
    })));
    const memo = codes.map(() => new Map<bigint, bigint>());
    function countFrom(i: number, used: bigint): bigint {
      if (i === codes.length) return 1n;
      const cached = memo[i]!.get(used);
      if (cached !== undefined) return cached;
      let total = countFrom(i + 1, used); // Skip this code.
      for (const { mask, assignment } of byCode[i]!) {
        if (!(used & mask) && eligible(assignment, used)) total += countFrom(i + 1, used | mask | codeBits[i]!);
      }
      memo[i]!.set(used, total);
      return total;
    }
    function at(index: bigint) {
      const plan: MissionAssignment[] = [];
      let used = 0n;
      for (let i = 0; i < codes.length; i++) {
        for (const { assignment, mask } of byCode[i]!) {
          if ((used & mask) || !eligible(assignment, used)) continue;
          const size = countFrom(i + 1, used | mask | codeBits[i]!);
          if (index < size) {
            plan.push(assignment);
            used |= mask | codeBits[i]!;
            break;
          }
          index -= size;
        }
      }
      return plan;
    }
    return { length: countFrom(0, 0n), at };
  });
  const count = Number(choices.reduce((n, options) => n * options.length, 1n));
  const payload = (assignments: MissionAssignment[]): ActionPayload =>
    ({ type: "missions.assign", data: { assignments } });
  return {
    enumerate(limit = count) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer.");
      if (!limit) return [];
      // Skip first, then full plans before partial ones. The last product entry is all-skip.
      const result = [payload([])];
      for (let index = 0; result.length < Math.min(count, limit); index++) {
        let cursor = BigInt(index);
        result.push(payload(choices.flatMap(options => {
          const choice = options.at(cursor % options.length);
          cursor /= options.length;
          return choice;
        })));
      }
      return result;
    },
    contains(action) {
      const assignments = action.data?.["assignments"];
      if (!Array.isArray(assignments)) return false;
      const plan: MissionAssignment[] = [];
      for (const group of groups) {
        const local = assignments.filter(a => a?.environId === group[0]!.environId);
        const used = new Set<string>();
        const codes = new Set<string>();
        let camp = false;
        for (const entry of local) {
          const key = canonicalStringify(entry);
          const match = group.find(a => canonicalStringify(a) === key);
          if (!match || codes.has(match.missionCode) || (camp && match.isCamp) ||
              match.memberIds.some(id => used.has(id))) return false;
          if (dependencies.get(match)?.([...codes]) === false) return false;
          codes.add(match.missionCode);
          for (const id of match.memberIds) used.add(id);
          if (match.isCamp) camp = true;
          plan.push(match);
        }
      }
      return canonicalStringify(action) === canonicalStringify(payload(plan));
    },
    sample(rng) {
      return payload(choices.flatMap(options => options.at(sampleRank(rng, options.length))));
    },
    categories: () => [{ category: "missions.assign", count }],
  };
}

/** Rank bonus orders lazily so bounded searches never build the full permutation list. */
function bonusOrderSpace(ids: readonly string[]): LegalActionSpace {
  const count = ids.reduce((n, _, i) => n * (i + 1), 1);
  const payload = (groupIds: readonly string[]): ActionPayload => ({ type: "missions.bonusOrder", data: { groupIds } });
  const order = (choose: (size: number) => number) => {
    const remaining = [...ids];
    return payload(ids.map(() => remaining.splice(choose(remaining.length), 1)[0]!));
  };
  return {
    enumerate(limit = count) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer.");
      return Array.from({ length: Math.min(limit, count) }, (_, index) => order(size => {
        const choice = index % size;
        index = Math.floor(index / size);
        return choice;
      }));
    },
    contains(action) {
      const submitted = action.data?.["groupIds"];
      return Array.isArray(submitted) && submitted.length === ids.length && new Set(submitted).size === ids.length &&
        submitted.every(id => ids.includes(id)) && canonicalStringify(action) === canonicalStringify(payload(submitted));
    },
    sample: rng => order(size => rng.nextInt(size)),
    categories: () => [{ category: "missions.bonusOrder", count }],
  };
}

// Index nonempty escort subsets by bit mask so bounded callers never expand a large stack.
function movementSpace(
  allEnvirons: readonly ObservedEnvironV2[],
  movedSet: ReadonlySet<string>,
  role: ObservedStateV2["viewerRole"],
  other: LegalActionSpace,
): LegalActionSpace {
  const origins = allEnvirons.flatMap(src => {
    const units = src.military.flatMap(m => m.kind === "revealed_unit" && m.role === role &&
      m.mobile && !movedSet.has(m.unitId) ? [m.unitId] : []);
    if (!units.length || allEnvirons.length < 2) return [];
    const passengers = src.operatives.filter(op => op.role === role && !op.disabledThisPhase &&
      !movedSet.has(op.id) && (op.lane === "mission_stack" || op.lane === "military_stack")).map(op => op.id);
    const parties = [[], ...passengers.map(id => [id])];
    if (passengers.length > 1) parties.push(passengers);
    const destinations = allEnvirons.filter(e => e.id !== src.id).map(e => e.id);
    const stride = BigInt(destinations.length * parties.length);
    const count = ((1n << BigInt(units.length)) - 1n) * stride;
    function at(index: bigint): ActionPayload {
      const mask = index / stride + 1n;
      const offset = Number(index % stride);
      const cohort = units.filter((_, i) => mask & (1n << BigInt(i)));
      const party = parties[offset % parties.length]!;
      return { type: "ops.move", data: {
        ...(cohort.length === 1 && { unitId: cohort[0] }),
        originEnvironId: src.id, destinationEnvironId: destinations[Math.floor(offset / parties.length)],
        escortUnitIds: cohort, cohortIds: [...cohort, ...party],
        ...(party.length && { passengerIds: party }), mode: "military_escort",
      } };
    }
    return [{ id: src.id, units, count, stride, parties, destinations, at }];
  });
  if (!origins.length) return other;
  const total = origins.reduce((n, o) => n + o.count, 0n);
  const remaining = other.categories().reduce((n, c) => n + c.count, 0);
  return {
    enumerate(limit = Number(total) + remaining) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer.");
      const result: ActionPayload[] = [];
      for (const origin of origins) {
        for (let i = 0n; i < origin.count && result.length < limit; i++) result.push(origin.at(i));
        if (result.length === limit) return result;
      }
      return result.concat(other.enumerate(limit - result.length));
    },
    contains(action) {
      if (other.contains(action)) return true;
      const data = action.data;
      const ids = data?.["escortUnitIds"];
      const src = origins.find(o => o.id === data?.["originEnvironId"]);
      if (!src || !Array.isArray(ids)) return false;
      const mask = src.units.reduce((n, id, i) => ids.includes(id) ? n | (1n << BigInt(i)) : n, 0n);
      const dst = src.destinations.findIndex(id => id === data?.["destinationEnvironId"]);
      if (!mask || dst < 0) return false;
      const start = (mask - 1n) * src.stride + BigInt(dst * src.parties.length);
      return src.parties.some((_, i) => canonicalStringify(src.at(start + BigInt(i))) === canonicalStringify(action));
    },
    sample(rng) {
      let rank = sampleRank(rng, total + BigInt(remaining));
      for (const origin of origins) {
        if (rank < origin.count) return origin.at(rank);
        rank -= origin.count;
      }
      return other.enumerate(Number(rank) + 1)[Number(rank)]!;
    },
    categories() {
      const categories = other.categories();
      return [{ category: "ops.move", count: Number(total) + (categories.find(c => c.category === "ops.move")?.count ?? 0) },
        ...categories.filter(c => c.category !== "ops.move")];
    },
  };
}

// Each equipment class in an environ is independent. Count final allocations
// before emitting transfers, allowing simultaneous swaps at the ownership cap.
function rearrangementSpace(environs: readonly ObservedEnvironV2[], role: ObservedStateV2["viewerRole"],
  rules: PublicRules): LegalActionSpace {
  type Asset = { id: string; owner: string; ship: boolean; limit: number; fixed: boolean };
  const profile = rules.ruleset.corrections.possessionClassification;
  const groups = environs.flatMap(env => {
    const party = env.operatives.filter(o => o.role === role &&
      (o.lane === "military_stack" || o.lane === "mission_stack"));
    if (party.length < 2) return [];
    const byClass = new Map<string, Asset[]>();
    const add = (key: string, asset: Asset) => {
      const group = byClass.get(key) ?? [];
      group.push(asset);
      byClass.set(key, group);
    };
    for (const op of party) {
      if (role === "insurgent") for (const id of op.ownedPossessionIds ?? []) {
        const cls = rules.catalog.possessions.find(p => p.id === id)?.classificationByProfile[profile];
        add("item:" + cls?.kind, { id, owner: op.id, ship: false, limit: cls?.maxPerOperative ?? Infinity, fixed: false });
      }
      if (op.transportId) {
        const ship = rules.catalog.transports.find(t => t.id === op.transportId);
        add("ship", { id: op.transportId, owner: op.id, ship: true, limit: 1, fixed: !!ship?.exclusivePilotId });
      }
    }
    return [...byClass.values()].map(assets => {
      const choices = assets.map(a => [a.owner, ...(a.fixed ? [] : party.map(o => o.id).filter(id => id !== a.owner))]);
      const memo = new Map<string, bigint>();
      const limited = assets.some(a => a.limit < Infinity);
      function count(i: number, assigned: string[]): bigint {
        if (i === assets.length) return 1n;
        const key = limited ? JSON.stringify(party.map(o => {
          const held = assets.slice(0, i).filter((_, j) => assigned[j] === o.id);
          return [held.length, Math.min(...held.map(a => a.limit))];
        })) : String(i);
        const cached = memo.get(key);
        if (cached !== undefined) return cached;
        const n = choices[i]!.reduce((sum, id) => sum + branch(i, assigned, id), 0n);
        memo.set(key, n);
        return n;
      }
      function branch(i: number, assigned: string[], id: string): bigint {
        const held = assets.slice(0, i).filter((_, j) => assigned[j] === id);
        if (held.length >= Math.min(assets[i]!.limit, ...held.map(a => a.limit))) return 0n;
        return count(i + 1, [...assigned, id]);
      }
      return { assets, choices, branch, size: count(0, []) };
    });
  });
  const total = groups.reduce((n, g) => n * g.size, 1n);
  if (!total) return createLegalActionSpace([{ type: "missions.rearrange", data: { possessionAssignments: {}, transportAssignments: {} } }]);
  function build(rank: bigint, requested?: Record<string, unknown>): ActionPayload | undefined {
    const possessionAssignments: Record<string, string> = {};
    const transportAssignments: Record<string, string> = {};
    for (const group of groups) {
      let local = rank % group.size;
      rank /= group.size;
      const assigned: string[] = [];
      for (const [i, a] of group.assets.entries()) {
        const key = a.ship ? "transportAssignments" : "possessionAssignments";
        const target = (requested?.[key] as Record<string, unknown> | undefined)?.[a.id] ?? a.owner;
        const owner = group.choices[i]!.find(id => {
          const size = group.branch(i, assigned, id);
          if (requested) return id === target && size > 0n;
          if (local < size) return true;
          local -= size;
          return false;
        });
        if (!owner) return undefined;
        assigned.push(owner);
        if (owner !== a.owner) (a.ship ? transportAssignments : possessionAssignments)[a.id] = owner;
      }
    }
    return { type: "missions.rearrange", data: { possessionAssignments, transportAssignments } };
  }
  return {
    enumerate(limit = Number(total)) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer.");
      return Array.from({ length: Math.min(limit, Number(total)) }, (_, i) => build(BigInt(i))!);
    },
    contains(action) {
      if (!action.data) return false;
      const expected = build(0n, action.data);
      return !!expected && canonicalStringify(expected) === canonicalStringify(action);
    },
    sample: rng => build(sampleRank(rng, total))!,
    categories: () => [{ category: "missions.rearrange", count: Number(total) }],
  };
}

function enumerateOperativeMoveActions(
  allEnvirons: readonly ObservedStateV2["planets"][number]["environs"][number][],
  rules: PublicRules,
  movedSet: ReadonlySet<string>,
  role: ObservedStateV2["viewerRole"],
): ActionPayload[] {
  const out: ActionPayload[] = [];
  for (const srcEnv of allEnvirons) {
    for (const op of srcEnv.operatives) {
      if (
        op.role !== role ||
        op.lane !== "mission_stack" ||
        op.disabledThisPhase ||
        op.actedThisTurn ||
        movedSet.has(op.id)
      ) {
        continue;
      }
      // 1. Same-planet foot moves
      for (const dstEnv of allEnvirons) {
        if (dstEnv.id === srcEnv.id || dstEnv.planetId !== srcEnv.planetId) continue;
        out.push({
          type: "ops.move",
          data: {
            originEnvironId: srcEnv.id,
            destinationEnvironId: dstEnv.id,
            passengerIds: [op.id],
            cohortIds: [op.id],
            mode: "foot",
          },
        });
      }
      // 2. Transport moves (same-planet & interplanetary) when operative owns a transport with navigation >= 1
      if (op.transportId !== null) {
        const ch = resolveCharacterDef(rules.catalog, op);
        if (ch === undefined || ch.navigation >= 1) {
          const capacity = rules.catalog.transports.find(t => t.id === op.transportId)?.passengers ?? 4;
          const parties = [[op.id]];
          for (const other of srcEnv.operatives) {
            if (other.role !== role || other.lane !== "mission_stack" || other.transportId !== null ||
                other.id === op.id || other.disabledThisPhase || other.actedThisTurn || movedSet.has(other.id)) continue;
            const prior = parties.length;
            for (let i = 0; i < prior; i++) {
              const party = parties[i]!;
              if (party.length < capacity) parties.push([...party, other.id]);
            }
          }
          for (const dstEnv of allEnvirons) {
            if (dstEnv.id === srcEnv.id || capacity < 1) continue;
            for (const party of parties) {
              const items = srcEnv.operatives.filter(o => party.includes(o.id)).flatMap(o => o.ownedPossessionIds ?? [])
                .filter(id => rules.catalog.possessions.find(p => p.id === id)?.modes.some(m => m.trigger === "on_detection_check"));
              for (const id of [null, ...items]) out.push({
                type: "ops.move",
                data: {
                  originEnvironId: srcEnv.id, destinationEnvironId: dstEnv.id,
                  transportId: op.transportId, pilotId: op.id,
                  passengerIds: party, cohortIds: party, mode: "transport",
                  ...(id && { declaredItemIds: [id] }),
                },
              });
            }
          }
        }
      }
    }
  }
  return out;
}

function eligibleHqDestinations(obs: ObservedStateV2, rules: PublicRules, allowed?: unknown) {
  const excluded = new Set<string>();
  for (const system of rules.catalog.systems) {
    for (const planet of system.planets) {
      const forbidden = system.hqForbidden || rules.catalog.populationHomeworldIds?.includes(planet.id);
      for (const env of planet.environs) {
        if (forbidden || env.isHqEligible === false) excluded.add(env.id);
      }
    }
  }
  return obs.planets.flatMap(p => p.environs).filter(env =>
    !excluded.has(env.id) && (!Array.isArray(allowed) || allowed.includes(env.id)));
}

function enumerateEligibleHqTransports(
  obs: ObservedStateV2,
  rules: PublicRules,
  promptContext?: Readonly<Record<string, unknown>>,
): readonly { readonly transportId: string; readonly pilotId: string }[] {
  const pairs: { readonly transportId: string; readonly pilotId: string }[] = [];
  const seen = new Set<string>();

  if (Array.isArray(promptContext?.["transports"])) {
    for (const raw of promptContext["transports"]) {
      const rec = raw as Record<string, unknown>;
      if (
        typeof rec?.["transportId"] === "string" &&
        typeof rec?.["pilotId"] === "string" &&
        rec["transportDamaged"] !== true &&
        rec["pilotOwnsTransport"] !== false &&
        (typeof rec["pilotNavigation"] !== "number" || rec["pilotNavigation"] >= 1)
      ) {
        const key = `${rec["transportId"]}::${rec["pilotId"]}`;
        if (!seen.has(key)) {
          seen.add(key);
          pairs.push({ transportId: rec["transportId"], pilotId: rec["pilotId"] });
        }
      }
    }
    if (pairs.length > 0) return pairs;
  }

  for (const planet of obs.planets) {
    for (const env of planet.environs) {
      for (const op of env.operatives) {
        if (
          op.role !== "insurgent" ||
          op.transportId === null ||
          op.disabledThisPhase ||
          op.actedThisTurn ||
          (op.lane !== "mission_stack" && op.lane !== "military_stack")
        ) {
          continue;
        }
        const ch = resolveCharacterDef(rules.catalog, op);
        if (ch !== undefined && ch.navigation < 1) {
          continue;
        }
        const key = `${op.transportId}::${op.id}`;
        if (!seen.has(key)) {
          seen.add(key);
          pairs.push({ transportId: op.transportId, pilotId: op.id });
        }
      }
    }
  }
  return pairs;
}

function enumerateTaxationActions(
  obs: ObservedStateV2,
  rules: PublicRules,
  promptContext?: Readonly<Record<string, unknown>>,
): ActionPayload[] {
  if (obs.turn <= 1 || obs.taxationResolvedThisTurn === true) {
    return [];
  }

  const obsPlanetById = new Map(obs.planets.map((p) => [p.id, p] as const));
  interface ProvInfo {
    readonly provinceId: string;
    readonly taxScheduleSlot: number | null;
    readonly planets: {
      readonly planetId: string;
      readonly isProvincialCapital: boolean;
    }[];
  }
  const provinceDefById = new Map(
    (rules.catalog.provinces ?? []).map((pr) => [pr.id, pr] as const),
  );
  const provincesById = new Map<string, ProvInfo>();
  const provinceOrder: string[] = [];

  for (const sys of rules.catalog.systems) {
    const sysRec = sys as unknown as Record<string, unknown>;
    const sysProvId = typeof sysRec["provinceId"] === "string" ? sysRec["provinceId"] : undefined;
    for (const pDef of sys.planets) {
      const pRec = pDef as unknown as Record<string, unknown>;
      const provId = typeof pRec["provinceId"] === "string" ? pRec["provinceId"] : sysProvId;
      if (provId === undefined) continue;
      const provDef = provinceDefById.get(provId);
      const slot =
        provDef?.taxScheduleSlot ?? (typeof pRec["taxScheduleSlot"] === "number" ? pRec["taxScheduleSlot"] : null);
      let info = provincesById.get(provId);
      if (info === undefined) {
        info = {
          provinceId: provId,
          taxScheduleSlot: slot,
          planets: [],
        };
        provincesById.set(provId, info);
        provinceOrder.push(provId);
      } else if (info.taxScheduleSlot === null && slot !== null) {
        info = { ...info, taxScheduleSlot: slot };
        provincesById.set(provId, info);
      }
      info.planets.push({
        planetId: pDef.id,
        isProvincialCapital:
          pRec["isProvincialCapital"] === true || provDef?.capitalPlanetId === pDef.id,
      });
    }
  }

  const out: ActionPayload[] = [];
  if (provinceOrder.length === 0) {
    for (const rate of ["full", "reduced", "waived"] as const) {
      const ratesByPlanetId: Record<string, "full" | "reduced" | "waived"> = {};
      for (const p of obs.planets) {
        ratesByPlanetId[p.id] = rate;
      }
      out.push({
        type: "galactic.declareTaxation",
        data: { taxRate: rate, ratesByPlanetId },
      });
    }
    return out;
  }

  // Compute scheduled slot matching getScheduledTaxSlotForTurn(): slots[(turn - 2) % slots.length]
  const distinctSlots = Array.from(
    new Set(
      [...provincesById.values()]
        .map((p) => p.taxScheduleSlot)
        .filter((s): s is number => s !== null),
    ),
  ).sort((a, b) => a - b);
  const scheduledSlot =
    distinctSlots.length > 0 ? distinctSlots[(obs.turn - 2) % distinctSlots.length]! : null;
  const pinnedProvId =
    typeof promptContext?.["provinceId"] === "string" ? promptContext["provinceId"] : undefined;

  for (const provId of provinceOrder) {
    if (pinnedProvId !== undefined && provId !== pinnedProvId) continue;
    const info = provincesById.get(provId)!;
    if (scheduledSlot !== null && info.taxScheduleSlot !== scheduledSlot) {
      continue;
    }
    // Exclude provinces whose Provincial Capital is lost
    const capLost = info.planets.some((p) => {
      if (!p.isProvincialCapital) return false;
      const obsP = obsPlanetById.get(p.planetId);
      return obsP === undefined || obsP.controlState === "destroyed" || obsP.actualController !== "hegemony";
    });
    if (capLost) continue;

    for (const rate of ["full", "reduced", "waived"] as const) {
      const ratesByPlanetId: Record<string, "full" | "reduced" | "waived"> = {};
      for (const p of info.planets) {
        const obsP = obsPlanetById.get(p.planetId);
        if (obsP !== undefined && obsP.controlState === "destroyed") continue;
        ratesByPlanetId[p.planetId] = rate;
      }
      out.push({
        type: "galactic.declareTaxation",
        data: {
          provinceId: provId,
          taxRate: rate,
          ratesByPlanetId,
        },
      });
    }
  }

  return out;
}

type Draft = Readonly<Record<string, unknown>>;
type Drafts = (rng?: AgentRng) => Iterable<Draft>;
const strings = (a: unknown): string[] => Array.isArray(a) ? a.filter(x => typeof x === "string") : [];
function uniqueIds(a: unknown): a is string[] {
  return Array.isArray(a) && new Set(a).size === a.length && strings(a).length === a.length;
}
function rotated<T>(list: readonly T[], rng?: AgentRng): readonly T[] {
  if (!rng || list.length < 2) return list;
  const i = rng.nextInt(list.length);
  return [...list.slice(i), ...list.slice(0, i)];
}

// A random traversal visits one branch per member before yielding a sample.
// The deterministic traversal preserves observation order within each subset.
function* subsets(ids: readonly string[], rng?: AgentRng, min = 0, max = ids.length,
  weight: (id: string) => number = () => 1): Generator<string[]> {
  const chosen: string[] = [];
  function* visit(i: number, left: number): Generator<string[]> {
    if (left < 0 || chosen.length + ids.length - i < min) return;
    if (i === ids.length || !left) {
      if (chosen.length >= min) yield [...chosen];
      return;
    }
    const id = ids[i]!;
    const first = rng && rng.nextInt(2);
    if (!first) yield* visit(i + 1, left);
    chosen.push(id);
    yield* visit(i + 1, left - weight(id));
    chosen.pop();
    if (first) yield* visit(i + 1, left);
  }
  yield* visit(0, max);
}

function lazySpace(type: string, drafts: Drafts, valid: (data: Draft) => boolean,
  count?: () => number): LegalActionSpace {
  function* candidates(rng?: AgentRng) {
    for (const data of drafts(rng)) if (valid(data)) yield { type, data };
  }
  return {
    contains: action => action.type === type && !!action.data && !Array.isArray(action.data) &&
      typeof action.data === "object" && !Object.keys(action.data).some(k => k.startsWith("_")) && valid(action.data),
    enumerate(limit = Infinity) {
      if (limit !== Infinity && (!Number.isInteger(limit) || limit < 0)) throw new RangeError("Invalid limit");
      const result: ActionPayload[] = [];
      const seen = new Set<string>();
      if (limit) for (const a of candidates()) {
        const key = canonicalStringify(a.data);
        if (!seen.has(key)) { seen.add(key); result.push(a); }
        if (result.length >= limit) break;
      }
      return result;
    },
    sample(rng) {
      const first = candidates(rng).next();
      if (first.done) throw new RangeError("Cannot sample an empty action space");
      return first.value;
    },
    categories() {
      // Composite drafts may normalize to the same action. Count distinct
      // payloads without retaining the action array.
      let n: number;
      if (count) n = count();
      else {
        const keys = new Set<string>();
        for (const action of candidates()) keys.add(canonicalStringify(action.data));
        n = keys.size;
      }
      return n ? [{ category: type, count: n }] : [];
    },
  };
}

function union(spaces: readonly LegalActionSpace[]): LegalActionSpace {
  return {
    contains: a => spaces.some(s => s.contains(a)),
    enumerate(limit) {
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) throw new RangeError("Invalid limit");
      const result: ActionPayload[] = [];
      for (const s of spaces) {
        if (result.length === limit) break;
        for (const a of s.enumerate(limit === undefined ? undefined : limit - result.length)) result.push(a);
      }
      return result;
    },
    sample(rng) {
      for (const s of rotated(spaces, rng)) if (s.enumerate(1).length) return s.sample(rng);
      throw new RangeError("Cannot sample an empty action space");
    },
    categories() {
      const counts = new Map<string, number>();
      for (const s of spaces) for (const c of s.categories()) counts.set(c.category, (counts.get(c.category) ?? 0) + c.count);
      return [...counts].map(([category, count]) => ({ category, count }));
    },
  };
}

// Index exact-weight subsets by suffix counts, including unreachable sums.
function weightedSubsets(ids: readonly string[], weights: Map<string, number>, target: number) {
  const memo = new Map<number, Map<number, bigint>>();
  function ways(i: number, left: number): bigint {
    if (!left) return 1n;
    if (left < 0 || i === ids.length) return 0n;
    const row = memo.get(i) ?? new Map<number, bigint>();
    memo.set(i, row);
    if (!row.has(left)) row.set(left, ways(i + 1, left - weights.get(ids[i]!)!) + ways(i + 1, left));
    return row.get(left)!;
  }
  const total = ways(0, target);
  function at(rank: bigint) {
    let left = target;
    const unitIds: string[] = [];
    for (const [i, id] of ids.entries()) {
      if (!left) break;
      const take = ways(i + 1, left - weights.get(id)!);
      if (rank < take) { unitIds.push(id); left -= weights.get(id)!; }
      else rank -= take;
    }
    return unitIds;
  }
  return { total, *choices(rng?: AgentRng) {
    if (!total) return;
    if (rng) yield at(sampleRank(rng, total));
    else for (let i = 0n; i < total; i++) yield at(i);
  } };
}

function lossSpace(type: string, ids: readonly string[], weights: Map<string, number>, target: number) {
  const { total, choices } = weightedSubsets(ids, weights, target);
  if (!total) return createLegalActionSpace([]);
  return lazySpace(type, function* (rng) {
    for (const unitIds of choices(rng)) yield { unitIds };
  }, d => onlyKeys(d, "unitIds") && uniqueIds(d["unitIds"]) &&
    d["unitIds"].reduce((n, id) => n + (weights.get(id) ?? NaN), 0) === target, () => Number(total));
}

type Items = ReturnType<typeof listEligibleViewerItems>;
function* declarations(items: Items, modes: boolean, rng?: AgentRng): Generator<Draft> {
  const ids = [...new Set(items.map(i => i.possessionId))];
  const selected: string[] = [];
  const explicit: Record<string, string> = {};
  function* visit(i: number): Generator<Draft> {
    if (i === ids.length) {
      yield { ...(selected.length && { declaredItemIds: [...selected] }),
        ...(Object.keys(explicit).length && { declaredItemModes: { ...explicit } }) };
      return;
    }
    const id = ids[i]!;
    const alternatives = modes ? items.filter(m => m.possessionId === id).map(m => m.modeId) : [];
    for (const mode of rotated([null, undefined, ...alternatives], rng)) {
      if (mode !== null) selected.push(id);
      if (mode !== undefined && mode !== null) explicit[id] = mode;
      yield* visit(i + 1);
      delete explicit[id];
      if (mode !== null) selected.pop();
    }
  }
  yield* visit(0);
}
function validItems(data: Draft, items: Items, modes: boolean) {
  const ids = data["declaredItemIds"] === undefined ? [] : data["declaredItemIds"];
  const selected = data["declaredItemModes"];
  return uniqueIds(ids) && ids.every(id => items.some(i => i.possessionId === id)) &&
    (selected === undefined || (modes && !!selected && typeof selected === "object" && !Array.isArray(selected) &&
      Object.entries(selected).every(([id, mode]) => ids.includes(id) &&
        items.some(i => i.possessionId === id && i.modeId === mode))));
}

function targetSpace(ctx: Draft) {
  if ("subvertOptions" in ctx && !Array.isArray(ctx["subvertOptions"])) return createLegalActionSpace([]);
  const eligible = strings(ctx["eligibleTargetIds"]);
  const subvert = Array.isArray(ctx["subvertOptions"]);
  const field = subvert || ctx["targetKind"] === "unit" ? "unitIds" : "operativeIds";
  const options = (Array.isArray(ctx["subvertOptions"]) ? ctx["subvertOptions"] : [{ count: ctx["requiredCount"], unitIds: eligible }])
    .filter(g => g && Number.isSafeInteger(g.count) && g.count > 0 && g.count <= 250)
    .map(g => ({ n: Number(g.count), ids: [...new Set(strings(g.unitIds).filter(id => eligible.includes(id)))] }))
    .filter(g => g.ids.length >= g.n);
  return lazySpace("missions.chooseTarget", function* (rng) {
    for (const g of rotated(options, rng)) for (const ids of subsets(g.ids, rng, g.n, g.n)) yield { [field]: ids };
  }, d => {
    if (!subvert && ctx["requiredCount"] === 1 && onlyKeys(d, "targetId") && typeof d["targetId"] === "string")
      return eligible.includes(d["targetId"]);
    const ids = d[field];
    return onlyKeys(d, field) && uniqueIds(ids) && options.some(g => ids.length === g.n && ids.every(id => g.ids.includes(id)));
  }, options.length === 1 ? () => {
    const { ids, n } = options[0]!;
    let ways = 1n;
    for (let i = 1; i <= n; i++) ways = ways * BigInt(ids.length + 1 - i) / BigInt(i);
    return Number(ways);
  } : undefined);
}

// Compile each predicate once per actor. A supporting mission occupies one
// operative or the camp. Removing two carriers therefore costs two set probes
// per group predicate, independent of the roster size.
function provinceMissions(obs: ObservedStateV2, rules: PublicRules, view: ObservedState, ctx: Draft,
  builder: ActionBuilder) {
  const { catalog } = rules, role = obs.viewerRole;
  const sites = obs.planets.flatMap(planet => planet.environs.flatMap(env => {
    if ((ctx["environId"] && ctx["environId"] !== env.id) ||
        (Array.isArray(ctx["eligibleEnvironIds"]) && !ctx["eligibleEnvironIds"].includes(env.id)) ||
        strings(ctx["completedEnvironIds"]).includes(env.id)) return [];
    const members = env.operatives.filter(o => o.role === role && o.lane === "mission_stack" && !o.disabledThisPhase &&
      (!Array.isArray(ctx["eligibleOperativeIds"]) || ctx["eligibleOperativeIds"].includes(o.id))).map(o => o.id);
    const camp = role === "insurgent" && env.hasInsurgentCamp && obs.turn >= (env.campUsableTurn ?? 0) &&
      (!Array.isArray(ctx["usableCampEnvironIds"]) || ctx["usableCampEnvironIds"].includes(env.id));
    const targets = env.operatives.filter(o => o.role !== role && (o.lane === "military_stack" ||
      (o.lane === "mission_stack" && o.detected))).map(o => o.id);
    const missions = catalog.missions.filter(m => m.role === role && m.availableTiers.includes("province") &&
      (m.locationScope ?? "environ") === "environ" && !["H", "Q"].includes(m.code) &&
      (m.code !== "A" || targets.length) && !strings(ctx["excludedMissionCodes"]).includes(m.code) &&
      !env.missionGroups.some(g => !g.aborted && g.role === role && g.missionCode === m.code));
    const actors = [...members, ...(camp ? [null] : [])];
    type Actor = string | null;
    type Code = MissionDef["code"];
    type Test = (actor: Actor, removed: readonly Actor[], codes: readonly Code[], singleton?: boolean) => boolean;
    const tests = new Map<Code, Test>();
    const supported = new Map<Code, Set<Code>>();
    for (const m of missions) {
      const refs = new Set<Code>();
      supported.set(m.code, refs);
      const offered = (actor: Actor) => {
        const codes = actor === null ? ctx["eligibleCampMissionCodes"] : ctx["eligibleMissionCodes"];
        return (!Array.isArray(codes) || codes.includes(m.code)) &&
          (actor !== null || (m.allowedForCamp && CAMP_ALLOWED_MISSIONS.includes(m.code)));
      };
      function compile(c: Condition): Test {
        if (c.kind === "all_of" || c.kind === "any_of") {
          const children = c.conditions.map(compile);
          return (...args) => c.kind === "all_of" ? children.every(f => f(...args)) : children.some(f => f(...args));
        }
        if (c.kind === "not") {
          const child = compile(c.condition);
          return (...args) => !child(...args);
        }
        const check = (actor: Actor, codes?: readonly Code[]) => evaluateObservedCondition(c, view, catalog,
          planet as Parameters<typeof evaluateObservedCondition>[3], env, { role, environId: env.id, missionCode: m.code, isCamp: actor === null,
            memberIds: actor === null ? [] : [actor], ...(codes && { coAssignedCodesInEnviron: codes }),
            ...(typeof ctx["reservePoolNonEmpty"] === "boolean" && { reservePoolNonEmpty: ctx["reservePoolNonEmpty"] }),
            ...(typeof ctx["activeOperativesLteStartingCount"] === "boolean" &&
              { activeOperativesLteStartingCount: ctx["activeOperativesLteStartingCount"] }),
            ...(role === "insurgent" && typeof ctx["possessionDeckNonEmpty"] === "boolean" &&
              { possessionDeckNonEmpty: ctx["possessionDeckNonEmpty"] }) });
        if (c.kind === "co_assigned_mission_can_reach_loyalty") {
          for (const code of c.codes) if (code !== m.code) refs.add(code);
          if (check(null) === false) return () => false;
          const shifts = new Map(catalog.missions.filter(t => t.role === role).map(t => [t.code, t.maxLetters]));
          const existing = env.missionGroups.filter(g => !g.aborted && g.role === role).map(g => g.missionCode);
          const reachability = new Map<string, boolean>();
          return (_, __, codes) => {
            const key = codes.join(",");
            if (!reachability.has(key)) reachability.set(key, observedCondition(c, {
              role, loyalty: planet.loyalty as LoyaltyLevel | null, controlState: planet.controlState as PlanetControlState,
              coAssignedMaxShifts: Object.fromEntries([...existing, ...codes].map(k => [k, shifts.get(k) ?? 2])),
            }) === true);
            return reachability.get(key)!;
          };
        }
        const passing = new Set(actors.filter(actor => {
          const v = check(actor);
          return v === true || (v === "unknown" && offered(actor) &&
            (role === "hegemony" || Array.isArray(actor === null ? ctx["eligibleCampMissionCodes"] : ctx["eligibleMissionCodes"])));
        }));
        if (c.kind === "group_any_min_stat") return (actor, removed, _, singleton) => actor !== null &&
          (singleton ? passing.has(actor) : passing.size > removed.filter(a => passing.has(a)).length);
        return actor => passing.has(actor);
      }
      const predicates = m.assignPrerequisites.map(compile);
      tests.set(m.code, (actor, removed, codes, singleton) => offered(actor) && predicates.every(f => f(actor, removed, codes, singleton)));
    }
    const assignment = (code: Code, actor: Actor, others: readonly string[]): MissionAssignment => ({
      environId: env.id, missionCode: code, memberIds: actor === null ? [] : [actor, ...others],
      ...(actor === null && { isCamp: true }), ...(code === "A" && { targetOperativeId: targets[0]! }),
    });
    const witnesses: MissionAssignment[][] = [];
    const allowed = new Map<Code, Set<Actor>>();
    for (const [code, test] of tests) {
      const refs = [...supported.get(code)!].filter(c => tests.has(c));
      const pairs = refs.flatMap((c, i) => refs.slice(i + 1).map(d => [c, d]));
      const viable = new Set<Actor>();
      for (const actor of actors) {
        plans: for (const codes of [[], ...refs.map(c => [c]), ...pairs]) {
          for (const a of codes.length ? actors : [undefined]) for (const b of codes.length > 1 ? actors : [undefined]) {
            if (a === actor || b === actor || (a !== undefined && a === b)) continue;
            const carriers = [a, b].filter((v): v is Actor => v !== undefined);
            if (!test(actor, carriers, codes) || !carriers.every((owner, i) =>
              tests.get(codes[i]!)!(owner, [], [code, ...codes.filter((_, j) => j !== i)], true))) continue;
            viable.add(actor);
            witnesses.push([assignment(code, actor, members.filter(id => id !== actor && !carriers.includes(id))),
              ...carriers.map((owner, i) => assignment(codes[i]!, owner, []))]);
            break plans;
          }
        }
      }
      if (viable.size) allowed.set(code, viable);
    }
    return [{ env, members, targets, allowed, assignment, witnesses }];
  }));
  const sitesById = new Map(sites.map(site => [site.env.id, site]));
  function valid(d: Draft) {
    if (d["pass"] === true) return onlyKeys(d, "pass");
    if ("assignments" in d && (!onlyKeys(d, "assignments", "declaredPossessionIds", "declaredItemIds") ||
        !Array.isArray(d["assignments"]) || !d["assignments"].length)) return false;
    if (!("assignments" in d) && !onlyKeys(d, "environId", "missionCode", "isCamp", "memberIds",
        "location", "sovereignIds", "targetOperativeId", "declaredItemIds", "declaredPossessionIds")) return false;
    const result = builder.build(d);
    const groups = result?.payload["assignments"];
    return Array.isArray(groups) && groups.length > 0 && groups.every(g => {
      if (g.location) return !ctx["environId"];
      const site = sitesById.get(g.environId);
      return !!site && site.allowed.get(g.missionCode)?.has(g.isCamp ? null : g.memberIds?.[0]) &&
        strings(g.memberIds).every(id => site.members.includes(id));
    });
  }
  function* plans(site: typeof sites[number], rng?: AgentRng): Generator<Draft> {
    const { members, allowed, targets, assignment, env } = site;
    const codes = [...allowed.keys()];
    const sovereigns = provinceSovereigns(view, role).filter(s => !s.host && s.environId === env.id &&
      catalog.sovereigns?.some(t => t.id === s.id && t.homeEnvironId === env.id)).map(s => s.id);
    function* extend(start: number, free: string[], camp: boolean, sov: string[], prior: MissionAssignment[]): Generator<Draft> {
      for (const code of rotated(codes.slice(start), rng)) for (const actor of rotated([...allowed.get(code)!], rng)) {
        if (actor === null ? !camp : !free.includes(actor)) continue;
        for (const rest of subsets(actor === null ? [] : free.filter(id => id !== actor), rng)) {
          const base = assignment(code, actor, rest);
          const items = listEligibleViewerItems(view, catalog, role, ["on_declare_mission", "passive"],
            { environId: env.id, assignmentCode: code, members: base.memberIds, ownerOperativeIds: new Set(base.memberIds) });
          const ids = catalog.possessions.filter(p => items.some(i => i.possessionId === p.id)).map(p => p.id);
          for (const declaredPossessionIds of subsets(ids, rng)) for (const sovereignIds of subsets(actor ? sov : [], rng))
            for (const target of code === "A" ? targets : [null]) {
              const group = { ...base, ...(declaredPossessionIds.length && { declaredPossessionIds }),
                ...(sovereignIds.length && { sovereignIds }), ...(target && { targetOperativeId: target }) };
              const assignments = [...prior, group];
              yield { assignments };
              yield* extend(codes.indexOf(code) + 1, free.filter(id => !base.memberIds.includes(id)),
                camp && actor !== null, sov.filter(id => !sovereignIds.includes(id)), assignments);
            }
        }
      }
    }
    yield* extend(0, members, true, sovereigns, []);
  }
  return lazySpace("missions.assign", function* (rng) {
    if (!rng || rng.nextInt(8) === 0) yield { pass: true };
    for (const site of rotated(sites, rng)) {
      if (rng) {
        // Try a bounded number of randomized plans before a certified witness.
        let budget = 16;
        for (const d of plans(site, rng)) { yield d; if (!--budget) break; }
        for (const assignments of rotated(site.witnesses, rng)) yield { assignments };
      } else {
        for (const assignments of site.witnesses) yield { assignments };
        yield* plans(site);
      }
    }
    if (!ctx["environId"]) for (const box of Object.values(obs.orbits ?? {})) {
      for (const op of box.operatives) if (op.role === role && op.transportId)
        yield { assignments: [{ missionCode: "J", memberIds: [op.id], location: { kind: "orbit", planetId: box.planetId } }] };
    }
    if (rng) yield { pass: true };
  }, valid);
}

function provincePrompt(obs: ObservedStateV2, rules: PublicRules, prompt: ActivePromptHint): LegalActionSpace | undefined {
  const { kind } = prompt, role = obs.viewerRole, { catalog } = rules;
  const envs = obs.planets.flatMap(p => p.environs);
  const selection = obs.missionSelectionContinuation;
  const selected = selection?.selectedEnvironId ?? prompt.context["environId"];
  const ctx: Draft = { ...(kind.startsWith("missions.") && selection), ...(kind.startsWith("opcombat.") && obs.operativeCombatContinuation), ...prompt.context,
    ...(kind === "missions.assign" && typeof selected === "string" &&
      { ...selection?.missionCodesByEnviron?.[selected], environId: selected }),
    ...(kind.startsWith("hq.") && !prompt.context["eligibleEnvironIds"] &&
      { eligibleEnvironIds: eligibleHqDestinations(obs, rules).map(e => e.id) }) };
  if (kind === "missions.chooseEnviron") {
    const ids = strings(ctx["remainingEnvironIds"] ?? ctx["eligibleEnvironIds"] ??
      (ctx["stage"] === "resolve_existing" ? envs.filter(e => e.missionGroups.some(g => !g.aborted && g.role === role)) : envs)
        .map(e => e.id));
    return createLegalActionSpace([
      ...ids.filter(id => ctx["stage"] === "resolve_existing" || !strings(ctx["completedEnvironIds"]).includes(id))
        .map(environId => ({ type: kind, data: { environId } })),
      ...(ctx["stage"] === "resolve_existing" || ctx["canPass"] === false ? [] : [{ type: kind, data: { pass: true } }]),
    ]);
  }
  if (kind === "missions.bonusOrder") {
    const remaining = obs.missionDraw?.remainingBonusGroupIds ?? ctx["remainingBonusGroupIds"] ?? ctx["groupIds"] ??
      envs.find(e => e.id === (ctx["environId"] ?? obs.missionDraw?.environId))?.missionGroups
        .filter(g => g.role === role && !g.aborted && !g.isCamp).map(g => g.id);
    const blocked = ctx["blockBonusDraws"] || (obs.missionDraw as Draft | undefined)?.["blockBonusDraws"];
    return bonusOrderSpace(blocked ? [] : [...new Set(strings(remaining))]);
  }
  if (kind === "missions.chooseTarget" && (ctx["targetKind"] === "unit" || ctx["requiredCount"] !== undefined || "subvertOptions" in ctx))
    return targetSpace(ctx);
  if (kind === "opcombat.allocateWounds") {
    const n = ctx["requiredWounds"], targets = [...new Set(strings(ctx["targetOperativeIds"]))];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 100 && (targets.length || !n)
      ? woundAllocationSpace(targets, n) : createLegalActionSpace([]);
  }
  if (!TIER2_DECISION_KINDS.some(k => k === kind) && !["ops.move", "reaction.move", "search.declare",
    "search.respond", "opcombat.engage", "opcombat.posture", "combat.declare", "combat.nameLeader",
    "missions.assign", "missions.chooseTarget", "turn.heal", "item.respond"].includes(kind)) return;

  // The intent kernel reads the same public fields from a seat snapshot.
  const consumed = new Set([...obs.consumedSearcherIds ?? [], ...strings((obs as unknown as Draft)["searchersConsumedThisPhase"]), ...strings(ctx["consumedSearcherIds"]),
    ...strings(ctx["searchersConsumedThisPhase"])]);
  const view = { ...obs, turnContext: { activeTurnRole: obs.activeTurnRole },
    searchersConsumedThisPhase: [...consumed], eliminatedOperativeCountsByRole: obs.eliminatedOperativesByRole,
    hqSearchGroupsUsedThisPhase: [...strings((obs as unknown as Draft)["hqSearchGroupsUsedThisPhase"]),
      ...obs.resolvedSearchKeys?.filter(k => k.includes("::hq_sweep::")).map(k => k.replace("::hq_sweep::", "::")) ?? []],
    ...(obs.closedHqSweepEnvironIds !== undefined
      ? { closedHqSweepEnvironIds: [...obs.closedHqSweepEnvironIds] }
      : {}) } as unknown as ObservedState;
  const legal = createIntentKernel().legalFor(view, { kind, role, promptId: "", context: ctx }, catalog);
  if (legal.mode === "enumerated") return wrapLegacyLegalActionSet(legal);
  const builder = legal.builder;
  if (kind === "missions.assign") {
    if (selection?.stage === "resolve_existing" || selection?.stage === "resolving") return createLegalActionSpace([]);
    return provinceMissions(obs, rules, view, ctx, builder);
  }
  const options = builder.describe({}).options.flatMap(o => o.enabled && o.data ? [o.data] : []);
  const env = envs.find(e => e.id === ctx["environId"]);
  const active = (o: ObservedEnvironV2["operatives"][number]) => o.role === role && !o.disabledThisPhase &&
    (o.lane === "military_stack" || o.lane === "mission_stack");
  const searchers = (e: ObservedEnvironV2) => e.operatives.filter(o => active(o) && !consumed.has(o.id) &&
    (kind !== "hq.sweep" || !Array.isArray(ctx["searcherIds"]) || ctx["searcherIds"].includes(o.id))).map(o => o.id);
  const defenders = strings(ctx["defenderIds"]);
  const defendingOps = env?.operatives.filter(o => active(o) && defenders.includes(o.id)).map(o => o.id) ?? [];
  const defendingSovereigns = catalog.sovereigns?.filter(t => defenders.includes(t.id) &&
    provinceSovereigns(view, role).some(s => s.id === t.id && s.environId === ctx["environId"])).map(t => t.id) ?? [];
  const eligible = normalizeProvinceActiveDefenders([...defendingOps, ...defendingSovereigns], defendingOps, defendingSovereigns);
  const modes = kind.startsWith("opcombat.") || kind.startsWith("search.");
  const movement = ["ops.move", "space.hyperjump", "reaction.move", "province.orbitalRescue"].includes(kind);
  const triggers = movement ? ["on_detection_check", "passive"] :
    kind.startsWith("search.") || kind === "hq.sweep" ? ["on_search_attempt", "passive"] :
    kind.startsWith("opcombat.") ? ["on_character_combat", "passive"] :
    ["combat.declare", "combat.nameLeader", "space.nameLeader"].includes(kind) ? ["on_military_combat", "passive"] : [];
  const available = triggers.length ? listEligibleViewerItems(view, catalog, role, triggers, {
    ...(env && !movement && { environId: env.id }),
    ...(typeof ctx["planetId"] === "string" && { planetId: ctx["planetId"] }),
    ...(kind === "search.respond" && {
      allowedLanes: ["mission_stack"],
      ...(catalog.ruleset.tier === "province" && { ownerOperativeIds: provinceSearchOwners(env, role, ctx["targetGroupId"]) }),
    }),
  }) : [];
  function participants(d: Draft): readonly string[] | undefined {
    if (kind === "search.declare") return strings(d["searcherIds"] ?? [d["leaderId"]]);
    if (kind === "hq.sweep") return strings(d["operativeIds"]);
    if (kind === "opcombat.posture") return d["activeDefenderIds"] === undefined ? eligible : strings(d["activeDefenderIds"]);
    if (kind === "opcombat.engage") return ctx["source"] === "squad" ? [] :
      Array.isArray(ctx["attackerIds"]) ? strings(ctx["attackerIds"]) : undefined;
    if (movement) return [...strings([d["pilotId"], d["operativeId"]]), ...strings(d["passengerIds"]), ...strings(d["escortOperativeIds"])];
    return undefined;
  }
  function itemsFor(d: Draft): Items {
    if (d["pass"] || d["mode"] === "foot" || d["unitId"] || (kind === "combat.declare" && ctx["stage"] === "determined_assault")) return [];
    const owners = participants(d);
    return available.filter(i => (!owners || owners.includes(i.ownerOperativeId)) &&
      (kind !== "search.respond" || builder.build({ declaredItemIds: [i.possessionId] })));
  }
  const areas = [
    ...envs.map(e => ({ stack: e, planetId: e.planetId, origin: { kind: "environ", environId: e.id } })),
    ...Object.values(obs.orbits ?? {}).map(stack => ({ stack, planetId: stack.planetId,
      origin: { kind: "orbit", planetId: stack.planetId } })),
  ];
  const used = new Set(kind === "reaction.move" ? strings(ctx["usedMoverIds"]) :
    [...obs.movedOperativeIds ?? [], ...strings(ctx["movedEntityIds"])]);
  const seats = (op: ObservedEnvironV2["operatives"][number]) => 1 + (op.ownedPossessionIds ?? []).filter(id =>
    catalog.possessions.find(p => p.id === id)?.classificationByProfile?.[rules.ruleset.corrections.possessionClassification]
      ?.countsAsPassenger).length;
  function boarding(area: typeof areas[number], pilotId: unknown) {
    const pilot = area.stack.operatives.find(o => o.id === pilotId && active(o) && !used.has(o.id));
    const ship = catalog.transports.find(t => t.id === pilot?.transportId);
    if (!pilot || !ship) return;
    const candidates = area.stack.operatives.filter(o => o.id !== pilotId && active(o) && !o.transportId &&
      !used.has(o.id) && (kind === "reaction.move" || o.lane === "mission_stack"));
    const weights = new Map(candidates.map(o => [o.id, seats(o)]));
    return { pilot, ship, weights, capacity: ship.passengers - seats(pilot) - Number(kind === "province.orbitalRescue") };
  }
  const destinations = strings(ctx["eligibleDestinationIds"] ?? ctx["remainingDestinations"]);
  function reaction(d: Draft) {
    if (!onlyKeys(d, "operativeId", "transportId", "destinationEnvironId", "passengerIds", "targetLane", "declaredItemIds") ||
        (d["targetLane"] !== undefined && !["mission_stack", "military_stack"].includes(String(d["targetLane"])))) return false;
    const dest = envs.find(e => e.id === d["destinationEnvironId"] && destinations.includes(e.id));
    const area = areas.find(a => a.planetId === dest?.planetId && a.stack !== dest &&
      a.stack.operatives.some(o => o.id === d["operativeId"]));
    const party = area && boarding(area, d["operativeId"]);
    const ids = d["passengerIds"] === undefined ? [] : d["passengerIds"];
    return !!party && party.ship.id === d["transportId"] && !party.pilot.transportDamaged &&
      (resolveCharacterDef(catalog, party.pilot)?.navigation ?? 0) >= 1 &&
      uniqueIds(ids) && ids.reduce((n, id) => n + (party.weights.get(id) ?? Infinity), 0) <= party.capacity;
  }
  function valid(d: Draft): boolean {
    if (kind === "opcombat.engage" || kind === "opcombat.posture") {
      const frozen = ctx["declaredItemModes"] as Draft | undefined;
      if (frozen && d["declaredItemModes"] && Object.entries(d["declaredItemModes"]).some(([id, mode]) =>
        Object.hasOwn(frozen, id) && frozen[id] !== mode)) return false;
    }
    if (kind === "opcombat.posture") {
      const ids = d["activeDefenderIds"];
      if (!onlyKeys(d, "activeDefenderIds", "breakOff", "declaredItemIds", "declaredItemModes") ||
          (ids !== undefined && (!uniqueIds(ids) || (!ids.length && eligible.length) || ids.some(id => !eligible.includes(id))))) return false;
    }
    if (kind === "search.declare" && !d["pass"] && (!onlyKeys(d, "environId", "searchType", "leaderId", "searcherIds",
        "declaredItemIds", "declaredItemModes") || (d["environId"] !== undefined && d["environId"] !== ctx["environId"]) ||
        (d["searchType"] === "military" ? d["searcherIds"] !== undefined : d["leaderId"] !== undefined))) return false;
    if (kind === "space.recoverDrift" && ("declaredItemIds" in d || "declaredItemModes" in d)) return false;
    const nested = d["mover"];
    if (nested && typeof nested === "object") {
      if ("declaredItemIds" in d || "declaredItemModes" in d) return false;
      if ("declaredItemIds" in nested && (kind !== "space.hyperjump" && kind !== "ops.move" ||
          !validItems(nested as Draft, itemsFor(nested as Draft), false))) return false;
    }
    if (triggers.length && !validItems(d, itemsFor(d), modes)) return false;
    if (kind === "reaction.move") {
      if (!onlyKeys(d, "pass", "unitId", "operativeId", "transportId", "passengerIds", "destinationEnvironId",
          "targetLane", "declaredItemIds")) return false;
      if (d["pass"]) return d["pass"] === true && onlyKeys(d, "pass");
      if (d["transportId"] !== undefined) return reaction(d);
      if (d["passengerIds"] !== undefined) return false;
    }
    if (kind === "ops.move" && d["mode"] !== "foot" && !nested && "declaredItemIds" in d) {
      const { declaredItemIds, ...base } = d;
      return !!d["pilotId"] && !!builder.build(base);
    }
    if (kind === "province.orbitalRescue" && d["pilotId"]) {
      const area = areas.find(a => a.stack.operatives.some(o => o.id === d["pilotId"]));
      const party = area && boarding(area, d["pilotId"]);
      const passengers = d["passengerIds"];
      if (!party || !uniqueIds(passengers) ||
          passengers.reduce((n, id) => n + (party.weights.get(id) ?? Infinity), 0) > party.capacity) return false;
      const { declaredItemIds, ...base } = d;
      return !!builder.build(base);
    }
    return !!builder.build(d);
  }

  function* flights(rng?: AgentRng): Generator<Draft> {
    for (const area of rotated(areas, rng)) {
      const { origin, stack, planetId } = area;
      const from = catalog.systems.find(s => s.planets.some(p => p.id === planetId));
      const units = stack.military.flatMap(m => m.kind === "revealed_unit" && m.role === role && m.mobile &&
        m.status !== "loaded_cargo" && !obs.movedUnitIds?.includes(m.unitId) ? [m.unitId] : []);
      const ops = stack.operatives.filter(o => active(o) && !used.has(o.id));
      for (const system of rotated(catalog.systems, rng)) for (const planet of rotated(system.planets, rng)) {
        if (!from || (kind === "space.hyperjump") !== (from.id !== system.id) ||
            (from.id !== system.id && !findShortestSpaceRoute(catalog.systems, from.id, system.id).reachable)) continue;
        const ends = [{ kind: "orbit", planetId: planet.id }, ...planet.environs.map(e =>
          ({ kind: "environ", planetId: planet.id, environId: e.id }))];
        for (const destination of rotated(ends, rng)) {
          const target = "environId" in destination ? destination.environId : undefined;
          if (target ? ("environId" in origin && target === origin.environId) :
              origin.kind === "orbit" && planet.id === planetId) continue;
          const route = kind === "space.hyperjump" ? { fromSystemId: from.id, toSystemId: system.id, destination } :
            { origin, destination };
          if (kind === "landing.surfaceMove") {
            if (target && planet.id === planetId) for (const landingUnitIds of subsets(units, rng, 1)) {
              for (const accompanyingOperativeIds of subsets(ops.map(o => o.id), rng)) {
                const escortTransportIds = ops.flatMap(o => o.transportId && accompanyingOperativeIds.includes(o.id) ? [o.transportId] : []);
                yield { planetId, origin, targetEnvironId: target, landingUnitIds, accompanyingOperativeIds, escortTransportIds };
              }
            }
            continue;
          }
          if (kind === "space.move" && target && planet.id === planetId && origin.kind === "environ") continue;
          if (kind === "space.hyperjump" || kind === "space.move") {
            const escorts = ops.map(o => o.id);
            for (const unitIds of subsets(units, rng, 1)) for (const escortOperativeIds of subsets(escorts, rng)) {
              const escortTransportIds = ops.flatMap(o => o.transportId && escortOperativeIds.includes(o.id) ? [o.transportId] : []);
              const mover = { kind: "military_stack", unitIds, escortOperativeIds, escortTransportIds };
              yield { ...route, mover };
              if (kind === "space.hyperjump" && role === "hegemony") yield { ...route, mover: { ...mover, useConcealedNav2: true } };
            }
            if (kind === "space.move") continue;
          }
          if (kind === "ops.move" && target && planet.id === planetId && "environId" in origin)
            for (const passengerIds of subsets(ops.filter(o => o.lane === "mission_stack").map(o => o.id), rng, 1))
              yield { mode: "foot", originEnvironId: origin.environId, destinationEnvironId: target, passengerIds };
          if (kind === "reaction.move" && (!target || !destinations.includes(target) || planet.id !== planetId)) continue;
          for (const op of ops) {
            const party = boarding(area, op.id);
            if (!party || (resolveCharacterDef(catalog, op)?.navigation ?? 0) <= 0) continue;
            const { weights, capacity } = party;
            for (const passengerIds of subsets([...weights.keys()], rng, 0, capacity, id => weights.get(id)!)) {
              const transportId = op.transportId;
              if (kind === "reaction.move") yield { operativeId: op.id, destinationEnvironId: target, transportId, passengerIds };
              else yield { ...route, mover: { kind: "personal_transport", pilotId: op.id, passengerIds, transportId } };
            }
          }
        }
      }
    }
  }

  function* bases(rng?: AgentRng): Generator<Draft> {
    const planetId = ctx["planetId"], battleId = ctx["battleId"], units = strings(ctx["eligibleUnitIds"]);
    if (kind === "search.declare" || kind === "hq.sweep") {
      const sweep = kind === "hq.sweep";
      if (!rng || !rng.nextInt(4)) yield { pass: true };
      for (const e of rotated(sweep ? envs : env ? [env] : [], rng)) {
        const environId = e.id;
        const ids = searchers(e);
        if (sweep && (!rng || !rng.nextInt(5))) yield { pass: true, environId };
        const remaining = strings(ctx["remainingSearchTypes"] ?? ["military", "operative"]);
        if ((sweep || remaining.includes("military")) && (!rng || !ids.length || !rng.nextInt(2))) {
          if (sweep) yield { environId, mode: "military" };
          else for (const leaderId of rotated([null, ...ids], rng)) yield { environId, searchType: "military", leaderId };
        }
        if (ids.length && (sweep || remaining.includes("operative"))) {
          const draft = (group: string[]) => sweep ? { environId, mode: "character", operativeIds: group } :
            { environId, searchType: "operative", searcherIds: group };
          if (valid(draft([ids[0]!]))) for (const group of subsets(ids, rng, 1)) yield draft(group);
        }
      }
      if (rng) yield { pass: true };
      return;
    }
    if (kind === "search.respond") { yield { declaredItemIds: [] }; return; }
    if (kind === "opcombat.posture") {
      for (const breakOff of rotated(["none", "inactive_only", "all"], rng)) {
        if (!builder.build({ breakOff })) continue;
        for (const activeDefenderIds of subsets(eligible, rng, Number(!!eligible.length))) yield { breakOff, activeDefenderIds };
      }
      return;
    }
    for (const d of rotated(options, rng)) {
      if (rng && d["pass"] && rng.nextInt(4)) continue;
      if (kind === "hq.initiateRelocation" && d["relocate"] === true) {
        for (const attemptBreakOffOnDeparture of [false, true]) for (const attemptBreakOffOnArrival of [false, true])
          yield { ...d, attemptBreakOffOnDeparture, attemptBreakOffOnArrival };
      }
      if (kind === "reaction.move" && d["unitId"]) {
        for (const a of areas) if (a.stack.military.some(m => m.kind === "revealed_unit" && m.unitId === d["unitId"]))
          for (const o of a.stack.operatives) if (active(o)) yield { ...d, operativeId: o.id };
      }
      if (kind === "province.orbitalRescue" && d["pilotId"]) {
        const area = areas.find(a => a.stack.operatives.some(o => o.id === d["pilotId"]));
        const party = area && boarding(area, d["pilotId"]);
        if (party) for (const passengerIds of subsets([...party.weights.keys()], rng, 0, party.capacity,
          id => party.weights.get(id)!)) yield { ...d, passengerIds };
      } else if (kind === "hq.initiateRelocation" && d["pass"]) yield { relocate: false };
      else yield d;
    }
    switch (kind) {
      case "space.move": case "space.hyperjump": case "ops.move": case "landing.surfaceMove": case "reaction.move":
        yield* flights(rng);
        break;
      case "space.recoverDrift":
        for (const stack of obs.driftStacks ?? []) {
          const unitIds = stack.military.flatMap(m => m.kind === "revealed_unit" && m.role === role &&
            m.status !== "loaded_cargo" ? [m.unitId] : []);
          const movers = [{ kind: "military_stack", unitIds }, ...stack.operatives.filter(o => active(o) && o.transportId)
            .map(o => ({ kind: "personal_transport", pilotId: o.id, transportId: o.transportId,
              passengerIds: stack.operatives.filter(x => x.role === role && x.id !== o.id).map(x => x.id) }))];
          for (const mover of movers) for (const sys of catalog.systems) for (const p of sys.planets)
            for (const destination of [{ kind: "orbit", planetId: p.id }, ...p.environs.map(e =>
              ({ kind: "environ", planetId: p.id, environId: e.id }))]) yield { mover, targetSystemId: sys.id, destination };
        }
        break;
      case "space.loadTransport": case "space.unloadTransport":
        for (const e of envs) for (const m of e.military) if (m.kind === "revealed_unit")
          for (const groundUnitId of kind === "space.unloadTransport" ? m.loadedGroundUnitIds ?? [] :
            e.military.flatMap(u => u.kind === "revealed_unit" ? [u.unitId] : []))
            yield { carrierUnitId: m.unitId, groundUnitId };
        break;
      case "space.transferCharacters":
        for (const area of areas) for (const op of area.stack.operatives) {
          const operativeId = op.id;
          yield { operativeId, destination: { kind: area.origin.kind === "orbit" ? "orbit_detach" : "mission_stack" } };
          for (const m of area.stack.military) if (m.kind === "revealed_unit")
            yield { operativeId, destination: { kind: "military_unit", unitId: m.unitId } };
        }
        break;
      case "province.purchaseUnits": case "province.summonSovereign": {
        const grant = kind === "province.summonSovereign";
        const source = obs.phase.startsWith("setup") ? "setup_fp" : role === "insurgent" ? "off_map_fp" : "turn_fp";
        const base = grant ? { role, sovereignId: ctx["sovereignId"], environId: ctx["environId"] } : { role, source };
        if (grant) yield { ...base, purchases: [] };
        const lines = catalog.units.flatMap(t => {
          const template = resolveEffectiveUnitTemplate(t, "province");
          if (template.role !== role || !template.availableTiers.includes("province")) return [];
          const terrains = grant ? [undefined] : template.purchasableEnvironTypes ?? [template.environAffinity];
          return terrains.map(environType => ({ unitTemplateId: t.id, ...(environType && { environType }) }));
        });
        function* purchase(start: number, prior: Draft[]): Generator<Draft> {
          for (let i = start; i < lines.length; i++) {
            const line = lines[i]!;
            for (let count = 1; count <= 250; count++) {
              const purchases = [...prior, { ...line, count }];
              const d = { ...base, purchases };
              if (!valid(d)) break;
              yield d;
              yield* purchase(i + 1, purchases);
            }
          }
        }
        yield* purchase(0, []);
        break;
      }
      case "space.nameLeader": yield { battleId, leaderId: null }; break;
      case "space.rakeFire": yield { planetId, fire: false, ...(ctx["crossingId"] !== undefined && { crossingId: ctx["crossingId"] }) }; break;
      case "space.combatPosture":
        yield { battleId, mode: "pdb_aid_for_fleet", usePdbAid: false };
        if (!ctx["mode"] || ctx["mode"] === "fleet_aid_for_pdb") for (const aidingUnitIds of subsets(units, rng, 1))
          yield { battleId, mode: "fleet_aid_for_pdb", aidingUnitIds };
        break;
      case "space.allocateLosses": {
        const source = ctx["lossSource"] ?? ctx["source"];
        const jump = (source as Draft | undefined)?.["kind"] === "hyperjump";
        const ceiling = Number(ctx["lossCeiling"] ?? ctx["lossBudget"]);
        if (!Number.isSafeInteger(ceiling) || ceiling < 0) return;
        const weights = new Map<string, number>();
        for (const stack of [...areas.map(a => a.stack), ...obs.driftStacks ?? []]) for (const m of stack.military) {
          if (m.kind !== "revealed_unit" || !units.includes(m.unitId)) continue;
          const t = catalog.units.find(u => u.id === m.templateId);
          if (t) weights.set(m.unitId, resolveEffectiveUnitTemplate(t, "province").spaceCombat);
        }
        const payload = (selectedUnitIds: string[]) => ({ ...(source ? { source } : { battleId }), selectedUnitIds });
        if (jump) {
          for (const ids of subsets(units, rng, ceiling, ceiling)) yield payload(ids);
        } else if (weights.size === units.length && (ctx["maxFeasibleRemoval"] !== undefined || ceiling <= 10000)) {
          let target = Number(ctx["maxFeasibleRemoval"]);
          if (ctx["maxFeasibleRemoval"] === undefined) {
            const mask = (1n << BigInt(ceiling + 1)) - 1n;
            let possible = 1n;
            for (const w of weights.values()) if (w > 0 && w <= ceiling) possible |= (possible << BigInt(w)) & mask;
            target = possible.toString(2).length - 1;
          }
          if (!Number.isSafeInteger(target) || target < 0 || target > ceiling) return;
          const choices = weightedSubsets(units, weights, target);
          for (const ids of choices.choices(rng)) yield payload(ids);
        } else {
          for (const ids of subsets(units, rng, 0, ceiling, id => weights.get(id) ?? 1)) yield payload(ids);
        }
        break;
      }
      case "landing.blockadeSelect": {
        const ids = strings(ctx["landingUnitIds"] ?? units);
        function* order(left: string[], prefix: string[]): Generator<Draft> {
          if (!left.length) yield { planetId, landingPriorityOrder: prefix };
          for (const id of rotated(left, rng)) yield* order(left.filter(k => k !== id), [...prefix, id]);
        }
        if (valid({ planetId, landingPriorityOrder: ids })) yield* order(ids, []);
        break;
      }
      case "landing.determinedAssault": case "combat.declare":
        if (kind !== "combat.declare" || ctx["stage"] === "determined_assault")
          for (const declare of [false, true]) yield { declare, ...(battleId !== undefined && { battleId }) };
        break;
      case "province.deployReinforcements": {
        const deploymentKinds = typeof ctx["deploymentKind"] === "string"
          ? [ctx["deploymentKind"]]
          : ["staged_purchase", "scheduled_reinforcement", "personal_off_map_manifest"];
        const instanceExtra = typeof ctx["instanceId"] === "string" ? { instanceId: ctx["instanceId"] } : {};
        const pool = units.length ? units : obs.setupPool?.map(u => u.id) ?? [];
        const stagedById = new Map(obs.setupPool?.map(u => [u.id, u]));
        const templatesById = new Map(catalog.units.map(t => [t.id, resolveEffectiveUnitTemplate(t, "province")]));
        const setupStage = obs.phase.startsWith("setup");
        const obsPlanetsById = new Map(obs.planets.map(p => [p.id, p]));
        const catalogPlanets = catalog.systems.flatMap(s => s.planets.map(p => ({ system: s, planet: p })));
        const envInfoById = new Map<string, {
          readonly planetId: string;
          readonly environType: string;
          readonly resourceStarred: boolean;
          readonly freeSlots: number;
          readonly hqEligible: boolean;
          readonly hasHegemonyMilitary: boolean;
        }>();
        const homes = new Set(Object.values(catalog.populationHomeworlds ?? {}).flat());
        for (const { system, planet } of catalogPlanets) {
          const obsP = obsPlanetsById.get(planet.id);
          for (const e of planet.environs) {
            const obsE = obsP?.environs.find(x => x.id === e.id);
            let usedSlots = 0;
            let hasHegemonyMilitary = false;
            for (const m of obsE?.military ?? []) {
              if (m.role === "hegemony") hasHegemonyMilitary = true;
              if (m.role !== role) continue;
              if (m.kind === "revealed_unit") {
                const t = templatesById.get(m.templateId);
                if (t?.unitClass !== "specialist_ambush") usedSlots += 1;
              } else {
                usedSlots += m.count;
              }
            }
            const hqEligible = !system.hqForbidden && !homes.has(planet.id) && e.isHqEligible !== false;
            envInfoById.set(e.id, {
              planetId: planet.id,
              environType: e.environType,
              resourceStarred: !!e.resourceStarred,
              freeSlots: Math.max(0, e.size - usedSlots),
              hqEligible,
              hasHegemonyMilitary,
            });
          }
        }
        const hqReserveCandidates: (string | null)[] =
          setupStage && role === "hegemony" && rules.ruleset.hqMode !== "disabled"
            ? [...envInfoById.entries()]
                .filter(([, info]) => info.hqEligible && !info.hasHegemonyMilitary)
                .map(([envId]) => envId)
            : [null];

        const destinations: Draft[] = obs.planets.flatMap(p => [
          ...p.environs.map(e => ({ kind: "environ", environId: e.id })),
          { kind: "orbit", planetId: p.id },
        ]);
        if (role === "insurgent") {
          const routes = [
            ...catalog.systems.flatMap(s => s.offMapEntryRoutes ?? []),
            ...catalog.entrySystems?.flatMap(s => s.routes) ?? [],
          ];
          for (const entry of routes) {
            if (entry.role && entry.role !== role) continue;
            for (const s of catalog.systems) {
              if (!findShortestSpaceRoute(catalog.systems, entry.entrySystemId, s.id).reachable) continue;
              for (const p of s.planets) {
                destinations.push({
                  kind: "off_map_entry",
                  entryRouteId: entry.routeId,
                  entrySystemId: entry.entrySystemId,
                  targetSystemId: s.id,
                  targetPlanetId: p.id,
                  destination: { kind: "orbit", planetId: p.id },
                });
              }
            }
          }
        }
        const insurgentHasControlled = obs.planets.some(
          v => v.controlState === "insurgent_controlled" || v.controlState === "rebellion",
        );
        const planetAllowedForOnMap = (planetId: string): boolean => {
          const obsP = obsPlanetsById.get(planetId);
          const entry = catalogPlanets.find(x => x.planet.id === planetId);
          if (!obsP || !entry) return true;
          if (setupStage) {
            return obsP.controlState === `${role}_controlled` ||
              (role === "insurgent" && obsP.controlState === "rebellion") ||
              (role === "insurgent" && !insurgentHasControlled &&
                catalog.provinceSetup?.insurgentZeroControlledStartPolicy === "designated_planets" &&
                (catalog.provinceSetup.startingInsurgentDeploymentPlanetIds?.includes(planetId) ?? false));
          }
          return obsP.actualController === role && (
            !!entry.planet.isProvincialCapital ||
            !!entry.planet.isCentralGovernmentSeat ||
            !!catalog.provinces?.some(pr => pr.capitalPlanetId === planetId)
          );
        };
        const unitTemplate = (uid: string) => templatesById.get(stagedById.get(uid)?.templateId ?? "");
        const unitAffinity = (uid: string) => stagedById.get(uid)?.environAffinity ?? unitTemplate(uid)?.environAffinity;
        const unitIsSpecialist = (uid: string) => unitTemplate(uid)?.unitClass === "specialist_ambush";
        const isStarredTemplate = (t: ReturnType<typeof resolveEffectiveUnitTemplate>) =>
          t.spaceCombat === 3 && (t.environCombat === 2 || t.environCombat === 4);
        const unitCanUseDest = (uid: string, dest: Draft, deploymentKind: string): boolean => {
          const t = unitTemplate(uid);
          if (dest["kind"] === "off_map_entry") {
            if (role !== "insurgent" || (setupStage && catalog.provinceSetup?.insurgentStartsOffMap === false)) return false;
            if (!t) return true;
            return (t.mobile && t.spaceCapable) || (!t.mobile && t.environCombat === 1 && t.spaceCombat === 0);
          }
          const orbit = dest["kind"] === "orbit";
          if (orbit && catalog.ruleset.purchaseDeploymentMode === "surface_only") return false;
          const planetId = orbit ? String(dest["planetId"]) : envInfoById.get(String(dest["environId"]))?.planetId;
          if (!planetId || !planetAllowedForOnMap(planetId)) return false;
          if (!orbit) {
            const info = envInfoById.get(String(dest["environId"]));
            if (!info) return false;
            if (!unitIsSpecialist(uid) && info.freeSlots <= 0) return false;
          }
          if (!t) return true;
          if (t.role !== role) return false;
          const affinity = unitAffinity(uid);
          const needsStar = setupStage && role === "insurgent" && deploymentKind === "staged_purchase" &&
            ctx["isFixedStartingBatch"] !== true && isStarredTemplate(t);
          if (orbit) {
            if (!t.mobile || !t.spaceCapable) return false;
            if (!needsStar) return true;
            const entry = catalogPlanets.find(x => x.planet.id === planetId);
            return !!entry?.planet.environs.some(e =>
              e.resourceStarred && (!affinity || affinity === e.environType) && templateSupportsEnvironType(t, e.environType));
          }
          if (!unitCanOccupySurface(t)) return false;
          const info = envInfoById.get(String(dest["environId"]))!;
          return (!needsStar || info.resourceStarred) &&
            (!affinity || affinity === info.environType) &&
            templateSupportsEnvironType(t, info.environType as Parameters<typeof templateSupportsEnvironType>[1]);
        };

        const buildGroupedPlacements = (
          unitIds: readonly string[],
          assignedDestIdx: readonly number[],
          destList: readonly Draft[],
        ): Draft[] | null => {
          const byDest = new Map<number, string[]>();
          for (let i = 0; i < unitIds.length; i++) {
            const dIdx = assignedDestIdx[i]!;
            const group = byDest.get(dIdx);
            if (group) group.push(unitIds[i]!);
            else byDest.set(dIdx, [unitIds[i]!]);
          }
          const placements: Draft[] = [];
          for (const [dIdx, groupIds] of byDest.entries()) {
            const baseDest = destList[dIdx]!;
            if (baseDest["kind"] !== "off_map_entry") {
              placements.push({ unitIds: groupIds, destination: baseDest });
              continue;
            }
            const carriers: { id: string; cap: number }[] = [];
            const cargo: string[] = [];
            for (const uid of groupIds) {
              const t = unitTemplate(uid);
              if (!t || (t.mobile && t.spaceCapable)) {
                const cap = !t ? 1
                  : (!t.mobile || !t.spaceCapable || t.unitClass === "specialist_ambush" || t.environCombat < 1) ? 0
                  : (catalog.ruleset.corrections.cargoCapacityPolicy === "template_capacity" ? t.transportCapacity ?? 0 : 1);
                carriers.push({ id: uid, cap });
              } else if (!t.mobile && t.environCombat === 1 && t.spaceCombat === 0) {
                cargo.push(uid);
              } else {
                return null;
              }
            }
            if (!carriers.length) return null;
            if (!cargo.length) {
              placements.push({ unitIds: groupIds, destination: baseDest });
              continue;
            }
            const cargoAssignments: { carrierUnitId: string; groundUnitId: string }[] = [];
            let cIdx = 0;
            for (const gid of cargo) {
              while (cIdx < carriers.length && carriers[cIdx]!.cap <= 0) cIdx++;
              if (cIdx >= carriers.length) return null;
              cargoAssignments.push({ carrierUnitId: carriers[cIdx]!.id, groundUnitId: gid });
              carriers[cIdx]!.cap -= 1;
            }
            placements.push({
              unitIds: groupIds,
              destination: { ...baseDest, cargoAssignments },
            });
          }
          return placements;
        };

        const required = typeof ctx["queuedReinforcementCount"] === "number" ? ctx["queuedReinforcementCount"] : undefined;
        for (const deploymentKind of deploymentKinds) {
          if (deploymentKind === "personal_off_map_manifest") {
            yield { role, deploymentKind, ...instanceExtra, placements: [], personalEntryOrders: [] };
            continue;
          }
          for (const unitIds of subsets(pool, rng, required ?? 1, required)) {
            let yieldedAny = false;
            // 1. Single-destination placements (fast path, preserves existing ordering).
            for (const destination of rotated(destinations, rng)) {
              const built = buildGroupedPlacements(unitIds, unitIds.map(() => 0), [destination]);
              if (!built) continue;
              const draft = { role, deploymentKind, ...instanceExtra, placements: built };
              if (valid(draft)) {
                yieldedAny = true;
                yield draft;
              }
            }
            if (unitIds.length < 2) continue;

            // 2. Multi-destination split placements with MRV backtracking + HQ-site reservation.
            const candidateDestsByPos = unitIds.map(uid => {
              const list: number[] = [];
              for (let dIdx = 0; dIdx < destinations.length; dIdx++) {
                if (unitCanUseDest(uid, destinations[dIdx]!, deploymentKind)) list.push(dIdx);
              }
              return list;
            });
            if (candidateDestsByPos.some(c => c.length === 0)) continue;

            // Order positions by MRV (fewest legal destinations first), breaking ties by original pool index.
            const order = unitIds.map((_, pos) => pos)
              .sort((a, b) => candidateDestsByPos[a]!.length - candidateDestsByPos[b]!.length || a - b);

            const emitSplit = function* (
              reservedHqEnv: string | null,
              maxSplits: number,
              maxNodes: number,
              splitRng?: AgentRng,
            ): Generator<Draft> {
              const assigned = new Array<number>(unitIds.length).fill(-1);
              const usedSlots = new Map<string, number>();
              let splitsYielded = 0;
              let nodesVisited = 0;

              function* backtrack(depth: number): Generator<Draft> {
                if (splitsYielded >= maxSplits || nodesVisited >= maxNodes) return;
                nodesVisited += 1;
                if (depth === order.length) {
                  if (new Set(assigned).size < 2) return;
                  const placements = buildGroupedPlacements(unitIds, assigned, destinations);
                  if (!placements) return;
                  const draft = { role, deploymentKind, ...instanceExtra, placements };
                  if (valid(draft)) {
                    splitsYielded += 1;
                    yieldedAny = true;
                    yield draft;
                  }
                  return;
                }
                const pos = order[depth]!;
                const uid = unitIds[pos]!;
                const specialist = unitIsSpecialist(uid);
                for (const dIdx of rotated(candidateDestsByPos[pos]!, splitRng)) {
                  if (splitsYielded >= maxSplits || nodesVisited >= maxNodes) return;
                  const dest = destinations[dIdx]!;
                  if (dest["kind"] === "environ") {
                    const envId = String(dest["environId"]);
                    if (reservedHqEnv !== null && envId === reservedHqEnv) continue;
                    if (!specialist) {
                      const usedNow = usedSlots.get(envId) ?? 0;
                      const free = envInfoById.get(envId)?.freeSlots ?? 0;
                      if (usedNow >= free) continue;
                      usedSlots.set(envId, usedNow + 1);
                      assigned[pos] = dIdx;
                      yield* backtrack(depth + 1);
                      usedSlots.set(envId, usedNow);
                      continue;
                    }
                  }
                  assigned[pos] = dIdx;
                  yield* backtrack(depth + 1);
                }
              }
              yield* backtrack(0);
            };

            const reserves = hqReserveCandidates.length ? rotated(hqReserveCandidates, rng) : [null];
            for (const reservedHqEnv of reserves) {
              yield* emitSplit(reservedHqEnv, 32, 256, rng);
              if (yieldedAny && rng) break;
            }

            // 3. Deterministic constructive fallback so mandatory multi-destination batches never yield empty.
            if (!yieldedAny) {
              for (const reservedHqEnv of (hqReserveCandidates.length ? hqReserveCandidates : [null])) {
                const assigned = new Array<number>(unitIds.length).fill(-1);
                const usedSlots = new Map<string, number>();
                let ok = true;
                for (const pos of order) {
                  const uid = unitIds[pos]!;
                  const specialist = unitIsSpecialist(uid);
                  // id-sort-ok: candidateDestsByPos stores indices into manifest-ordered destinations.
                  const chosen = candidateDestsByPos[pos]!.find(dIdx => {
                    const dest = destinations[dIdx]!;
                    if (dest["kind"] !== "environ") return true;
                    const envId = String(dest["environId"]);
                    if (reservedHqEnv !== null && envId === reservedHqEnv) return false;
                    if (specialist) return true;
                    return (usedSlots.get(envId) ?? 0) < (envInfoById.get(envId)?.freeSlots ?? 0);
                  });
                  if (chosen === undefined) { ok = false; break; }
                  assigned[pos] = chosen;
                  const dest = destinations[chosen]!;
                  if (dest["kind"] === "environ" && !specialist) {
                    const envId = String(dest["environId"]);
                    usedSlots.set(envId, (usedSlots.get(envId) ?? 0) + 1);
                  }
                }
                if (ok) {
                  const placements = buildGroupedPlacements(unitIds, assigned, destinations);
                  if (placements) {
                    const draft = { role, deploymentKind, ...instanceExtra, placements };
                    if (valid(draft)) {
                      yieldedAny = true;
                      yield draft;
                      break;
                    }
                  }
                }
                if (!yieldedAny) {
                  yield* emitSplit(reservedHqEnv, 1, 2048);
                  if (yieldedAny) break;
                }
              }
            }
          }
        }
        break;
      }
    }
    if (rng) yield { pass: true };
  }
  function declarationCount(items: Items) {
    let n = 1;
    for (const id of new Set(items.map(i => i.possessionId)))
      n *= 2 + (modes ? items.filter(i => i.possessionId === id).length : 0);
    return n;
  }
  function partyCount(ids: readonly string[]) {
    return ids.reduce((n, id) => n * (1 + declarationCount(available.filter(i => i.ownerOperativeId === id))), 1) - 1;
  }
  function searchCount() {
    let count = Number(valid({ pass: true }));
    for (const e of kind === "hq.sweep" ? envs : env ? [env] : []) {
      const ids = searchers(e), environId = e.id;
      if (kind === "hq.sweep") {
        count += Number(valid({ pass: true, environId })) + Number(valid({ environId, mode: "military" }));
        if (ids.length && valid({ environId, mode: "character", operativeIds: [ids[0]] })) count += partyCount(ids);
      } else {
        for (const leaderId of [null, ...ids]) {
          const d = { searchType: "military", leaderId };
          if (valid(d)) count += declarationCount(itemsFor(d));
        }
        if (ids.length && valid({ searchType: "operative", searcherIds: [ids[0]] })) count += partyCount(ids);
      }
    }
    return count;
  }
  return lazySpace(kind, function* (rng) {
    let attempts = 0;
    for (const d of bases(rng)) {
      if (rng && ++attempts === 32 && valid({ pass: true })) yield { pass: true };
      if (!valid(d)) continue;
      if (kind === "province.repairPossession" && !d["pass"]) {
        const ids = options.flatMap(o => typeof o["itemId"] === "string" && valid({ ...d, declaredItemIds: [o["itemId"]] }) ? [o["itemId"]] : []);
        for (const declaredItemIds of subsets([...new Set(ids)], rng)) yield declaredItemIds.length ? { ...d, declaredItemIds } : d;
        continue;
      }
      const base = (d["mover"] ?? d) as Draft;
      for (const extra of declarations(itemsFor(base), modes, rng))
        yield d["mover"] ? { ...d, mover: { ...base, ...extra } } : { ...d, ...extra };
    }
  }, valid, kind === "search.declare" || kind === "hq.sweep" ? searchCount :
    kind === "opcombat.posture" ? () => ["none", "all", "inactive_only"].filter(breakOff => !!builder.build({ breakOff })).length *
      (eligible.length ? partyCount(eligible) : 1) :
    kind === "search.respond" ? () => declarationCount(itemsFor({})) : undefined);
}

/**
 * Reconstructs the public-only `LegalActionSpace` strictly from `(obs, rules, activePrompt?)`.
 *
 * - Canonical ordering follows `obs.planets` and `planet.environs` (manifest declaration order),
 *   NEVER sorting public entities by ID string (preserving R4 ID-Renaming Invariance).
 * - When `activePrompt` is supplied (live authoritative decision contract), emits ONLY actions
 *   matching that `DecisionKind` and authoritative payload contract — NEVER emitting synthetic
 *   `advance_phase` actions.
 * - For `hq.sweep` in `relocatable_extension`, enumerates ALL publicly HQ-eligible environs
 *   where Hegemony has eligible searchers — completely independent of actual HQ location (V4).
 */
export function buildLegalActionSpace(
  obs: ObservedStateV2 & { readonly decisionTargetId?: string },
  rules: PublicRules,
  activePrompt?: ActivePromptHint | null,
): LegalActionSpace {
  if (obs.terminalOutcome !== null) {
    return createLegalActionSpace([]);
  }

  const actions: ActionPayload[] = [];
  const role = obs.viewerRole;
  const hqMode = rules.ruleset.hqMode ?? "disabled";
  const allEnvirons = obs.planets.flatMap((p) => p.environs);
  // Older partial public catalogs omit geography. Keep their local-only
  // movement and HQ choices when route or site validation is unavailable.
  const mapped = rules.ruleset.tier === "province" && obs.planets.every(p => rules.catalog.systems.some(s => s.planets.some(t => t.id === p.id)));
  if (rules.ruleset.tier === "province" && (mapped || (activePrompt ? !activePrompt.kind.startsWith("hq.") :
      !["character_movement", "interplanetary_movement", "surface_movement_and_landings", "hq_transit_init",
        "search", "opposing_search"].includes(obs.phase)))) {
    const build = (kind: ActivePromptHint["kind"], context: Draft) => buildLegalActionSpace(obs, rules, { kind, context });
    if (activePrompt) {
      const { availableKinds, ...context } = activePrompt.context;
      if (Array.isArray(availableKinds)) {
        const kinds = new Set([activePrompt.kind, ...ALL_DECISION_KINDS.filter(k => availableKinds.includes(k))]);
        return union([...kinds].map(kind => build(kind, context)));
      }
      const space = provincePrompt(obs, rules, activePrompt);
      if (space) return space;
    } else {
      const kind = obs.activeDecisionKind, selection = obs.missionSelectionContinuation;
      if (kind?.startsWith("opcombat.") && obs.operativeCombatContinuation) {
        const c = obs.operativeCombatContinuation;
        return build(kind, { ...c, defenderIds: [...c.activeDefenderIds, ...c.inactiveDefenderIds], ...obs.operativeCombatContext });
      }
      if (kind === "missions.chooseTarget") return build(kind, { ...selection, ...obs.optionContext });
      if (kind === "missions.chooseEnviron" || kind === "missions.assign") return build(kind, obs.optionContext ?? {});
      if (kind === "missions.bonusOrder") return build(kind, obs.bonusOrderContext ?? {});
      if (kind && TIER2_DECISION_KINDS.some(k => k === kind))
        return build(kind, obs.optionContext ?? obs.leaderContext ?? obs.lossContext ?? {});
      if (kind === "ops.move") return build(kind, obs.optionContext ?? {});
      if (kind === "search.declare" || kind === "search.respond")
        return build(kind, { ...obs.searchContinuation, environId: obs.searchContinuation?.targetEnvironId, ...obs.searchResponseContext });
      if (!kind && role === obs.activeTurnRole && ["mission", "missions", "active_missions"].includes(obs.phase)) {
        if (selection?.stage === "choose_environ" || selection?.stage === "resolve_existing")
          return build("missions.chooseEnviron", {});
        if (selection?.stage === "assign_environ") return build("missions.assign", {});
        if (!obs.missionDraw && selection?.stage === "resolving" && selection.selectedEnvironId)
          return build("missions.drawOrStop", { environId: selection.selectedEnvironId });
        if (obs.missionDraw?.remainingBonusGroupIds && obs.missionDraw.drawCount >= obs.missionDraw.drawLimit)
          return build("missions.bonusOrder", {});
      }
      if (!kind && ["military_combat", "environ_military_combat"].includes(obs.phase)) {
        const spaces: LegalActionSpace[] = [];
        for (const env of allEnvirons) {
          if (obs.resolvedCombatEnvironIds?.includes(env.id) ||
              !!obs.phasingDeclinedCombatEnvironIds?.includes(env.id) === (role === obs.activeTurnRole) ||
              !env.military.some(m => m.role === role) || !env.military.some(m => m.role !== role)) continue;
          const attacks = build("combat.declare", { environId: env.id });
          const valid = (d: Draft) => {
            const { environId, ...payload } = d;
            return environId === env.id && attacks.contains({ type: "combat.declare", data: payload });
          };
          spaces.push({
            contains: a => a.type === "combat.declare" && !!a.data && valid(a.data),
            enumerate: limit => attacks.enumerate(limit).map(a => ({ ...a, data: { ...a.data, environId: env.id } })),
            sample: rng => ({ type: "combat.declare", data: { ...attacks.sample(rng).data, environId: env.id } }),
            categories: () => attacks.categories(),
          });
        }
        return union([...spaces, createLegalActionSpace([{ type: "advance_phase", data: { fromPhase: obs.phase } }])]);
      }
      if (!kind && ["search", "opposing_search"].includes(obs.phase)) {
        const spaces: LegalActionSpace[] = [];
        for (const e of allEnvirons) if (e.operatives.some(o => o.role !== role && o.detected && o.lane === "mission_stack")) {
          const remainingSearchTypes = ["military", "operative"].filter(t => !obs.resolvedSearchKeys?.includes(e.id + "::" + t));
          if (remainingSearchTypes.length) spaces.push(build("search.declare", { environId: e.id, remainingSearchTypes }));
        }
        if (role === "hegemony" && hqMode === "relocatable_extension") spaces.push(build("hq.sweep", {}));
        return union([...spaces, createLegalActionSpace([{ type: "advance_phase", data: { fromPhase: obs.phase } }])]);
      }
      if (!kind && ["movement", "character_movement", "interplanetary_movement", "surface_movement_and_landings",
          "hq_transit_init"].includes(obs.phase)) {
        const spaces = [build(obs.phase === "interplanetary_movement" ? "space.move" :
          obs.phase === "surface_movement_and_landings" ? "landing.surfaceMove" : "ops.move", {})];
        if (role === "insurgent" && hqMode === "relocatable_extension" &&
            ["character_movement", "hq_transit_init"].includes(obs.phase)) spaces.push(build("hq.initiateRelocation", {}));
        return union([...spaces, createLegalActionSpace([{ type: "advance_phase", data: { fromPhase: obs.phase } }])]);
      }
    }
  }
  // Legacy search uses one uniform draw across the original DFS order.
  // Each prefix owns exactly 2^remaining consecutive ranks.
  const searchSpaces: { space: LegalActionSpace; count: bigint; at: (rank: bigint) => ActionPayload }[] = [];
  function flushActions() {
    if (!actions.length) return;
    const space = createLegalActionSpace(actions.splice(0));
    const list = space.enumerate();
    searchSpaces.push({ space, count: BigInt(list.length), at: rank => list[Number(rank)]! });
  }
  function searchSpace() {
    if (!searchSpaces.length) return createLegalActionSpace(actions);
    flushActions();
    const total = searchSpaces.reduce((n, s) => n + s.count, 0n);
    return { ...union(searchSpaces.map(s => s.space)), sample(rng: AgentRng) {
      if (total) {
        let rank = sampleRank(rng, total);
        for (const s of searchSpaces) {
          if (rank < s.count) return s.at(rank);
          rank -= s.count;
        }
      }
      throw new RangeError("Cannot sample an empty action space");
    } };
  }
  function addSearchChoices(env: typeof allEnvirons[number], remaining: readonly string[], consumed: readonly string[]) {
    const eligible = env.operatives.filter(op => op.role === role && !op.disabledThisPhase &&
      (op.lane === "mission_stack" || op.lane === "military_stack") && !consumed.includes(op.id));
    for (const searchType of remaining) {
      if (searchType === "military") {
        const leaders = eligible.filter(op =>
          (resolveCharacterDef(rules.catalog, op)?.leadership ?? 0) >= 1);
        for (const leaderId of [null, ...leaders.map(op => op.id)]) {
          actions.push({ type: "search.declare", data: { environId: env.id, searchType, leaderId } });
        }
      } else if (searchType === "operative") {
        const ids = eligible.map(o => o.id);
        flushActions();
        const count = (1n << BigInt(ids.length)) - 1n;
        function at(rank: bigint) {
          const searcherIds: string[] = [];
          for (const [i, id] of ids.entries()) {
            const size = 1n << BigInt(ids.length - i - 1);
            if (rank >= size) { rank -= size; continue; }
            searcherIds.push(id);
            if (!rank) break;
            rank--;
          }
          return { type: "search.declare", data: { environId: env.id, searchType, searcherIds } };
        }
        const space = lazySpace("search.declare", function* (rng) {
          if (rng && count) yield at(sampleRank(rng, count)).data;
          else for (let i = 0n; i < count; i++) yield at(i).data;
        }, d => onlyKeys(d, "environId", "searchType", "searcherIds") && d["environId"] === env.id &&
          d["searchType"] === searchType && uniqueIds(d["searcherIds"]) && d["searcherIds"].length > 0 &&
          d["searcherIds"].every((id, i, list) => ids.indexOf(id) > (i ? ids.indexOf(list[i - 1]!) : -1)), () => Number(count));
        searchSpaces.push({ space, at, count });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Authoritative Active-Prompt Mode (matches live IntentKernel contracts)
  // -------------------------------------------------------------------------
  if (activePrompt !== undefined && activePrompt !== null) {
    const ctx = activePrompt.context;
    const includeCombatItems = (participants: unknown) => {
      if (!Array.isArray(participants)) return;
      const items = allEnvirons.flatMap(e => e.operatives.filter(op =>
        op.role === role && participants.includes(op.id)).flatMap(op => op.ownedPossessionIds ?? []))
        .filter(id => rules.catalog.possessions.find(p => p.id === id)?.modes.some(m =>
          m.trigger === "on_character_combat" || m.trigger === "passive"));
      for (const id of new Set(items)) {
        for (const action of [...actions]) {
          if (action.data?.["pass"]) continue;
          const prior = action.data?.["declaredItemIds"] as string[] | undefined;
          const data = { ...action.data, declaredItemIds: [...(prior ?? []), id] };
          actions.push({ ...action, data });
          const modes = rules.catalog.possessions.find(p => p.id === id)?.modes.filter(m =>
            m.trigger === "on_character_combat") ?? [];
          const standard = modes.find(m => m.durability.kind !== "single_use") ?? modes[0];
          for (const mode of modes) if (mode !== standard) {
            const selected = action.data?.["declaredItemModes"] as Record<string, string> | undefined;
            actions.push({ ...action, data: { ...data, declaredItemModes: { ...selected, [id]: mode.id } } });
          }
        }
      }
    };
    switch (activePrompt.kind) {
      case "galactic.setupDeploy": {
        actions.push({ type: "galactic.setupDeploy", data: { role, unitPlacements: [], operativePlacements: [] } });
        const templates = new Set(obs.setupPool?.map(u => u.templateId));
        const own = allEnvirons.flatMap(e => e.operatives.filter(o => o.role === role && o.lane === "mission_stack"));
        for (const env of allEnvirons) {
          const site = { planetId: env.planetId, environId: env.id };
          const planet = obs.planets.find(p => p.id === env.planetId);
          if (planet?.controlState === "destroyed") continue;
          const size = rules.catalog.systems.flatMap(sys => sys.planets).find(p => p.id === env.planetId)
            ?.environs.find(e => e.id === env.id)?.size ?? Infinity;
          if (env.military.filter(m => m.role === role).length < size) {
            for (const unitTemplateId of templates) {
              if (!rules.catalog.units.some(t => t.id === unitTemplateId && t.role === role)) continue;
              actions.push({ type: "galactic.setupDeploy", data: { role,
                unitPlacements: [{ unitTemplateId, ...site }], operativePlacements: [] } });
            }
          }
          for (const op of own) if (op.environId !== env.id) actions.push({ type: "galactic.setupDeploy",
            data: { role, unitPlacements: [], operativePlacements: [{ operativeId: op.id, ...site }] } });
        }
        return createLegalActionSpace(actions);
      }
      case "setup.placeForces": {
        const controlledPlanetIds = new Set(
          obs.planets.filter((p) => p.actualController === role).map((p) => p.id),
        );
        const eligibleEnvirons =
          controlledPlanetIds.size > 0
            ? allEnvirons.filter((e) => controlledPlanetIds.has(e.planetId))
            : allEnvirons;
        for (const env of eligibleEnvirons) {
          actions.push({
            type: "setup.placeForces",
            data: {
              place_starting_forces: env.id,
              planetId: env.planetId,
              environId: env.id,
            },
          });
        }
        if (actions.length === 0) {
          actions.push({ type: "setup.placeForces", data: {} });
        }
        return createLegalActionSpace(actions);
      }

      case "setup.assignPossessions": {
        actions.push({ type: "setup.assignPossessions", data: {} });
        return createLegalActionSpace(actions);
      }

      case "turn.heal": {
        actions.push({ type: "turn.heal", data: { pass: true } });
        for (const env of allEnvirons) {
          for (const op of env.operatives) {
            if (
              op.role !== role ||
              (op.lane !== "mission_stack" && op.lane !== "military_stack")
            ) {
              continue;
            }
            const hasWoundedInStack = env.operatives.some(
              (o) => o.role === role && o.lane === op.lane && o.wounds > 0,
            );
            if (!hasWoundedInStack) continue;
            const charDef = resolveCharacterDef(rules.catalog, op);
            if (
              charDef?.traits?.some(
                (t) =>
                  t.trigger === "turn_start" &&
                  t.effects.some((ef) => ef.kind === "heal_operatives"),
              )
            ) {
              actions.push({ type: "turn.heal", data: { medicOperativeId: op.id } });
            }
            for (const posId of op.ownedPossessionIds ?? []) {
              const pDef = rules.catalog.possessions.find((d) => d.id === posId);
              const healMode = pDef?.modes.find(
                (m) =>
                  m.trigger === "turn_start" &&
                  m.effects.some((ef) => ef.kind === "heal_operatives"),
              );
              if (healMode !== undefined) {
                actions.push({
                  type: "turn.heal",
                  data: { possessionId: posId, modeId: healMode.id },
                });
              }
            }
          }
        }
        return createLegalActionSpace(actions);
      }

      case "ops.begin_movement": {
        actions.push({ type: "ops.begin_movement", data: { pass: true } });
        for (const planet of obs.planets) {
          const military = planet.environs.flatMap(e => e.military);
          if (canRepairBase(obs.turn, role, planet, military.some(m => m.role === "hegemony"),
              military.some(m => m.role === "insurgent"), rules.ruleset)) {
            actions.push({ type: "ops.begin_movement", data: { repairBaseId: planet.id } });
          }
        }
        return createLegalActionSpace(actions);
      }

      case "ops.move": {
        const movedSet = new Set<string>(obs.movedUnitIds ?? []);
        if (Array.isArray(ctx["movedEntityIds"])) {
          for (const id of ctx["movedEntityIds"]) {
            if (typeof id === "string") movedSet.add(id);
          }
        }
        if (obs.phase !== "interplanetary_movement" && obs.phase !== "surface_movement_and_landings")
          actions.push(...enumerateOperativeMoveActions(allEnvirons, rules, new Set([...movedSet, ...(obs.movedOperativeIds ?? [])]), role));
        actions.push({ type: "ops.move", data: { pass: true } });
        const other = createLegalActionSpace(actions);
        return obs.phase === "character_movement" ? other :
          movementSpace(allEnvirons, new Set([...movedSet, ...(obs.movedOperativeIds ?? [])]), role, other);
      }

      case "combat.declare": {
        const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : undefined;
        actions.push({
          type: "combat.declare",
          data: { attack: true, ...(envId !== undefined ? { environId: envId } : {}) },
        });
        actions.push({
          type: "combat.declare",
          data: { attack: false, ...(envId !== undefined ? { environId: envId } : {}) },
        });
        return createLegalActionSpace(actions);
      }

      case "combat.order": {
        const eligibleIds = Array.isArray(ctx["eligibleEnvironIds"])
          ? (ctx["eligibleEnvironIds"] as readonly string[])
          : Array.isArray(ctx["remainingEnvironIds"])
            ? (ctx["remainingEnvironIds"] as readonly string[])
            : allEnvirons.map((e) => e.id);
        for (const environId of eligibleIds) {
          actions.push({ type: "combat.order", data: { environId } });
        }
        return createLegalActionSpace(actions);
      }

      case "search.declare": {
        const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : undefined;
        const remaining = Array.isArray(ctx["remainingSearchTypes"])
          ? (ctx["remainingSearchTypes"] as readonly string[])
          : ["operative", "military"];
        const env = allEnvirons.find(e => e.id === envId);
        if (env) addSearchChoices(env, remaining, Array.isArray(ctx["consumedSearcherIds"])
          ? ctx["consumedSearcherIds"] : obs.consumedSearcherIds ?? []);
        actions.push({
          type: "search.declare",
          data: { pass: true, ...(envId !== undefined ? { environId: envId } : {}) },
        });
        return searchSpace();
      }

      case "hq.setupSelect": {
        for (const env of eligibleHqDestinations(obs, rules)) {
          actions.push({ type: "hq.setupSelect", data: { environId: env.id } });
        }
        return createLegalActionSpace(actions);
      }

      case "hq.sweep": {
        if (role === "hegemony" && hqMode === "relocatable_extension") {
          for (const env of allEnvirons) {
            const ownMilIds = env.military
              .filter((m) => m.role === "hegemony" && m.kind === "revealed_unit")
              .map((m) => (m.kind === "revealed_unit" ? m.unitId : ""));
            const ownOpIds = env.operatives
              .filter((o) => o.role === "hegemony" && o.lane !== "eliminated")
              .map((o) => o.id);
            const hasOwnMilitary = env.military.some((m) => m.role === "hegemony");
            const hasOwnOperative = ownOpIds.length > 0;
            if (hasOwnMilitary || hasOwnOperative) {
              const mode = hasOwnOperative ? "character" : "military";
              const searcherIds = hasOwnOperative ? ownOpIds : ownMilIds;
              actions.push({
                type: "hq.sweep",
                data: {
                  environId: env.id,
                  mode,
                  ...(searcherIds.length > 0 ? { searcherIds } : {}),
                },
              });
            }
          }
        }
        actions.push({ type: "hq.sweep", data: { pass: true } });
        return createLegalActionSpace(actions);
      }

      case "hq.initiateRelocation": {
        if (
          role === "insurgent" &&
          hqMode === "relocatable_extension" &&
          obs.hq.mode === "relocatable_extension" &&
          obs.hq.role === "insurgent" &&
          !obs.hq.destroyed &&
          obs.hq.cooldownRemainingPlayerTurns === 0 &&
          obs.hq.inTransitDestinationPlanetId === null
        ) {
          const cost = obs.tier === "galactic" ? 4 : 2;
          const balance = obs.hq.privateBalance ?? cost;
          const transports = enumerateEligibleHqTransports(obs, rules, ctx);
          if (balance >= cost && transports.length > 0) {
            for (const env of eligibleHqDestinations(obs, rules, ctx["eligibleEnvironIds"])) {
              const hasHegemonyMilitary = env.military.some((m) => m.role === "hegemony");
              if (!hasHegemonyMilitary && env.id !== obs.hq.locationEnvironId) {
                for (const tr of transports) {
                  actions.push({
                    type: "hq.initiateRelocation",
                    data: {
                      destinationEnvironId: env.id,
                      destinationPlanetId: env.planetId,
                      transportId: tr.transportId,
                      pilotId: tr.pilotId,
                    },
                  });
                }
              }
            }
          }
        }
        actions.push({ type: "hq.initiateRelocation", data: { pass: true } });
        return createLegalActionSpace(actions);
      }

      case "stack.overflow":
      case "loss.allocateTransit":
      case "loss.allocate": {
        const maxFeasible =
          typeof ctx["maxFeasibleRemoval"] === "number" ? ctx["maxFeasibleRemoval"] : 0;
        const eligibleUnitIds = Array.isArray(ctx["eligibleUnitIds"])
          ? (ctx["eligibleUnitIds"] as readonly string[])
          : [];
        const contextKind =
          typeof ctx["context"] === "string"
            ? ctx["context"]
            : activePrompt.kind === "stack.overflow"
              ? "stack_overflow"
              : activePrompt.kind === "loss.allocateTransit"
                ? "defense_fire"
                : "military_combat";

        if (eligibleUnitIds.length === 0 || maxFeasible <= 0) {
          actions.push({ type: activePrompt.kind, data: { unitIds: [] } });
          return createLegalActionSpace(actions);
        }

        const ctxStrengths =
          (ctx["eligibleUnitStrengths"] !== null &&
          typeof ctx["eligibleUnitStrengths"] === "object"
            ? (ctx["eligibleUnitStrengths"] as Readonly<Record<string, unknown>>)
            : undefined) ??
          (ctx["unitStrengthById"] !== null && typeof ctx["unitStrengthById"] === "object"
            ? (ctx["unitStrengthById"] as Readonly<Record<string, unknown>>)
            : undefined);

        const weights = new Map<string, number>();
        for (const uid of eligibleUnitIds) {
          if (contextKind === "stack_overflow") {
            weights.set(uid, 1);
          } else if (ctxStrengths !== undefined && typeof ctxStrengths[uid] === "number") {
            weights.set(uid, ctxStrengths[uid] as number);
          } else {
            let weight = 1;
            for (const env of allEnvirons) {
              const found = env.military.find(
                (m) => m.kind === "revealed_unit" && m.unitId === uid,
              );
              if (found !== undefined && found.kind === "revealed_unit") {
                weight = found.environCombat;
                break;
              }
            }
            weights.set(uid, weight);
          }
        }

        return lossSpace(activePrompt.kind, eligibleUnitIds, weights, maxFeasible);
      }

      case "base.detect": {
        actions.push({ type: "base.detect", data: { attempt: true } });
        if (
          rules.ruleset.corrections.detectionDeclineMode ===
          "optional_decline_clears_on_departure"
        ) {
          actions.push({ type: "base.detect", data: { attempt: false } });
        }
        return createLegalActionSpace(actions);
      }

      case "base.fire": {
        actions.push({ type: "base.fire", data: { fire: true } });
        actions.push({ type: "base.fire", data: { fire: false } });
        return createLegalActionSpace(actions);
      }

      case "combat.nameLeader": {
        const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
        actions.push({ type: "combat.nameLeader", data: { leaderId: null } });
        if (envId !== null) {
          const env = allEnvirons.find((e) => e.id === envId);
          if (env !== undefined) {
            for (const op of env.operatives) {
              if (
                op.role === role &&
                (op.lane === "mission_stack" || op.lane === "military_stack") &&
                !op.disabledThisPhase
              ) {
                const c = resolveCharacterDef(rules.catalog, op);
                if (c !== undefined && c.leadership >= 1) {
                  actions.push({ type: "combat.nameLeader", data: { leaderId: op.id } });
                }
              }
            }
          }
        }
        return createLegalActionSpace(actions);
      }

      case "search.respond": {
        actions.push({ type: "search.respond", data: { declaredItemIds: [] } });
        const environId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
        const env = obs.planets.flatMap(p => p.environs).find(e => e.id === environId);
        const group = env?.missionGroups.find(g => g.id === ctx["targetGroupId"]);
        const items = listEligibleViewerItems({
          phase: obs.phase, turnContext: { activeTurnRole: obs.activeTurnRole }, planets: obs.planets,
        }, rules.catalog, role, ["on_search_attempt", "passive"], {
          environId, allowedLanes: ["mission_stack"],
          ...(rules.ruleset.tier === "province"
            ? { ownerOperativeIds: provinceSearchOwners(env, role, ctx["targetGroupId"]) }
            : group && { ownerOperativeIds: new Set(group.memberIds ?? []) }),
        });
        for (const id of new Set(items.map(item => item.possessionId))) {
          actions.push({ type: "search.respond", data: { declaredItemIds: [id] } });
        }
        return createLegalActionSpace(actions);
      }

      case "opcombat.engage": {
        const passAllowed = ctx["passAllowed"] === true;
        const allowedModes = Array.isArray(ctx["allowedModes"])
          ? (ctx["allowedModes"] as readonly string[])
          : ["hand_to_hand", "firefight"];
        if (passAllowed) {
          actions.push({ type: "opcombat.engage", data: { pass: true } });
        }
        for (const mode of allowedModes) {
          actions.push({
            type: "opcombat.engage",
            data: { mode, objective: "kill" },
          });
          actions.push({
            type: "opcombat.engage",
            data: { mode, objective: "capture" },
          });
        }
        includeCombatItems(ctx["attackerIds"]);
        return createLegalActionSpace(actions);
      }

      case "opcombat.posture": {
        const breakPolicy =
          typeof ctx["breakOffPolicy"] === "string" ? ctx["breakOffPolicy"] : "normal";
        const round = typeof ctx["round"] === "number" ? ctx["round"] : 1;
        const breakAllowed =
          breakPolicy === "never" ? false : breakPolicy === "not_first_round" ? round > 1 : true;
        actions.push({ type: "opcombat.posture", data: { breakOff: "none" } });
        if (breakAllowed) {
          actions.push({ type: "opcombat.posture", data: { breakOff: "inactive_only" } });
          actions.push({ type: "opcombat.posture", data: { breakOff: "all" } });
        }
        const defenders = ctx["defenderIds"];
        if (Array.isArray(defenders)) {
          const eligible = allEnvirons.flatMap(e => e.operatives.filter(op =>
            op.role === role && !op.disabledThisPhase && defenders.includes(op.id)).map(op => op.id));
          const defaults = [...actions];
          const visit = (start: number, selected: string[]) => {
            for (let i = start; i < eligible.length; i++) {
              const activeDefenderIds = [...selected, eligible[i]!];
              if (activeDefenderIds.length === eligible.length) continue;
              for (const option of defaults) actions.push({ ...option, data: { ...option.data, activeDefenderIds } });
              visit(i + 1, activeDefenderIds);
            }
          };
          visit(0, []);
        }
        includeCombatItems(defenders);
        return createLegalActionSpace(actions);
      }

      case "opcombat.resolveDisabled": {
        actions.push({ type: "opcombat.resolveDisabled", data: { choice: "capture" } });
        actions.push({ type: "opcombat.resolveDisabled", data: { choice: "kill" } });
        return createLegalActionSpace(actions);
      }

      case "opcombat.allocateWounds": {
        const targets = Array.isArray(ctx["targetOperativeIds"])
          ? (ctx["targetOperativeIds"] as readonly string[])
          : [];
        const rawWounds = ctx["requiredWounds"];
        const requiredWounds =
          typeof rawWounds === "number" &&
          Number.isSafeInteger(rawWounds) &&
          rawWounds >= 0 &&
          rawWounds <= 100
            ? rawWounds
            : 0;
        return woundAllocationSpace([...new Set(targets)], targets.length ? requiredWounds : 0);
      }

      case "item.respond": {
        const { options } = buildItemResponseOptions({
          phase: obs.phase,
          turnContext: { activeTurnRole: obs.activeTurnRole },
          planets: obs.planets,
        }, rules.catalog, role, ctx);
        for (const option of options) {
          if (option.enabled && option.data) actions.push({ type: "item.respond", data: option.data });
        }
        return createLegalActionSpace(actions);
      }

      case "reaction.move": {
        const { options } = buildReactionOptions(obs, rules.catalog, ctx);
        for (const option of options) {
          if (option.enabled && option.data) actions.push({ type: "reaction.move", data: option.data });
        }
        return createLegalActionSpace(actions);
      }

      case "missions.drawOrStop": {
        const target = typeof ctx["environId"] === "string" ? { environId: ctx["environId"] } : {};
        const count = ctx["drawCount"] ?? obs.missionDraw?.drawCount;
        const limit = ctx["drawLimit"] ?? obs.missionDraw?.drawLimit;
        if (typeof count !== "number" || typeof limit !== "number" || count < limit) {
          actions.push({ type: "missions.drawOrStop", data: { ...target, decision: "draw" } });
        }
        if (ctx["canStopEarly"] === true) {
          actions.push({ type: "missions.drawOrStop", data: { ...target, decision: "stop" } });
        }
        return createLegalActionSpace(actions);
      }

      case "missions.bankOrContinue": {
        const target = typeof ctx["groupId"] === "string" ? { groupId: ctx["groupId"] } : {};
        actions.push({ type: "missions.bankOrContinue", data: { ...target, decision: "bank" } });
        actions.push({ type: "missions.bankOrContinue", data: { ...target, decision: "continue" } });
        return createLegalActionSpace(actions);
      }

      case "missions.rearrange": return rearrangementSpace(allEnvirons, role, rules);

      case "camp.sweep": {
        const { options } = buildCampSweepOptions(obs, ctx, rules.catalog);
        for (const option of options) {
          if (option.enabled && option.data) actions.push({ type: "camp.sweep", data: option.data });
        }
        return createLegalActionSpace(actions);
      }

      case "missions.assign": {
        const groups: MissionAssignment[][] = [];
        const dependencies = new Map<MissionAssignment, (prior: readonly string[]) => boolean>();
        const dependsOnPlan = (c: Condition): boolean => c.kind === "co_assigned_mission_can_reach_loyalty" ||
          (c.kind === "not" && dependsOnPlan(c.condition)) ||
          ((c.kind === "all_of" || c.kind === "any_of") && c.conditions.some(dependsOnPlan));
        const camps = ctx["usableCampEnvironIds"];
        const missions = rules.catalog.missions.filter(m =>
          m.role === role && m.availableTiers.includes(rules.ruleset.tier));
        for (const planet of obs.planets) {
          for (const env of planet.environs) {
            const members = env.operatives.filter(o =>
              o.role === role && o.lane === "mission_stack" && !o.disabledThisPhase).map(o => o.id);
            const camp = role === "insurgent" && env.hasInsurgentCamp && obs.turn >= (env.campUsableTurn ?? 0) &&
              (!Array.isArray(camps) || camps.includes(env.id));
            if (!members.length && !camp) continue;
            const options: MissionAssignment[] = [];
            let subsets: string[][] = [[]];
            for (const id of members) subsets = [...subsets.map(ids => [...ids, id]), ...subsets];
            const targets = env.operatives.filter(o => o.role !== role &&
              (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)));
            for (const mission of missions) {
              const missionCode = mission.code;
              if (env.missionGroups.some(g => !g.aborted && g.role === role && g.missionCode === missionCode)) continue;
              for (const memberIds of subsets) {
                const isCamp = memberIds.length === 0;
                if (isCamp && (!camp || !mission.allowedForCamp || !CAMP_ALLOWED_MISSIONS.includes(missionCode))) continue;
                if (!mayMeetMissionPrerequisites(rules, planet, env, mission, memberIds)) continue;
                for (const target of missionCode === "A" ? targets : [undefined]) {
                  const assignment = {
                    environId: env.id, missionCode, memberIds,
                    ...(isCamp && { isCamp }),
                    ...(target && { targetOperativeId: target.id }),
                  };
                  if (mission.assignPrerequisites.some(dependsOnPlan)) {
                    dependencies.set(assignment, prior =>
                      mayMeetMissionPrerequisites(rules, planet, env, mission, memberIds, prior));
                  }
                  options.push(assignment);
                  for (const id of env.operatives.filter(op => memberIds.includes(op.id)).flatMap(op => op.ownedPossessionIds ?? [])) {
                    if (!rules.catalog.possessions.find(p => p.id === id)?.modes.some(m =>
                      m.trigger === "on_declare_mission" && (m.when?.kind !== "mission_code_in" ||
                        m.when.codes.includes(missionCode)))) continue;
                    const equipped = { ...assignment, declaredPossessionIds: [id] };
                    const dependency = dependencies.get(assignment);
                    if (dependency) dependencies.set(equipped, dependency);
                    options.push(equipped);
                  }
                }
              }
            }
            if (options.length) groups.push(options);
          }
        }
        return missionAssignmentSpace(groups, dependencies);
      }

      case "missions.chooseEnviron": {
        const eligibleEnvs = Array.isArray(ctx["eligibleEnvironIds"])
          ? (ctx["eligibleEnvironIds"] as readonly string[])
          : allEnvirons.map((e) => e.id);
        for (const environId of eligibleEnvs) {
          actions.push({ type: "missions.chooseEnviron", data: { environId } });
        }
        return createLegalActionSpace(actions);
      }

      case "missions.bonusOrder": {
        const groupIds = Array.isArray(ctx["groupIds"])
          ? (ctx["groupIds"] as readonly string[])
          : [];
        return bonusOrderSpace([...new Set(groupIds)]);
      }

      case "missions.chooseTarget": {
        const eligibleTargets = Array.isArray(ctx["eligibleTargetIds"])
          ? (ctx["eligibleTargetIds"] as readonly string[])
          : [];
        const required = ctx["requiredCount"];
        if ((ctx["targetKind"] === "prisoner" || ctx["targetKind"] === "operative") && typeof required === "number" && required > 0) {
          const visit = (start: number, operativeIds: string[]) => {
            if (operativeIds.length === required) {
              actions.push({ type: "missions.chooseTarget", data: { operativeIds } });
              return;
            }
            for (let i = start; i <= eligibleTargets.length - (required - operativeIds.length); i++) {
              visit(i + 1, [...operativeIds, eligibleTargets[i]!]);
            }
          };
          visit(0, []);
          return createLegalActionSpace(actions);
        }
        for (const targetId of eligibleTargets) {
          actions.push({ type: "missions.chooseTarget", data: { targetId } });
        }
        if (actions.length === 0) {
          actions.push({ type: "missions.chooseTarget", data: {} });
        }
        return createLegalActionSpace(actions);
      }

      case "event.chooseForce": {
        actions.push({ type: "event.chooseForce", data: { force: "squad" } });
        actions.push({ type: "event.chooseForce", data: { force: "operatives" } });
        return createLegalActionSpace(actions);
      }

      case "event.chooseOption": {
        const rawOpts = Array.isArray(ctx["options"])
          ? (ctx["options"] as readonly string[])
          : ["default"];
        for (const optionId of rawOpts) {
          actions.push({ type: "event.chooseOption", data: { optionId } });
        }
        return createLegalActionSpace(actions);
      }

      case "rebellion.attack": {
        for (const data of rebellionAttackChoices(ctx)) actions.push({ type: "rebellion.attack", data });
        return createLegalActionSpace(actions);
      }

      case "rebellion.purchase": {
        const { envId, legalTpls, options } = buildRebellionPurchaseOptions(rules.catalog, ctx);
        for (const option of options) {
          if (option.enabled && option.data) actions.push({ type: "rebellion.purchase", data: option.data });
        }
        // Include partial purchases alongside the live builder's full-budget suggestions.
        if (envId !== null) {
          for (const tpl of legalTpls) {
            actions.push({
              type: "rebellion.purchase",
              data: { environId: envId, unitTemplateIds: [tpl.id] },
            });
          }
        }
        return createLegalActionSpace(actions);
      }

      case "turn.replaceTransport": {
        actions.push({ type: "turn.replaceTransport", data: { operativeId: null } });
        const ops = Array.isArray(ctx["eligibleOperativeIds"])
          ? (ctx["eligibleOperativeIds"] as readonly string[])
          : [];
        for (const operativeId of ops) {
          actions.push({ type: "turn.replaceTransport", data: { operativeId } });
        }
        return createLegalActionSpace(actions);
      }

      case "custody.assignGuard": {
        const prisonerId = typeof ctx["prisonerId"] === "string" ? ctx["prisonerId"] : undefined;
        const eligibleGuardIds = Array.isArray(ctx["eligibleGuardIds"])
          ? (ctx["eligibleGuardIds"] as readonly string[])
          : [];
        if (prisonerId !== undefined) {
          for (const guardId of eligibleGuardIds) {
            actions.push({ type: "custody.assignGuard", data: { prisonerId, guardId } });
          }
        }
        return createLegalActionSpace(actions);
      }

      case "custody.reassignTransport": {
        const transportId = typeof ctx["transportId"] === "string" ? ctx["transportId"] : undefined;
        const eligibleOwnerIds = Array.isArray(ctx["eligibleOwnerIds"])
          ? (ctx["eligibleOwnerIds"] as readonly string[])
          : [];
        if (transportId !== undefined) {
          actions.push({
            type: "custody.reassignTransport",
            data: { transportId, ownerOperativeId: null },
          });
          for (const ownerOperativeId of eligibleOwnerIds) {
            actions.push({
              type: "custody.reassignTransport",
              data: { transportId, ownerOperativeId },
            });
          }
        }
        return createLegalActionSpace(actions);
      }

      case "reward.assign": {
        const eligibleOps = Array.isArray(ctx["eligibleOperativeIds"])
          ? (ctx["eligibleOperativeIds"] as readonly string[])
          : [];
        for (const recipientOperativeId of eligibleOps) {
          actions.push({ type: "reward.assign", data: { recipientOperativeId } });
        }
        return createLegalActionSpace(actions);
      }

      case "ops.prisoners": {
        actions.push({ type: "ops.prisoners", data: { assignments: [] } });
        const offered = ctx["prisonerIds"];
        for (const env of allEnvirons) {
          const guards = [
            ...env.operatives.filter(op => op.role === role &&
              (op.lane === "mission_stack" || op.lane === "military_stack")).map(op => op.id),
            ...env.military.flatMap(m => m.kind === "revealed_unit" && m.role === role ? [m.unitId] : []),
          ];
          for (const prisoner of env.operatives) {
            if (prisoner.role === role || prisoner.lane !== "prisoner" ||
                (Array.isArray(offered) && !offered.includes(prisoner.id))) continue;
            for (const guardId of guards) {
              if (guardId !== prisoner.guardedById) actions.push({ type: "ops.prisoners",
                data: { assignments: [{ prisonerId: prisoner.id, guardId }] } });
            }
          }
        }
        return createLegalActionSpace(actions);
      }

      case "ops.reorganize": {
        actions.push({ type: "ops.reorganize", data: { pass: true } });
        const offered = ctx["eligibleEnvironIds"];
        for (const env of allEnvirons) {
          if ((Array.isArray(offered) && !offered.includes(env.id)) || (ctx["environId"] && ctx["environId"] !== env.id)) continue;
          if (!env.military.some(m => m.role === role)) continue;
          const ops = env.operatives.filter(o => o.role === role &&
            (o.lane === "mission_stack" || o.lane === "military_stack"));
          const add = (mission: string[], military: string[]) => actions.push({ type: "ops.reorganize",
            data: { environId: env.id, ...(mission.length && { missionStackOperativeIds: mission }),
              ...(military.length && { militaryStackOperativeIds: military }) } });
          add([], []);
          const toMission = ops.filter(o => o.lane === "military_stack").map(o => o.id);
          const toMilitary = ops.filter(o => o.lane === "mission_stack").map(o => o.id);
          for (const id of toMission) add([id], []);
          for (const id of toMilitary) add([], [id]);
          if (toMission.length > 1) add(toMission, []);
          if (toMilitary.length > 1) add([], toMilitary);
          for (const a of toMission) for (const b of toMilitary) add([a], [b]);
        }
        return createLegalActionSpace(actions);
      }

      case "galactic.declareTaxation": {
        actions.push(...enumerateTaxationActions(obs, rules, ctx));
        return createLegalActionSpace(actions);
      }

      default: {
        actions.push({ type: activePrompt.kind, data: { pass: true } });
        return createLegalActionSpace(actions);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Headless Forward-Model Rollout Mode (phase-driven, no bound wire prompt)
  // -------------------------------------------------------------------------
  if (obs.activeDecisionKind === "ops.begin_movement") {
    return buildLegalActionSpace(obs, rules, { kind: "ops.begin_movement", context: {} });
  }
  if (obs.activeDecisionKind === "galactic.setupDeploy" || obs.activeDecisionKind === "hq.setupSelect" || obs.activeDecisionKind === "setup.placeForces" || obs.activeDecisionKind === "setup.assignPossessions") {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind, context: {} });
  }
  if (obs.activeDecisionKind === "ops.reorganize") {
    return buildLegalActionSpace(obs, rules, { kind: "ops.reorganize", context: obs.reorganizationContext ?? {} });
  }
  if (obs.activeDecisionKind === "custody.reassignTransport" || obs.activeDecisionKind === "custody.assignGuard" || obs.activeDecisionKind === "ops.prisoners" || obs.activeDecisionKind === "ops.move") {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind, context: obs.prisonerContext ?? {} });
  }
  if (obs.activeDecisionKind === "missions.bonusOrder" && obs.bonusOrderContext) {
    return buildLegalActionSpace(obs, rules, { kind: "missions.bonusOrder", context: obs.bonusOrderContext });
  }
  if (obs.activeDecisionKind === "missions.rearrange" && obs.hasActiveDecision) {
    return buildLegalActionSpace(obs, rules, { kind: "missions.rearrange", context: {} });
  }
  if (obs.activeDecisionKind === "missions.assign" && obs.hasActiveDecision) {
    return buildLegalActionSpace(obs, rules, { kind: "missions.assign", context: {} });
  }
  if (obs.activeDecisionKind === "camp.sweep" && obs.campSweepContext) {
    return buildLegalActionSpace(obs, rules, { kind: "camp.sweep", context: obs.campSweepContext });
  }
  if (obs.activeDecisionKind === "search.declare" && obs.searchResponseContext) {
    return buildLegalActionSpace(obs, rules, { kind: "search.declare", context: obs.searchResponseContext });
  }
  if (obs.activeDecisionKind === "search.respond" && obs.searchResponseContext) {
    return buildLegalActionSpace(obs, rules, { kind: "search.respond", context: obs.searchResponseContext });
  }
  if (obs.activeDecisionKind === "rebellion.purchase" && obs.rebellion?.placements[0]) {
    return buildLegalActionSpace(obs, rules, { kind: "rebellion.purchase", context: { ...obs.rebellion.placements[0] } });
  }
  if (obs.activeDecisionKind === "rebellion.attack" && obs.rebellion?.battles[0]) {
    return buildLegalActionSpace(obs, rules, { kind: "rebellion.attack", context: { environId: obs.rebellion.battles[0] } });
  }
  if (obs.activeDecisionKind === "base.detect" || obs.activeDecisionKind === "base.fire" || obs.activeDecisionKind === "loss.allocateTransit") {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind, context: obs.lossContext ?? {} });
  }
  if ((obs.activeDecisionKind === "loss.allocate" || obs.activeDecisionKind === "stack.overflow") && obs.lossContext) {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind, context: obs.lossContext });
  }
  if ((obs.activeDecisionKind === "event.chooseOption" || obs.activeDecisionKind === "missions.chooseTarget") && obs.optionContext) {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind, context: obs.optionContext });
  }
  if (obs.activeDecisionKind === "event.chooseForce" || obs.activeDecisionKind === "turn.replaceTransport") {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind,
      context: (obs.activeDecisionKind === "event.chooseForce" ? obs.operativeCombatContext : obs.rewardContext) ?? {} });
  }
  if (obs.activeDecisionKind === "reward.assign" && obs.rewardContext) {
    return buildLegalActionSpace(obs, rules, { kind: "reward.assign", context: obs.rewardContext });
  }
  if (obs.activeDecisionKind === "combat.nameLeader" && obs.leaderContext) {
    return buildLegalActionSpace(obs, rules, { kind: "combat.nameLeader", context: obs.leaderContext });
  }
  if (obs.activeDecisionKind === "item.respond" && obs.itemResponseContext) {
    return buildLegalActionSpace(obs, rules, { kind: "item.respond", context: obs.itemResponseContext });
  }
  if (obs.activeDecisionKind === "reaction.move" && obs.reactionContext) {
    return buildLegalActionSpace(obs, rules, { kind: "reaction.move", context: obs.reactionContext });
  }
  if (obs.activeDecisionKind?.startsWith("opcombat.") && obs.operativeCombatContext) {
    return buildLegalActionSpace(obs, rules, { kind: obs.activeDecisionKind, context: obs.operativeCombatContext });
  }
  if (obs.activeDecisionKind === "combat.declare" && obs.decisionTargetId) {
    return buildLegalActionSpace(obs, rules, {
      kind: "combat.declare", context: { environId: obs.decisionTargetId },
    });
  }
  if (obs.activeDecisionKind === "missions.bankOrContinue") {
    return buildLegalActionSpace(obs, rules, {
      kind: "missions.bankOrContinue", context: { groupId: obs.decisionTargetId },
    });
  }
  if (role === obs.activeTurnRole && ["mission", "missions", "active_missions"].includes(obs.phase)) {
    const eligible = allEnvirons.filter(env => env.missionGroups.some(g => g.role === role && !g.aborted));
    if (!obs.missionDraw && eligible.length > 1) {
      return buildLegalActionSpace(obs, rules, {
        kind: "missions.chooseEnviron", context: { eligibleEnvironIds: eligible.map(env => env.id) },
      });
    }
    const current = obs.missionDraw ? allEnvirons.find(env => env.id === obs.missionDraw?.environId) : eligible[0];
    if (current && (obs.activeDecisionKind === "missions.bonusOrder" ||
        (obs.missionDraw && obs.missionDraw.drawCount >= obs.missionDraw.drawLimit))) {
      const groupIds = current.missionGroups.filter(g => g.role === role && !g.aborted && !g.isCamp).map(g => g.id);
      return buildLegalActionSpace(obs, rules, { kind: "missions.bonusOrder", context: { groupIds } });
    }
    if (current) {
      return buildLegalActionSpace(obs, rules, {
        kind: "missions.drawOrStop", context: { environId: current.id, canStopEarly: (obs.missionDraw?.drawCount ?? 0) > 0 },
      });
    }
    if (!obs.missionDraw && !allEnvirons.some(env => env.missionGroups.some(g => g.role === role))) {
      const assignments = buildLegalActionSpace(obs, rules, { kind: "missions.assign", context: {} });
      // The first option skips assignment. Keep normal phase advancement if it is the only one.
      if (assignments.enumerate(2).length > 1) return assignments;
    }
  }

  if (obs.phase === "movement" || obs.phase === "character_movement") {
    const movedSet = new Set<string>(obs.movedUnitIds ?? []);
    actions.push(...enumerateOperativeMoveActions(allEnvirons, rules, new Set([...movedSet, ...(obs.movedOperativeIds ?? [])]), role));
  }

  // 2. Military combat declarations where both sides have presence in an unresolved environ
  if (obs.phase === "military_combat" || obs.phase === "environ_military_combat") {
    const resolvedCombats = new Set<string>(obs.resolvedCombatEnvironIds ?? []);
    const phasingDeclined = new Set<string>(obs.phasingDeclinedCombatEnvironIds ?? []);
    const isPhasing = role === obs.activeTurnRole;
    for (const env of allEnvirons) {
      if (resolvedCombats.has(env.id)) continue;
      if (isPhasing && phasingDeclined.has(env.id)) continue;
      if (!isPhasing && !phasingDeclined.has(env.id)) continue;
      const hasOwn = env.military.some((m) => m.role === role);
      const hasEnemy = env.military.some((m) => m.role !== role);
      if (hasOwn && hasEnemy) {
        actions.push({
          type: "combat.declare",
          data: { environId: env.id, attack: true },
        });
        actions.push({
          type: "combat.declare",
          data: { environId: env.id, attack: false },
        });
      }
    }
  }

  // 3. Search & Public-Legality HQ Sweep (strictly public eligibility — V4 noninterference)
  if (obs.phase === "search" || obs.phase === "opposing_search") {
    const resolvedSearches = new Set<string>(obs.resolvedSearchKeys ?? []);
    for (const env of allEnvirons) {
      const hasOwnMilitary = env.military.some((m) => m.role === role);
      const hasOwnOperative = env.operatives.some(o => o.role === role && !o.disabledThisPhase &&
        (o.lane === "mission_stack" || o.lane === "military_stack"));
      const hasDetectedEnemyOp = env.operatives.some(
        (o) => o.role !== role && o.detected && o.lane === "mission_stack",
      );

      for (const searchType of ["military", "operative"] as const) {
        if (!hasDetectedEnemyOp || !(searchType === "military" ? hasOwnMilitary : hasOwnOperative)) continue;
        if (!resolvedSearches.has(`${env.id}::${searchType}`)) {
          addSearchChoices(env, [searchType], obs.consumedSearcherIds ?? []);
        }
      }

      // Public-legality HQ Sweep: legal in EVERY publicly HQ-eligible environ where Hegemony
      // has eligible searchers, regardless of whether HQ is actually there or previously swept.
      if (
        role === "hegemony" &&
        hqMode === "relocatable_extension" &&
        (hasOwnMilitary || hasOwnOperative)
      ) {
        const mode = hasOwnOperative ? "character" : "military";
        if (!resolvedSearches.has(`${env.id}::hq_sweep::${mode}`)) {
          actions.push({
            type: "hq.sweep",
            data: { environId: env.id, mode },
          });
        }
      }
    }
  }

  // 4. Relocatable HQ Initiation (Insurgent only, Character Movement, public/owner-private eligibility)
  if (
    role === "insurgent" &&
    hqMode === "relocatable_extension" &&
    (obs.phase === "character_movement" || obs.phase === "hq_transit_init") &&
    obs.hq.mode === "relocatable_extension" &&
    obs.hq.role === "insurgent" &&
    !obs.hq.destroyed &&
    obs.hq.cooldownRemainingPlayerTurns === 0 &&
    obs.hq.inTransitDestinationPlanetId === null
  ) {
    const cost = obs.tier === "galactic" ? 4 : 2;
    const balance = obs.hq.privateBalance ?? cost;
    const transports = enumerateEligibleHqTransports(obs, rules);
    if (balance >= cost && transports.length > 0) {
      for (const env of eligibleHqDestinations(obs, rules)) {
        const hasHegemonyMilitary = env.military.some((m) => m.role === "hegemony");
        if (!hasHegemonyMilitary && env.id !== obs.hq.locationEnvironId) {
          for (const tr of transports) {
            actions.push({
              type: "hq.initiateRelocation",
              data: {
                destinationEnvironId: env.id,
                destinationPlanetId: env.planetId,
                transportId: tr.transportId,
                pilotId: tr.pilotId,
              },
            });
          }
        }
      }
    }
  }

  // 5. Tier 3 Taxation (Hegemony only during resource_administration, Turn >= 2, once per turn)
  if (
    role === "hegemony" &&
    obs.tier === "galactic" &&
    obs.phase === "resource_administration" &&
    obs.turn >= 2 &&
    obs.taxationResolvedThisTurn !== true
  ) {
    actions.push(...enumerateTaxationActions(obs, rules));
  }

  // 6. Phase advancement in headless forward-model rollouts (only when no active authoritative prompt)
  actions.push({
    type: "advance_phase",
    data: { fromPhase: obs.phase },
  });

  const other = searchSpace();
  return obs.phase === "movement" || obs.phase === "surface_movement_and_landings" || obs.phase === "interplanetary_movement"
    ? movementSpace(allEnvirons, new Set([...(obs.movedUnitIds ?? []), ...(obs.movedOperativeIds ?? [])]), role, other)
    : other;
}

/**
 * Wraps a Phase 1 `LegalActionSet` (both `enumerated` and composed `ActionBuilder`)
 * into a deterministic V2 `LegalActionSpace` using on-demand BFS enumeration.
 */
export function wrapLegacyLegalActionSet(
  legal: LegalActionSet,
  ..._legacyLimits: number[]
): LegalActionSpace {
  if (legal.mode === "enumerated") {
    const payloads: ActionPayload[] = legal.actions.map((a) => ({
      type: a.kind,
      data: deepCloneJson(a.payload),
    }));
    return createLegalActionSpace(payloads);
  }

  const builder = legal.builder;
  return lazySpace(builder.kind, function* (rng) {
    const queue: Draft[] = [{}];
    const visited = new Set<string>(["{}"]);
    for (const draft of queue) {
      const opts = builder.describe(draft);
      if (opts.canCommit) {
        const action = builder.build(draft);
        if (action) yield action.payload;
      }
      for (const entry of rotated(opts.options, rng)) {
        if (!entry.enabled) continue;
        const next = { ...draft, [opts.step]: entry.id, ...entry.data };
        const key = canonicalStringify(next);
        if (!visited.has(key)) { visited.add(key); queue.push(next); }
      }
    }
  }, d => builder.build(d) !== null);
}
