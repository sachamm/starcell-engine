import { computeMaxFeasibleLossRemoval } from "../politics/state-helpers.js";
/**
 * Phase 3.0 `determinize(obs, rules, particle, rng): SimState` & `projectSimStateForSide`.
 *
 * Supports Tier 1 (`star_system`), Tier 2 (`province`), Tier 3 (`galactic`), and all
 * `hqMode`s (`disabled`, `fixed_baseline`, `relocatable_extension` including
 * `unobservedRelocationDebits`).
 *
 * Guarantees Projection Consistency:
 * `projectSimStateForSide(determinize(obs, rules, particle, rng), obs.viewerRole, rules)`
 * deep-equals `obs` on all observable fields for every sampled `BeliefParticle`.
 */

import { deepCloneJson } from "../../core/canonical.js";
import { projectPromptContext } from "../../core/projection/prompts.js";
import type { UnitTemplateDef, VictoryScheduleDef } from "../../core/campaign.js";
import type { HqMode } from "../../core/config.js";
import type { EnvironId, PlanetId, Role, UnitId, UnitTemplateId } from "../../core/ids.js";
import {
  buildManifestOrderMaps,
  toObservedStateV2,
  type ObservedConcealedStackV2,
  type ObservedEnvironV2,
  type ObservedHqViewV2,
  type ObservedMilitaryEntryV2,
  type ObservedPlanetV2,
  type ObservedStateV2,
} from "../../core/observation.js";
import type { ObservedRevealedUnit, ObservedState } from "../../core/projection/types.js";
import type {
  AgentRng,
  BeliefParticle,
  PublicRules,
  RulesDeckState,
  RulesEnvironState,
  RulesHqState,
  RulesPlanetState,
  RulesState,
  RulesUnitState,
  SimState,
} from "./types.js";

const DEFAULT_VICTORY_SCHEDULE: VictoryScheduleDef = {
  vpThreshold: 12,
  insurgentControlledPlanet: 9,
  rebellionPlanet: 6,
  unrestNonRebellionPlanet: 3,
  patrioticPlanet: -2,
  killedEnemyOperative: 1,
  killedFriendlyOperative: -1,
  capturedEnemyOperative: 2,
  capturedFriendlyOperative: -2,
  insurgentIntelObjective: 1,
  hegemonyIntelObjective: -1,
};

function resolveVictorySchedule(rules: PublicRules): VictoryScheduleDef {
  const sched = rules.catalog.victorySchedule as Partial<VictoryScheduleDef> | undefined;
  if (sched !== undefined && typeof sched.vpThreshold === "number") {
    return deepCloneJson(sched as VictoryScheduleDef);
  }
  return {
    ...DEFAULT_VICTORY_SCHEDULE,
    ...(rules.ruleset.tier === "galactic" ? { vpThreshold: 26 } : {}),
  };
}
function isObservedStateV2(obs: ObservedState | ObservedStateV2): obs is ObservedStateV2 {
  return "obsSeq" in obs && "hq" in obs && !("actionCount" in obs);
}

function normalizeObserved(
  obs: ObservedState | ObservedStateV2,
  rules: PublicRules,
): ObservedStateV2 {
  if (isObservedStateV2(obs)) {
    return obs;
  }
  return toObservedStateV2(obs, {
    obsSeq: obs.viewRevision ?? 0,
    tier: rules.ruleset.tier,
    hqMode: rules.ruleset.hqMode ?? "disabled",
    orderMaps: buildManifestOrderMaps(rules.catalog),
  });
}

function pickTemplateForRole(
  role: Role,
  templatesByRole: Readonly<Record<Role, readonly UnitTemplateDef[]>>,
  rng: AgentRng,
): { readonly id: UnitTemplateId; readonly environCombat: number; readonly mobile: boolean } {
  const candidates = templatesByRole[role];
  if (candidates.length === 0) {
    return {
      id: `${role}_generic_unit`,
      environCombat: 2,
      mobile: true,
    };
  }
  const picked = candidates[rng.nextInt(candidates.length)]!;
  return {
    id: picked.id,
    environCombat: picked.environCombat,
    mobile: picked.mobile,
  };
}

/**
 * Determinizes a viewer's `ObservedStateV2` (or Phase 1 `ObservedState`) + `BeliefParticle`
 * into a branded `SimState` suitable for fast multi-step forward-model rollouts.
 */
export function determinize(
  obsInput: ObservedState | ObservedStateV2,
  rules: PublicRules,
  particle: BeliefParticle,
  rng: AgentRng,
): SimState {
  const obs = normalizeObserved(obsInput, rules);
  const hqMode: HqMode = rules.ruleset.hqMode ?? obs.hq.mode;

  const templateMap = new Map<UnitTemplateId, UnitTemplateDef>();
  const templatesByRole: Record<Role, UnitTemplateDef[]> = {
    insurgent: [],
    hegemony: [],
  };
  for (const tpl of rules.catalog.units) {
    templateMap.set(tpl.id, tpl);
    templatesByRole[tpl.role].push(tpl);
  }

  // Public environ, planet taxation, and operative intelligence metadata from PublicCatalog
  const environMetaById = new Map<
    string,
    {
      readonly size?: number;
      readonly coupRating?: number | null;
      readonly hidingCapacity?: number;
      readonly searchModifier?: number;
      readonly environType?: string;
      readonly actionSection?: "urban" | "wild" | "special";
      readonly isHqEligible?: boolean;
    }
  >();
  const planetMetaById = new Map<
    string,
    {
      readonly provinceId?: string;
      readonly taxValue?: number;
      readonly isProvincialCapital?: boolean;
      readonly isFirstProvinceCapital?: boolean;
      readonly isCentralGovernmentSeat?: boolean;
      readonly taxScheduleSlot?: number;
    }
  >();
  const provinceById = new Map(
    (rules.catalog.provinces ?? []).map((pr) => [pr.id, pr] as const),
  );
  for (const sys of rules.catalog.systems) {
    const sysRec = sys as unknown as Record<string, unknown>;
    const sysProvinceId = typeof sysRec["provinceId"] === "string" ? sysRec["provinceId"] : undefined;
    for (const pDef of sys.planets) {
      const pRec = pDef as unknown as Record<string, unknown>;
      const provinceId =
        typeof pRec["provinceId"] === "string" ? pRec["provinceId"] : sysProvinceId;
      const provDef = provinceId !== undefined ? provinceById.get(provinceId) : undefined;
      const taxScheduleSlot =
        provDef?.taxScheduleSlot ?? (typeof pRec["taxScheduleSlot"] === "number" ? pRec["taxScheduleSlot"] : undefined);
      const isProvincialCapital =
        typeof pRec["isProvincialCapital"] === "boolean"
          ? pRec["isProvincialCapital"]
          : provDef !== undefined
            ? provDef.capitalPlanetId === pDef.id
            : undefined;
      planetMetaById.set(pDef.id, {
        ...(provinceId !== undefined ? { provinceId } : {}),
        ...(typeof pRec["taxValue"] === "number" ? { taxValue: pRec["taxValue"] } : {}),
        ...(isProvincialCapital !== undefined ? { isProvincialCapital } : {}),
        ...(typeof pRec["isFirstProvinceCapital"] === "boolean"
          ? { isFirstProvinceCapital: pRec["isFirstProvinceCapital"] }
          : {}),
        ...(typeof pRec["isCentralGovernmentSeat"] === "boolean"
          ? { isCentralGovernmentSeat: pRec["isCentralGovernmentSeat"] }
          : {}),
        ...(taxScheduleSlot !== undefined ? { taxScheduleSlot } : {}),
      });
      for (const eDef of pDef.environs) {
        const eRec = eDef as unknown as Record<string, unknown>;
        const rawSection = eRec["actionSection"];
        const actionSection =
          rawSection === "urban" || rawSection === "wild" || rawSection === "special"
            ? rawSection
            : undefined;
        environMetaById.set(eDef.id, {
          environType: eDef.environType,
          coupRating: eDef.coupRating ?? null,
          ...(typeof eDef.size === "number" ? { size: eDef.size } : {}),
          ...(typeof eDef.hidingCapacity === "number"
            ? { hidingCapacity: eDef.hidingCapacity }
            : {}),
          ...(typeof eDef.searchModifier === "number"
            ? { searchModifier: eDef.searchModifier }
            : {}),
          ...(actionSection !== undefined ? { actionSection } : {}),
          isHqEligible: !sys.hqForbidden && !rules.catalog.populationHomeworldIds?.includes(pDef.id) &&
            eDef.isHqEligible !== false,
        });
      }
    }
  }
  const operativeIntelligenceById: Record<string, number> = {};
  const operativeStatsById: Record<
    string,
    {
      readonly combat: number;
      readonly endurance: number;
      readonly intelligence: number;
      readonly diplomacy?: number;
      readonly leadership?: number;
    }
  > = {};
  for (const ch of rules.catalog.characters) {
    if (typeof ch.intelligence === "number") {
      operativeIntelligenceById[ch.id] = ch.intelligence;
    }
    if (typeof ch.combat === "number" && typeof ch.endurance === "number") {
      operativeStatsById[ch.id] = {
        combat: ch.combat,
        diplomacy: ch.diplomacy ?? 0,
        endurance: ch.endurance,
        intelligence: typeof ch.intelligence === "number" ? ch.intelligence : 1,
        ...(typeof ch.leadership === "number" ? { leadership: ch.leadership } : {}),
      };
    }
  }

  const actionCardLettersById: Record<
    string,
    {
      readonly urban: readonly string[];
      readonly special: readonly string[];
      readonly wild: readonly string[];
    }
  > = {};
  for (const card of rules.catalog.actionCards ?? []) {
    actionCardLettersById[card.id] = {
      urban: card.urban.letters,
      special: card.special.letters,
      wild: card.wild.letters,
    };
  }
  const missionDefsByKey: Record<
    string,
    {
      readonly minLetters: number;
      readonly maxLetters: number;
      readonly bonusDrawFormula?: import("../../core/campaign.js").BonusDrawFormula;
      readonly multiLetterBehavior: "immediate_single" | "bank_or_continue";
      readonly onFailureEffects?: readonly import("../../core/campaign.js").Effect[];
      readonly outcomesByLetterCount: Readonly<
        Record<string, readonly import("../../core/campaign.js").Effect[]>
      >;
    }
  > = {};
  for (const mDef of rules.catalog.missions ?? []) {
    missionDefsByKey[`${mDef.role}:${mDef.code}`] = {
      minLetters: mDef.minLetters,
      maxLetters: mDef.maxLetters,
      ...(mDef.bonusDrawFormula?.terms ? { bonusDrawFormula: deepCloneJson(mDef.bonusDrawFormula) } : {}),
      multiLetterBehavior: mDef.multiLetterBehavior,
      ...(mDef.onFailureEffects && { onFailureEffects: mDef.onFailureEffects }),
      outcomesByLetterCount: mDef.outcomesByLetterCount,
    };
  }

  const planetOrder: PlanetId[] = [];
  const planets: Record<PlanetId, RulesPlanetState> = {};
  const environs: Record<EnvironId, RulesEnvironState> = {};
  const units: Record<UnitId, RulesUnitState> = {};
  const allEnvironPlanetPairs: { readonly environId: EnvironId; readonly planetId: PlanetId; readonly eligible: boolean }[] = [];

  let syntheticUnitSeq = 1;

  for (const planet of obs.planets) {
    planetOrder.push(planet.id);
    const environIds: EnvironId[] = [];

    for (const env of planet.environs) {
      environIds.push(env.id);
      const unitIds: UnitId[] = [];

      const eligible = obs.activeDecisionKind === "missions.chooseTarget" &&
        obs.optionContext?.["targetKind"] !== "operative" && obs.optionContext?.["targetKind"] !== "prisoner" &&
        obs.optionContext?.["environId"] === env.id ? obs.optionContext["eligibleTargetIds"] : null;
      const disclosed = Array.isArray(eligible) ? eligible.filter((id): id is string =>
        typeof id === "string" && !env.military.some(m => m.kind === "revealed_unit" && m.unitId === id)) : [];
      for (const mil of env.military) {
        if (mil.kind === "revealed_unit") {
          unitIds.push(mil.unitId);
          const tpl = templateMap.get(mil.templateId);
          const temporary = mil.revealedThroughTurn !== undefined && mil.role !== obs.viewerRole &&
            !(mil.mobile && (rules.ruleset.variantFlags.keepMobileRevealed ||
              rules.ruleset.variantFlags.persistInspectedMobileVisibility));
          const isPubliclyRevealed = !temporary && (mil.role !== obs.viewerRole || (tpl !== undefined && !tpl.hiddenStrength));
          units[mil.unitId] = {
            id: mil.unitId,
            templateId: mil.templateId,
            ...(tpl?.environAffinity ? { environAffinity: tpl.environAffinity } : {}),
            role: mil.role,
            environId: env.id,
            environCombat: mil.environCombat,
            mobile: mil.mobile,
            revealed: isPubliclyRevealed,
            ...(temporary && { revealedThroughTurn: mil.revealedThroughTurn }),
          };
        } else {
          const stackKey = `${env.id}::${mil.role}`;
          const pinned = particle.concealedUnits?.[stackKey];
          for (let i = 0; i < mil.count; i += 1) {
            const pinnedTplId = pinned?.[i];
            const tpl =
              pinnedTplId !== undefined
                ? (templateMap.get(pinnedTplId) ?? {
                    id: pinnedTplId,
                    environCombat: 2,
                    mobile: true,
                  })
                : pickTemplateForRole(mil.role, templatesByRole, rng);
            const synthId: UnitId = (mil.role !== obs.activeTurnRole ? disclosed.shift() : undefined) ?? `sim_c_${mil.role}_${syntheticUnitSeq}`;
            syntheticUnitSeq += 1;
            unitIds.push(synthId);
            const affinity = templateMap.get(tpl.id)?.environAffinity;
            units[synthId] = {
              id: synthId,
              templateId: tpl.id,
              ...(affinity ? { environAffinity: affinity } : {}),
              role: mil.role,
              environId: env.id,
              environCombat: tpl.environCombat,
              mobile: tpl.mobile,
              revealed: false,
              concealedHandle: mil.handle,
              concealedFirstObservedSeq: mil.firstObservedSeq,
            };
          }
        }
      }

      const envMeta = environMetaById.get(env.id);
      allEnvironPlanetPairs.push({ environId: env.id, planetId: planet.id, eligible: envMeta?.isHqEligible !== false });
      environs[env.id] = {
        id: env.id,
        planetId: planet.id,
        unitIds,
        operatives: deepCloneJson(env.operatives),
        missionGroups: deepCloneJson(env.missionGroups),
        hasInsurgentCamp: env.hasInsurgentCamp,
        ...(env.hasInsurgentCamp && env.campUsableTurn != null && { campUsableTurn: env.campUsableTurn }),
        reactionStatus: env.reactionStatus,
        coupRating: envMeta?.coupRating ?? null,
        ...(envMeta?.size !== undefined ? { size: envMeta.size } : {}),
        ...(envMeta?.hidingCapacity !== undefined
          ? { hidingCapacity: envMeta.hidingCapacity }
          : {}),
        ...(envMeta?.searchModifier !== undefined
          ? { searchModifier: envMeta.searchModifier }
          : {}),
        ...(envMeta?.environType ? { environType: envMeta.environType } : {}),
        ...(envMeta?.actionSection !== undefined
          ? { actionSection: envMeta.actionSection }
          : {}),
        ...(envMeta?.isHqEligible !== undefined ? { isHqEligible: envMeta.isHqEligible } : {}),
      };
    }

    const pMeta = planetMetaById.get(planet.id);
    planets[planet.id] = {
      id: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environIds,
      ...(pMeta?.provinceId !== undefined ? { provinceId: pMeta.provinceId } : {}),
      ...(pMeta?.taxValue !== undefined ? { taxValue: pMeta.taxValue } : {}),
      ...(pMeta?.isProvincialCapital !== undefined
        ? { isProvincialCapital: pMeta.isProvincialCapital }
        : {}),
      ...(pMeta?.isFirstProvinceCapital !== undefined
        ? { isFirstProvinceCapital: pMeta.isFirstProvinceCapital }
        : {}),
      ...(pMeta?.isCentralGovernmentSeat !== undefined
        ? { isCentralGovernmentSeat: pMeta.isCentralGovernmentSeat }
        : {}),
      isStarFaringHomeworld: rules.catalog.populationHomeworldIds?.includes(planet.id) ?? false,
      ...(pMeta?.taxScheduleSlot !== undefined ? { taxScheduleSlot: pMeta.taxScheduleSlot } : {}),
    };
  }

  const hq = buildDeterminizedHq(obs, hqMode, particle, allEnvironPlanetPairs, rng);

  let deck: RulesDeckState | null = null;
  if (obs.deckSummary !== null) {
    const drawCount = obs.deckSummary.drawPileCount;
    const drawPile = (particle.actionDeckOrder ?? []).slice(0, drawCount);
    const total = drawCount + obs.deckSummary.discardPileCount + obs.deckSummary.resolvingCount +
      obs.deckSummary.reservedBonusCount;
    if (drawPile.length < total) {
      const ids = (rules.catalog.actionCards ?? []).map(card => card.id);
      const pinned = new Set(drawPile);
      let pool = ids.filter(id => !pinned.has(id));
      while (drawPile.length < total) {
        if (ids.length === 0) {
          drawPile.push(`sim_card_${drawPile.length + 1}`);
          continue;
        }
        // Draw without replacement until every catalog card has been used.
        if (pool.length === 0) pool = [...ids];
        const index = rng.nextInt(pool.length);
        drawPile.push(pool[index]!);
        pool[index] = pool[pool.length - 1]!;
        pool.pop();
      }
    }
    deck = {
      drawPile: drawPile.slice(0, drawCount),
      outsideDrawPile: drawPile.slice(drawCount),
      discardPileCount: obs.deckSummary.discardPileCount,
      resolvingCount: obs.deckSummary.resolvingCount,
      reservedBonusCount: obs.deckSummary.reservedBonusCount,
    };
  }

  // Infer a resolving card only from public tags. Never copy the host's deck order.
  const item = obs.itemResponseContext;
  const option = obs.optionContext;
  const force = obs.activeDecisionKind === "event.chooseForce" ? obs.operativeCombatContext : null;
  let pendingMissionCard = (obs.activeDecisionKind?.startsWith("opcombat.") || obs.activeDecisionKind === "search.respond" ||
    item?.["triggerKey"] === "combat:round_gt_1") && obs.viewerRole === obs.activeTurnRole
    ? obs.missionDraw?.interruptedCardId : undefined;
  const eventTarget = obs.activeDecisionKind === "missions.chooseTarget" && option && !option["groupId"] &&
    option["targetKind"] !== "operative" && option["targetKind"] !== "prisoner";
  if (force || eventTarget || option?.["eventId"] || (item?.["trigger"] === "on_action_card_drawn" && Array.isArray(item["eventTags"]))) {
    const env = environs[String(force?.["environId"] ?? option?.["environId"] ?? item?.["environId"])];
    const tags = item?.["eventTags"];
    const candidates = rules.catalog.actionCards?.filter(card => {
      const event = card[env?.actionSection ?? "urban"].event;
      if (force) return event.effects.some(e => e.kind === "found_attack" && e.attackers === "non_phasing_choice");
      if (eventTarget) return event.effects.some(e => e.kind === "eliminate_enemy_units" ||
        (e.kind === "choose_one" && e.options.some(o => o.effects.some(child => child.kind === "eliminate_enemy_units"))));
      if (option?.["eventId"]) return event.id === option["eventId"];
      return Array.isArray(tags) && event.tags.length === tags.length && event.tags.every(tag => tags.includes(tag));
    }) ?? [];
    if (candidates.length) {
      pendingMissionCard = candidates[candidates.length === 1 ? 0 : rng.nextInt(candidates.length)]!.id;
    }
  }
  if (pendingMissionCard && deck && deck.resolvingCount && deck.outsideDrawPile[0] !== pendingMissionCard) {
    const drawPile = [...deck.drawPile];
    const outsideDrawPile = [...deck.outsideDrawPile];
    const index = drawPile.indexOf(pendingMissionCard);
    if (index >= 0) drawPile[index] = outsideDrawPile[0]!;
    const outsideIndex = outsideDrawPile.indexOf(pendingMissionCard);
    if (outsideIndex > 0) outsideDrawPile[outsideIndex] = outsideDrawPile[0]!;
    outsideDrawPile[0] = pendingMissionCard;
    deck = { ...deck, drawPile, outsideDrawPile };
  }
  const resolvedTurnSlot: 1 | 2 | 3 | 4 =
    obs.turnSlot ?? (obs.activeTurnRole === "insurgent" ? 1 : 2);
  const resolvedPlayerTurnOrdinal =
    obs.playerTurnOrdinal ?? Math.max(1, (obs.turn - 1) * 4 + resolvedTurnSlot);

  const galactic =
    obs.tier === "galactic"
      ? {
          turnSlot: resolvedTurnSlot,
          playerTurnOrdinal: resolvedPlayerTurnOrdinal,
          activeAssignmentCardId: particle.strategicAssignmentQueue?.[0] ?? null,
          assignmentQueue: particle.strategicAssignmentQueue
            ? [...particle.strategicAssignmentQueue]
            : [],
          planetarySecrets: particle.planetarySecrets ? { ...particle.planetarySecrets } : {},
        }
      : null;

  // Sample hidden holdings for their simulated owners, which keeps them out of the draw pool.
  // Projection conceals the sampled identities from the original viewer again.
  const holders = [...Object.values(environs).flatMap(e => e.operatives), ...(obs.transit?.passengers ?? [])];
  const held = new Set(holders.flatMap(o => o.ownedPossessionIds ?? []));
  const pool = rules.catalog.possessions.map(p => p.id).filter(id => !held.has(id)).sort();
  // A pinned particle limits hidden holdings to the items it marks as out of the deck.
  const hiddenPool = particle.availablePossessionIds
    ? pool.filter(id => !particle.availablePossessionIds!.includes(id)) : pool;
  const sample = rng.fork("hidden-possessions");
  const sampledHoldings = new Map<string, string[]>();
  for (const op of holders) {
    const hidden = (op.possessionCount ?? 0) - (op.ownedPossessionIds?.length ?? 0);
    for (let i = 0; i < hidden && hiddenPool.length; i++) {
      const picked = hiddenPool.splice(sample.nextInt(hiddenPool.length), 1)[0]!;
      sampledHoldings.set(op.id, [...(sampledHoldings.get(op.id) ?? op.ownedPossessionIds ?? []), picked]);
    }
  }
  const withSampledHoldings = <T extends (typeof holders)[number]>(op: T): T => {
    const ownedPossessionIds = sampledHoldings.get(op.id);
    return ownedPossessionIds ? { ...op, ownedPossessionIds } : op;
  };
  if (sampledHoldings.size) {
    for (const id of Object.keys(environs)) {
      environs[id] = { ...environs[id]!, operatives: environs[id]!.operatives.map(withSampledHoldings) };
    }
  }
  const unavailablePossessionIds = particle.availablePossessionIds ? hiddenPool : [];
  const deployed = new Set(holders.map(op => op.id));
  // The public roster does not distinguish reserves from unseen or eliminated characters.
  const roster = rules.catalog.scenarioOperativeIds;
  const reserveOperatives = (["insurgent", "hegemony"] as const).flatMap(role => {
    const pinned = particle.reserveOperativeIdsByRole?.[role];
    const pool = rules.catalog.characters.filter(op => op.role === role && !deployed.has(op.id) &&
      (!roster || roster.includes(op.id)) && (!pinned || pinned.includes(op.id))
    ).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (!pinned && obs.eliminatedOperativesByRole?.[role]) {
      const sample = rng.fork("reserves:" + role);
      for (let i = 0; i < obs.eliminatedOperativesByRole[role] && pool.length; i++) {
        pool.splice(sample.nextInt(pool.length), 1);
      }
    }
    return pool;
  });
  const crossing = obs.transit;
  const mobile = templatesByRole[obs.activeTurnRole].filter(t => t.mobile);
  const transitRng = rng.fork("defense-fire");
  const transit = crossing ? {
    planetId: crossing.planetId, destinationEnvironId: crossing.destinationEnvironId,
    ...(crossing.detection && { detection: crossing.detection }),
    passengers: (crossing.passengers ?? []).map(withSampledHoldings),
    units: Array.from({ length: crossing.cohortCount }, (_, i) => {
      const known = crossing.units?.[i];
      const template = known ? templateMap.get(known.templateId) :
        mobile.length ? mobile[transitRng.nextInt(mobile.length)] : undefined;
      return { id: known?.id ?? "sim_transit_" + i, templateId: template?.id ?? "unknown",
        role: obs.activeTurnRole, environId: crossing.destinationEnvironId,
        environCombat: template?.environCombat ?? 1, mobile: true, revealed: false };
    }),
  } : null;
  let pendingCombatLosses: RulesState["pendingCombatLosses"];
  const lossCeiling = obs.lossContext?.["opposingLossCeiling"];
  const lossEnv = obs.lossContext?.["environId"];
  if (obs.activeDecisionKind === "loss.allocate" && obs.lossContext?.["context"] === "military_combat" &&
      typeof lossCeiling === "number" && lossCeiling > 0 && typeof lossEnv === "string") {
    const role = obs.viewerRole === "insurgent" ? "hegemony" : "insurgent";
    const opposing = Object.values(units).filter(u => u.role === role && u.environId === lossEnv);
    const eligibleUnitStrengths = Object.fromEntries(opposing.map(u => [u.id, u.environCombat]));
    const maxFeasibleRemoval = computeMaxFeasibleLossRemoval(Object.values(eligibleUnitStrengths), lossCeiling);
    if (maxFeasibleRemoval) pendingCombatLosses = { selected: [], remaining: [{ role, context: {
      context: "military_combat", environId: lossEnv, eligibleUnitIds: opposing.map(u => u.id),
      eligibleUnitStrengths, lossCeiling, maxFeasibleRemoval,
    } }] };
  }
  const state: RulesState = {
    ...(pendingCombatLosses && { pendingCombatLosses }),
    ruleset: rules.ruleset,
    optionalDetection: rules.ruleset.corrections.detectionDeclineMode === "optional_decline_clears_on_departure",
    ...(obs.transit !== undefined && { transit }),
    reserveOperatives,
    campaignId: obs.campaignId,
    scenarioId: obs.scenarioId,
    tier: obs.tier,
    viewerRole: obs.viewerRole,
    obsSeq: obs.obsSeq,
    turn: obs.turn,
    turnLimit: obs.turnLimit,
    phase: obs.phase,
    activeTurnRole: obs.activeTurnRole,
    intelObjective: {
      insurgent: obs.intelObjective.insurgent,
      hegemony: obs.intelObjective.hegemony,
    },
    ...(obs.eliminatedOperativesByRole !== undefined
      ? {
          eliminatedOperativesByRole: {
            insurgent: obs.eliminatedOperativesByRole.insurgent,
            hegemony: obs.eliminatedOperativesByRole.hegemony,
          },
        }
      : {}),
    ...(obs.movedOperativeIds !== undefined ? { movedOperativeIds: [...obs.movedOperativeIds] } : {}),
    ...(pendingMissionCard && { pendingMissionCard }),
    ...(obs.searchResponseContext !== undefined ? { searchResponseContext: deepCloneJson(obs.searchResponseContext) } : {}),
    ...(obs.rebellion !== undefined ? { rebellion: deepCloneJson(obs.rebellion) } : {}),
    ...(obs.campSweepContext !== undefined ? { campSweepContext: deepCloneJson(obs.campSweepContext) } : {}),
    ...(obs.prisonerContext !== undefined ? { prisonerContext: deepCloneJson(obs.prisonerContext) } : {}),
    ...(obs.bonusOrderContext !== undefined ? { bonusOrderContext: deepCloneJson(obs.bonusOrderContext) } : {}),
    ...(obs.lossContext !== undefined ? { lossContext: deepCloneJson(obs.lossContext) } : {}),
    ...(obs.optionContext !== undefined ? { optionContext: deepCloneJson(obs.optionContext) } : {}),
    ...(obs.rewardContext !== undefined ? { rewardContext: deepCloneJson(obs.rewardContext) } : {}),
    ...(obs.leaderContext !== undefined ? { leaderContext: deepCloneJson(obs.leaderContext) } : {}),
    ...(obs.itemResponseContext !== undefined ? { itemResponseContext: deepCloneJson(obs.itemResponseContext) } : {}),
    ...(obs.reorganizationContext !== undefined ? { reorganizationContext: deepCloneJson(obs.reorganizationContext) } : {}),
    ...(obs.reactionContext !== undefined ? { reactionContext: deepCloneJson(obs.reactionContext) } : {}),
    ...(obs.operativeCombatContext !== undefined ? { operativeCombatContext: deepCloneJson(obs.operativeCombatContext) } : {}),
    ...(obs.eventOptOuts && { eventOptOuts: [...obs.eventOptOuts] }),
    ...(obs.missionEventHistory && { missionEventHistory: [...obs.missionEventHistory] }),
    ...(obs.missionDraw !== undefined ? { missionDraw: obs.missionDraw && { environId: obs.missionDraw.environId,
      ...(obs.missionDraw.drawnPlanetLoyalty !== undefined && { drawnPlanetLoyalty: obs.missionDraw.drawnPlanetLoyalty }),
      drawCount: obs.missionDraw.drawCount, drawLimit: obs.missionDraw.drawLimit } } : {}),
    ...(obs.movedUnitIds !== undefined ? { movedUnitIds: [...obs.movedUnitIds] } : {}),
    ...(obs.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...obs.resolvedCombatEnvironIds] }
      : {}),
    ...(obs.phasingDeclinedCombatEnvironIds !== undefined
      ? { phasingDeclinedCombatEnvironIds: [...obs.phasingDeclinedCombatEnvironIds] }
      : {}),
    ...(obs.setupPool && { setupPool: deepCloneJson(obs.setupPool) }),
    ...(obs.consumedSearcherIds && { consumedSearcherIds: [...obs.consumedSearcherIds] }),
    ...(obs.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...obs.resolvedSearchKeys] }
      : {}),
    ...(obs.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: obs.taxationResolvedThisTurn }
      : {}),
    ...(Object.keys(operativeIntelligenceById).length > 0
      ? { operativeIntelligenceById }
      : {}),
    ...(rules.catalog.actionCards && { cardEvents: rules.catalog.actionCards }),
    unitTemplates: rules.catalog.units,
    encounterSystems: rules.catalog.systems,
    ...(rules.catalog.sentryFallbacks && { sentryFallbacks: rules.catalog.sentryFallbacks }),
    transports: rules.catalog.transports,
    unavailablePossessionIds,
    possessionClassification: rules.ruleset.corrections.possessionClassification,
    possessions: rules.catalog.possessions,
    creatures: rules.catalog.creatures, speciesProfiles: rules.catalog.speciesProfiles,
    ...(Object.keys(operativeStatsById).length > 0 ? { operativeStatsById } : {}),
    transportStatsById: Object.fromEntries(rules.catalog.transports.map(t => [t.id, {
      maneuver: t.maneuver, ignorePilotNavCap: t.ignorePilotNavCap ?? false,
    }])),
    pilotNavigationById: Object.fromEntries(rules.catalog.characters.map(c => [c.id, c.navigation])),
    variantFlags: deepCloneJson(rules.ruleset.variantFlags),
    ...(rules.ruleset.tableOverrides !== undefined
      ? { tableOverrides: deepCloneJson(rules.ruleset.tableOverrides) }
      : {}),
    ...(rules.ruleset.variantFlags.persistInspectedMobileVisibility === true
      ? { persistInspectedMobileVisibility: true }
      : {}),
    ...(Object.keys(actionCardLettersById).length > 0 ? { actionCardLettersById } : {}),
    ...(Object.keys(missionDefsByKey).length > 0 ? { missionDefsByKey } : {}),
    planetOrder,
    planets,
    environs,
    units,
    deck,
    waitingOn: obs.waitingOn.map((w) => ({ role: w.role, waiting: true as const })),
    hasActiveDecision: obs.hasActiveDecision,
    ...(obs.activeDecisionKind !== undefined || obs.activeDecisionOrdinal !== undefined
      ? {
          activeDecisionOwnerRole: obs.viewerRole,
          ...(obs.activeDecisionKind !== undefined
            ? { activeDecisionKind: obs.activeDecisionKind }
            : {}),
          ...(obs.activeDecisionOrdinal !== undefined
            ? { activeDecisionOrdinal: obs.activeDecisionOrdinal }
            : {}),
        }
      : {}),
    hq,
    economy: {
      resourcesByRole: {
        insurgent: hq.insurgentPrivateBalance,
        hegemony: 0,
      },
      forcePointsByRole: {
        insurgent: obs.tier === "province" ? hq.insurgentPrivateBalance : 0,
        hegemony: 0,
      },
    },
    galactic,
    victorySchedule: resolveVictorySchedule(rules),
    ...(rules.catalog.victoryConditionAst && {
      victoryConditionAst: deepCloneJson(rules.catalog.victoryConditionAst),
      initialLoyaltyByPlanet: { ...rules.catalog.initialLoyaltyByPlanet },
    }),
    ...(rules.catalog.instantVictory !== undefined
      ? { instantVictory: deepCloneJson(rules.catalog.instantVictory) }
      : {}),
    terminalOutcome: obs.terminalOutcome ? deepCloneJson(obs.terminalOutcome) : null,
  };

  return state as SimState;
}

function buildDeterminizedHq(
  obs: ObservedStateV2,
  hqMode: HqMode,
  particle: BeliefParticle,
  allEnvirons: readonly { readonly environId: EnvironId; readonly planetId: PlanetId; readonly eligible: boolean }[],
  rng: AgentRng,
): RulesHqState {
  const obsHq = obs.hq;
  if (hqMode === "disabled" || obsHq.mode === "disabled") {
    return {
      mode: "disabled",
      exists: false,
      destroyed: false,
      locationEnvironId: null,
      locationPlanetId: null,
      hqRevealed: false,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      departureDetected: false,
      cooldownRemainingPlayerTurns: 0,
      excludedPlanetIds: [],
      immutableFacts: [],
      insurgentPrivateBalance: 0,
      unobservedRelocationDebits: 0,
    };
  }

  if (obsHq.role === "insurgent") {
    const debits = particle.unobservedRelocationDebits ?? 0;
    const baseBal = obsHq.privateBalance ?? 0;
    return {
      mode: obsHq.mode,
      exists: !obsHq.destroyed,
      destroyed: obsHq.destroyed,
      locationEnvironId: obsHq.locationEnvironId,
      locationPlanetId: obsHq.locationPlanetId,
      hqRevealed: obsHq.hqRevealed,
      inTransitDestinationEnvironId: particle.hqInTransitDestinationEnvironId ?? null,
      inTransitDestinationPlanetId: obsHq.inTransitDestinationPlanetId,
      departureDetected: false,
      cooldownRemainingPlayerTurns: obsHq.cooldownRemainingPlayerTurns,
      excludedPlanetIds: [],
      immutableFacts: [],
      insurgentPrivateBalance: baseBal,
      unobservedRelocationDebits: debits,
    };
  }

  // Hegemony viewer
  const excludedSet = new Set<string>(obsHq.excludedPlanetIds);
  const eligibleCandidates = allEnvirons.filter((e) => e.eligible && !excludedSet.has(e.planetId) &&
    (particle.hqLocationPlanetId == null || particle.hqLocationPlanetId === e.planetId));

  let sampledEnvId: EnvironId | null = particle.hqLocationEnvironId ?? null;
  let sampledPlanetId: PlanetId | null = particle.hqLocationPlanetId ?? null;

  if (obsHq.mode === "fixed_baseline" && obsHq.disclosedLocationEnvironId !== null) {
    sampledEnvId = obsHq.disclosedLocationEnvironId;
    const found = allEnvirons.find((e) => e.environId === sampledEnvId);
    sampledPlanetId = found?.planetId ?? sampledPlanetId;
  } else if (sampledEnvId === null && eligibleCandidates.length > 0) {
    const chosen = eligibleCandidates[rng.nextInt(eligibleCandidates.length)]!;
    sampledEnvId = chosen.environId;
    sampledPlanetId = chosen.planetId;
  } else if (sampledEnvId !== null && sampledPlanetId === null) {
    const found = allEnvirons.find((e) => e.environId === sampledEnvId);
    sampledPlanetId = found?.planetId ?? null;
  }

  const unobservedDebits = particle.unobservedRelocationDebits ?? 0;
  const basePrivateBalance = obs.tier === "galactic" ? 12 : 6;

  if (obsHq.mode === "fixed_baseline") {
    return {
      mode: "fixed_baseline",
      exists: obsHq.hqExists,
      destroyed: obsHq.destroyed,
      locationEnvironId: sampledEnvId,
      locationPlanetId: sampledPlanetId,
      hqRevealed: obsHq.disclosedLocationEnvironId !== null,
      inTransitDestinationEnvironId: null,
      inTransitDestinationPlanetId: null,
      departureDetected: false,
      cooldownRemainingPlayerTurns: 0,
      excludedPlanetIds: [...obsHq.excludedPlanetIds],
      immutableFacts: [],
      insurgentPrivateBalance: Math.max(0, basePrivateBalance - unobservedDebits),
      unobservedRelocationDebits: unobservedDebits,
    };
  }

  // relocatable_extension (Hegemony viewer)
  return {
    mode: "relocatable_extension",
    exists: obsHq.hqExists,
    destroyed: obsHq.destroyed,
    locationEnvironId: sampledEnvId,
    locationPlanetId: sampledPlanetId,
    hqRevealed: particle.hqRevealed ?? false,
    inTransitDestinationEnvironId: particle.hqInTransitDestinationEnvironId ?? null,
    inTransitDestinationPlanetId: particle.hqInTransitDestinationPlanetId ?? null,
    departureDetected: false,
    cooldownRemainingPlayerTurns: particle.hqCooldownRemainingPlayerTurns ?? 0,
    excludedPlanetIds: [...obsHq.excludedPlanetIds],
    immutableFacts: deepCloneJson(obsHq.immutableFacts),
    insurgentPrivateBalance: Math.max(0, basePrivateBalance - unobservedDebits),
    unobservedRelocationDebits: unobservedDebits,
  };
}

/**
 * Projects a `RulesState` / `SimState` back into `ObservedStateV2` for `viewerRole`.
 * Used to verify the Projection Consistency Property:
 * `projectSimStateForSide(determinize(obs, rules, particle, rng), obs.viewerRole, rules)`
 * deep-equals `obs` on all observable fields.
 */
export function projectSimStateForSide(
  state: RulesState,
  viewerRole: Role,
  rules?: PublicRules,
): ObservedStateV2 & { readonly decisionTargetId?: string } {
  const possessionCountsVisible = rules?.ruleset.visibility.possessionCountsVisible ?? false;
  const planets: ObservedPlanetV2[] = state.planetOrder.map((planetId) => {
    const planet = state.planets[planetId]!;
    const environs: ObservedEnvironV2[] = planet.environIds.map((envId) => {
      const env = state.environs[envId]!;
      const revealed: ObservedRevealedUnit[] = [];
      const concealedByRole = new Map<
        Role,
        { count: number; handle: string; firstObservedSeq: number }
      >();

      for (const unitId of env.unitIds) {
        const unit = state.units[unitId];
        if (unit === undefined) {
          continue;
        }
        if (unit.role === viewerRole || unit.revealed || (unit.revealedThroughTurn ?? -1) >= state.turn) {
          revealed.push({
            kind: "revealed_unit",
            unitId: unit.id,
            ...(unit.role !== viewerRole && !unit.revealed && unit.revealedThroughTurn !== undefined &&
              { revealedThroughTurn: unit.revealedThroughTurn }),
            templateId: unit.templateId,
            role: unit.role,
            environCombat: unit.environCombat,
            mobile: unit.mobile,
          });
        } else {
          const existing = concealedByRole.get(unit.role);
          if (existing === undefined) {
            concealedByRole.set(unit.role, {
              count: 1,
              handle: unit.concealedHandle ?? `h_${unit.role}_${state.obsSeq}`,
              firstObservedSeq: unit.concealedFirstObservedSeq ?? state.obsSeq,
            });
          } else {
            existing.count += 1;
          }
        }
      }

      const concealed: ObservedConcealedStackV2[] = [...concealedByRole.entries()]
        .map(([role, info]) => ({
          kind: "concealed_stack" as const,
          handle: info.handle,
          firstObservedSeq: info.firstObservedSeq,
          environId: env.id,
          role,
          count: info.count,
        }))
        .sort((a, b) => a.firstObservedSeq - b.firstObservedSeq);

      const military: ObservedMilitaryEntryV2[] = [...revealed, ...concealed];

      const projectedOperatives = env.operatives.map((op) => {
        const cloned = deepCloneJson(op);
        if (cloned.role === viewerRole) {
          return cloned;
        }
        const { statModifiers: _, ...visible } = cloned;
        return {
          ...visible,
          ownedPossessionIds: null,
          possessionCount: possessionCountsVisible ? cloned.possessionCount : null,
        };
      });

      return {
        id: env.id,
        planetId: env.planetId,
        military,
        operatives: projectedOperatives,
        missionGroups: deepCloneJson(env.missionGroups.map(({ targetOperativeId, declaredPossessionIds, ...group }) =>
          group.role === viewerRole ? { ...group, ...(targetOperativeId && { targetOperativeId }),
            ...(declaredPossessionIds && { declaredPossessionIds }) } : group)),
        hasInsurgentCamp: env.hasInsurgentCamp,
        ...(env.hasInsurgentCamp && env.campUsableTurn != null && { campUsableTurn: env.campUsableTurn }),
        reactionStatus: env.reactionStatus,
      };
    });

    return {
      id: planet.id,
      controlState: planet.controlState,
      actualController: planet.actualController,
      loyalty: planet.loyalty,
      coupMarker: planet.coupMarker,
      pdbLevel: planet.pdbLevel,
      pdbStatus: planet.pdbStatus,
      popularSurgeEnvironId: planet.popularSurgeEnvironId,
      environs,
    };
  });

  let hq: ObservedHqViewV2;
  if (state.hq.mode === "disabled") {
    hq = { mode: "disabled" };
  } else if (viewerRole === "insurgent") {
    hq = {
      mode: state.hq.mode,
      role: "insurgent",
      locationEnvironId: state.hq.locationEnvironId,
      locationPlanetId: state.hq.locationPlanetId,
      hqRevealed: state.hq.hqRevealed,
      destroyed: state.hq.destroyed,
      inTransitDestinationPlanetId: state.hq.inTransitDestinationPlanetId,
      cooldownRemainingPlayerTurns: state.hq.cooldownRemainingPlayerTurns,
      privateBalance: state.hq.insurgentPrivateBalance,
    };
  } else if (state.hq.mode === "fixed_baseline") {
    hq = {
      mode: "fixed_baseline",
      role: "hegemony",
      hqExists: state.hq.exists,
      destroyed: state.hq.destroyed,
      disclosedLocationEnvironId: state.hq.hqRevealed ? state.hq.locationEnvironId : null,
      excludedPlanetIds: [...state.hq.excludedPlanetIds],
    };
  } else {
    hq = {
      mode: "relocatable_extension",
      role: "hegemony",
      hqExists: state.hq.exists,
      destroyed: state.hq.destroyed,
      excludedPlanetIds: [...state.hq.excludedPlanetIds],
      immutableFacts: deepCloneJson(state.hq.immutableFacts),
    };
  }

  return {
    viewerRole,
    campaignId: state.campaignId,
    scenarioId: state.scenarioId,
    tier: state.tier,
    obsSeq: state.obsSeq,
    turn: state.turn,
    phase: state.phase,
    activeTurnRole: state.activeTurnRole,
    turnLimit: state.turnLimit,
    ...(state.galactic !== null
      ? {
          turnSlot: state.galactic.turnSlot,
          playerTurnOrdinal: state.galactic.playerTurnOrdinal,
        }
      : {}),
    intelObjective: {
      insurgent: state.intelObjective.insurgent,
      hegemony: state.intelObjective.hegemony,
    },
    ...(state.eliminatedOperativesByRole !== undefined
      ? {
          eliminatedOperativesByRole: {
            insurgent: state.eliminatedOperativesByRole.insurgent,
            hegemony: state.eliminatedOperativesByRole.hegemony,
          },
        }
      : {}),
    ...(state.movedOperativeIds !== undefined ? {
      movedOperativeIds: state.movedOperativeIds.filter(id =>
        planets.some(p => p.environs.some(e => e.operatives.some(op => op.role === viewerRole && op.id === id)))),
    } : {}),
    ...(state.searchResponseContext !== undefined ? {
      searchResponseContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.searchResponseContext ? projectPromptContext(state.activeDecisionKind, state.searchResponseContext) : null,
    } : {}),
    ...(state.rebellion !== undefined ? {
      rebellion: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.rebellion ? deepCloneJson(viewerRole === "insurgent" ? state.rebellion : {
          planetId: state.rebellion.planetId, placements: [], battles: state.rebellion.battles, inCombat: true,
        }) : null,
    } : {}),
    ...(state.campSweepContext !== undefined ? {
      campSweepContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.campSweepContext ? projectPromptContext(state.activeDecisionKind, state.campSweepContext) : null,
    } : {}),
    ...(state.prisonerContext !== undefined ? {
      prisonerContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.prisonerContext ? projectPromptContext(state.activeDecisionKind, state.prisonerContext) : null,
    } : {}),
    ...(state.bonusOrderContext !== undefined ? {
      bonusOrderContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.bonusOrderContext ? projectPromptContext(state.activeDecisionKind, state.bonusOrderContext) : null,
    } : {}),
    ...(state.transit !== undefined && { transit: state.transit && state.activeDecisionOwnerRole === viewerRole ? {
      planetId: state.transit.planetId, destinationEnvironId: state.transit.destinationEnvironId,
      cohortCount: state.transit.units.length,
      ...(state.transit.detection && { detection: state.transit.detection, passengers: state.transit.passengers.map(({ statModifiers: _, ...op }) =>
        ({ ...op, ownedPossessionIds: null, possessionCount: null })) }),
      ...(state.activeTurnRole === viewerRole && { units: state.transit.units.map(({ id, templateId }) => ({ id, templateId })),
        passengers: state.transit.passengers }),
    } : null }),
    ...(state.lossContext !== undefined ? {
      lossContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.lossContext ? projectPromptContext(state.activeDecisionKind, state.lossContext) : null,
    } : {}),
    ...(state.optionContext !== undefined ? {
      optionContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.optionContext ? projectPromptContext(state.activeDecisionKind,
          state.pendingEffectChoice?.stage === "outcome" && viewerRole !== state.activeTurnRole
            ? { environId: state.optionContext["environId"], options: state.optionContext["options"] }
            : state.optionContext) : null,
    } : {}),
    ...(state.rewardContext !== undefined ? {
      rewardContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.rewardContext ? projectPromptContext(state.activeDecisionKind, state.rewardContext) : null,
    } : {}),
    ...(state.leaderContext !== undefined ? {
      leaderContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.leaderContext ? projectPromptContext(state.activeDecisionKind, state.leaderContext) : null,
    } : {}),
    ...(state.itemResponseContext !== undefined ? {
      itemResponseContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.itemResponseContext ? projectPromptContext(state.activeDecisionKind, state.itemResponseContext) : null,
    } : {}),
    ...(state.reorganizationContext !== undefined ? {
      reorganizationContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.reorganizationContext ? projectPromptContext(state.activeDecisionKind, state.reorganizationContext) : null,
    } : {}),
    ...(state.reactionContext !== undefined ? {
      reactionContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.reactionContext ? projectPromptContext(state.activeDecisionKind, state.reactionContext) : null,
    } : {}),
    ...(state.operativeCombatContext !== undefined ? {
      operativeCombatContext: state.activeDecisionOwnerRole === viewerRole && state.activeDecisionKind &&
        state.operativeCombatContext ? projectPromptContext(state.activeDecisionKind, state.operativeCombatContext) : null,
    } : {}),
    ...(state.eventOptOuts && { eventOptOuts:
      viewerRole === "insurgent" ? [...state.eventOptOuts] : [] }),
    ...(state.missionEventHistory && { missionEventHistory:
      viewerRole === state.activeTurnRole ? [...state.missionEventHistory] : [] }),
    ...(state.missionDraw !== undefined ? {
      missionDraw: viewerRole === state.activeTurnRole && state.missionDraw ? { ...state.missionDraw,
        ...((state.activeDecisionKind?.startsWith("opcombat.") || state.activeDecisionKind === "search.respond" ||
          state.itemResponseContext?.["triggerKey"] === "combat:round_gt_1") && state.pendingMissionCard &&
          { interruptedCardId: state.pendingMissionCard }) } : null,
    } : {}),
    ...(state.movedUnitIds !== undefined
      ? {
          movedUnitIds: state.movedUnitIds.filter((uid) => state.units[uid]?.role === viewerRole),
        }
      : {}),
    ...(state.resolvedCombatEnvironIds !== undefined
      ? { resolvedCombatEnvironIds: [...state.resolvedCombatEnvironIds] }
      : {}),
    ...(state.phasingDeclinedCombatEnvironIds !== undefined
      ? { phasingDeclinedCombatEnvironIds: [...state.phasingDeclinedCombatEnvironIds] }
      : {}),
    ...(state.setupPool && { setupPool: viewerRole === state.viewerRole ? deepCloneJson(state.setupPool) : [] }),
    ...(state.consumedSearcherIds && { consumedSearcherIds: state.consumedSearcherIds.filter(id =>
      Object.values(state.environs).some(e => e.operatives.some(op => op.id === id && op.role === viewerRole))) }),
    ...(state.resolvedSearchKeys !== undefined
      ? { resolvedSearchKeys: [...state.resolvedSearchKeys] }
      : {}),
    ...(state.taxationResolvedThisTurn !== undefined
      ? { taxationResolvedThisTurn: state.taxationResolvedThisTurn }
      : {}),
    planets,
    deckSummary:
      state.deck !== null
        ? {
            drawPileCount: state.deck.drawPile.length,
            discardPileCount: state.deck.discardPileCount,
            resolvingCount: state.deck.resolvingCount,
            reservedBonusCount: state.deck.reservedBonusCount,
          }
        : null,
    waitingOn: state.waitingOn.map((w) => ({ role: w.role, waiting: true as const })),
    hasActiveDecision: state.hasActiveDecision,
    ...(state.activeDecisionOwnerRole === viewerRole
      ? {
          ...(state.orderedCombatEnvironId ? { decisionTargetId: state.orderedCombatEnvironId } : {}),
          ...(state.pendingBankGroupIds?.length ? { decisionTargetId: state.pendingBankGroupIds[0]! } : {}),
          ...(state.activeDecisionKind !== undefined
            ? { activeDecisionKind: state.activeDecisionKind }
            : {}),
          ...(state.activeDecisionOrdinal !== undefined
            ? { activeDecisionOrdinal: state.activeDecisionOrdinal }
            : {}),
        }
      : {}),
    hq,
    terminalOutcome: state.terminalOutcome ? deepCloneJson(state.terminalOutcome) : null,
  };
}
