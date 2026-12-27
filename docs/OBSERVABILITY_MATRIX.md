# Normative Observability, Projection & Positive-Disclosure Matrix

> **Normative Authority:** This specification defines the complete hidden-information barrier (**R5 / UX-3**) across all three engine tiers (`star_system`, `province`, `galactic`), all `RulesetConfig.hqMode` profiles (`disabled`, `fixed_baseline`, `relocatable_extension`), UI rendering, Web Worker isolation, save/replay boundaries, and the 11-vector noninterference theorem.

---

## 1. Normative Noninterference Theorem

For any two authoritative host trajectories $T_1, T_2$ whose role-$r$ **permitted views** are identical — where the permitted view is computed by an independent **reference projector** derived directly from this matrix (never reusing the production projector) — given equal `RoleSetup[r]`, equal role-$r$ submitted actions, equal `agentSeed`, equal `WorkBudget`, and the interactive wall-clock watchdog disabled:

1. Production projected `ObservedState` snapshots are bit-identical.
2. `ObservationEvent` batches (`seq`, `turn`, `phase`, `causeSeq`, `body`) and `foldObservations(events[0..n])` are bit-identical.
3. `LegalActionSpace` enumerations, categories, and canonical ordering are bit-identical.
4. Prompt metadata (`kind`, `promptOrdinal`, `deadlinePhase`) and validation error codes are bit-identical (after canonicalizing independently issued opaque `decisionToken`s, which MUST NOT encode hidden state).
5. Client-visible DOM structure, ARIA trees, CSS classes, tooltips, SVG `<title>`s, focus order, playback dwell pacing (`releaseAt`), undo availability/reasons, and client-visible storage/slot metadata are bit-identical.
6. `PlayerAgentV2` belief snapshots and selected actions for role $r$ are bit-identical.

---

## 2. Entity-Field Observability Matrix

| Entity / Domain Field | Viewer Role | Existence | Location | Identity | Strength / Stats | Status / Metadata | Reveal Trigger | Expiry / Reconceal Trigger |
|---|---|---|---|---|---|---|---|---|
| **Own Military Units** | Owner | Public | Exact environ / orbit | Exact template | Exact strength & capabilities | Exact | Setup / spawn | Never hidden from owner |
| **Opposing Concealed Military Stack** (`unitStrengthRevealed: false`) | Non-owner | Public (stack presence & count) | Exact environ / orbit | **Hidden** (uniform concealed glyph, rotating viewer handle) | **Hidden** (no capability tags, filters, or sort keys) | **Hidden** | Combat, all-in military search, `2 S` Sabotage, `1 I`/`2 I` intel, elimination, owner-selected `1 T`/`2 T` subversion (removed unit only) | Independent expiry of **all** overlapping reveal grants; handle rotates on lost contact |
| **Opposing Revealed Military Units** (`unitStrengthRevealed: true`) | Non-owner | Public | Exact environ / orbit | Exact template | Exact strength & capabilities | Exact | Any reveal trigger above | Expiry of final overlapping reveal grant (unless `VAR-OB-01` `persistInspectedMobileVisibility` active) |
| **Own Operatives / Commanders** | Owner | Public | Exact | Exact | Exact (incl. wounds) | Exact (`detected`, `acted`, `prisoner`, `disabled`) | Setup / recruit | Never hidden from owner |
| **Opposing Operatives** (`undetectedOperativeVisibility: "public_untargetable"` Phase 1 default) | Non-owner | Public | Public environ / orbit | Public | Public base + wounds | `detected` / `undetected` (untargetable by ordinary search until `detected`) | Setup / movement | If configured `"hidden_from_opponent"`, hidden until detection/sighting; handle rotates on lost contact |
| **Own Possessions & Transports** | Owner | Private | With owner | Exact | Exact modes & durability | Exact (`concealed` / `declared` / `damaged`) | Acquisition | Never hidden from owner |
| **Opposing Undeclared Possessions** (`possessionCountsVisible: false` default) | Non-owner | **Hidden** (zero count, zero DOM/ARIA) | **Hidden** | **Hidden** | **Hidden** | **Hidden** | Explicit owner declaration / use, confiscation, or capture disposition | Permanent once declared/confiscated; if returned to pool, hidden again |
| **Planetary Secrets** | Both (unrevealed) | Public marker (`Unrevealed Secret`) | Planet | **Hidden** | **Hidden** | **Hidden** | Opposing-search start (Insurgent turn), orbital intel object/trait (at opposing-search start only), or Insurgent Galactic Intelligence inspect (role-private) | Publicly revealed or permanently removed (e.g., archive trap removal) |
| **Action Deck Order** | Both | Public count (when projected) | Current environ draw sequence | **Hidden** (drawn/discarded cards visible per draw rules) | n/a | n/a | Card drawn | Reshuffled at end of each environ's mission resolution |
| **Galactic Events Deck** | Both | Public count | Deck | **Hidden** until drawn | n/a | Public once active | Galactic Event Stage draw | Expires at end of Game Turn (unless `permanent`) |
| **Strategic Assignment Queue (14 cards)** | Hegemony (owner) | Private full queue | Ordered slots `#1..#14` | Exact | n/a | Exact | Setup arrangement | Publicly revealed one card per Strategic Assignment Stage |
| **Strategic Assignment Queue (14 cards)** | Insurgent (non-owner) | Active card public; remaining queue **Hidden** | Active card public | **Hidden** except authorized role-private Galactic Intelligence peek of **next card only** (`"Only you can see this"`) | n/a | n/a | Active card reveal OR authorized Insurgent Galactic Intelligence peek | Peek expires when that card becomes active; never exposes remaining queue or later reconstructions |
| **Hidden HQ (`fixed_baseline`)** | Insurgent (owner) | Private | Exact environ | Exact | Exact | Live `hqRevealed` | Setup selection | Never hidden from Insurgent |
| **Hidden HQ (`fixed_baseline`)** | Hegemony (non-owner) | Publicly known to exist | **Hidden** | **Hidden** | **Hidden** | Immutable timestamped planet exclusions (`2` auto-sampled per intel gain); mandatory disclosure on 9th gain; self-disclosure on resource-track deploy or PDB level upgrade at HQ | 9th intel gain, resource-track deploy at HQ, PDB level upgrade at HQ, or direct combat discovery | Permanent once disclosed in `fixed_baseline` |
| **Hidden HQ (`relocatable_extension`)** | Insurgent (owner) | Private | Exact environ + `inTransit` destination | Exact | Exact private RP/FP balance & cooldown ordinal | Live `hqRevealed`, `inTransit`, `cooldownRemainingPlayerTurns` | Setup selection | Never hidden from Insurgent |
| **Hidden HQ (`relocatable_extension`)** | Hegemony (non-owner) | Publicly known to exist | **Hidden** | **Hidden** | **Insurgent RP/FP balance is PRIVATE** (only public accruals & public spends shown) | **NO live `hqRevealed` lamp!** Strictly immutable timestamped facts (`"HQ confirmed at <environ>, T<n>"`, `"Excluded as of T<n>"`, generic planet-level departure/arrival pings) | Public-legality **HQ Sweep** success, direct combat at HQ, or detected transit of an **already-revealed** HQ upon successful completion | Silent relocation clears `hqRevealed` internally with **zero** Hegemony notification; prior immutable facts are never erased |
| **Pending Opponent Decisions** | Non-deciding role | `{ role, waiting: true }` | n/a | **Hidden** (no `DecisionKind`, no nesting depth, no sub-step count) | n/a | `"Waiting for <OpponentFactionName>…"` | Prompt opens | Prompt resolves |

---

## 3. Canonical Ordering & Ephemeral Handle Rules

1. **Public Entities** (provinces, systems, planets, environs, revealed units, public operatives) sort deterministically by **manifest declaration index** — never by entity ID strings (preserving R4 ID-Renaming Invariance).
2. **Hidden / Unrevealed Entities** (concealed military stacks, hidden operatives when configured) receive viewer-local **ephemeral handles** sorted strictly by **first-observed `obsSeq`**.
3. Whenever contact is lost (e.g., stack reconceals or moves out of observation), the ephemeral handle **rotates** upon next sighting so no client or AI can link identities across lost-contact boundaries.
4. **Causal Parent Discipline:** `ObservationEvent.causeSeq` (and UI `PresentationBeat.causalParentSeq`) MUST reference only a viewer-visible `seq` or an explicit public procedure root — never an unprojected hidden event.

---

## 4. Positive Disclosure & Permitted Public Inference Rules

### 4.1 Explicit Positive Disclosures
- **`2 S` Sabotage:** Reveals the targeted concealed military stack; survivors reconceal only after all reveal grants expire.
- **Concealed-Unit Elimination:** Discloses the identity of the eliminated unit without revealing surviving concealed units.
- **Owner-Selected `1 T` / `2 T` Subvert Troops & `locals_raid_enemy`:** Non-phasing owner selects the removed unit via their own bound seat; only the removed unit is disclosed.
- **Overlapping Reveal Grants:** Independent expiry timers (e.g., combat reveal + turn-duration `1 I` reveal) reconceal only when the **final** grant expires.
- **2×4 Detected Relocation Matrix (`relocatable_extension`):**
  - *Previously unrevealed HQ:* `neither` → silent (`hqRevealed = false`); `departure-only` / `arrival-only` / `both` → generic planet-level `detected_transport_departure(originPlanetId)` / `detected_transport_arrival(destinationPlanetId)` + standard pilot/transport detection, keeping `hqRevealed = false` (no exact environ confirmation).
  - *Previously revealed HQ:* `neither` → silent clear (`hqRevealed = false`, zero Hegemony notification, prior immutable facts retained); `departure-only` / `arrival-only` / `both` → `hqRevealed` remains `true` at destination and appends a new immutable `"HQ confirmed at <environ>, T<n>"` fact strictly upon successful completion (preserving earlier facts).
  - *Failed Destination Recheck:* Retains origin, consumes non-refundable cost, applies interruption cooldown, emits **no** arrival roll, **no** destination confirmation, and **no** additional opponent notice (preserving any departure sighting already emitted at initiation).

### 4.2 Permitted Public Inferences (Explicitly Distinct from Leaks)
UI and `public-belief-overlay.ts` tag these strictly as **`"Inferred from Public Play"`** (never `"Confirmed"`):
1. A non-disclosing 9th intel gain or repeat planet exclusion in `relocatable_extension`.
2. Exposed-HQ instant victory failing to fire after a completed evaluation window when Hegemony previously confirmed HQ and Insurgent controls `0` planets — **strictly gated on that predicate being enabled** (completely suppressed whenever `VAR-OB-05` or `VAR-EO-14` disables it).
3. A Control-Checkpoint-timed `detected_transport_arrival(destinationPlanetId)` identifying the relocated HQ's planet while keeping exact environ unconfirmed (`hqRevealed === false` for a previously unrevealed HQ).

---

## 5. Complete 11-Vector Leak-Mutation Verification Suite

Every vector below MUST be guarded by an automated mutation test that injects a deliberate leak in that vector and asserts CI catches it (`11/11` caught):

| # | Leak Vector | Injected Mutation | Required Detection Gate |
|---|---|---|---|
| **V1** | Opponent Prompt Kind | Expose opponent `DecisionKind` or interrupt nesting depth in `ObservedState` / UI | Raw-projection & noninterference suite |
| **V2** | Global Revision & Action Count | Include authoritative global `revision` or `actionCount` in serialized view or wire response | `UI-NI-RAW-PROJECTION` & host projection test |
| **V3** | Event Payload & Hidden `causeSeq` | Leak hidden unit/item data in `ObservationEvent.body` or reference an unprojected `causeSeq` | Event-stream noninterference test |
| **V4** | Legal-Action Enumeration | Let `enumerateLegal()` branch on hidden state (e.g., only allowing HQ Sweep where HQ actually sits) | Public-only legality noninterference test |
| **V5** | Reaction-Window Existence | Open `item.respond` or similar window conditionally on hidden possession ownership | Reaction-window parity test |
| **V6** | Validation-Error Oracle | Return differing `ActionErrorCode` or validation text depending on hidden state | Error-oracle parity test |
| **V7** | Persistent Hidden Handles | Reuse concealed-stack handle ID across lost-contact / reconcealment boundary | Handle-rotation test |
| **V8** | Raw Scenario / Setup Disclosure | Pass unsplit `HostSetup` (e.g., hidden HQ or private queue) to non-owning client or AI | Split-loader & setup noninterference test |
| **V9** | Host Seed Exposure | Derive `AgentRng` from `matchSeed` or expose host PRNG state to client/AI | Seed-isolation test (varying `matchSeed` under identical views yields bit-identical AI output) |
| **V10** | Deck Order Leak | Expose unrevealed Action Deck, Galactic Event Deck, or opponent Strategic Assignment order | Deck-order noninterference test |
| **V11** | Unrevealed HQ & Timing/Storage Side Channels | Expose live `hqRevealed` / `knownSecretBaseLocationId` to Hegemony, leak Insurgent private RP/FP balance, leak AI think-time/overrun/crash timing past `releaseAt`, or leak differing private save sizes into client-visible quota errors | `UI-NI-HQ-SILENT-RELOC`, `UI-NI-AI-OVERRUN`, `UI-NI-AI-CRASH`, `UI-NI-SAVE-BOUNDARY` |
