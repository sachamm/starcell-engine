# tests

Planned test suites for Starcell Engine:
- **Schema & Loader Tests:** Valid/invalid campaign manifests and referential integrity checks.
- **Determinism & Replay Tests:** Same seed + same actions always produce identical final state hashes.
- **Hidden-Info Isolation Tests:** Verify `ObservedState` never leaks unrevealed secret base coordinates or hidden unit rosters to either UI or AI.
- **Rule Invariant Tests:** Combat, mission resolution, loyalty bounds, capture/escape transitions.
- **Headless AI Smoke Tests:** Fixed-seed AI-vs-AI games completing cleanly without stalls or illegal moves.
