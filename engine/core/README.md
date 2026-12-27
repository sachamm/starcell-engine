# engine/core

Core simulation runtime:
- `GameState` data model and immutable/snapshotted state updates
- Seeded deterministic PRNG
- Turn and phase state machine
- Action log and deterministic replay support
- Hidden-information projection (`projectStateForSide`) enforcing fog of war for both UI and AI
