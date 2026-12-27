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

### D5 — Host 256-Bit `Xoshiro256**` PRNG & Keyed Cryptographic DRBG
- Phase 2 upgrades host simulation randomness from Phase 1's `xoshiro128ss-v1` to **domain-split 256-bit `Xoshiro256**`** (seeded via `SplitMix64`) for local play and headless Arena runs across independent named domains (`setup`, `action_deck`, `galactic_deck`, `secrets`, `combat`, `detection`, `search`, `movement`).
- Future `RemoteGameHost` PvP matches use a **keyed cryptographic DRBG (`ChaCha20` / HMAC-DRBG)** behind the same host randomness provider contract so remote adversaries cannot predict future draws or rolls.
- Phase 1 `xoshiro128ss-v1` remains available for Phase 1 replay compatibility.

### D6 — Authoritative `Concede` Decision Contract
- A seat may submit an explicit host-level `Concede` command through `PlayerSession` / `SeatClient<R>` (protected by a second confirmation in UI).
- `Concede` transitions the match authoritatively to a terminal `GameOutcome` (`outcome !== null`, winner = opposing role, reason = `"concession"`), preserving the invariant that post-match hidden-state disclosure unlocks **only** after authoritative terminal confirmation plus receipt of a separately authorized disclosure payload.

### D7 — Narrow Web Worker Boundary Exemption (`engine/ui/worker/ai-worker.ts`)
- `scripts/check-boundaries.ts` retains strict transitive import isolation across `engine/ui/**` (forbidding `node:*` built-ins everywhere in `engine/ui/**`, including `engine/ui/app/main.tsx`, and forbidding authoritative host, `GameState`, host RNG, projection, scheduler, Node-loader, and internal `engine/rules/**` outside `queries/` and `legal/`).
- When Phase 3–4 introduces `engine/ui/worker/ai-worker.ts`, it receives a **narrow exemption for `engine/ai/**` imports ONLY**. Authoritative host, `GameState`, host RNG, projection, scheduler, Node-loader, and `node:*` built-ins remain strictly forbidden inside `engine/ui/worker/ai-worker.ts`.
- Any client-side player belief overlay (`engine/ui/view-model/public-belief-overlay.ts`) remains strictly outside `engine/ai/**`, consuming only `ObservedState` and viewer-local `ObservationEvent[]`.

### D8 — Normative Multi-Tier Specifications & Machine-Auditable Requirements Inventory
- `docs/OBSERVABILITY_MATRIX.md`, `docs/RULES_SPEC_T2.md`, `docs/RULES_SPEC_T3.md`, `docs/RULES_SPEC_VARIANTS.md`, and `docs/REQUIREMENTS_INVENTORY.json` serve as the sole normative specifications for Phase 2–4 implementation.
- `scripts/check-inventory.ts` is wired into `npm run check`, verifying schema validity, unique requirement IDs, exact counts (`39` Tier 1 + `27` Tier 2 + `18` Tier 3 = `84` `DecisionKind`s; `18` Tier 1 + `11` Tier 2/M2A + `5` Tier 3 = `34` pure queries; `19` typed variants; `22` errata/FAQ items), and 1:1 parity between the 39 Tier 1 kinds and `ALL_DECISION_KINDS`.

## Consequences

- **Positive:** Milestones 2A, 2B, 2C, Phase 3 AI, and Phase 4 Web UI can proceed in parallel against frozen, clean-room, backwards-compatible contracts with machine-verified governance gates.
- **Trade-off:** Supporting both `0.1.0` and `0.2.0` schemas adds minor loader branching until `v1.0.0`, but preserves 100% compatibility with existing Phase 1 packs and tests during the transition.
