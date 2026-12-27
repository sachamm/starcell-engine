# Implementation Plan — Clean-Room Engine & Dual-Side AI

This plan executes **Approach #3**: building **Starcell Engine** as a clean-room, data-driven strategy engine that runs original campaign packs (beginning with **Freehold Protocol** for the Rebel/Insurgent campaign, and later a second campaign centered on the Imperial/Hegemony side).

## Phase 0 — Decisions & Foundations (Current)

- [x] Establish separate repositories: `starcell-engine` (engine) and `freehold-protocol` (first Rebel campaign).
- [x] Document clean-room & legal boundaries, MIT license, and initial data contract.
- [ ] **ADR 0002: Select primary implementation stack** (evaluate TypeScript/Web for zero-install browser + desktop Electron/Tauri reach, vs. Python/Rust/Godot; prioritize fast headless simulation for AI self-play and clean UI separation).
- [ ] Set up CI pipeline: unit tests, schema validation, linting, and clean-room/originality checks.

## Phase 1 — Core Simulation & Data Loader

Goal: Load any valid campaign pack and execute deterministic turns headlessly.

- [ ] Finalize JSON Schemas for campaign packs (`campaign.json`, galaxy graph, factions, operatives, missions, units, events, scenarios).
- [ ] Build `engine/loader` with strict schema validation and helpful diagnostics.
- [ ] Build `engine/core`:
  - Immutable or cleanly snapshotted `GameState` (save/load, undo, full replay log).
  - Seeded PRNG for 100% reproducible simulations and bug reports.
  - Turn & phase state machine (strategic operations, mission assignment, search/detection, mission resolution, combat, loyalty/political updates, victory check).
  - **Observer / Fog-of-War projection** (`projectStateForSide(state, side)`) so neither a human UI nor an AI ever sees hidden opponent data (e.g., unrevealed Rebel secret base, hidden unit rosters).
- [ ] Validate against `examples/minimal-sandbox/` (a lore-free 2-system test scenario).

## Phase 2 — Core Asymmetric Mechanics (`engine/rules`)

Goal: Complete rules enforcement for the strategic-and-operative game loop.

- [ ] **Galaxy & Political Layer:** Provinces, star systems, planets, planetary environs, loyalty/control tracks, open rebellion vs. subjugation states, diplomacy & unrest drift.
- [ ] **Operatives & Missions Layer:** Character attributes, equipment/possessions, covert movement, mission assignment (diplomacy, intelligence, sabotage, recruitment, rescue, assassination/strike), environmental encounters, evasion, capture, and interrogation/escape.
- [ ] **Hidden Base & Logistics:** Secret insurgent headquarters placement, relocation, detection risk, and resource/support generation.
- [ ] **Search & Counter-Insurgency:** Patrol sweeps, intel tracking, planetary blockades, and garrison security checks.
- [ ] **Military & Space Operations:** Fleet movement, naval engagement, orbital bombardment/assault, planetary garrisons, and rebel detachments.
- [ ] **Event Deck System:** Data-driven action/event resolution via declarative effect primitives (avoiding arbitrary executable scripts inside data packs).

## Phase 3 — Dual-Side AI (`engine/ai`)

Goal: Competent, distinct AI opponents on **both** sides—starting with a strong **Imperial AI** (so the player can play the Rebel side in *Freehold Protocol* immediately), followed by a **Rebel AI** (enabling full AI-vs-AI self-play and laying the groundwork for the later Empire-focused campaign).

- [ ] Define a clean `PlayerAgent` interface consuming only `ObservedState` + legal action list.
- [ ] **Milestone 3A — Imperial / Hegemony AI (Priority for Freehold Protocol):**
  - Threat heatmaps across provinces/systems based on observed rebel activity and political instability.
  - Garrison & fleet allocation (balancing deterrence, patrol coverage, and rapid-response strike groups).
  - Counter-insurgency search prioritization (narrowing suspected secret-base regions using Bayesian/probabilistic belief maps—strictly without peeking at true hidden state).
  - Imperial operative/agent deployment and capture/interrogation follow-ups.
- [ ] **Milestone 3B — Rebel / Insurgent AI (Self-play + Future Empire Campaign):**
  - Secret-base site selection and relocation under rising detection pressure.
  - Asymmetric mission portfolio optimization (maximizing loyalty flips and intelligence while protecting key operatives).
  - Opportunistic raid/uprising timing and extraction planning.
- [ ] **Difficulty & Personality Profiles:** Configurable aggression, caution, and search-depth knobs (heuristic utility + bounded Monte Carlo / lookahead rollouts for tactical choices).
- [ ] **Headless Arena (`scripts/`):** Run hundreds of AI-vs-AI games across fixed seeds to detect infinite loops, degenerate strategies, and scenario balance issues.

## Phase 4 — Playable Interface (`engine/ui`)

Goal: Smooth, playable desktop/web experience for *Freehold Protocol* without chart fatigue.

- [ ] Interactive galactic map (province → star system → planet → environ drill-down).
- [ ] Operative roster, mission planner, and clear odds/modifier previews (replacing tabletop lookup tables with transparent tooltips).
- [ ] Event log, combat resolver panel, and replay scrubber.
- [ ] Save/load manager and campaign pack selector.

## Phase 5 — Multi-Campaign Readiness (Empire Campaign Expansion)

Goal: Verify that a second campaign pack focusing on the **Empire / Hegemony** perspective works cleanly on the same engine.

- [ ] Support asymmetric campaign configuration (player-side defaults, briefing flows, faction-specific HUD overlays, and victory framing).
- [ ] Publish versioned engine + schema specification (`v1.0.0`) so third-party original campaigns can target a stable contract.
