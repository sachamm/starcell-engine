import type {
  ActionCardDef,
  CampaignPack,
  Condition,
  Effect,
  InstantVictoryPredicate,
  MissionDef,
  RollTableRow,
} from "../core/campaign.js";
import type { RulesTier } from "../core/config.js";
import type { MissionCode, Role } from "../core/ids.js";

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

  // 1. Collect all unique entity IDs
  const systemIds = checkUniqueIds(pack.galaxy.systems, "galaxy.systems", errors);
  const planetIds = new Set<string>();
  const planetToSystem = new Map<string, string>();
  const environIds = new Set<string>();
  const speciesIds = checkUniqueIds(pack.galaxy.speciesProfiles, "galaxy.speciesProfiles", errors);
  const creatureIds = checkUniqueIds(pack.galaxy.creatures, "galaxy.creatures", errors);
  const characterIds = checkUniqueIds(pack.characters, "characters", errors);
  const unitIds = checkUniqueIds(pack.units, "units", errors);
  const missionIds = checkUniqueIds(pack.missions, "missions", errors);
  const cardIds = checkUniqueIds(pack.events, "events.actionCards", errors);
  const possessionIds = checkUniqueIds(pack.possessions.possessions, "possessions.possessions", errors);
  const transportIds = checkUniqueIds(pack.possessions.transports, "possessions.transports", errors);
  checkUniqueIds(pack.scenarios, "scenarios", errors);

  // Suppress unused variable lint while preserving explicit uniqueness checks
  void missionIds;
  void cardIds;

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
  for (const t of pack.possessions.transports) {
    transportRoleById.set(t.id, t.role);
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
    for (let p = 0; p < sys.planets.length; p += 1) {
      const planet = sys.planets[p]!;
      if (planetIds.has(planet.id)) {
        errors.push(`galaxy.systems[${s}].planets[${p}]: duplicate planet id "${planet.id}".`);
      }
      planetIds.add(planet.id);
      planetToSystem.set(planet.id, sys.id);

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
  for (let f = 0; f < pack.factions.factions.length; f += 1) {
    const faction = pack.factions.factions[f]!;
    if (factionRoles.has(faction.role)) {
      errors.push(`factions.factions[${f}]: duplicate faction role "${faction.role}".`);
    }
    factionRoles.add(faction.role);
    for (const unitId of Object.keys(faction.unitPoolLimits)) {
      if (!unitIds.has(unitId)) {
        errors.push(`factions.factions[${f}].unitPoolLimits.${unitId}: unknown unitTemplateId.`);
      } else if (unitRoleById.get(unitId) !== faction.role) {
        errors.push(
          `factions.factions[${f}].unitPoolLimits.${unitId}: unit role "${unitRoleById.get(unitId)}" does not match faction role "${faction.role}".`,
        );
      }
    }
  }
  if (!factionRoles.has("insurgent") || !factionRoles.has("hegemony")) {
    errors.push('factions.factions: must define both "insurgent" and "hegemony" roles.');
  }

  // 5. Characters integrity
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
      for (let u = 0; u < side.units.length; u += 1) {
        const unitId = side.units[u]!.unitTemplateId;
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
      for (const opId of side.operativeIds) {
        if (!characterIds.has(opId)) {
          errors.push(`${base}.startingForces.${role}.operativeIds: unknown operative "${opId}".`);
        } else if (characterRoleById.get(opId) !== role) {
          errors.push(`${base}.startingForces.${role}.operativeIds: operative "${opId}" role mismatch.`);
        }
        startingOps.add(opId);
      }
      for (const trId of side.transportIds) {
        if (!transportIds.has(trId)) {
          errors.push(`${base}.startingForces.${role}.transportIds: unknown transport "${trId}".`);
        } else if (transportRoleById.get(trId) !== role) {
          errors.push(`${base}.startingForces.${role}.transportIds: transport "${trId}" role mismatch.`);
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
  }

  return errors.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
