import type { evaluateObservedCondition } from "../core/observed-conditions.js";
import { GENERATED_ENTITY_ID_RE } from "../core/allocators.js";
import { canonicalStringify } from "../core/canonical.js";
import type { ResolvedRuleset } from "../core/config.js";
import { isFpPurchasable, resolveEffectiveProvincePoolLimit, resolveEffectiveUnitTemplate,
  templateSupportsEnvironType, type EffectiveUnitTemplate } from "../core/unit-resolve.js";
import { provinceConfigDiagnostics } from "../rules/compile.js";
import { lookupOperativeCrtCell } from "../rules/tables/operative-crt.js";
import { UNIT_SQUAD_CHART } from "../rules/queries/tables/squad.js";

import type {
  ActionCardDef,
  CampaignPack,
  Condition,
  Effect,
  ProvinceInstantVictoryPredicate, ProvinceCondition, ScenarioDef, CharacterDef, StatKey,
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
  predicate: ProvinceInstantVictoryPredicate,
  path: string,
  planetIds: ReadonlySet<string>,
  activePlanetIds: ReadonlySet<string>,
  errors: string[],
): void {
  if (predicate.kind === "multi_named_planets_plus_others_controlled") {
    if (!predicate.planetIds.length || new Set(predicate.planetIds).size !== predicate.planetIds.length ||
        predicate.planetIds.some(id => !activePlanetIds.has(id)) ||
        !Number.isSafeInteger(predicate.otherCount) || predicate.otherCount < 0)
      errors.push(path + ": invalid multi_named_planets_plus_others_controlled planetIds or otherCount.");
    return;
  }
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
  const characters = [...pack.characters, ...pack.substituteTemplates ?? []];
  const cards = [...pack.events, ...pack.expandedDiceRows ?? []];
  for (const c of characters) {
    if (/^sub_/.test(c.id)) errors.push("Reserved substitute id: " + c.id);
  }
  const characterIds = checkUniqueIds(characters, "characters", errors);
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
  for (const card of cards) {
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
    for (const [id, limit] of Object.entries(faction.provinceUnitPoolLimits ?? {})) {
      if (unitRoleById.get(id) !== faction.role || !Number.isSafeInteger(limit) || limit < 0)
        errors.push("Invalid provinceUnitPoolLimits entry for " + id);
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
  for (let i = 0; i < characters.length; i += 1) {
    const ch = characters[i]!;
    const base = i < pack.characters.length ? `characters[${i}]` : `substituteTemplates[${i-pack.characters.length}]`;
    if (ch.signatureTransportId !== undefined) {
      if (!transportIds.has(ch.signatureTransportId)) {
        errors.push(`${base}.signatureTransportId: unknown transport "${ch.signatureTransportId}".`);
      } else if (transportRoleById.get(ch.signatureTransportId) !== ch.role) {
        errors.push(
          `${base}.signatureTransportId: transport "${ch.signatureTransportId}" role does not match character role "${ch.role}".`,
        );
      }
    }
    for (const id of ch.royalHomePlanetIds ?? []) {
      if (!planetIds.has(id)) errors.push(base+".royalHomePlanetIds: unknown planet "+id);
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
    const scope = m.locationScope ?? "environ";
    const pairKey = `${m.code}:${m.role}:${scope}`;
    if (missionCodeRolePairs.has(pairKey)) {
      errors.push(`${base}: duplicate mission (code="${m.code}", role="${m.role}", locationScope="${scope}").`);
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
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i]!;
    for (const secName of ["urban", "special", "wild"] as const) {
      const ev = card[secName].event;
      const base = (i < pack.events.length ? `events.actionCards[${i}]` : `events.expandedDiceRows[${i - pack.events.length}]`) + `.${secName}.event`;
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
          const limit = scenarioTier === "province" ? resolveEffectiveProvincePoolLimit(pack,role,unitId) : rolePoolLimits.get(unitId);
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
          if (metric === "planets_in_control_state" && !sched.controlStates?.length)
            errors.push(sBase + ": missing controlStates.");
          if (metric === "planets_at_loyalty" && sched.loyalty === undefined)
            errors.push(sBase + ": missing loyalty.");

          if (
            metric === "planets_in_control_state" || metric === "planets_at_loyalty" ||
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

const roles = ["insurgent", "hegemony"] as const;
const safe = BigInt(Number.MAX_SAFE_INTEGER);
const abs = (v: bigint) => (v < 0n ? -v : v);
const maximum = (values: readonly number[]) => values.reduce((a, b) => Math.max(a, b), 0);

type Reject = (message: string) => void;
type Bound = (name: string, value: number, limit: number) => void;

export function provinceCatalogDiagnostics(
  counts: Readonly<Record<string, number>>,
  owners: number,
  eventIds: number,
) {
  const errors: string[] = [];
  for (const [key, count] of Object.entries(counts))
    if (count > 16384) errors.push(key + " exceeds 16384 reachable entries");
  if (owners > 65536) errors.push("provinceReachableEffectOwnerCount exceeds 65536");
  if (eventIds > 256) errors.push("distinctCatalogEventIds exceeds 256");
  return errors;
}

function checkVictory(s: ScenarioDef, rules: ResolvedRuleset, planets: number, reject: Reject) {
  const ast = s.victoryConditionAst;
  const end = ast?.endOfGameScoring;
  if (!ast || !end) return reject("Missing victoryConditionAst.endOfGameScoring");
  const threshold = end.deadlineScoreThreshold;
  if (end.turnDeadline !== s.turnLimit) reject("turnDeadline must equal turnLimit");
  if (threshold?.role !== "insurgent" || threshold.minScore !== s.victorySchedule.vpThreshold)
    reject("Invalid insurgent deadlineScoreThreshold or vpThreshold");
  const ids = [...ast.instantPredicates.map((p) => p.id), end.id];
  if (ast.runningTerritorialSchedule) ids.push(ast.runningTerritorialSchedule.id);
  if (
    ids.length !== ast.terminalPrecedence.length ||
    new Set(ids).size !== ids.length ||
    ids.some((id) => !ast.terminalPrecedence.includes(id))
  )
    reject("Incomplete terminalPrecedence");
  for (const role of roles) {
    const predicates = ast.instantPredicates
      .filter((p) => p.winner === role)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((p) => p.condition);
    const expected = predicates.length > 1 ? { kind: "any_of", predicates } : predicates[0];
    if (canonicalStringify(expected ?? null) !== canonicalStringify(s.instantVictory[role] ?? null))
      reject("instantVictory mismatch for " + role);
  }
  const running = ast.runningTerritorialSchedule;
  const weights = (w: Record<string, number>) => maximum(Object.values(w).map(Math.abs));
  if (
    running &&
    (!Number.isSafeInteger(running.threshold) || BigInt(planets) * BigInt(weights({ ...running.weights })) > safe)
  )
    reject("Unsafe running VP sum");
  if (!Number.isSafeInteger(threshold?.minScore)) reject("Unsafe VP threshold");
  let total = 0n;
  for (const row of end.schedules) {
    if (row.metric === "hq_revealed_status" && rules.hqMode === "relocatable_extension")
      reject("hq_revealed_status leaks relocatable HQ");
    if (!Number.isSafeInteger(row.weight) || !Number.isSafeInteger(row.cap ?? 0)) {
      reject("Unsafe VP weight or cap");
      continue;
    }
    const count =
      row.subject.kind === "all_role_operatives"
        ? 64
        : row.subject.kind === "named_planet_ids"
          ? row.subject.planetIds.length
          : row.subject.kind === "role"
            ? (row.cap ?? 1)
            : planets;
    const factor =
      row.metric === "controlled_planets_weighted"
        ? weights({ ...(row.planetClassWeights ?? running?.weights) })
        : row.metric === "political_loyalty_delta"
          ? 4
          : 1;
    total += BigInt(count) * BigInt(factor) * abs(BigInt(row.weight));
  }
  if (total > safe) reject("Unsafe VP sum");
}

function checkCondition(
  c: Parameters<typeof evaluateObservedCondition>[0],
  role: Role | undefined,
  reject: Reject,
  assignment = false,
  depth = 0,
  negated = false,
  nodes: ProvinceCondition[] = [],
) {
  nodes.push(c);
  if (c.kind === "not") checkCondition(c.condition, role, reject, assignment, depth + 1, true, nodes);
  else if (c.kind === "all_of" || c.kind === "any_of") {
    for (const child of c.conditions) checkCondition(child, role, reject, assignment, depth + 1, negated, nodes);
  } else if (
    c.kind === "enemy_leader_with_military" ||
    (c.kind === "pool_nonempty" && c.role !== "actor" && c.role !== role) ||
    (c.kind === "possession_deck_nonempty" && !(assignment && !depth && role === "insurgent")) ||
    (assignment &&
      negated &&
      ["actor_min_stat", "group_any_min_stat", "actor_has_tag", "co_located_with"].includes(c.kind))
  )
    reject("Unsupported observed condition " + c.kind);
  return nodes;
}

function checkPrerequisites(missions: readonly MissionDef[], reject: Reject) {
  const nodes = new Map(
    missions.map((m) => [
      m,
      m.assignPrerequisites.flatMap((c) => checkCondition(c, m.role, (msg) => reject(m.id + ": " + msg), true)),
    ]),
  );
  for (const [mission, conditions] of nodes) {
    const codes = new Set(
      conditions.flatMap((c) => (c.kind === "co_assigned_mission_can_reach_loyalty" ? c.codes : [])),
    );
    if (codes.size > 2) reject(mission.id + ": more than two supporting codes");
    for (const code of codes) {
      const other = missions.find((m) => m.role === mission.role && m.code === code);
      const support = other && nodes.get(other);
      const groups = support?.filter((c) => c.kind === "group_any_min_stat").length ?? 0;
      if (
        !support ||
        support.some((c) => c.kind === "co_assigned_mission_can_reach_loyalty") ||
        groups > 1 ||
        (groups && support.some((c) => c.kind === "actor_min_stat" || c.kind === "actor_has_tag"))
      )
        reject(mission.id + ": invalid supporting mission " + code);
    }
  }
}

interface EffectOwner {
  id: string;
  effects: readonly Effect[];
  observed?: boolean;
  role?: Role;
  character?: CharacterDef;
  boostable?: boolean;
  mission?: MissionDef;
}

function checkEffects(owners: EffectOwner[], speciesCombat: number, reject: Reject, bound: Bound) {
  const options = new Set<string>();
  const modifiers = new Map<string, { positive: number; negative: number }>();
  const traitTotals = new Map<CharacterDef, Map<string, { positive: number; negative: number }>>();
  const draws: { owner: EffectOwner; effect: Extract<Effect, { kind: "modify_stat" }> }[] = [];
  let phase = 0,
    group = 0,
    continuations = 0;
  for (const owner of owners) {
    let flat = 0,
      choices = 0,
      continuation = 0;
    const issue = (msg: string) => reject(owner.id + ": " + msg);
    function visit(effects: readonly Effect[], depth: number) {
      if (!effects.length) return;
      if (depth > 4) return issue("Effect depth exceeds 4");
      for (const e of effects) {
        flat++;
        switch (e.kind) {
          case "choose_one":
            choices++;
            bound(owner.id + " choose_one options", e.options.length, 16);
            // Compact owner ordinal (u16), node index (u8), feasible option mask (u16).
            continuation += 5;
            for (const o of e.options) {
              options.add(o.id);
              if (o.feasibleWhen && owner.observed) checkCondition(o.feasibleWhen, owner.role, issue);
              visit(o.effects, depth + 1);
            }
            break;
          case "conditional":
            if (owner.observed) checkCondition(e.when, owner.role, issue);
            visit(e.then, depth + 1);
            visit(e.else ?? [], depth + 1);
            break;
          case "roll_table":
            for (const row of e.rows) visit(row.effects, depth + 1);
            break;
          case "scale_stat":
            if (
              !Number.isSafeInteger(e.numerator) ||
              !Number.isSafeInteger(e.denominator) ||
              e.denominator <= 0 ||
              abs(BigInt(e.numerator) * BigInt(speciesCombat)) > safe
            )
              issue("Unsafe scale_stat product or operand");
            break;
          case "set_mission_phase_flag":
            if (e.flag === "grant_extra_bonus_draw") {
              if (typeof e.value !== "number" || !Number.isInteger(e.value) || e.value < 0 || e.value > 8)
                issue("Invalid grant_extra_bonus_draw");
              else phase += e.value;
            }
            break;
          case "modify_bonus_draws":
            bound("modify_bonus_draws.delta", Math.abs(e.delta), 8);
            group += Math.max(0, e.delta);
            break;
          case "modify_stat": {
            bound(owner.id + " modify_stat.delta", Math.abs(e.delta), 127);
            if (e.stat === "mission_bonus_draws") {
              bound("mission_bonus_draws", Math.abs(e.delta), 8);
              draws.push({ owner, effect: e });
            }
            const totals = owner.character
              ? (traitTotals.get(owner.character) ?? new Map<string, { positive: number; negative: number }>())
              : modifiers;
            if (owner.character) traitTotals.set(owner.character, totals);
            const sum = totals.get(e.stat) ?? { positive: 0, negative: 0 };
            if (e.delta > 0) sum.positive += e.delta * (owner.boostable ? 2 : 1);
            else sum.negative -= e.delta;
            totals.set(e.stat, sum);
            break;
          }
        }
      }
    }
    visit(owner.effects, 1);
    bound(owner.id + " flattened effects", flat, 64);
    bound(owner.id + " choose_one nodes", choices, 64);
    if (owner.mission) {
      bound(owner.id + " suspended continuation bytes", continuation, 512);
      continuations += continuation;
    }
  }
  bound("aggregate continuation bytes", continuations, 4096);
  bound("unique option IDs", options.size, 2048);
  const stats = new Set([...modifiers.keys(), ...Array.from(traitTotals.values()).flatMap((t) => [...t.keys()])]);
  const delta = (key: string, sign: "positive" | "negative" = "positive", roster?: readonly CharacterDef[]) => {
    const value = (map: typeof modifiers) =>
      (map.get(key)?.[sign] ?? 0) + (key === "owner_choice" ? 0 : (map.get("owner_choice")?.[sign] ?? 0));
    return (
      value(modifiers) +
      maximum(
        [...traitTotals].filter(([actor]) => !roster || roster.includes(actor)).map(([, totals]) => value(totals)),
      )
    );
  };
  for (const stat of stats) bound("modify_stat sum " + stat, Math.max(delta(stat), delta(stat, "negative")), 1024);
  return { delta, draws, phase: Math.min(32, phase), group: Math.min(16, group) };
}

function isReinforcement(row: { readonly unitTemplateId: string }): row is ScenarioDef["reinforcements"][number] {
  return "trigger" in row;
}

type ActiveSystems = CampaignPack["galaxy"]["systems"];

function checkUnits(
  pack: CampaignPack,
  s: ScenarioDef,
  rules: ResolvedRuleset,
  systems: ActiveSystems,
  units: EffectiveUnitTemplate[],
  reject: Reject,
  bound: Bound,
) {
  const config = rules.config;
  const surfaceOnly = config.purchaseDeploymentMode === "surface_only";
  const custom = config.corrections.cargoCapacityPolicy === "template_capacity";
  const lift = (t: EffectiveUnitTemplate) =>
    t.mobile && t.spaceCapable ? (custom ? (t.transportCapacity ?? 0) : 1) : 0;
  const pool = (t: EffectiveUnitTemplate) => resolveEffectiveProvincePoolLimit(pack, t.role, t.id);
  const planets = systems.flatMap((sys) => sys.planets);
  const controlled = planets.filter(
    (p) =>
      (s.planetOverrides?.[p.id]?.controlState ??
        (s.setupMode === "late_uprising" && p.lateStartInsurgentControlled
          ? "insurgent_controlled"
          : "hegemony_controlled")) === "insurgent_controlled",
  );
  const policy = s.provinceSetup?.insurgentZeroControlledStartPolicy;
  const offMap = !controlled.length && policy === "off_map_entry_turn1";
  const designated = s.startingInsurgentDeploymentPlanetIds ?? [];
  if (!s.provinceSetup) reject("Missing provinceSetup");
  if (designated.some((id) => !planets.some((p) => p.id === id)))
    reject("Inactive startingInsurgentDeploymentPlanetIds");
  if (!controlled.length && (policy === "reject" || (policy === "designated_planets" && !designated.length)))
    reject("No Insurgent deployment planets");
  let total = 0;
  for (const t of units) {
    const issue = (msg: string) => reject(msg + " " + t.id);
    const limit = pool(t);
    if (limit === undefined || !Number.isSafeInteger(limit) || limit < 0)
      issue("Missing or invalid unitPoolLimits");
    else total += limit;
    if (t.spaceCapable && !t.mobile) issue("spaceCapable requires mobile");
    if (t.canInterceptInOrbit && !t.spaceCapable) issue("canInterceptInOrbit requires spaceCapable");
    if (!Number.isSafeInteger(t.exceptionalNavigationModifier ?? 0))
      issue("Unsafe exceptionalNavigationModifier");
    if (!Number.isSafeInteger(t.forcePointCost) || t.forcePointCost < 0) issue("Invalid forcePointCost");
    if (t.navigationRating !== undefined && (!Number.isSafeInteger(t.navigationRating) || t.navigationRating < 0))
      issue("Unsafe navigationRating");
    if (t.unitClass === "specialist_ambush") {
      if (t.environCombat !== 1 || t.spaceCombat !== 1) issue("STRICT_SPECIALIST_STRENGTH_NOT_1_1");
      if (t.mobile && t.spaceCapable && t.navigationRating === undefined) issue("STRICT_SPECIALIST_MISSING_NAV");
      if ((t.navigationRating ?? 0) < 0) issue("STRICT_SPECIALIST_NEGATIVE_NAV");
    } else {
      if ((t.spaceCapable || t.canInterceptInOrbit) && t.spaceCombat < 1) issue("spaceCombat must be positive");
      if (!t.environCombat && !(t.spaceCapable && t.spaceCombat > 0)) issue("STRICT_UNUSABLE_ORDINARY_DOMAIN");
      if (!t.mobile && t.environCombat === 1 && !t.spaceCombat && t.hiddenStrength)
        issue("Ground cargo requires hiddenStrength false");
      if (
        t.environCombat > 0 &&
        (rules.variants?.activeIds.includes("VAR-EO-03") || config.variantFlags.unitDependentSquadGeneration) &&
        !Object.hasOwn(UNIT_SQUAD_CHART, t.environCombat + "-" + t.spaceCombat)
      )
        issue("Missing VAR-EO-03 squad profile");
    }
    const sources = t.recruitmentSources ?? [];
    const exempt = sources.some((src) => ["local_rebellion", "sovereign_local", "uprising"].includes(src));
    if (!t.environCombat && surfaceOnly) issue("STRICT_ORBITAL_ONLY_SURFACE_SETUP");
    if (!t.environCombat && exempt) issue("STRICT_ORBITAL_ONLY_SURFACE_SOURCE");
    const caps = s.specialPurchaseCapsByRole?.[t.role];
    if (
      exempt &&
      isFpPurchasable(t) &&
      (t.atrocityCapabilities?.length ||
        ((t.unitClass === "elite" || t.unitClass === "specialist_ambush") && caps?.[t.unitClass] != null))
    )
      issue("Mixed capped FP and exempt sources");
    if (
      custom &&
      (t.transportCapacity === undefined ||
        !Number.isSafeInteger(t.transportCapacity) ||
        t.transportCapacity < 0 ||
        t.transportCapacity > 250)
    )
      issue("Invalid transportCapacity");
    const terrain = t.purchasableEnvironTypes;
    if (terrain && (!terrain.length || new Set(terrain).size !== terrain.length))
      issue("STRICT_INVALID_PURCHASABLE_ENVIRON_TYPES");
    // The largest printed base contributes at most eight strength in space.
    for (const [value, aid] of [[t.spaceCombat, 8n], [t.environCombat, 2n]] as const)
      if (!Number.isSafeInteger(value) || BigInt(value) * 250n + aid > safe)
        issue("Unsafe military combat aggregate");
  }
  const byId = new Map(units.map((t) => [t.id, t]));
  let cargo = 0,
    carriers = 0,
    triggers = 0;
  const used = new Map<string, number>();
  for (const role of roles) {
    const own = units.filter((t) => t.role === role);
    const cap = s.specialPurchaseCapsByRole?.[role]?.atrocity;
    if (cap !== 0 && (cap !== undefined || units.some((t) => t.atrocityCapabilities?.length)))
      reject(role + " atrocity must be 0");
    if (custom) bound(role + " distinct carrier capacities", new Set(own.map(lift).filter((n) => n > 0)).size, 3);
    const entries = s.startingForces[role].units;
    const allowed =
      role === "hegemony"
        ? planets.filter((p) => !controlled.includes(p))
        : controlled.length
          ? controlled
          : planets.filter((p) => designated.includes(p.id));
    const environments = allowed.flatMap((p) => p.environs);
    const candidates: number[][] = [];
    for (const row of [...entries, ...s.reinforcements.filter((r) => r.role === role)]) {
      const t = byId.get(row.unitTemplateId);
      if (!t || t.role !== role) {
        reject("Invalid Province unit " + row.unitTemplateId);
        continue;
      }
      if ((t.purchasableEnvironTypes?.length ?? 0) > 1 && !row.environType) reject(t.id + " requires environType");
      if (row.environType && !templateSupportsEnvironType(t, row.environType))
        reject(t.id + " incompatible environType");
      if (row.environType && !t.environCombat) reject("STRICT_ORBITAL_ONLY_SURFACE_SETUP " + t.id);
      if (isReinforcement(row)) {
        if (row.trigger.kind !== "on_turns") {
          reject(row.id + " requires on_turns");
          continue;
        }
        triggers += row.trigger.turns.length;
        if (role === "insurgent" && row.trigger.turns.includes(1)) carriers += lift(t) * row.count;
        continue;
      }
      total += row.count;
      used.set(t.id, (used.get(t.id) ?? 0) + row.count);
      if (used.get(t.id)! > (pool(t) ?? 0)) reject("Insufficient starting pool " + t.id);
      if (role === "insurgent" && offMap) {
        carriers += lift(t) * row.count;
        if (!t.mobile && t.environCombat === 1 && !t.spaceCombat) cargo += row.count;
        else if (!t.spaceCapable) reject("Ineligible off-map starter " + t.id);
        continue;
      }
      if (!surfaceOnly && t.spaceCapable && (!row.environType || t.mobile) && allowed.length) continue;
      const slots = environments.flatMap((e, i) =>
        templateSupportsEnvironType(t, e.environType) && (!row.environType || e.environType === row.environType)
          ? [i]
          : [],
      );
      if (t.unitClass === "specialist_ambush" && slots.length) continue;
      for (let n = 0; n < row.count && candidates.length < 251; n++) candidates.push(slots);
    }
    if (role === "insurgent" && offMap) continue;
    // Bipartite matching with one vertex per surface slot. Try each legal HQ vacancy.
    const vacancies =
      role === "hegemony" && rules.hqMode !== "disabled"
        ? systems
            .filter((sys) => !sys.hqForbidden)
            .flatMap((sys) => sys.planets.flatMap((p) => p.environs.filter((e) => e.isHqEligible !== false)))
        : [undefined];
    const feasible = vacancies.some((vacant) => {
      const occupied = environments.map(() => [] as number[]);
      function place(index: number, seen: Set<number>): boolean {
        for (const i of candidates[index]!) {
          const e = environments[i]!;
          if (seen.has(i) || e === vacant) continue;
          seen.add(i);
          const stack = occupied[i]!;
          if (stack.length < e.size) {
            stack.push(index);
            return true;
          }
          const j = stack.findIndex((other) => place(other, seen));
          if (j >= 0) {
            stack[j] = index;
            return true;
          }
        }
        return false;
      }
      return candidates.every((_, i) => place(i, new Set()));
    });
    if (!feasible) reject("Infeasible fixed-force setup for " + role);
  }
  bound("startingUnits + activePoolLimitSum", total, 250);
  bound("totalScheduledReinforcementTriggers", triggers, 64);
  if (offMap && cargo > carriers && total <= 250) {
    const schedule = s.provinceSetup!.recurringFpSchedule;
    const setup = s.startingForcePoints?.insurgent ?? 0;
    const turn =
      schedule.mode === "scenario_schedule"
        ? (schedule.insurgent.overridesByTurn?.["1"] ?? schedule.insurgent.turn1)
        : 0;
    // Pareto frontier for two separate FP budgets and a shared finite pool.
    let states = [{ setup, turn, lift: carriers }];
    for (const t of units.filter((t) => t.role === "insurgent" && lift(t) > 0 && isFpPurchasable(t))) {
      const sources = t.recruitmentSources;
      const cost = t.forcePointCost ?? 0;
      const cap = s.specialPurchaseCapsByRole?.insurgent;
      const tag = t.unitClass === "elite" || t.unitClass === "specialist_ambush" ? t.unitClass : undefined;
      const max = t.atrocityCapabilities?.length ? 0 : tag ? (cap?.[tag] ?? cargo) : cargo;
      const remaining = Math.min(max, cargo, (pool(t) ?? 0) - (used.get(t.id) ?? 0));
      for (let i = 0; i < remaining; i++) {
        const next = [...states];
        for (const state of states) {
          if ((!sources?.length || sources.includes("setup")) && state.setup >= cost)
            next.push({ ...state, setup: state.setup - cost, lift: state.lift + lift(t) });
          if ((!sources?.length || sources.includes("off_map_reinforcement")) && state.turn >= cost)
            next.push({ ...state, turn: state.turn - cost, lift: state.lift + lift(t) });
        }
        if (next.some((x) => x.lift >= cargo)) return;
        states = [];
        for (const x of next.sort((a, b) => b.lift - a.lift || b.setup - a.setup || b.turn - a.turn))
          if (!states.some((y) => y.setup >= x.setup && y.turn >= x.turn)) states.push(x);
      }
    }
    reject("STRICT_NO_OFF_MAP_STARTER_CARRIER");
  }
}

function checkDraws(
  m: MissionDef,
  roster: CharacterDef[],
  summary: ReturnType<typeof checkEffects>,
  size: number,
  coup: number,
  offense: number,
  sovereign: boolean,
  reject: Reject,
  bound: Bound,
) {
  const orbit = m.locationScope === "orbit_prisoner";
  const actors = roster.filter((c) => c.role === m.role);
  const stat = (key: StatKey) =>
    maximum(
      actors.map((c) => {
        const n = c[key as keyof CharacterDef];
        return typeof n === "number" ? n : 0;
      }),
    ) + summary.delta(key, "positive", actors);
  const terms = m.bonusDrawFormula.terms;
  bound(m.id + " formula terms", terms.length, 8);
  let high = 0n,
    low = 0n;
  for (const term of terms) {
    if (term.kind === "constant") {
      bound(m.id + " formula constant", Math.abs(term.value), 16);
      if (!Number.isSafeInteger(term.value)) continue;
      low += BigInt(term.value);
      high += BigInt(term.value);
    } else if (term.kind === "evasion_plus_transport_offense") {
      high += BigInt(stat("evasion")) + BigInt(offense);
    } else {
      bound(m.id + " formula coefficient", Math.abs(term.coefficient), 8);
      if (!Number.isSafeInteger(term.coefficient)) continue;
      const max =
        term.kind === "max_group_stat"
          ? stat(term.stat)
          : term.kind === "extra_operatives"
            ? Math.max(0, actors.length - 1)
            : term.kind === "actor_relative_loyalty"
              ? 2
              : orbit
                ? 0
                : coup;
      const product = BigInt(term.coefficient) * BigInt(max);
      if (product > 0n) high += product;
      else low += product;
      if (term.kind === "actor_relative_loyalty") {
        if (product > 0n) low -= product;
        else high -= product;
      }
      if (abs(product) > 1024n) reject(m.id + " unsafe formula product");
    }
    if (low < -1024n || high > 1024n) reject(m.id + " formula intermediate outside [-1024,1024]");
  }
  let bonus = 0;
  for (const { owner, effect } of summary.draws) {
    if (effect.missionCodeFilter && !effect.missionCodeFilter.includes(m.code)) continue;
    if (owner.character && (orbit || !actors.includes(owner.character))) continue;
    if (owner.mission && owner.mission !== m) continue;
    bonus += Math.max(0, effect.delta) * (owner.boostable ? 2 : 1);
  }
  if (m.code === "D") {
    if (actors.some((c) => c.royalHomePlanetIds?.length)) bonus += 2;
    if (sovereign) bonus += 2;
  }
  bound(
    m.id + " effectiveTotalDraws",
    (orbit ? 0 : size + summary.phase) + Math.max(0, Number(high)) + bonus + summary.group,
    64,
  );
}

/** Preflight a single Province scenario without changing structural loading or the compiled rules. */
export function validateScenarioForCampaignLaunch(
  pack: CampaignPack,
  scenarioId: string,
  rules: ResolvedRuleset,
): readonly string[] {
  const s = pack.scenarios.find((s) => s.id === scenarioId);
  if (!s) return ["Unknown scenario " + scenarioId];
  if (s.ruleset.tier !== "province") return [];
  const errors = new Set<string>();
  const reject: Reject = (msg) => errors.add(s.id + ": " + msg);
  const bound: Bound = (name, value, limit) => {
    if (!Number.isSafeInteger(value) || value < 0 || value > limit)
      reject(name + " must be in [0," + limit + "], got " + value);
  };
  const cfg = rules.config;
  if (cfg.tier !== "province") reject("Mismatched rules tier");
  for (const issue of provinceConfigDiagnostics(cfg)) reject(issue.code + " " + issue.message);
  if (rules.variants?.activeIds.some((id) => id !== "VAR-OB-02"))
    reject("UNSUPPORTED_VARIANT Unwired Province variant");
  if (rules.capabilities.provincialEvents || rules.capabilities.galacticAtrocity)
    reject("Unsupported Province capabilities");
  const systems = pack.galaxy.systems.filter((x) => s.activeSystemIds.includes(x.id));
  const planets = systems.flatMap((x) => x.planets);
  const envs = planets.flatMap((x) => x.environs);
  const populations = new Set(planets.flatMap((p) => p.starFaringPopulations ?? []));
  const units = pack.units
    .filter((t) => t.availableTiers.includes("province"))
    .map((t) => resolveEffectiveUnitTemplate(t, "province"));
  const subs = pack.substituteTemplates ?? [];
  const chars = [...pack.characters, ...subs];
  const roster = chars.filter(
    (c) =>
      subs.includes(c) ||
      s.reserveOperativeIds?.includes(c.id) ||
      s.startingForces[c.role].operativeIds.includes(c.id),
  );
  const sovereigns = (pack.sovereigns ?? []).filter(
    (v) => s.activeSovereignIds?.includes(v.id) ?? planets.some((p) => p.id === v.homePlanetId),
  );
  const missions = pack.missions.filter((m) => m.availableTiers.includes("province"));
  const { possessions, transports } = pack.possessions;
  const secrets = (pack.planetarySecrets ?? []).filter((x) => s.activeSecretIds?.includes(x.id));
  const events = [...pack.events, ...(pack.expandedDiceRows ?? [])].flatMap((row) => [
    row.urban.event,
    row.wild.event,
    row.special.event,
  ]);
  const tags = new Set(events.flatMap((e) => [...e.tags, ...(e.fallbackTags ?? [])]));
  const creatureIds = new Set(envs.map((e) => e.creatureId));
  function includeFallbacks(effects: readonly Effect[]) {
    for (const e of effects) {
      if (e.kind === "trigger_creature_encounter" && e.fallbackDroneCount)
        creatureIds.add(pack.galaxy.sentryFallbacks[e.fallbackDroneCount === 1 ? "one" : "two"]);
      if (e.kind === "conditional") {
        includeFallbacks(e.then);
        includeFallbacks(e.else ?? []);
      }
      if (e.kind === "roll_table") for (const row of e.rows) includeFallbacks(row.effects);
      if (e.kind === "choose_one") for (const opt of e.options) includeFallbacks(opt.effects);
    }
  }
  for (const event of events) includeFallbacks(event.effects);
  const creatures = pack.galaxy.creatures.filter((c) => creatureIds.has(c.id));
  const speciesIds = new Set(envs.flatMap((e) => e.speciesTags));
  const species = pack.galaxy.speciesProfiles.filter((x) => speciesIds.has(x.id));
  const caps = pack.substituteCapsByRole;
  bound("turnLimit", s.turnLimit, 30);
  bound("activeSystems", systems.length, 32);
  bound("activePlanets", planets.length, 48);
  bound("activeEnvirons", envs.length, 96);
  bound("activePopulations", populations.size, 32);
  for (const p of planets) {
    if (new Set(p.starFaringPopulations).size !== (p.starFaringPopulations?.length ?? 0))
      reject(p.id + " duplicate population");
    bound(p.id + " populationsPerPlanet", p.starFaringPopulations?.length ?? 0, 8);
    for (const e of p.environs)
      if (e.starFaringPopulationId && !p.starFaringPopulations?.includes(e.starFaringPopulationId))
        reject(e.id + " invalid starFaringPopulationId");
  }
  bound("activeUnitTemplates", units.length, 64);
  bound("activeCharacters + substituteTemplates", chars.length, 64);
  bound(
    "activeCharacters + concurrent substitutes",
    pack.characters.length +
      (caps?.insurgent.maxConcurrentSubstitutes ?? 5) +
      (caps?.hegemony.maxConcurrentSubstitutes ?? 3),
    64,
  );
  bound("activePossessions", possessions.length, 64);
  bound("activeTransports", transports.length, 64);
  bound("activeSovereigns", sovereigns.length, 16);
  bound("actionCards", pack.events.length, 60);
  bound("missions", missions.length, 64);
  bound("reinforcements", s.reinforcements.length, 32);
  bound("distinctCatalogEventTags", tags.size, 256);
  bound("activeOncePerGameCreatureIds", creatures.filter((c) => c.oncePerGame).length, 64);
  if (rules.variants?.activeIds.includes("VAR-EO-04") || cfg.variantFlags.diceBasedMissionResolution)
    if (pack.events.length !== 30 || pack.expandedDiceRows?.length !== 6)
      reject("VAR-EO-04 requires 30 cards and 6 expandedDiceRows");
  if (
    (rules.variants?.activeIds.includes("VAR-EO-01") ||
      cfg.variantFlags.permanentOperativeEliminationWithCappedSubs) &&
    (!caps || roles.some((r) => !subs.some((c) => c.role === r)))
  )
    reject("VAR-EO-01 requires substituteTemplates and substituteCapsByRole");
  for (const sys of systems) {
    for (const r of sys.spaceRoutes ?? []) {
      bound("jumpDistance", r.jumpDistance, Number.MAX_SAFE_INTEGER);
      bound("hazardModifier", r.hazardModifier ?? 0, Number.MAX_SAFE_INTEGER);
    }
    for (const r of sys.offMapEntryRoutes ?? []) {
      bound("entryJumpDistance", r.entryJumpDistance, Number.MAX_SAFE_INTEGER);
      bound("entryHazardModifier", r.entryHazardModifier ?? 0, Number.MAX_SAFE_INTEGER);
    }
  }
  for (const t of transports)
    if (
      !Number.isSafeInteger(t.hyperjumpNavBonus ?? 0) ||
      !Number.isSafeInteger(t.maneuver) ||
      !Number.isSafeInteger(t.offense ?? 0)
    )
      reject(t.id + " unsafe transport inputs");
  const persisted = new Set<string>();
  function visitStrings(value: unknown, key = "") {
    if (typeof value === "string") {
      if (/^(id|.*Id|.*Ids|starFaringPopulations|speciesTags)$/.test(key)) {
        if (
          value.length > 48 ||
          GENERATED_ENTITY_ID_RE.test(value) ||
          /^(vh_|sub_|(?:drift|batch|domino|prv|u|grp)_\d+$)/.test(value)
        )
          reject("Invalid authored EntityId " + value);
      } else if (["conflictGroup", "tags", "fallbackTags", "eventTags", "tag"].includes(key)) persisted.add(value);
    } else if (Array.isArray(value)) for (const child of value) visitStrings(child, key);
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) visitStrings(v, k);
  }
  visitStrings([
    { id: pack.manifest.id },
    s,
    systems,
    chars,
    sovereigns,
    units,
    missions,
    possessions,
    transports,
    creatures,
    species,
    events,
    secrets,
    pack.events.map((c) => ({ id: c.id })),
  ]);
  let dictionary = 0;
  for (const str of persisted) {
    const bytes = [...str].reduce(
      (sum, ch) => sum + (ch.length === 2 ? 4 : ch.charCodeAt(0) < 128 ? 1 : ch.charCodeAt(0) < 2048 ? 2 : 3),
      0,
    );
    bound("maxPersistedNonIdStringLength " + str, bytes, 64);
    dictionary += bytes + 1;
  }
  bound("residual dictionary bytes", dictionary, 12288);
  for (const v of sovereigns) {
    const p = planets.find((p) => p.id === v.homePlanetId);
    if (
      !p ||
      !p.environs.some((e) => e.id === v.homeEnvironId) ||
      v.groundLeadership === undefined ||
      v.spaceLeadership === undefined ||
      (v.homePopulationId
        ? !p.starFaringPopulations?.includes(v.homePopulationId)
        : (p.starFaringPopulations?.length ?? 0) > 1)
    )
      reject(v.id + " missing or invalid sovereign home or leadership");
    if (
      !Number.isSafeInteger(v.combat) ||
      (v.combat ?? -1) < 0 ||
      !Number.isInteger(v.endurance) ||
      (v.endurance ?? 0) < 1
    )
      reject(v.id + " missing or invalid sovereign combat/endurance");
  }
  for (const c of [...chars, ...sovereigns, ...creatures, ...species]) {
    bound(c.id + " endurance", c.endurance ?? 0, 64);
    bound(c.id + " combat", c.combat ?? 0, Number.MAX_SAFE_INTEGER);
  }
  for (const c of [...chars, ...sovereigns]) {
    for (const value of [c.groundLeadership, c.spaceLeadership, "leadership" in c ? c.leadership : 0])
      bound(c.id + " leadership", value ?? 0, Number.MAX_SAFE_INTEGER - 2048);
  }
  const owners: EffectOwner[] = [];
  for (const c of chars) {
    bound(c.id + " traits", c.traits?.length ?? 0, 8);
    bound(c.id + " navigation", c.navigation, Number.MAX_SAFE_INTEGER);
    for (const trait of c.traits ?? []) {
      if (trait.when) checkCondition(trait.when, c.role, reject);
      owners.push({ ...trait, observed: true, role: c.role, character: c });
    }
  }
  for (const p of possessions) {
    bound(p.id + " modes", p.modes.length, 4);
    for (const mode of p.modes) {
      bound(mode.id + " effects", mode.effects.length, 16);
      if (mode.when) checkCondition(mode.when, undefined, reject);
      if (
        mode.trigger === "on_search_attempt" ||
        (mode.trigger === "passive" &&
          (!mode.activationWindows?.length || mode.activationWindows.some((w) => w.phase === "search")))
      ) {
        for (const e of mode.effects)
          if (
            !["modify_stat", "reveal_enemy_military", "detect_operatives", "override_rule_flag"].includes(
              e.kind,
            ) ||
            (e.kind === "modify_stat" && e.stat === "owner_choice")
          )
            reject(mode.id + " unsupported suspending search effect " + e.kind);
      }
      owners.push({ ...mode, observed: true });
    }
  }
  for (const event of events) {
    bound(event.id + " effects", event.effects.length, 16);
    bound(event.id + " tags", event.tags.length, 16);
    bound(event.id + " fallbackTags", event.fallbackTags?.length ?? 0, 16);
    owners.push(event);
  }
  for (const m of missions)
    owners.push({
      id: m.id,
      mission: m,
      effects: [
        ...Object.values(m.outcomesByLetterCount).flat(),
        ...(m.onFailureEffects ?? []),
        ...(m.onAbortEffects ?? []),
      ],
    });
  owners.push(...secrets);
  const cells = Array.from({ length: 10 }, (_, col) =>
    Array.from({ length: 6 }, (_, i) => {
      try {
        return lookupOperativeCrtCell(col, i + 1, cfg.tableOverrides);
      } catch {
        return { attackerWounds: 0, defenderWounds: 0 };
      } // Already diagnosed by provinceConfigDiagnostics.
    }),
  );
  for (const c of creatures) {
    owners.push({
      id: c.id,
      effects: [
        ...(c.onEncounter ?? []),
        ...(c.onDefeated ?? []),
        ...(c.onSurvivesRound?.flatMap((h) => h.effects) ?? []),
      ],
    });
    bound(c.id + " autoWoundsPerRound", c.autoWoundsPerRound ?? 0, 60);
    const reachable = c.fixedColumn === undefined ? cells.flat() : (cells[c.fixedColumn] ?? []);
    bound(
      c.id + " maxReachableRoundDefWounds",
      (c.autoWoundsPerRound ?? 0) +
        (c.attackDicePerRound ?? 1) * maximum(reachable.map((x) => x.defenderWounds)) * 2,
      100,
    );
    if (c.combatMode !== "non_combat") {
      bound(c.id + " maxRounds", c.maxRounds ?? 0, 64);
      for (const h of c.onSurvivesRound ?? []) bound(c.id + " hook round", h.round, 64);
      if (
        c.breakOff === "never" &&
        c.maxRounds === undefined &&
        !c.autoWoundsPerRound &&
        !(c.selfWoundColumn !== undefined && cells[c.selfWoundColumn]?.some((x) => x.attackerWounds)) &&
        !reachable.some((x) => x.defenderWounds || (c.defendersCanFightBack !== false && x.attackerWounds))
      )
        reject(c.id + " non-progress encounter");
    }
    const g = c.growth;
    if (g && g.endurance > 0 && (!c.maxRounds || c.maxRounds > 64))
      reject(c.id + " growth needs finite maxRounds");
    const rounds = c.maxRounds ?? 200;
    const steps =
      g && rounds >= g.fromRound ? Math.floor((rounds - g.fromRound) / Math.max(1, g.everyRounds)) + 1 : 0;
    const endurance = c.endurance + steps * (g?.endurance ?? 0);
    bound(c.id + " maxEffectiveEndurance", endurance, 64);
    if (![steps, g?.strength ?? 0, c.strengthDeltaPerWound ?? 0, endurance].every(Number.isSafeInteger)) {
      reject(c.id + " unsafe growth or wound modifier");
      continue;
    }
    const growth = BigInt(steps) * BigInt(g?.strength ?? 0);
    const wounds =
      BigInt(Math.max(0, endurance - 1 - (c.woundsIgnoredForStrength ?? 0))) *
      BigInt(c.strengthDeltaPerWound ?? 0);
    if ([growth, wounds, growth + wounds].some((n) => abs(n) > safe || abs(BigInt(c.combat) + n) > safe))
      reject(c.id + " unsafe creature combat");
  }
  for (const msg of provinceCatalogDiagnostics(
    {
      creatures: creatures.length,
      species: species.length,
      secrets: secrets.length,
      routes: systems.reduce((n, x) => n + (x.offMapEntryRoutes?.length ?? 0), 0),
    },
    owners.length + sovereigns.length,
    new Set(events.map((e) => e.id)).size,
  ))
    reject(msg);
  const summary = checkEffects(owners, maximum(species.map((x) => x.combat)), reject, bound);
  const maxStat = (key: "intelligence" | "leadership") => maximum(chars.map((c) => c[key]));
  const terrain = maximum(envs.map((e) => Math.abs(e.searchModifier ?? 0)));
  bound("searchModifier", terrain, 127);
  const search = BigInt(terrain + Math.max(summary.delta("search"), summary.delta("search", "negative")));
  const leader = Math.max(maxStat("leadership"), maximum(sovereigns.map((v) => v.groundLeadership ?? 0)));
  if (
    search +
      250n * BigInt(maximum(units.map((t) => t.environCombat))) +
      BigInt(leader) +
      BigInt(summary.delta("leadership")) >
    safe
  )
    reject("Unsafe military search aggregate");
  if (search + 64n * (BigInt(maxStat("intelligence")) + BigInt(summary.delta("intelligence"))) > safe)
    reject("Unsafe operative search aggregate");
  const strength =
    [...pack.characters, ...sovereigns].reduce(
      (n, c) => n + BigInt(c.combat ?? 0) + BigInt(summary.delta("combat")),
      0n,
    ) +
    roles.reduce((n, role) => {
      const templates = subs.filter((c) => c.role === role);
      const count = caps?.[role].maxConcurrentSubstitutes ?? (role === "insurgent" ? 5 : 3);
      return (
        n +
        (templates.length
          ? BigInt(count) * (BigInt(maximum(templates.map((c) => c.combat))) + BigInt(summary.delta("combat")))
          : 0n)
      );
    }, 0n);
  if (strength > safe) reject("Unsafe operative combat aggregate");
  checkPrerequisites(missions, reject);
  for (const m of missions)
    checkDraws(
      m,
      roster,
      summary,
      maximum(envs.map((e) => e.size)),
      maximum(envs.map((e) => e.coupRating ?? 0)),
      maximum(transports.map((t) => t.offense ?? 0)),
      sovereigns.length > 0,
      reject,
      bound,
    );
  checkUnits(pack, s, rules, systems, units, reject, bound);
  checkVictory(s, rules, planets.length, reject);
  return [...errors].sort();
}
