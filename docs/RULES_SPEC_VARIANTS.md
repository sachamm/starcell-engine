# Normative Rules Specification — 19 Typed Variants & 22 Errata/FAQ Rulings (`RULES_SPEC_VARIANTS`)

> **Scope:** Authoritative clean-room specification for **Milestone 2C**: all **19** typed `RulesetConfig` variants (`VAR-OB-01..05`, `VAR-EO-01..14`) and all **22** Campaign Errata/FAQ regression obligations (`ERR-01..22`).

---

## 1. Nineteen Typed Variants (`RulesetConfig`)

Variants are organized into two preset profiles (`optional_balance` and `extended_overhaul`) on top of the `standard` baseline (where all 19 flags default to `false`). Individual flags may also be toggled independently subject to explicit dependency and conflict rules.

| Variant ID | `RulesetConfig` Flag | Default | Applicable Tiers | Profile Membership | Dependencies / Conflicts | Normative Behavioral Delta |
|---|---|---|---|---|---|---|
| `VAR-OB-01` | `persistInspectedMobileVisibility` | `false` | T1–T3 | `optional_balance` | None | Inspected mobile military units retain revealed visibility across movement until an explicit reset rule fires rather than reconcealing immediately on move. |
| `VAR-OB-02` | `alternateControlConversion` | `false` | T1–T3 | `optional_balance`, `extended_overhaul` | None | Retains end-of-Hegemony-Player-Turn conversion checkpoint, but changes eligibility: requires `insurgent_only` military occupation and removes the PDB `up` prerequisite (`insurgent_only` + PDB `down` converts; empty + PDB `up` does NOT convert; mixed occupation does NOT convert). |
| `VAR-OB-03` | `rebellionPropagationEligibility` | `false` | T2–T3 | `optional_balance` | Requires Province domino | Expands rebellion propagation eligibility to qualifying secondary star-faring worlds during domino resolution. |
| `VAR-OB-04` | `restrictEmergencyCrossProvinceMove` | `false` | T3 | `optional_balance` | Requires Strategic Assignments | Restricts `galactic.emergencyMove` cross-province movement strictly to rule-permitted worlds outside the active Strategic Assignment. |
| `VAR-OB-05` | `disableExposedHqInstantDefeat` | `false` | T3 | `optional_balance` | Requires `hqMode !== "disabled"`; **superseded by `VAR-EO-14`** | Removes the `instant_exposed_hq_zero_planets` victory predicate from evaluation across all surfaces and suppresses Permitted Public Inference (b) and its belief-overlay contribution. |
| `VAR-EO-01` | `permanentOperativeEliminationWithCappedSubs` | `false` | T1–T3 | `extended_overhaul` | None | Eliminated operatives are permanently removed from the match and replaced only up to a capped substitute roster count. |
| `VAR-EO-02` | `largeBattleCasualtyScaling` | `false` | T1–T3 | `extended_overhaul` | None | Applies scaled casualty table tiers when total participating military combat strength exceeds the large-battle threshold. |
| `VAR-EO-03` | `unitDependentSquadGeneration` | `false` | T1–T3 | `extended_overhaul` | None | Generates post-elimination squad attack profiles dynamically from the destroyed source military unit class rather than a fixed baseline squad. |
| `VAR-EO-04` | `diceBasedMissionResolution` | `false` | T1–T3 | `extended_overhaul` | Replaces standard bonus draws | Replaces standard Action Deck C3 bonus draws (`missions.bonusOrder`) with direct dice-table mission resolution using each mission's `checkAttribute`. |
| `VAR-EO-05` | `expandedMissionEventsAndAbortShield` | `false` | T1–T3 | `extended_overhaul` | None | Enables expanded mission event branches and an abort-shield mechanic protecting qualifying mission groups from first abort triggers. |
| `VAR-EO-06` | `alternateLandingBlockadeEligibility` | `false` | T2–T3 | `extended_overhaul` | None | Modifies which orbital ship classes qualify to impose `1-for-1` orbital landing blockades. |
| `VAR-EO-07` | `shipOffenseInDefensiveEncounters` | `false` | T2–T3 | `extended_overhaul` | None | Allows personal transport offensive ratings to contribute during defensive orbital/detection encounters. |
| `VAR-EO-08` | `unifiedOrbitalBattlesAndPdbParticipation` | `false` | T2–T3 | `extended_overhaul` | **Conflicts with separate interception stacks** | Supersedes separate `space.interceptEntryExit` / `space.interceptStationary` battle sequences with a single unified orbital battle per orbit that includes operational PDB participation. |
| `VAR-EO-09` | `alternateHomeworldPropagation` | `false` | T2–T3 | `extended_overhaul` | Requires `populationHomeworlds` | Modifies star-faring domino propagation edges originating from or targeting population homeworlds. |
| `VAR-EO-10` | `expandedSovereignActivationAndPolitics` | `false` | T2–T3 | `extended_overhaul` | None | Expands Sovereign activation control-state eligibility, immediate political loyalty shifts, and pre-activation assassination visibility rules. |
| `VAR-EO-11` | `revisedSecretsAndEvents` | `false` | T3 | `extended_overhaul` | None | Activates revised Planetary Secret and Galactic Event effect resolution tables. |
| `VAR-EO-12` | `distributedMilitiaRecruitment` | `false` | T2–T3 | `extended_overhaul` | None | Enables distributed militia deployment across eligible friendly environs for both Province FP (`province.purchaseUnits`) and Galactic Resource (`galactic.purchaseUnits`) purchases. |
| `VAR-EO-13` | `revisedAtrocityTargetingAndDestruction` | `false` | T3 | `extended_overhaul` | None | Applies revised target eligibility, backlash scaling, and destruction outcomes to `galactic.declareAtrocity`. |
| `VAR-EO-14` | `graduatedEndgameWithoutInstantVictory` | `false` | T3 | `extended_overhaul` | **Supersedes `VAR-OB-05`** | Disables all instant-victory predicates (including exposed-HQ conjunction and operative neutralization), suppresses Permitted Public Inference (b), and evaluates outcome strictly via a graduated endgame VP ladder. |

---

## 2. Twenty-Two Campaign Errata & FAQ Rulings (`ERR-01..22`)

Every ruling below carries a unique requirement ID in `docs/REQUIREMENTS_INVENTORY.json` and requires a dedicated automated regression test:

| Errata ID | Applicable Tiers | Normative Ruling |
|---|---|---|
| `ERR-01` | T1–T3 | Detection Table special marker at Evasion 1 / roll 1 resolves its exact exceptional outcome (reflected in `previewDetectionOdds` and detection resolution). |
| `ERR-02` | T1–T3 | Operative Combat Table capture markers across the `+7..+10` differential column resolve accurately in combat and `previewOperativeCombatRound`. |
| `ERR-03` | T1–T3 | Standard wild-environ unique creature baseline profile uses `combat: 6, endurance: 4` (data-driven via `galaxy.json`). |
| `ERR-04` | T2–T3 | Characters in space may transfer to and accompany only military units with which they began the current turn stacked (`space.transferCharacters`). |
| `ERR-05` | T2–T3 | Orbital detection posture/strength rules: Level 1–2 `up` retain exceptional outcomes; Level 0 `up` downgrades exceptional outcomes to `D`; `down`/absent requires `5` eligible orbital strength; `+1` leftward shift per additional complete `3` strength; interceptors excluded. |
| `ERR-06` | T3 | Orbital secret intelligence (objects and traits) resolves strictly post-movement at the start of the Opposing Search phase during the Insurgent Player Turn — never mid-movement. |
| `ERR-07` | T1–T3 | Uncontested departure from a planet where the opposing side is ineligible to conduct detection clears `detectionState` to `undetected`. |
| `ERR-08` | T1–T3 | All-in military search reveals and commits all friendly military units in the environ; specialist ambush detachments trigger only on successful **character** searches. |
| `ERR-09` | T1–T3 | Aborted Diplomacy/Coup missions and Sovereign Summoning missions never trigger rebellion. |
| `ERR-10` | T1–T3 | Start-of-Insurgent-Mission-Phase atomic possession transfer window (`missions.rearrange`) resolves once atomically before `camp.sweep` and `missions.assign`, preventing cyclic transfers. |
| `ERR-11` | T1–T3 | Companions are excluded from hiding-group size (`countsForHidingPenalty: false`) while included in transport passenger capacity (`countsAsPassenger: true`). |
| `ERR-12` | T1–T3 | Personal transports may be piloted only by their owner (or authorized pool pilot for generic hegemony transports) with `navigation >= 1`. |
| `ERR-13` | T1–T3 | Owners may voluntarily reduce their own PDB level during their movement/administration window (with second confirmation in UI). |
| `ERR-14` | T1–T3 | Stop Rebellion is legal on both `in_rebellion` and `insurgent_state` planets. |
| `ERR-15` | T1–T3 | Consumable `expended_to_pool` possessions return to the acquisition pool unless destroyed; disabling the sole opposing combatant (`detected_enemy_character_same_planet`) triggers automatic capture or elimination (victor's choice via `opcombat.resolveDisabled`). |
| `ERR-16` | T2–T3 | Scanner `-1` PDB shift turns Level 0 `up` into effectively `down` (`5` orbital strength needed) and turns Level 0 `down` into doubly suppressed (**`10`** orbital strength needed; `13` for first shift). |
| `ERR-17` | T1–T3 | Scrambler-class stealth possessions apply a flat `+4` hiding bonus even against multiple searchers. |
| `ERR-18` | T3 | Loss of a province's Provincial Capital locks out all PDB posture changes across that province until recaptured. |
| `ERR-19` | T3 | Unpaid elite units during Galactic upkeep are replaced by available veteran units from the force pool first and permanently removed only when no veteran unit is available. |
| `ERR-20` | T1–T3 | Prisoner healing requires the prisoner to be completely undisturbed during the turn (any interrogation or mission blocks healing; Tier 1 heals automatically when undisturbed, while Tier 3 suspended questioning offers an owner-controlled healing decision). |
| `ERR-21` | T1–T3 | Defeated unique creatures (`oncePerGame: true`) never recur; subsequent creature encounters in that environ cleanly execute the event's declared fallback (sentry profile or no-encounter/redraw). |
| `ERR-22` | T3 | Archive-discovered trap Planetary Secrets undergo mandatory total permanent removal (`galactic.archiveRemoveTrap`). |
