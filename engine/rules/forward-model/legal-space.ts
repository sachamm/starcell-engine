/**
 * Phase 3.0 Public-Only `LegalActionSpace` reconstructible strictly from
 * `(ObservedStateV2, PublicRules, activePrompt?)` without ever inspecting authoritative `GameState`.
 *
 * Guarantees V4 noninterference: legal actions, categories, and canonical ordering
 * depend ONLY on publicly observable state and manifest declaration order.
 */

import type { Condition, MissionDef } from "../../core/campaign.js";
import type { ObservedPlanetV2, ObservedEnvironV2 } from "../../core/observation.js";
import { isLoyaltyLocked, shiftLoyaltyValue } from "../queries/tables.js";
import type { LoyaltyLevel, PlanetControlState } from "../../core/ids.js";
import { canRepairBase } from "./control.js";
import { getBaseStat } from "../effects/helpers.js";
import { CAMP_ALLOWED_MISSIONS } from "../missions/camp-sweep.js";
import type { ActionPayload, GameAction } from "../../core/actions.js";
import { canonicalStringify, compareOrdinal, deepCloneJson } from "../../core/canonical.js";
import type { WireDecisionRequest } from "../../core/session.js";
import { buildCampSweepOptions, rebellionAttackChoices, listEligibleViewerItems, buildItemResponseOptions, buildReactionOptions, buildRebellionPurchaseOptions } from "../legal/index.js";
import type { ActionBuilder, LegalActionSet } from "../legal/types.js";
import type {
  ActionCategorySummary,
  AgentRng,
  LegalActionSpace,
  ObservedStateV2,
  PublicRules,
} from "./types.js";

// Reject public contradictions. The host resolves unobservable prerequisites.
// Unknown facts (e.g. private reserve contents) stay unknown under negation.
function mayMeetMissionPrerequisites(
  rules: PublicRules, planet: ObservedPlanetV2, env: ObservedEnvironV2,
  mission: MissionDef, members: readonly string[], proposed?: readonly string[],
): boolean {
  const role = mission.role;
  const enemy = role === "insurgent" ? "hegemony" : "insurgent";
  const actor = rules.catalog.characters.find(c => c.id === members[0]);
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
        const member = rules.catalog.characters.find(ch => ch.id === id);
        if (!member) return false;
        const wounds = c.useEffective && c.stat === "combat"
          ? env.operatives.find(op => op.id === id)?.wounds ?? 0 : 0;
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
  const rest = other.enumerate();
  return {
    enumerate(limit = Number(total) + rest.length) {
      if (!Number.isInteger(limit) || limit < 0) throw new RangeError("limit must be a non-negative integer.");
      const result: ActionPayload[] = [];
      for (const origin of origins) {
        for (let i = 0n; i < origin.count && result.length < limit; i++) result.push(origin.at(i));
        if (result.length === limit) return result;
      }
      return result.concat(rest.slice(0, limit - result.length));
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
      let rank = sampleRank(rng, total + BigInt(rest.length));
      for (const origin of origins) {
        if (rank < origin.count) return origin.at(rank);
        rank -= origin.count;
      }
      return rest[Number(rank)]!;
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
        const ch = rules.catalog.characters.find((c) => c.id === op.id);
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
        const ch = rules.catalog.characters.find((c) => c.id === op.id);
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
  function addSearchChoices(env: typeof allEnvirons[number], remaining: readonly string[], consumed: readonly string[]) {
    const eligible = env.operatives.filter(op => op.role === role && !op.disabledThisPhase &&
      (op.lane === "mission_stack" || op.lane === "military_stack") && !consumed.includes(op.id));
    for (const searchType of remaining) {
      if (searchType === "military") {
        const leaders = eligible.filter(op =>
          rules.catalog.characters.some(c => c.id === op.id && c.leadership >= 1));
        for (const leaderId of [null, ...leaders.map(op => op.id)]) {
          actions.push({ type: "search.declare", data: { environId: env.id, searchType, leaderId } });
        }
      } else if (searchType === "operative") {
        const visit = (start: number, party: string[]) => {
          for (let i = start; i < eligible.length; i++) {
            const searcherIds = [...party, eligible[i]!.id];
            actions.push({ type: "search.declare", data: { environId: env.id, searchType, searcherIds } });
            visit(i + 1, searcherIds);
          }
        };
        visit(0, []);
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
            const charDef = rules.catalog.characters.find((c) => c.id === op.id);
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
        return createLegalActionSpace(actions);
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

        const subsets: (readonly string[])[] = [];
        const chosen: string[] = [];
        const dfs = (idx: number, sum: number): void => {
          if (subsets.length >= 16) return;
          if (sum === maxFeasible) {
            subsets.push([...chosen]);
            return;
          }
          if (sum > maxFeasible || idx >= eligibleUnitIds.length) return;
          const uid = eligibleUnitIds[idx]!;
          const w = weights.get(uid) ?? 1;
          chosen.push(uid);
          dfs(idx + 1, sum + w);
          chosen.pop();
          dfs(idx + 1, sum);
        };
        dfs(0, 0);

        for (const sub of subsets) {
          actions.push({ type: activePrompt.kind, data: { unitIds: sub } });
        }
        if (actions.length === 0) {
          actions.push({ type: activePrompt.kind, data: { unitIds: [] } });
        }
        return createLegalActionSpace(actions);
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
                const c = rules.catalog.characters.find((x) => x.id === op.id);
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
        const group = obs.planets.flatMap(p => p.environs).find(e => e.id === environId)
          ?.missionGroups.find(g => g.id === ctx["targetGroupId"]);
        const items = listEligibleViewerItems({
          phase: obs.phase, turnContext: { activeTurnRole: obs.activeTurnRole }, planets: obs.planets,
        }, rules.catalog, role, ["on_search_attempt", "passive"], {
          environId, allowedLanes: ["mission_stack"],
          ...(group && { ownerOperativeIds: new Set(group.memberIds ?? []) }),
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

  const other = createLegalActionSpace(actions);
  return obs.phase === "movement" || obs.phase === "surface_movement_and_landings" || obs.phase === "interplanetary_movement"
    ? movementSpace(allEnvirons, new Set([...(obs.movedUnitIds ?? []), ...(obs.movedOperativeIds ?? [])]), role, other)
    : other;
}

/**
 * Wraps a Phase 1 `LegalActionSet` (both `enumerated` and composed `ActionBuilder`)
 * into a deterministic V2 `LegalActionSpace` using bounded BFS enumeration.
 */
export function wrapLegacyLegalActionSet(
  legal: LegalActionSet,
  maxComposedCandidates = 64,
  maxVisitedDrafts = 256,
): LegalActionSpace {
  if (legal.mode === "enumerated") {
    const payloads: ActionPayload[] = legal.actions.map((a) => ({
      type: a.kind,
      data: deepCloneJson(a.payload),
    }));
    return createLegalActionSpace(payloads);
  }

  const builder: ActionBuilder = legal.builder;
  const collected: GameAction[] = [];
  const seen = new Set<string>();
  const queue: Readonly<Record<string, unknown>>[] = [{}];
  const visitedDrafts = new Set<string>([canonicalStringify({})]);

  const tryCollect = (draft: Readonly<Record<string, unknown>>): void => {
    if (collected.length >= maxComposedCandidates) return;
    const built = builder.build(draft);
    if (built === null) return;
    const cloned = deepCloneJson(built);
    const key = canonicalStringify(cloned);
    if (!seen.has(key)) {
      seen.add(key);
      collected.push(cloned);
    }
  };

  while (queue.length > 0 && collected.length < maxComposedCandidates) {
    const draft = queue.shift()!;
    const opts = builder.describe(draft);
    if (opts.canCommit) {
      tryCollect(draft);
    }
    const enabled = [...opts.options]
      .filter((entry) => entry.enabled)
      .sort((a, b) => compareOrdinal(a.id, b.id));

    for (const entry of enabled) {
      if (collected.length >= maxComposedCandidates) break;
      const nextDraft: Record<string, unknown> = {
        ...draft,
        [opts.step]: entry.id,
        ...(entry.data ?? {}),
      };
      const draftKey = canonicalStringify(nextDraft);
      if (!visitedDrafts.has(draftKey)) {
        if (visitedDrafts.size >= maxVisitedDrafts) break;
        visitedDrafts.add(draftKey);
        queue.push(nextDraft);
      }
    }
  }

  const payloads: ActionPayload[] = collected.map((a) => ({
    type: a.kind,
    data: a.payload,
  }));
  return createLegalActionSpace(payloads);
}
