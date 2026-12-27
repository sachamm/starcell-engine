# ADR 0003: Phase 1 Base Star System Vertical Slice

- **Date:** 2026-12-26
- **Status:** Accepted

## Context

Following [ADR 0002](0002-typescript-web-pvp-ready-stack.md), Phase 1 establishes the first complete, playable vertical slice of *Starcell Engine* at the **Base Star System** tier (`star_system`) before expanding to the Province (`province`) and Galactic (`galactic`) tiers in Phase 2.

To allow parallel implementation across schemas/loader, authoritative core/projection, rules domains, dual-side AI/soak testing, and the Web UI without architectural drift or hidden-information leaks, ten foundational decisions (`D1`–`D10`) are ratified here.

## Decisions (D1–D10)

1. **D1 — Phase 1 Vertical Slice Scope:** Pull baseline dual-side AI, compliance/soak arena, and playable Star System Web UI into Phase 1 so the Star System tier ships playable end-to-end (Solo vs. AI, playable from either side) before Province and Galactic expansion.
2. **D2 — Web UI Stack:** Use **Vite + Preact + `@preact/signals` + SVG orbital map + plain CSS** (Node `>=22.12.0`). Keep zero UI or framework lock-in inside `engine/core`, `engine/rules`, `engine/ai`, and browser-safe `engine/loader` validation.
3. **D3 — Enforced DOM & Node Isolation:** Enforce `"lib": ["ES2023"]` and `"types": []` in `tsconfig.sim.json` across `engine/core`, `engine/rules`, `engine/ai`, `engine/loader/validate*`, and `engine/ui/view-model`. Split `engine/loader` into browser-safe validation and Node filesystem I/O, and expose browser-safe package subpath exports (`./core/client`, `./rules/legal`, `./rules/queries`, `./ai`, `./loader/validate`) that exclude authoritative host and PRNG internals from UI-facing entry points.
4. **D4 — Deterministic 128-Bit PRNG Protocol (`xoshiro128ss-v1`):** Upgrade `engine/core/rng.ts` to versioned `xoshiro128ss-v1` with canonical 32-hex-char 128-bit seed parsing, unsigned 32-bit little-endian word ordering, SplitMix64 expansion into fixed independent named streams (`setup`, `dice`, `deck`), all-zero state rejection/fallback, rejection-sampled `nextInt`, canonical top-down Fisher-Yates `shuffle`, and per-stream raw 32-bit output draw counters. *Trust model:* `xoshiro128ss-v1` guarantees deterministic simulation and replay, not cryptographic prediction resistance; host-side secure randomness for future adversarial remote PvP remains isolated behind a separate provider contract.
5. **D5 — Two-Scope Role Optimistic Concurrency:** Define `ViewVersion<R>` and `DecisionSubmission<R>`. Authoritative `GameState.revision` increments strictly by `+1` per committed command for replay only and is never exposed to clients. Per-role `viewRevisions[role]` increments by `+1` if and only if that role's canonical projection (including legal context, visible prompts, event cursors, and undo status, excluding `revision`) changes.
6. **D6 — Unified Bound-Seat Client Model (No Hotseat):** Hotseat pass-and-play is explicitly out of scope. Every human player (Solo vs. AI or future Remote PvP) and every AI agent interacts exclusively through a single bound `SeatClient<R>` viewing only its own `ObservedState`. Simultaneous choices (such as military combat loss allocation) use a private simultaneous `DecisionWindow` on both seats against frozen inputs rather than shared-screen curtains or public views.
7. **D7 — Undetected Operative & Possession Visibility:** `RulesetConfig.visibility.undetectedOperativeVisibility` defaults to `"public_untargetable"` and `missionAssignmentsVisible` defaults to `true` (compile-enforced in Phase 1). `possessionCountsVisible` defaults to `false` (`true` optional); prompt existence, timing, DOM, ARIA tree, and AI playback beats never depend on undeclared item existence, count, identity, or applicability.
8. **D8 — Possessions Manifest Path:** Add optional `paths.possessions` to `schemas/campaign-manifest.schema.json` (backwards-compatible on `schemaVersion: "0.1.0"`).
9. **D9 — Unified Legal Action & Shared-Formula Previews:** Unify UI drafts and AI enumeration under `IntentKernel` (`legalFor`, `validateIntent`) returning `LegalActionSet`. All 18 `preview*` / `explain*` queries share the exact same pure `build*Profile()` functions injected through the rules composition root.
10. **D10 — Dependency License Policy & Accessibility Verification:** Retain strict permissive dependency licensing (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, and `ISC`) verified automatically against `package-lock.json` via `scripts/check-licenses.ts`. Strictly ban copyleft licenses (`MPL-2.0`, `LGPL`, `GPL`, `AGPL`) and `axe-core`. Enforce explicit Playwright ARIA, focus, contrast, keyboard, zoom, forced-colors, and grayscale screenshot assertions per UI slice plus a manual screen-reader pass at release.

## Consequences

- **Positive:** Every Phase 1 workstream (`WS-1` through `WS-5`) compiles against frozen, dependency-neutral contracts with strict import-boundary enforcement, zero hotseat complexity, and deterministic replay across Node and browser runtimes.
- **Trade-off:** Pulling dual-side AI, soak testing, and the playable Web UI into Phase 1 widens the initial milestone, but guarantees that every Star System rule and fog-of-war invariant is validated end-to-end before Province and Galactic rules are layered on top.
