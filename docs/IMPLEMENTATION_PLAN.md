# Implementation Plan — Clean-Room Engine & Dual-Side AI

This plan executes **Approach #3**: building **Starcell Engine** as a clean-room, data-driven strategy engine that runs original campaign packs (beginning with **Freehold Protocol** for the Insurgent campaign, and later a second campaign centered on the Hegemony side).

## Phase 0 — Decisions & Foundations (Complete)

- [x] Establish separate repositories: `starcell-engine` (engine) and `freehold-protocol` (first Insurgent campaign).
- [x] Document clean-room & legal boundaries, MIT license, and initial data contract.
- [x] **ADR 0002: Select primary implementation stack** — Pure TypeScript (strict ESM) headless engine + Web UI, with PvP-ready `GameHost` / `ObservedState` / `pendingDecisions` / host-side PRNG boundaries.
- [x] Scaffold TypeScript workspace, manifest schema validator, core PvP-ready contracts, unit tests, clean-room check, and CI pipeline.

## Phase 1 — Base Star System Vertical Slice (Current — Ratified in ADR 0003)

Goal: Deliver a complete, playable, deterministic, fog-of-war-enforced **Base Star System** tier (`star_system`) end-to-end — supporting **Solo vs. AI** (either side) immediately and **Remote Live/Async PvP** cleanly later (no hotseat pass-and-play). See [docs/plans/phase-1-star-system-plan.md](plans/phase-1-star-system-plan.md).

- [ ] **WS-0 (Foundation, CI & Contract Freeze):**
  - `xoshiro128ss-v1` 128-bit multi-stream PRNG, `tsconfig.sim.json` (`"types": []`), recursive test glob, Vite/Preact/Playwright configs, nightly soak workflow, import-boundary scanner, and hashed-denylist clean-room guard.
  - Frozen dependency-neutral contracts (`engine/core/*`, `engine/rules/contracts.ts`, `engine/rules/compose.ts`, `RulesetConfig`, 18 query contracts, `SeatClient<R>`, `schemas/common.schema.json`, `schemas/effects.schema.json`), mock kernels, and per-`DecisionKind` fixtures.
- [ ] **WS-1 (Schemas, Browser/Node Loader & Synthetic Sandbox):**
  - Complete 11-schema Ajv 2020-12 campaign contract (including optional `paths.possessions`), browser-safe validation split from Node filesystem I/O, and lore-free 30-card `examples/minimal-sandbox/` Star System pack.
- [ ] **WS-2 (Core Scheduler, Projection & Replay):**
  - Isolated atomic command transactions, two-scope role concurrency (`ViewVersion<R>`), resumable `ResolutionFrame` + `StabilizationFrame` scheduler, `ObservedState` projection, per-role events/beats, safe local undo, and deterministic replay/save verification.
- [ ] **WS-3A & WS-3B (Star System Rules Domains & 18 Shared-Formula Queries):**
  - Movement, detection, planetary defense base fire, enemy reaction, military combat & simultaneous loss allocation, politics/loyalty/rebellion/control matrix, and scenario victory.
  - Search, operative/squad/creature/hostile-residents combat, declarative effect interpreter, all 12 Star System missions, 30-card action deck interrupts, possessions & transports, unified `IntentKernel`, and all 18 `preview*`/`explain*` queries.
- [ ] **WS-4 (Dual-Side AI, Independent Table Oracles & Soak Arena):**
  - `ObservedState`-only `RandomLegalAgent` and `StarSystemHeuristicAgent` (both sides), independent 272-cell table mutation oracles, errata/ruling compliance ledger, observation non-interference traces, and sharded 10,000-game soak arena.
- [ ] **WS-5 (Playable Star System Web UI):**
  - Survey-plate SVG orbital star system map, bound `SeatClient<R>` UI, 5-part shared-formula odds cards, step-by-step playback beats, and Playwright E2E + accessibility/privacy verification.

## Phase 2 — Tier Expansions & Optional Variants

- [ ] **Phase 2A — Province Tier (`province`):** Multi-system provinces, space movement & interception, orbital/space combat, force-point economy, provincial garrisons, and expanded mission/event sets.
- [ ] **Phase 2B — Galactic Tier (`galactic`):** Full multi-province galaxy, hidden insurgent base placement/relocation/discovery, capital mechanics, and full galactic victory conditions.
- [ ] **Phase 2C — Optional Variants & Multi-Campaign Readiness:** Toggleable `RulesetConfig` variants, remote PvP transport (`RemoteGameHost`), second campaign pack verification (Hegemony perspective), and stable `v1.0.0` engine + schema contract.
