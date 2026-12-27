# Campaign Data Contract

This document defines the boundary between **Starcell Engine** (`starcell-engine`) and external campaign repositories such as **Freehold Protocol** (`freehold-protocol`).

## Package Layout

Every campaign pack is a self-contained directory (or archive) with a root `campaign.json` manifest validated against `schemas/campaign-manifest.schema.json`:

```text
<campaign-pack>/
├── campaign.json          # Required manifest: id, version, engineVersion, paths, defaultPlayerRole
├── data/
│   ├── galaxy/            # Star systems, planets, environs, species profiles, creatures, sentry fallbacks
│   ├── factions/          # Insurgent & Hegemony role definitions, PDB repair parity, pool limits, UI themes
│   ├── characters/        # Named operatives, ratings, eliteOfficer, signature transports, declarative traits
│   ├── units/             # Military unit templates (militia, patrol, line, insurgent garrison/mobile)
│   ├── missions/          # Mission catalog, prerequisites, typed bonus draw formulas, outcomes
│   ├── events/            # Action deck cards (urban/special/wild letters + declarative events)
│   ├── possessions/       # Optional (paths.possessions): declarative possessions (faq/as_printed) & transports
│   └── scenarios/         # Scenario setups, RulesetConfig, starting forces, reinforcements, victory rules
└── assets/
    ├── SOURCES.md         # Required provenance record for all media assets
    └── ...                # Maps, portraits, icons, UI themes
```

`paths.possessions` is optional on `schemaVersion: "0.1.0"` for backwards compatibility; when omitted, the loader defaults to an empty possessions and transports catalog (`{ possessions: [], transports: [] }`).

## JSON Schema Suite (Draft 2020-12)

All 11 schemas live under `schemas/`, use JSON Schema Draft 2020-12 with Ajv `strict: true` and `additionalProperties: false`, and share the canonical `$id` prefix `https://github.com/sachamm/starcell-engine/schemas/`:

1. `common.schema.json` — Shared clean-room `$defs` (`EntityId`, `SemVer`, `Role`, `RulesetTier`, `EnvironType`, `ActionDeckSection`, `LoyaltyLevel`, `PlanetControlState`, `PdbLevel`, `PdbStatus`, `CombatMode`, `MissionCode`).
2. `effects.schema.json` — Declarative Condition, Effect, `PossessionMode`, `ModeDurability`, `ActivationWindow`, and `BonusDrawFormula` DSL (zero executable code).
3. `campaign-manifest.schema.json` — Root `campaign.json` manifest (including optional `paths.possessions` and `paths.assets`).
4. `galaxy.schema.json` — Star systems, planets, environs (all 6 `EnvironType`s), `speciesProfiles`, declarative `creatures` (non-combat encounters require `combatMode: "non_combat"`, `combat: 0`, `endurance: 1`, and non-empty `onEncounter`), and `sentryFallbacks: { one, two }`.
5. `factions.schema.json` — `insurgent` and `hegemony` faction definitions, `pdbRepairParity`, `unitPoolLimits`, optional `loyaltyLabels`, optional `rebellionSpawnCostTables`, and hex `theme` tokens.
6. `characters.schema.json` — Operatives, ratings, `eliteOfficer`, `signatureTransportId`, `tags`, and declarative `traits` (`boostable: boolean`).
7. `units.schema.json` — Military unit templates (`category`, `environCombat`, `spaceCombat`, `mobile`, `hiddenStrength`, `environAffinity`, `forcePointCost`, `availableTiers`).
8. `missions.schema.json` — Mission definitions with unique `(code, role)`, `assignPrerequisites`, `completionPrerequisites`, `multiLetterBehavior`, typed `bonusDrawFormula`, `outcomesByLetterCount`, `onFailureEffects`, `onAbortEffects`, and `availableTiers`.
9. `events.schema.json` — `actionCards` with `urban`, `special`, and `wild` sections; every event declares `tags`, optional `fallbackTags`, `targetScope`, `effects`, and optional `when`, `conflictGroup`, `repeatableForDistinctGroups`, `onlyIfMissionCodesActive`, and `availableTiers`.
10. `possessions.schema.json` — Possessions (`classificationByProfile` for `faq` and `as_printed`, plus per-mode `ActivationWindow` and `ModeDurability`) and transports (`passengers: 1..16`, `maneuver`, `ignorePilotNavCap`, `tags`, `ownerOperativeId`, `exclusivePilotId`, `reusableReplacementPool`).
11. `scenarios.schema.json` — `early_uprising` / `late_uprising` scenarios, `RulesetConfig`, `turnLimit`, `activeSystemIds`, optional `planetOverrides`, optional `reserveOperativeIds`, `startingForces`, `reinforcements` (`on_turns` | `on_planet_enters_rebellion`, plus `alternateIfPdbRepairedUnitTemplateId`), `victorySchedule`, and composable `instantVictory` predicates.

## Browser / Node Loader Split

`engine/loader/` is split into two strictly isolated layers:

- **Browser-safe validation (`engine/loader/validate.ts`, `validate-schemas.ts`, `validate-integrity.ts`, exported via `./loader/validate`):**
  - Zero `node:*` imports (verified by `tsconfig.sim.json` and `scripts/check-boundaries.ts`).
  - Compiles all 11 schemas under Ajv 2020-12 strict mode.
  - Enforces cross-file referential integrity (systems, planets, environs, species, creatures, sentry fallbacks, factions, characters, units, unique `(code, role)` missions, possessions, transports, scenarios).
  - Validates every nested `roll_table` effect partitions d6 faces `1..6` exactly once without gaps or overlaps.
  - Validates every `ignore_event` effect's `eventTags` against the union of static `tags` and `fallbackTags` across all Action Card events.
  - Supports graceful tier filtering (`filterActionCardLettersForTier`) so out-of-tier mission letters (`E`, `H`, `J`, `Q` in `star_system`) load cleanly without failing referential checks.
  - Emits deterministic, ASCII-sorted error lists.
- **Node filesystem loader (`engine/loader/node.ts`, `engine/loader/fs-utils.ts`):**
  - Enforces forward-slash relative path containment inside the campaign root.
  - Rejects symbolic links anywhere along resolved paths or discovered directories.
  - Discovers `.json` files in deterministic ASCII code-unit order and merges multi-file domain directories before delegating to `validateCampaignPack`.

## Versioning

- Campaign packs declare `engineVersion` using SemVer ranges (e.g., `^0.1.0`).
- Breaking changes to schemas increment the engine schema version and are documented in `docs/ADR/`.

## Content Independence Rules

- The engine must never require a specific campaign ID, faction name, or character ID in order to execute rules or AI logic.
- Faction roles are bound semantically via role tags (`insurgent`, `hegemony`) rather than hardcoded names.
- All user-visible strings (titles, flavor text, briefings, mission descriptions) come from the campaign pack (or generic engine fallbacks).
