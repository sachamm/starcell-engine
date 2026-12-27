# Clean-Room Policy & Legal Notes

> **Disclaimer:** This document records project engineering policy and general IP principles for contributors. It is not formal legal advice.

## 1. Why Clean-Room Separation Matters

Classic tabletop wargames combine two legally distinct layers:

1. **Uncopyrightable game mechanics & systems** (e.g., 17 U.S.C. § 102(b)): abstract rules, turn phases, probability tables' mathematical relationships, graph topologies, asymmetric hidden-base concepts, and AI decision algorithms.
2. **Copyrighted expression & trademarks:** original artwork, maps, counter illustrations, rulebook wording, flavor text, character biographies, event card prose, fictional setting compilations (named planets, characters, creatures, factions), and game titles.

*Starcell Engine* is built under **Approach #3 (Clean-Room Engine + Separate Original Campaign Packs)**:

- **This repository (`starcell-engine`)** contains **only** original code implementing abstract game mechanics, schema validation, UI adapters, and AI planners.
- **Companion campaign repositories** (starting with `freehold-protocol`) contain **100% original** sci-fi settings, names, prose, and artwork.
- Neither repository contains, embeds, links to, or redistributes copyrighted text, artwork, scans, card decks, Galactic Guides, or setting data from *Freedom in the Galaxy* or any other third-party commercial tabletop game.

## 2. Non-Negotiable Rules for Contributors

1. **Original Code Only:** Every line of code must be newly authored or pulled from explicitly compatible open-source dependencies (MIT / Apache-2.0 / BSD). Never copy code from closed-source games, VASSAL modules, Tabletop Simulator scripts, or unlicensed fan conversions.
2. **Original Prose Only:** Write all documentation, tooltips, rule explanations, error messages, and comments in your own words. Never paste or lightly paraphrase rulebook passages, encounter paragraphs, or card text from existing commercial board games.
3. **No Third-Party Setting Identifiers:** Do not hardcode third-party planet names, character names, creature names, faction names, or card titles into engine source code, enum names, comments, or test fixtures. Use generic domain terms (`sector`, `province`, `system`, `planet`, `environ`, `insurgent`, `hegemony`, `operative`, `garrison`, `hidden_base`, `loyalty_track`).
4. **No Third-Party Assets:** Do not commit scanned maps, counters, icons, fonts, or audio from commercial board games or modules. Any bundled placeholder/UI assets must be original or explicitly licensed and recorded in an asset provenance log.
5. **No Trademark Misuse:** Do not market, title, or badge *Starcell Engine* in a way that implies endorsement by or affiliation with Hasbro, Avalon Hill, SPI, or any other publisher.
6. **Separation of Data Packs:** While the engine is intentionally data-driven and moddable, maintainers of `starcell-engine` will **not** author, host, bundle, or link to unauthorized third-party IP conversion packs.

## 3. Clean-Room Development Practice

When designing mechanics inspired by classic galactic-rebellion wargames:

- Express every mechanic as an **abstract formal specification** (inputs, state transitions, dice/probability math, win conditions) before writing code.
- Name data structures after **general military/sci-fi/strategy concepts**, never after proprietary terms from another game.
- Use minimal, synthetic fixtures (`examples/minimal-sandbox/`) with generic IDs (`sys_alpha`, `planet_01`, `op_01`) for all engine unit tests.
- Run automated checks (planned in `scripts/`) to scan for accidental third-party proper nouns, verbatim text fragments, or untracked binary assets.

## 4. MIT License Scope

The [MIT License](../LICENSE) applies solely to the original software, documentation, schemas, and original assets created by contributors to `starcell-engine`. It grants no rights to any third-party trademarks, copyrights, or separately distributed campaign packs.
