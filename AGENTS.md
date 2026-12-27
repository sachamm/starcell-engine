# Agent Instructions — Starcell Engine

Before making changes in this repository, read:

1. `docs/CLEAN_ROOM_AND_LEGAL.md` — strict clean-room IP boundaries (zero third-party rulebook text, setting names, or assets).
2. `docs/ARCHITECTURE.md` — simulation determinism, strict hidden-info observer views, and data-driven engine boundaries.
3. `docs/DATA_CONTRACT.md` — schema compatibility contract with campaign repositories like `freehold-protocol`.
4. `docs/IMPLEMENTATION_PLAN.md` — current milestones and open ADRs.

## Rules

- Keep `engine/core`, `engine/rules`, and `engine/ai` headless, deterministic, and completely free of hardcoded campaign names or lore.
- Never allow AI planners to inspect unprojected hidden `GameState` (always consume `ObservedState`).
- Update `schemas/` and `docs/DATA_CONTRACT.md` whenever changing campaign data expectations.
