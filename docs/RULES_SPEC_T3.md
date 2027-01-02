# Normative Rules Specification — Tier 3: Galactic (`RULES_SPEC_T3`)

> **Scope:** Authoritative clean-room specification for **Milestone 2B (`tier: "galactic"`)**, including the 4-Player-Turn Galactic FSM, Galactic economy, `fixed_baseline` Hidden HQ profile, Planetary Secrets, 14-card Strategic Assignments, Atrocities, Galactic missions, and Galactic victory conditions.

---

## 1. Galactic Setup & 4-Player-Turn Authoritative FSM

`playerTurnOrdinal` increments monotonically across the entire match (`1, 2, 3, 4, 5, ...`); `turnSlot` cycles `1..4` within each Game Turn (`1`: Insurgent PT1, `2`: Hegemony PT2, `3`: Insurgent PT3, `4`: Hegemony PT4).

### 1.1 Five-Stage Galactic Setup Sequence
1. **Planetary Secret Placement** (`galactic.setupPlaceSecrets`): Place unrevealed secrets on eligible planets.
2. **Hegemony Private 14-Card Strategic Assignment Queue** (`galactic.setupArrangeAssignments`): Hegemony privately prearranges all 14 assignment cards into slots `#1..#14`.
3. **Insurgent Secret HQ Selection** (`hq.setupSelect`, if `hqMode !== "disabled"`): Executed strictly **before** opposing deployment; excludes forbidden systems, population homeworlds, and secret-bearing planets.
4. **Hegemony Military & Character Deployment** (`galactic.setupDeploy`).
5. **Insurgent Character, Transport & Initial Deployment** (`galactic.setupDeploy`).

### 1.2 Per-Game-Turn 9-Stage Galactic Sequence
1. **Galactic Event Stage:** Draw top non-recycling Galactic Event card (public, non-blocking `PresentationBeat`, never a blocking `DecisionKind`). Duration is `immediate`, `until_game_turn_end`, or `permanent`.
2. **Resource Administration Stage:**
   - Scheduled single-province taxation (`galactic.declareTaxation`, **excluded on Turn 1**; Turn 1 purchase exceptions apply).
   - Compulsory maintenance (`galactic.payUpkeep`) strictly **before** discretionary purchases.
   - Unit purchases & deployment (`galactic.purchaseUnits`).
   - PDB posture adjustments (`galactic.adjustPdbPosture`).
3. **Strategic Assignment Stage:** Reveal active assignment card (`galactic.revealAssignment`); lift restrictions if HQ was disclosed in a **prior** Game Turn; reconstruct exhausted 14-card deck (`galactic.reconstructAssignments`).
4. **Player Turn 1 — Insurgent (`turnSlot: 1`):** Full Province sequence (incl. optional `hq.initiateRelocation` at start of Character Movement when `hqMode === "relocatable_extension"`, normal Planetary Secret reveal strictly at start of Opposing Search, Insurgent Activity-Based Healing, and end-of-Player-Turn cooldown decrement).
5. **Player Turn 2 — Hegemony (`turnSlot: 2`):** Full Province sequence (incl. Hegemony Activity-Based Healing and end-of-turn `turn.replaceTransport`).
6. **Mid-Turn Control & Galactic Victory Checkpoint:** Strict sub-step order: `(1) relocatable_extension destination recheck & completion → (2) control conversion & cleanup → (3) Galactic victory evaluation → (4) cooldown decrement by 1`.
7. **Player Turn 3 — Insurgent (`turnSlot: 3`):** Full Province sequence (same HQ initiation, secret reveal, healing, and cooldown decrement rules as PT1).
8. **Player Turn 4 — Hegemony (`turnSlot: 4`):** Full Province sequence.
9. **End-of-Turn Control, Galactic Event Expiry, Cleanup & Galactic Victory Checkpoint:** Strict sub-step order: `(1) relocatable_extension destination recheck & completion → (2) control conversion, Galactic Event expiry & cleanup → (3) Galactic victory evaluation → (4) cooldown decrement by 1 → Advance Game Turn`.

---

## 2. Galactic Economy: Taxation, Upkeep, Caps & Deployment

### 2.1 Scheduled Single-Province Taxation (`galactic.declareTaxation`)
- Excluded on Game Turn 1 (with explicit Turn 1 purchase exceptions).
- Three explicit tax rates per taxable planet:
  - **`full`:** Collects `100%` of `planet.taxValue`; shifts planet loyalty `1` space toward unrest.
  - **`reduced`:** Collects `50%` of `planet.taxValue` **rounded up** (`Math.ceil(taxValue / 2)`); `0` loyalty shift.
  - **`waived`:** Collects `0` tax; shifts planet loyalty `1` space toward Hegemony loyalty (only where below max).
- **Capital-Loss & Central-Seat Lockouts:**
  - Loss of a province's Provincial Capital renders that province **untaxable** and imposes a **PDB posture-change lockout** across that province.
  - Loss of the **Central Government Seat** reduces Hegemony taxation to **`0` across ALL provinces** until recaptured.

### 2.2 Role-Bound Resource Caps, Compulsory Upkeep & Elite Downgrade
- **Resource Caps:** **`Hegemony: 99`**, **`Insurgent: 199`** (enforced at every accrual).
- **Compulsory Upkeep (`galactic.payUpkeep`):** Executed strictly before purchases. Insurgent is exempt from military upkeep.
  - **Unpaid Elites (`unpaidUpkeepBehavior: "replace_or_remove"`):** Replaced by an available veteran unit from the force pool first; permanently removed only when no veteran unit is available in the pool.
  - **Unpaid Level 2 PDBs:** Automatically drop by 1 PDB level (from Level 2 to Level 1).
- **Recruitment & Deployment:**
  - Capital-dependent deployment and force-pool inventory exhaustion enforced.
  - Insurgent `urban`/`wild` purchase restriction applies strictly to the purchased unit's **`recruitmentCategory`** (not the deployment environ's terrain).
  - Local uprising recruitment grants immediate local militia plus Galactic resource credit (respecting secret exemptions).

---

## 3. `fixed_baseline` Hidden HQ Profile

*(For `relocatable_extension` in Tier 3, see [RULES_SPEC_T2.md](RULES_SPEC_T2.md) §4 with Tier 3 cost `4` RP and cooldown `8` normal / `4` interrupted Player Turns.)*

- **Placement:** Secret pre-deployment selection (`hq.setupSelect`) excluding forbidden systems, population homeworlds, and secret-bearing planets.
- **Automatic Intel Exclusions:** Each Hegemony HQ intelligence gain **automatically** (host-sampled, never a Hegemony picker) eliminates **`2` distinct non-HQ eligible candidate planets** as immutable timestamped facts. After `8` gains (`16` exclusions), the **9th intel gain forces mandatory HQ disclosure** (`hqRevealed = true`). Ordinary unsuccessful operative searches never eliminate HQ candidates.
- **Self-Disclosure Rules:**
  - Deploying resource-track units at HQ → **reveals HQ**.
  - Spending resource-track points to upgrade HQ PDB level → **reveals HQ**.
  - Restoring a `down` PDB at HQ → **does NOT reveal HQ**.
- **Permanent HQ Destruction Rule (Tier 3 — Both `fixed_baseline` & `relocatable_extension`):** Immediately wipes all stored Insurgent Resource Track points to `0`, cancels any active relocation transit, and permanently prohibits spending Insurgent Resource Track points on new units (including HQ-only elites) for the remainder of the match while preserving local uprising militia spawns.

---

## 4. Planetary Secrets, 14-Card Strategic Assignments & Atrocities

1. **Planetary Secrets (`galactic.revealSecret`, `galactic.archiveRemoveTrap`):**
   - Normal secret reveal occurs strictly at the **start of the Opposing Search phase during an Insurgent Player Turn** (orbital-intelligence traits/objects resolve strictly here — never mid-movement).
   - Secret types: `trap`, `cache`, `native_ally`, `archive_intel`, `hazard`, `special_site`.
   - **Archive Trap Removal:** Archive-discovered traps undergo mandatory total permanent removal (`galactic.archiveRemoveTrap`, `passLabel: null`).
2. **14-Card Strategic Assignments (`galactic.setupArrangeAssignments`, `galactic.revealAssignment`, `galactic.reconstructAssignments`, `galactic.emergencyMove`):**
   - 14-card queue privately prearranged by Hegemony during setup; active card permits free cross-movement between its 2 named provinces.
   - Outside the named provinces, Hegemony military movement is restricted to systems containing a provincial capital, star-faring homeworld, or Central Government Seat, subject to local & emergency movement exceptions (`galactic.emergencyMove`).
   - Exhausted deck triggers reconstruction (`galactic.reconstructAssignments`).
   - **HQ Disclosure Timing:** Strategic Assignment restrictions remain in force through the remainder of the Game Turn in which HQ disclosure occurs, lifting strictly at the **next Game Turn's Strategic Assignment Stage**.
3. **Atrocities (`galactic.declareAtrocity`):**
   - Event-triggered opportunity during **either side's** missions; max `1` per opportunity.
   - Enforces location and revealed-HQ rules plus unit `atrocityCapabilities` (`devastate_environ` vs. `destroy_planet`).
   - Separate effect tables govern military losses, mission interruption, wounds, loyalty backlash, persistent suppression, and irreversible planet destruction (`politicalState = "destroyed"`, `0` territorial VP).

---

## 5. Galactic Victory Conditions (`VictoryConditionAST`)

- **Reversible Insurgent Territorial VP** (highest single matching planet class only — non-stacking, ordered `centralSeat > firstProvinceCapital > otherCapital > starFaringHomeworld > standardPlanet`):
  - Central Seat / First-Province Capital: **`5 VP`**
  - Other Provincial Capital: **`4 VP`**
  - Star-Faring Homeworld: **`3 VP`**
  - Standard Planet: **`1 VP`**
- **Territorial Victory Threshold:** **`>= 26 VP`** evaluated at the **end of every Hegemony Player Turn** (PT2 and PT4 checkpoints).
- **Turn Deadline:** If Game Turn `20` ends with Insurgent `< 26 VP` (or scenario `deadlineScoreThreshold` unmet), Hegemony wins.
- **Hegemony Instant Victories:**
  1. All Insurgent characters eliminated and/or captured at any time (`instant_all_operatives_neutralized`).
  2. **Exact Conjunction (`instant_exposed_hq_zero_planets`):** `hqRevealed === true` **AND** `insurgentControlledPlanetCount === 0` simultaneously. HQ disclosure alone is **never** automatic victory.
- **Deterministic `terminalPrecedence`:**
  `instant_all_operatives_neutralized > instant_exposed_hq_zero_planets > insurgent_territorial_threshold > turn_deadline_hegemony`.

---

## 6. Tier 3 Pure Queries (`5`) & `DecisionKind`s (`18`)

### 6.1 Five Tier 3 Pure Queries (`engine/rules/queries/`)
1. `previewTaxation`
2. `explainUpkeepObligations`
3. `explainStrategicAssignment`
4. `previewAtrocityBacklash`
5. `explainGalacticVictory`

### 6.2 Eighteen Tier 3 `DecisionKind`s
`galactic.setupPlaceSecrets`, `galactic.setupArrangeAssignments`, `galactic.setupDeploy`, `galactic.declareTaxation`, `galactic.payUpkeep`, `galactic.purchaseUnits`, `galactic.adjustPdbPosture`, `galactic.revealAssignment`, `galactic.reconstructAssignments`, `galactic.emergencyMove`, `galactic.revealSecret`, `galactic.archiveRemoveTrap`, `galactic.declareAtrocity`, `galactic.questionPrisoner`, `galactic.chooseIntelReward`, `galactic.orbitalStrike`, `galactic.resourceTheft`, `galactic.specialQuest`.

*(Non-decision flows: Galactic Event Disclosure is a non-blocking `PresentationBeat`; Hegemony Galactic Intelligence HQ candidate exclusions are strictly host `automatic`.)*

---

## 7. Tier 3 Mission-by-Mission Acceptance Matrix

*Inherits all Tier 1 and Tier 2 missions, adding the 5 Tier 3 operational missions below:*

| Mission | Code | Allowed Roles | Draw Mode | Bonus Attribute | Eligibility & Special Rules | Acceptance Criteria |
|---|---|---|---|---|---|---|
| **Question Prisoner** | `Q` | `hegemony` | `environ_size` | `intelligence` | Requires same environ/prisoner stack; excludes guards and prisoners from other missions; disturbs prisoner (blocking healing); yields Hegemony HQ intel gain; suspended questioning exposes owner-controlled healing decision | Guard/prisoner mission exclusion, prisoner disturbance blocks healing, yields automatic 2-planet HQ exclusion, suspended questioning triggers owner healing choice |
| **Galactic Intelligence** | `I` (galactic) | `insurgent`, `hegemony` | `environ_size` | `intelligence` | Role-split dual-symbol completion: **Hegemony** receives automatic 2-planet HQ exclusions toward 9th-gain disclosure; **Insurgent** chooses 1 reward (`galactic.chooseIntelReward`): inspect 1 unrevealed Planetary Secret OR peek at next unrevealed Strategic Assignment card (role-private) OR reveal 1 hidden Hegemony military stack | Role split enforced; Hegemony never gets interactive picker; Insurgent never excludes own HQ; Insurgent peek exposes next card only |
| **Resource Theft** | `H` | `insurgent` | `alternate_draw` | `intelligence` | Alternate draw resolution (`galactic.resourceTheft`); transfers/acquires Insurgent resources respecting `199` cap | Alternate draw flow, resource accrual cap `199` |
| **Orbital Prisoner Rescue** | `J` (`locationScope: "orbit_prisoner"`) | `insurgent`, `hegemony` | `bonus_only` | `evasion_plus_transport_offense` | Inherited from Tier 2 ([RULES_SPEC_T2.md](RULES_SPEC_T2.md) §6); disambiguated from Orbital Strike on `tier !== "star_system"` via persisted `missionDefId` and required `locationScope` | Disambiguated `missionDefId` + `locationScope: "orbit_prisoner"` preserved across assignment, bonus draws, cleanup, and replay with zero Tier 3 regression |
| **Orbital Strike** | `J` (`locationScope: "orbit_atrocity"`) | `insurgent`, `hegemony` | `direct_check` | `spaceLeadership` / `navigation` | Alternate resolution (`galactic.orbitalStrike`) with distinct partial-success damage/suppression vs. zero-success counterfire/exposure outcomes; disambiguated from Orbital Prisoner Rescue via persisted `missionDefId` (gated on `tier !== "star_system"`) and required `locationScope: "orbit_atrocity"` on Galactic | Partial-success suppression vs. zero-success counterfire/exposure verified; dual-scope `J` disambiguation via `missionDefId` + `locationScope` |
| **Special Quests** | `Q` (quest) | `insurgent` | `environ_size` | Mission-defined | Declarative quest choice, target, and progression tracking (`galactic.specialQuest`) | Quest prerequisites, progression flag updates, and reward effects verified |
