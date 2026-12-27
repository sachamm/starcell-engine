# Starcell Engine Architecture

## High-Level Layers

```text
+---------------------------------------------------------------+
|  Campaign Pack (External Data Repo, e.g. freehold-protocol)   |
|  campaign.json, galaxy/, factions/, characters/, events/, art |
+-------------------------------+-------------------------------+
                                |
                                v  (validated via JSON Schema)
+---------------------------------------------------------------+
|  engine/loader — Campaign Loader & Validator                  |
+-------------------------------+-------------------------------+
                                |
                                v
+---------------------------------------------------------------+
|  engine/core & engine/rules — Pure Deterministic Simulation   |
|  - GameState + Seeded RNG + Event Log                         |
|  - Phase State Machine + Legal Action Generator               |
|  - Hidden-Info Projection: projectStateForSide(state, side)   |
+---------------+-------------------------------+---------------+
                |                               |
                v (ObservedState)               v (ObservedState)
+-------------------------------+  +----------------------------+
|  engine/ai — Dual-Side AI     |  |  engine/ui — Client UI     |
|  - Imperial Counter-Insurgency|  |  - Map, Rosters, Planner   |
|  - Rebel Insurgency Planner   |  |  - Replay & Save Manager   |
+-------------------------------+  +----------------------------+
```

## Architectural Invariants

1. **Zero UI Coupling in Simulation:** `engine/core`, `engine/rules`, and `engine/ai` must run completely headless with no DOM, rendering, or filesystem assumptions beyond passed-in campaign data.
2. **Command-Sourced State Transitions:** Every player or AI decision is represented as a serializable `Action` object validated by `rules`. Given `(campaign, scenario, seed, actionLog)`, the simulation must produce the exact same state every time.
3. **Strict Information Barrier:** Neither the UI nor the AI receives raw `GameState`. Both receive an `ObservedState` view filtered for their faction (plus a belief/knowledge memory for AI). This guarantees fair AI opponents and makes multiplayer/PBEM natural later.
4. **Declarative Effects Over Embedded Code:** Campaign packs describe missions, events, and modifiers using structured JSON effect primitives rather than arbitrary executable code—keeping packs portable, auditable, and safe to load.
5. **Dual-Side Symmetry in the Engine:** Even though the first campaign (*Freehold Protocol*) puts the human player in the Rebel seat against an Imperial AI, the engine treats both sides as first-class playable factions so the later Empire campaign requires no engine rewrite.
