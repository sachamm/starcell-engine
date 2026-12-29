# Campaign Data Contract

This document defines the boundary between **Starcell Engine** (`starcell-engine`) and external campaign repositories such as **Freehold Protocol** (`freehold-protocol`).

## Package Layout

Every campaign pack is a self-contained directory (or archive) with a root `campaign.json` manifest validated against `schemas/campaign-manifest.schema.json`:

```text
<campaign-pack>/
├── campaign.json          # Required manifest: schemaVersion ("0.1.0" | "0.2.0"), id, version, engineVersion, paths, defaultPlayerRole
├── data/
│   ├── galaxy/            # Star systems, planets, environs, species profiles, creatures, sentry fallbacks (+ 0.2.0 provinces, routes, homeworlds)
│   ├── factions/          # Insurgent & Hegemony role definitions, PDB repair parity, pool limits, UI themes (+ 0.2.0 resource caps, assetRefs)
│   ├── characters/        # Named operatives, commanders, sovereigns, ratings, signature transports, declarative traits (+ 0.2.0 homeworlds, royalty)
│   ├── units/             # Military unit templates (militia, patrol, line, insurgent garrison/mobile, + 0.2.0 space/upkeep/atrocity capabilities)
│   ├── missions/          # Mission catalog, prerequisites, typed bonus draw formulas, outcomes (+ 0.2.0 draw modes, sovereign/galactic hooks)
│   ├── events/            # Action deck cards (+ 0.2.0 Galactic Events, Planetary Secrets, Strategic Assignments)
│   ├── possessions/       # Declarative possessions (faq/as_printed) & transports (optional on 0.1.0; required on 0.2.0)
│   └── scenarios/         # Scenario setups, RulesetConfig, starting forces, reinforcements, victory rules (+ 0.2.0 HQ mode, closed VictoryConditionAST)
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

1. `common.schema.json` — Shared clean-room `$defs` (`EntityId`, `SemVer`, `Role`, `RulesetTier`, `EnvironType`, `ActionDeckSection`, `LoyaltyLevel`, `PlanetControlState`, `PdbLevel`, `PdbStatus`, `CombatMode`, `MissionCode`, `HqMode`, `RelativeAssetPath`, `HexColor`).
2. `effects.schema.json` — Declarative Condition, Effect, `PossessionMode`, `ModeDurability`, `ActivationWindow`, and `BonusDrawFormula` DSL (zero executable code).
3. `campaign-manifest.schema.json` — Root `campaign.json` manifest accepting both `schemaVersion: "0.1.0"` and `"0.2.0"` (`paths.possessions` optional on `0.1.0`, required on `0.2.0`; `paths.assets` optional; optional `assetRefs.{titleKeyArt, steamCapsules.{main, header, vertical, hero}}`).
4. `galaxy.schema.json` — Star systems, planets, environs, `speciesProfiles`, declarative `creatures`, and `sentryFallbacks: { one, two }`. Additive `0.2.0` fields: `provinces`, `provincePolygons`, `populationHomeworlds`, `strategicAssignments`, system `coordinates` / `provinceId` / `spaceRoutes` / `hqForbidden`, planet `taxValue` / `forcePointValue` / `isProvincialCapital` / `isCentralGovernmentSeat` / `starFaringPopulations` / `sovereignId` / `secretEligible` / `assetRefs`, environ `hidingCapacity` / `searchModifier` / `isHqEligible`, and optional `description` / `tacticalHint` prose on provinces, systems, planets, environs, species profiles, and creatures.
5. `factions.schema.json` — `insurgent` and `hegemony` faction definitions, `pdbRepairParity`, `unitPoolLimits`, optional `loyaltyLabels`, optional `rebellionSpawnCostTables`, and hex `theme` tokens. Additive `0.2.0` fields: `resourceCap`, `description`, `playstyleSummary`, `assetRefs` (`crest`, `banner`, `themeTokens`, `titleKeyArt`), and `aiPersonalityPresets`.
6. `characters.schema.json` — Operatives, ratings, `eliteOfficer`, `signatureTransportId`, `tags`, and declarative `traits` (`boostable: boolean`). Additive `0.2.0` fields: `characterClass` (`operative` | `commander` | `sovereign`), `homePlanetIds`, `royalAffiliationIds`, `sovereignConfig`, `sovereigns` top-level catalog, optional `title` / `bio` / `tacticalHint` prose on characters and sovereigns, and `assetRefs`.
7. `units.schema.json` — Military unit templates (`category`, `environCombat`, `spaceCombat`, `mobile`, `hiddenStrength`, `environAffinity`, `forcePointCost`, `availableTiers`). Additive `0.2.0` fields: `recruitmentCategory`, `navigationRating`, `resourceCost`, `upkeepCost`, `unpaidUpkeepBehavior`, `replacementUnitId`, `transportCapacity`, `canInterceptInOrbit`, `canRakeFire`, `canOrbitalAssault`, `atrocityCapabilities` (`devastate_environ` | `destroy_planet`), optional `description` / `tacticalHint`, and `assetRefs`.
8. `missions.schema.json` — Mission definitions with unique `(code, role)`, `assignPrerequisites`, `completionPrerequisites`, `multiLetterBehavior`, typed `bonusDrawFormula`, `outcomesByLetterCount`, `onFailureEffects`, `onAbortEffects`, and `availableTiers`. Additive `0.2.0` fields: `actionDrawMode`, `checkAttribute`, `triggersRebellionOnAbort`, `triggersRebellionOnAttempt`, `disturbsPrisoner`, optional `description` / `tacticalHint`, and `assetRefs`.
9. `events.schema.json` — `actionCards` with `urban`, `special`, and `wild` sections. Additive `0.2.0` top-level arrays: `galacticEvents`, `planetarySecrets`, and `strategicAssignments`.
10. `possessions.schema.json` — Possessions (`classificationByProfile` for `faq` and `as_printed`, plus per-mode `ActivationWindow` and `ModeDurability`) and transports (`passengers: 1..16`, `maneuver`, `ignorePilotNavCap`, `tags`, `ownerOperativeId`, `exclusivePilotId`, `reusableReplacementPool`). Additive `0.2.0` fields: `lifecycleMode`, `canBeDamaged`, `nonRepairable`, `repairCost`, `orbitalSecretDetection`, `shields`, `offense`, optional `description` / `tacticalHint`, and `assetRefs`.
11. `scenarios.schema.json` — `early_uprising` / `late_uprising` scenarios, `RulesetConfig` (including bounded flat/nested `tableOverrides` with prototype-key exclusions), `turnLimit`, `activeSystemIds`, optional `planetOverrides`, optional `reserveOperativeIds`, `startingForces`, `reinforcements`, `victorySchedule`, and composable `instantVictory` predicates. Additive `0.2.0` fields: `activeProvinceIds`, `expectedTurnBand`, `description`, `difficultyLabel`, `recommendedTutorial`, `estimatedMinutes`, `briefing.{summary, insurgentObjective, hegemonyObjective, historicalNote?}`, `assetRefs`, `RulesetConfig` HQ extensions (`hqMode`, `hqConcealmentModifier`, `hqRelocationCooldownPlayerTurns`, `variantProfile`), and closed `victoryConditionAst` (`instantPredicates`, `runningTerritorialSchedule`, `endOfGameScoring` with required `scoringRole: Role` and optional `planetClassWeights`, `terminalPrecedence`).
12. `theme-tokens.schema.json` — Strict allowlist for `assets/ui/theme-tokens.json` (`--sc-*` custom properties only, `^#[0-9A-Fa-f]{6}$` hex-only values, forbidding retired `#D64045` and any CSS injection).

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
  - Discovers `.json` files in deterministic ASCII code-unit order and merges multi-file domain directories before delegating to `validateCampaignPack`.

## Reusable Campaign Validation CLIs

Campaign repositories invoke pinned `starcell-engine` CLIs directly in CI:

- `scripts/validate-campaign.ts` — Full schema + cross-file referential integrity check.
- `scripts/check-clean-room.ts --mode campaign --target <dir>` — Exact repo-relative allowlist IP guard.
- `scripts/sanitize-svg.ts --target <dir>` — Structural XML/CSS SVG sanitizer (`url(#id)` allowed; scripts, handlers, external URLs, `<foreignObject>`, `data:`, `<image>`, `<font>`, `<animate>`, `<!DOCTYPE>` rejected).
- `scripts/check-provenance.ts --target <dir> [--check-orphans]` — 1:1 bijection between `assets/**` (excluding `SOURCES.md`, `README.md`, `.gitkeep`, explicitly including `assets/ui/theme-tokens.json`) and `assets/SOURCES.md` + SPDX allowlist (`Original (MIT)`, `MIT`, `CC0-1.0`, `CC-BY-4.0`).
- `scripts/check-deck-balance.ts --target <dir>` — Action Deck and Galactic Event Deck integrity, letter distribution, and duplicate ID verification.
- `scripts/smoke-tiers.ts --campaign <dir> --scenario <id> --seeds <N>` — Generic deterministic Tier 1/2/3 campaign smoke runner verifying zero faults, loops, or invariant violations and 100% replay parity.
- `scripts/package-release.ts --campaign <dir> --out <dir> [--skip-screenshots]` — Generic standalone release packager validating the campaign pack, bundling via Vite (`STARCELL_CAMPAIGN_DIR`), assembling the isolated Electron wrapper from `desktop/`, rasterizing Steam capsules and `.ico`/`.png` icons via Playwright, capturing `1920x1080` store screenshots with zero-error/zero-broken-image checks, and writing `release-manifest.json`.

## Declarative Condition & Effect DSL Extensions (Schema 0.2.0)

In addition to the baseline condition and effect primitives in `schemas/effects.schema.json`, Schema `0.2.0` adds the following declarative mission/event primitives:

- **Condition `enemy_prisoner_present`:** `{ kind: "enemy_prisoner_present", scope: "environ" | "planet" }` — Evaluates to `true` when at least one enemy-role operative with `lane: "prisoner"` occupies the resolved `environId` (`scope: "environ"`) or `planetId` (`scope: "planet"`). Returns `false` if the required scope ID is unresolved.
- **Effect `summon_sovereign`:** `{ kind: "summon_sovereign" }` (no additional properties) — Resolves the target planet's `sovereignId`, requires the sovereign to be unactivated, alignment-eligible for the acting role, and the regional controlled/rebellious planet count to meet `activationThreshold`. Shifts planet loyalty 1 space toward the acting role without triggering rebellion, and persists one-time activation state (`activatedSovereignIds` / `sovereign.activated`).
- **Effect `adjust_resource`:** `{ kind: "adjust_resource", target: "actor" | "opponent" | "insurgent" | "hegemony", currency: "force_points" | "resources", delta: integer }` — Adjusts the target role's balance clamped to `[0, resourceCap]` (defaults: Hegemony `99`, Insurgent `199`). Insurgent adjustments emit role-private visibility (`"insurgent"`) under `hqMode: "relocatable_extension"`. **Tier currency contract:** The shared/Province effect interpreter tracks `force_points` and `resources` independently; Tier 3 Galactic execution supports `currency: "resources"` only and rejects `currency: "force_points"` on the Galactic treasury.
- **Effect `open_atrocity_opportunity`:** `{ kind: "open_atrocity_opportunity", decider: "actor" | "opponent" | "insurgent" | "hegemony", scope?: "planet" | "environ" }` — Tier 3 Galactic effect that opens a pending Atrocity opportunity on the resolved active planet (and optional environ unless `scope: "planet"`) during a Player Turn missions sub-phase, prompting `decider` to declare or decline before the mission window closes. Safe no-op on Tier 1 `star_system` and Tier 2 `province` (or when out of window/scope).

## Versioning

- Campaign packs declare `schemaVersion` (`"0.1.0"` or `"0.2.0"`) and `engineVersion` using SemVer ranges (e.g., `^0.1.0`, `^0.2.0`).
- Breaking changes to schemas increment the engine schema version and are documented in `docs/ADR/`.

## Content Independence Rules

- The engine must never require a specific campaign ID, faction name, or character ID in order to execute rules or AI logic.
- Faction roles are bound semantically via role tags (`insurgent`, `hegemony`) rather than hardcoded names.
- All user-visible strings (titles, flavor text, briefings, mission descriptions) come from the campaign pack (or generic engine fallbacks).
