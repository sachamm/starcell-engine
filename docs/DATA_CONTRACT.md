# Campaign Data Contract

This document defines the boundary between **Starcell Engine** (`starcell-engine`) and external campaign repositories such as **Freehold Protocol** (`freehold-protocol`).

## Package Layout

Every campaign pack is a self-contained directory (or archive) with a root `campaign.json` manifest validated against `schemas/campaign-manifest.schema.json`:

```text
<campaign-pack>/
├── campaign.json          # Required manifest: id, version, engineVersion, paths, defaultPerspective
├── data/
│   ├── galaxy/            # Provinces, star systems, planets, environs, travel links
│   ├── factions/          # Rebel/Insurgent & Imperial/Hegemony definitions
│   ├── characters/        # Named operatives, leaders, skills, starting locations
│   ├── missions/          # Mission catalog, prerequisites, resolution profiles
│   ├── events/            # Action/event deck definitions using declarative effects
│   ├── units/             # Fleets, garrisons, detachments, hidden base templates
│   └── scenarios/         # Tiered setups (Starter Sector, Regional Province, Full Galaxy)
└── assets/
    ├── SOURCES.md         # Required provenance record for all media assets
    └── ...                # Maps, portraits, icons, UI themes
```

## Versioning

- Campaign packs declare `engineVersion` using SemVer ranges (e.g., `^0.1.0`).
- Breaking changes to schemas increment the engine schema version and are documented in `docs/ADR/`.

## Content Independence Rules

- The engine must never require a specific campaign ID, faction name, or character ID in order to execute rules or AI logic.
- Faction roles are bound semantically via role tags (`insurgent`, `hegemony`) rather than hardcoded names.
- All user-visible strings (titles, flavor text, briefings, mission descriptions) come from the campaign pack (or generic engine fallbacks).
