# ADR 0001: Clean-Room Engine & Campaign Repository Separation

- **Date:** 2026-12-26
- **Status:** Accepted

## Context

We want to build a complete, rules-enforced galactic rebellion strategy game with dual-side AI inspired by classic asymmetric space-opera wargame mechanics, licensed openly under MIT. Third-party tabletop IP (artwork, prose, setting names, card text) remains under copyright and cannot be redistributed without a license, whereas abstract game mechanics and original settings are free to implement.

## Decision

1. Split the project into two independent repositories from day one:
   - **`starcell-engine`:** A clean-room, data-driven simulation, rules, UI, and dual-side AI engine containing no setting lore or third-party IP.
   - **`freehold-protocol`:** The first original campaign pack for Starcell Engine, focusing on the Rebel / Insurgent player perspective, using 100% original setting lore, names, prose, and artwork.
2. Plan a future second campaign repository focusing on the Empire / Hegemony player perspective, running on the same engine contract.
3. License both repositories under the **MIT License**.

## Consequences

- **Positive:** Clean IP provenance; easy to verify that the engine contains zero copyrighted setting content; naturally supports multiple campaigns (Rebel-focused first, Empire-focused later) and community modding.
- **Trade-off:** Requires defining and maintaining a versioned schema contract (`schemas/` and `docs/DATA_CONTRACT.md`) early in development.
