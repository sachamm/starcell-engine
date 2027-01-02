# Normative Rules Specification — Tier 2: Province & Relocatable Hidden HQ (`RULES_SPEC_T2`)

> **Scope:** Authoritative clean-room specification for **Tier 2 (`tier: "province"`)** and the shared opt-in **`hqMode: "relocatable_extension"`** Hidden HQ subsystem, as ratified in [ADR 0005](ADR/0005-province-contracts.md). Extends Tier 1 Star System rules without breaking any Tier 1 invariant or golden replay.

---

## 1. Hierarchical Turn, Setup, Recurring FP & Phase State Machine

The state machine tracks `(gameTurn, strategicStage, playerTurnOrdinal, turnSlot, activeRole, phase, segment, interruptStack)` where `playerTurnOrdinal` is a **match-wide monotonic counter** (`0` during Setup; increments by `+1` once on entry to each player's `reinforcements_and_fp`: `1, 2, 3, ...`, never resetting across Game Turns) and `turnSlot` is `1` (Insurgent) or `2` (Hegemony).

### 1.1 Province Setup Sequence (`gameTurn: 1`, `playerTurnOrdinal: 0`)
1. **Hegemony Sets Up First:**
   - Fixed `startingForces` deploy separately from purchasable starting Force Points (`setup_fp`) and do **not** consume match-lifetime `purchasedCaps`.
   - Hegemony spends `setup_fp` (`province.purchaseUnits` → `province.deployReinforcements`) on **military units only** (`province.upgradePdb` is rejected during setup for both roles), deploying in controlled planets' Environs or Orbit Boxes while obeying stacking limits, elite/specialist caps, `environAffinity`, and mobility/orbit eligibility.
   - **Anti-Lockout HQ Setup Feasibility Guard:** Whenever `hqMode !== "disabled"`, every Hegemony setup placement MUST preserve **`>= 1` unoccupied geographically HQ-eligible environ**.
   - **Mandatory Spending Without Deadlock:** Hegemony setup spending is mandatory **only while at least one legal, affordable, deployable purchase exists** within remaining `setup_fp`; when `0` legal affordable deployable purchases remain (e.g., exhausted pool, saturated surfaces, or HQ anti-lockout), setup completes cleanly via mandatory Pass / auto-advance.
2. **Insurgent Sets Up Second (and Takes Player Turn 1 First):**
   - Fixed `startingForces` (declaring explicit `environType` on multi-terrain templates) and `setup_fp` deploy on starting Insurgent-controlled or rebelling planets (obeying `environAffinity`, Environ `size`, mobility/orbit eligibility, `resourceStarred`, and **no Insurgent elites** from `setup_fp`).
   - **Zero-Controlled-World Fallback Policy (`provinceSetup.insurgentZeroControlledStartPolicy`):** When a scenario begins with `0` Insurgent-controlled planets, setup obeys the declared policy (`"off_map_entry_turn1" | "designated_planets" | "reject"`), using `startingInsurgentDeploymentPlanetIds` when `"designated_planets"` is selected or staging into `off_map_reserve` for Turn 1 off-map entry when `"off_map_entry_turn1"` is active.
   - Starting camps (if any), characters, transports, `2` random non-ship setup possession draws (`"setup"` RNG domain), and possession assignments resolve (`setup.placeForces`, `setup.assignPossessions`).
   - **Secret HQ Selection (`hq.setupSelect`, if `hqMode !== "disabled"`):** Insurgent privately selects an unoccupied HQ-eligible environ (guaranteed non-empty by the anti-lockout guard).
3. **Setup-to-Turn-1 Transition:** Unspent `setup_fp` for both roles **expires to `0`** upon leaving Setup (never carries into Turn 1 `off_map_fp` for PDBs or HQ relocation).

### 1.2 Recurring Province FP Income & Per-Game-Turn Authoritative Sequence

Province tier does **not** execute Galactic province taxation. Every Province scenario declares **`provinceSetup.recurringFpSchedule`**:
- **`mode: "scenario_schedule"` (canonical Province baseline):**
  - `hegemony`: `{ turn1, perTurnAfterTurn1, overridesByTurn? }` — accrued at the start of Hegemony `reinforcements_and_fp`. Spent on military units (deployed on **any controlled Provincial Capital and/or configured Central Government Seat**; unit FP is forfeited only when neither is controlled) or Hegemony PDB improvements (still legal when `capitalLossLocksPdbPosture === false`).
  - `insurgent`: `{ turn1, preBurstPerTurn?, burstTurn?, perTurnAfterTurn1?, perTurnAfterBurst?, allowedEntrySystemIds, overridesByTurn? }` — **`preBurstPerTurn` defaults to `0`** for turns strictly between Turn 1 and `burstTurn.turn`; when `burstTurn` is omitted, **`perTurnAfterTurn1`** governs every turn `>= 2`; when `burstTurn` is present, **`perTurnAfterBurst`** governs every turn `> burstTurn.turn`. Accrued into `off_map_fp` at the start of Insurgent `reinforcements_and_fp`; spent on off-map military units (`urban` / `wild` only, elites permitted, staged in `off_map_reserve` with `committedEntryOrders`), **all** Insurgent PDB improvements (`place_up` / `raise_level`, including the rebellion PDB placement exception), or private HQ relocation (`2 FP`).
- **`mode: "controlled_planet_fp_sum"` (optional custom scenario mode):** Integer floor sum of `planet.forcePointValue` across planets controlled by that role at the start of its `reinforcements_and_fp`, with optional `cap` and `turn1Zero`.
- **Treasury & Ledger Lifetimes:** Unspent `economy.forcePointsByRole` expires to `{ insurgent: 0, hegemony: 0 }` and `economy.pdbUpgradesThisTurn` resets to `{}` strictly at **`control_checkpoint_cleanup` step (a)** before rebellion conversions. `economy.purchasedCaps` is **match-lifetime** and never resets per turn.

#### Player Turn 1 — Insurgent (`turnSlot: 1`, `playerTurnOrdinal += 1` on `reinforcements_and_fp` entry)
1. **`reinforcements_and_fp`:** Accrue recurring `off_map_fp` and scheduled reinforcements (retrying oldest `deferredReinforcements` first, withholding pool-exhausted counts, and deferring unplaceable counts without debiting pool). Atomic purchase-to-deployment feasibility guard runs before debiting FP or pool. Off-map purchases stage into `off_map_reserve` with persisted `committedEntryOrders`; compulsory hyperjump entry executes in Segment 1.
2. **`active_healing`:** Active healing (`turn.heal`) legal in Environs, Orbit Boxes, and (when `driftAllowsMaintenanceActions === true`) Drift.
3. **`interplanetary_movement` (Segment 1):**
   - Immediately after `active_healing`, execute **`placeWithheldRebellionUnits`** once per Player Turn for the active role, releasing `status === "withheld"` rebellion/subversion units into their originating Environ whenever shared `computeEnvironStackingUsage(units, originId, role) < envDef.size` (counting `on_map` non-`specialist_ambush` units plus `loaded_cargo` aboard friendly transports in that Environ; ordered strictly by numeric `creationOrdinal`, never forfeited; projected publicly via `ObservedStateV2.withheldUnits`).
   - Snapshot `startOfTurnMilitaryUnitIds` (sorted by numeric `creationOrdinal`) and `driftRecoveryEligibleStackIds` (`enteredPlayerTurnOrdinal < playerTurnOrdinal`).
   - Pre-move `space.loadTransport` and `space.transferCharacters` (bounded by `preMoveLedger`).
   - Mandatory `space.recoverDrift` for eligible military stacks.
   - Compulsory hyperjump entry of staged `off_map_reserve` batches using `committedEntryOrders` (consuming Segment 1 movement entitlement and setting `enteredPlayerTurnOrdinal = playerTurnOrdinal` on drift).
   - Intra-system `space.move` and inter-system `space.hyperjump`, with immediate `space.interceptEntryExit`, raking fire, and temporary Hegemony hyperjump reveal grants (unless `useConcealedNav2` is declared and locked across Segment 1 via `concealedNav2DeclaredThisSegment`). Marks accompanying operatives `movedWithMilitaryThisOperationsPhase = true`.
4. **`stationary_interception`:** Executes `space.interceptStationary` strictly between Segment 1 and Segment 2 iff `allowStationaryOrbitalInterception === true`.
5. **`space_combat` (Segment 2):** Evaluates every Orbit Box with eligible combat (see §2.3; resets `openFleetBattleFoughtPlanetIds` at Segment 2 end).
6. **`hq_transit_init`:** Static `"HQ Transit Init"` rail slot rendered unconditionally for both viewers under `hqMode === "relocatable_extension"`; Insurgent executes `hq.initiateRelocation` or passes.
7. **`character_movement` (Segment 3):** Mandatory `space.recoverDrift` for eligible **undamaged** personal ships (unescorted damaged ships are exempt); intra-system `ops.move` and inter-system `space.hyperjump` (including mandatory off-map personal entry orders), with departure/arrival detection and Fleet Detachment on `*`. Operatives with `movedWithMilitaryThisOperationsPhase === true` cannot move in Segment 3.
8. **`surface_movement_and_landings` (Segment 4):** `landing.surfaceMove` supports two branches: **(A) Orbital Descent** (`in_orbit` + `unintercepted` + `unitCanDescendFromOrbitToSurface` only, with public-contingency blocking and Raking Fire) and **(B) Same-Planet Surface-to-Surface Move** (`on_map` mobile military unit, at most one `landing.surfaceMove` per unit per Segment 4; zero orbital blocking, zero raking, no `base.fire` on Province).
9. **`enemy_reaction` (Segment 5):** Non-Phasing `reaction.move` to any other Environ on the same planet or its unintercepted Orbit Box. Orbit-origin personal transports may carry `passengerIds` (surface-origin remains zero-passenger); military-unit reactions allow `1` unit + `<= 1` attached leader (`leadership >= 1`) + `0` escort transports. Orbit-origin military reactions apply blocking/raking when `corrections.orbitalReactionBlockingAndRaking === true`; independent personal transports undergo orbital detection and Fleet Detachment on eligible `*`.
10. **`environ_military_combat` (Segment 6):** Non-phasing free `space.unloadTransport` before strength freezes. Province ground combat requires positive effective ground strength on both sides, enforces `specialist_ambush` attack bar / zero mixed-stack strength / voluntary loss-soak exclusion / auto-wipeout before squad checks, applies Hegemony elite `special`-Environ shift cancellation, accepts summoned sovereign leaders (`groundLeadership >= 1`), computes effective `groundLeadership` in exact `BigInt`, supports `landing.determinedAssault` (`-2` left, `2×` both-side losses) and `VAR-EO-02`, rolls **two independent CRT dice** (`attackerRoll`, `defenderRoll`), and includes military-stack-attached summoned sovereigns in post-elimination squad combat. End of Segment 6 executes the `T2-RUL-09` HQ destruction check.
11. **`orbit_reorganization` (Segment 7):** Compulsory dissolution of interception stacks to `<= 2` side stacks (`orbitalStackKind -> "unintercepted"`) and resolution of temporary PDB suppression (`down` iff Phasing holds `>= 1` surface military unit on planet, else restore `up`).
12. **`opposing_search`:** Unified public search budget (Hegemony searches; `hasElite` `+2` Squad Combat or `VAR-EO-03` profile chart; `specialist_ambush` immediate mutual wipeout on any successful military or character search finding opposing operatives; public-legality `hq.sweep` strictly when `hqMode === "relocatable_extension"`).
13. **`active_missions`:** Start-of-phase `province.repairPossession` (Environ, Orbit, Drift) and atomic `missions.rearrange` → Insurgent `camp.sweep` → `missions.assign` (including Mission `E` → `province.summonSovereign` and Mission `J` → `province.orbitalRescue`; Tier 3 `H`/`Q` barred) → Ordinary Draws → Bonus Draws → Single-Pass `creationOrdinal` Mission Cleanup → Environ Reshuffle.
14. **`end_of_player_turn`:** Natural healing for resting active-role operatives (`!actedThisTurn`) and summoned sovereigns (`!performedActiveActionThisTurn`) in Environs, Orbit, undisturbed Prisoners, and (if `driftAllowsMaintenanceActions`) Drift; then clear `actedThisTurn`, `performedActiveActionThisTurn`, `itemRespondOptOutsByRole`, `searchedThisTurn`, and per-turn ledgers for **both** roles; **decrement HQ cooldown by `1` (floored at `0`) strictly when `turnSlot === 1`**.

#### Player Turn 2 — Hegemony (`turnSlot: 2`, `playerTurnOrdinal += 1` on `reinforcements_and_fp` entry)
Mirrors the Province sequence: accrues Hegemony recurring FP (deployed on controlled Capital and/or Central Seat during `reinforcements_and_fp`), omits `hq_transit_init` and `camp.sweep`, uses transport-only `missions.rearrange`, runs `turn.replaceTransport` at end of turn, and does **not** decrement HQ cooldown in `end_of_player_turn` (deferred to `control_checkpoint_cooldown`).

#### Resumable End-of-Hegemony Control Checkpoint (`province_control_checkpoint`)
Executes in strict resumable sub-step order:
1. **`control_checkpoint_recheck`:** HQ destination recheck and arrival/completion resolution (`0` RNG if failed; 2×4 matrix).
2. **`control_checkpoint_cleanup`:**
   - **(a)** Expire `economy.forcePointsByRole` to `{ insurgent: 0, hegemony: 0 }` and reset `economy.pdbUpgradesThisTurn` to `{}` **before** rebellion conversions.
   - **(b)** Freeze candidate `rebellion` planets in **campaign manifest declaration order** (chained rebellions never convert in the same checkpoint).
   - **(c)** Iterate frozen converting planets in **manifest declaration order**, completing **all** originating Family 3 Domino triggers first, then resolving chained rebellions (manifest declaration order) via `RebellionSpawnFrame` (`rebellion.purchase`, local FP untouched by treasury expiry) + `RebellionCombatSequenceFrame` + independent Family 2 Domino triggers.
3. **`control_checkpoint_victory`:** Evaluate `end_of_hegemony_player_turn` and `end_of_game_turn` instant predicates on every completed Game Turn; gate `endOfGameScoring` strictly on `turnDeadline`.
4. **`control_checkpoint_cooldown`:** Decrement HQ cooldown by **exact `1`** (once-only across interrupts/restores, completing Hegemony's Player Turn decrement) → increment `gameTurn` → Slot 1 `reinforcements_and_fp`.

---

## 2. Space Operations, Orbital Detection, Space Combat, Landings & Determined Assault

### 2.1 Hyperjump, Drift & Damaged-Transport Policy
- **Route Difficulty (`D`):** Arbitrary positive integer shortest weighted path `D = Σ(jumpDistance + hazardModifier)` computed in **exact `BigInt` arithmetic** (including `OffMapEntryRouteDef` composition `totalDifficulty = entryJumpDistance + entryHazardModifier + internalDifficulty >= 1`, even on same-system off-map entry). Deficit `D - N` is computed in `BigInt` and clamped only when indexing the 10-band chart.
- **Roll & 10-Band Chart:** If `N > D`, safe arrival (`0` RNG). If `N <= D`, roll `1d6 + (D - N)` on `"movement"` domain:
  `<=1: 1 (minor_drift)` | `2–4: – (arrived)` | `5: 1` | `6: –` | `7: 2 (deep_drift)` | `8: 1` | `9: 2` | `10: 1D` | `11: 2D` | `>=12: 2E`.
  `previewHyperjump` returns 6 joint outcome probabilities (`arrived`, `minor_drift`, `deep_drift`, `minor_drift_damage`, `deep_drift_damage`, `deep_drift_disaster`) summing to `1.0`.
- **Signed Stack Navigation (`computeMilitaryHyperjumpProfile`):**
  - *Ordinary / mixed military stack (`n >= 1` ordinary mobile units, excluding cargo, characters, and `specialist_ambush`):* `N = (useConcealedNav2 ? 2 : min(ordinaryMobile.spaceCombat)) - max(0, n - L)` (signed/unclamped; `L = 4` with space leader, else `3`). `1D`/`2D` eliminates `min(1, n)` ordinary units; `2E` eliminates `ceil(n / 2)` ordinary units.
  - *All-specialist stack (`0` ordinary mobile units, `k >= 1` `specialist_ambush` units):* `N = useConcealedNav2 ? 2 : min(specialists.navigationRating)`, `stackPenalty = 0`, zero operative/transport escorts permitted; `1D`/`2D` eliminates `min(1, k)` specialists, `2E` eliminates `ceil(k / 2)` specialists.
- **Temporary Hegemony Hyperjump Reveal Grant:** Non-`useConcealedNav2` Hegemony military hyperjumps (including automatic `N > D` arrivals and all-specialist stacks) create a viewer-scoped `RevealGrant` (`expiry: { kind: "end_of_hyperjump", transitId }`) leaving `unit.revealed === false` and emitting an occurrence-time `military.hyperjump_strength_revealed` event before expiry. Declaring `useConcealedNav2: true` suppresses the grant and locks across Segment 1 via persisted `concealedNav2DeclaredThisSegment`. `VAR-OB-01` suppresses reconcealment; overlapping longer-lived grants survive expiry.
- **Partial vs. Total Attachment Survival:** Across space combat, raking fire, and military-stack hyperjump losses, if `>= 1` ordinary friendly military unit survives, surviving attached operatives and escorted personal transports reattach cleanly; **only when `0` ordinary friendly military units survive** are attached operatives, escorted transports, and (in space combat/raking) space-capable sovereigns eliminated.
- **Independent Personal Transports:** `N = pilot.navigation + (transport.hyperjumpNavBonus ?? 0)` (no stack penalty; `maneuver` unused). `1D` → damaged (destroyed + crew eliminated if already damaged) + `minor_drift`; `2D` → damaged (or destroyed + crew eliminated) + `deep_drift`; `2E` → destroyed + crew eliminated. Hyperjump clears `OperativeState.detected = false` for pilot and passengers.
- **Drift Recovery & Damaged Transports:** Drift sets `driftSystemId = targetSystemId`. Compulsory `space.recoverDrift` applies strictly to stacks in `driftRecoveryEligibleStackIds` (`enteredPlayerTurnOrdinal < playerTurnOrdinal`): `minor_drift` recovers within `driftSystemId` or hyperjumps out; `deep_drift` executes a mandatory difficulty-2 hyperjump back into `driftSystemId` only. Military recovery moves the entire `DriftEntry` atomically. Damaged personal transports cannot make independent flights or recoveries (exempt from mandatory recovery so stranded ships never deadlock), but may travel as escorted transports attached to a friendly ordinary military stack.

### 2.2 Complete 10-Row Orbital Detection Posture & Scanner Table (`DET-ROW-01..10`)

- **Evasion:** `E = ignorePilotNavCap ? (maneuver + pilotNavigation) : (min(M, N + 1) + min(N, M + 1))`.
- **Eligible Strength `S`:** Sum of `spaceCombat` across non-moving player's **non-intercepting** orbital units (excluding `specialist_ambush` and `loaded_cargo`). Cumulative `alreadyDetected` shifts `-1` column left.

| Row ID | PDB State (no scanner / with scanner) | `faq_down` | `shift_right_2` |
|---|---|---|---|
| `DET-ROW-01` | L2 `up` (no scanner) | `-2 - floor(S/3)` (`Dd`/`E` kept) | `-2 - floor(S/3)` (`Dd`/`E` kept) |
| `DET-ROW-02` | L2 `up` + scanner | acts as L1 `up`: `-floor(S/3)` (`Dd`/`E` kept) | acts as L1 `up`: `-floor(S/3)` (`Dd`/`E` kept) |
| `DET-ROW-03` | L1 `up` (no scanner) | `-floor(S/3)` (`Dd`/`E` kept) | `-floor(S/3)` (`Dd`/`E` kept) |
| `DET-ROW-04` | L1 `up` + scanner | acts as L0 `up`: `-floor(S/3)` (`Dd`/`E -> D`) | acts as L0 `up`: `-floor(S/3)` (`Dd`/`E -> D`) |
| `DET-ROW-05` | L0 `up` (no scanner) | `-floor(S/3)` (`Dd`/`E -> D`) | `-floor(S/3)` (`Dd`/`E -> D`) |
| `DET-ROW-06` | L0 `up` + scanner | effectively `down`: `S >= 5`, `-floor((S-5)/3)` (`Dd`/`E -> D`) | retains L0 `up`: `S >= 0`, `-floor(S/3) + 2` right (`Dd`/`E -> D`) |
| `DET-ROW-07` | L0 `down` / absent (no scanner) | `S >= 5`, `-floor((S-5)/3)` (`Dd`/`E -> D`) | `S >= 5`, `-floor((S-5)/3)` (`Dd`/`E -> D`) |
| `DET-ROW-08` | L0 `down` / absent + scanner | doubly suppressed: `S >= 10`, `-floor((S-10)/3)` (`Dd`/`E -> D`) | `S >= 5`, `-floor((S-5)/3) + 2` right (`Dd`/`E -> D`) |
| `DET-ROW-09` | L1/L2 `down` (no scanner) | `S >= 5`, `-floor((S-5)/3)` (`Dd`/`E -> D`) | `S >= 5`, `-floor((S-5)/3)` (`Dd`/`E -> D`) |
| `DET-ROW-10` | L1/L2 `down` + scanner | `S >= 5`, `-floor((S-5)/3)` (`Dd`/`E -> D`) | `S >= 5`, `-floor((S-5)/3) + 2` right (`Dd`/`E -> D`) |

- **Detection Decline Policy:** Supports both `detectionDeclineMode: "mandatory_when_eligible"` (default) and `"optional_decline_clears_on_departure"` for ordinary overt orbital flights (declining on departure clears `OperativeState.detected = false` for pilot and passengers). Covert HQ courier legs are **immune** to optional decline and always resolve automatically under mandatory detection.
- **Fleet Detachment (`space.fleetDetachAttack`):** Triggered on eligible `*` when `S >= 1` and `!(raw === "E" && !level0Downgrade)`. Differential = `max(spaceCombat) - shields` (or `shields + offense` when `VAR-EO-07` is active, piloted, and undamaged); moving player chooses Active Break-Off (`+1` right on fail); 1 round, `0` fleet losses, `0/1/2+` wounds (2nd damage destroys ship + crew).
- **Mandatory Boundary Test Set:** `S ∈ {0, 2, 3, 4, 5, 7, 8, 10, 11, 12, 13}`.

### 2.3 Interception, Space Combat, Raking, Landings, Cargo & Determined Assault
- **Interception:** Whole-stack commitment requiring `>= 1` ordinary mobile interceptor (`spaceCombat >= 1`; `specialist_ambush` may accompany at `0` strength; loaded cargo joins automatically); consumes interceptor for the turn (`interceptionConsumedUnitIdsThisTurn`); no voluntary reinforcement of an active interception stack.
- **Baseline Space Combat Ordering (`!VAR-EO-08`, max 2 combats per Orbit Box per segment):**
  1. **Step 1 — Mandatory Interception Battle (`targetKind: "interception"`):** Strictly isolated to **committed interception-stack members only**; Non-Phasing attacks; zero reserve reinforcement; zero `space.combatPosture`.
  2. **Step 2 — Conditional Survivor Release:** If one side is wiped out, survivors release to `"unintercepted"` (Step 1 never bars released survivors from Step 3 or Step 4).
  3. **Step 3 — Optional Open Fleet Battle (`targetKind: "open_fleet"`):** Phasing then Non-Phasing may declare (requires `>= 1` offensively eligible unintercepted unit); all eligible unintercepted units participate; defending controlled `up` L1/L2 PDB aids `-1`/`-3` left; records `planetId` in `openFleetBattleFoughtPlanetIds`.
  4. **Step 4 — Optional PDB Attack (`targetKind: "pdb"`):** **Strictly mutually exclusive with Step 3** (`!openFleetBattleFoughtPlanetIds.includes(planetId)`). Phasing-only vs enemy/uncontrolled PDB; mandatory all-units participation; defender selects `aidingUnitIds` before `space.nameLeader`.
- **`VAR-EO-08` Two-Branch Unified Battle Override (max 1 combat total per Orbit Box per segment):**
  - **Branch A (interception stack formed):** Mandatory unified fleet battle (`targetKind: "interception"`, no pass) involving **all** orbital units of both sides. Nominal attacker is Non-Phasing iff all Phasing orbital units present were intercepted, else Phasing (if nominal attacker has `0` offensively eligible orbital units, the opposing side attacks and the specialist-only side defends; no battle if neither side has offensively eligible units). Defending controlled `up` L1/L2 PDB aids `-1`/`-3` left; survivors release; **no Step 4 PDB attack afterward**.
  - **Branch B (no interception stack formed):** (i) Optional unified fleet battle (`targetKind: "open_fleet"`, Phasing then Non-Phasing with `>= 1` offensively eligible unit; declaring side attacks with all orbital units; defending controlled `up` L1/L2 PDB aids `-1`/`-3` left; bars Step 4); (ii) if neither side declared fleet combat, Phasing may optionally declare Step 4 PDB attack (`targetKind: "pdb"`).
- **Exact `BigInt` Combat Math & PDB Loss Clamping:** Odds ratios (rounded defender's favor, base cols `1–9`, clamped `0–10`) and domain leadership differentials (`spaceLeadership` / `groundLeadership` + Royalty `+1` + active modifiers) are computed in exact `BigInt` before final column clamping. PDB defense is `1 / 4 / 8` (+ `aidingUnitIds`), `+2` right if `down`/uncontrolled; clamped level loss: `up` with `B >= 2` temporarily suppresses (`down` through Seg 6, resolved Seg 7) and sets `nextLevel = max(0, level - floor((B - 2) / 3))`; `down` sets `nextLevel = max(0, level - floor(B / 3))`.
- **Determined Assault (`landing.determinedAssault`):** Attacker-only declaration in space or environ combat; requires every ordinary attacking unit to have domain strength `>= 3` (excluding `specialist_ambush` and cargo); illegal against PDB targets; shifts **`-2` columns LEFT (defender's favor)** and applies **`2×` losses to BOTH sides** (multiplicative with `VAR-EO-02` for `4×` / `6×`).
- **Raking Fire (`space.rakeFire`):** Enemy `up` L1 (`2-1`, col 6) or L2 (`4-1`, col 8); one-way Space Strength losses; does not reveal surviving concealed movers.
- **Landings, Intercepted-Stack Mobility Bar & Public-Contingency Blocking (`landing.surfaceMove`, `landing.blockadeSelect`):**
  - **Intercepted-Stack Mobility Bar:** `eligibleMovingOrbitalUnits` in Segment 4 and Segment 5 strictly requires `orbitalStackKind === "unintercepted"` and `unitCanDescendFromOrbitToSurface(unit, eff)` (excluding intercepted units, `loaded_cargo`, and orbital-only `environCombat === 0` non-specialists). `VAR-EO-06` widens blockers only, never movers.
  - **Role-Symmetric Public-Contingency Blocking:** Gated on `corrections.orbitalLandingBlocking` (Seg 4) and `corrections.orbitalReactionBlockingAndRaking` (Seg 5) with `blockingRole = opposingRole(movingRole)`. Whenever `publicEnemyBlockCandidateCount > 0 && eligibleMovingOrbitalUnits > 1`, the moving player submits `landingPriorityOrder` without learning concealed blocker composition. Host-private `availableBlockers` **always excludes `specialist_ambush`** in both standard and `VAR-EO-06`, blocking the last `min(availableBlockers, eligibleMovingOrbitalUnits)` entries and projecting **only the aggregate blocked count** at resolution.
- **Loaded `1-0` Cargo, `specialist_ambush` & FP Cost Chart:**
  - Loaded `1-0` cargo counts toward Environ stacking capacity (`computeEnvironStackingUsage`), contributes `0` combat strength, and is destroyed if its carrier is lost.
  - `specialist_ambush` (`1-1`, nav `5`, `10 FP`): `0` Environ stacking weight; defends only; `0` mixed-stack strength across combat, search, detection, detachment, and blocking (alone: `1-1` defense, `k * 1` search strength); excluded from mixed-stack voluntary loss soak; auto-eliminated if all co-located ordinary friendly units are wiped out; triggers immediate mutual wipeout with all found opposing operatives on any successful military or character search.
  - Standard FP costs `(E-S / FP)`: Hegemony `1-0 / 1`, `1-2 / 3`, `3-2 / 5`, `3-4 / 7`, `5-4 / 9` (elite), `4-5 / 10` (elite), `1-1` ambush `/ 10`; Insurgent `1-0 / 1`, `2-1 / 3`, `2-3 / 5`, `4-3 / 7`, `4-4 / 8` (elite); PDB `place_up = 1`, `raise_level = 3`, `reduce_level = 0`. `popular_surge` doubles & stars the surged Environ on rebellion start and restores normal undoubled FP on `rebellion_stopped` restart.

---

## 3. 3-Family Star-Faring Domino, Sovereigns, Homeworlds & Repair

### 3.1 Complete Domino 3×3 Reach Matrix

| Trigger Family | No Star-Faring Population | Non-Home Star-Faring Population | Population Homeworld |
|---|---|---|---|
| **F1** (single `D`/`C` shifting `>= 2` in Phasing favor) | **1** other system planet | **1** other system planet + **1** colony (not homeworld) | **1** other system planet + **all** provincial colonies |
| **F2** (Start or Stop Rebellion) | **ALL** other system planets | **ALL** other system planets + **2** colonies (not homeworld) | **ALL** other system planets + **all** provincial colonies |
| **F3** (planet converts to `insurgent_controlled` at Checkpoint) | **ALL** other system planets | **ALL** other system planets + **2** colonies (not homeworld) | **ALL** other system planets + **all** same-population planets |

- **Universal Guards:** Optional (`may`, one target per prompt with `canPass: true` and explicit `quotaSource` attribution); planets in `rebellion` or `insurgent_controlled` have no active loyalty track and are skipped by all 3 families; Insurgent barred from Patriotic (`+2`) in all 3; Hegemony barred from Dissent/Unrest/Rebellion/Insurgent-controlled in F1 and Unrest/Rebellion/Insurgent-controlled in F2; Capital & Central Seat immune across all 3 unless the source itself is a Capital/Central Seat; never enters/exits rebellion except F3 onto Unrest (`-2`) (or F2 Start Rebellion under `VAR-OB-03`); zero Domino on Hegemony control gain or starting `insurgent_controlled`; effect-wide dedup (`<= 1` shift/planet/trigger); multi-population sources run once per population.
- **Manifest-Declaration-Order Multi-Planet F3 Sequence:** Iterate frozen converting planets in **campaign manifest declaration order**, finishing **all** originating F3 Domino triggers first before executing chained rebellions (in manifest declaration order) and their independent F2 Domino triggers.

### 3.2 Sovereigns
1. **Both-Role Activation Precondition (`sovereign_eligible`):** Mission `E` executes strictly in `sovereign.homeEnvironId` while `status === "unsummoned"` and `alignmentEligibility` includes the acting role. Target planet must not be in `rebellion` (unless `VAR-EO-10` is active), and `>= activationThreshold` (default `2`) planets in `rebellion | insurgent_controlled` must exist either in the sovereign's province **or** matching `sovereign.homePopulationId` (required when the home planet has `>= 2` `starFaringPopulations`, auto-derived when `1`, omitted/false when `0`).
2. **Dynamic Letter Threshold & Loyalty Shift on Success and ALL Non-Summons:** Required letters = `1` (friendly) or `2` (neutral) via `resolveEffectiveMissionMinLetters`.
   - **Success:** Shifts home planet loyalty `+1` toward summoner (clamped `[-2, +2]`, skipping inactive loyalty on `rebellion`/`insurgent_controlled` unless `VAR-EO-10`), activates sovereign, and offers optional `province.summonSovereign` local unit grant budgeted at **`homeEnviron.resourceRating`** (retiring `localRecruitmentBonus`, matching `environAffinity`, Insurgent `resourceStarred` / no-elite, Hegemony caps).
   - **ALL Non-Summons (`0` letters, `1` of `2` neutral letters, or aborted Mission `E`):** Routed through one idempotent `finalizeSummonSovereignOutcome` applying **`+1` loyalty shift toward the opposing role** (never triggering rebellion or Domino under standard rules).
3. **Unsummoned Diplomacy Modifier:** In `homeEnvironId` while `unsummoned`, Diplomacy (`D`) receives `+2` if exclusively aligned with Phasing role, `-2` if exclusively aligned with opposing role, `0` otherwise (see `VAR-EO-10` for summoned override).
4. **Movement & Mission Participation:** If `spaceLeadership > 0`, a summoned sovereign may move **strictly between `homeEnvironId` and its home planet's Orbit Box**; all other sovereigns remain permanently at `homeEnvironId`. Summoned sovereigns may accompany ordinary operatives in `homeEnvironId` (`MissionGroupState.sovereignIds`, never alone, never holding possessions), contributing **`combat`, `endurance`, and `leadership` ONLY — explicitly excluding `diplomacy`**. They heal normally when resting and are permanently removed on capture.
5. **Baseline Assassination Ruling ([ADR 0005](ADR/0005-province-contracts.md)):** Mission `A` targeting any sovereign (unsummoned or summoned) has **zero failure roll** (`0` RNG). Automatic detection applies to unsummoned sovereigns under standard rules; summoned sovereigns require `detected === true` unless `VAR-EO-10` is active.

### 3.3 Homeworld & Royalty Bonus Matrix

| Mission Codes | Homeworld (Non-Royal) | Royalty on Homeworld (Total) |
|---|---:|---:|
| `A, B, F, G, P, S` (plus `H` in Galactic) | `+1` | `+1` total (no double count) |
| `E` (Summon Sovereign) | `+1` | `+2` total (`+1` homeworld + `+1` royalty) |
| `C, D, I, R, T` | `0` | `+1` total |
| `J` (Orbital Prisoner Rescue) | `0` | `0` |

Combat leadership: `+1` `groundLeadership` / `+1` `spaceLeadership` on `royalHomePlanetIds` iff printed base `> 0` (sovereigns and non-royal titles excluded).

### 3.4 Possession & Transport Repair (`province.repairPossession`)
- Runs at the start of `active_missions` in Environs, Orbit Boxes, or Drift (transports: both roles; possessions: Insurgent only).
- Persistent `repairLedger` enforces `<= 1` attempt per repairer and `<= 1` attempt per item per Player Turn.
- Operative checks `<= navigation` (transport) or `<= intelligence` (possession); elite military unit checks `<= navigationRating` (transport only, no `+1` elite bonus).
- `autoRepairAllStacked: true` enables player-selected multiple repairs with `0` RNG (exempt from per-repairer cap, never forced).
- Items with `nonRepairable: true` cannot be repaired.

---

## 4. Normative `relocatable_extension` Hidden HQ Specification

### 4.1 Eligibility, Cost, Timing & Mid-Transit Interruption
- **Eligibility (`eligibility.ts` three-way split):** `isEnvironHqEligibleForSetup` and `isEnvironHqEligibleForRelocation` require static eligibility **and** `!occupiedByHegemonyMilitary`; `isEnvironPubliclyHqEligibleForSweep` checks static eligibility **only** (zero legality oracle).
- **Cost & Initiation:** `2 FP` (Tier 2 Province, debited privately from Insurgent `off_map_fp`, non-refundable) or `4 RP` (Tier 3 Galactic), initiated strictly at `hq_transit_init` (`hq.initiateRelocation`) using a friendly personal transport piloted by its owner (`navigation >= 1`).
- **Passive Origin Entry & Mid-Transit Interruption:** While `in_transit`, HQ physically remains at origin until `control_checkpoint_recheck`. Any successful **`hq.sweep`** (character or military) or direct Segment 6 combat at origin reveals HQ and interrupts transit (`0` arrival roll, interruption cooldown). **Passive non-combat Hegemony entry into the origin environ interrupts transit ONLY when `hqRevealed === true`** (silent zero-oracle when unrevealed until Segment 6 combat or `hq.sweep`).

### 4.2 Match-Wide Cooldown Ordinal (`T2-RUL-08`)
- Set at initiation to **`4` Player Turns** (Tier 2) or **`8` Player Turns** (Tier 3) via `getHqCooldownConfig(tier, ruleset)`.
- On interruption or failed destination recheck, replaced by **`2` Player Turns** (Tier 2) or **`4` Player Turns** (Tier 3).
- Decremented by `1` (floored at `0`) strictly once at Insurgent `end_of_player_turn` (`turnSlot === 1`) and once at Hegemony `control_checkpoint_cooldown` (never double-decremented across interrupts/restores).

### 4.3 Exact HQ Sweep Formula (`hq.sweep`)
- Legal for Hegemony during Hegemony's `opposing_search` in any publicly HQ-eligible environ where Hegemony has eligible searchers.
- Character search auto-detects searchers even on failure; all-in military search reveals and commits all friendly military units in the environ (emitting occurrence-time `military.hq_sweep_strength_revealed`).
- Resolved on the standard Search Table with `environ.searchModifier` against `EffectiveHiding = environ.hidingCapacity + hqConcealmentModifier` (default `+2`).
- Success when HQ is present reveals HQ (`hqRevealed = true`); failure or absence emits uniform `negative_hq_search`.

### 4.4 Covert Courier Visibility Contract & 2×4 Relocation Matrix (`T2-RUL-10/11`)
- **Covert Courier Noninterference under `public_untargetable`:** Silent covert courier legs mutate **only private `hq.inTransit` state** (`previouslyRevealed`, `courierAlreadyDetected`, `courierDamagedOnDeparture`, `interruptedPendingCheckpoint`, and snapshotted `{ courierEvasion, courierTransportOffense, courierTransportShields, courierNav, attemptBreakOffOnDeparture, attemptBreakOffOnArrival }`). They never mutate the pilot's public `OperativeState.detected`, `actedThisTurn`, `lane`, `environId`, or transport public `zone`/`damaged`. Detection/break-off rolls use domain `8` `"hq"` substream `hqSubCounters.courier` so silent legs never perturb `hq.sweep` or exclusion dice.
- **Pre-Checkpoint Irreversible Interruptions:** Public-play pilot death/capture, transport destruction, ownership transfer, pre-checkpoint deck return, or intervening `in_drift` entry privately interrupts transit before arrival RNG (`0` arrival roll, interruption cooldown, HQ remains at origin).
- **4-State Departure & Arrival Encounter Outcomes:**
  - *(1a) Undetected:* Zero public mutation (except unconditional checkpoint return of a departure-damaged `nonRepairable` courier); transit initiates / completes per 2×4 matrix.
  - *(1b) Detected undamaged:* Generic planet-level sighting + `OperativeState.detected = true` on pilot (retaining existing public `environId`/`lane`/`zone`); transit initiates / completes per 2×4 matrix.
  - *(2) Detected damaged (1st damage on undamaged ship):* Transport becomes publicly `damaged: true` + pilot detected (retaining existing public location); transit still initiates / completes (`nonRepairable` courier marks `pendingNonRepairableReturnAtCheckpoint = true` on departure and returns to deck at checkpoint with `orbitalDependants` fallback if `in_orbit`).
  - *(3) Destroyed (direct `E`, damage on already-damaged ship, or destructive Fleet Detachment):* Ship destroyed (`zone: "removed"`) and pilot (plus all `orbitalDependants` if unescorted `in_orbit`) eliminated; **relocation immediately interrupted** (HQ remains at `originEnvironId`, `inTransit: null`, interruption cooldown, no arrival roll or false destination confirmation, preserving prior `hqRevealed`).

| Prior HQ Disclosure | Neither Detected | Departure Only Detected | Arrival Only Detected | Both Detected |
|---|---|---|---|---|
| **Previously Unrevealed (`previouslyRevealed === false`)** | Silent; `hqRevealed = false` | Generic `detected_transport_departure(originPlanetId)`; `hqRevealed = false` | Generic `detected_transport_arrival(destinationPlanetId)`; `hqRevealed = false` | Both generic planet-level sightings; `hqRevealed = false` |
| **Previously Revealed (`previouslyRevealed === true`)** | Silent clear at completion (`hqRevealed = false` before victory eval); zero Hegemony update; prior immutable facts preserved | Departure sighting at initiation; upon successful completion `hqRevealed = true` & appends immutable `"HQ confirmed at <environ>, T<n>"` | Upon successful completion `hqRevealed = true` & appends immutable `"HQ confirmed at <environ>, T<n>"` | Departure sighting at initiation; upon successful completion `hqRevealed = true` & appends immutable `"HQ confirmed at <environ>, T<n>"` |

### 4.5 Tier 2 HQ Destruction & Survival Guards (`T2-RUL-09`)
- Direct Segment 6 combat reveals an unrevealed HQ and interrupts transit; destroys HQ iff `>= 1` Hegemony and `0` Insurgent military remain at end of Segment 6.
- Passive Hegemony military entry into the environ of an **already-revealed** undefended HQ (`hqRevealed === true`, `>= 1` Hegemony military, `0` Insurgent military) likewise destroys HQ at end of Segment 6; passive entry into an unrevealed HQ stays silent until Segment 6 combat or `hq.sweep`.
- Successful military `hq.sweep` reveals HQ and destroys it iff `0` Insurgent military defends (character `hq.sweep` reveals only; both interrupt any active transit).
- Destruction executes one atomic transition setting `{ destroyed: true, hqRevealed: true, hqOriginDeploymentsProhibited: true, inTransit: null }` (single-owner prohibition on HQ-origin FP deployments while leaving standard non-HQ FP purchases and local uprising militia intact).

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
| **Summon Sovereign** | `E` | `insurgent`, `hegemony` | `environ_size` | `diplomacy + leadership` | Executes strictly in `sovereign.homeEnvironId`; `sovereign_eligible` precondition (`homePopulationId` when `>= 2` star-faring populations); dynamic `1` (friendly) / `2` (neutral) letter threshold; success shifts loyalty `+1` toward summoner + optional `homeEnviron.resourceRating` local grant; **any non-summon** (`0` letters, `1` of `2` neutral, or abort) shifts loyalty `+1` toward opposing role; never triggers rebellion/Domino under standard rules | Dynamic letter threshold, `diplomacy + leadership` bonus draws, activation threshold check, loyalty shift on success and all non-summons, `homeEnviron.resourceRating` local grant, mission participation excluding `diplomacy` |
| **Orbital Prisoner Rescue** | `J` (`locationScope: "orbit_prisoner"`) | `insurgent`, `hegemony` | `bonus_only` | `evasion_plus_transport_offense` (`Evasion(pilot, ship) + ship.offense`) | Both roles; requires owner-piloted undamaged personal transport (`navigation >= 2`), friendly prisoner in Orbit Box, seat capacity for passengers + freed prisoner, and `<= 1`/Orbit Box/Mission Phase (when `corrections.enforceSingleOrbitalRescuePerOrbit === true`). Reads **all 3 sections** of each drawn card / rolled row, ignores all events. `1` `J` letter frees `1` prisoner; `0` `J` letters triggers a **6-way mishap roll** (`1–3` none, `4` damaged [destroyed if already damaged], `5` destroyed + captured, `6` destroyed + killed). Exact **`BigInt` hypergeometric** (card deck) and **binomial-tail** (36-row `VAR-EO-04` dice) odds in `previewMissionSummary` | Both-role eligibility, `navigation >= 2` check, `bonus_only` 3-section scan ignoring events, `BigInt` exact hypergeometric/binomial-tail odds, 6-way mishap roll, 1/orbit/phase cap |

---

## 7. Province Victory Authority & Signed VP AST

- On `tier === "province"`, `victoryConditionAst` is the **sole** terminal and scoring authority across host, interphase, queries, concession, UI, and forward model, using **exact `BigInt`** accumulation for weighted scores, caps, and threshold comparisons.
- `evaluationWindow: "immediate"` evaluates after every atomic state-mutating transaction; `end_of_hegemony_player_turn` and `end_of_game_turn` instant predicates evaluate at every completed Game Turn checkpoint; `endOfGameScoring` is gated strictly on `turnDeadline <= 30`.
- `hq_revealed_status` is forbidden in `victoryConditionAst.endOfGameScoring` whenever `tier === "province" && hqMode === "relocatable_extension"`.
- Standard 8-line signed Province VP: `+5` Insurgent-controlled planet, `+3` Rebellion planet, `+1` Unrest non-rebellion planet (`loyalty: -2`, `excludeControlStates: ["rebellion", "insurgent_controlled"]`), `+1` captured Hegemony operative, `+1` Insurgent 2-letter Intel (cap `1`), `-1` Patriotic planet, `-1` captured Insurgent operative, `-1` Hegemony 2-letter Intel (cap `1`), `0` killed operatives.
