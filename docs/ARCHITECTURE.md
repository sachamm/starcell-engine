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
|  engine/core & engine/rules — Authoritative Simulation Host   |
|  - GameHost (LocalGameHost for solo; RemoteGameHost for PvP)  |
|  - GameState + Host-Side Seeded RNG + Command-Sourced Log     |
|  - Phase State Machine + Explicit pendingDecisions            |
|  - Hidden-Info Projection: projectStateForSide(state, role)   |
+---------------+-------------------------------+---------------+
                |                               |
                v (ObservedState)               v (ObservedState)
+-------------------------------+  +----------------------------+
|  engine/ai — Dual-Side AI     |  |  engine/ui — Web Client    |
|  - Imperial Counter-Insurgency|  |  - Map, Rosters, Planner   |
|  - Rebel Insurgency Planner   |  |  - Replay & Save Manager   |
+-------------------------------+  +----------------------------+
```

## Architectural Invariants

1. **Zero UI Coupling in Simulation:** `engine/core`, `engine/rules`, `engine/loader`, and `engine/ai` are pure TypeScript with no DOM or rendering assumptions. The exact same rules execute locally in solo mode, headlessly in Node.js CI/self-play, and server-side in future PvP.
2. **Command-Sourced State Transitions:** Every player or AI decision is submitted as a serializable `ActionEnvelope` checked against `expectedRevision`. Given `(campaign, scenario, seed, actionLog)`, the simulation produces the exact same state every time.
3. **Strict Information Barrier (`GameHost` + `ObservedState`):** Neither the UI nor any `PlayerAgent` receives raw `GameState`. Both receive an `ObservedState` view filtered for their role via `projectStateForSide(state, role)`. In solo mode `LocalGameHost` enforces this in memory; in PvP a `RemoteGameHost` enforces it across the network without changing rules or UI code.
4. **Explicit `pendingDecisions` (No Blocking Prompts):** The state machine never blocks waiting on UI input. Instead, `GameState.pendingDecisions` explicitly lists which role(s) may submit an action next (including simultaneous secret commitments and reaction windows), supporting solo, live PvP, and asynchronous turn-based play identically.
5. **Host-Side Seeded PRNG Only:** All random rolls occur inside the authoritative `GameState` using a deterministic PRNG—never rolled by client UI code.
6. **Declarative Effects Over Embedded Code:** Campaign packs describe missions, events, and modifiers using structured JSON effect primitives rather than arbitrary executable code—keeping packs portable, auditable, and safe to load.
7. **Dual-Side Symmetry in the Engine:** Even though the first campaign (*Freehold Protocol*) puts the human player in the Rebel seat against an Imperial AI, the engine treats both sides as first-class playable factions so the later Empire campaign and PvP require no engine rewrite.
