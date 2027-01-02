# ADR 0004: Phase 2 Schema `0.2.0`, `PlayerAgentV2`, Generic Forward Model, and Multi-Tier Governance

- **Date:** 2026-12-27
- **Status:** Accepted
- **Amends:** [ADR 0002](0002-typescript-web-pvp-ready-stack.md) (authoritative `GameHost` boundary & PRNG), [ADR 0003](0003-phase1-star-system-vertical-slice.md) (Phase 1 vertical slice boundary & schema contracts)

## Context

Phase 1 delivered a complete, deterministic, fog-of-war-enforced **Base Star System** (`star_system`) vertical slice under `schemaVersion: "0.1.0"`, `SeatClient<R>`, `xoshiro128ss-v1`, 39 `DecisionKind`s, and 18 pure preview/explanation queries.

Expanding *Starcell Engine* into **Milestone 2A (Province + `relocatable_extension` Hidden HQ)**, **Milestone 2B (Galactic 4-Player-Turn Cycle + `fixed_baseline` Hidden HQ)**, **Milestone 2C (19 Typed Variants)**, **Phase 3 (Dual-Side Opponent AI & Arena)**, and **Phase 4 (Full Multi-Tier Web UI + Web Worker AI)** requires ratifying eight foundational architecture decisions before tier implementation begins, while maintaining 100% backwards compatibility with existing `0.1.0` campaign packs.

## Decisions

### D1 — Backwards-Compatible Campaign Schema `0.2.0` & Theme Tokens Contract
- `schemas/campaign-manifest.schema.json` and `engine/loader/**` accept **both** `schemaVersion: "0.1.0"` and `schemaVersion: "0.2.0"`.
- `0.1.0` packs remain 100% valid with optional `paths.possessions` (defaulting to an empty catalog when omitted).
- `0.2.0` extends domain schemas (`galaxy`, `factions`, `characters`, `units`, `missions`, `events`, `scenarios`, `possessions`) additively with optional Province and Galactic fields (`provinces`, `provincePolygons`, `spaceRoutes`, `hqMode`, `hqConcealmentModifier`, `hqRelocationCooldownPlayerTurns`, `hqForbidden`, `populationHomeworlds`, `sovereigns`, `planetarySecrets`, `galacticEvents`, `strategicAssignments`, `atrocityCapabilities`, `assetRefs`, and the closed `VictoryConditionAST` with required `scoringRole: Role` and optional `planetClassWeights`).
- `schemas/theme-tokens.schema.json` defines a strict `--sc-*` custom-property allowlist requiring `^#[0-9A-Fa-f]{6}$` hex-only values, forbidding retired `#D64045` and any CSS injection (`url()`, expressions, arbitrary properties).

### D2 — Seat-Bound `PlayerSession`, `ObservationEvent` Stream & `ObservationBatch`
- Amending ADR 0002's caller-supplied `role`/`expectedRevision` boundary: every client and AI seat interacts exclusively through a host-issued, seat-bound `PlayerSession` (extending Phase 1 `SeatClient<R>`).
- Authoritative `GameState` retains internal monotonic command revisions strictly for audit and replay, while **explicitly omitting global `revision` and global `actionCount` from `ObservedState` and all wire responses**.
- Every authoritative transition projects per role into a gap-free, strictly monotonic `ObservationEvent` stream (`seq: 0, 1, 2, ...`, optional `causeSeq` present **only** if the causal event was visible to that viewer) delivered in `ObservationBatch { fromSeq, toSeq, events, snapshot }`.
- **Fold Invariant:** `foldObservations(events[0..n])` equals `snapshot` on all observable fields.
- Wire decision requests (`WireDecisionRequest`) carry `{ promptOrdinal, decisionToken, kind, deadlinePhase }`. The opaque `decisionToken` travels strictly on the owning seat's decision transport, worker request, and submission path — never to the peer seat, DOM, ARIA, URLs, viewer storage, logs, AI reasoning, or RNG derivation. Simultaneous commitment barriers never leak via `STALE_REVISION` probing.

### D3 — `PlayerAgentV2`, `adaptV1Agent` & Isolated Opaque `AgentRng`
- Phase 2–3 introduces `PlayerAgentV2` (`contractVersion: 2`) with `init(publicRules, roleSetup, profile)`, `observe(batch, ctx)` (invoked on-turn and off-turn), `decide(request, ctx) => Promise<DecisionResult>`, `snapshot()`, and `restore(snapshot, tail, tailDecisions, ctx)`.
- Existing Phase 1 V1 agents (`RandomLegalAgent`, `StarSystemHeuristicAgent`) remain supported without breaking changes via `adaptV1Agent`.
- Agents consume randomness exclusively through an opaque host-issued `AgentRng { nextU32(); nextFloat(); fork(label); }` seeded from an independent `agentSeed` (never derived from `matchSeed`) and formally split into two keyed domains:
  - **Observation/Belief Domain:** `H(agentSeed, "belief", eventSeq, sampleIndex)` — forked per individual event `seq`, guaranteeing batch-partition invariance.
  - **Decision Domain:** `H(agentSeed, "decide", roleObsSeq, promptOrdinal, sampleIndex)` — never consuming `decisionToken` or global revision.
- Deterministic evaluation and Arena runs budget strictly by `WorkBudget` (`maxBeliefParticles`, `maxSearchWorlds`, `maxSearchNodes`, `maxRollouts`, `maxSimSteps`, `beamWidth`), never wall-clock timers. Replays apply recorded actions and never re-run AI.

### D4 — Decoupled Generic Forward Model (`RulesState`, `SimState`, `ChanceSource`, `determinize()`)
- Simulation transitions expose a generic branded forward-model step function:
  ```ts
  export type SimState = Brand<RulesState, "determinized">;
  export interface ChanceSource {
    resolve<T>(node: ChanceNode<T>): T;
  }
  export function step<S extends RulesState>(
    state: S,
    action: ActionPayload,
    chance: ChanceSource,
  ): StepResult<S>;
  export function determinize(
    obs: ObservedState,
    rules: PublicRules,
    particle: BeliefParticle,
    rng: AgentRng,
  ): SimState;
  ```
- `RulesState` excludes host RNG and authoritative action logs; `SimState` is structurally unassignable from authoritative `GameState`.
- **Projection Consistency Invariant:** `projectStateForSide(determinize(obs, rules, particle, rng), role)` deep-equals `obs` on all observable fields for every sampled belief particle.

### D5 — Host 256-Bit `Xoshiro256**` PRNG, Exact 9-Domain Registry & Keyed Cryptographic DRBG *(Amended 2027-01-01)*
- Phase 2 upgrades host simulation randomness for Tier 2 Province from Phase 1's `xoshiro128ss-v1` to **domain-split 256-bit `Xoshiro256**`** (`xoshiro256ss-v2`, `initializationVersion: 3`, canonical 64-hex-char seed, expanded via `SplitMix64`) for local play and headless Arena runs.
- **Frozen 9-Domain Registry (`RNG_V2_DOMAINS`, indices `0..8`):** Extend the 8 base domains by appending `hq` at index `8` in exact canonical order:
  `0: setup`, `1: action_deck`, `2: galactic_deck`, `3: secrets`, `4: combat`, `5: detection`, `6: search`, `7: movement`, `8: hq`.
  Streams `0..7` remain bit-identical to `initializationVersion: 2`.
- **Persisted HQ Sub-Counters (`hqSubCounters`):** Inside domain `8` (`hq`), `SeededRngV2State` (when `initializationVersion === 3`) persists `{ readonly courier: number; readonly sweep: number; readonly exclusions: number }`, hashed by `computeStateHashV3`, snapshotted/restored atomically across undo/rewind/`scv3:`, and summed into total-draw telemetry. Each substream (`hq:courier`, `hq:sweep`, `hq:exclusions`) derives rolls via a pure `SplitMix64` counter PRF keyed by `(canonicalSeed, domainIndex=8, subStreamTag, counter++)` (without stepping `xoshiro256**` on domain `8`), guaranteeing that silent covert courier legs and automatic exclusion draws never shift subsequent `hq.sweep` dice.
- **Tier-to-Algorithm Mapping:** Tier 1 (`star_system`) and Tier 3 (`galactic`, until Phase 3 migration) remain on `xoshiro128ss-v1` with 32-hex seeds for replay compatibility; Tier 2 (`province`) uses `xoshiro256ss-v2` (`initializationVersion: 3`) with 64-hex seeds.
- Future `RemoteGameHost` PvP matches use a **keyed cryptographic DRBG (`ChaCha20` / HMAC-DRBG)** behind the same host randomness provider contract so remote adversaries cannot predict future draws or rolls.

### D6 — Authoritative `Concede` Decision Contract
- A seat may submit an explicit host-level `Concede` command through `PlayerSession` / `SeatClient<R>` (protected by a second confirmation in UI).
- `Concede` transitions the match authoritatively to a terminal `GameOutcome` (`outcome !== null`, winner = opposing role, reason = `"concession"`), preserving the invariant that post-match hidden-state disclosure unlocks **only** after authoritative terminal confirmation plus receipt of a separately authorized disclosure payload.

### D7 — Mutually Exclusive Worker / AI / UI Boundary Policy & Single-Source Layering *(Amended 2027-01-01)*
- `scripts/check-boundaries.ts` preserves the `isSimIsolatedFile` (`engine/ui/view-model -> engine/ui/app`) isolation guard (backed by a dedicated negative fixture) and enforces **mutually exclusive 3-way routing**:
  1. **Worker Roots (`engine/ai/worker-entry.ts` and `engine/ui/worker/**`):** Routed strictly to `isForbiddenForWorker(targetRel)` (evaluated **before** both AI and UI checks so ordinary UI rules never reject authorized worker imports). Workers may import `engine/ai/**`, `engine/rules/{queries,forward-model,legal,tables}/**`, and `engine/rules/policies/index.ts`, while strictly forbidding UI packages (`isUiPackageSpecifier`, direct and transitive), `node:*` built-ins, authoritative host, `GameState`, host RNG / `rng-adapter`, projection, scheduler, and Node-loader.
  2. **Remaining `engine/ai/**`:** Routed to `isForbiddenForAi(targetRel)`, permitting both `engine/rules/tables/**` and `engine/rules/legal/**` (with `classifyReorganizePayload` in `engine/rules/legal/`, never `tables/`) alongside `queries/**` and `forward-model/**`, while preserving all host/RNG/DOM/Node bans.
  3. **Remaining `engine/ui/**`:** Routed to `isForbiddenForUi(targetRel)`, strictly restricted to **`engine/rules/queries/**` and `engine/rules/legal/**` ONLY** (forbidding `node:*` built-ins everywhere in `engine/ui/**`, forbidding `engine/rules/tables/**`, `engine/ai/**`, authoritative host, `GameState`, host RNG, projection, scheduler, and Node-loader, and explicitly denying imports of `engine/ui/worker/**` outside `engine/ui/app/main.tsx`, verified by positive production-worker and negative `?…` / `virtual:*` fixtures).
- **Single-Source Layering Rule (Zero Upward or Transitive Leakage):**
  - Canonical pure table data (`hyperjump`, `pdb-space`, `squad`, `detection`, `search`, `military-crt`) lives in `engine/rules/queries/tables/` (with `engine/rules/tables/**` re-exporting from `engine/rules/queries/tables/`, never the reverse) so UI previews never reach `engine/rules/tables/**` transitively.
  - Canonical HQ concealment/cooldown constants (`DEFAULT_HQ_CONCEALMENT_MODIFIER`, `HQ_RELOCATION_COST_BY_TIER`, `HQ_COOLDOWN_DEFAULTS_BY_TIER`), `HqTier`, `getHqRelocationCost`, and `getHqCooldownConfig(tier, config)` live in `engine/rules/queries/hq-config.ts` (importing only `RulesetConfig` type, re-exported from `engine/rules/hq/` for host compatibility).
  - Pure character/substitute resolvers (`resolveCharacterDef`, `resolveCharacterDefById`), unit-template tier materialization (`resolveEffectiveUnitTemplate`), loyalty helpers (`clampLoyalty`, `isLoyaltyLocked`, `oppositeRole`, `shiftLoyaltyValue`), observer-safe condition evaluation (`evaluateObservedCondition`), and authored trait evaluation (`evaluateOperativeTraits`) live in `engine/core/` (`character-resolve.ts`, `unit-resolve.ts`, `loyalty.ts`, `observed-conditions.ts`, `trait-resolve.ts`) and are re-exported from `engine/rules/queries/**` so `engine/core/` never imports upward from `engine/rules/`.
- Any client-side player belief overlay (`engine/ui/view-model/public-belief-overlay.ts`) remains strictly outside `engine/ai/**`, consuming only `ObservedState` and viewer-local `ObservationEvent[]`.

### D8 — Normative Multi-Tier Specifications & Machine-Auditable Requirements Inventory
- `docs/OBSERVABILITY_MATRIX.md`, `docs/RULES_SPEC_T2.md`, `docs/RULES_SPEC_T3.md`, `docs/RULES_SPEC_VARIANTS.md`, and `docs/REQUIREMENTS_INVENTORY.json` serve as the sole normative specifications for Phase 2–4 implementation.
- `scripts/check-inventory.ts` is wired into `npm run check`, verifying schema validity, unique requirement IDs, exact counts (`39` Tier 1 + `27` Tier 2 + `18` Tier 3 = `84` `DecisionKind`s; `18` Tier 1 + `11` Tier 2/M2A + `5` Tier 3 = `34` pure queries; `19` typed variants; `22` errata/FAQ items), and 1:1 parity between the 39 Tier 1 kinds and `ALL_DECISION_KINDS`.

## Consequences

- **Positive:** Milestones 2A, 2B, 2C, Phase 3 AI, and Phase 4 Web UI can proceed in parallel against frozen, clean-room, backwards-compatible contracts with machine-verified governance gates.
- **Trade-off:** Supporting both `0.1.0` and `0.2.0` schemas adds minor loader branching until `v1.0.0`, but preserves 100% compatibility with existing Phase 1 packs and tests during the transition.
