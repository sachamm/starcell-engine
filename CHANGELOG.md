# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.0] - 2026-12-29

First public pre-1.0 release of Starcell Engine, delivering the complete headless multi-tier simulation engine, Campaign Schema `0.2.0`, V2 information barrier and forward model foundation, reusable validation/packaging CLIs, and the playable Star System Web Client with isolated desktop wrapper.

### Added

#### Core Simulation & Information Barrier
- Headless, deterministic TypeScript ESM simulation core with command-sourced state transitions, atomic command transactions, local undo, and full save/replay verification (preserving `rulesVersion: "0.1.0"` replay compatibility).
- `LocalGameHost`, `SeatClient<R>`, and seat-bound `PlayerSession` enforcing strict `ObservedState` fog-of-war projection and role-local, gap-free `ObservationEvent` streams with fold invariant parity.
- Domain-split 256-bit `Xoshiro256**` PRNG and keyed cryptographic DRBG interface alongside `xoshiro128ss-v1` compatibility.
- `PlayerAgentV2` contract with V1 adapter (`adaptV1Agent`), baseline `ObservedState`-only `RandomLegalAgent` and `StarSystemHeuristicAgent`, generic `RulesState`/`SimState` forward model with `ChanceSource`, and an 11-vector noninterference test suite.

#### Multi-Tier Rulesets & Variants
- **Tier 1 — Star System (`star_system`):** Movement, orbital entry, detection, PDB fire, reactions, military/operative/creature combat, 5-dimension politics and control, declarative effects, all 12 Star System missions, 30-card action deck, possessions, and transports.
- **Tier 2 — Province (`province`):** Multi-system provinces, hyperjump and drift, exact orbital detection (`5+3k`, scanner suppression, interceptor exclusion), orbital interception, space combat, raking fire, landings, determined assault, Force Point economy, 3-family domino, sovereigns, repair, and `relocatable_extension` hidden HQ.
- **Tier 3 — Galactic (`galactic`):** 4-player-turn Galactic FSM, Galactic Events, taxation, compulsory upkeep, resource caps (`99`/`199`), elite downgrade, `fixed_baseline` hidden HQ, Planetary Secrets, 14-card Strategic Assignments, Atrocities, and closed `VictoryConditionAST` (`26 VP` / exposed-HQ conjunction victory).
- Unified contract of **84 `DecisionKind`s** (39 Tier 1 + 27 Tier 2 + 18 Tier 3) and **34 pure preview/explanation queries** (18 Tier 1 + 11 Tier 2 + 5 Tier 3).
- All **19 typed `RulesetConfig` variants** (`VAR-OB-01..05` optional balance and `VAR-EO-01..14` extended overhaul flags) and **22 errata/FAQ regressions**.

#### Campaign Schema `0.2.0` & Reusable CLIs
- Backwards-compatible Ajv Draft 2020-12 **12-schema suite** accepting both `schemaVersion: "0.1.0"` and `"0.2.0"`, including strict `--sc-*` hex-only `theme-tokens.schema.json`.
- Declarative `0.2.0` mission/event DSL extensions (`enemy_prisoner_present`, `summon_sovereign`, `adjust_resource`, `open_atrocity_opportunity`) and additive prose, briefing, and `assetRefs` metadata.
- Browser/Node loader split (`./loader/validate` free of `node:*` imports) with symlink-rejecting, containment-checked filesystem loading.
- Lore-free synthetic fixtures: `examples/minimal-sandbox/` (`0.1.0`, Star System) and `examples/galactic-stress-sandbox/` (`0.2.0`, 4 provinces / 44 planets).
- Reusable validation, governance, and packaging CLIs: `validate-campaign`, `check-boundaries`, `check-clean-room` (`--mode engine | campaign`), `check-compliance-ledger`, `check-licenses`, `check-inventory`, `sanitize-svg`, `check-provenance`, `check-deck-balance`, `smoke-tiers`, `soak-star-system`, and `package-release`.

#### Star System Web Client & Desktop Wrapper
- Playable Preact + Vite client for solo Star System play from either the Insurgent or Hegemony seat.
- Interactive orbital atlas with keyboard navigation, responsive layout, direct-manipulation starting deployment, and order/possession assignment boards.
- Mission console with hypergeometric deck forecasts, searchable field log with location links, inline VP objectives breakdown, debrief replay, live beat/AI-turn telemetry, and 5-part shared-formula odds cards.
- Illustrated original artwork (with toggle to use campaign-supplied art), three loudness-matched seamless adaptive soundtrack loops, guided tutorial, separate roster/possession/ship tooltips, searchable Field Manual/Codex, and multi-slot saves.
- Isolated Electron desktop wrapper (`desktop/`) with strict CSP, sandboxed preload bridge, atomic save slots, fullscreen toggle (`F11`), and generic Steam/desktop release packager (`scripts/package-release.ts`).

### Known Limitations (Pre-1.0)
- **Province and Galactic Web UI:** Tier 2 (`province`) and Tier 3 (`galactic`) rulesets are implemented and verified headlessly, but appear as previews in the current Web Client.
- **Full Phase 3 AI:** Markov Bayesian `BeliefTracker`, 3-layer planner (`MO-ISMCTS`/`SO-ISMCTS`, regret matching), and full multi-tier Arena ladder are not yet implemented.
- **Phase 4 Multi-Tier UI & Worker AI:** 4-level zoomable galactic chart and `engine/ui/worker/ai-worker.ts` with fixed public-segment deadlines are planned.
- **Phase 5 PvP (`v1.0.0`):** `RemoteGameHost` network transport integration, `examples/hegemony-default-sandbox/`, and the frozen `v1.0.0` data contract remain planned.
- **Forward Model Follow-Up:** Rollout-fidelity gaps left open by the Phase 3.0 forward model foundation are tracked in issue #13.
