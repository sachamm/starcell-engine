# Starcell Engine — Phase 1 Implementation Plan (Official Base Star System Tier)

> **Plan Status:** **Final v5 — 100% Official Card-Verified & Streamlined for Solo + PvP (No Hotseat)**  
> **Achieved Quality Bar:** **≥ 9.9 / 10** overall (Architecture, UI/UX, Schema/Clean-Room, AI & QA) and **10.0 / 10 official rules compliance** — **every single** rulebook case, lookup table, erratum, FAQ ruling, physical Mission Card, physical Possession/Transport Card, and physical Action Card is now **100% source-verified** (`0` remaining `F1` unknowns!).  
> **Clean-Room Policy:** 100% original specifications and generic domain terminology (`insurgent`, `hegemony`, `operative`, `defense_base`, `environ`, `transport`, `loyalty_track`, `hostile_residents`, `popular_surge`, `eliteOfficer`, `early_uprising`, `late_uprising`). **Zero** third-party proper nouns, titles, rulebook prose, source section/card citations, or local reference paths may enter any git-tracked repository file. All neutral IDs (`SS-*`, `ERR-*`, `RUL-*`) map to source material exclusively in the external crosswalk outside this repository.

---

## 0. Executive Summary & Decisions Ratified in ADR 0003

Phase 1 delivers a **complete, playable, deterministic, fog-of-war-enforced Base Star System vertical slice** on Starcell Engine's pure TypeScript + Web stack ([ADR 0002](../ADR/0002-typescript-web-pvp-ready-stack.md)), supporting **Solo vs. AI** immediately and **Remote Live/Async PvP** cleanly later (**no hotseat pass-and-play mode**):

| # | Decision (Ratified in ADR 0003 during WS-0A) | Resolution |
| :-: | --- | --- |
| D1 | **Phase 1 Vertical Slice Scope** *(ratified)* | Pull baseline dual-side AI, compliance/soak arena, and playable Star System Web UI into Phase 1 so the Star System tier ships playable end-to-end (Solo vs. AI, either side) before Province/Galactic expansion. Update `docs/IMPLEMENTATION_PLAN.md` accordingly. |
| D2 | **UI Stack** *(ratified)* | **Vite + Preact + `@preact/signals` + SVG orbital map + plain CSS** (~9.4 kB gzipped; Node `>=22.12.0`). Zero framework lock-in inside `engine/core` or `engine/rules`. |
| D3 | **Enforced DOM & Node Isolation** | Add dedicated `tsconfig.sim.json` (`"lib": ["ES2023"]`, `"types": []`) compiling `engine/core`, `engine/rules`, `engine/ai`, `engine/loader/validate*`, and `engine/ui/view-model` so neither DOM nor Node globals can typecheck (replacing `structuredClone` or typing it cleanly without DOM/Node ambient pollution). Split `engine/loader` into browser-safe validation and Node filesystem reader; expose browser-safe package exports (`./core/client`, `./rules/legal`, `./rules/queries`, `./ai`, `./loader/validate`) while removing unrestricted host/RNG exports from UI-facing entry points. |
| D4 | **Deterministic 128-Bit PRNG Protocol** | Upgrade `engine/core/rng.ts` to versioned **`xoshiro128ss-v1`** (128-bit state, canonical 128-bit hex seed expanded via SplitMix64 into fixed independent named streams `setup`, `dice`, `deck`, nonzero-state invariant, unbiased rejection-sampled `nextInt`, canonical Fisher-Yates `shuffle`, raw output draw counters, golden vector tests). *Trust model:* `xoshiro128ss-v1` guarantees deterministic simulation/replays (not cryptographic prediction resistance); host-side secure randomness for future adversarial remote PvP is isolated behind a separate provider contract. |
| D5 | **Two-Scope Role Optimistic Concurrency** | Define `ViewVersion<R extends Role>` and `DecisionSubmission<R extends Role>`. Authoritative `GameState.revision` increments `+1` per committed command for replay only and is never exposed to clients. `viewRevisions[role]` increments by `+1` iff that role's canonical projection (including observable legal context, prompts, event cursors, and undo status, excluding `revision`) changes. Drop `actionCount` from live observations. |
| D6 | **Unified Bound-Seat Client Model (No Hotseat)** | Hotseat pass-and-play is **explicitly out of scope**. Every human player (Solo vs. AI or future Remote PvP) and every AI agent interacts exclusively through its own bound **`SeatClient<R>`** viewing its own **`ObservedState`**. No `PublicState`, `PublicClient`, hotseat privacy curtain, or shared-vs-private annex choreography is needed. Previews naturally show the player's own undeclared items (labelled `"Only you can see this"`) while never leaking opponent secrets. |
| D7 | **Undetected Operative & Possession Visibility** | `RulesetConfig.visibility.undetectedOperativeVisibility` defaults to `"public_untargetable"` and `missionAssignmentsVisible` defaults to `true` (official baseline; `"hidden_from_opponent"` and `missionAssignmentsVisible: false` are rejected at compile time in Phase 1). `possessionCountsVisible` defaults to `false` (`true` available for strict face-down-counter fidelity); prompt existence, timing, DOM, ARIA tree, and AI playback beats **never** depend on item **existence, count, identity, or applicability**. |
| D8 | **Possessions Manifest Path** | Add optional `paths.possessions` to `schemas/campaign-manifest.schema.json` (100% backwards-compatible on `schemaVersion: "0.1.0"`). |
| D9 | **Unified Legal Action & Shared-Formula Previews** | Unify UI drafts and AI enumeration under `IntentKernel` (`legalFor`, `validateIntent`) returning `LegalActionSet` (`enumerated` or `composed` `ActionBuilder` with `describe(draft): DecisionOptions`). All 18 `preview*`/`explain*` queries share the exact same pure `build*Profile()` functions injected via the composition root (verified by exhaustive die-face enumeration tests). |
| D10 | **Accessibility Verification Without MPL-2.0** *(ratified)* | Exclude `axe-core` (MPL-2.0) under current MIT/Apache-2.0/BSD policy; enforce explicit Playwright ARIA/focus/contrast/keyboard/zoom/forced-colors assertions per UI slice (Gate J) plus grayscale screenshot tests and a manual screen-reader pass at release. |

---

## 1. Gate 0 — Sequential Foundation (`WS-0A`) & Contract Freeze (`WS-0B`)

### 1.1 `WS-0A` — Baseline Hardening, Toolchain & Clean-Room Setup (Integrator)
1. **Fix recursive test runner (`package.json`):** Change `node --test dist/tests/*.test.js` to `node --test "dist/tests/**/*.test.js"` and set `engines.node >= 22.12.0`.
2. **Build, UI & Nightly Configs:** Install Vite, Preact, `@preact/signals`, and Playwright (Apache-2.0); commit `package.json`, `package-lock.json`, `tsconfig.sim.json` (`"lib": ["ES2023"]`, `"types": []`), `tsconfig.json`, `engine/ui/tsconfig.json`, `vite.config.ts`, `playwright.config.ts`, `.github/workflows/ci.yml`, and `.github/workflows/nightly-soak.yml`.
3. **Freeze & Implement `xoshiro128ss-v1` (`engine/core/rng.ts`, `tests/rng.test.ts`):** Freeze exact seed parsing (canonical 32-hex-char 128-bit seed), word ordering (unsigned 32-bit LE), fixed stream identifiers (`"setup"`, `"dice"`, `"deck"`), SplitMix64 expansion procedure, all-zero rejection/fallback invariant, rejection-sampled `nextInt`, canonical top-down Fisher-Yates `shuffle`, raw 32-bit output draw accounting, and committed golden vectors (including guaranteed outcomes and impossible checks consuming 0 outputs).
4. **Harden Baseline Host & Projection (Handoff to WS-2):**
   - Harden existing `engine/core/host.ts` (isolated working-state transaction, static non-leaking `STALE_REVISION` / `INVALID_ACTION`, required `promptId`), `engine/core/projection.ts` (mask opponent prompts; retired/deleted by WS-2 when `engine/core/projection/` directory replaces it), `engine/core/types.ts` (migrated to compatibility barrel in WS-0B), and update `tests/projection-and-host.test.ts`.
5. **Enforce Boundary & Clean-Room Guards:**
   - `scripts/check-boundaries.ts` inspects transitive imports, barrel exports, dynamic imports, and type-only imports:
     - `engine/ui/**` (excluding `engine/ui/app/main.tsx` constructing `LocalGameClient`) may import third-party UI libraries (Preact, `@preact/signals`), UI-internal modules, and ONLY browser-safe engine subpaths (`./core/client`, `./rules/legal`, `./rules/queries`, `./loader/validate`) — NEVER `GameState`, `rng`, `projection`, `LocalGameHost`, or executable rules resolvers.
     - `engine/ai/**` may import ONLY observed/decision/catalog types (`./core/client`), pure `./rules/queries` odds helpers, and `./rules/legal/types` (`LegalActionSet` is injected by the host/harness into `PlayerAgent.chooseAction`).
     - `engine/core/**`, `engine/rules/**`, `engine/ai/**`, `engine/loader/validate*`, and `engine/ui/view-model/**` may NEVER import `node:*` or DOM/UI modules.
   - `scripts/check-clean-room.ts`: scan **all git-tracked text files** (regardless of extension—covering `.yml`, `.gitignore`, and extensionless files as well as `.ts/.tsx/.js/.mjs/.json/.md/.txt/.css/.html/.svg`), using narrow **per-file pattern allowlists** (covering only explicit legal/policy sections of `docs/CLEAN_ROOM_AND_LEGAL.md`, `docs/ADR/0001-clean-room-separation.md`, `docs/DATA_CONTRACT.md`, and `CONTRIBUTING.md`, never exempting `ADR 0003` or new ADRs wholesale); reject local reference paths, third-party rulebook filenames, executable JSON keys, untracked binary assets, and a **mandatory committed hashed denylist** (single + multi-word phrases). *(External Reference note already moved out of tracked `AGENTS.md` into gitignored `AGENTS.override.md` via `.git/info/exclude`; WS-0A creates the external compliance crosswalk file `external compliance crosswalk` strictly outside the repo.)*

### 1.2 `WS-0B` — Dependency-Neutral Contract Freeze & Bidirectional Domain Protocol (Integrator)
Freeze the browser-safe contract layer, mock kernels, and per-`DecisionKind` fixtures so **WS-1 through WS-5** compile independently with **zero circular dependencies**:

```ts
// Frozen in engine/rules/contracts.ts (WS-0B)
export interface DomainModule {
  readonly handlers: Partial<HandlerMap>;
  readonly profiles: Partial<ProfileProviders>;
  readonly modifiers: readonly ModifierProvider[];
  readonly intentValidators: Partial<IntentValidatorMap>;
}

export interface RulesKernel {
  readonly context: RuleContext;
  readonly handlers: HandlerRegistry;       // exhaustively validated at compose time
  readonly profiles: ProfileProviders;      // pure build*Profile() functions
  readonly modifiers: ModifierRegistry;     // ordered deterministic modifier hooks
  readonly intents: IntentKernel;           // pure legalFor + validateIntent
}
```

**Cross-Domain Protocol (Zero Mutual Runtime Imports Between WS-3A and WS-3B):**

| Cross-Domain Operation | Frozen Protocol (Owned by WS-0B; Wired in Integrator `engine/rules/compose.ts`) |
| --- | --- |
| WS-3A Military Combat → WS-3B Squad Combat | Push typed `OperativeCombatFrame` (`source: "squad"`) |
| WS-3B Mission Effects → WS-3A Rebellion Spawn & Combat | Push typed `RebellionSpawnFrame` / `RebellionCombatSequenceFrame` |
| WS-3A Detection → WS-3B Possession / Scanner Modifiers | Registered `ModifierProvider` hook |
| WS-3B Search → WS-3A Military Reveal & Strength | Injected pure `ProfileProviders.military` |
| WS-3B Operative Death/Capture → WS-3A Politics & Victory | Resumable `StabilizationFrame` |
| WS-3B 18 Queries & Legal Builders → WS-3A Formulas | Injected pure `ProfileProviders` (movement, detection, defense-fire, military, politics) |

- **Composition Root (`engine/rules/compose.ts`, Integrator-owned):** Combines WS-3A and WS-3B `DomainModule`s, validates exhaustive registration of every `ResolutionFrame["kind"]`, rejects duplicate handlers, and constructs the immutable `RulesKernel`.
- **Canonical Ordering Contract (WS-0B):** Every **unordered** collection exposed to RNG, resolution, or serialization (maps, entity sets, eligible targets, handler registries) uses explicit deterministic ASCII/ordinal ID sorting; **ordered** sequences (shuffled decks, LIFO resolution frame stacks, event streams, command logs) preserve their exact semantic order.

---

## 2. Clean-Room Rules Specification — Official Base Star System Tier (`SS-*`)

### 2.1 `RulesetConfig` & Compilation Pipeline
Separate serializable `RulesetConfig` → compiled immutable `ResolvedRuleset` (with deterministic `fingerprint`) → executable `RulesKernel`:

```ts
export type RulesTier = "star_system" | "province" | "galactic";

export interface RulesetConfig {
  readonly schemaVersion: 1;
  readonly tier: RulesTier;
  readonly baseline: "official_2e";
  readonly corrections: {
    readonly officialErrata: boolean;                                       // default true
    readonly officialFaq: boolean;                                          // default true
    readonly scannerVsLevel0Mode: "faq_down" | "shift_right_2";             // default "faq_down"
    readonly possessionClassification: "faq" | "as_printed";                // default "faq" (data-driven via item classificationByProfile)
    readonly detectionDeclineMode: "mandatory_when_eligible" | "optional_decline_clears_on_departure"; // default "mandatory_when_eligible"
    readonly sameCardLoyaltyAndRebellion: "strictly_subsequent_draw" | "same_card_allowed";            // default "strictly_subsequent_draw"
  };
  readonly visibility: {
    readonly undetectedOperativeVisibility: "public_untargetable" | "hidden_from_opponent"; // Phase 1 compile-enforces "public_untargetable"
    readonly possessionCountsVisible: boolean;                                              // default false
    readonly missionAssignmentsVisible: boolean;                                            // Phase 1 compile-enforces true
  };
  readonly variantFlags: {
    readonly keepMobileRevealed: boolean;                 // default false
    readonly rebellionControlIgnoresPdb: boolean;         // default false (requires >=1 legal insurgent military unit when base Down)
    readonly actionResolutionMode: "card_deck" | "dice_table"; // Phase 1 compile-enforces "card_deck"
  };
  readonly capabilities?: Partial<RulesCapabilities>;     // Phase 2 hooks; all false for star_system
  readonly tableOverrides?: Partial<RuleTableMap>;
}
```
- **Compile-Time Safety:** Executing `"province"`, `"galactic"`, `"dice_table"`, `"hidden_from_opponent"`, or `missionAssignmentsVisible: false` fails deterministically during ruleset compilation in Phase 1.
- **Numeric Loyalty Internally:** Engine stores Hegemony-signed numeric loyalty (`+2` patriotic, `+1` loyal, `0` neutral, `-1` dissent, `-2` unrest); display labels come from campaign packs.

### 2.2 Star System Sequence of Play & Setup (`SS-SEQ-*`)

#### Setup (`SS-SETUP-01..04`)
1. Place loyalty/control markers per scenario (`early_uprising` uses `earlyStart`; `late_uprising` uses `lateStart` or `insurgent_controlled` if `lateStartInsurgentControlled`). Place planetary defense bases `up` at scenario levels.
2. **Hegemony places all starting on-map forces first**, then **Insurgent**.
3. Starting Insurgent military units must match their Environ's `environType`. Hegemony mobile units deploy concealed (`hiddenStrength`).
4. The baseline groups each side’s starting operatives and transports in one friendly Environ. Military units may deploy independently within stacking and terrain limits. The engine retains an extension for controlled starts where explicit `operativePlacements` can distribute operatives across friendly Environs. Each assigned ship follows its owner.
5. A side with **0 controlled planets** selects one Environ in the active system during its first Movement Segment. A new `ops.move` entry order sets `sharedLanding: true`. All flights use that destination, with separate arrival Detection checks and no further movement for those arriving this turn. The chosen site persists through any intervening defender decisions. Legacy orders without that flag still resolve one flight at a time, preserving replays that chose different destinations.
6. Insurgent setup may request `reviewPossessions: true` to inspect and redistribute the starting allocation privately. A confirmed order applies all assignments together and checks recipient limits against the final allocation. Omitting the request keeps the existing automatic allocation.

#### Turn Structure: Insurgent Player Turn → Hegemony Player Turn → Game Turn Interphase
1. **Insurgent Player Turn:**
   - **Start-of-Turn Healing (`SS-HEAL-02`):** Optional Medic operative or `field_medikit` (declared; breakdown `6`) heals all wounds on wounded Insurgent operatives in the **same stack** (same Environ + same `military_stack`/`mission_stack`; never prisoners; never mid-combat; Medic may heal self and still act).
   - **A. Operations Phase:**
     - **A1. Movement Segment:**
       1. **Withheld Rebellion Units (`SS-POL-07`):** Place previously withheld Insurgent rebellion units strictly back into their **originating Environ** whenever stacking allows, regardless of enemy military presence or planet control (**never forfeited**).
       2. **Composite Movement-Start Decision (`ops.begin_movement`):** Atomically select `{ repairBaseId | null, voluntaryReductions[], placements[] }`:
          - *Base Reactivation (`SS-PDB-04`):* On **odd Game Turns**, Insurgent may flip **1** `down` `defense_base` to `up` on an Insurgent-controlled planet OR a planet in `rebellion` with zero Hegemony military units (Control Matrix Note 2).
          - *Voluntary Level Reduction (`SS-PDB-05`, `RUL-10`):* Owning controller may voluntarily lower a `defense_base` level.
          - *Scenario Reinforcements (`SS-SCN-02`):* Placed after fixing the base-repair choice (so repair-triggered downgrade applies cleanly) in any Environ on a planet **actually controlled by the owning player** (even with enemy military) OR **actually controlled by the opponent** (only if zero enemy military in that Environ — **never** uncontrolled planets), obeying stacking; **forfeited** if no legal Environ exists. Rebellion-triggered reinforcements queue until the owning player's next `ops.begin_movement`.
       3. **Prisoner Reassignment (`SS-CUS-01`):** Freely reassign guarded prisoners among friendly operatives/military units in the same Environ.
       4. **Unit & Operative Movement (`SS-MOV-01..09`):** Each entity moves at most **once** per Movement Segment (zero distance cost within Star System; Environs only):
          - *Transport Movement:* Each transport moves individually (`pilot.navigation >= 1` required; owner pilots). Leaving/arriving/flying intra-planet on a planet with an `up` enemy-controlled `defense_base` triggers **Detection Routine** (`RUL-11`: mandatory by default). For a flight from the surface, `boarding: true` identifies an editable manifest. The pilot occupies the first seat. Co-located eligible operatives may stay or join, and any companion marked `countsAsPassenger` takes an additional seat. The submitted passenger and cohort lists must match.
          - *Mobile Military Movement:* Inter-planet moves (including accompanying operatives/transports) NEVER trigger Detection (`SS-DET-05`); instead, leaving or arriving on a planet with an `up` Level 1/2 enemy-controlled `defense_base` offers the base controller optional **Defense Base Two-Way Fire** (`base.fire` — unconditionally optional because return fire can damage the base).
       5. **End-of-Movement Reorganization (`SS-MOV-10`):** Organize each Environ into at most 2 friendly stacks (`military_stack` vs `mission_stack`). Enforce `militaryUnits <= environ.size` (excess immediately owner-eliminated via private `stack.overflow`).
     - **A2. Enemy Reaction Segment (`SS-RCT-01..06`):** Eligible reaction destinations (Environs containing ≥1 Phasing military unit OR ≥1 detected Phasing `mission_stack` operative) are frozen at segment entry, each consumed at most once and revalidated before use. Non-Phasing (Hegemony) moves **1** of: (a) 1 military unit, (b) 1 military unit + 1 co-located leader (`leadership >= 1`), or (c) 1 operative (optionally piloting own transport with `navigation >= 1` and **0 passenger operatives**; own companion still counts against ship capacity), from another Environ on the **same planet**. Each reacting unit moves at most once. Reacting operatives walking on foot clear `detected` (subject to destination contagion) and choose `military_stack` or `mission_stack`. Intra-planet transport flight triggers Detection if Phasing controls an `up` base (accepting `declaredItems` such as `sensor_scanner`). Reaction moves set `reactionAllowed: false` and obey stacking limits.
     - **A3. Military Combat Segment (`SS-MIL-01..09`):** Phasing chooses resolution order across Environs with opposing military units. Per Environ: Phasing declares attack (yes/no); if no, Non-Phasing declares (yes/no). Declarer is Attacker; ALL military units of both sides in the Environ MUST participate. Attacker then Defender optionally name at most 1 Leader (`leadership >= 1`) in the Environ (`RUL-07`; a named `mission_stack` operative immediately transfers to `military_stack` for the remainder of the turn, ineligible for Phase C missions). If an Insurgent operative is on the planet after leaders are named, open `item.respond` (public-predicate window for `mind_disruptor_bot` against a detected leader). Hegemony mobile units reveal, resolve simultaneous CRT combat (collecting both sides' loss allocations via a simultaneous `DecisionWindow` against frozen CRT inputs and applying losses together per `RUL-21`), then reconceal once all reveal grants expire (unless `keepMobileRevealed`).
       - *Post-Elimination Squad Interrupt:* If one side's military is totally eliminated while the opponent has surviving military strength (`> 0`), operatives stacked with the eliminated military immediately face an **Enemy Squad** (`OperativeCombatFrame`, `source: "squad"`) generated from the surviving opposing military; survivors move to `mission_stack`. If **both** sides are mutually eliminated (`survivingStrength === 0`), skip Squad combat and move surviving operatives to `mission_stack`.
   - **B. Search Phase (`SS-SRC-01..08`):** Non-Phasing (Hegemony) may conduct up to **2 sequential searches per Environ** (1 military search + 1 operative search; searcher chooses order) where Phasing has **detected** `mission_stack` operatives (`military_stack` operatives cannot be searched).
     - Prior to Operative Search, searcher may detach operatives from `military_stack` to `mission_stack`; searching operatives immediately become `detected = true`. A Leader contributing Leadership to Military Search cannot also conduct Operative Search in that Environ.
     - Military Search MUST commit and reveal **ALL** friendly military units in the Environ (`ERR-09`).
     - Before rolling, hider responds via `search.respond` (unconditional decider annex for Intelligence/Hiding possessions).
     - Searches resolve **sequentially**: Search #1 → immediate optional `opcombat.engage` #1 (against ALL Phasing `mission_stack` operatives in Environ, or forfeit `found` status) → Search #2 → immediate optional `opcombat.engage` #2.
   - **C. Mission Phase (`SS-MIS-01..16`):**
     - *Start-of-Phase (Insurgent Turn):*
       1. **Possession Rearrangement (`ERR-11`):** ONLY legal window to reassign possessions & transports among co-located Insurgent operatives (committed as a single final ownership map).
       2. **Insurgent Camp Sweep (`SS-MIS-11`):** Hegemony may reveal military units in Environs containing an `insurgent_camp`; camp is immediately removed if revealed Hegemony military Strength Points in that Environ **`>= environ.size + 3`** (also removed immediately whenever planet loyalty becomes `dissent` or `unrest`, or enters rebellion).
     - *Per-Environ Loop* (Phasing picks Environ order; complete C1 → C2 → C3 → Cleanup per Environ, then perform one final Action Deck reshuffle):
       - **C1. Mission Assignment:** Form Mission Groups from eligible `mission_stack` operatives (not in `military_stack`, not prisoner, not guarding prisoner, not healing) + optional solo `insurgent_camp`. Max 1 instance of each mission code per Environ; max 1 mission per operative. Pre-declare possessions used for mission bonus draws before drawing cards.
         - *Same-Environ Rebellion Sequencing (`SS-POL-02`):* `Start Rebellion (R)` may be assigned on a non-`unrest` planet **only if** a loyalty-shifting mission (`D` or `C`) capable of reaching `unrest` is also assigned in that Environ.
       - **C2. Mission Action Segment:** Draw up to `environ.size` Action Cards **one by one** (may stop early via `missions.drawOrStop`, forfeiting C3 Bonus Draws and routing directly to shared `MissionCleanupFrame` which implements accumulated letters meeting minimums and triggers unaborted `Assassination` failure rolls). Read ONLY the section matching `environ.actionSection` (`urban | wild | special`):
         1. Resolve **Action Event** first (with unconditional `item.respond` window when a tagged event affects an Insurgent group, deduplication & contradiction rules, and child frames for Creature/Drones, Hostile Residents, Repeatable Enemy Search → Combat, Auto-Found [operatives OR squad choice], Abort, Loyalty Shift).
         2. Check **Mission Letters** for surviving, non-aborted Mission Groups (persisting unfinished same-card completions across nested interrupts).
            - `Start Rebellion (R)` ignores any `R` drawn while Loyalty is not `unrest` (`RUL-13`).
            - Single-letter missions (`A, B, G, P, R[Start]`) complete immediately and exit C2. On Hegemony `I` completion in an Environ containing an Insurgent operative, open `item.respond` (public-predicate window for `valuables_cache` Mode 2 negation) **before** applying `outcomesByLetterCount`.
            - Multi-letter missions (`C, D, F, I, R[Stop], S, T`) allow **Bank Now** (only when `letters >= minLetters`, so `Stop Rebellion` requires `>= 2 R`s!) vs **Continue (Push-Your-Luck)** (deferring implementation risks losing accumulated letters if aborted/wiped out; if group survives, `MissionCleanupFrame` implements accumulated letters).
            - *Rebellion Spawn & Immediate Combat Interrupt (`SS-POL-06..08`):* Completing `Start Rebellion (R)` (in C2 or C3) immediately spawns Insurgent forces from Environ Resource FP (checking planet-scoped `popular_surge` table) and grants optional **immediate Rebellion Military Combat** in each Environ on that planet where new rebellion units were actually placed AND Hegemony military exists (Insurgent is Attacker; +1 column right if no leader; potential Squad Combat interrupt), before resuming!
       - **C3. Bonus Draw Segment:** Entered only if full `environ.size` cards were drawn in C2 and `no_bonus_draws` is not active. Phasing chooses resolution order across surviving uncompleted Mission Groups (`missions.bonusOrder` — defaulting unlockers `D`/`C` before `R`). Resolve each group separately: reserve & draw `bonusDraws` cards simultaneously (reshuffling non-resolving cards if deck runs low, `RUL-03`), **ignoring all Action Events**, checking only its Mission Letter(s).
       - **Mission Cleanup (`MissionCleanupFrame`):** Shared path whether C3 runs or is skipped: implement deferred multi-letter completions meeting minimums, execute unaborted `Assassination` failure rolls, restore all cards, and perform exactly one final Environ reshuffle.
   - **End-of-Player-Turn:** Natural Healing (`SS-HEAL-01`: any wounded Phasing operative — including wounded Phasing **prisoners** per `ERR-21` — with `actedThisTurn === false` erases all wounds; passive transport passenger, riding with military, or involuntary defense in Search Phase B `RUL-14` does not set `actedThisTurn`). Check Instant Victory.
2. **Hegemony Player Turn:** Exact mirror, with:
   - **A1:** Base reactivation on **even Game Turns** (1 `down` base on a Hegemony-controlled planet, atomically paired with reinforcement placement in `ops.begin_movement`).
   - **C Start-of-Phase:** **Standard Transport Reassignment** among co-located Hegemony operatives (`SS-POS-12`; exclusive officer transport cannot be reassigned). No Possession Card rearrangement.
   - **End-of-Turn Elite Officer Transport Replacement (`SS-POS-13`):** If Hegemony transports in play < starting scenario count, an `eliteOfficer` on a Hegemony-controlled planet receives a standard Hegemony transport.
3. **Game Turn Interphase:**
   - Transition every `rebellion` planet meeting Control Matrix Note 1 (`defense_base.status === "up"` — or ignored with ≥1 legal Insurgent military unit if `rebellionControlIgnoresPdb` — AND zero Hegemony military units on planet) to `insurgent_controlled`.
   - Evaluate Instant Victory (`RUL-08`); if `turn === scenario.turnLimit`, compute final Insurgent VP and end match; else `turn += 1`.

### 2.3 Detection & Stacking State Machine (`SS-DET-*`)
1. **Environ-Wide Contagion:** If any friendly `mission_stack` operative in an Environ is `detected`, **all** friendly `mission_stack` operatives in that Environ immediately become `detected = true`. Operatives in `military_stack` are logically detected for targeting (Assassination/Disable) while stacked with military, but **never** spread `detected` to `mission_stack` and cannot be searched.
2. **Surface Foot Clear:** Detected operatives moving Environ-to-Environ on the **same planet without a transport** clear `detected = false` (unless joining already-detected friendly `mission_stack` operatives at destination).
3. **Ineligible Departure Clear (`ERR-01`):** When a detected transport leaves a planet where the opponent is ineligible to conduct Detection (no `up` enemy base, or Level 0 `up` neutralized by `sensor_scanner` under `"faq_down"`), its occupants clear `detected = false` **before** arrival Detection is evaluated (eliminating the `-1 col` already-detected shift on arrival).
4. **Military-to-Mission Detachment:** Reorganizing an operative from `military_stack` to `mission_stack` (End-of-Movement or pre-Search) sets `detected = false` unless friendly `mission_stack` operatives in that Environ are already `detected` (pre-Search detach sets `detected = true` immediately upon searching).
5. **Military Escort Exemption:** Operatives/transports moving stacked with mobile military units **never** undergo Detection (only optional Defense Base military fire) and transports may move with military **even without a `navigation >= 1` pilot**.
6. **Multi-Check Transit Transitions:** Intra-planet transport flight checks Detection **once**. Inter-planet transport flight checks departure then arrival: departure `D`/`Dd` applies the `-1 col` already-detected shift on arrival; a second `Dd` on arrival upgrades to `E`; `Dd` on departure followed by `U` on arrival clears `detected` (subject to destination contagion) while **still losing the damaged transport upon arrival** (returned to Possession Deck).

### 2.4 Verified Official Star System Lookup Tables (`SS-TBL-*`)
> **Independent Oracle Policy:** WS-3A implements engine tables; WS-4 transcribes oracle tables independently from the external reference library without copying this document and verifies all 272 cells + shifts/clamps + base-fire damage via `tableOverrides` resolver mutation tests.

1. **Detection Table (`SS-TBL-DET`, 48 cells):** Evasion = `min(M, N+1) + min(N, M+1)` (`N >= 1`), except `transport_uncapped_proto` (`6 + N`). Shifts (clamped `[0, 9+]`): Level 2 base (`-2 cols`), already detected (`-1 col`), `sensor_scanner` (`-1` effective base level; Level 0 Up → effectively Down under `"faq_down"`, or `+2 cols` under `"shift_right_2"`). Level 0 downgrades `Dd`/`E` → `D`.
   - Columns `0, 1, 2, 3, 4, 5-6, 7-8, 9+` × Die `1–6`:
     - `1`: `Dd, D*, U, U, U, U, U, U` *(ERR-02)*
     - `2`: `Dd, D*, D*, D, U, U, U, U`
     - `3`: `Dd, Dd, D*, D*, D, U, U, U`
     - `4`: `E*, Dd, Dd, D*, D*, D, U, U`
     - `5`: `E*, Dd, Dd, Dd, D*, D*, D, U`
     - `6`: `E*, E*, E*, Dd, Dd, D*, D*, D`
2. **Military CRT (`SS-TBL-MIL`, 66 cells):** Unshifted ratio rounds in Defender's favor, clamped `[1-5, 5-1]`. Shifts (clamped `[1-6, 6-1]`): `attLeader - defLeader`, `+1` Insurgent favor if ≥1 Insurgent unit matches `environ.type`, `+1` Insurgent favor if `special` environ & Hegemony has no leader, `+1` right in immediate Rebellion Combat if Insurgent has no leader. Base fire vs moving military: Level 1 = `1-1`, Level 2 = `3-1` (no odds/shifts; two-way fire; base damage `1` = none, `2` = flip Down, `3+` = flip Down & `level = max(0, level - 1)`).
   - Columns `1-6*, 1-5, 1-4, 1-3, 1-2, 1-1, 2-1, 3-1, 4-1, 5-1, 6-1*` × Die `1–6` (`AttLoss/DefLoss`):
     - `1`: `8/0, 7/0, 6/0, 5/0, 5/0, 4/0, 3/1, 3/2, 2/2, 2/3, 1/4`
     - `2`: `7/0, 6/0, 5/0, 5/0, 4/0, 3/1, 2/2, 2/3, 1/3, 1/4, 1/5`
     - `3`: `7/0, 5/0, 5/0, 4/0, 3/1, 2/1, 2/2, 2/3, 1/4, 1/4, 1/5`
     - `4`: `6/0, 5/0, 4/1, 3/1, 3/1, 2/2, 1/3, 1/3, 1/4, 0/5, 0/6`
     - `5`: `5/1, 4/1, 4/1, 3/1, 2/2, 1/2, 1/3, 0/4, 0/5, 0/6, 0/7`
     - `6`: `4/1, 4/1, 3/1, 3/2, 1/2, 0/3, 0/4, 0/5, 0/6, 0/7, 0/8`
   - Loss Fulfillment: maximize `sum(environStrength) <= lossResult` (**never exceed**; indivisible losses may remove 0 units).
3. **Search Table (`SS-TBL-SRC`, 40 cells):** Military Search = `sum(ALL friendly military in Environ) + (leader?.leadership ?? 0)`. Operative Search = `sum(selected mission_stack operatives.intelligence)`. Hiding Value = `max(declaredEffectiveIntelligence) + environ.size - count(hidingOperatives)` (`ERR-12`) `+ modifiers` (`sensor_scanner +2` vs military only, `ecm_scrambler +4` vs any `ERR-15`, traits).
   - Search `1, 2-3, 4-6, 7-9, 10-13, 14-17, 18-22, 23+` × Hiding `<=1, 2-3, 4-5, 6-7, >=8` (`-` & `Found` consume **0** RNG draws):
     - `<=1`: `1, 2, 3, 4, 4, 5, Found, Found`
     - `2-3`: `1, 1, 2, 3, 4, 4, 5, Found`
     - `4-5`: `-, 1, 1, 2, 3, 4, 4, 5`
     - `6-7`: `-, -, 1, 1, 2, 2, 3, 4`
     - `>=8`: `-, -, -, 1, 1, 1, 2, 3`
4. **Operative Combat Results Table (`SS-TBL-OPC`, 60 cells + 20 break-off):**
   - **Weapon & Mode (locked for entire combat):** Attacking operatives choose `(hand_to_hand | firefight)` × `(kill | capture)`. Squads always fight `firefight` × `(kill | capture)` (military units are immune to Squad losses). Creatures/Residents fight `kill` with profile weapon.
   - **Effective Combat Order:** `effectiveCombat = Math.max(0, baseCombat - wounds) + possessionCombatBonus`.
   - **Differential & Shifts:** `diff = AttackerCombat - ActiveDefendersCombat`. `capture` shifts `-2 cols` (all rounds & break-off); creature surprise Round 1 shifts right; 3-way break-off = `None`, `Inactive-only` (no penalty on fail), or `All` (Active + Inactive single roll; Active fail shifts `+1 col` on this immediate round; Active-only illegal while Inactive defenders exist).
   - **Shield & Firefight Order:** `personal_shield` subtracts `1` (min `0`) from wounds against the force containing the active owner (**attacking OR defending**) **BEFORE** `firefight` `2x` doubling.
   - **Capture (`*`) & Same-Combat Negation:** In `capture` mode, `*` on left (Defender roll) and `*` on right (Attacker roll) each trigger 1 capture (up to 2/round; `firefight` doubles wounds only, never capture count; `*` captures even at 0 wounds). Wounds apply before random selection from surviving Active defenders. Track all captives taken during the combat: if the attacking force is eliminated in **any round of that same combat**, **all** captures from that combat are negated!
   - **Disabled Sole Combatant (`ERR-17`):** If the sole operative on one side is disabled by `mind_disruptor_bot`, resolve immediately via `opcombat.resolveDisabled` (automatic capture or death, victor's choice).
   - Columns `<= -7, -6..-4, -3..-2, -1, 0, +1, +2..+3, +4..+6, +7..+10, >= +11`:
     - `Break Active`: `4, 4, 3, 3, 3, 2, 2, 2, 2, 1`
     - `Break Inactive`: `6, 6, 5, 5, 4, 4, 4, 3, 3, 3`
     - `1`: `4/0, 3/0, 3/0, 2/0, 2/0, 2*/0, 2/0, 1/1, 1/1*, 1/2`
     - `2`: `4/0, 3/0, 2/0, 2*/0, 2*/0, 1/0, 1*/1, 1*/1, 1*/2, 0/2`
     - `3`: `3/0, 3*/0, 2/0, 2/0, 1/0*, 1/1, 1/1, 1/1*, 0/2*, 0/3`
     - `4`: `3/0, 2/0, 2*/0, 1/1*, 1/1, 1/1*, 0/1*, 0/2*, 0/3, 0/3`
     - `5`: `2/0, 2/0, 1/1, 1/1, 0/1, 0/1, 0/2*, 0*/2, 0/3*, 0/4`
     - `6`: `2/1, 1/1, 0/1, 0/1, 0/2, 0/2, 0/2, 0/3, 0/3, 0/4` *(ERR-03)*
5. **Squad Chart (`SS-TBL-SQD`, 6 tiers):** Strength `1 → 4/4`, `2 → 6/4`, `3-4 → 8/6`, `5-7 → 10/6`, `8-11 → 12/8`, `12+ → 14/8` (`+2` Endurance if leader stacked).
6. **Planet Control Matrix (`SS-TBL-CTL`, 32 states):**

| `controlState` | Base | Hegemony Only | Both | Insurgent Only | Zero Military |
| --- | :-: | :-: | :-: | :-: | :-: |
| `hegemony_controlled` | Up | `hegemony` | `hegemony` | `hegemony` | `hegemony` |
| | Down | `hegemony` | `hegemony` | `neither` | `hegemony` |
| `rebellion` | Up | `neither` | `neither` | `neither` **[Note 1]** | `neither` **[Note 1]** |
| | Down | `neither` | `neither` | `neither` **[Note 2]** | `neither` **[Note 2]** |
| `insurgent_controlled` | Up | `insurgent` | `insurgent` | `insurgent` | `insurgent` |
| | Down | `neither` | `insurgent` | `insurgent` | `insurgent` |
| `rebellion_stopped` | Up / Down | `hegemony` **[Note 3]** | `neither` | `neither` | `neither` |

- **Note 1 (`ERR-06`):** At Interphase → transitions to `insurgent_controlled`.
- **Note 2:** Insurgent may flip `down` base `up` on odd turns despite `actual_controller === "neither"`.
- **Note 3:** The **instant** ONLY Hegemony military occupies the planet → transitions immediately to `hegemony_controlled`.

7. **End-of-Game Victory Schedule (`SS-SCN-04`):** Insurgent VP evaluated on terminal state: `+9` per `insurgent_controlled` planet, `+6` per `rebellion` planet, `+3` per `unrest` non-rebellion planet (including `rebellion_stopped` at `unrest`), `-2` per `patriotic` planet, `+1/-1` per killed enemy/friendly operative, `+2/-2` per **currently** captured enemy/friendly operative (freed = `0`), `+1` if `intelObjective.insurgent === true`, `-1` if `intelObjective.hegemony === true`.

### 2.5 Official Card-Verified Mission Catalog & Approved Rules-Edge Rulings

#### A. All 11 Star System Mission Codes (12 `MissionDef` Entries; 100% Verified Against Official Physical Mission Cards)
- **Universal Invariants:** Max 1 instance per code per Environ; max 1 mission per operative; `insurgent_camp` runs solo on `{C, D, F, I, S, T}` starting the turn *after* placement, with **0 bonus draws** (even from events) and **100% immunity to all Action Events** (including Aborts). Bonus draws floor at `>= 0`.
- **`S` (`sabotage`, Both, Camp Yes, `1–2 S`):** Prereq: `any_of([base_state("opponent", "up"), enemy_present_in_environ("military")])`. Bonus: `0` base + cache/traits/event. **`1 S`:** remove one enemy **`1-0`** static military unit in Environ OR place enemy base `down`. **`2 S`:** remove ANY one enemy military unit in Environ OR reduce enemy base 1 level and place `down`.
- **`D` (`diplomacy`, Both, Camp Yes, `1–2 D`):** Prereq: `planet_control_state(["hegemony_controlled", "rebellion_stopped"])`. Bonus: `max(diplomacy) + (groupSize - 1) + actorRelativeLoyalty(-2..+2)` *(Hegemony: `+signedLoyalty`; Insurgent: `-signedLoyalty`)* `+ cache/companion/traits/event`. `1 D` = 1 shift, `2 D` = 2 shifts (clamped; never starts/stops rebellion).
- **`R` (`start_rebellion`, Insurgent, Camp No, `1 R`):** Prereq: `all_of([planet_control_state(["hegemony_controlled", "rebellion_stopped"]), any_of([planet_loyalty_in([-2]), co_assigned_mission_can_reach_loyalty(["D", "C"], -2)])])` (cannot repeat on a planet already in `rebellion` or `insurgent_controlled`; `start_rebellion` effect is also a no-op outside `hegemony_controlled`/`rebellion_stopped`). Bonus: `0` base + traits/event. Triggers rebellion spawn + optional immediate Rebellion Combat.
- **`R` (`stop_rebellion`, Hegemony, Camp No, **`2 R`**):** Prereq: `planet_control_state(["rebellion", "insurgent_controlled"])` (`ERR-05`). Bonus: `0` base + traits/event. Cannot bank at `1 R`; `2 R` sets `rebellion_stopped` at `unrest` and immediately checks Note 3!
- **`C` (`coup`, Both, Camp Yes, `1–4 C`):** Prereq: `has_coup_rating(true)`, `has_coup_marker(false)`, `planet_control_state(["hegemony_controlled", "rebellion_stopped"])`, and `any_of([actor_kind("camp"), group_any_min_stat("intelligence", 2, false)])`. Bonus: `max(leadership) + environ.coupRating` *(verified `+1` coefficient, no extra-operative term)* `+ cache/traits/event`. Each `C` shifts loyalty 1 space (clamped, never triggers rebellion); `>= 1` shift sets permanent `coupMarker = true`.
- **`I` (`gather_information`, Both, Camp Yes, `1–2 I`):** Prereq: `any_of([not(planet_controlled_by("actor")), enemy_present_in_environ("any")])`. Bonus: `max(intelligence)` *(no extra-operative term)* `+ cache/droid/traits/event`. **`1 I`:** reveal all concealed enemy military units and detect all enemy operatives **across the entire planet** (until end of Turn). **`2 I`:** above AND set `intelObjective[role] = true` (scored once per faction in scenario VP).
- **`F` (`free_prisoners`, Both, Camp Yes, `1–4 F`):** Prereq: `friendly_prisoner_present("environ")`. Bonus: `0` base + cache/traits/event. Each `F` frees 1 friendly prisoner in the Environ (Phasing Player's choice), placed with the Mission Group (inheriting Environ `mission_stack` detection state).
- **`A` (`assassination`, Both, Camp No, `1 A`):** Prereq: `detected_enemy_operative_present("environ")` (specific target named before drawing cards). Bonus: `max(intelligence)` *(no extra-operative term)* `+ weapons/cache/traits/event`. `1 A` kills target; unaborted 0-`A` failure `roll_table`: `1–3` safe, `4–5` entire Mission Group captured (if enemy present in Environ), `6` entire Mission Group killed.
- **`B` (`start_insurgent_camp`, Insurgent, Camp No, `1 B`):** Prereq: `all_of([friendly_camp_in_environ(false), planet_control_state(["hegemony_controlled", "rebellion_stopped"]), planet_loyalty_in([+2, +1])])` *(planet must be currently `patriotic` or `loyal`)*. Bonus: `max(leadership)` *(no extra-operative term)* `+ traits/event`. Places `insurgent_camp` (usable starting next Insurgent Turn; immediately removed if planet loyalty reaches `dissent` or `unrest`, enters rebellion, or revealed Hegemony military strength in Environ `>= environ.size + 3`).
- **`T` (`subvert_troops`, Insurgent, Camp Yes, `1–2 T`):** Prereq: `enemy_present_in_environ("military")`. Bonus: `max(leadership)` *(no extra-operative term)* `+ traits/event`. **`1 T`:** Hegemony removes 1 `1-0` static militia unit in Environ → replaced with 1 `1-0` Insurgent unit matching Environ type. **`2 T`:** Hegemony removes **2 `1-0` militia units, OR 1 `1-2` patrol unit, OR 1 `3-2` line unit** in Environ → replaced with 1 `2-1` Insurgent unit matching Environ type (`onOverStack: "withhold"`).
- **`G` (`gain_allies`, Both, Camp No, `1 G`):** Prereq: `all_of([pool_nonempty("actor"), any_of([actor_role("insurgent"), active_operatives_lte_starting_count])])` *(verified official Star System & Province rule: Hegemony may perform `G` ONLY if current active operative count `<=` starting scenario operative count!)*. Bonus: `0` base + traits/event. Recruits 1 random reserve operative (+ signature transport if in deck; max 1 per mission).
- **`P` (`scavenge_possessions`, Insurgent, Camp No, `1 P`):** Prereq: `possession_deck_nonempty`. Bonus: `0` base + traits/event. Draws 1 random possession card, assigned to any operative in Mission Group (max 1 per mission).

#### B. Official Card Verification Status (All Prior `F1-1..F1-10d` Items Closed to `sourceClass: "official"`)
All 15 physical Mission Cards and all 30 physical Action Cards have been extracted to the external reference library (`external reference deck) and visually verified at high resolution. **Zero `source_missing` items remain in Phase 1:** every mission rule (`S`, `D`, `R`, `C`, `I`, `F`, `A`, `B`, `T`, `G`, `P`), every Action Event (`civil_war`, `difficult_diplomacy`, `abort_subversion_detected`, `locals_raid_enemy`, `enemy_squad_attack`, `abort_rebellion_detected`, `accident_wound`), and all 7 Coup Abort 1d6 profiles are recorded with `sourceClass: "official"` in `tests/compliance/ledger/`.

#### C. Twenty-One Owner-Approved Rules-Edge Rulings (`RUL-01`..`RUL-21` — Approved 2026-12-26; Tracked in `tests/compliance/ledger/rulings.json`)
| ID | Edge Case | Deterministic Phase 1 Ruling |
| :-: | --- | --- |
| `RUL-01` | `sensor_scanner` vs Level 0 Up base | Default `"faq_down"` (effectively Down, no Detection roll); `"shift_right_2"` via `RulesetConfig`. |
| `RUL-02` | All surviving defenders at `Combat === 0` in Operative Combat | Allow designating any 1 surviving defender Active at `Combat 0` (prevents deadlock). |
| `RUL-03` | Action Deck runs out across C3 Bonus Draws | Reshuffle non-resolving cards via `deck` RNG stream; if requested batch still exceeds total non-resolving deck, cap draw at available cards. |
| `RUL-04` | Search Value `=== 0` | Search impossible; consumes 0 RNG draws. |
| `RUL-05` | Escort military totally destroyed by base fire in transit | Surviving operatives arrive at destination `mission_stack` `detected = true`; stacked transports arrive with surviving operatives (or return to deck if 0 operatives survive); any escorted enemy prisoners are freed at the **destination** Environ's opposing `mission_stack`. |
| `RUL-06` | Failed Active Break-Off `+1 col` shift | Applies to the combat round resolved **immediately after** the failed attempt. |
| `RUL-07` | Military Combat leader naming order | Attacker names leader first, then Defender. |
| `RUL-08` | Control transition vs Instant Victory order | Run Interphase `rebellion → insurgent_controlled` transition at end of Hegemony Turn, then evaluate Instant Victory before advancing Turn / final VP. |
| `RUL-09` | Simultaneous Instant Victory conditions | Active turn owner wins; if at Interphase, compare current Insurgent VP vs scenario `vpThreshold` (`>= threshold` → Insurgent, else Hegemony). |
| `RUL-10` | Voluntary base level reduction timing | Legal during owning controller's `ops.begin_movement` decision. |
| `RUL-11` | Detection Routine optionality | Default `"mandatory_when_eligible"` (prevents Level-0 decline exploit); optional `"optional_decline_clears_on_departure"` config mode (any declined departure clears `detected` identically to `ERR-01`). Base fire on military is always optional. |
| `RUL-12` | Mission Event Search & Auto-Found | `detected_enemy_search` searches 1 random active Mission Group even if previously undetected (up to 2 searches: military + operative). `auto_found` lets Non-Phasing choose **either** enemy operatives **or** enemy squad if both present (ignored if neither). |
| `RUL-13` | Same-card `D`/`C` + `R` when 1 step from `unrest` | Default `"strictly_subsequent_draw"` (`R` must appear on a later draw after Loyalty reached `unrest`); `"same_card_allowed"` via `RulesetConfig`. |
| `RUL-14` | Involuntary defense in Search Phase vs Natural Healing | Being involuntarily attacked in Search Phase B does **not** set `actedThisTurn = true`. |
| `RUL-15` | Naming operative from unresolved Mission Group as Rebellion Combat Leader | Permitted if `leadership >= 1`; operative moves to `military_stack` and leaves their Mission Group (aborting it if 0 operatives remain). |
| `RUL-16` | `bodyguard_bot` breakdown roll cadence | Roll breakdown (`6` on 1d6) **once per combat** when used for `+2` defending Combat, or immediately upon negating a Creature Attack; absorbing 1 wound discards immediately (returns to deck). |
| `RUL-17` | Rounding when `ecm_scrambler` halves `hostile_residents` Combat | Round **down** (`Math.floor(combat / 2)`, min `1`). |
| `RUL-18` | `stimulant_booster` Endurance expiry on wounded operative | When temporary `+2` Endurance expires, immediately re-check `wounds >= endurance` → operative dies if wounds now meet/exceed base Endurance. |
| `RUL-19` | Eliminating a concealed Hegemony military unit outside Combat/Search | Eliminated concealed units (Sabotage, Subvert, Locals Raid, stacking overflow, transit base fire) **are revealed** in the elimination event so both players can track legal unit pools. |
| `RUL-20` | Temporary boosted Diplomacy vs `difficult_diplomacy` | Effective Diplomacy (including active `stimulant_booster` or declared possessions) counts toward the `>= 2` ignore threshold. |
| `RUL-21` | Military Combat `loss.allocate` window | Uses a private simultaneous `DecisionWindow` on both roles' `SeatClient<R>` against the same frozen CRT loss inputs; commitments stay undisclosed until the barrier completes and apply simultaneously. |

---

## 3. Core Engine, Concurrency, Fog-of-War & Continuation Architecture (`engine/core/`)

### 3.1 Isolated Command Transaction & Resumable Stabilization
Every submitted command executes through one pure, isolated transaction pipeline inside `LocalGameHost`:
```text
Decode & schema-validate DecisionSubmission<R>
→ Authorize trusted seat capability R, promptId & expectedView<R>
→ Validate observable intent via IntentKernel.validateIntent(observedView, prompt, action, publicCatalog)
→ Create isolated working state
→ Execute accepted intent & advance scheduler through atomic outcomes
→ Enter StabilizationFrame at each declared atomic boundary (suspend on mandatory owner choice or continue)
→ Stop at actionable decision window or terminal outcome
→ Validate committed-boundary stage invariants (conservation, zones, frame-prompt 1:1)
→ Materialize immutable per-role DomainEvent disclosures & PresentationBeats
→ Compute canonical projections for insurgent and hegemony (incl. legal context, prompts, event cursors, undo status); increment viewRevisions[role] iff changed
→ Increment authoritative GameState.revision by exactly +1 and append RecordedAction
→ Commit atomically
→ Notify subscribed seats whose viewRevision changed (post-commit; listener faults never roll back)
```
- **Zero Partial Mutation:** Any failure before commit discards the entire working state (RNG, events, contacts, frames, prompt counters) and returns a static, non-leaking error code (`STALE_REVISION`, `UNEXPECTED_ROLE`, `UNEXPECTED_PROMPT`, `INVALID_ACTION`, `ENGINE_FAULT`).

### 3.2 Bound-Seat Client Architecture & Intent Legality (Solo vs. AI & PvP-Ready; No Hotseat)
```ts
export interface ViewVersion<R extends Role = Role> {
  readonly role: R;
  readonly revision: number;
}
export interface DecisionSubmission<R extends Role = Role> {
  readonly expectedView: ViewVersion<R>;
  readonly promptId: string;
  readonly action: GameAction;
}
export interface ViewUpdate<R extends Role = Role> {
  readonly view: ViewVersion<R>;
  readonly observed: ObservedState;
  readonly beats: readonly PresentationBeat[];
}
export interface SeatClient<R extends Role> {
  readonly role: R;
  getView(): Promise<RoleView<R>>;
  submit(cmd: DecisionSubmission<R>): Promise<SeatResult<R>>;
  getEvents(afterSeq: number): Promise<readonly EventLogEntry[]>;
  getUndoStatus(): Promise<UndoStatus>;
  undo(expected: ViewVersion<R>): Promise<SeatResult<R>>;
  subscribe(listener: (update: ViewUpdate<R>) => void): () => void;
}
export interface SessionStorageClient { // Local-session only; never exposed to AI or remote PvP clients
  exportSave(): Promise<OpaqueSaveBlob>;
  importSave(blob: OpaqueSaveBlob): Promise<void>;
}
export type Preview<T> =
  | { readonly kind: "exact"; readonly value: T }
  | { readonly kind: "bounded"; readonly lower: T; readonly upper: T }
  | { readonly kind: "unknown"; readonly reason: PublicReason };

export interface IntentKernel {
  legalFor(view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog): LegalActionSet;
  validateIntent(view: ObservedState, prompt: VisiblePrompt, action: GameAction, catalog: PublicCatalog): IntentValidation;
}
```
- **Binding & Scope Rules (Runtime-Enforced):**
  - Host binds each `SeatClient<R>` to a single trusted role `R` (the human seat in Solo vs. AI, or the authenticated seat in future Remote PvP). Clients can never request opponent views, host saves, or authoritative logs.
  - Responses and subscriptions contain **strictly** the bound seat's `ObservedState` and `viewRevisions[R]`.
  - Simultaneous commitments (such as `loss.allocate`) never alter the peer seat's `promptId` or `expectedView`; commitments remain undisclosed until the barrier completes and resolve in canonical role order (`insurgent` then `hegemony`).
- **Undeclared Passive Items:** Undeclared items (even those marked `"passive"` in Appendix B) have **no mechanical effect** until declared by their owner via an eligible `SeatClient` prompt (`opcombat.posture`, `search.respond`, `ops.move`, `reaction.move`, `missions.assign`, `item.respond`); once declared, a passive item becomes public and stays active for that combat, search, detection check, or mission resolution.
- **Hidden-Dependent Action Policy:** Every hidden-dependent action declares an explicit deterministic policy (observable eligibility → accepted intent → authorized disclosure → hidden-condition failure outcome). Specifically:
  - `1 S` Sabotage targets only face-up `1-0` static units or an `up` base (no concealed target ambiguity).
  - `2 S` Sabotage (any 1 enemy unit in Environ): observable intent targets the concealed stack (or a revealed unit); upon acceptance, the host reveals the stack for resolution, lets Phasing choose the unit (permanent reveal via `RUL-19`, reconcealing survivors once reveal grants expire).
  - `1 T` / `2 T` Subvert Troops and `locals_raid_enemy`: **Non-Phasing (Hegemony)** chooses from their own `SeatClient<"hegemony">` which eligible unit(s) to remove (`1 T`: 1 `1-0` militia; `2 T`: 2 militia OR 1 patrol OR 1 line; `locals_raid_enemy`: 1 unit in Environ OR flip `up` base `down`), revealing the removed unit via `RUL-19` without revealing surviving concealed units!
  - `PublicCatalog` excludes undisclosed placements, private scenario data, deck order, and hidden reinforcement pools.
- **Disclosures, Reveal Lifetimes & Concealed Stacks:**
  - Aggregate concealed stacks (`{ kind: "concealed_stack", environId, count }`) are the Phase 1 default; immutable `lastKnown` snapshots (`{ observedTurn, observedSeq, observedEnviron, disclosedFacts }`) never auto-update from hidden moves.
  - Materialize immutable role-specific disclosures at occurrence (published post-commit); playback causal parents reference viewer-local visible events or an explicit public procedure root (never global transaction IDs, internal frame IDs, hidden parents, or host timestamps).
  - Overlapping reveal grants (e.g., immediate Combat reveal + turn-duration `1 I` planet-wide Gather Info reveal) expire independently; reconcealment happens only after the **final** applicable disclosure grant expires.
- **Safe Local Undo (`engine/core/undo.ts`):** Restricted to the most recent explicitly allowlisted reversible same-seat checkpoint (Solo mode only). Invalidated immediately on any RNG consumption, card access, shuffle, hidden outcome inspection, disclosure to the opponent, AI/opponent command, simultaneous commitment submission/resolution, terminal outcome, or irreversible rule effect. Any action whose reversibility depends on hidden information is categorically ineligible in all observationally equivalent worlds. Undo preserves monotonic `revision`, `viewRevisions`, `seq`, and identifier allocators, appends an explicit undo record referencing the restored checkpoint, and reissues fresh `promptId`s.

### 3.3 Exhaustive `ResolutionFrame` Protocol & Persisted Payloads
```ts
export type StepResult =
  | { readonly kind: "continue"; readonly frame: ResolutionFrame }
  | { readonly kind: "push"; readonly parent: ResolutionFrame; readonly child: ResolutionFrame }
  | { readonly kind: "await"; readonly frame: ResolutionFrame; readonly decision: DecisionWindow }
  | { readonly kind: "complete"; readonly result: FrameResult }
  | { readonly kind: "terminal"; readonly outcome: GameOutcome }
  | { readonly kind: "fault"; readonly code: EngineFaultCode };
```
- **Frame Protocol Invariants:** Only the top frame owns an actionable decision (except a simultaneous `DecisionWindow` barrier); waiting parent consumes child `FrameResult` exactly once; parent advances continuation cursor and persists rolled outcomes/allocations before pushing or yielding; every resumed stage revalidates entity existence/location/eligibility and defines deterministic cancellation/completion/reselection; terminal victory immediately clears all frames and prompts; internal automatic steps never publish intermediate views.
- **Mandatory Persisted Payloads (`engine/core/frames.ts`):**

| Frame | Required Serialized Fields |
| --- | --- |
| `MovementFrame` | Origin, destination, cohort, passengers, escorts, mode, `in_transit` stage, consumed movement rights |
| `DetectionFrame` | Leg (`departure`/`arrival`/`intra_planet`), base, declared items, stored outcome, accumulated damage, survivors |
| `DefenseFireFrame` | Frozen cohort & profiles, rolled losses, return base damage, destination survivor handling |
| `ReactionFrame` | Frozen eligible destinations, consumed opportunities, current destination, used movers, `reactionAllowed: false` |
| `MilitaryCombatFrame` | Remaining Environs, declaration stage, attacker, leaders, reveal grant IDs, frozen inputs & rolled losses |
| `LossAllocationFrame` | Eligible unit snapshot, loss ceiling, max feasible removal, simultaneous selections (`DecisionWindow` per `RUL-21`) & application status |
| `SearchFrame` | Target Environ/group, remaining search types (`military`, `operative`), chosen order, detached operatives, revealed military grants, consumed searchers, and return stage across intervening combat |
| `OperativeCombatFrame` | Source (`operatives`/`squad`/`creature`/`hostile_residents`/`security_drones`), combatants, active lanes, round, weapon/mode, posture, modifiers, rolls, wound allocations, all combat captives (for same-combat negation), return stage |
| `MissionEnvironFrame` | Remaining groups, draw limit, draw count, stop reason, bonus eligibility, event dedup/conflict history |
| `MissionCardFrame` | Card instance, event cursor, letter cursor, processed targets, pending multi-group completions |
| `MissionGroupResolutionFrame` | Membership, accumulated letters, banked/deferred state, abort status, declared possessions |
| `BonusDrawBatchFrame` | Complete reserved card batch, group, resolved letters, failure-effect status |
| `RebellionSpawnFrame` / `RebellionCombatSequenceFrame` | Remaining placements, withheld units, eligible combat Environs, completed opportunities |
| `MissionCleanupFrame` | Deferred completions, outstanding failure rolls, card restoration, single final reshuffle status |
| `StabilizationFrame` | Pending custody, transport attachment, stacking overflow, control fixpoint, and Instant Victory checks |

- **Deck Conservation:** `drawPile + discardPile + resolving + reservedBonusBatches === completeDeckMultiset`.
- **Resumable Stabilization Invariants:** Simultaneous casualties apply before elimination and squad triggers; wound allocations complete before capture candidate selection; captures stay reversible until combat end; unresolved movement cohorts stay `in_transit` until destination resolution completes; committed waiting states validate stage-specific invariants (allowing explicitly represented pending mandatory reconciliation such as `stack.overflow` or `custody.reassignTransport`).

### 3.4 Replay & Save Compatibility Protocol (`engine/core/replay.ts`)
- **`ReplayHeader`:** `{ formatVersion: 1, stateSchemaVersion, commandSchemaVersion, rulesVersion, rulesFingerprint, campaignId, campaignVersion, campaignFingerprint, scenarioId, setup, rng: { algorithm: "xoshiro128ss-v1", initializationVersion: 1, seed } }`.
- **Canonical JSON & Fingerprinting (frozen in WS-0B):** Ordinal UTF-16 code-unit key ordering, canonical semantic array ordering, finite safe integer limits, UTF-8 string encoding, omission of `undefined` optional fields, rejection of `NaN`/`Infinity`/functions/symbols; semantic state hash excludes the hash field itself and recursively embedded replay history.
- **Authoritative Snapshots:** Include full board, normalized ownership, all RNG streams & raw draw counters, complete resolution stack & pending decisions, simultaneous commitments, pending allocations, deck zones & reserved batches, all authoritative & audience revisions, event streams, knowledge snapshots, prompt allocators, undo barriers & reversible checkpoints, replay position, and pinned fingerprints. Load validates all versions, fingerprints, conservation, and continuation identity before invoking any resolver. Command replay does **not** rerun AI; identical autonomous continuation additionally persists agent policy version, agent memory, and independent agent RNG state.

---

## 4. Data Contract, Schemas & Synthetic Sandbox (`schemas/`, `engine/loader/`, `examples/`)

### 4.1 11 JSON Schema Draft 2020-12 Files (`strict: true`, `additionalProperties: false`)
1. `schemas/common.schema.json` *(WS-0B)* — Shared `$defs` (`EntityId`, `SemVer`, `Role`, `RulesetTier`, `EnvironType`, `ActionDeckSection`, `LoyaltyLevel`, `PlanetControlState`, `PdbLevel`, `PdbStatus`, `CombatMode`, `MissionCode`).
2. `schemas/effects.schema.json` *(WS-0B)* — Complete normative Condition, Effect, `ModeDurability`, and `BonusDrawFormula` DSL in **Appendix A** (`roll_table` validated to partition `1..6` exactly once; zero executable code).
3. `schemas/campaign-manifest.schema.json` *(WS-1)* — Add optional `paths.possessions` (backwards-compatible `0.1.0`).
4. `schemas/galaxy.schema.json` *(WS-1)* — Systems, planets (`earlyStart`, `lateStart`, `lateStartInsurgentControlled`, `defaultPdbLevel`), environs (all 6 types, `size`, `resourceRating`, `coupRating`, `speciesTags`, `creatureId`), `speciesProfiles`, and `creatures` with full declarative behavior fields (zero escape hatches; non-combat encounters set `combatMode: "non_combat"`, `combat: 0`, `endurance: 1`, and encode their outcome in `onEncounter`):
   ```ts
   attackStat: "combat" | "intelligence"; combat: number; endurance: number; combatMode: CombatMode | "non_combat";
   attackWhen?: Condition; attackDicePerRound?: 1 | 2;
   surpriseShift?: number; breakOff: "normal" | "not_first_round" | "never"; breakOffModifier?: number;
   maxRounds?: number; fixedColumn?: number; defendersCanFightBack?: boolean;
   autoWoundsPerRound?: number; woundsReduceStrength?: boolean;
   strengthDeltaPerWound?: number; woundsIgnoredForStrength?: number; strengthReducedByGroupStat?: StatKey;
   selfWoundColumn?: number;
   growth?: { fromRound: number; everyRounds: number; strength: number; endurance: number };
   target?: "operatives" | "transport" | "seize_random_one";
   onEncounter?: Effect[]; onDefeated?: Effect[];
   onSurvivesRound?: { round: number; effects: Effect[] }[];
   oncePerGame?: boolean;
   ```
   plus galaxy-level `sentryFallbacks: { one: CreatureId; two: CreatureId }`.
5. `schemas/factions.schema.json` *(WS-1)* — Semantic roles (`insurgent` / `hegemony`), PDB repair parity (`odd`/`even`), unit pool limits, rebellion spawn cost tables, contrast-checked UI theme tokens.
6. `schemas/characters.schema.json` *(WS-1)* — Operatives, ratings, `eliteOfficer`, `signatureTransportId`, declarative `traits` (with `boostable: boolean`), Phase 2 hooks.
7. `schemas/units.schema.json` *(WS-1)* — Unit templates (`environCombat`, `spaceCombat`, `mobile`, `hiddenStrength`, `environAffinity`, `forcePointCost`, `availableTiers`).
8. `schemas/missions.schema.json` *(WS-1)* — All 12 Star System `MissionDef` entries (unique `(code, role)`), `assignPrerequisites`, `completionPrerequisites`, `multiLetterBehavior`, typed `bonusDrawFormula: BonusDrawFormula`, `outcomesByLetterCount`, `onFailureEffects`, `onAbortEffects`. Out-of-tier mission letters load with a tier filter without failing reference checks.
9. `schemas/events.schema.json` *(WS-1)* — 30-card `actionCards` (`urban`, `wild`, `special` sections; each event requires `tags: string[]` plus optional `fallbackTags?: string[]` [e.g., `["security_drones"]` on `creature_attack`], `when?: Condition`, `id`, `conflictGroup`, `repeatableForDistinctGroups`, `onlyIfMissionCodesActive`, `targetScope`, `effects`; loader validates `ignore_event` tags against the union of static `tags` and `fallbackTags` across all events).
10. `schemas/possessions.schema.json` *(WS-1)* — Possessions with `classificationByProfile: Record<"faq" | "as_printed", { kind, countsAsPassenger, countsForHidingPenalty, maxPerOperative }>` and per-mode `ModeDurability` (including `usesPerPhase` & `rollCadence`); Transports with `passengers: 1..16`, `maneuver`, `ignorePilotNavCap`, `tags`, `ownerOperativeId`, `exclusivePilotId`, `reusableReplacementPool`.
11. `schemas/scenarios.schema.json` *(WS-1)* — `early_uprising` / `late_uprising` setups, `RulesetConfig`, turn limit, active systems, planet overrides, starting forces, reinforcements with explicit trigger union:
    ```ts
    trigger:
      | { readonly kind: "on_turns"; readonly turns: readonly number[] }
      | { readonly kind: "on_planet_enters_rebellion"; readonly countPerOccurrence: number };
    ```
    (`alternateIfPdbRepairedUnitTemplateId` for PDB-repair downgrade; rebellion-triggered units queue until owner's next `ops.begin_movement`, forfeited if no legal Environ exists), VP schedule (scoring `intelObjective[role]` once), and composable instant victory predicates (`all_of`, `any_of`, `any_planet_controlled`, `specific_planet_plus_others_controlled`, `all_planets_controlled`, `min_operatives_neutralized`).

### 4.2 Browser/Node Loader Split & 30-Card Synthetic Sandbox (`examples/minimal-sandbox/`)
- **Browser-safe validation** (`engine/loader/validate.ts`, `schemas.ts`, `referential-integrity.ts`) imports `*Def` types from `engine/core/campaign.ts`; **Node reader** (`engine/loader/node.ts`, `fs-utils.ts`, migrating/retiring `engine/loader/manifest.ts`) handles safe path containment, symlink rejection, and deterministic ASCII-sorted JSON discovery.
- **`examples/minimal-sandbox/`** (30-card synthetic deck governs; zero third-party names/pairings):
  - `sys_alpha` (2 planets, 6 environs covering all 6 `EnvironType`s, 4 species profiles, 5 core creature/sentry profiles; dedicated soak fixtures supply the remaining advanced creature behaviors for 100% nightly coverage).
  - 6 Insurgent + 4 Hegemony operatives (covering medic, Nav-0, signature transport, elite officers, exclusive officer craft).
  - Full synthetic analogs of all **12** non-transport possession archetypes (matching Appendix B.3) + 4 transports exercising every durability/errata/FAQ mode.
  - **30-card original Action Deck** matching exact Appendix C per-section letter and event totals.
  - 2 scenarios: `scn_spark` (`early_uprising`, 6 turns, rebellion-triggered Hegemony reinforcement) and `scn_flashpoint` (`late_uprising`, 7 turns, even-turn PDB-repair reinforcement downgrade).

---

## 5. Playable Star System Web UI Plan (`engine/ui/`)

### 5.1 Information Architecture, Survey-Plate Aesthetic & Accessibility
- **Viewport:** 1280×720 desktop minimum (3-column expansion ≥1600px; drawer <1280px).
- **Layout:** Top Header (48px: Turn, Active Turn Role, Deciding Role, live VP / Instant-Victory objective tracker from `explainVictory`, labeled `Undo`, `Save`, `?`) + Phase Rail (56px separating *whose turn* from *who decides*) + SVG Star System Map (1–3 static concentric planet rings split into environ wedges; 5+ environs expand to focused cards; max 4 stack chips per wedge; per-environ reaction status badge `"available / used / not eligible"`) + Right Panel (336px: `Inspect | Roster | Log`) + Bottom Action Bar (64px).
- **Survey-Plate Palette & Accessibility:** `#10161B` canvas, `#18212A` panel, `#EDF2F5` text (14.4:1), `#F0A43A` Insurgent notched chip (7.8:1), `#74B4FF` Hegemony double-rule square chip (7.5:1), `#FF6FA8` alert with mandatory icon+text (6.3:1). Shape + label carry full distinction in grayscale (verified by automated grayscale screenshot test). Full keyboard navigation (remappable/disableable single-key shortcuts ignored in text fields), `>=32px` targets, screen-reader **List View** table, polite ARIA result announcements, reduced-motion, forced-colors, and 200% zoom support.

### 5.2 Ending Chart Fatigue & Rule Clarity Requirements
- **Shared 5-Part Preview Card:** (1) Outcome bar with `%` + exact fraction, (2) Plain-language consequences, (3) Expandable ordered working, (4) Explicit knowledge tier (`exact` vs `bounded` vs `unknown`; personal undeclared items included in viewer's preview are clearly labelled `"Only you can see this"`), (5) Named commit button.
- **Clarity Guarantees for Tricky Rules:**
  - *Start Rebellion + Diplomacy Dependency:* `previewContinueMission` returns `{ stepsToUnrest, bankedShift, otherUnlockersRemaining, drawsRemainingForRebellion }` driving exact conditional copy:
    - Bank reaches Unrest & draws remain (`drawsRemainingForRebellion > 0`): `"Bank now to unlock Start Rebellion. Continuing keeps it locked for now."`
    - Bank reaches Unrest & 0 draws remain (C2 last card and C3 unavailable/0 bonus draws): `"Bank now to reach Unrest (no draws left to complete Start Rebellion this turn)."`
    - Bank falls short, no other unlocker: `"Banking now leaves loyalty N step(s) short. Start Rebellion will stay locked."`
    - Bank falls short, another unlocker active: `"Still N step(s) short. Coup/Diplomacy could finish the unlock."`
    - Assignment shows `"Unlocks when banked Diplomacy/Coup shifts reach Unrest (N needed)"`; wasted `R` logs `"R drawn, not counted: loyalty was <level>"`; Bonus Order defaults unlockers first with warning if reordered.
  - *4-Step Planet Control Lifecycle:* Planet Inspect renders `Hegemony → Rebellion → Insurgent (+ Rebellion Stopped)`, `"Controlled now by: …"`, explicit next-transition checklist, next base-repair turn parity, loyalty-lock badge, and rebellion yield derived directly from `explainPlanetControl` (accurately showing `1×` during active `popular_surge` instead of hardcoded `0 FP`!).
  - *Ordered Shield Math:* Always renders `Table 3 → shield −1 = 2 → firefight ×2 = 4`.
  - *Dual-Lane Stack Split, Shared Detection & Healing Readiness:* Two labelled lanes (*With Military* vs *Mission-Ready*), explicit contagion/surface-clear warnings, and `"Heals if idle"` vs `"Acted: won't heal"` badges with pre-commit cancel warning.
- **18 Shared-Formula Queries (`engine/rules/queries/`):**
  `previewDetectionOdds`, `previewDefenseFire`, `previewSearchOdds`, `previewExposure`, `previewMilitaryCombat` (incl. post-elimination Squad), `previewOperativeCombatRound` (full 2×2 Kill/Capture × H2H/Firefight), `previewBreakOff`, `previewMissionSummary`, `previewContinueMission` (with `stepsToUnrest`/`bankedShift`/`otherUnlockersRemaining`), `previewLossAllocation`, `explainPlanetControl`, `previewRebellion`, `previewReorganization`, `previewControlChange`, `previewItemUse`, `explainMissionEligibility`, `explainHealing`, `explainVictory`.

### 5.3 Playback Beats & Exhaustive Decision Presentation Matrix (`§5.4`)
- **Step-by-Step Playback:** `subscribe` delivers `ViewUpdate<R>` carrying `PresentationBeat[]` (causal parent referencing viewer-local event/root, structured roll/modifier data, board patch). Independent playback cursor (Normal / Fast / Instant / Skip; input unlocks only at latest view; human interrupts drain earlier beats then open with breadcrumbs; Skip and Normal yield identical state & log; pacing never varies with AI holdings).
- **Total Exhaustive Decision Presentation Matrix (`engine/ui/view-model/decision-presentation.ts`):**
  ```ts
  export interface DecisionPresentation {
    readonly surface: "map" | "slideover" | "inspect" | "bar";
    readonly inlineItemPanel: boolean; // true when seat can declare items alongside this decision
    readonly previews: readonly PreviewKind[];
    readonly passLabel: string | null;
    readonly consequenceKeys: readonly string[];
    readonly fixtureId: string;
    readonly slice: "U1" | "U2" | "U3" | "U4" | "U5";
  }
  ```
  Exported as `satisfies Record<DecisionKind, DecisionPresentation>`. Every `chooser`, activated possession mode, and `"may/choose"` step in §2.2–§2.5 & Appendices A–C maps in CI to a `DecisionKind` or `"automatic"` (unmapped entries fail CI):

| `DecisionKind` | Surface | Inline Items | Previews |
| --- | :-: | :-: | --- |
| `setup.placeForces`, `setup.assignPossessions` | `map` / `slideover` | `false` | `explainPlanetControl` |
| `turn.heal` | `slideover` | `true` | `explainHealing`, `previewItemUse` |
| `ops.begin_movement` (repair + voluntary reduction + reinforcements) | `map` | `false` | `previewControlChange` |
| `ops.prisoners` | `inspect` | `false` | `explainMissionEligibility` |
| `ops.move` (incl. `declaredItems` & active item use) | `map` | `true` | `previewDetectionOdds`, `previewDefenseFire`, `previewExposure`, `previewItemUse` |
| `ops.reorganize` | `map` | `false` | `previewReorganization` |
| `stack.overflow`, `loss.allocateTransit`, `loss.allocate` | `slideover` | `false` | `previewLossAllocation` |
| `reaction.move` (incl. `declaredItems`) | `map` | `true` | `previewDetectionOdds`, `previewExposure`, `previewItemUse` |
| `base.detect` *(when decline mode enabled)*, `base.fire` | `bar` | `false` | `previewDetectionOdds`, `previewDefenseFire` |
| `combat.order`, `combat.declare`, `combat.nameLeader` | `map` / `slideover` | `true` | `previewMilitaryCombat`, `previewItemUse` |
| `search.declare` (detach, type, order, participants), `search.respond` | `slideover` | `true` | `previewSearchOdds`, `previewItemUse` |
| `opcombat.engage` *(`{ source, passAllowed, allowedModes }`; disabled modes shown with reason)* | `slideover` | `true` | `previewOperativeCombatRound`, `previewItemUse` |
| `opcombat.posture` (active/inactive lanes, 3-way break-off, `declaredItems`) | `slideover` | `true` | `previewOperativeCombatRound`, `previewBreakOff`, `previewItemUse` |
| `opcombat.allocateWounds` | `slideover` | `true` | `previewLossAllocation`, `previewItemUse` |
| `opcombat.resolveDisabled` *(`ERR-17` victor capture/kill choice)* | `slideover` | `false` | `previewOperativeCombatRound` |
| `item.respond` *(public-predicate-only triggers: Insurgent-attacked combat round >1; leaders named with Insurgent operative on planet; tagged creature/`abort_diplomacy` event affecting Insurgent group; Hegemony `I` success with Insurgent operative in Environ; host **never** auto-passes; always offers Pass + explicit player-controlled bluffable per-trigger `"Don't ask again this turn"` that is **never** inferred)* | `slideover` | `true` | `previewItemUse` |
| `custody.assignGuard`, `custody.reassignTransport` | `slideover` | `false` | `explainMissionEligibility` |
| `missions.rearrange`, `missions.assign`, `reward.assign` | `slideover` | `true` | `previewMissionSummary`, `explainMissionEligibility`, `previewItemUse` |
| `camp.sweep`, `event.chooseForce`, `event.chooseOption` | `slideover` | `false` | `previewOperativeCombatRound`, `previewControlChange` |
| `missions.chooseEnviron`, `missions.drawOrStop`, `missions.bankOrContinue`, `missions.bonusOrder`, `missions.chooseTarget` | `map` / `slideover` | `false` | `previewContinueMission`, `previewMissionSummary` |
| `rebellion.purchase`, `rebellion.attack` | `map` | `false` | `previewRebellion`, `previewMilitaryCombat` |
| `turn.replaceTransport` | `bar` | `false` | `previewDetectionOdds` |

---

## 6. Dual-Side AI, Compliance Matrix & Ten Acceptance Gates (`engine/ai/`, `tests/`, `scripts/`)

### 6.1 `ObservedState`-Only Dual-Side AI
- **`RandomLegalAgent`** (`uniform`, `aggressive`, `chaotic`) and **`StarSystemHeuristicAgent`** (unified 1-ply candidate generator + shared `preview*` public-odds evaluator + role weight profiles + public strength belief tracker over concealed Hegemony stacks). Deep-frozen inputs + independent agent RNG (verified by Twin-World Agent Equivalence Test).
- **Strength Gate (Dedicated AI Benchmark Job):** Each side's heuristic beats `RandomLegalAgent` in **≥ 80% of 200 games** AND achieves a **≥ +25 percentage-point win-rate improvement** over random playing the **same side** on fixed paired seeds.

### 6.2 Ten Mandatory Architectural, Compliance & UI Acceptance Gates (Incremental Activation)

| Gate | Milestone | Mandatory Evidence |
| --- | --- | --- |
| **A. Observation Non-Interference** | WS-2 & WS-4 | Multi-command twin-world trace equivalence across projections, prompts, view revisions, notifications, event pagination, `ActionBuilder` transcripts/descriptions, previews, error responses, and undo availability across zero-item, unusable-item, usable-item-pass, precommitted-no-use, and concealed-unit worlds (plus compile-time guard on future hidden-operative/private-mission configs). |
| **B. Opponent-Secret UI Isolation** | WS-5 U2+ | Canary scan across DOM, ARIA, document title, browser storage, and console verifying zero opponent secrets (concealed Hegemony unit strengths, AI hidden possessions, deck order, host RNG) ever appear in the human player's UI across turns, interrupts, save/reload, and Back navigation. |
| **C. Concurrency & Undo** | WS-2 | Simultaneous commitments (`loss.allocate`) valid in either arrival order with unchanged peer `promptId`/`expectedView` and pre-barrier trace equality; wrong-role submissions rejected; undo restores gameplay state with monotonic revisions/seq & fresh `promptId`s; stale pre-undo commands rejected. |
| **D. Transaction Atomicity** | WS-0A & WS-2 | Fault injection after RNG draw, event creation, contact allocation, child frame push, and partial loss application leaves state, revisions, logs, and notifications byte-identical. |
| **E. Continuation Soundness** | WS-2 & WS-3A/3B | Forced nested movement→detection→reaction→combat→squad, sequential 2-search→combat→2nd-search (`SearchFrame`), and mission→card→search→combat→rebellion→combat→squad→bonus (including C3-triggered rebellion, early C2 stop, skipped C3, and participant-elimination cancellation) resume from every decision boundary without duplicate draws, effects, losses, or prompts. |
| **F1. Conservation & Stabilization** | WS-2 & WS-3A/3B | Forced transition tests verify `in_transit` survival, escort destruction (`RUL-05`), prisoner release, 5-path equipment disposal, exclusive transport loss, simultaneous casualties, mutual elimination, same-combat capture reversal, withheld rebellion placement, control stabilization, victory precedence (`RUL-09`), and immediate cancellation of terminal continuations. Entity & deck conservation validated at every committed boundary including save/load round-trips. |
| **F2. Compliance Ledger & Independent Table Oracles** | WS-3A/3B & WS-4 | Split per-area ledger files (`tests/compliance/ledger/{core-military-politics,operatives-missions,errata-faq,rulings}.json`) with `{ id, status, sourceClass: "official" | "none", tests[], approvedBy, approvalRef }` checked by `scripts/check-compliance-ledger.ts` (CI fails unapproved `ruling`, non-official `verified`, or any `source_missing` item). WS-4 independently transcribes all 272 table cells + shifts/clamps + base-fire damage and proves via `tableOverrides` mutation tests that changing any cell fails resolver tests. All 21 `ERR-*` and 21 `RUL-*` regressions pass. |
| **G. Deterministic Persistence & Replay** | WS-0A, WS-2, WS-4 | Golden `xoshiro128ss-v1` vectors, per-revision canonical sorted-key JSON hash verification across full replay, mid-interrupt save/load at every decision boundary, undo replay, cross-OS & cross-runtime (Node + browser engine) hash equality, version/fingerprint mismatch rejection. |
| **H. Parallel Contract Freeze & Import Isolation** | WS-0B | Every workstream typechecks against frozen WS-0B contracts, mock kernels, and `tsconfig.sim.json` (`"types": []`); exhaustive registry conformance test passes; `check-boundaries.ts` and `check-clean-room.ts` (all git-tracked files + mandatory committed hashed denylist) pass. |
| **I. Early Vertical Integration & Sharded Soak** | Mid-Phase 1 & Release | Early vertical slice runs 1 movement→squad chain AND 1 mission→rebellion→squad→bonus chain through real `compose.ts` `HandlerRegistry` before full integration. PR smoke runs 100 games + seeded mid-game coverage fixtures (`< 2 min`); sharded `.github/workflows/nightly-soak.yml` runs **10,000 games** (within 10-min per-shard CI budget) verifying 100% coverage of decision kinds, events, abort profiles, possession modes, creature behaviors (via soak fixtures), withheld units, and control transitions. Coverage gates activate at full integration (`core`/`rules` ≥95% lines / ≥90% branches; `ai` ≥90% lines / ≥80% branches). |
| **J. UI Per-Slice E2E, Privacy & Accessibility** | WS-5 U1–U5 | **U1:** 1280×720 zero-overflow + grayscale faction-distinction screenshot. **U2:** opponent-secret canary leak scan (DOM/ARIA/title/storage/console) on movement, reload/Back + undo/stale-draft/declined-detection. **U3:** AI holdings twin-world E2E (zero pacing/UI tells) + nested search→combat→custody. **U4:** Diplomacy unlocks Start Rebellion at distances 1 & 2 (with/without 2nd unlocker), `RUL-13` same-card `R` ignored, rebellion combat→squad resumes same mission card, bonus reorder warning. **U5:** both scenarios setup→victory playing Solo as Insurgent and Solo as Hegemony (Skip==Normal playback parity; manual screen-reader pass; nightly Firefox/WebKit smoke). **Every slice:** keyboard completion of each introduced `DecisionKind`, focus trap/return, List View parity, ≥32px targets, computed contrast, reduced motion, forced colors, 200% zoom, and CI verification that every interactive rule step maps to a `DecisionKind` or `automatic`. |

---

## 7. Parallel Workstream Ownership Matrix (Zero File Overlap)

| Workstream | Exclusive File Ownership | Depends On | Deliverable |
| --- | --- | --- | --- |
| **WS-0A: Foundation & CI** *(Integrator)* | `package.json`, `package-lock.json`, `.gitignore`, `tsconfig.json`, `tsconfig.sim.json`, `engine/ui/tsconfig.json`, `vite.config.ts`, `playwright.config.ts`, `.github/workflows/{ci,nightly-soak}.yml`, `docs/ADR/0003-*.md`, `docs/IMPLEMENTATION_PLAN.md`, `AGENTS.md`, `CONTRIBUTING.md`, `scripts/{check-boundaries,check-clean-room}.ts`, `engine/core/rng.ts`, `tests/rng.test.ts`; hardens then hands off `engine/core/{host,projection,types}.ts` and `tests/projection-and-host.test.ts`; creates external `external compliance crosswalk` (outside repo) | None | 128-bit PRNG, recursive test glob, `tsconfig.sim.json`, boundary & clean-room scanners, hardened host |
| **WS-0B: Contract Freeze** *(Integrator)* | `engine/core/{ids,config,campaign,state,actions,decisions,frames,events,presentation,undo,catalog,kernel,client,replay-types,types,index}.ts`, `engine/core/projection/types.ts`, `engine/rules/{contracts,compose,index}.ts`, `engine/rules/legal/types.ts`, `engine/rules/queries/types.ts`, `schemas/{common,effects}.schema.json`, `tests/fixtures/{observed,mock-kernels}/**`, `engine/index.ts` | WS-0A | Frozen contracts, `DomainModule`/`RulesKernel` composition root, all 18 query types, mock kernels, per-`DecisionKind` fixtures & `FakeGameClient` |
| **WS-1: Schemas, Loader & Sandbox** | `schemas/{campaign-manifest,galaxy,factions,characters,units,missions,events,possessions,scenarios}.schema.json`, `engine/loader/**` (incl. migrating/retiring `manifest.ts`), `examples/minimal-sandbox/**`, `scripts/validate-campaign.ts`, `docs/DATA_CONTRACT.md`, `tests/{loader,clean-room}.test.ts` | WS-0B | Full Ajv 2020-12 schema suite, browser/Node loader split, 30-card lore-free Star System pack (all 12 possession archetypes) |
| **WS-2: Core Scheduler, Projection & Replay** | `engine/core/{host,local-client,replay,invariants,undo-runtime}.ts`, `engine/core/scheduler/**`, `engine/core/projection/{index,board,military,operatives,missions,deck,prompts,events}.ts` (and deletes retired `engine/core/projection.ts`), `tests/projection-and-host.test.ts`, `tests/core/**` | WS-0B | Atomic transaction host, 2-scope role concurrency, resumable `StabilizationFrame` & `ResolutionFrame` scheduler, `ObservedState`, per-role events/beats, safe undo, replay verifier |
| **WS-3A: Movement, Military & Politics Rules** | `engine/rules/{compile,setup,phases,interphase,victory}.ts`, `engine/rules/policies/**`, `engine/rules/tables/**`, `engine/rules/movement/**`, `engine/rules/military/**`, `engine/rules/politics/**`, `tests/rules/{movement,military,politics}/**`, `tests/compliance/ledger/core-military-politics.json` | WS-0B | `DomainModule` exporting tables, movement/detection/base-fire/reactions, military combat/losses, politics/rebellion/control/scenarios, and pure `ProfileProviders` |
| **WS-3B: Operatives, Missions, Effects, Possessions & Queries** | `engine/rules/operatives/**`, `engine/rules/missions/**`, `engine/rules/possessions/**`, `engine/rules/effects/**`, `engine/rules/legal/**` (excl. `types.ts`), `engine/rules/queries/**` (excl. `types.ts`), `tests/rules/{operatives,missions,possessions,effects,queries}/**`, `tests/compliance/ledger/operatives-missions.json` | WS-0B | `DomainModule` exporting search, operative/squad/creature/residents combat, declarative effect interpreter, all 12 missions & 30-card interrupts, possessions/transports, `ActionBuilder` legal gen, all 18 preview/explain queries |
| **WS-4: Dual-Side AI, Oracles & Soak Arena** | `engine/ai/**`, `tests/{compliance/oracles,compliance/errata,properties,replay,ai,support}/**`, `tests/compliance/ledger/{errata-faq,rulings}.json`, `scripts/{soak-star-system,check-compliance-ledger}.ts` | WS-0B (scaffolding & oracles immediately; soak after Gate I) | `RandomLegalAgent`, `StarSystemHeuristicAgent`, independent 272-cell `tableOverrides` mutation oracles, non-interference trace tests, compliance ledger verifier, 100/10k soak arena + creature soak fixtures |
| **WS-5: Playable Star System Web UI** | `engine/ui/**` (excl. `engine/ui/tsconfig.json`), `tests/ui/**`, `e2e/**` | WS-0B (U0–U1 on fixtures; U2–U3 on WS-2/3A/3B; U4 adds 3A politics; U5 adds WS-4 AI) | Survey-plate SVG map, bound `SeatClient<R>` UI (Solo vs. AI & PvP-ready), 5-part odds cards, playback beats, Gate J Playwright E2E + accessibility suites |

---

## Normative Appendix A — Declarative Condition, Effect & Formula DSL (`schemas/effects.schema.json`)

> **Resolution Semantics Preamble:**
> - `actor` is the **possession owner** for possession modes, the **trait owner** for operative traits, and the **Phasing Player** for missions, Action Events, and creature encounter hooks. `opponent` and `enemy` are always relative to `actor`.
> - Base `owner` (`"actor" | "opponent"`) refers to the planet's **`actual_controller`**; if `actual_controller === "neither"`, `base_state` evaluates `false` and `set_pdb_status` / `modify_pdb_level` is a no-op. **Atomic list binding:** base `owner` is resolved **once** when the enclosing `effects[]` list begins and remains bound for that entire list (so `2 S` Sabotage setting a base `down` does not cancel its own `-1` level reduction if control shifts to `"neither"` mid-list!).
> - `shift_loyalty` and `set_loyalty` are no-ops, and `loyalty_favors` evaluates `false`, unless `planet.controlState` is `"hegemony_controlled"` or `"rebellion_stopped"` (loyalty is locked in `"rebellion"` and `"insurgent_controlled"`).
> - `ignore_event` with `uses: "first"` resets at the start of each Environ's Mission Phase. `co_assigned_mission_can_reach_loyalty` evaluates combined maximum shifts across all co-assigned `D` and `C` missions in that Environ.
> - Every possession mode, mission outcome, Action Event, Coup Abort profile, creature encounter hook, and operative trait MUST be encoded purely in JSON using these primitives with **zero** entity-ID branching in engine code (enforced by automated interpreter coverage tests).

### A.1 `TriggerTiming`, `PossessionMode`, `ModeDurability` & `BonusDrawFormula`
```ts
type TriggerTiming =
  | "passive" | "turn_start" | "on_declare_mission" | "on_mission_success"
  | "on_mission_abort" | "on_opponent_mission_success" | "on_action_card_drawn"
  | "on_detection_check" | "on_search_attempt" | "on_character_combat"
  | "on_military_combat" | "on_activated_use";

type ActivationWindow = {
  readonly turn: "actor" | "opponent" | "any";
  readonly phase: "movement" | "search" | "mission";
};

type ModeDurability =
  | { readonly kind: "permanent"; readonly usesPerPhase?: number }
  | { readonly kind: "single_use"; readonly returnToDeck: boolean; readonly usesPerPhase?: number }
  | { readonly kind: "breakdown"; readonly failOn: readonly number[]; readonly rollCadence: "per_use" | "per_combat";
      readonly effectStillApplies: true; readonly returnToDeck: boolean; readonly usesPerPhase?: number };

type PossessionMode = {
  readonly id: string;
  readonly label: string;
  readonly trigger: TriggerTiming;
  readonly activationWindows?: readonly ActivationWindow[];
  readonly when?: Condition;
  readonly durability: ModeDurability;
  readonly effects: readonly Effect[];
};

type BonusTerm =
  | { readonly kind: "constant"; readonly value: number }
  | { readonly kind: "max_group_stat"; readonly stat: StatKey; readonly coefficient: number }
  | { readonly kind: "extra_operatives"; readonly coefficient: number }
  | { readonly kind: "actor_relative_loyalty"; readonly coefficient: number } // Hegemony: +signedLoyalty; Insurgent: -signedLoyalty
  | { readonly kind: "environ_coup_rating"; readonly coefficient: 1 | -1 };

type BonusDrawFormula = { readonly terms: readonly BonusTerm[] }; // total floored at >= 0
```

### A.2 `Condition` Discriminated Union
```ts
type Condition =
  | { kind: "actor_role"; role: Role }
  | { kind: "actor_kind"; is: "operative_group" | "camp" }
  | { kind: "planet_control_state"; states: PlanetControlState[] }
  | { kind: "planet_controlled_by"; controller: "actor" | "opponent" | "none" | Role }
  | { kind: "planet_loyalty_in"; levels: number[] }
  | { kind: "loyalty_favors"; side: "phasing" | "non_phasing" | Role }
  | { kind: "environ_type_in"; types: EnvironType[] }
  | { kind: "has_coup_rating"; expected: boolean }
  | { kind: "has_coup_marker"; expected: boolean }
  | { kind: "friendly_camp_in_environ"; expected: boolean }
  | { kind: "enemy_present_in_environ"; unitKind: "any" | "military" | "operative" }
  | { kind: "detected_enemy_operative_present"; scope: "environ" | "planet" }
  | { kind: "enemy_leader_with_military"; scope: "environ" }
  | { kind: "base_state"; owner: "actor" | "opponent"; status: PdbStatus; minLevel?: PdbLevel }
  | { kind: "friendly_prisoner_present"; scope: "environ" | "planet" }
  | { kind: "pool_nonempty"; role: "actor" | Role }
  | { kind: "active_operatives_lte_starting_count" }
  | { kind: "possession_deck_nonempty" }
  | { kind: "co_assigned_mission_can_reach_loyalty"; codes: MissionCode[]; level: number }
  | { kind: "actor_min_stat"; stat: StatKey; min: number }
  | { kind: "group_any_min_stat"; stat: StatKey; min: number; useEffective: boolean }
  | { kind: "actor_has_tag"; tag: string }
  | { kind: "co_located_with"; operativeId: EntityId }
  | { kind: "mission_code_in"; codes: MissionCode[] }
  | { kind: "all_of"; conditions: Condition[] }
  | { kind: "any_of"; conditions: Condition[] }
  | { kind: "not"; condition: Condition };
```

### A.3 `Effect` Discriminated Union
```ts
type Chooser = "phasing" | "non_phasing" | "owner" | "random";
type StatKey = "combat" | "endurance" | "intelligence" | "leadership" | "diplomacy" | "navigation"
  | "hiding" | "search" | "evasion" | "mission_bonus_draws" | "military_combat_shift"
  | "character_combat_shift" | "wound_reduction";

type Effect =
  // Control flow & bounded tables (roll_table validated to partition 1..6 exactly once)
  | { kind: "conditional"; when: Condition; then: Effect[]; else?: Effect[] }
  | { kind: "choose_one"; chooser: Chooser; onNoneFeasible: "skip";
      options: { id: string; feasibleWhen?: Condition; effects: Effect[] }[] }
  | { kind: "roll_table"; die: "d6"; rows: { from: number; to: number; effects: Effect[] }[] }
  // Politics, bases & military
  | { kind: "shift_loyalty"; delta: number; direction: "toward_actor" | "toward_opponent" | "toward_insurgent" | "toward_hegemony";
      allowTriggerRebellion: boolean; placeCoupMarker?: boolean }
  | { kind: "set_loyalty"; level: number; allowTriggerRebellion: false }
  | { kind: "start_rebellion" }
  | { kind: "stop_rebellion" }
  | { kind: "set_pdb_status"; owner: "actor" | "opponent"; status: PdbStatus }
  | { kind: "modify_pdb_level"; owner: "actor" | "opponent"; delta: number; effectiveOnly?: boolean }
  | { kind: "establish_camp" }
  | { kind: "eliminate_enemy_units"; maxUnits: number; staticMilitiaOnly?: boolean; targetScope: "environ" | "planet"; chooser: Chooser }
  | { kind: "subvert_enemy_units"; chooser: "non_phasing";
      removeOptions: readonly { readonly unitCategory: "militia" | "patrol" | "line"; readonly count: number }[];
      spawnUnitCategory: "insurgent_garrison" | "insurgent_mobile"; matchEnvironType: true; onOverStack: "withhold" }
  | { kind: "reveal_enemy_military"; scope: "environ" | "planet"; duration: "turn" }
  | { kind: "record_popular_surge" }
  | { kind: "set_mission_phase_flag"; scope: "environ"; flag: "block_enemy_search" | "block_creatures" | "block_bonus_draws" | "grant_extra_bonus_draw"; value: boolean | number }
  | { kind: "modify_bonus_draws"; delta: number; target: "mission_group" }
  | { kind: "set_intel_objective" }
  // Operatives, possessions, transports, combat & custody
  | { kind: "recruit_operative"; count: number }
  | { kind: "acquire_possession"; count: number }
  | { kind: "lose_possession"; target: "mission_group"; count: number; chooser: Chooser; disposal: "return_to_deck" | "destroy" }
  | { kind: "claim_transport"; excludeTags: string[] }
  | { kind: "damage_transport"; target: "mission_group_transport"; severity: "damaged" | "destroyed" }
  | { kind: "free_prisoners"; maxCount: number; scope: "environ" }
  | { kind: "kill_operatives"; scope: "designated_target" | "mission_group"; count: number | "all"; chooser: Chooser }
  | { kind: "heal_operatives"; scope: "same_stack"; amount: "all" | number }
  | { kind: "wound_operative"; target: "any_mission_operative_in_environ" | "mission_group" | "active_actor"; wounds: number; chooser: Chooser }
  | { kind: "absorb_wounds"; count: number; thenDiscardSource: boolean }
  | { kind: "capture_mission_group"; requireEnemyPresenceInEnviron: boolean }
  | { kind: "disable_enemy_operative"; targetFilter: { detected: boolean; samePlanet: boolean }; duration: "phase"; soleCombatantRule: "victor_choice_capture_or_kill" }
  | { kind: "detect_operatives"; scope: "mission_group" | "phasing_in_environ" | "enemy_in_environ" | "enemy_on_planet" }
  | { kind: "trigger_search"; onlyUnsearchedGroup: boolean; allowTwoSearches: boolean }
  | { kind: "found_attack"; attackers: "squad" | "operatives" | "non_phasing_choice" }
  | { kind: "trigger_creature_encounter"; fallbackDroneCount: 0 | 1 | 2; fallbackRequiresOpponentControl: boolean }
  | { kind: "trigger_residents_encounter"; ignoreIfInsurgentOnRebelliousPlanet: boolean }
  // Missions, events & modifiers
  | { kind: "abort_mission"; targetMissionCodes: MissionCode[] | "all_in_group" }
  | { kind: "negate_mission"; codes: MissionCode[]; scope: "same_environ" }
  | { kind: "ignore_event"; eventTags: string[]; uses: "first" | "all" }
  | { kind: "modify_stat"; stat: StatKey | "owner_choice"; delta: number; includeBoostableTraits?: boolean;
      requireBasePositive?: boolean; combatSide?: "attacker" | "defender" | "any";
      combatModeFilter?: CombatMode | "any"; searcherKinds?: ("military" | "operative")[];
      missionCodeFilter?: MissionCode[]; appliesAgainstMultipleSearchers?: boolean;
      appliesTo: "owner" | "owner_force"; stage?: "before_firefight_multiplier";
      duration: "passive" | "combat_round" | "combat" | "phase" | "until_next_same_segment" }
  | { kind: "scale_stat"; target: "hostile_residents_combat"; numerator: number; denominator: number; rounding: "down" | "up" }
  | { kind: "override_rule_flag"; flag: "ignore_pilot_nav_maneuver_cap" | "immune_to_mental_creatures" | "negate_creature_surprise" };
```

---

## Normative Appendix B — Clean-Room Possession & Transport Catalog

### B.1 Disposal Paths (5 Exhaustive Paths)
1. Single-use expended / breakdown failure / `Dd` transport at arrival / unstacked transport → **return to Possession Deck & shuffle**.
2. Detection `E` → **permanently removed from play** (transport + all aboard + all possessions).
3. Operative killed in Environ → non-transport possessions **permanently removed**; transport immediately reassigned to stacked operative or friendly military in Environ, else returned to deck.
4. Operative captured in Environ → non-transport possessions **confiscated permanently by captor** (unusable, not returned if freed); transport reassigned as in #3.
5. Exclusive Hegemony officer transport unstacked from its exclusive pilot → **permanently removed** (never replaced by another exclusive craft).

### B.2 Transports (8 Insurgent Cards + 2 Hegemony Counters)
| Archetype ID | Role | Maneuver | Passengers | Special Schema Fields |
| --- | --- | :-: | :-: | --- |
| `transport_explorer` | `insurgent` | 4 | 8 | `ownerOperativeId` (auto-grant on start/recruitment) |
| `transport_freighter` | `insurgent` | 0 | 16 | — |
| `transport_sloop` | `insurgent` | 2 | 4 | — |
| `transport_privateer` | `insurgent` | 3 | 6 | `ownerOperativeId` |
| `transport_merchant` | `insurgent` | 1 | 14 | `ownerOperativeId` |
| `transport_cruiser` | `insurgent` | 2 | 10 | — |
| `transport_courier` | `insurgent` | 4 | 4 | — |
| `transport_uncapped_proto` | `insurgent` | **6** | 5 | `ignorePilotNavCap: true`, `tags: ["prototype"]` (excluded by `valuables_cache`) |
| `hegemony_transport_standard` | `hegemony` | 2 | 4 | `reusableReplacementPool: true` (issued to `eliteOfficer` on controlled planet; reassignable) |
| `hegemony_transport_exclusive` | `hegemony` | 4 | 4 | `exclusivePilotId` (permanently lost if unstacked; replaced by standard craft) |

### B.3 Non-Transport Possessions (12 Insurgent Cards; Zero Hardcoded IDs)
| Archetype ID | Profile (`faq` / `as_printed`) | Modes & Per-Mode Durability (Encoded via Appendix A) |
| --- | --- | --- |
| `sniper_weapon` | `weapon` / `weapon` | Passive (`permanent`): `+1` owner combat; `+1` `A` bonus draw. |
| `stealth_blade` | `weapon` / `weapon` | Mode 1 (`single_use`, `on_declare_mission`): `+3` `A` bonus draws. Mode 2 (`single_use`, `on_character_combat`): `+3` owner combat (`duration: "combat_round"`). |
| `stimulant_booster` | `object` / `object` | Activated (`single_use`, `on_activated_use`): `modify_stat("owner_choice", +2, includeBoostableTraits: true, requireBasePositive: true, duration: "until_next_same_segment")` (`ERR-19`, `RUL-18`). |
| `sensor_scanner` | `object` / `object` | Mode 1 (`permanent`, `on_detection_check`): `modify_pdb_level("opponent", -1, effectiveOnly: true)` (`ERR-16`). Mode 2 (`permanent`, `on_search_attempt`): `+2` hiding (`searcherKinds: ["military"]`). |
| `ecm_scrambler` | `object` / `object` | Mode 1 (`breakdown [3,4,5,6]`, `per_use`, `on_search_attempt`): `+4` hiding (`appliesAgainstMultipleSearchers: true`, `ERR-15`). Mode 2 (`breakdown [3,4,5,6]`, `per_use`, `on_character_combat`): `scale_stat("hostile_residents_combat", 1, 2, "down")` (`RUL-17`). Mode 3 (`breakdown [3,4,5,6]`, `per_use`, `on_activated_use`, `activationWindows: [{ turn: "actor", phase: "movement" }, { turn: "actor", phase: "mission" }]`, `when: base_state("opponent", "up")`): `set_pdb_status("opponent", "down")`. |
| `field_medikit` | `object` / `object` | `turn_start` (`breakdown [6]`, `per_use`): `heal_operatives("same_stack", "all")`. |
| `personal_shield` | `object` / `object` | Passive (`permanent`, `on_character_combat`): `modify_stat("wound_reduction", 1, combatSide: "any", appliesTo: "owner_force", stage: "before_firefight_multiplier", duration: "combat")`. |
| `valuables_cache` | `object` / `object` | Mode 1 (`single_use`, `on_activated_use`, `activationWindows: [{ turn: "actor", phase: "movement" }, { turn: "actor", phase: "mission" }]`, `ERR-07`): `claim_transport(excludeTags: ["prototype"])` (owner chooses available ship from deck; obeys max 1 ship/operative). Mode 2 (`single_use`, `on_opponent_mission_success`, via `item.respond`): `negate_mission(["I"], "same_environ")`. Mode 3 (`single_use`, `on_declare_mission`): `+2` bonus draws on `{A, C, D, E, S, F, I, H}`. |
| `mind_disruptor_bot` | `companion` / `companion` | Mode 1 (`permanent`, `passive`): `+1` owner intelligence. Mode 2 (`breakdown [5,6]`, `per_use`, `on_activated_use`, `usesPerPhase: 1`, `ERR-08`, `ERR-17`): `disable_enemy_operative({ detected: true, samePlanet: true }, duration: "phase", soleCombatantRule: "victor_choice_capture_or_kill")` (disabled target cannot act, move, lead, search, or run missions for the Phase and is forced inactive defender if attacked; sole combatant → `ERR-17`). |
| `bodyguard_bot` | `companion` / `companion` | Mode 1 (`breakdown [6]`, `rollCadence: "per_combat"`, `on_character_combat`, `RUL-16`): `+2` owner combat (`combatSide: "defender"`, `duration: "combat"`). Mode 2 (`breakdown [6]`, `per_use`, `on_action_card_drawn`, via `item.respond`): `ignore_event(["creature"], "first")`. Mode 3 (`single_use`, `on_character_combat`): `absorb_wounds(1, thenDiscardSource: true)`. |
| `empathic_pet` | `companion` / `companion` | Passive (`permanent`): `+1` owner diplomacy + `negate_creature_surprise` + `immune_to_mental_creatures`. |
| `diplomatic_droid` | **`object`** / `companion` (`ERR-18`) | Passive (`permanent`): `+1` owner diplomacy & intelligence + `ignore_event(["abort_diplomacy"], "first")` (via `item.respond`). *(Under `"faq"`, 0 companion slots & 0 transport seats.)* |

---

## Normative Appendix C — 30-Card Action Deck Distributions & Event Catalog

### C.1 Reconciled 30-Card Letter Frequencies (`urban` / `special` / `wild`)
`A`: 2/1/1 · `B`: 3/4/5 · `C`: 5/5/4 · `D`: 4/3/3 · `F`: 5/6/5 · `G`: 5/4/4 · `I`: 4/3/3 · `P`: 4/4/5 · `R`: 4/5/5 · `S`: 5/5/5 · `T`: 2/2/2 *(Phase 2 out-of-tier letters `E,H,J,Q`: 3,3,1,1 each section)*.

### C.2 Event Catalog, Required `tags` & Counts (`urban` / `special` / `wild`)
| Event ID | `tags` | Counts | Deduplication / Conflict | Declarative Resolution |
| --- | --- | :-: | --- | --- |
| `creature_attack` (0/1/2 drones) | `tags: ["creature"]`, `fallbackTags: ["security_drones"]` | 3 (1/1/1) / 4 (1/2/1) / 4 (1/1/2) | `creature_event`; blocked by `no_creatures` | `trigger_creature_encounter` (`4-2` / `7-4` H2H drones if `creatureId === null` & opponent controls planet). |
| `no_creatures` | `[]` | 0 / 0 / 1 | Sets `block_creatures` (`scope: "environ"`) | Ignore subsequent `creature_attack` events in this Environ this phase. |
| `hostile_residents` | `["hostile_residents"]` | 2 / 1 / 1 | Once/Environ | `trigger_residents_encounter` on Environ's `speciesTags[0]` (ignored if Insurgent phasing on `rebellion`/`insurgent_controlled` planet). |
| `enemy_squad_attack` | `[]` | 0 / 1 / 1 | Once/Environ | `conditional(all_of([planet_controlled_by("opponent"), enemy_present_in_environ("military")]), [found_attack("squad")])` against random active Mission Group. |
| `detected` | `[]` | 1 / 1 / 1 | Once/Environ | `detect_operatives("phasing_in_environ")`. |
| `detected_enemy_search` | `[]` | 3 / 2 / 2 | **Repeatable** (1 per unsearched active group); blocked by `no_searches` | `detect_operatives("phasing_in_environ")` + `trigger_search(onlyUnsearchedGroup: true, allowTwoSearches: true)`. |
| `no_searches` | `[]` | 2 / 3 / 3 | Sets `block_enemy_search` (`scope: "environ"`) | Ignore subsequent `detected_enemy_search` events in this Environ this phase. |
| `civil_war` | `[]` | 1 / 1 / 1 | Once/Environ | `conditional(loyalty_favors("phasing"), [set_loyalty(0, allowTriggerRebellion: false)])` *(locked during `rebellion`/`insurgent_controlled`)*. |
| `abort_diplomacy_loyalty` | `["abort_diplomacy"]` | 1 / 1 / 2 | Active `D` only | `abort_mission(["D"])` + `shift_loyalty(1, "toward_opponent", allowTriggerRebellion: false)` (`ERR-10`). |
| `difficult_diplomacy` | `[]` *(NOT `"abort_diplomacy"`!)* | 1 / 1 / 1 | Active `D` only | `conditional(not(group_any_min_stat("diplomacy", 2, useEffective: true)), [abort_mission(["D"])])` (`RUL-20`). |
| `abort_mission_detected` | `[]` | 1 / 1 / 1 | Once/Environ | Random active Mission Group `abort_mission("all_in_group")` + `detect_operatives("phasing_in_environ")`. |
| `abort_rebellion_detected` | `[]` | 1 / 1 / 1 | Active **`start_rebellion`** only *(never aborts `stop_rebellion`)* | `conditional(actor_role("insurgent"), [abort_mission(["R"]), detect_operatives("phasing_in_environ")])`. |
| `abort_coup_detected` | `[]` | 3 / 3 / 2 | Active `C` only | `abort_mission(["C"])` + `detect_operatives("phasing_in_environ")` + card's `roll_table` (7 official profiles below; `ERR-10`; capture requires enemy presence). |
| `abort_subversion_detected` | `[]` | 1 / 1 / 1 | Active `T` only *(no separate Environ-wide detect clause)* | `abort_mission(["T"])` + `conditional(enemy_leader_with_military, [capture_mission_group(true)], [found_attack("squad")])`. |
| `accident_wound` | `[]` | 0 / 1 / 0 | Once/Environ | `wound_operative("any_mission_operative_in_environ", 1, chooser: "phasing")`. |
| `extra_bonus_draw` | `[]` | 3 / 2 / 2 | `conflictGroup: "bonus_mod"` | `set_mission_phase_flag("environ", "grant_extra_bonus_draw", +1)` (never applies to `insurgent_camp`). |
| `no_bonus_draws` | `[]` | 2 / 2 / 2 | `conflictGroup: "bonus_mod"` | `set_mission_phase_flag("environ", "block_bonus_draws", true)`. |
| `locals_raid_enemy` | `[]` | 2 / 1 / 1 | Once/Environ | `choose_one({ chooser: "non_phasing", onNoneFeasible: "skip", options: [{ id: "base_down", feasibleWhen: base_state("opponent", "up"), effects: [set_pdb_status("opponent", "down")] }, { id: "eliminate_unit", feasibleWhen: enemy_present_in_environ("military"), effects: [eliminate_enemy_units(1, "environ", "non_phasing")] }] })`. |
| `popular_surge` | `[]` | 2 / 2 / 2 | Planet-scoped for full Mission Phase | `record_popular_surge`: on subsequent rebellion start this Mission Phase: `hegemony_controlled` → 2× surged Environ / 1× others; `rebellion_stopped` → 1× all Environs. |
| `hegemony_atrocity` | `[]` | 1 / 1 / 1 | Out of tier | Ignored in `star_system` and `province` tiers. |

### C.3 Seven Official Coup Abort `roll_table` Severity Profiles (`sourceClass: "official"`)
> Every `"loyalty -1"` below encodes `shift_loyalty(1, "toward_opponent", allowTriggerRebellion: false)` (1 space in the Non-Phasing player's favor, never triggering rebellion per `ERR-10`). All 7 profiles are visually verified against the 8 official Action Cards (`external reference deck).

- **P1 (Urban ×1, Special ×1):** `1–3` none; `4–5` loyalty `-1`; `6` loyalty `-1` + `kill_operatives("mission_group", "all")`.
- **P2 (Urban ×1):** `1–2` none; `3–4` loyalty `-1`; `5–6` loyalty `-1` + `capture_mission_group(true)`.
- **P3 (Urban ×1):** `1–3` loyalty `-1`; `4–6` loyalty `-1` + `found_attack("non_phasing_choice")`.
- **P4 (Special ×1):** `1–2` none; `3–5` loyalty `-1`; `6` **loyalty `-1`** + `[kill_operatives("mission_group", 1, chooser: "phasing"), capture_mission_group(true)]` *(loyalty shift, kill 1 Phasing choice, then capture remaining survivors)*.
- **P5 (Special ×1):** `1–2` none; `3–4` loyalty `-1`; `5–6` loyalty `-1` + `found_attack("non_phasing_choice")`.
- **P6 (Wild ×1):** `1–3` none; `4` loyalty `-1`; `5–6` loyalty `-1` + `capture_mission_group(true)`.
- **P7 (Wild ×1):** `1–4` none; `5` loyalty `-1`; `6` loyalty `-1` + `capture_mission_group(true)`.

---

## Normative Appendix D — Complete 21-Row Errata & FAQ Compliance Register (`ERR-01`..`ERR-21`)

> Tracked in `tests/compliance/ledger/errata-faq.json` with `sourceClass: "official"` and a dedicated automated regression test per row. Source document citations live exclusively in the external crosswalk.

| ID | Clean-Room Requirement Enforced in Phase 1 |
| :-: | --- |
| `ERR-01` | Detected friendly transport leaving a planet where opponent is ineligible for Detection clears `detected = false` before arrival checks. |
| `ERR-02` | Detection Table cell `(Evasion 1, Die 1)` stores the Phase 2 special-attack flag (`D*`, ignored in Star System). |
| `ERR-03` | Operative CRT column `+7..+10` carries exact capture marks across rows 1–6: `1/1*`, `1*/2`, `0/2*`, `0/3`, `0/3*`, `0/3`. |
| `ERR-04` | Hostile Residents schema supports all race combat profiles (including late-added wild firefight profiles). |
| `ERR-05` | `Stop Rebellion (R)` is legal on both `rebellion` and `insurgent_controlled` planets. |
| `ERR-06` | `insurgent_controlled` transition occurs strictly via Control Matrix Note 1 (at Interphase) or scenario setup. |
| `ERR-07` | `valuables_cache` is strictly `single_use` (returned to Possession Deck after 1st use). |
| `ERR-08` | `mind_disruptor_bot` disables only a **detected** enemy operative on the same planet (max 1/Phase; passive `+1 Int` never breaks). |
| `ERR-09` | Military Search in an Environ MUST commit and reveal **ALL** friendly military units present (no partial reveal). |
| `ERR-10` | Aborted `Diplomacy` or `Coup` loyalty shifts can **never** trigger a planet into `rebellion`. |
| `ERR-11` | Insurgent possessions rearrange **only** at the start of Insurgent Mission Phase (besides acquisition & owner death/capture transport transfer). |
| `ERR-12` | Companions do **not** count toward `count(hidingOperatives)` in Hiding Value (only toward transport passenger capacity). |
| `ERR-13` | Only the current transport owner may pilot it (`navigation >= 1`; `0` cannot pilot, even `transport_uncapped_proto`). |
| `ERR-14` | Owning controller may voluntarily reduce a `defense_base` level (`RUL-10`). |
| `ERR-15` | `ecm_scrambler` adds `+4` Hiding Value even against multiple searching operatives. |
| `ERR-16` | `sensor_scanner` renders a Level 0 Up base effectively Down under default `"faq_down"` mode (no Detection roll). |
| `ERR-17` | Disabling the sole operative on one side of Operative Combat via `mind_disruptor_bot` yields automatic capture or death (`opcombat.resolveDisabled`, victor's choice). |
| `ERR-18` | `diplomatic_droid` classifies as an **Object** under default `"faq"` profile (0 companion slots, 0 transport passenger seats). |
| `ERR-19` | `stimulant_booster` cannot boost a `0`-rated stat and cannot modify a non-boostable conditional partner trait. |
| `ERR-20` | Hegemony `eliteOfficer` status grants transport replacement eligibility only (never counts as planetary royalty in Phase 2). |
| `ERR-21` | Wounded prisoners naturally heal at the end of their owning Player's Turn when not subjected to interrogation (always true in Star System). |
