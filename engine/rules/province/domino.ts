// Resolution and observer previews share the same quota accounting.
export {
  evaluateDominoCascade, type DominoTriggerFamily, type DominoDirection, type DominoTriggerEvent,
  type DominoPreviewPlanet as DominoPlanetNode, type DominoContext, type DominoShiftEntry,
  type DominoSkippedEntry, type DominoCascadeResult, type DominoQuotaSource,
} from "../queries/province-queries.js";

import type { Role } from "../../core/ids.js";
import type { FrameHandler, RuleContext } from "../contracts.js";
import { allocateFrameId, makePrompt } from "../politics/state-helpers.js";
import { evaluateDominoCascade, type DominoQuotaSource, type DominoTriggerEvent } from "../queries/province-queries.js";
import type { ProvinceBoard, ProvinceState } from "./types.js";

export type PendingDomino = NonNullable<ProvinceState["pendingDominoQueue"]>[number] & {
  readonly needsRebellionSpawn?: boolean;
};

const families = {
  1: "diplomacy_or_coup_shift_gte_2",
  2: "rebellion_start_or_stop",
  3: "insurgent_control_acquired",
} as const;

function dominoPlanets(board: ProvinceBoard, context: RuleContext) {
  return context.campaign.galaxy.systems.flatMap(system => system.planets.flatMap(def => {
    const planet = board.planets[def.id];
    if (!planet) return [];
    return [{
      planetId: def.id, loyalty: planet.loyalty, controlState: planet.controlState,
      systemId: system.id, provinceId: system.provinceId ?? system.id,
      isCentralSeat: !!def.isCentralGovernmentSeat,
      isProvincialCapital: !!def.isProvincialCapital ||
        !!context.campaign.galaxy.provinces?.some(p => p.capitalPlanetId === def.id),
      starFaringPopulations: def.starFaringPopulations ?? [],
    }];
  }));
}

export function createDominoTrigger(board: ProvinceBoard, context: RuleContext, id: string,
  family: 1 | 2 | 3, actingRole: Role, sourcePlanetId: string): PendingDomino {
  const planets = dominoPlanets(board, context);
  const source = planets.find(p => p.planetId === sourcePlanetId);
  if (!source || (family === 3 && actingRole !== "insurgent")) throw new Error("Invalid Domino source");
  const populationIds = [...new Set(source.starFaringPopulations)];
  const homes = context.campaign.galaxy.populationHomeworlds ?? {};
  return { id, family, actingRole, sourcePlanetId, populationIds, shiftedPlanetIds: [],
    systemTargetsRemaining: family === 1 ? 1 : planets.filter(p => p.systemId === source.systemId).length - 1,
    colonyQuotasByPopulation: Object.fromEntries(populationIds.map(pop =>
      [pop, homes[pop]?.includes(sourcePlanetId) ? "all" : family === 1 ? 1 : 2])),
  };
}

function withQueue(board: ProvinceBoard, pendingDominoQueue: readonly PendingDomino[]): ProvinceBoard {
  return { ...board, province: { ...board.province, pendingDominoQueue } };
}

// Preserve interrupted progress, ordering simultaneous conversions and deferred spawns by campaign position.
export function enqueueDominoTrigger(board: ProvinceBoard, context: RuleContext, trigger: PendingDomino) {
  return orderedQueue(board, context, [...board.province.pendingDominoQueue ?? [], trigger]);
}

function orderedQueue(board: ProvinceBoard, context: RuleContext, entries: readonly PendingDomino[]) {
  const order = dominoPlanets(board, context);
  const ordered = (match: (entry: PendingDomino) => boolean) =>
    order.flatMap(p => entries.filter(e => match(e) && e.sourcePlanetId === p.planetId));
  return withQueue(board, [...ordered(e => e.family === 3),
    ...entries.filter(e => e.family !== 3 && !e.needsRebellionSpawn),
    ...ordered(e => !!e.needsRebellionSpawn)]);
}

export function provinceDominoChoices(board: ProvinceBoard, context: RuleContext, entry: PendingDomino) {
  const planets = dominoPlanets(board, context);
  const homes = context.campaign.galaxy.populationHomeworlds ?? {};
  const flags = context.ruleset.config.variantFlags;
  const trigger: DominoTriggerEvent = { family: families[entry.family], sourcePlanetId: entry.sourcePlanetId,
    direction: entry.actingRole === "insurgent" ? "toward_insurgent" : "toward_hegemony", shiftMagnitude: 2 };
  const shifted = new Set(entry.shiftedPlanetIds);
  function candidate(planetId: string, quotaSource: DominoQuotaSource, substitution = false) {
    if (shifted.has(planetId)) return [];
    // Substitution replaces the colony restriction only. Apply all ordinary target guards.
    const result = evaluateDominoCascade(trigger, {
      planets, populationHomeworlds: substitution && quotaSource !== "system"
        ? { ...homes, [quotaSource.populationId]: [] } : homes,
      rebellionPropagationEligibility: !!flags.rebellionPropagationEligibility,
      selections: [{ planetId, quotaSource }],
    });
    const shift = result.shifts[0];
    return shift ? [{ shift, substitution, rebellion: !!result.delayedSecondaryTriggers.length }] : [];
  }
  const options = entry.systemTargetsRemaining > 0 ? planets.flatMap(p => candidate(p.planetId, "system")) : [];
  for (const populationId of entry.populationIds) {
    const remaining = entry.colonyQuotasByPopulation[populationId];
    if (!remaining) continue;
    const colonies = planets.flatMap(p => candidate(p.planetId, { populationId }));
    options.push(...colonies);
    if (flags.alternateHomeworldPropagation && (remaining === "all" || remaining >= 2) && colonies.length >= 2) {
      for (const home of homes[populationId] ?? []) options.push(...candidate(home, { populationId }, true));
    }
  }
  return options;
}

export const handleProvinceDominoCascadeFrame: FrameHandler<"province_domino_cascade"> = (state, frame, services, input) => {
  const fault = { state, step: { kind: "fault", code: "INVARIANT_VIOLATION" } } as const;
  if (!state.board?.province) return fault;
  const original = state.board as ProvinceBoard;
  const board = orderedQueue(original, services.context, original.province.pendingDominoQueue ?? []);
  const [entry, ...rest]: PendingDomino[] = [...board.province.pendingDominoQueue ?? []];
  const resume = (next: ProvinceBoard) => ({ state: { ...state, board: next }, step: { kind: "continue", frame } } as const);
  if (!entry) return input.kind === "action" ? fault :
    { state, step: { kind: "complete", result: { ...frame, status: "completed", payload: {} } } };
  if (entry.needsRebellionSpawn) {
    if (input.kind === "action") return fault;
    const { needsRebellionSpawn, ...pending } = entry;
    const planetId = entry.sourcePlanetId;
    const planet = board.planets[planetId];
    if (!planet || planet.controlState === "rebellion" || planet.controlState === "insurgent_controlled")
      return resume(withQueue(board, rest));
    const { frameId, allocators } = allocateFrameId(board, "rebellion_spawn");
    return { state: { ...state, board: withQueue({ ...board, allocators }, [pending, ...rest]) },
      step: { kind: "push", parent: frame, child: { kind: "rebellion_spawn", frameId, planetId,
        remainingPlacementEnvironIds: planet.environIds, withheldUnitIds: [], placedCombatEnvironIds: [] } } };
  }
  const options = provinceDominoChoices(board, services.context, entry);
  if (input.kind !== "action") {
    if (!options.length) return resume(withQueue(board, rest));
    const prompt = makePrompt({ ...state, board }, entry.actingRole, "missions.chooseTarget", {
      targetKind: "domino_targets", canPass: true, triggerId: entry.id, family: entry.family,
      sourcePlanetId: entry.sourcePlanetId, systemTargetsRemaining: entry.systemTargetsRemaining,
      colonyQuotasByPopulation: entry.colonyQuotasByPopulation,
      eligibleTargetIds: [...new Set(options.filter(o => !o.substitution).map(o => o.shift.targetPlanetId))],
      homeworldSubstitutionEligiblePopIds: [...new Set(options.flatMap(o =>
        o.substitution && o.shift.quotaSource !== "system" ? [o.shift.quotaSource.populationId] : []))],
      continuationStage: board.province.clock.strategicStage === "control_checkpoint"
        ? "control_checkpoint_domino" : "mission_domino",
    });
    return { state: prompt.state, step: { kind: "await", frame, decision: { mode: "single", prompt: prompt.prompt } } };
  }
  if (input.role !== entry.actingRole || input.action.kind !== "missions.chooseTarget") return fault;
  const payload = input.action.payload;
  const sub = payload["homeworldSubstitution"] as Record<string, unknown> | undefined;
  const quota = payload["quotaSource"] as DominoQuotaSource | undefined;
  if (payload["pass"] === true) return Object.keys(payload).length === 1 ? resume(withQueue(board, rest)) : fault;
  if (sub && ("quotaSource" in payload || "targetId" in payload)) return fault;
  const choice = options.find(({ shift, substitution }) => {
    const source = shift.quotaSource;
    if (substitution) return sub && source !== "system" && source.populationId === sub["populationId"] &&
      shift.targetPlanetId === sub["homeworldPlanetId"];
    return !sub && shift.targetPlanetId === payload["targetId"] && (source === "system" ? quota === "system" :
      quota !== "system" && quota?.populationId === source.populationId);
  });
  if (!choice) return fault;
  const { targetPlanetId: id, afterLoyalty: loyalty, quotaSource } = choice.shift;
  const quotas = { ...entry.colonyQuotasByPopulation };
  if (quotaSource !== "system") {
    const count = quotas[quotaSource.populationId];
    if (typeof count === "number") quotas[quotaSource.populationId] = count - (sub ? 2 : 1);
  }
  const updated = { ...entry, shiftedPlanetIds: [...entry.shiftedPlanetIds, id],
    systemTargetsRemaining: entry.systemTargetsRemaining - Number(quotaSource === "system"),
    colonyQuotasByPopulation: quotas };
  let next = withQueue({ ...board, planets: { ...board.planets, [id]: { ...board.planets[id]!, loyalty } },
    province: { ...board.province, planets: { ...board.province.planets,
      [id]: { ...board.province.planets[id]!, loyalty } } } }, [updated, ...rest]);
  if (choice.rebellion && !rest.some(e => e.needsRebellionSpawn && e.sourcePlanetId === id)) {
    const allocated = allocateFrameId(next, "domino");
    next = enqueueDominoTrigger({ ...next, allocators: allocated.allocators }, services.context,
      { ...createDominoTrigger(next, services.context, allocated.frameId, 2, "insurgent", id), needsRebellionSpawn: true });
  }
  return resume(next);
};
