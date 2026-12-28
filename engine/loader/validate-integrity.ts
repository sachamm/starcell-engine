import type {
  ActionCardDef,
  CampaignPack,
  Condition,
  Effect,
  InstantVictoryPredicate,
  MissionDef,
  RollTableRow,
  TransportDef,
} from "../core/campaign.js";
import type { RulesTier } from "../core/config.js";
import type { MissionCode, Role } from "../core/ids.js";
import { findUnsafePrototypeKeys, UNSAFE_PROTOTYPE_KEYS } from "./validate-schemas.js";

const MAX_UNIT_COUNT = 1000;

/**
 * Browser-safe referential integrity, roll_table partition, ignore_event tag,
 * and tier-filtering checks for Starcell Engine campaign packs.
 * Zero `node:*` imports (verified by tsconfig.sim.json and check:boundaries).
 */

export interface RollTablePartitionValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export function checkRollTablePartition(rows: readonly RollTableRow[]): RollTablePartitionValidation {
  const covered = new Set<number>();
  const errors: string[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (!Number.isInteger(row.from) || !Number.isInteger(row.to) || row.from < 1 || row.to > 6 || row.from > row.to) {
      errors.push(`rows[${i}]: invalid range [${row.from}, ${row.to}] (must satisfy 1 <= from <= to <= 6).`);
      continue;
    }
    for (let face = row.from; face <= row.to; face += 1) {
      if (covered.has(face)) {
        errors.push(`rows[${i}]: overlapping d6 face ${face}.`);
      }
      covered.add(face);
    }
  }

  for (let face = 1; face <= 6; face += 1) {
    if (!covered.has(face)) {
      errors.push(`roll_table is missing d6 face ${face}.`);
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, errors: [] };
}

function walkCondition(
  condition: Condition,
  path: string,
  characterIds: ReadonlySet<string>,
  errors: string[],
): void {
  if (condition.kind === "co_located_with") {
    if (!characterIds.has(condition.operativeId)) {
      errors.push(`${path}: co_located_with references unknown operative "${condition.operativeId}".`);
    }
    return;
  }
  if (condition.kind === "all_of" || condition.kind === "any_of") {
    for (let i = 0; i < condition.conditions.length; i += 1) {
      walkCondition(condition.conditions[i]!, `${path}.conditions[${i}]`, characterIds, errors);
    }
    return;
  }
  if (condition.kind === "not") {
    walkCondition(condition.condition, `${path}.condition`, characterIds, errors);
  }
}

function walkEffects(
  effects: readonly Effect[],
  path: string,
  characterIds: ReadonlySet<string>,
  allEventTags: ReadonlySet<string>,
  errors: string[],
): void {
  for (let i = 0; i < effects.length; i += 1) {
    const effect = effects[i]!;
    const effPath = `${path}[${i}]`;

    switch (effect.kind) {
      case "roll_table": {
        const res = checkRollTablePartition(effect.rows);
        if (!res.ok) {
          for (const err of res.errors) {
            errors.push(`${effPath}: ${err}`);
          }
        }
        for (let r = 0; r < effect.rows.length; r += 1) {
          walkEffects(effect.rows[r]!.effects, `${effPath}.rows[${r}].effects`, characterIds, allEventTags, errors);
        }
        break;
      }
      case "conditional": {
        walkCondition(effect.when, `${effPath}.when`, characterIds, errors);
        walkEffects(effect.then, `${effPath}.then`, characterIds, allEventTags, errors);
        if (effect.else !== undefined) {
          walkEffects(effect.else, `${effPath}.else`, characterIds, allEventTags, errors);
        }
        break;
      }
      case "choose_one": {
        const optionIds = new Set<string>();
        for (let o = 0; o < effect.options.length; o += 1) {
          const opt = effect.options[o]!;
          if (optionIds.has(opt.id)) {
            errors.push(`${effPath}.options[${o}]: duplicate option id "${opt.id}".`);
          }
          optionIds.add(opt.id);
          if (opt.feasibleWhen !== undefined) {
            walkCondition(opt.feasibleWhen, `${effPath}.options[${o}].feasibleWhen`, characterIds, errors);
          }
          walkEffects(opt.effects, `${effPath}.options[${o}].effects`, characterIds, allEventTags, errors);
        }
        break;
      }
      case "ignore_event": {
        for (const tag of effect.eventTags) {
          if (!allEventTags.has(tag)) {
            errors.push(
              `${effPath}: ignore_event references unknown event tag "${tag}" (not present in any action card event tags or fallbackTags).`,
            );
          }
        }
        break;
      }
      case "adjust_resource": {
        if (!Number.isInteger(effect.delta)) {
          errors.push(`${effPath}: adjust_resource delta must be an integer.`);
        }
        break;
      }
      case "summon_sovereign":
      case "open_atrocity_opportunity":
        break;
      default:
        break;
    }
  }
}

function walkInstantVictoryPredicate(
  predicate: InstantVictoryPredicate,
  path: string,
  planetIds: ReadonlySet<string>,
  activePlanetIds: ReadonlySet<string>,
  errors: string[],
): void {
  if (predicate.kind === "specific_planet_plus_others_controlled") {
    if (!planetIds.has(predicate.planetId)) {
      errors.push(`${path}: references unknown planet "${predicate.planetId}".`);
    } else if (!activePlanetIds.has(predicate.planetId)) {
      errors.push(
        `${path}: references planet "${predicate.planetId}" which is not in the scenario's active systems.`,
      );
    }
    return;
  }
  if (predicate.kind === "all_of" || predicate.kind === "any_of") {
    for (let i = 0; i < predicate.predicates.length; i += 1) {
      walkInstantVictoryPredicate(
        predicate.predicates[i]!,
        `${path}.predicates[${i}]`,
        planetIds,
        activePlanetIds,
        errors,
      );
    }
  }
}

function checkUniqueIds(
  items: readonly { readonly id: string }[],
  label: string,
  errors: string[],
): Set<string> {
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const id = items[i]!.id;
    if (seen.has(id)) {
      errors.push(`${label}[${i}]: duplicate id "${id}".`);
    }
    seen.add(id);
  }
  return seen;
}

/**
 * Filters an Action Card's mission letters to only those defined in the given rules tier.
 * Out-of-tier letters (e.g. E, H, J, Q in star_system) are stripped cleanly without error.
 */
export function filterActionCardLettersForTier(
  cards: readonly ActionCardDef[],
  missions: readonly MissionDef[],
  tier: RulesTier,
): readonly ActionCardDef[] {
  const tierCodes = new Set<MissionCode>();
  for (const mission of missions) {
    if (mission.availableTiers.includes(tier)) {
      tierCodes.add(mission.code);
    }
  }

  return cards.map((card) => ({
    ...card,
    urban: {
      ...card.urban,
      letters: card.urban.letters.filter((code) => tierCodes.has(code)),
    },
    special: {
      ...card.special,
      letters: card.special.letters.filter((code) => tierCodes.has(code)),
    },
    wild: {
      ...card.wild,
      letters: card.wild.letters.filter((code) => tierCodes.has(code)),
    },
  }));
}

export function validateCampaignReferentialIntegrity(pack: CampaignPack): readonly string[] {
  const errors: string[] = [];
  errors.push(...findUnsafePrototypeKeys(pack, ""));

  // 1. Collect all unique entity IDs
  const systemIds = checkUniqueIds(pack.galaxy.systems, "galaxy.systems", errors);
  const provinceIds =
    pack.galaxy.provinces !== undefined
      ? checkUniqueIds(pack.galaxy.provinces, "galaxy.provinces", errors)
      : new Set<string>();
  const planetIds = new Set<string>();
  const planetToSystem = new Map<string, string>();
  const environIds = new Set<string>();
  const speciesIds = checkUniqueIds(pack.galaxy.speciesProfiles, "galaxy.speciesProfiles", errors);
  const creatureIds = checkUniqueIds(pack.galaxy.creatures, "galaxy.creatures", errors);
  const characterIds = checkUniqueIds(pack.characters, "characters", errors);
  const sovereignIds =
    pack.sovereigns !== undefined
      ? checkUniqueIds(pack.sovereigns, "sovereigns", errors)
      : new Set<string>();
  const validSovereignIds = new Set<string>(sovereignIds);
  for (const c of pack.characters) {
    if (c.characterClass === "sovereign") {
      validSovereignIds.add(c.id);
    }
  }
  const unitIds = checkUniqueIds(pack.units, "units", errors);
  const missionIds = checkUniqueIds(pack.missions, "missions", errors);
  const cardIds = checkUniqueIds(pack.events, "events.actionCards", errors);
  const galacticEventIds =
    pack.galacticEvents !== undefined
      ? checkUniqueIds(pack.galacticEvents, "events.galacticEvents", errors)
      : new Set<string>();
  const secretIds =
    pack.planetarySecrets !== undefined
      ? checkUniqueIds(pack.planetarySecrets, "events.planetarySecrets", errors)
      : new Set<string>();
  const possessionIds = checkUniqueIds(pack.possessions.possessions, "possessions.possessions", errors);
  const transportIds = checkUniqueIds(pack.possessions.transports, "possessions.transports", errors);
  checkUniqueIds(pack.scenarios, "scenarios", errors);

  // Suppress unused variable lint while preserving explicit uniqueness checks
  void missionIds;
  void cardIds;
  void galacticEventIds;

  const characterRoleById = new Map<string, Role>();
  for (const c of pack.characters) {
    characterRoleById.set(c.id, c.role);
  }
  const unitRoleById = new Map<string, Role>();
  const unitTiersById = new Map<string, readonly RulesTier[]>();
  for (const u of pack.units) {
    unitRoleById.set(u.id, u.role);
    unitTiersById.set(u.id, u.availableTiers);
  }
  const transportRoleById = new Map<string, Role>();
  const transportById = new Map<string, TransportDef>();
  for (const t of pack.possessions.transports) {
    transportRoleById.set(t.id, t.role);
    transportById.set(t.id, t);
  }

  // 2. Collect static tags U fallbackTags across all action card events
  const allEventTags = new Set<string>();
  for (const card of pack.events) {
    for (const section of [card.urban, card.special, card.wild] as const) {
      for (const tag of section.event.tags) {
        allEventTags.add(tag);
      }
      if (section.event.fallbackTags !== undefined) {
        for (const tag of section.event.fallbackTags) {
          allEventTags.add(tag);
        }
      }
    }
  }

  // 3. Galaxy integrity
  for (let s = 0; s < pack.galaxy.systems.length; s += 1) {
    const sys = pack.galaxy.systems[s]!;
    if (sys.provinceId !== undefined && !provinceIds.has(sys.provinceId)) {
      errors.push(`galaxy.systems[${s}].provinceId: unknown province "${sys.provinceId}".`);
    }
    if (sys.spaceRoutes !== undefined) {
      for (let r = 0; r < sys.spaceRoutes.length; r += 1) {
        const route = sys.spaceRoutes[r]!;
        if (!systemIds.has(route.toSystemId)) {
          errors.push(`galaxy.systems[${s}].spaceRoutes[${r}].toSystemId: unknown system "${route.toSystemId}".`);
        } else if (route.toSystemId === sys.id) {
          errors.push(
            `galaxy.systems[${s}].spaceRoutes[${r}].toSystemId: self-loop route to "${route.toSystemId}" is not allowed.`,
          );
        }
      }
    }
    for (let p = 0; p < sys.planets.length; p += 1) {
      const planet = sys.planets[p]!;
      if (planetIds.has(planet.id)) {
        errors.push(`galaxy.systems[${s}].planets[${p}]: duplicate planet id "${planet.id}".`);
      }
      planetIds.add(planet.id);
      planetToSystem.set(planet.id, sys.id);

      if (planet.sovereignId !== undefined && !validSovereignIds.has(planet.sovereignId)) {
        errors.push(
          `galaxy.systems[${s}].planets[${p}].sovereignId: unknown sovereign "${planet.sovereignId}".`,
        );
      }
      if (planet.starFaringPopulations !== undefined) {
        for (const popId of planet.starFaringPopulations) {
          if (UNSAFE_PROTOTYPE_KEYS.has(popId)) {
            errors.push(
              `galaxy.systems[${s}].planets[${p}].starFaringPopulations: forbidden prototype key "${popId}".`,
            );
          }
        }
      }

      for (let e = 0; e < planet.environs.length; e += 1) {
        const env = planet.environs[e]!;
        if (environIds.has(env.id)) {
          errors.push(`galaxy.systems[${s}].planets[${p}].environs[${e}]: duplicate environ id "${env.id}".`);
        }
        environIds.add(env.id);

        for (const spId of env.speciesTags) {
          if (!speciesIds.has(spId)) {
            errors.push(
              `galaxy.systems[${s}].planets[${p}].environs[${e}]: unknown speciesTag "${spId}".`,
            );
          }
        }
        if (env.creatureId !== null && !creatureIds.has(env.creatureId)) {
          errors.push(
            `galaxy.systems[${s}].planets[${p}].environs[${e}]: unknown creatureId "${env.creatureId}".`,
          );
        }
      }
    }
  }

  if (pack.galaxy.provinces !== undefined) {
    for (let p = 0; p < pack.galaxy.provinces.length; p += 1) {
      const prov = pack.galaxy.provinces[p]!;
      if (!planetIds.has(prov.capitalPlanetId)) {
        errors.push(`galaxy.provinces[${p}].capitalPlanetId: unknown planet "${prov.capitalPlanetId}".`);
      }
      for (const adjId of prov.adjacentProvinceIds) {
        if (!provinceIds.has(adjId)) {
          errors.push(`galaxy.provinces[${p}].adjacentProvinceIds: unknown province "${adjId}".`);
        } else if (adjId === prov.id) {
          errors.push(`galaxy.provinces[${p}].adjacentProvinceIds: province "${prov.id}" cannot be adjacent to itself.`);
        }
      }
    }
  }

  if (pack.galaxy.provincePolygons !== undefined) {
    for (const provId of Object.keys(pack.galaxy.provincePolygons)) {
      if (!provinceIds.has(provId)) {
        errors.push(`galaxy.provincePolygons.${provId}: unknown province "${provId}".`);
      }
    }
  }

  const populationHomeworldsMap = new Map<string, readonly string[]>();
  if (pack.galaxy.populationHomeworlds !== undefined) {
    for (const popId of Object.getOwnPropertyNames(pack.galaxy.populationHomeworlds)) {
      if (!Object.hasOwn(pack.galaxy.populationHomeworlds, popId)) {
        continue;
      }
      if (UNSAFE_PROTOTYPE_KEYS.has(popId)) {
        errors.push(`galaxy.populationHomeworlds.${popId}: forbidden prototype key "${popId}".`);
        continue;
      }
      const homePlanetIds = pack.galaxy.populationHomeworlds[popId];
      if (!Array.isArray(homePlanetIds)) {
        continue;
      }
      populationHomeworldsMap.set(popId, homePlanetIds);
      for (const pId of homePlanetIds) {
        if (!planetIds.has(pId)) {
          errors.push(`galaxy.populationHomeworlds.${popId}: unknown planet "${pId}".`);
        }
      }
    }
  }
  // L-P1-3: Validate starFaringPopulations against populationHomeworlds using prototype-safe Map lookups
  // whenever populationHomeworlds is explicitly provided (including an empty `{}` catalog).
  if (pack.galaxy.populationHomeworlds !== undefined) {
    for (let s = 0; s < pack.galaxy.systems.length; s += 1) {
      const sys = pack.galaxy.systems[s]!;
      for (let p = 0; p < sys.planets.length; p += 1) {
        const planet = sys.planets[p]!;
        if (planet.starFaringPopulations === undefined) {
          continue;
        }
        for (const popId of planet.starFaringPopulations) {
          if (UNSAFE_PROTOTYPE_KEYS.has(popId)) {
            continue;
          }
          const declaredHomeworlds = populationHomeworldsMap.get(popId);
          if (declaredHomeworlds === undefined) {
            errors.push(
              `galaxy.systems[${s}].planets[${p}].starFaringPopulations: unknown star-faring population "${popId}" not declared in galaxy.populationHomeworlds.`,
            );
          }
        }
      }
    }
  }

  if (!creatureIds.has(pack.galaxy.sentryFallbacks.one)) {
    errors.push(`galaxy.sentryFallbacks.one: unknown creatureId "${pack.galaxy.sentryFallbacks.one}".`);
  }
  if (!creatureIds.has(pack.galaxy.sentryFallbacks.two)) {
    errors.push(`galaxy.sentryFallbacks.two: unknown creatureId "${pack.galaxy.sentryFallbacks.two}".`);
  }

  for (let c = 0; c < pack.galaxy.creatures.length; c += 1) {
    const creature = pack.galaxy.creatures[c]!;
    const base = `galaxy.creatures[${c}]`;
    if (creature.attackWhen !== undefined) {
      walkCondition(creature.attackWhen, `${base}.attackWhen`, characterIds, errors);
    }
    if (creature.onEncounter !== undefined) {
      walkEffects(creature.onEncounter, `${base}.onEncounter`, characterIds, allEventTags, errors);
    }
    if (creature.onDefeated !== undefined) {
      walkEffects(creature.onDefeated, `${base}.onDefeated`, characterIds, allEventTags, errors);
    }
    if (creature.onSurvivesRound !== undefined) {
      for (let r = 0; r < creature.onSurvivesRound.length; r += 1) {
        walkEffects(
          creature.onSurvivesRound[r]!.effects,
          `${base}.onSurvivesRound[${r}].effects`,
          characterIds,
          allEventTags,
          errors,
        );
      }
    }
  }

  // 4. Factions integrity
  const factionRoles = new Set<Role>();
  const factionUnitPoolLimitsByRole = new Map<Role, ReadonlyMap<string, number>>();
  for (let f = 0; f < pack.factions.factions.length; f += 1) {
    const faction = pack.factions.factions[f]!;
    if (factionRoles.has(faction.role)) {
      errors.push(`factions.factions[${f}]: duplicate faction role "${faction.role}".`);
    }
    factionRoles.add(faction.role);
    const roleLimits = new Map<string, number>();
    for (const unitId of Object.keys(faction.unitPoolLimits)) {
      if (!Object.hasOwn(faction.unitPoolLimits, unitId)) {
        continue;
      }
      const limit = faction.unitPoolLimits[unitId]!;
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_UNIT_COUNT) {
        errors.push(
          `factions.factions[${f}].unitPoolLimits.${unitId}: limit (${String(limit)}) must be a safe integer in [0, ${MAX_UNIT_COUNT}].`,
        );
      } else {
        roleLimits.set(unitId, limit);
      }
      if (!unitIds.has(unitId)) {
        errors.push(`factions.factions[${f}].unitPoolLimits.${unitId}: unknown unitTemplateId.`);
      } else if (unitRoleById.get(unitId) !== faction.role) {
        errors.push(
          `factions.factions[${f}].unitPoolLimits.${unitId}: unit role "${unitRoleById.get(unitId)}" does not match faction role "${faction.role}".`,
        );
      }
    }
    factionUnitPoolLimitsByRole.set(faction.role, roleLimits);
  }
  if (!factionRoles.has("insurgent") || !factionRoles.has("hegemony")) {
    errors.push('factions.factions: must define both "insurgent" and "hegemony" roles.');
  }

  const validateSovereignConfigRefs = (
    cfg: { readonly provinceId?: string; readonly homePlanetId?: string },
    cfgPath: string,
  ): void => {
    if (cfg.provinceId !== undefined && !provinceIds.has(cfg.provinceId)) {
      errors.push(`${cfgPath}.provinceId: unknown province "${cfg.provinceId}".`);
    }
    if (cfg.homePlanetId !== undefined && !planetIds.has(cfg.homePlanetId)) {
      errors.push(`${cfgPath}.homePlanetId: unknown planet "${cfg.homePlanetId}".`);
    }
  };

  // 5. Characters & Sovereigns integrity
  for (let i = 0; i < pack.characters.length; i += 1) {
    const ch = pack.characters[i]!;
    const base = `characters[${i}]`;
    if (ch.signatureTransportId !== undefined) {
      if (!transportIds.has(ch.signatureTransportId)) {
        errors.push(`${base}.signatureTransportId: unknown transport "${ch.signatureTransportId}".`);
      } else if (transportRoleById.get(ch.signatureTransportId) !== ch.role) {
        errors.push(
          `${base}.signatureTransportId: transport "${ch.signatureTransportId}" role does not match character role "${ch.role}".`,
        );
      }
    }
    if (ch.homePlanetIds !== undefined) {
      for (const pId of ch.homePlanetIds) {
        if (!planetIds.has(pId)) {
          errors.push(`${base}.homePlanetIds: unknown planet "${pId}".`);
        }
      }
    }
    if (ch.royalAffiliationIds !== undefined) {
      for (const sovId of ch.royalAffiliationIds) {
        if (!validSovereignIds.has(sovId)) {
          errors.push(`${base}.royalAffiliationIds: unknown sovereign "${sovId}".`);
        }
      }
    }
    if (ch.startingPossessionIds !== undefined) {
      for (const posId of ch.startingPossessionIds) {
        if (!possessionIds.has(posId)) {
          errors.push(`${base}.startingPossessionIds: unknown possession "${posId}".`);
        }
      }
    }
    if (ch.sovereignConfig !== undefined) {
      validateSovereignConfigRefs(ch.sovereignConfig, `${base}.sovereignConfig`);
    }
    if (ch.traits !== undefined) {
      const traitIds = new Set<string>();
      for (let t = 0; t < ch.traits.length; t += 1) {
        const trait = ch.traits[t]!;
        if (traitIds.has(trait.id)) {
          errors.push(`${base}.traits[${t}]: duplicate trait id "${trait.id}".`);
        }
        traitIds.add(trait.id);
        if (trait.when !== undefined) {
          walkCondition(trait.when, `${base}.traits[${t}].when`, characterIds, errors);
        }
        walkEffects(trait.effects, `${base}.traits[${t}].effects`, characterIds, allEventTags, errors);
      }
    }
  }

  if (pack.sovereigns !== undefined) {
    for (let i = 0; i < pack.sovereigns.length; i += 1) {
      const sov = pack.sovereigns[i]!;
      const base = `sovereigns[${i}]`;
      if (characterIds.has(sov.id)) {
        errors.push(`${base}.id: sovereign id "${sov.id}" conflicts with existing character id.`);
      }
      if (!provinceIds.has(sov.provinceId)) {
        errors.push(`${base}.provinceId: unknown province "${sov.provinceId}".`);
      }
      if (!planetIds.has(sov.homePlanetId)) {
        errors.push(`${base}.homePlanetId: unknown planet "${sov.homePlanetId}".`);
      }
      validateSovereignConfigRefs(sov.sovereignConfig, `${base}.sovereignConfig`);
    }
  }

  // 5b. Units integrity
  for (let i = 0; i < pack.units.length; i += 1) {
    const u = pack.units[i]!;
    if (u.replacementUnitId !== undefined) {
      if (!unitIds.has(u.replacementUnitId)) {
        errors.push(`units[${i}].replacementUnitId: unknown unitTemplateId "${u.replacementUnitId}".`);
      } else if (unitRoleById.get(u.replacementUnitId) !== u.role) {
        errors.push(
          `units[${i}].replacementUnitId: replacement unit "${u.replacementUnitId}" role "${unitRoleById.get(u.replacementUnitId)}" does not match unit role "${u.role}".`,
        );
      }
    }
  }

  // 6. Possessions & Transports integrity
  for (let i = 0; i < pack.possessions.possessions.length; i += 1) {
    const pos = pack.possessions.possessions[i]!;
    const base = `possessions.possessions[${i}]`;
    const modeIds = new Set<string>();
    for (let m = 0; m < pos.modes.length; m += 1) {
      const mode = pos.modes[m]!;
      if (modeIds.has(mode.id)) {
        errors.push(`${base}.modes[${m}]: duplicate mode id "${mode.id}".`);
      }
      modeIds.add(mode.id);
      if (mode.when !== undefined) {
        walkCondition(mode.when, `${base}.modes[${m}].when`, characterIds, errors);
      }
      walkEffects(mode.effects, `${base}.modes[${m}].effects`, characterIds, allEventTags, errors);
    }
  }

  for (let i = 0; i < pack.possessions.transports.length; i += 1) {
    const tr = pack.possessions.transports[i]!;
    const base = `possessions.transports[${i}]`;
    if (tr.ownerOperativeId !== undefined) {
      if (!characterIds.has(tr.ownerOperativeId)) {
        errors.push(`${base}.ownerOperativeId: unknown operative "${tr.ownerOperativeId}".`);
      } else if (characterRoleById.get(tr.ownerOperativeId) !== tr.role) {
        errors.push(`${base}.ownerOperativeId: operative "${tr.ownerOperativeId}" role mismatch.`);
      }
    }
    if (tr.exclusivePilotId !== undefined) {
      if (!characterIds.has(tr.exclusivePilotId)) {
        errors.push(`${base}.exclusivePilotId: unknown operative "${tr.exclusivePilotId}".`);
      } else if (characterRoleById.get(tr.exclusivePilotId) !== tr.role) {
        errors.push(`${base}.exclusivePilotId: operative "${tr.exclusivePilotId}" role mismatch.`);
      }
    }
    if (
      tr.ownerOperativeId !== undefined &&
      tr.exclusivePilotId !== undefined &&
      tr.ownerOperativeId !== tr.exclusivePilotId
    ) {
      errors.push(
        `${base}: ownerOperativeId "${tr.ownerOperativeId}" is incompatible with exclusivePilotId "${tr.exclusivePilotId}".`,
      );
    }
  }

  // 7. Missions integrity
  const missionCodeRolePairs = new Set<string>();
  const missionCodesByTier = new Map<RulesTier, Set<MissionCode>>();
  for (let i = 0; i < pack.missions.length; i += 1) {
    const m = pack.missions[i]!;
    const base = `missions[${i}]`;
    const pairKey = `${m.code}:${m.role}`;
    if (missionCodeRolePairs.has(pairKey)) {
      errors.push(`${base}: duplicate mission (code="${m.code}", role="${m.role}").`);
    }
    missionCodeRolePairs.add(pairKey);

    for (const tier of m.availableTiers) {
      let set = missionCodesByTier.get(tier);
      if (set === undefined) {
        set = new Set<MissionCode>();
        missionCodesByTier.set(tier, set);
      }
      set.add(m.code);
    }

    const MAX_MISSION_LETTERS = 20;
    const minLettersValid =
      Number.isSafeInteger(m.minLetters) && m.minLetters >= 1 && m.minLetters <= MAX_MISSION_LETTERS;
    const maxLettersValid =
      Number.isSafeInteger(m.maxLetters) && m.maxLetters >= 1 && m.maxLetters <= MAX_MISSION_LETTERS;
    if (!minLettersValid) {
      errors.push(
        `${base}: minLetters (${String(m.minLetters)}) must be a safe integer in [1, ${MAX_MISSION_LETTERS}].`,
      );
    }
    if (!maxLettersValid) {
      errors.push(
        `${base}: maxLetters (${String(m.maxLetters)}) must be a safe integer in [1, ${MAX_MISSION_LETTERS}].`,
      );
    }
    if (minLettersValid && maxLettersValid && m.minLetters > m.maxLetters) {
      errors.push(`${base}: minLetters (${m.minLetters}) cannot exceed maxLetters (${m.maxLetters}).`);
    }
    if (m.multiLetterBehavior === "immediate_single" && (m.minLetters !== 1 || m.maxLetters !== 1)) {
      errors.push(`${base}: immediate_single mission must have minLetters=1 and maxLetters=1.`);
    }

    const validOutcomeCounts = new Set<number>();
    const outcomeEntries = Object.entries(m.outcomesByLetterCount);
    if (outcomeEntries.length > MAX_MISSION_LETTERS) {
      errors.push(
        `${base}.outcomesByLetterCount: contains ${outcomeEntries.length} entries (maximum allowed is ${MAX_MISSION_LETTERS}).`,
      );
    }
    for (const [countKey, effs] of outcomeEntries) {
      const countNum = Number(countKey);
      const keyValid =
        /^[1-9][0-9]*$/.test(countKey) &&
        Number.isSafeInteger(countNum) &&
        countNum >= 1 &&
        countNum <= MAX_MISSION_LETTERS;
      if (
        !keyValid ||
        (minLettersValid && countNum < m.minLetters) ||
        (maxLettersValid && countNum > m.maxLetters)
      ) {
        errors.push(
          `${base}.outcomesByLetterCount.${countKey}: letter count must be within [${m.minLetters}, ${m.maxLetters}] and <= ${MAX_MISSION_LETTERS}.`,
        );
      } else {
        validOutcomeCounts.add(countNum);
      }
      walkEffects(effs, `${base}.outcomesByLetterCount.${countKey}`, characterIds, allEventTags, errors);
    }
    if (minLettersValid && maxLettersValid && m.minLetters <= m.maxLetters) {
      const expectedCardinality = m.maxLetters - m.minLetters + 1;
      if (validOutcomeCounts.size !== expectedCardinality) {
        for (let count = m.minLetters; count <= m.maxLetters; count += 1) {
          if (!validOutcomeCounts.has(count)) {
            errors.push(`${base}.outcomesByLetterCount: missing outcome entry for letter count "${count}".`);
          }
        }
      }
    }

    for (let c = 0; c < m.assignPrerequisites.length; c += 1) {
      walkCondition(m.assignPrerequisites[c]!, `${base}.assignPrerequisites[${c}]`, characterIds, errors);
    }
    if (m.completionPrerequisites !== undefined) {
      for (let c = 0; c < m.completionPrerequisites.length; c += 1) {
        walkCondition(m.completionPrerequisites[c]!, `${base}.completionPrerequisites[${c}]`, characterIds, errors);
      }
    }
    if (m.onFailureEffects !== undefined) {
      walkEffects(m.onFailureEffects, `${base}.onFailureEffects`, characterIds, allEventTags, errors);
    }
    if (m.onAbortEffects !== undefined) {
      walkEffects(m.onAbortEffects, `${base}.onAbortEffects`, characterIds, allEventTags, errors);
    }
  }

  // 8. Events integrity (note: out-of-tier mission letters on cards are intentionally allowed and filtered by tier)
  for (let i = 0; i < pack.events.length; i += 1) {
    const card = pack.events[i]!;
    for (const secName of ["urban", "special", "wild"] as const) {
      const ev = card[secName].event;
      const base = `events.actionCards[${i}].${secName}.event`;
      if (ev.when !== undefined) {
        walkCondition(ev.when, `${base}.when`, characterIds, errors);
      }
      walkEffects(ev.effects, `${base}.effects`, characterIds, allEventTags, errors);
    }
  }

  if (pack.galacticEvents !== undefined) {
    for (let i = 0; i < pack.galacticEvents.length; i += 1) {
      const ge = pack.galacticEvents[i]!;
      walkEffects(ge.effects, `events.galacticEvents[${i}].effects`, characterIds, allEventTags, errors);
    }
  }

  if (pack.planetarySecrets !== undefined) {
    for (let i = 0; i < pack.planetarySecrets.length; i += 1) {
      const sec = pack.planetarySecrets[i]!;
      walkEffects(sec.effects, `events.planetarySecrets[${i}].effects`, characterIds, allEventTags, errors);
    }
  }

  const strategicAssignmentIds = new Set<string>();
  if (pack.galaxy.strategicAssignments !== undefined) {
    for (let i = 0; i < pack.galaxy.strategicAssignments.length; i += 1) {
      const sa = pack.galaxy.strategicAssignments[i]!;
      if (strategicAssignmentIds.has(sa.id)) {
        errors.push(`galaxy.strategicAssignments[${i}]: duplicate strategic assignment id "${sa.id}".`);
      }
      strategicAssignmentIds.add(sa.id);
      for (const provId of sa.provinceIds) {
        if (!provinceIds.has(provId)) {
          errors.push(`galaxy.strategicAssignments[${i}].provinceIds: unknown province "${provId}".`);
        }
      }
    }
  }
  if (pack.strategicAssignments !== undefined) {
    for (let i = 0; i < pack.strategicAssignments.length; i += 1) {
      const sa = pack.strategicAssignments[i]!;
      if (strategicAssignmentIds.has(sa.id)) {
        errors.push(`events.strategicAssignments[${i}]: duplicate strategic assignment id "${sa.id}".`);
      }
      strategicAssignmentIds.add(sa.id);
      for (const provId of sa.provinceIds) {
        if (!provinceIds.has(provId)) {
          errors.push(`events.strategicAssignments[${i}].provinceIds: unknown province "${provId}".`);
        }
      }
    }
  }

  // 9. Scenarios integrity
  for (let i = 0; i < pack.scenarios.length; i += 1) {
    const scn = pack.scenarios[i]!;
    const base = `scenarios[${i}]`;
    const activeSystems = new Set<string>();
    const activePlanetIds = new Set<string>();
    for (const sysId of scn.activeSystemIds) {
      if (!systemIds.has(sysId)) {
        errors.push(`${base}.activeSystemIds: unknown system "${sysId}".`);
      }
      activeSystems.add(sysId);
    }
    for (const [planetId, sysId] of planetToSystem.entries()) {
      if (activeSystems.has(sysId)) {
        activePlanetIds.add(planetId);
      }
    }

    if (scn.planetOverrides !== undefined) {
      for (const planetId of Object.keys(scn.planetOverrides)) {
        if (!planetIds.has(planetId)) {
          errors.push(`${base}.planetOverrides.${planetId}: unknown planet.`);
        } else {
          const sysId = planetToSystem.get(planetId);
          if (sysId !== undefined && !activeSystems.has(sysId)) {
            errors.push(
              `${base}.planetOverrides.${planetId}: planet belongs to inactive system "${sysId}".`,
            );
          }
        }
      }
    }

    const scenarioTier = scn.ruleset.tier;
    const startingOps = new Set<string>();
    for (const role of ["hegemony", "insurgent"] as const) {
      const side = scn.startingForces[role];
      const roleStartingOps = new Set<string>(side.operativeIds);
      const rolePoolLimits = factionUnitPoolLimitsByRole.get(role);
      const aggregateStartingUnits = new Map<string, number>();

      for (let u = 0; u < side.units.length; u += 1) {
        const entry = side.units[u]!;
        const unitId = entry.unitTemplateId;
        if (
          !Number.isSafeInteger(entry.count) ||
          entry.count < 1 ||
          entry.count > MAX_UNIT_COUNT
        ) {
          errors.push(
            `${base}.startingForces.${role}.units[${u}].count: count (${String(entry.count)}) must be a safe integer in [1, ${MAX_UNIT_COUNT}].`,
          );
        } else {
          aggregateStartingUnits.set(unitId, (aggregateStartingUnits.get(unitId) ?? 0) + entry.count);
        }
        if (!unitIds.has(unitId)) {
          errors.push(`${base}.startingForces.${role}.units[${u}]: unknown unitTemplateId "${unitId}".`);
        } else if (unitRoleById.get(unitId) !== role) {
          errors.push(`${base}.startingForces.${role}.units[${u}]: unit "${unitId}" role mismatch.`);
        } else if (!unitTiersById.get(unitId)?.includes(scenarioTier)) {
          errors.push(
            `${base}.startingForces.${role}.units[${u}]: unit "${unitId}" is not available in scenario tier "${scenarioTier}".`,
          );
        }
      }

      if (rolePoolLimits !== undefined) {
        for (const [unitId, totalCount] of aggregateStartingUnits.entries()) {
          const limit = rolePoolLimits.get(unitId);
          if (limit !== undefined && totalCount > limit) {
            errors.push(
              `${base}.startingForces.${role}.units: aggregate count (${totalCount}) for unit "${unitId}" exceeds faction unitPoolLimits (${limit}).`,
            );
          }
        }
      }

      for (const opId of side.operativeIds) {
        if (!characterIds.has(opId)) {
          errors.push(`${base}.startingForces.${role}.operativeIds: unknown operative "${opId}".`);
        } else if (characterRoleById.get(opId) !== role) {
          errors.push(`${base}.startingForces.${role}.operativeIds: operative "${opId}" role mismatch.`);
        }
        startingOps.add(opId);
      }

      const seenRoleTransports = new Set<string>();
      const ownerToTransport = new Map<string, string>();
      const exclusivePilotToTransport = new Map<string, string>();
      for (const trId of side.transportIds) {
        if (seenRoleTransports.has(trId)) {
          errors.push(
            `${base}.startingForces.${role}.transportIds: duplicate starting transport "${trId}".`,
          );
          continue;
        }
        seenRoleTransports.add(trId);
        if (!transportIds.has(trId)) {
          errors.push(`${base}.startingForces.${role}.transportIds: unknown transport "${trId}".`);
          continue;
        }
        if (transportRoleById.get(trId) !== role) {
          errors.push(`${base}.startingForces.${role}.transportIds: transport "${trId}" role mismatch.`);
          continue;
        }
        const trDef = transportById.get(trId);
        if (trDef === undefined) {
          continue;
        }
        if (trDef.ownerOperativeId !== undefined) {
          if (!roleStartingOps.has(trDef.ownerOperativeId)) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: transport "${trId}" ownerOperativeId "${trDef.ownerOperativeId}" is not an active starting ${role} operative.`,
            );
          }
          const existingOwned = ownerToTransport.get(trDef.ownerOperativeId);
          if (existingOwned !== undefined) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: operative "${trDef.ownerOperativeId}" cannot own multiple starting transports ("${existingOwned}" and "${trId}").`,
            );
          } else {
            ownerToTransport.set(trDef.ownerOperativeId, trId);
          }
          const existingExclusive = exclusivePilotToTransport.get(trDef.ownerOperativeId);
          if (existingExclusive !== undefined && existingExclusive !== trId) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: operative "${trDef.ownerOperativeId}" has conflicting starting transport ownership ("${trId}") and exclusive pilot assignment ("${existingExclusive}").`,
            );
          }
        }
        if (trDef.exclusivePilotId !== undefined) {
          if (!roleStartingOps.has(trDef.exclusivePilotId)) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: transport "${trId}" exclusivePilotId "${trDef.exclusivePilotId}" is not an active starting ${role} operative.`,
            );
          }
          if (
            trDef.ownerOperativeId !== undefined &&
            trDef.ownerOperativeId !== trDef.exclusivePilotId
          ) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: transport "${trId}" ownerOperativeId "${trDef.ownerOperativeId}" is incompatible with exclusivePilotId "${trDef.exclusivePilotId}".`,
            );
          }
          const existingExcl = exclusivePilotToTransport.get(trDef.exclusivePilotId);
          if (existingExcl !== undefined) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: operative "${trDef.exclusivePilotId}" cannot be exclusive pilot of multiple starting transports ("${existingExcl}" and "${trId}").`,
            );
          } else {
            exclusivePilotToTransport.set(trDef.exclusivePilotId, trId);
          }
          const existingOwned = ownerToTransport.get(trDef.exclusivePilotId);
          if (existingOwned !== undefined && existingOwned !== trId) {
            errors.push(
              `${base}.startingForces.${role}.transportIds: operative "${trDef.exclusivePilotId}" has conflicting exclusive pilot assignment ("${trId}") and starting transport ownership ("${existingOwned}").`,
            );
          }
        }
      }
    }

    for (const posId of scn.startingForces.insurgent.possessionIds) {
      if (!possessionIds.has(posId)) {
        errors.push(`${base}.startingForces.insurgent.possessionIds: unknown possession "${posId}".`);
      }
    }
    if (
      scn.startingForces.insurgent.possessionIds.length > 0 &&
      scn.startingForces.insurgent.operativeIds.length === 0
    ) {
      errors.push(
        `${base}.startingForces.insurgent.possessionIds: starting possessions require at least one eligible starting insurgent operative.`,
      );
    }

    if (scn.reserveOperativeIds !== undefined) {
      for (const opId of scn.reserveOperativeIds) {
        if (!characterIds.has(opId)) {
          errors.push(`${base}.reserveOperativeIds: unknown operative "${opId}".`);
        } else if (startingOps.has(opId)) {
          errors.push(`${base}.reserveOperativeIds: operative "${opId}" is already in startingForces.`);
        }
      }
    }

    const reinforcementIds = new Set<string>();
    for (let r = 0; r < scn.reinforcements.length; r += 1) {
      const reinf = scn.reinforcements[r]!;
      const rBase = `${base}.reinforcements[${r}]`;
      if (reinforcementIds.has(reinf.id)) {
        errors.push(`${rBase}: duplicate reinforcement id "${reinf.id}".`);
      }
      reinforcementIds.add(reinf.id);
      if (
        !Number.isSafeInteger(reinf.count) ||
        reinf.count < 1 ||
        reinf.count > MAX_UNIT_COUNT
      ) {
        errors.push(
          `${rBase}.count: count (${String(reinf.count)}) must be a safe integer in [1, ${MAX_UNIT_COUNT}].`,
        );
      }
      if (
        reinf.trigger.kind === "on_planet_enters_rebellion" &&
        (!Number.isSafeInteger(reinf.trigger.countPerOccurrence) ||
          reinf.trigger.countPerOccurrence < 1 ||
          reinf.trigger.countPerOccurrence > MAX_UNIT_COUNT)
      ) {
        errors.push(
          `${rBase}.trigger.countPerOccurrence: count (${String(reinf.trigger.countPerOccurrence)}) must be a safe integer in [1, ${MAX_UNIT_COUNT}].`,
        );
      }
      if (!unitIds.has(reinf.unitTemplateId)) {
        errors.push(`${rBase}.unitTemplateId: unknown unitTemplateId "${reinf.unitTemplateId}".`);
      } else if (unitRoleById.get(reinf.unitTemplateId) !== reinf.role) {
        errors.push(`${rBase}.unitTemplateId: unit "${reinf.unitTemplateId}" role mismatch.`);
      } else if (!unitTiersById.get(reinf.unitTemplateId)?.includes(scenarioTier)) {
        errors.push(
          `${rBase}.unitTemplateId: unit "${reinf.unitTemplateId}" is not available in scenario tier "${scenarioTier}".`,
        );
      }
      if (reinf.alternateIfPdbRepairedUnitTemplateId !== undefined) {
        if (!unitIds.has(reinf.alternateIfPdbRepairedUnitTemplateId)) {
          errors.push(
            `${rBase}.alternateIfPdbRepairedUnitTemplateId: unknown unitTemplateId "${reinf.alternateIfPdbRepairedUnitTemplateId}".`,
          );
        } else if (unitRoleById.get(reinf.alternateIfPdbRepairedUnitTemplateId) !== reinf.role) {
          errors.push(
            `${rBase}.alternateIfPdbRepairedUnitTemplateId: unit "${reinf.alternateIfPdbRepairedUnitTemplateId}" role mismatch.`,
          );
        } else if (!unitTiersById.get(reinf.alternateIfPdbRepairedUnitTemplateId)?.includes(scenarioTier)) {
          errors.push(
            `${rBase}.alternateIfPdbRepairedUnitTemplateId: unit "${reinf.alternateIfPdbRepairedUnitTemplateId}" is not available in scenario tier "${scenarioTier}".`,
          );
        }
      }
    }

    if (scn.instantVictory.insurgent !== undefined) {
      walkInstantVictoryPredicate(
        scn.instantVictory.insurgent,
        `${base}.instantVictory.insurgent`,
        planetIds,
        activePlanetIds,
        errors,
      );
    }
    if (scn.instantVictory.hegemony !== undefined) {
      walkInstantVictoryPredicate(
        scn.instantVictory.hegemony,
        `${base}.instantVictory.hegemony`,
        planetIds,
        activePlanetIds,
        errors,
      );
    }

    if (scn.activeProvinceIds !== undefined) {
      for (const provId of scn.activeProvinceIds) {
        if (!provinceIds.has(provId)) {
          errors.push(`${base}.activeProvinceIds: unknown province "${provId}".`);
        }
      }
    }
    if (scn.activeSovereignIds !== undefined) {
      for (const sovId of scn.activeSovereignIds) {
        if (!validSovereignIds.has(sovId)) {
          errors.push(`${base}.activeSovereignIds: unknown sovereign "${sovId}".`);
        }
      }
    }
    if (scn.activeSecretIds !== undefined) {
      for (const secId of scn.activeSecretIds) {
        if (!secretIds.has(secId)) {
          errors.push(`${base}.activeSecretIds: unknown planetary secret "${secId}".`);
        }
      }
    }
    if (scn.activeStrategicAssignmentIds !== undefined) {
      for (const saId of scn.activeStrategicAssignmentIds) {
        if (!strategicAssignmentIds.has(saId)) {
          errors.push(`${base}.activeStrategicAssignmentIds: unknown strategic assignment "${saId}".`);
        }
      }
    }
    if (scn.expectedTurnBand !== undefined && scn.expectedTurnBand[0] > scn.expectedTurnBand[1]) {
      errors.push(
        `${base}.expectedTurnBand: lower bound (${scn.expectedTurnBand[0]}) cannot exceed upper bound (${scn.expectedTurnBand[1]}).`,
      );
    }

    if (scn.victoryConditionAst !== undefined) {
      const ast = scn.victoryConditionAst;
      const astBase = `${base}.victoryConditionAst`;
      const astComponentIds = new Set<string>();

      for (let p = 0; p < ast.instantPredicates.length; p += 1) {
        const pred = ast.instantPredicates[p]!;
        if (astComponentIds.has(pred.id)) {
          errors.push(`${astBase}.instantPredicates[${p}]: duplicate victory component id "${pred.id}".`);
        }
        astComponentIds.add(pred.id);
        walkInstantVictoryPredicate(
          pred.condition,
          `${astBase}.instantPredicates[${p}].condition`,
          planetIds,
          activePlanetIds,
          errors,
        );
      }

      if (ast.runningTerritorialSchedule !== undefined) {
        const schedId = ast.runningTerritorialSchedule.id;
        if (astComponentIds.has(schedId)) {
          errors.push(`${astBase}.runningTerritorialSchedule: duplicate victory component id "${schedId}".`);
        }
        astComponentIds.add(schedId);
      }

      if (ast.endOfGameScoring !== undefined) {
        const endId = ast.endOfGameScoring.id;
        if (astComponentIds.has(endId)) {
          errors.push(`${astBase}.endOfGameScoring: duplicate victory component id "${endId}".`);
        }
        astComponentIds.add(endId);

        for (let s = 0; s < ast.endOfGameScoring.schedules.length; s += 1) {
          const sched = ast.endOfGameScoring.schedules[s]!;
          const sBase = `${astBase}.endOfGameScoring.schedules[${s}]`;
          const metric = sched.metric;
          const subject = sched.subject;

          if (
            metric === "controlled_planets_weighted" ||
            metric === "political_loyalty_delta" ||
            metric === "rebellions_active"
          ) {
            if (subject.kind !== "all_planets") {
              errors.push(`${sBase}: metric "${metric}" requires subject.kind "all_planets", got "${subject.kind}".`);
            }
          } else if (metric === "named_planet_subset_controlled") {
            if (subject.kind !== "named_planet_ids") {
              errors.push(
                `${sBase}: metric "${metric}" requires subject.kind "named_planet_ids", got "${subject.kind}".`,
              );
            } else {
              for (const pId of subject.planetIds) {
                if (!planetIds.has(pId)) {
                  errors.push(`${sBase}.subject.planetIds: unknown planet "${pId}".`);
                } else if (!activePlanetIds.has(pId)) {
                  errors.push(
                    `${sBase}.subject.planetIds: planet "${pId}" is not in the scenario's active systems.`,
                  );
                }
              }
            }
          } else if (metric === "operatives_eliminated" || metric === "operatives_captured") {
            if (subject.kind !== "all_role_operatives") {
              errors.push(
                `${sBase}: metric "${metric}" requires subject.kind "all_role_operatives", got "${subject.kind}".`,
              );
            }
          } else if (metric === "intel_mission_vp_capped" || metric === "hq_revealed_status") {
            if (subject.kind !== "role") {
              errors.push(`${sBase}: metric "${metric}" requires subject.kind "role", got "${subject.kind}".`);
            }
          }

          if (
            metric === "controlled_planets_weighted" &&
            ast.runningTerritorialSchedule === undefined &&
            sched.planetClassWeights === undefined
          ) {
            errors.push(
              `${sBase}: metric "controlled_planets_weighted" requires planetClassWeights when runningTerritorialSchedule is absent.`,
            );
          }
        }
      }

      const precedenceSet = new Set<string>();
      for (let t = 0; t < ast.terminalPrecedence.length; t += 1) {
        const id = ast.terminalPrecedence[t]!;
        if (precedenceSet.has(id)) {
          errors.push(`${astBase}.terminalPrecedence[${t}]: duplicate id "${id}".`);
        }
        precedenceSet.add(id);
        if (!astComponentIds.has(id)) {
          errors.push(
            `${astBase}.terminalPrecedence[${t}]: references unknown victory component id "${id}".`,
          );
        }
      }
      for (const id of astComponentIds) {
        if (!precedenceSet.has(id)) {
          errors.push(
            `${astBase}.terminalPrecedence: missing victory component id "${id}" (must form 1:1 bijection).`,
          );
        }
      }
    }
  }

  return errors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
