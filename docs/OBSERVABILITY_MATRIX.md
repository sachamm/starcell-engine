# Normative Observability, Projection & Positive-Disclosure Matrix

> **Normative Authority:** This specification defines the complete hidden-information barrier (**R5 / UX-3**) across all three engine tiers (`star_system`, `province`, `galactic`), all `RulesetConfig.hqMode` profiles (`disabled`, `fixed_baseline`, `relocatable_extension`), UI rendering, Web Worker isolation, `scv3:` save/replay boundaries, Zero-Action Phase Rewind, and the 11-vector noninterference theorem.

---

## 1. Normative Noninterference Theorem

For any two authoritative host trajectories $T_1, T_2$ whose role-$r$ **permitted views** are identical — where the permitted view is computed by an independent **reference projector** derived directly from this matrix (never reusing the production projector) — given equal `RoleSetup[r]`, equal role-$r$ submitted actions, equal `agentSeed`, equal `WorkBudget`, and the interactive wall-clock watchdog disabled:

1. Production projected `ObservedState` / `ObservedStateV2` snapshots are bit-identical.
2. `ObservationEvent` batches (`seq`, `turn`, `phase`, `causeSeq`, `body`) and `foldObservations(events[0..n])` are bit-identical.
3. `LegalActionSpace` enumerations, categories, and canonical ordering are bit-identical.
4. Prompt metadata (`kind`, `promptOrdinal`, `deadlinePhase`) and validation error codes are bit-identical (after canonicalizing independently issued opaque `decisionToken`s, which MUST NOT encode hidden state).
5. Client-visible DOM structure, ARIA trees, CSS classes, tooltips, SVG `<title>`s, focus order, playback dwell pacing (`releaseAt`), undo/rewind availability and reasons, and client-visible storage/slot metadata are bit-identical.
6. `PlayerAgentV2` belief snapshots and selected actions for role $r$ are bit-identical.

---

## 2. Entity-Field Observability Matrix

| Entity / Domain Field | Viewer Role | Existence | Location | Identity | Strength / Stats | Status / Metadata | Reveal Trigger | Expiry / Reconceal Trigger |
|---|---|---|---|---|---|---|---|---|
| **Own Military Units** | Owner | Public | Exact environ / orbit / drift / transit | Exact template | Exact strength, `environAffinity`, `spaceCombat`, capabilities | Exact (`loadedGroundUnitIds`, `creationRank`) | Setup / spawn | Never hidden from owner |
| **Opposing Concealed Military Stack** (`unitStrengthRevealed: false`) | Non-owner | Public (stack presence & count) | Exact environ / orbit / drift / transit | **Hidden** (uniform concealed glyph, rotating viewer handle `vh_s_<k>`) | **Hidden** (no capability tags, filters, or sort keys) | `hasAttachedMilitaryUnits?`, carried `1-0` cargo via `cargoGroups` keyed by ephemeral `vh_c_<k>` carrier handles | Combat, all-in military search, `2 S` Sabotage, `1 I`/`2 I` intel, non-`useConcealedNav2` Hegemony hyperjump (`end_of_hyperjump`), elimination, owner-selected `1 T`/`2 T` subversion (removed unit only) | Independent expiry of **all** overlapping reveal grants; handle rotates on lost contact |
| **Opposing Revealed Military Units** (`unitStrengthRevealed: true` or active viewer grant) | Non-owner | Public | Exact environ / orbit / drift / transit | Exact template | Exact strength, `environAffinity`, `spaceCombat`, capabilities | Exact (`loadedGroundUnitIds`, `revealedThroughHyperjumpTransitId` / `revealedThroughSearchScopeId` / `revealedThroughCombatScopeId` via `vh_t_<k>`) | Any reveal trigger above | Expiry of final overlapping reveal grant (unless `VAR-OB-01` `persistInspectedMobileVisibility` active) |
| **Withheld Rebellion Units** (`ObservedStateV2.withheldUnits`, Province-only) | Both | Public (always emitted incl. `[]` on Province) | `originEnvironId` | Exact template (`vh_u_<k>` alias) | `environAffinity?` | `role`, dense `creationRank` | Rebellion / subversion overflow | Released via `placeWithheldRebellionUnits` |
| **Own Operatives / Commanders** | Owner | Public | Exact | Exact (`characterDefId`, `isSubstitute`) | Exact (incl. wounds, `statModifiers`, `possessionModeUsesThisPhase`) | Exact (`detected`, `acted`, `prisoner`, `disabled`, `inoperativePossessionIds`) | Setup / recruit | Never hidden from owner |
| **Opposing Operatives** (`undetectedOperativeVisibility: "public_untargetable"` default) | Non-owner | Public | Public environ / orbit / drift | Public (`characterDefId`, `isSubstitute`) | Public base + wounds (`statModifiers`, `inoperativePossessionIds`, `possessionModeUsesThisPhase` **omitted**) | `detected` / `undetected` (untargetable by ordinary search until `detected`) | Setup / movement | If configured `"hidden_from_opponent"` (Tier 3), hidden until detection/sighting; handle rotates on lost contact |
| **Own Possessions & Transports** | Owner | Private | With owner | Exact | Exact modes & durability | Exact (`concealed` / `declared` / `inoperative` / `damaged`) | Acquisition | Never hidden from owner |
| **Opposing Undeclared Possessions** (`possessionCountsVisible: false` default) | Non-owner | **Hidden** (zero count, zero DOM/ARIA) | **Hidden** | **Hidden** | **Hidden** | **Hidden** | Explicit owner declaration / use, confiscation, or capture disposition (tracked in viewer-visible `disclosedPossessionsByRole[viewerRole]`) | Permanent once declared/confiscated; cleared on public deck/pool return |
| **In-Window Opposing Purchases & Pool Deltas** (Province) | Non-owner | **Hidden** during concealed purchase window | **Hidden** | **Hidden** | **All** opposing per-template `unitPoolRemaining` deltas (including `hiddenStrength: false` templates) frozen at pre-window snapshot; `purchasedCaps` always owner-only | `ownerUnplacedOrOffMapFixedCounts` & `ownerUnplacedFixedAffinities` strictly owner-only (emit `{}` on transition to `0`) | Window publication | After publication, `hiddenStrength: false` pools expose; `hiddenStrength: true` templates remain redacted |
| **Landing Blockade Ledger** (`blockingLedgerByPlanet`) | Non-owner | Public candidate count (`publicEnemyBlockCandidateCount`) | Planet Orbit Box | **Hidden** (`availableBlockers` excludes `specialist_ambush` privately) | **Hidden** | Moving player submits public-contingency `landingPriorityOrder`; only aggregate blocked count emitted at resolution | Blockade resolution | Cleared after landing/reaction completes |
| **Active Mission Draw & Bonus Continuation** (`ObservedStateV2.missionDraw`) | Both / Owner split | Public `{ environId, drawCount, drawLimit, bonusPhaseActive?, activeBonusGroupId?, remainingBonusGroupIds? }` via `publicActiveMissionFrame` | Current environ / orbit | Viewer-local `vh_g_*` group aliases | Private `missionEventHistory`, `drawnPlanetLoyalty`, `interruptedCardId`, `missionSelectionContinuation` strictly owner-only via `ownerAuthorizedMissionFrame` | Province `missions.assign` omits raw `possessionDeckNonEmpty` (uses viewer-safe `eligibleMissionCodes` / `eligibleCampMissionCodes`) | Mission phase / card draw | Cleared on Mission Phase exit (`missionSelectionContinuation: null`) |
| **Planetary Secrets** | Both (unrevealed) | Public marker (`Unrevealed Secret`) | Planet | **Hidden** | **Hidden** | **Hidden** | Opposing-search start (Insurgent turn), orbital intel object/trait (at opposing-search start only), or Insurgent Galactic Intelligence inspect (role-private) | Publicly revealed or permanently removed (e.g., archive trap removal) |
| **Action Deck Order** | Both | Public count (when projected) | Current environ draw sequence | **Hidden** (drawn/discarded cards visible per draw rules) | n/a | n/a | Card drawn | Reshuffled at end of each environ's mission resolution |
| **Galactic Events Deck** | Both | Public count | Deck | **Hidden** until drawn | n/a | Public once active | Galactic Event Stage draw | Expires at end of Game Turn (unless `permanent`) |
| **Strategic Assignment Queue (14 cards)** | Hegemony (owner) | Private full queue | Ordered slots `#1..#14` | Exact | n/a | Exact | Setup arrangement | Publicly revealed one card per Strategic Assignment Stage |
| **Strategic Assignment Queue (14 cards)** | Insurgent (non-owner) | Active card public; remaining queue **Hidden** | Active card public | **Hidden** except authorized role-private Galactic Intelligence peek of **next card only** (`"Only you can see this"`) | n/a | n/a | Active card reveal OR authorized Insurgent Galactic Intelligence peek | Peek expires when that card becomes active; never exposes remaining queue or later reconstructions |
| **Hidden HQ (`fixed_baseline`)** | Insurgent (owner) | Private | Exact environ | Exact | Exact | Live `hqRevealed` | Setup selection | Never hidden from Insurgent |
| **Hidden HQ (`fixed_baseline`)** | Hegemony (non-owner) | Publicly known to exist | **Hidden** | **Hidden** | **Hidden** | Immutable timestamped planet exclusions (`2` auto-sampled per intel gain on Galactic); mandatory disclosure on 9th gain; self-disclosure on resource-track deploy or PDB level upgrade at HQ | 9th intel gain (Galactic), resource-track deploy at HQ, PDB level upgrade at HQ, or direct combat discovery | Permanent once disclosed in `fixed_baseline` |
| **Hidden HQ (`relocatable_extension`)** | Insurgent (owner) | Private | Exact environ + owner-only `inTransitDetail` | Exact | Exact private RP/FP balance & cooldown ordinal | Live `hqRevealed`, `inTransitDetail`, `cooldownRemainingPlayerTurns`, plus mutually public `nextFactSeq`, `excludedPlanetIds`, `immutableFacts` | Setup selection | Never hidden from Insurgent |
| **Hidden HQ (`relocatable_extension`)** | Hegemony (non-owner) | Publicly known to exist | **Hidden** | **Hidden** | **Insurgent RP/FP balance is PRIVATE** (only public accruals & public spends shown) | **NO live `hqRevealed` lamp!** Strictly immutable timestamped facts (`hqExists`, `destroyed`, `excludedPlanetIds`, `nextFactSeq`, `immutableFacts`; lossless `archivedHqFacts` spillover above `HQ_IMMUTABLE_FACT_CAP = 256`) | Public-legality **HQ Sweep** success, direct combat at HQ, or detected transit of an **already-revealed** HQ upon successful completion | Silent relocation clears `hqRevealed` internally with **zero** Hegemony notification; prior immutable facts are never erased |
| **Pending Opponent Decisions** | Non-deciding role | `{ role, waiting: true }` | n/a | **Hidden** (no `DecisionKind`, no nesting depth, no sub-step count) | n/a | `"Waiting for <OpponentFactionName>…"` | Prompt opens | Prompt resolves |

---

## 3. Canonical Ordering, Viewer-Local Entity-ID Aliasing & Private Allocators

### 3.1 Manifest-Order & `creationOrdinal` ID-Renaming Invariance (R4)
1. **Public Entities** (provinces, systems, planets, environs, revealed units, public operatives, scheduled reinforcements, rebellion placement queues) sort deterministically by **campaign manifest declaration index** or monotonic numeric **`creationOrdinal`** — never by lexical entity-ID string sorting (enforced across host, projectors, and forward model by `scripts/check-id-sort-invariance.ts`).
2. **Dense Viewer-Visible `creationRank`:** On Province, `ObservedMissionGroup`, `ObservedRevealedUnit`, and `ObservedWithheldUnit` emit dense viewer-visible `creationRank` (`0..n-1`, recomputed from relative `creationOrdinal` after viewer filtering) so cross-location merges and single-pass `creationOrdinal` mission cleanup remain deterministic without exposing hidden global ordinal gaps.
3. **Public Companion Maps:** Multi-terrain tracking exposes `publicScheduledReinforcementsDeliveredByAffinity` and `publicEliminatedUnitCountsByAffinity` (encoded positionally inside `scv3:` `checkpointBaseState`: `<= 1,536 B` each, `<= 3,072 B` pair), plus `ObservedStateV2.retiredSubstituteCountByRole` projected separately alongside `eliminatedOperativesByRole` so `ordinaryEliminated = eliminatedOperativesByRole - retiredSubstituteCountByRole` survives compaction losslessly.
4. **Province `ObservedTransit` & Orbit Box Metadata:** `ObservedTransit` carries `moverRole`, exhaustive `parentContinuationKind`, `origin`/`destination`, visible non-cargo movers in `units[]` (with `environAffinity?` and `loadedGroundUnitIds?`), `loadedCargoUnits?`, `cargoGroups?`, and viewer-safe `hasEscorts?`. `ObservedOrbitBoxV2.interceptionStack.battleResolved` is mutually public.

### 3.2 Viewer-Local Runtime Entity-ID Aliasing & Two-Phase Validation
1. **Ten Viewer-Local Alias Kinds (`EphemeralHandleTable`):** Every generated runtime entity ID matching `GENERATED_ENTITY_ID_RE` (`unit_*`, `u_subvert_*`, `grp_*`, `mg_*`, `reinf_*`, `sub_<tpl>_<seq>`, `drift_*`, `batch_*`, `domino_*`, plus transient active-frame scopes and concealed stacks/carriers) projects through per-viewer bidirectional aliases assigned monotonically strictly on first visibility to `viewerRole` (with `/^vh_/` reserved across authored IDs and `nextAliasOrdinalByKind[*] <= 99_999_999`):
   - `vh_u_<k>` — runtime units (`unit_*`, `u_subvert_*`, `withheldUnits`)
   - `vh_g_<k>` — mission groups (`grp_*`, `mg_*`, `ObservedSearchContinuationV2.targetGroupId`)
   - `vh_r_<k>` — scheduled reinforcement occurrences (`reinf_*`)
   - `vh_sub_<templateId>_<k>` — template-preserving substitute operative instances (`sub_<templateId>_<seq>`, pre-minted in ascending `creationOrdinal` order per projection pass)
   - `vh_d_<k>` — drift stacks (`drift_*`)
   - `vh_b_<k>` — purchase batches (`batch_*`)
   - `vh_dm_<k>` — domino triggers (`domino_*`)
   - `vh_t_<k>` — transient active-frame scopes (`battleId`, `crossingId`, `enteringStackId`, `targetStackId`, `revealedThroughHyperjumpTransitId`, `revealedThroughSearchScopeId`, `revealedThroughCombatScopeId`, `searchScopeId`, `combatScopeId`)
   - `vh_s_<k>` — concealed military stacks (rotates on lost contact / reconcealment)
   - `vh_c_<k>` — non-empty concealed cargo carriers on `ObservedConcealedStackV2.cargoGroups` (preserving per-carrier cargo grouping across snapshots, `ObservationPatchV2` deltas, folding, restore, and handle rotation — distinguishing `[2, 0]` from `[1, 1]`)
2. **Field-Typed Two-Phase Command Validation:** Inbound Province seat commands undergo: (a) alias authentication and reverse-resolution into `{ aliasedAction, canonicalAction }` (walking strictly runtime-entity reference fields and immediately rejecting any raw `GENERATED_ENTITY_ID_RE` token with `INVALID_ACTION`); (b) `validateIntent` on `aliasedAction` against the identically aliased `ObservedState` and `matchedPrompt`; (c) execution and recording of `canonicalAction` in `actionLog` / `recentActionSuffix` only after validation passes.

### 3.3 Role-AND-Kind-Keyed Private Allocators & Causal Parent Discipline
1. Public `UnitState` and `MissionGroupState` IDs draw strictly from `nextEntitySeq` (`<= 999_999_999`).
2. Province adds disjoint `nextPrivateEntitySeqByRole[role][hq | mod | reveal | reinf]` (`prv_<role>_<subKind>_<seq>`) and `nextPrivateFrameSeqByRole[role]` (`prv_frame_<role>_<seq>`). **No `prv_*` ID is ever projected to the opposing role**; cross-role references strictly use viewer-local `vh_t_<k>` aliases.
3. **Causal Parent Discipline:** `ObservationEvent.causeSeq` (and UI `PresentationBeat.causalParentSeq`) MUST reference only a viewer-visible `seq` or an explicit public procedure root — never an unprojected hidden event.

---

## 4. Positive Disclosure, Covert Courier & Permitted Public Inference Rules

### 4.1 Explicit Positive Disclosures
- **`2 S` Sabotage:** Reveals the targeted concealed military stack; survivors reconceal only after all reveal grants expire.
- **Concealed-Unit Elimination:** Discloses the identity of the eliminated unit without revealing surviving concealed units (`space.rakeFire` and PDB attacks never reveal surviving concealed moving/attacking units).
- **Owner-Selected `1 T` / `2 T` Subvert Troops & `locals_raid_enemy`:** Non-phasing owner selects the removed unit via their own bound seat; only the removed unit is disclosed.
- **Temporary Hyperjump, Search & Combat Reveal Grants:** Non-`useConcealedNav2` Hegemony military hyperjumps (`end_of_hyperjump`), military searches (`end_of_search`, plus `military.hq_sweep_strength_revealed`), and Province combat/target-choice reveals (`end_of_combat`) use viewer-scoped grants leaving `unit.revealed === false`, emit occurrence-time `military.hyperjump_strength_revealed` before automatic arrival expiry, share one projector across `projection/military.ts` and `projection/province.ts`, and reconceal only when the **final** overlapping grant expires (non-surface combat/search reveals that set `unit.revealed = true` reconceal across all active non-eliminated locations).
- **Covert Courier Noninterference (`T2-RUL-11`) & 2×4 Detected Relocation Matrix (`relocatable_extension`):**
  - Silent courier legs mutate only private `hq.inTransit` state and draw strictly from isolated `hqSubCounters.courier` (never mutating public `OperativeState.detected`, activity, lane, or transport visibility, and never shifting `hq.sweep` or exclusion dice).
  - *Previously unrevealed HQ:* `neither` → silent (`hqRevealed = false`); `departure-only` / `arrival-only` / `both` → generic planet-level `detected_transport_departure(originPlanetId)` / `detected_transport_arrival(destinationPlanetId)` + standard pilot/transport detection, keeping `hqRevealed = false` (no exact environ confirmation).
  - *Previously revealed HQ:* `neither` → silent clear (`hqRevealed = false`, zero Hegemony notification, prior immutable facts retained); `departure-only` / `arrival-only` / `both` → `hqRevealed` remains `true` at destination and appends a new immutable `"HQ confirmed at <environ>, T<n>"` fact strictly upon successful completion (preserving earlier facts; spilling older facts losslessly into ZigZag-varint `archivedHqFacts` above `HQ_IMMUTABLE_FACT_CAP = 256` while retaining 100% of `planet_excluded` and the latest `hq_confirmed` per Environ in the active tail).
  - *Failed Destination Recheck / Courier Destruction:* Retains origin, consumes non-refundable cost, applies interruption cooldown, emits **no** arrival roll (on failed recheck/pre-checkpoint interrupt) and **no** destination confirmation.

### 4.2 Permitted Public Inferences (Explicitly Distinct from Leaks)
UI and `public-belief-overlay.ts` tag these strictly as **`"Inferred from Public Play"`** (never `"Confirmed"`):
1. A non-disclosing 9th intel gain or repeat planet exclusion in `relocatable_extension`.
2. Exposed-HQ instant victory failing to fire after a completed evaluation window when Hegemony previously confirmed HQ and Insurgent controls `0` planets — **strictly gated on that predicate being enabled** (completely suppressed whenever `VAR-OB-05` or `VAR-EO-14` disables it).
3. A Control-Checkpoint-timed `detected_transport_arrival(destinationPlanetId)` identifying the relocated HQ's planet while keeping exact environ unconfirmed (`hqRevealed === false` for a previously unrevealed HQ; suppressed when public courier destruction occurred on that arrival sighting).

---

## 5. Persistence (`scv3:`), Zero-Action Phase Rewind & `releaseAt` Publication Contracts

1. **`scv3:` Authenticated Checkpoint Envelope & Rollover:**
   - Deterministic rev-0 post-bootstrap checkpoint + authenticated checkpoint-snapshot + `checkpointBaseContinuation` (including `interveningAction` and `rewindTransitionSummaries`) + compaction-invariant rolling `computeStateHashV3` / `EventPrefixDigest` (including `lastKnownEvidenceByRole` for all live entity types) + outer `checkpointEnvelopeHash` (covering `recentActionSuffixHash`, `terminalUndoStateHash`, and `terminalAuthoritativeStateHash`) + `seatStreamBasesByRole` + centralized `visibleCursor(role)` / `nextObsSeq(role)` + non-leaking `resync_snapshot` fold + keyed `planetDeltas` emission/merge via `ObservationPatchV2` and `delta.id` (`ObservedPlanetV2.id`).
   - Public history rolls over strictly at viewer-public boundaries (`importedViewerObsSeq` / last public Player Turn boundary; bounded by **`PUBLIC_HISTORY_ROLLOVER_EVENTS = 512`** OR **`PUBLIC_HISTORY_ROLLOVER_BYTES = 524_288`** — never cut at hidden `baseRevision`).
   - Save envelopes roll over at `64` actions or `32 KiB` (`32,768 B`) with fixed padded **`PRIVATE_BLOCK_BYTES = 262_144`** using canonical catalog-ordinal, checkpoint-relative 1-byte active-entity ordinal (`recentActionSuffix`), `1–5 B` typed allocator-ordinal, positional binary records, and bounded residual string dictionary (separate binary `<= 1,028 KiB` vs UTF-8/Base64 `<= 1.4 MiB` limits), async IndexedDB storage (`V11`), and fault-injection-only non-leaking `PRIVATE_CONTAINER_OVERFLOW` isolation.
2. **Zero-Action Phase Rewind Parity:** Any RNG draw, card access, hidden inspection, opponent disclosure, opponent prompt/pass, simultaneous commitment, `hq_transit_init` (for Hegemony human under `relocatable_extension`), Player Turn end, Control Checkpoint, or terminal outcome clears `phaseRewindCheckpoints` with public barrier reason `"phase_boundary_barrier"` (exact tooltip: `"Rewind unavailable: cannot cross a turn, checkpoint, or HQ transit boundary."`). Execution performs synchronized public clock rollback incrementing `revision` and both seats' `viewRevisions`.
3. **`releaseAt` Human-Seat Publication Adapter:** Gates reads, subscribers, saves/exports, `concede()`, and **both rejections and successful simultaneous command responses** (`submit`, `submitDecision`, `undo`, `rewindPhase`, `focusHubTab`) so AI think-time, overruns, or crashes never leak across `releaseAt` pacing boundaries.

---

## 6. Complete 11-Vector Leak-Mutation & 15-Gate Browser Verification Suite

Every vector below MUST be guarded by an automated mutation test that injects a deliberate leak in that vector and asserts CI catches it (`11/11` caught), paired with the **15 browser gates** (10 campaign acceptance gates: `UI-NI-HQ-SILENT-RELOC`, `UI-NI-RAW-PROJECTION`, `UI-RULE-CAMP-WINDOW`, `UI-RULE-DEADLINE`, `UI-NI-AI-OVERRUN`, `UI-NI-AI-CRASH`, `UI-NI-SAVE-BOUNDARY`, `UI-HQ-DETECTED-RELOC`, `UI-HQ-FAILED-RECHECK`, `UI-RULE-PLAYBACK-LOCK`; plus 5 engine browser gates: `UI-NI-UNDO`, `UI-NI-AUDIO`, `UI-NI-WAITING`, `UI-NI-ERROR`, `UI-NI-DROP-TARGETS`):

| # | Leak Vector | Injected Mutation | Required Detection Gate |
|---|---|---|---|
| **V1** | Opponent Prompt Kind | Expose opponent `DecisionKind` or interrupt nesting depth in `ObservedState` / UI | Raw-projection & noninterference suite |
| **V2** | Global Revision & Action Count | Include authoritative global `revision` or `actionCount` in serialized view or wire response | `UI-NI-RAW-PROJECTION` & host projection test |
| **V3** | Event Payload & Hidden `causeSeq` | Leak hidden unit/item data in `ObservationEvent.body` or reference an unprojected `causeSeq` | Event-stream noninterference test |
| **V4** | Legal-Action Enumeration | Let `enumerateLegal()` branch on hidden state (e.g., only allowing HQ Sweep where HQ actually sits, or leaking raw `possessionDeckNonEmpty`) | Public-only legality noninterference test |
| **V5** | Reaction-Window Existence | Open `item.respond`, detection, or interception windows conditionally on hidden ownership | Reaction-window parity test |
| **V6** | Validation-Error Oracle | Return differing `ActionErrorCode` or validation text depending on hidden state | Error-oracle parity test & `UI-NI-ERROR` |
| **V7** | Persistent Hidden Handles | Reuse concealed-stack (`vh_s_*`) or carrier (`vh_c_*`) handle ID across lost-contact / reconcealment boundary | Handle-rotation test |
| **V8** | Raw Scenario / Setup Disclosure | Pass unsplit `HostSetup` (e.g., hidden HQ or private queue) to non-owning client or AI | Split-loader & setup noninterference test |
| **V9** | Host Seed Exposure | Derive `AgentRng` from `matchSeed` or expose host PRNG state to client/AI | Seed-isolation test (varying `matchSeed` under identical views yields bit-identical AI output) |
| **V10** | Deck Order Leak | Expose unrevealed Action Deck, Galactic Event Deck, or opponent Strategic Assignment order | Deck-order noninterference test |
| **V11** | Unrevealed HQ & Timing/Storage Side Channels | Expose live `hqRevealed` / `knownSecretBaseLocationId` to Hegemony, leak Insurgent private RP/FP balance, leak AI think-time/overrun/crash timing past `releaseAt`, or leak differing private save sizes into client-visible quota/slot metadata | `UI-NI-HQ-SILENT-RELOC`, `UI-NI-AI-OVERRUN`, `UI-NI-AI-CRASH`, `UI-NI-SAVE-BOUNDARY` |
