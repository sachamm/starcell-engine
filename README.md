# Starcell Engine

A clean-room, data-driven grand-strategy insurgency engine with dual-side AI (insurgent rebellion vs. galactic hegemony).

Star System is playable in solo mode from either side. Province and Galactic
are previews in the client. The engine and the campaign pack ship separately
during development.

## Overview

**Starcell Engine** models asymmetric, sector-spanning galactic rebellions inspired by classic tabletop space-opera wargame mechanics—character-led covert missions, planetary loyalty shifts, hidden insurgent bases, search-and-detection loops, space and planetary combat, and strategic fleet movement—while keeping campaign lore, maps, named characters, cards and campaign-specific artwork in external packs.

Campaigns are loaded as standalone data packs. The first companion campaign is **[Freehold Protocol](https://github.com/sachamm/freehold-protocol)**, focusing on the Rebel / Insurgent perspective (with a later Empire-perspective campaign planned).

## Key Design Principles

1. **Clean-Room & Data-Driven:** The engine implements abstract game mechanics, state transitions, and AI only. Zero third-party copyrighted text, art, names, or rulebook prose belong in this repository.
2. **Asymmetric Dual-Side AI:** First-class AI planners for both sides—an insurgent planner (hidden base security, mission allocation, diplomacy, asymmetric survival) and an imperial counter-insurgency planner (search patterns, garrison distribution, suppression, fleet pursuit)—enabling human-vs-AI on either side or AI-vs-AI self-play for balance testing.
3. **Deterministic Simulation:** Seeded RNG and pure state transitions so every game can be replayed, debugged, regression-tested, and run headless in batch simulations.
4. **Strict Hidden-Information Boundary:** Player/AI views receive only legally visible information (fog of war, unrevealed secret bases, hidden unit identities) to prevent accidental AI cheating and cleanly support hotseat, solo, or network play.

## Repository Structure

```text
starcell-engine/
├── docs/
│   ├── ARCHITECTURE.md              # Simulation core, hidden-info views, AI & UI boundaries
│   ├── CLEAN_ROOM_AND_LEGAL.md      # Clean-room rules, IP boundaries, MIT license scope
│   ├── DATA_CONTRACT.md             # Contract between Starcell Engine and campaign packs
│   ├── IMPLEMENTATION_PLAN.md       # Phased roadmap for engine, loader, and dual-side AI
│   └── ADR/
│       └── 0001-clean-room-separation.md
├── engine/
│   ├── core/                        # State model, phase machine, seeded RNG, fog-of-war views
│   ├── rules/                       # Abstract mechanics (missions, diplomacy, search, combat)
│   ├── ai/                          # Rebel & Imperial AI planners and evaluation heuristics
│   ├── loader/                      # Campaign pack loader and schema validator
│   └── ui/                          # Presentation adapters (decoupled from simulation)
├── schemas/
│   └── campaign-manifest.schema.json
├── examples/
│   └── minimal-sandbox/             # Minimal lore-free fixture for engine testing
├── tests/                           # Determinism, rule invariants, AI self-play, originality checks
└── scripts/                         # Validation, linting, and simulation tooling
```

## Documentation

- [Clean-Room & Legal Guidelines](docs/CLEAN_ROOM_AND_LEGAL.md)
- [Implementation Plan (Clean-Room Engine & Dual-Side AI)](docs/IMPLEMENTATION_PLAN.md)
- [Engine Architecture](docs/ARCHITECTURE.md)
- [Campaign Data Contract](docs/DATA_CONTRACT.md)
- [ADR 0001: Clean-Room Engine / Campaign Separation](docs/ADR/0001-clean-room-separation.md)
- [ADR 0002: TypeScript + Web Stack with PvP-Ready Boundaries](docs/ADR/0002-typescript-web-pvp-ready-stack.md)
- [Contributing Guidelines](CONTRIBUTING.md)

## Development

Requires **Node.js 22.12+**. The default development command opens a small synthetic scenario with developer controls. Use a campaign pack for the title screen and player interface.

```bash
npm ci
npm run dev:ui           # use /?screen=home to try the sandbox title screen
npm run check            # typecheck + build + tests + manifest validation + clean-room scan
npm run validate:campaign -- ../freehold-protocol
```

See [the game client guide](engine/ui/README.md) for campaign startup,
order controls, browser tests and local packaging.

## Licensing

Copyright (c) 2026 Sacha.

This project is licensed under the **MIT License** — see [LICENSE](LICENSE) for full terms. See [docs/CLEAN_ROOM_AND_LEGAL.md](docs/CLEAN_ROOM_AND_LEGAL.md) for IP scope and clean-room boundaries.
