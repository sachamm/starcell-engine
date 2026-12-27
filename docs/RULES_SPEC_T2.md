# Normative Rules Specification — Tier 2: Province & Relocatable Hidden HQ (`RULES_SPEC_T2`)

> **Scope:** Authoritative clean-room specification for **Milestone 2A (`tier: "province"`)** and the shared opt-in **`hqMode: "relocatable_extension"`** Hidden HQ subsystem. Extends Tier 1 Star System rules without breaking any Tier 1 invariant.

---

## 1. Hierarchical Turn, Setup & Phase State Machine

The state machine tracks `(gameTurn, strategicStage, playerTurnOrdinal, turnSlot, activeRole, phase, segment, interruptStack)` where `playerTurnOrdinal` is a **match-wide monotonic counter** (`1, 2, 3, ...`, never resetting across Game Turns) and `turnSlot` is `1` (Insurgent) or `2` (Hegemony).

### 1.1 Province Setup Sequence
1. Starting Force Point (`FP`) unit purchases and deployment (`province.purchaseUnits`, `province.deployReinforcements`).
2. Planetary Defense Base (`PDB`) initialization and optional scenario overrides.
3. Character and possession placements (`setup.placeForces`, `setup.assignPossessions`).
4. **Secret HQ Selection** (`hq.setupSelect`, if `hqMode !== "disabled"`): Insurgent privately selects an HQ-eligible environ (not in a forbidden system, not a population homeworld, not a secret-bearing planet).

### 1.2 Per-Game-Turn Authoritative Sequence
1. **Reinforcements, Force Points & Deployment:** Scenario reinforcements arrive (respecting capital restrictions, off-map entry routes including eligible off-map elite reinforcements, and force-pool limits); starting/turn FP purchases and PDB upgrades execute (`province.purchaseUnits`, `province.upgradePdb`, `province.deployReinforcements`).
2. **Insurgent Player Turn (`turnSlot: 1`):**
   - Active Healing (`turn.heal`)
   - **Interplanetary Military Movement** (`space.move`, `space.hyperjump`, `space.recoverDrift`, `space.loadTransport`, `space.unloadTransport`, `space.transferCharacters`) — with immediate orbital entry/exit interception (`space.interceptEntryExit`) **AND** stationary orbital interception window (`space.interceptStationary`, when `allowStationaryOrbitalInterception === true`) ordered strictly **before** Space Combat.
   - **Military Space Combat** (`space.declareBattle`, `space.nameLeader`, `space.combatPosture`, `space.allocateLosses`, `space.fleetDetachAttack`, `space.rakeFire`).
   - **Character Movement** — starts with optional **`hq.initiateRelocation`** window (strictly at start of Insurgent Character Movement when `hqMode === "relocatable_extension"`; Phase Rail displays static label `"HQ Transit Init"` unconditionally whenever `hqMode === "relocatable_extension"`). Ship-by-ship detection rolls apply.
   - **Surface Military Movement & Landings** (`landing.surfaceMove`, `landing.blockadeSelect`, `landing.determinedAssault`, `ops.move`, `ops.reorganize`).
   - **Enemy Reaction** (`reaction.move`).
   - **Environ Military Combat** (`combat.order`, `combat.declare`, `combat.nameLeader`, `loss.allocate`).
   - **Orbit Reorganization** (`space.reorganizeOrbit`) — clears interception status, regroups orbital stacks, resolves temporary PDB suppression.
   - **Opposing Search (Hegemony searches):** Ordinary operative/military searches (`search.declare`, `search.respond`) **plus** public-legality **HQ Sweep** (`hq.sweep`, when `hqMode === "relocatable_extension"`).
   - **Active Missions (one environ at a time):** Start-of-phase atomic possession/transport rearrangement (`missions.rearrange`) & possession repair (`province.repairPossession`) → Camp Sweep (`camp.sweep`) → Mission Assignment (`missions.assign`, incl. `province.summonSovereign` and `province.orbitalRescue`) → Ordinary Draws → Bonus Draws → Environ Reshuffle → Natural Activity-Based Healing.
   - **End of Insurgent Player Turn:** If `hqMode === "relocatable_extension"`, decrement `cooldownRemainingPlayerTurns` by `1` (floored at `0`).
3. **Hegemony Player Turn (`turnSlot: 2`):**
   - Mirrors Province sequence (no `hq.initiateRelocation`, no `camp.sweep`, transport-only `missions.rearrange`, Opposing Search by Insurgent, Hegemony Activity-Based Healing, end-of-turn `turn.replaceTransport`).
4. **End-of-Hegemony-Player-Turn Control Checkpoint, Cleanup & Victory Evaluation:**
   - **Strict Sub-Step Order (`recheck → victory → decrement`):**
     1. **Relocation Completion & Destination Recheck** (if `hqMode === "relocatable_extension"` and HQ is `in_transit`): recheck destination eligibility; if eligible, roll arrival detection and complete transit; if ineligible, fail safely without arrival roll.
     2. **Planet Control Conversions & Unspent-FP Expiry / Cleanup:** Unspent Province Force Points expire (no Galactic upkeep in Tier 2). Control conversions (`in_rebellion` + `insurgent_only|none` + PDB `up` → `insurgent_state`, triggering Insurgent-control domino check) resolve strictly before victory evaluation.
     3. **Victory Evaluation:** Evaluate scenario `VictoryConditionAST` predicates and schedules in `terminalPrecedence` order.
     4. **End-of-Player-Turn Cooldown Decrement:** If `hqMode === "relocatable_extension"`, decrement `cooldownRemainingPlayerTurns` by `1` (floored at `0`).

---

## 2. Space Operations, Orbital Detection, Landings & Determined Assault

### 2.1 Hyperjump & Drift
- Shortest weighted route over `spaceRoutes` (`jumpDistance` + `hazardModifier`).
- Navigation check compares minimum stack `navigationRating` (with stack size penalties, leader/exceptional-movement declarations, and independent personal transport rules) against route difficulty.
- Two Drift states: `minor_drift` and `deep_drift`. Compulsory next-turn recovery (`space.recoverDrift`); `deep_drift` restricts legal recovery destinations.

### 2.2 Exact Orbital Detection Posture & Strength Rules
- **Operational Level 1–2 PDB (`up`):** Retains normal exceptional damage (`Dd`) and destruction (`E`) outcomes on the Detection Table.
- **Operational Level 0 PDB (`up`):** Downgrades exceptional damage/destruction outcomes to ordinary detection (`D`). Each complete group of `3` eligible orbital strength points grants `+1` leftward column shift (`2 → 3` marks first shift).
- **`down` or absent PDB:** Requires **`5` eligible orbital strength points** to establish equivalent Level 0 detection (exceptional outcomes downgraded to `D`), plus **`+1` leftward shift per additional complete `3` eligible orbital strength points** (`5 / 8 / 11` thresholds; `7` strength = `+0` shift).
- **Scanner `-1` PDB Shift:** Turns Level 0 `up` into effectively `down` (`5` needed) and turns Level 0 `down` into **doubly suppressed**, requiring **`10` eligible orbital strength points** for Level 0 detection and **`13`** for the first leftward shift (`12 → 13` boundary).
- **Interceptor Exclusion:** Intercepting orbital forces are **strictly excluded** from orbital detection strength contribution.
- **Mandatory Boundary Test Set:** `0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13`.

### 2.3 Interception, Space Combat, Raking, Carriers & Landings
- **Interception:** Whole-stack commitment; consumes interceptor for the turn; separate interceptions aggregate; **no voluntary reinforcement** of an active interception stack (uncommitted reserves remain available for later moving enemy stacks).
- **Space Combat Ordering:** Mandatory intercepted battles → survivor release → optional subsequent battle (`space.declareBattle`, mutually exclusive with PDB attack). Space leadership uses `spaceLeadership`.
- **Raking Fire (`space.rakeFire`):** One-sided per crossing (distinct from Tier 1 two-way `base.fire`); survivors continue movement.
- **Carriers & Transport:** Loaded ground units are excluded from space combat and destroyed if their carrier is lost. Characters in space may transfer to or accompany any military unit with which they began the turn stacked (`space.transferCharacters`).
- **Landings (`landing.surfaceMove`, `landing.blockadeSelect`):** Separate surface move; `1-for-1` orbital blocking where the **mover** selects which units are blocked.
- **Fleet-Detachment Detection Attack (`space.fleetDetachAttack`):** Uses shield differential, withdrawal rules, and single-round damage resolution.
- **Determined Assault (`landing.determinedAssault`):** Attacker-only declaration; requires every participating attacking unit to have strength `>= 3`; grants a **`+2` column favorable odds shift**; **doubles losses for BOTH sides**; **excludes PDB targets**.

---

## 3. 3-Family Star-Faring Domino, Sovereigns, Homeworlds & Repair

1. **3-Family Star-Faring Domino Propagation:** Triggered by:
   - *(Family 1)* A **single qualifying Diplomacy or Coup mission resolution** shifting loyalty `>= 2` spaces;
   - *(Family 2)* Rebellion start or stop;
   - *(Family 3)* Insurgent planet-control acquisition.
   Models propagation direction, `populationHomeworlds` exceptions, provincial capital protection, multi-population worlds, duplicate-target deduplication, and delayed secondary cascades.
2. **Sovereigns:** Regional activation threshold, alignment eligibility, local recruitment bonus, immediate loyalty shift without triggering rebellion, immobility and mission restrictions, pre-activation assassination eligibility, and removal upon capture.
3. **Homeworlds & Royalty:** Multiple `homePlanetIds` per character, `royalAffiliationIds` bonuses, overlap rules, and leadership bonuses.
4. **Possession Repair (`province.repairPossession`):** Executed at start of Mission Phase; navigation vs. intelligence check; per-item and per-repairer caps; elite repair; damaged ship movement restrictions; non-repairable and trait exceptions.

---

## 4. Normative `relocatable_extension` Hidden HQ Specification

### 4.1 Eligibility, Cost & Timing
- **Eligibility:** Any HQ-eligible environ **unoccupied by Hegemony military units** (not in a forbidden system, not a population homeworld, not an active secret planet; prior sweeps do **not** bar an environ) reachable by `>= 1` friendly personal transport piloted by its owner with `navigation >= 1`.
- **Cost:** `2` Force Points (Tier 2 Province) or `4` Insurgent Resource Points (Tier 3 Galactic). Debit is **private to Insurgent** and **non-refundable** on interruption or failed destination recheck.
- **Initiation:** Strictly at start of **Insurgent Player Turn → Character Movement** (`hq.initiateRelocation`).
- **Transit:** HQ enters `in_transit(destinationSite)` while physically remaining at origin (searchable and attackable at origin until completion). Hegemony entry/combat at origin prior to completion interrupts transit.
- **Completion & Destination Recheck:** Strictly at the **immediately following Hegemony Player Turn's Control Checkpoint, BEFORE victory evaluation**. Destination eligibility is rechecked; if ineligible, relocation fails safely (HQ stays at origin, interruption cooldown applies, cost not refunded, **no** arrival detection roll, **no** destination confirmation, **no** additional Hegemony notice).

### 4.2 Match-Wide Cooldown Ordinal & Exact Sub-Step Order
- Set at initiation to **`4` Player Turns** (Tier 2) or **`8` Player Turns** (Tier 3) on the match-wide `playerTurnOrdinal` (`nextEligiblePlayerTurnOrdinal = initiationPlayerTurnOrdinal + 4` [T2] / `+ 8` [T3]).
- On interruption or failed destination recheck, replace remaining cooldown with **`2` Player Turns** (Tier 2) or **`4` Player Turns** (Tier 3).
- Decremented by `1` at the end of **every** Player Turn (floored at `0`).
- **Exact End-of-Hegemony-Player-Turn Order:** `(1) destination recheck & completion → (2) victory evaluation → (3) cooldown decrement by 1`.

### 4.3 Exact HQ Sweep Formula (`hq.sweep`)
- **Public Legality:** Legal for Hegemony during **Hegemony's Opposing Search phase** in **any publicly HQ-eligible environ** where Hegemony has eligible searchers — regardless of whether detected characters or the HQ are present (zero legality oracle).
- **Execution Modes:** Character search (auto-detects searchers even on failure) OR all-in military search (reveals and commits all friendly military units in the environ). Consumes that search group's search for that environ in that phase.
- **Formula:** Resolved on the standard Search Table applying `environ.searchModifier` against target hiding value:
  $$\text{EffectiveHiding} = \text{environ.hidingCapacity} + \text{hqConcealmentModifier} \quad (\text{default } \text{hqConcealmentModifier} = +2)$$
- **Outcomes:** Success when HQ is present reveals HQ (`hqRevealed = true`); failure (or absence) emits uniform `negative_hq_search(environ, publicSearchStrength)`. Ordinary operative searches never reveal the HQ.

### 4.4 2×4 Detected Relocation Matrix
Departure detection rolls at **initiation**; arrival detection rolls at **completion strictly AFTER destination recheck passes**.

| Prior HQ Disclosure | Neither Detected | Departure Only Detected | Arrival Only Detected | Both Detected |
|---|---|---|---|---|
| **Previously Unrevealed (`hqRevealed === false`)** | Silent; `hqRevealed = false` | Generic `detected_transport_departure(originPlanetId)` + standard pilot/transport detection; `hqRevealed = false` | Generic `detected_transport_arrival(destinationPlanetId)` + standard pilot/transport detection; `hqRevealed = false` | Both generic planet-level sightings; `hqRevealed = false` (no exact environ confirmation) |
| **Previously Revealed (`hqRevealed === true`)** | Silent clear at completion (`hqRevealed = false` before victory eval); zero Hegemony update; prior immutable facts preserved | Departure sighting at initiation; upon successful completion `hqRevealed` stays `true` & appends immutable `"HQ confirmed at <environ>, T<n>"` (preserving earlier facts) | Upon successful completion `hqRevealed` stays `true` & appends immutable `"HQ confirmed at <environ>, T<n>"` (preserving earlier facts) | Departure sighting at initiation; upon successful completion `hqRevealed` stays `true` & appends immutable `"HQ confirmed at <environ>, T<n>"` (preserving earlier facts) |

### 4.5 Tier 2 HQ Destruction Rule
In Tier 2 Province (`relocatable_extension`), HQ destruction is **permanent**: it cancels any active relocation transit and permanently prohibits HQ-origin Force Point deployments, while leaving standard scenario-declared non-HQ Force Point purchases and local uprising militia unaffected.

---

## 5. Tier 2 / Milestone 2A Pure Queries (`11`) & `DecisionKind`s (`27`)

### 5.1 Eleven Tier 2 / Milestone 2A Pure Queries (`engine/rules/queries/`)
1. `previewHyperjump`
2. `previewOrbitalInterception`
3. `previewSpaceCombat`
4. `previewRakingFire`
5. `previewOrbitalLanding`
6. `previewDeterminedAssault`
7. `previewDominoCascade`
8. `previewRepairCheck`
9. `previewHqRelocation` *(shared M2A HQ query)*
10. `previewHqDisclosure` *(shared M2A HQ query)*
11. `previewHqSweep` *(shared M2A HQ query)*

### 5.2 Twenty-Seven Tier 2 / Milestone 2A `DecisionKind`s
`province.purchaseUnits`, `province.upgradePdb`, `province.deployReinforcements`, `space.move`, `space.hyperjump`, `space.recoverDrift`, `space.interceptEntryExit`, `space.interceptStationary`, `space.declareBattle`, `space.nameLeader`, `space.combatPosture`, `space.allocateLosses`, `space.fleetDetachAttack`, `space.rakeFire`, `space.reorganizeOrbit`, `space.loadTransport`, `space.unloadTransport`, `space.transferCharacters`, `landing.surfaceMove`, `landing.blockadeSelect`, `landing.determinedAssault`, `province.repairPossession`, `province.summonSovereign`, `province.orbitalRescue`, `hq.setupSelect`, `hq.initiateRelocation`, `hq.sweep`.

---

## 6. Tier 2 Mission-by-Mission Acceptance Matrix

*Inherits all 12 Tier 1 missions (`S`, `D`, `R` [Start/Stop], `C`, `I`, `F`, `A`, `B`, `T`, `G`, `P`), adding Tier 2 domino hooks on `D`, `C`, `R` and the two Tier 2 operational missions below:*

| Mission | Code | Allowed Roles | Draw Mode | Bonus Attribute | Eligibility & Special Rules | Acceptance Criteria |
|---|---|---|---|---|---|---|
| **Summon Sovereign** | `E` | `insurgent`, `hegemony` | `environ_size` | `diplomacy` | Regional activation threshold; alignment eligibility; never triggers rebellion on attempt, abort, or failure; sovereign is immobile and removed on capture | Activation threshold check, alignment check, zero rebellion trigger on abort/failure, immediate loyalty shift without domino cascade |
| **Orbital Prisoner Rescue** | `F` (orbital variant) | `insurgent` | `bonus_only` | `navigation` (pilot) | Max **1 orbital rescue per planet/orbit per Mission Phase**; requires 1 personal transport + owner pilot (`navigation >= 1`) + passengers; failure triggers detection, combat, and retreat | Enforces 1/planet/phase cap, `bonus_only` draw mode, pilot nav bonus, failure detection/combat/retreat chain |
