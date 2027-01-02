# Implementation Plan — Clean-Room Engine & Dual-Side AI

This plan executes **Approach #3**: building **Starcell Engine** as a clean-room, data-driven strategy engine that runs original campaign packs (beginning with **Freehold Protocol** for the Insurgent campaign, and later a second campaign centered on the Hegemony side).

## Phase 0 — Decisions & Foundations (Complete)

- [x] Establish separate repositories: `starcell-engine` (engine) and `freehold-protocol` (first Insurgent campaign).
- [x] Document clean-room & legal boundaries, MIT license, and initial data contract.
- [x] **ADR 0002: Select primary implementation stack** — Pure TypeScript (strict ESM) headless engine + Web UI, with PvP-ready `GameHost` / `ObservedState` / `pendingDecisions` / host-side PRNG boundaries.
- [x] Scaffold TypeScript workspace, manifest schema validator, core PvP-ready contracts, unit tests, clean-room check, and CI pipeline.

## Phase 1 — Base Star System Vertical Slice (Complete — Ratified in ADR 0003)

Delivered a complete, playable, deterministic, fog-of-war-enforced **Base Star System** tier (`star_system`) end-to-end — supporting **Solo vs. AI** (either side) with zero hotseat pass-and-play. See [docs/plans/phase-1-star-system-plan.md](plans/phase-1-star-system-plan.md).

- [x] **WS-0 (Foundation, CI & Contract Freeze):** `xoshiro128ss-v1`, `tsconfig.sim.json`, boundary/license/clean-room checks, frozen contracts (`ALL_DECISION_KINDS` 39 kinds, 18 pure queries, `SeatClient<R>`).
- [x] **WS-1 (Schemas, Browser/Node Loader & Synthetic Sandbox):** 11-schema Ajv 2020-12 contract, browser/Node loader split, and lore-free 30-card `examples/minimal-sandbox/` pack.
- [x] **WS-2 (Core Scheduler, Projection & Replay):** Atomic command transactions, two-scope `ViewVersion<R>`, resumable scheduler, `ObservedState` projection, local undo, and replay/save verification.
- [x] **WS-3A & WS-3B (Star System Rules Domains & 18 Shared-Formula Queries):** Movement, detection, PDB fire, reaction, military/operative/creature combat, 5-dimension politics/control, declarative effects, all 12 Star System missions, 30-card action deck, possessions/transports, and all 18 `preview*`/`explain*` queries.
- [x] **WS-4 (Dual-Side AI, Independent Table Oracles & Soak Arena):** `ObservedState`-only `RandomLegalAgent` and `StarSystemHeuristicAgent`, 272-cell table mutation oracles, compliance ledger, noninterference traces, and soak arena.
- [x] **WS-5 (Playable Star System Web UI):** Survey-plate SVG orbital star system map, bound `SeatClient<R>` UI, 5-part shared-formula odds cards, playback beats, and Playwright E2E + accessibility/privacy suite.

## Phase 2 — Foundation, Tier Expansions & Optional Variants (Complete — Ratified in ADR 0004)

- [x] **Phase 2 Foundation (Specs, Schema `0.2.0` & Reusable CLIs):**
  - Ratify [ADR 0004](ADR/0004-phase2-schema-v020-agent-v2-and-tiers.md), [OBSERVABILITY_MATRIX.md](OBSERVABILITY_MATRIX.md), [RULES_SPEC_T2.md](RULES_SPEC_T2.md), [RULES_SPEC_T3.md](RULES_SPEC_T3.md), [RULES_SPEC_VARIANTS.md](RULES_SPEC_VARIANTS.md), and [REQUIREMENTS_INVENTORY.json](REQUIREMENTS_INVENTORY.json) with `scripts/check-inventory.ts` wired into `npm run check`.
  - Add backwards-compatible `schemaVersion: "0.2.0"` extensions across domain schemas + `schemas/theme-tokens.schema.json`.
  - Upgrade `check-clean-room` (`--mode engine | campaign`, exact repo-relative allowlists) and add `sanitize-svg`, `check-provenance`, and `check-deck-balance` CLIs.
- [x] **Milestone 2A — Province Tier (`province`) & `relocatable_extension` Hidden HQ:** Multi-system provinces, hyperjump/drift, exact orbital detection (`5+3k`, scanner double-suppression, interceptor exclusion), orbital interception/space combat/raking/landings/determined assault, Province FP economy, 3-family domino, sovereigns, repair, 11 M2A queries, 27 Tier 2 `DecisionKind`s, and `relocatable_extension` HQ.
- [x] **Milestone 2B — Galactic Tier (`galactic`):** 4-player-turn Galactic FSM, Galactic Events, taxation/compulsory upkeep/caps (`99`/`199`)/elite downgrade, `fixed_baseline` HQ, Planetary Secrets, 14-card Strategic Assignments, Atrocities, 5 Tier 3 queries, 18 Tier 3 `DecisionKind`s, and `26 VP` / exposed-HQ conjunction victory.
- [x] **Milestone 2C — Typed Variants:** All 19 `optional_balance` (`VAR-OB-01..05`) and `extended_overhaul` (`VAR-EO-01..14`) flags with isolated regression suites.
- [x] **Milestone 2D — Multi-Tier Assembly & Generic Smoke CLI:** Unified 84 `DecisionKind`s and 34 pure queries, Schema `0.2.0` declarative mission/event DSL extensions, synthetic `examples/galactic-stress-sandbox/`, and `scripts/smoke-tiers.ts`.
- [x] **Star System Edition Product UX & Release Packaging:** Interactive orbital atlas, direct-manipulation deployment & order boards, mission console with deck forecasts, field log & debrief replay, illustrated original artwork, adaptive soundtrack, guided tutorial, tooltips, Field Manual/Codex, multi-slot saves, isolated Electron desktop wrapper (`desktop/`), and Steam/desktop release packager (`scripts/package-release.ts`).

## Phase 3–5 — Dual-Side Opponent AI, Full Web UI & `v1.0.0` Release

- [x] **Phase 3.0 — V2 Information Barrier & Forward Model Foundation:** Seat-bound `PlayerSession`, role-local `ObservationEvent` stream, domain-split 256-bit `Xoshiro256**` PRNG & keyed DRBG, `PlayerAgentV2` + V1 adapter, generic `RulesState`/`SimState` forward model, and 11-vector noninterference suite (follow-up rollout-fidelity gaps tracked in issue #13).
- [ ] **Phase 3 — Opponent AI (`PlayerAgentV2`) & Headless Arena:** Markov Bayesian `BeliefTracker`, 3-layer planner (`MO-ISMCTS`/`SO-ISMCTS`, `EnumeratingChanceSource`, regret matching), `WorkBudget` determinism, and 4 difficulty tiers.
- [ ] **Phase 4 — Full Multi-Tier Web UI & Web Worker AI:** 4-level zoomable star chart, List View parity, `engine/ui/worker/ai-worker.ts`, fixed public-segment deadline (`workerCutoff`/`releaseAt`), and 11-vector noninterference E2E suite.
- [ ] **Phase 5 — `v1.0.0` Release & PvP Readiness:** `RemoteGameHost` integration with keyed cryptographic DRBG, `examples/hegemony-default-sandbox/` dual-side UI inversion, and frozen `v1.0.0` data contract.
