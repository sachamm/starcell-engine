# ADR 0002: TypeScript + Web Stack with PvP-Ready Boundaries

- **Date:** 2026-12-26
- **Status:** Accepted

## Context

*Starcell Engine* must support:
1. A UI-dense grand-strategy experience (zoomable galactic map, planetary environ drill-downs, operative rosters, mission planners, odds tooltips, and event logs).
2. A deterministic, headless simulation core capable of fast AI-vs-AI self-play and CI regression testing.
3. Native JSON Schema validation for external data-driven campaign packs (beginning with `freehold-protocol`).
4. **Solo play first** (human vs. Imperial/Rebel AI), with **live and asynchronous PvP** added later without rewriting the simulation or UI.

## Decision

### 1. Implementation Stack: Pure TypeScript Engine + Web UI
- **Simulation, Rules, Loader, and AI (`engine/core`, `engine/rules`, `engine/loader`, `engine/ai`):** Strict ESM TypeScript targeting Node.js (22+) and modern browsers, with **zero DOM or browser runtime dependencies**.
- **Client UI (`engine/ui`, Phase 4):** Web-based frontend (HTML/CSS + SVG/Canvas star charts), playable directly in a browser and optionally wrapped for desktop via Tauri later.
- **Schema Validation:** JSON Schema Draft 2020-12 validated via Ajv.
- **Testing:** Built-in Node.js test runner (`node:test`) running against compiled TypeScript output for fast, low-dependency CI.

### 2. Four PvP-Ready Architectural Boundaries (Enforced From Phase 1)
Even while targeting solo play first, the engine enforces four boundaries so multiplayer drops in cleanly as a transport swap:

1. **Authoritative `GameHost` + `ObservedState` Projection (Anti-Cheat Fog of War):**
   - Authoritative `GameState` (including hidden Rebel secret-base coordinates and unrevealed units) lives exclusively inside a `GameHost`.
   - Both the UI and AI (`PlayerAgent`) consume **only** `ObservedState = projectStateForSide(state, role)`—enforced at the TypeScript type level.
   - Solo mode uses an in-memory `LocalGameHost`; future live/async PvP swaps in a `RemoteGameHost` over WebSocket/HTTP running the exact same TypeScript rules server-side.
2. **Explicit `pendingDecisions` in the Phase State Machine:**
   - Rules never call blocking UI prompts. Instead, `GameState.pendingDecisions` declares which role(s) (`insurgent`, `hegemony`, or both for simultaneous secret commitments) may act next.
   - This supports solo turns, simultaneous hidden planning, reaction windows, live PvP, and asynchronous turn-by-turn play identically.
3. **Command-Sourced Action Log with Monotonic Revisions:**
   - Every move is a serializable `ActionEnvelope` checked against `expectedRevision`.
   - Provides deterministic replays, undo, reconnect recovery, and async turn handoffs from one mechanism.
4. **Host-Side Seeded PRNG Only:**
   - All randomness advances inside authoritative `GameState` via a pure deterministic PRNG—never rolled on a client—preventing reroll exploits in PvP while preserving reproducible seeds for debugging and balance sweeps.

## Consequences

- **Positive:** One language across headless simulation, browser UI, and future PvP server; zero client/server rules divergence; instant browser accessibility; strong static typing prevents accidental hidden-state leaks to AI or UI.
- **Trade-off:** Pure V8/TypeScript AI search throughput is lower than native Rust/C++. Because `PlayerAgent` is isolated behind a pure interface, a performance-critical AI planner can be migrated to Rust/WebAssembly later if deep tree search ever demands it.
