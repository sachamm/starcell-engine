# Campaign Data Contract

This document defines the boundary between **Starcell Engine** (`starcell-engine`) and external campaign repositories such as **Freehold Protocol** (`freehold-protocol`).

## Package Layout

Every campaign pack is a self-contained directory (or archive) with a root `campaign.json` manifest validated against `schemas/campaign-manifest.schema.json`:

```text
<campaign-pack>/
├── campaign.json          # Required manifest: schemaVersion ("0.1.0" | "0.2.0"), id, version, engineVersion, paths, defaultPlayerRole
├── data/
│   ├── galaxy/            # Star systems, planets, environs, species profiles, creatures, sentry fallbacks (+ 0.2.0 provinces, routes, offMapEntryRoutes, homeworlds)
│   ├── factions/          # Insurgent & Hegemony role definitions, PDB repair parity, pool limits, UI themes (+ 0.2.0 provinceUnitPoolLimits, resource caps, assetRefs)
│   ├── characters/        # Named operatives, commanders, sovereigns, ratings, signature transports, declarative traits (+ 0.2.0 homeworlds, royalHomePlanetIds, substituteTemplates, substituteCapsByRole)
│   ├── units/             # Military unit templates (+ 0.2.0 space/upkeep/atrocity capabilities, provinceOverrides, widened recruitmentSources)
│   ├── missions/          # Mission catalog, prerequisites, typed bonus draw formulas, outcomes (+ 0.2.0 locationScope, draw modes, sovereign/galactic hooks)
│   ├── events/            # Action deck cards (+ 0.2.0 expandedDiceRows, Galactic Events, Planetary Secrets, Strategic Assignments)
│   ├── possessions/       # Declarative possessions (faq/as_printed) & transports (optional on 0.1.0; required on 0.2.0)
│   └── scenarios/         # Scenario setups, RulesetConfig, starting forces, reinforcements, victory rules (+ 0.2.0 provinceSetup, HQ mode, closed VictoryConditionAST)
└── assets/
    ├── SOURCES.md         # Required 1:1 provenance record for all media & theme assets
    ├── ui/
    │   └── theme-tokens.json  # Canonical declarative --sc-* Survey-Plate theme tokens (validated by theme-tokens.schema.json)
    └── ...                # Sanitized static SVGs: maps, portraits, icons, UI badges
```

- `defaultPlayerRole` (formerly `defaultPerspective` in early drafts) is the sole canonical manifest key selecting the campaign's default human side (`"insurgent"` or `"hegemony"`).
- `paths.possessions` is optional on `schemaVersion: "0.1.0"` for backwards compatibility and **required** on `schemaVersion: "0.2.0"` (enforced in `schemas/campaign-manifest.schema.json`). The loader defaults to an empty catalog (`{ possessions: [], transports: [] }`) **only** when a `"0.1.0"` manifest omits `paths.possessions`; declared catalogs must be present and non-null.

## JSON Schema Suite (Draft 2020-12)

All **12** schemas live under `schemas/`, use JSON Schema Draft 2020-12 with Ajv `strict: true` and `additionalProperties: false`, and share the canonical `$id` prefix `https://github.com/sachamm/starcell-engine/schemas/`:

1. `common.schema.json` — Shared clean-room `$defs` (`EntityId`, `SemVer`, `Role`, `RulesetTier`, `EnvironType`, `ActionDeckSection`, `LoyaltyLevel`, `PlanetControlState`, `PdbLevel`, `PdbStatus`, `CombatMode`, `MissionCode`, `HqMode`, `RelativeAssetPath`, `HexColor`). Preserves `0.1.0` compatibility for Tier 1/3 packs; stricter Province `EntityId` length (`<= 48`) and reserved-namespace rules apply strictly at Province launch validation.
2. `effects.schema.json` — Declarative Condition, Effect, `PossessionMode`, `ModeDurability`, `ActivationWindow`, and `BonusDrawFormula` DSL (zero executable code). `0.2.0` adds `BonusTerm` `"evasion_plus_transport_offense"` and conditions `"enemy_prisoner_present"`, `"sovereign_eligible"`, and `"friendly_prisoner_in_orbit"`.
3. `campaign-manifest.schema.json` — Root `campaign.json` manifest accepting both `schemaVersion: "0.1.0"` and `"0.2.0"` (`paths.possessions` optional on `0.1.0`, required on `0.2.0`; `paths.assets` optional; optional `assetRefs.{titleKeyArt, steamCapsules.{main, header, vertical, hero}, uiAssets}`). `assetRefs.uiAssets?: Readonly<Record<string, RelativeAssetPath>>` registers all non-catalog UI chrome, terrain, status, generic fallback, and encounter SVGs for orphan provenance checks.
4. `galaxy.schema.json` — Star systems, planets, environs, `speciesProfiles`, declarative `creatures`, and `sentryFallbacks: { one, two }`. Additive `0.2.0` fields: `provinces`, `provincePolygons`, `populationHomeworlds`, `strategicAssignments`, system `coordinates` / `provinceId` / `spaceRoutes` / `offMapEntryRoutes` (`{ routeId, externalSystemId, entrySystemId, entryJumpDistance >= 1, entryHazardModifier? >= 0, role? }`) / `hqForbidden`, planet `taxValue` / `forcePointValue` / `isProvincialCapital` / `isCentralGovernmentSeat` / `starFaringPopulations` / `sovereignId` / `secretEligible` / `assetRefs`, environ `hidingCapacity` / `searchModifier` / `isHqEligible` / `resourceStarred` / `starFaringPopulationId` (disambiguating multi-population planets), and optional `description` / `tacticalHint` prose.
5. `factions.schema.json` — `insurgent` and `hegemony` faction definitions, `pdbRepairParity`, `unitPoolLimits`, optional `provinceUnitPoolLimits?: Readonly<Record<UnitTemplateId, number>>` (resolved via single-source `resolveEffectiveProvincePoolLimit(catalog, role, tplId) = faction.provinceUnitPoolLimits?.[tplId] ?? faction.unitPoolLimits?.[tplId]`; zero-capacity templates canonically omitted from persisted `unitPoolRemaining`), optional `loyaltyLabels`, optional `rebellionSpawnCostTables`, and hex `theme` tokens. Additive `0.2.0` fields: `resourceCap`, `description`, `playstyleSummary`, `assetRefs`, and `aiPersonalityPresets`.
6. `characters.schema.json` — Operatives, ratings, `eliteOfficer`, `signatureTransportId`, `tags`, and declarative `traits` (`boostable: boolean`). Additive `0.2.0` fields: `characterClass` (`operative` | `commander` | `sovereign`), `homePlanetIds`, `royalAffiliationIds`, `royalHomePlanetIds`, `autoRepairAllStacked`, `groundLeadership`, `spaceLeadership`, `sovereignConfig` (`immobile` optional & deprecated — `spaceLeadership` is authoritative), `sovereigns` top-level catalog (with `homeEnvironId`, `homePopulationId` [optional in schema; required on Province strictly when home planet has `>= 2` `starFaringPopulations`], `groundLeadership`, `spaceLeadership`, `combat`, `endurance` [optional in schema; `combat >= 0` & `1 <= endurance <= 64` required on active Province sovereigns]), multi-file-compatible `VAR-EO-01` fields **`substituteTemplates?: readonly CharacterDef[]`** (globally unique IDs across `characters` + `substituteTemplates`) and **`substituteCapsByRole?: Readonly<Record<Role, { maxTotalOperatives, maxConcurrentSubstitutes }>>`**, optional `title` / `bio` / `tacticalHint`, and `assetRefs`.
7. `units.schema.json` — Military unit templates (`category`, `environCombat`, `spaceCombat`, `mobile`, `hiddenStrength`, `environAffinity`, `forcePointCost`, `availableTiers`). Additive `0.2.0` fields: `recruitmentCategory`, widened `recruitmentSources` enum (`"setup" | "turn_fp" | "local_rebellion" | "sovereign_local"` alongside `"hq_only" | "resource_track" | "force_points" | "uprising" | "off_map_reinforcement"`), `spaceCapable`, `navigationRating`, `resourceCost`, `upkeepCost`, `unpaidUpkeepBehavior`, `replacementUnitId`, `transportCapacity`, `canInterceptInOrbit`, `canRakeFire`, `canOrbitalAssault`, `atrocityCapabilities` (`devastate_environ` | `destroy_planet`), **`provinceOverrides`** (materialized strictly when `tier === "province"` via single-source `resolveEffectiveUnitTemplate(tpl, tier)` in `engine/core/unit-resolve.ts`), optional `description` / `tacticalHint`, and `assetRefs`.
8. `missions.schema.json` — Mission definitions with tier-disjoint `(code, role, locationScope)` uniqueness (`locationScope?: "environ" | "orbit_prisoner" | "orbit_atrocity"`, required when `availableTiers` contains `"galactic"` and `(code, role)` repeats; runtime persists `missionDefId` whenever `tier !== "star_system"`), `assignPrerequisites`, `completionPrerequisites`, `multiLetterBehavior`, typed `bonusDrawFormula`, `outcomesByLetterCount`, `onFailureEffects`, `onAbortEffects`, and `availableTiers`. Additive `0.2.0` fields: `actionDrawMode`, `checkAttribute`, `triggersRebellionOnAbort`, `triggersRebellionOnAttempt`, `disturbsPrisoner`, optional `description` / `tacticalHint`, and `assetRefs`.
9. `events.schema.json` — `actionCards` with `urban`, `special`, and `wild` sections (preserving `0.1.0` `conflictGroup` compatibility for legacy packs while enforcing `conflictGroup` `maxLength: 64` at Province launch). Additive `0.2.0` top-level arrays: **`expandedDiceRows`** (exactly `6` campaign-authored 3-section rows for `VAR-EO-04` rows `61..66`, merged in `loadEventsFiles()` and required alongside `30` `actionCards` when `VAR-EO-04` is enabled), `galacticEvents`, `planetarySecrets`, and `strategicAssignments`.
10. `possessions.schema.json` — Possessions (`classificationByProfile` for `faq` and `as_printed`, plus per-mode `ActivationWindow` and `ModeDurability`) and transports (`passengers: 1..16`, `maneuver`, `ignorePilotNavCap`, `tags`, `ownerOperativeId`, `exclusivePilotId`, `reusableReplacementPool`). Additive `0.2.0` fields: `lifecycleMode`, `canBeDamaged`, `nonRepairable`, `repairCost`, `hyperjumpNavBonus`, `orbitalSecretDetection`, `shields`, `offense`, optional `description` / `tacticalHint`, and `assetRefs`.
11. `scenarios.schema.json` — `early_uprising` / `late_uprising` scenarios, `RulesetConfig` (including bounded flat/nested `tableOverrides`, `allowStationaryOrbitalInterception`, `purchaseDeploymentMode`, `clarificationProfile` + overrides including `orbitalLandingBlocking`, `capitalLossLocksPdbPosture`, `cargoCapacityPolicy`), `turnLimit` (unconstrained in schema for cross-tier compatibility; `<= 30` enforced strictly on Province launch), `activeSystemIds`, optional `planetOverrides`, optional `reserveOperativeIds`, `startingForces` (with per-entry `units[].environType?`), `reinforcements` (with `environType?` required on multi-terrain Province templates), `victorySchedule`, and composable `instantVictory` predicates. Additive `0.2.0` fields: `activeProvinceIds`, `expectedTurnBand`, `description`, `difficultyLabel`, `recommendedTutorial`, `estimatedMinutes`, `briefing`, `assetRefs`, `provinceSetup: { recurringFpSchedule, insurgentZeroControlledStartPolicy }`, `unitClass`-keyed `specialPurchaseCapsByRole` (`elite`, `specialist_ambush`, `atrocity`), `startingInsurgentDeploymentPlanetIds`, `RulesetConfig` HQ extensions (`hqMode`, `hqConcealmentModifier`, `hqRelocationCooldownPlayerTurns`, `variantProfile`), and closed `victoryConditionAst` (`instantPredicates` including `multi_named_planets_plus_others_controlled` and `active_military_unit_count`, `runningTerritorialSchedule`, `endOfGameScoring` including `planets_in_control_state` and `planets_at_loyalty` with `controlStates`/`loyalty`/`excludeControlStates`, `scoringRole: Role`, optional `planetClassWeights`, and `terminalPrecedence`).
12. `theme-tokens.schema.json` — Strict allowlist for `assets/ui/theme-tokens.json` (`--sc-*` custom properties only, `^#[0-9A-Fa-f]{6}$` hex-only values, forbidding retired `#D64045` and any CSS injection).

## `PublicCatalog` & Runtime State Persistence Contracts (Province `0.2.0`)

- **`PublicCatalog` Extensions:** Clips `systems`, `initialLoyaltyByPlanet`, `missions`, and `units` to the active scenario and tier, and exposes `entrySystems`, `sovereigns`, structured `populationHomeworlds`, `royalHomePlanetIds`, `expandedDiceRows`, `substituteTemplates`, `substituteCapsByRole`, and (Province-only, omitted on Tier 1/3) `specialPurchaseCapsByRole`, placement-free `startingForceCountsByRole` & `startingForceAffinitiesByRole`, derived static `provinceSetup.insurgentStartsOffMap`, and `scheduledReinforcements`.
- **Per-Instance `UnitState.environAffinity`:** Persisted at unit creation across all sources (`startingForces.*.units[].environType`, `Reinforcement.environType`, purchases, and local grants).
- **Pool Conservation, Substitution & Compaction:**
  - Eliminated Province units return to or prune from pool consistently (including sabotage/subversion pool conservation).
  - Dead substitute operatives atomically increment `retiredSubstituteCountByRole` and compact out of `board.operatives`, purging stale `revealGrants` and `lastKnownByRole` references.
  - `revealGrants` deduplicate and collapse on insertion; `stackEpochByKey` cleans up stale drift keys.
  - **`HQ_IMMUTABLE_FACT_CAP = 256`:** Active HQ facts retain 100% of `planet_excluded` (`<= 48`) and the latest `hq_confirmed` per Environ (`<= 96`) in the active tail while spilling older `hq_confirmed`, `negative_hq_search`, and transit-sighting tuples losslessly into ZigZag-varint `archivedHqFacts` backed by `hqFactDigest`.
  - **`maxActiveModifiersPerOperative <= 16`:** Enforced as a deterministic runtime FIFO cap strictly when `tier === "province"` (never a static launch rejection).

## Strict Province Launch Bounds (`--strict-province-launch`)

`validateScenarioForCampaignLaunch(campaign, scenarioId, resolvedRuleset)` (invoked by `LocalGameHost` on Province launch and via `scripts/validate-campaign.ts --strict-province-launch <campaignDir>`) enforces active-scenario-scoped `scv3:` and determinism bounds without breaking `0.1.0` Tier 1/3 packs:

- **Turn & Catalog Cardinality:** `turnLimit <= 30`, `activeSystems <= 32`, `activePlanets <= 48`, `activeEnvirons <= 96`, `activePopulations <= 32`, `populationsPerPlanet <= 8`, `activeUnitTemplates <= 64` (requiring explicit non-negative integer effective pool limits for every reachable Province template), `startingUnits + activePoolLimitSum <= 250`, `activeCharacters + sum(maxConcurrentSubstitutes) <= 64`, `activePossessions <= 64`, `activeTransports <= 64`, `activeSovereigns <= 16`, `actionCards <= 60`, `missions <= 64`, `reinforcements.length <= 32`, `totalScheduledReinforcementTriggers <= 64`, `activeOncePerGameCreatureIds <= 64`.
- **Effects, Events & Identifiers:** `maxModesPerPossession <= 4`, `maxEffectsPerModeOrEvent <= 16`, `event.tags.length <= 16`, `event.fallbackTags.length <= 16`, `distinctCatalogEventTags <= 256`, `distinctCatalogEventIds <= 256`, `choose_one.options.length <= 16`, `character.traits.length <= 8`, `maxPersistedNonIdStringLength <= 64` UTF-8 bytes (including `conflictGroup`), authored `EntityId maxLength: 48`, reserved `GENERATED_ENTITY_ID_RE` + `/^sub_/` + `/^vh_/` namespaces rejected across overlapping authored IDs, persisted allocator sequences `<= 999_999_999` (`<= 9` decimal digits, keeping generated IDs `<= 62 <= 64` chars) and `nextAliasOrdinalByKind <= 99_999_999`.
- **Safe-Integer, Formula & Feasibility Guards:** `effectiveTotalDraws <= 64`, safe-integer combat/search/hyperjump/VP aggregates (`<= Number.MAX_SAFE_INTEGER`), `militaryCrt` override cells in `0..20` before multipliers, operative combat wound ceilings (`<= 100`), observer-computable declaration-mode and trait `when` predicates, non-suspending atomic `on_search_attempt` effects, `hq_revealed_status` barred in `endOfGameScoring` under `relocatable_extension`, required `endOfGameScoring.deadlineScoreThreshold` (`role: "insurgent"`), structural parity between `instantVictory` and `victoryConditionAst.instantPredicates`, and static fixed-`startingForces` setup feasibility (including Hegemony HQ anti-lockout).

## Browser / Node Loader Split

`engine/loader/` is split into two strictly isolated layers:

- **Browser-safe validation (`engine/loader/validate.ts`, `validate-schemas.ts`, `validate-integrity.ts`, exported via `./loader/validate`):**
  - Zero `node:*` imports (verified by `tsconfig.sim.json` and `scripts/check-boundaries.ts`).
  - Compiles all 12 schemas under Ajv 2020-12 strict mode.
  - Accepts both `schemaVersion: "0.1.0"` and `"0.2.0"` (rejecting unsupported schema versions).
  - Validates optional `assets/ui/theme-tokens.json` against `schemas/theme-tokens.schema.json`.
  - Enforces cross-file referential integrity, `roll_table` 1..6 partitioning, `ignore_event` tag validation, and tier filtering.
  - Emits deterministic, ASCII-sorted error lists.
- **Node filesystem loader (`engine/loader/node.ts`, `engine/loader/fs-utils.ts`):**
  - Enforces forward-slash relative path containment inside the campaign root.
  - Rejects symbolic links anywhere along resolved paths or discovered directories.
  - Discovers `.json` files in deterministic ASCII code-unit order and merges multi-file domain directories (`expandedDiceRows`, `substituteTemplates`, `substituteCapsByRole`) before delegating to `validateCampaignPack`.

## Reusable Campaign Validation CLIs

Campaign repositories invoke pinned `starcell-engine` CLIs directly in CI:

- `scripts/validate-campaign.ts [--strict-province-launch]` — Full schema + cross-file referential integrity check (and optional strict Province launch validation).
- `scripts/check-clean-room.ts --mode campaign --target <dir>` — Exact repo-relative allowlist IP guard.
- `scripts/sanitize-svg.ts --target <dir>` — Structural XML/CSS SVG sanitizer (`url(#id)` allowed; scripts, handlers, external URLs, `<foreignObject>`, `data:`, `<image>`, `<font>`, `<animate>`, `<!DOCTYPE>` rejected).
- `scripts/check-provenance.ts --target <dir> [--check-orphans]` — 1:1 bijection between `assets/**` (excluding `SOURCES.md`, `README.md`, `.gitkeep`, explicitly including `assets/ui/theme-tokens.json`) and `assets/SOURCES.md` + SPDX allowlist (`Original (MIT)`, `MIT`, `CC0-1.0`, `CC-BY-4.0`).
- `scripts/check-deck-balance.ts --target <dir>` — Action Deck and Galactic Event Deck integrity, letter distribution, and duplicate ID verification.
- `scripts/smoke-tiers.ts --campaign <dir> --scenario <id> --seeds <N>` — Generic deterministic Tier 1/2/3 campaign smoke runner verifying zero faults, loops, or invariant violations and 100% replay parity.
- `scripts/package-release.ts --campaign <dir> --out <dir> [--skip-screenshots]` — Generic standalone release packager validating the campaign pack, bundling via Vite (`STARCELL_CAMPAIGN_DIR`), assembling the isolated Electron wrapper from `desktop/`, rasterizing Steam capsules and `.ico`/`.png` icons via Playwright, capturing `1920x1080` store screenshots with zero-error/zero-broken-image checks, and writing `release-manifest.json`.

## Declarative Condition & Effect DSL Extensions (Schema 0.2.0)

In addition to the baseline condition and effect primitives in `schemas/effects.schema.json`, Schema `0.2.0` adds the following declarative mission/event primitives:

- **Condition `enemy_prisoner_present`:** `{ kind: "enemy_prisoner_present", scope: "environ" | "planet" }` — Evaluates to `true` when at least one enemy-role operative with `lane: "prisoner"` occupies the resolved `environId` (`scope: "environ"`) or `planetId` (`scope: "planet"`). Returns `false` if the required scope ID is unresolved.
- **Condition `sovereign_eligible`:** Evaluates both-role Sovereign activation preconditions on `sovereign.homeEnvironId` (alignment eligibility, `unsummoned`, control-state legality under standard or `VAR-EO-10`, and regional/population threshold using `homePopulationId`).
- **Condition `friendly_prisoner_in_orbit`:** Evaluates to `true` when at least one friendly prisoner occupies the target planet's Orbit Box for Mission `J` Orbital Prisoner Rescue.
- **Effect `summon_sovereign`:** `{ kind: "summon_sovereign" }` (no additional properties) — Resolves the target planet's `sovereignId`, shifts planet loyalty 1 space toward the acting role (without triggering rebellion under standard rules), activates the sovereign, and opens the optional `province.summonSovereign` local unit grant budgeted at `homeEnviron.resourceRating`.
- **Effect `adjust_resource`:** `{ kind: "adjust_resource", target: "actor" | "opponent" | "insurgent" | "hegemony", currency: "force_points" | "resources", delta: integer }` — Adjusts the target role's balance clamped to `[0, resourceCap]` (defaults: Hegemony `99`, Insurgent `199`). Insurgent adjustments emit role-private visibility (`"insurgent"`) under `hqMode: "relocatable_extension"`. **Tier currency contract:** The shared/Province effect interpreter tracks `force_points` and `resources` independently; Tier 3 Galactic execution supports `currency: "resources"` only and rejects `currency: "force_points"` on the Galactic treasury.
- **Effect `open_atrocity_opportunity`:** `{ kind: "open_atrocity_opportunity", decider: "actor" | "opponent" | "insurgent" | "hegemony", scope?: "planet" | "environ" }` — Tier 3 Galactic effect that opens a pending Atrocity opportunity on the resolved active planet (and optional environ unless `scope: "planet"`) during a Player Turn missions sub-phase, prompting `decider` to declare or decline before the mission window closes. Safe no-op on Tier 1 `star_system` and Tier 2 `province` (or when out of window/scope).

## Versioning & Cross-Version Campaign Pack Compatibility

- Campaign packs declare `schemaVersion` (`"0.1.0"` or `"0.2.0"`) and `engineVersion` using SemVer ranges (e.g., `^0.1.0`, `^0.2.0`).
- Breaking changes to schemas increment the engine schema version and are documented in `docs/ADR/`.
- **Campaign Pack Content Upgrades (e.g., `freehold-protocol` `0.2.0` -> `0.2.1`):** Existing Tier 1 golden replays and saves (`scv1:`, `scv2:`) recorded against an immutable baseline pack (such as `freehold-protocol` `0.2.0`) remain 100% bit-identically replayable when paired with that matching pack. When a campaign pack updates shared deck or catalog content (changing `campaignFingerprint`), the pack bumps its campaign `version` (e.g., `"0.2.0"` → `"0.2.1"`, keeping `schemaVersion: "0.2.0"`), and cross-version save imports are deterministically rejected with `CAMPAIGN_VERSION_MISMATCH` / `CAMPAIGN_FINGERPRINT_MISMATCH`.

## Content Independence Rules

- The engine must never require a specific campaign ID, faction name, or character ID in order to execute rules or AI logic.
- Faction roles are bound semantically via role tags (`insurgent`, `hegemony`) rather than hardcoded names.
- All user-visible strings (titles, flavor text, briefings, mission descriptions) come from the campaign pack (or generic engine fallbacks).
