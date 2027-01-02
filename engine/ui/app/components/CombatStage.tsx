import { useMemo } from "preact/hooks";
import { resolveCharacterDef } from "../../../core/character-resolve.js";
import type {
  EventLogEntry,
  ObservedState,
  PublicCatalog,
  Role,
  VisiblePrompt,
} from "../../../core/client.js";
import type { ObservedEnviron, ObservedOperative } from "../../../core/projection/types.js";
import type { PlaybackLogEntry } from "../../view-model/playback.js";
import { Portrait } from "./Artwork.js";
import { formatEventTitle, mergePublicEvents, type NormalizedEventRecord } from "./MissionConsole.js";
import "../../styles/combat-stage.css";

const PIP_COORDS: Readonly<Record<number, readonly (readonly [number, number])[]>> = {
  1: [[18, 18]],
  2: [[10, 10], [26, 26]],
  3: [[10, 10], [18, 18], [26, 26]],
  4: [[10, 10], [26, 10], [10, 26], [26, 26]],
  5: [[10, 10], [26, 10], [18, 18], [10, 26], [26, 26]],
  6: [[10, 9], [26, 9], [10, 18], [26, 18], [10, 27], [26, 27]],
};

export function DieFace({
  value,
  tone = "neutral",
  label,
  size = 36,
}: {
  readonly value: number;
  readonly tone?: "neutral" | "hit" | "danger" | "insurgent" | "hegemony";
  readonly label?: string | undefined;
  readonly size?: number;
}) {
  const clamped = Math.max(1, Math.min(6, Math.round(value)));
  const pips = PIP_COORDS[clamped] ?? PIP_COORDS[1]!;
  return (
    <span class="sp-die-wrap" data-tone={tone}>
      <svg
        class="sp-die"
        width={size}
        height={size}
        viewBox="0 0 36 36"
        role="img"
        aria-label={label ? `${label}: rolled ${clamped}` : `Rolled ${clamped}`}
      >
        <rect x="2" y="2" width="32" height="32" rx="6" class="sp-die-body" />
        {pips.map(([cx, cy], idx) => (
          <circle key={idx} cx={cx} cy={cy} r="3.1" class="sp-die-pip" />
        ))}
      </svg>
      {label && <small class="sp-die-label">{label}</small>}
    </span>
  );
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function asStrArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function lookupEnvironLabel(catalog: PublicCatalog, environId: string | null): string {
  if (!environId) return "";
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      const env = p.environs.find(e => e.id === environId);
      if (env) return `${p.name} · ${env.name}`;
    }
  }
  return environId;
}

function lookupPlanetLabel(catalog: PublicCatalog, planetId: string | null): string {
  if (!planetId) return "";
  for (const sys of catalog.systems) {
    const p = sys.planets.find(pl => pl.id === planetId);
    if (p) return p.name;
  }
  return planetId;
}

function roleLabel(role: Role | string | null | undefined): string {
  if (role === "insurgent") return "Insurgents";
  if (role === "hegemony") return "Hegemony";
  return "Forces";
}

function WoundPips({ wounds, endurance }: { readonly wounds: number; readonly endurance: number }) {
  const slots = Math.max(endurance, wounds, 1);
  return (
    <span class="sp-wound-pips" aria-label={`${wounds} of ${endurance} wounds`}>
      {Array.from({ length: slots }, (_, idx) => (
        <i key={idx} class={idx < wounds ? "sp-pip-wounded" : "sp-pip-healthy"} aria-hidden="true" />
      ))}
    </span>
  );
}

function OperativeFighterRow({
  op,
  catalog,
  assetMap,
}: {
  readonly op: ObservedOperative;
  readonly catalog: PublicCatalog;
  readonly assetMap: Readonly<Record<string, string>>;
}) {
  const def = resolveCharacterDef(catalog, op);
  const portrait = def?.assetRefs?.portrait ? assetMap[def.assetRefs.portrait] : undefined;
  const end = def?.endurance ?? 3;
  const cmb = def?.combat ?? 2;
  const intStat = def?.intelligence ?? 1;
  return (
    <div class="sp-fighter-row" data-role={op.role}>
      {portrait && <Portrait src={portrait} size={32} />}
      <div class="sp-fighter-info">
        <strong>{def?.name ?? op.id}</strong>
        <small>
          CMB {Math.max(0, cmb - op.wounds)} · INT {intStat} · END {end}
          {op.disabledThisPhase ? " · Disabled" : ""}
          {op.detected ? " · Detected" : ""}
        </small>
      </div>
      <WoundPips wounds={op.wounds} endurance={end} />
    </div>
  );
}

function MilitarySideColumn({
  role,
  tag,
  env,
  catalog,
  assetMap,
  namedLeaderId,
}: {
  readonly role: Role;
  readonly tag: string;
  readonly env: ObservedEnviron;
  readonly catalog: PublicCatalog;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly namedLeaderId?: string | null;
}) {
  const revealed = env.military.filter(
    (m): m is Extract<ObservedEnviron["military"][number], { kind: "revealed_unit" }> =>
      m.kind === "revealed_unit" && m.role === role,
  );
  const concealedCount = env.military
    .filter(
      (m): m is Extract<ObservedEnviron["military"][number], { kind: "concealed_stack" }> =>
        m.kind === "concealed_stack" && m.role === role,
    )
    .reduce((sum, s) => sum + s.count, 0);
  const totalSp = revealed.reduce((sum, u) => sum + u.environCombat, 0);
  const leaders = env.operatives.filter(
    op =>
      op.role === role &&
      !op.disabledThisPhase &&
      (op.lane === "military_stack" || op.id === namedLeaderId),
  );

  // Aggregate revealed units by template for compact display
  const grouped = new Map<string, { name: string; sp: number; count: number }>();
  for (const u of revealed) {
    const tpl = catalog.units.find(t => t.id === u.templateId);
    const key = `${u.templateId}:${u.environCombat}`;
    const prev = grouped.get(key);
    if (prev) prev.count += 1;
    else grouped.set(key, { name: tpl?.name ?? "Unit", sp: u.environCombat, count: 1 });
  }

  return (
    <div class="sp-combat-side" data-role={role}>
      <header class="sp-combat-side-head">
        <span class="sp-combat-tag">{tag}</span>
        <strong>{roleLabel(role)}</strong>
        <span class="sp-combat-sp">
          {revealed.length > 0 ? `${totalSp} SP` : concealedCount > 0 ? "? SP" : "0 SP"}
          {revealed.length > 0 && concealedCount > 0 ? ` + ?×${concealedCount}` : ""}
        </span>
      </header>
      <div class="sp-combat-roster">
        {[...grouped.values()].map((item, idx) => (
          <span key={idx} class="sp-unit-chip">
            {item.count > 1 ? `${item.count}× ` : ""}
            {item.name} <b>{item.sp}</b>
          </span>
        ))}
        {concealedCount > 0 && (
          <span class="sp-unit-chip sp-unit-concealed">
            Concealed ×{concealedCount} <b>?</b>
          </span>
        )}
        {revealed.length === 0 && concealedCount === 0 && (
          <span class="sp-muted">No military units</span>
        )}
      </div>
      {leaders.length > 0 && (
        <div class="sp-combat-leaders">
          {leaders.map(leader => {
            const def = resolveCharacterDef(catalog, leader);
            const portrait = def?.assetRefs?.portrait ? assetMap[def.assetRefs.portrait] : undefined;
            return (
              <span key={leader.id} class="sp-leader-badge">
                {portrait && <Portrait src={portrait} size={22} />}
                <span>{def?.name ?? leader.id}</span>
                <b>LDR {def?.leadership ?? 0}</b>
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

const COMBAT_PROMPT_KINDS = new Set<string>([
  "combat.declare",
  "combat.nameLeader",
  "combat.order",
  "loss.allocate",
  "loss.allocateTransit",
  "opcombat.engage",
  "opcombat.posture",
  "opcombat.allocateWounds",
  "opcombat.resolveDisabled",
  "search.declare",
  "search.respond",
]);

export function isCombatStagePrompt(kind: string | undefined): boolean {
  return kind !== undefined && COMBAT_PROMPT_KINDS.has(kind);
}

function findLatestEnvironRoll(
  events: readonly NormalizedEventRecord[],
  environId: string | null,
  kinds: readonly string[],
  stopKinds: readonly string[] = [],
): NormalizedEventRecord | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.kind === "turn.started" || ev.kind === "phase.started" || stopKinds.includes(ev.kind)) break;
    if (!kinds.includes(ev.kind)) continue;
    const evEnv = asStr(ev.data["environId"]);
    if (environId && evEnv !== environId) continue;
    return ev;
  }
  return null;
}

export function CombatStage({
  prompt,
  observed,
  catalog,
  draft,
  assetMap,
  seededEvents,
  playbackLog,
}: {
  readonly prompt: VisiblePrompt;
  readonly observed: ObservedState;
  readonly catalog: PublicCatalog;
  readonly draft: Readonly<Record<string, unknown>>;
  readonly assetMap: Readonly<Record<string, string>>;
  readonly seededEvents?: readonly EventLogEntry[] | undefined;
  readonly playbackLog?: readonly PlaybackLogEntry[] | undefined;
}) {
  const ctx = prompt.context;
  const environId = asStr(ctx["environId"]) ?? asStr(draft["environId"]);
  const env = useMemo(
    () =>
      environId
        ? observed.planets?.flatMap(p => p.environs).find(e => e.id === environId) ?? null
        : null,
    [observed.planets, environId],
  );
  const mergedEvents = useMemo(
    () => mergePublicEvents(seededEvents, playbackLog),
    [seededEvents, playbackLog],
  );

  if (!isCombatStagePrompt(prompt.kind) || !env) return null;

  const locationLabel = lookupEnvironLabel(catalog, env.id);
  const activeTurnRole: Role = observed.turnContext?.activeTurnRole ?? observed.viewerRole;

  // --- 1. Military Combat & Loss Allocation ---
  if (
    prompt.kind === "combat.declare" ||
    prompt.kind === "combat.nameLeader" ||
    prompt.kind === "combat.order" ||
    prompt.kind === "loss.allocate" ||
    prompt.kind === "loss.allocateTransit"
  ) {
    const latestMilRoll = findLatestEnvironRoll(mergedEvents, env.id, [
      "military_combat.rolled",
      "combat.resolved",
      "defense_fire.resolved",
    ]);
    const attackerRole: Role =
      (asStr(ctx["attackerRole"]) as Role | null) ??
      (asStr(latestMilRoll?.data["attackerRole"]) as Role | null) ??
      activeTurnRole;
    const defenderRole: Role = attackerRole === "insurgent" ? "hegemony" : "insurgent";
    const lossCeiling = asNum(ctx["lossCeiling"]);
    const maxFeasible = asNum(ctx["maxFeasibleRemoval"]);
    const rollDie = latestMilRoll ? asNum(latestMilRoll.data["die"]) ?? asNum(latestMilRoll.data["combatRoll"]) : null;
    const rollCol = latestMilRoll ? asStr(latestMilRoll.data["column"]) ?? asStr(latestMilRoll.data["columnKey"]) : null;
    const attLoss = latestMilRoll
      ? asNum(latestMilRoll.data["attackerLoss"]) ?? asNum(latestMilRoll.data["attackerLossPoints"])
      : null;
    const defLoss = latestMilRoll
      ? asNum(latestMilRoll.data["defenderLoss"]) ?? asNum(latestMilRoll.data["defenderLossPoints"])
      : null;

    return (
      <section class="sp-combat-stage" data-testid="combat-stage" aria-label="Military combat overview">
        <header class="sp-combat-stage-head">
          <span class="sp-combat-kicker">
            {prompt.kind.startsWith("loss.") ? "Allocate Casualties" : "Military Engagement"}
          </span>
          <strong>{locationLabel}</strong>
        </header>

        {rollDie !== null && prompt.kind.startsWith("loss.") && (
          <div class="sp-combat-roll-strip" data-testid="combat-stage-roll">
            <DieFace value={rollDie} tone="danger" label="CRT Roll" size={34} />
            <div class="sp-combat-roll-meta">
              <div class="sp-combat-badges">
                {rollCol && <span class="sp-outcome-chip">Col {rollCol}</span>}
                {attLoss !== null && <span class="sp-outcome-chip" data-tone={attLoss > 0 ? "danger" : "neutral"}>Attacker −{attLoss} SP</span>}
                {defLoss !== null && <span class="sp-outcome-chip" data-tone={defLoss > 0 ? "hit" : "neutral"}>Defender −{defLoss} SP</span>}
              </div>
              {lossCeiling !== null && (
                <small>
                  Select units to absorb up to <strong>{maxFeasible ?? lossCeiling} SP</strong> of losses.
                </small>
              )}
            </div>
          </div>
        )}

        <div class="sp-combat-vs">
          <MilitarySideColumn
            role={attackerRole}
            tag="Attacker"
            env={env}
            catalog={catalog}
            assetMap={assetMap}
            namedLeaderId={asStr(ctx["attackerLeaderId"])}
          />
          <span class="sp-vs-badge" aria-hidden="true">VS</span>
          <MilitarySideColumn
            role={defenderRole}
            tag="Defender"
            env={env}
            catalog={catalog}
            assetMap={assetMap}
            namedLeaderId={asStr(ctx["defenderLeaderId"])}
          />
        </div>
      </section>
    );
  }

  // --- 2. Operative Combat ---
  if (prompt.kind.startsWith("opcombat.")) {
    const round = asNum(ctx["round"]) ?? 1;
    const mode = asStr(ctx["mode"]) ?? asStr(draft["mode"]);
    const objective = asStr(ctx["objective"]) ?? asStr(draft["objective"]);
    const source = asStr(ctx["source"]);
    const creatureId = asStr(ctx["creatureId"]);
    const creatureWounds = asNum(ctx["creatureWounds"]) ?? 0;
    const creature = creatureId ? catalog.creatures.find(c => c.id === creatureId) : undefined;
    const woundsToAllocate = asNum(ctx["woundsToAllocate"]) ?? asNum(ctx["requiredWounds"]);

    const attackerIds = asStrArr(ctx["attackerIds"]);
    const defenderIds = asStrArr(ctx["defenderIds"]);
    const targetIds = asStrArr(ctx["targetOperativeIds"]);

    const attOps = attackerIds.length > 0
      ? env.operatives.filter(op => attackerIds.includes(op.id))
      : prompt.kind === "opcombat.engage" && source !== "squad" && source !== "residents" && !creatureId
        ? env.operatives.filter(op => op.role === prompt.role && (op.lane === "mission_stack" || op.lane === "military_stack"))
        : [];
    const defOps = defenderIds.length > 0
      ? env.operatives.filter(op => defenderIds.includes(op.id))
      : targetIds.length > 0
        ? env.operatives.filter(op => targetIds.includes(op.id))
        : env.operatives.filter(
            op => op.role !== (attOps[0]?.role ?? prompt.role) && (op.lane === "mission_stack" || op.lane === "military_stack"),
          );

    const latestOpRoll = prompt.kind === "opcombat.engage"
      ? null
      : findLatestEnvironRoll(
          mergedEvents,
          env.id,
          ["opcombat.rolled", "opcombat.round_resolved"],
          ["opcombat.started", "opcombat.finished"],
        );
    const attRoll = latestOpRoll ? asNum(latestOpRoll.data["attackerRoll"]) : null;
    const defRoll = latestOpRoll ? asNum(latestOpRoll.data["defenderRoll"]) : null;
    const col = latestOpRoll ? asStr(latestOpRoll.data["column"]) : null;
    const defWounds = latestOpRoll ? asNum(latestOpRoll.data["defenderWounds"]) : null;
    const attWounds = latestOpRoll ? asNum(latestOpRoll.data["attackerWounds"]) : null;
    const captures = latestOpRoll ? asNum(latestOpRoll.data["captures"]) ?? 0 : 0;

    return (
      <section class="sp-combat-stage" data-testid="combat-stage" aria-label="Operative combat overview">
        <header class="sp-combat-stage-head">
          <span class="sp-combat-kicker">
            Operative Combat · Round {round}
          </span>
          <strong>{locationLabel}</strong>
          <div class="sp-combat-badges">
            {mode && <span class="sp-outcome-chip">{mode === "firefight" ? "Firefight (2× Wounds)" : "Hand-to-Hand"}</span>}
            {objective && <span class="sp-outcome-chip">{objective === "capture" ? "Capture" : "Eliminate"}</span>}
          </div>
        </header>

        {attRoll !== null && (
          <div class="sp-combat-roll-strip" data-testid="combat-stage-roll">
            <div class="sp-dice-pair">
              <DieFace value={attRoll} tone="danger" label="Attacker" size={34} />
              {defRoll !== null && <DieFace value={defRoll} tone="hit" label="Defender" size={34} />}
            </div>
            <div class="sp-combat-roll-meta">
              <div class="sp-combat-badges">
                {col && <span class="sp-outcome-chip">Col {col}</span>}
                {defWounds !== null && (
                  <span class="sp-outcome-chip" data-tone={defWounds > 0 ? "danger" : "neutral"}>
                    Defender {defWounds}W
                  </span>
                )}
                {attWounds !== null && (
                  <span class="sp-outcome-chip" data-tone={attWounds > 0 ? "hit" : "neutral"}>
                    Attacker {attWounds}W
                  </span>
                )}
                {captures > 0 && (
                  <span class="sp-outcome-chip" data-tone="warn">{captures} Captured</span>
                )}
              </div>
              {woundsToAllocate !== null && prompt.kind === "opcombat.allocateWounds" && (
                <small>Assign <strong>{woundsToAllocate}</strong> wound{woundsToAllocate === 1 ? "" : "s"} among active defenders.</small>
              )}
            </div>
          </div>
        )}

        <div class="sp-combat-vs">
          <div class="sp-combat-side" data-role={attOps[0]?.role ?? "neutral"}>
            <header class="sp-combat-side-head">
              <span class="sp-combat-tag">Attacker</span>
              <strong>
                {creature
                  ? creature.name
                  : source === "squad"
                    ? "Military Squad"
                    : source === "residents"
                      ? "Hostile Residents"
                      : roleLabel(attOps[0]?.role)}
              </strong>
            </header>
            {creature ? (
              <div class="sp-fighter-row">
                <div class="sp-fighter-info">
                  <strong>{creature.name}</strong>
                  <small>CMB {creature.combat} · END {creature.endurance}</small>
                </div>
                <WoundPips wounds={creatureWounds} endurance={creature.endurance} />
              </div>
            ) : attOps.length > 0 ? (
              attOps.map(op => <OperativeFighterRow key={op.id} op={op} catalog={catalog} assetMap={assetMap} />)
            ) : (
              <span class="sp-muted">
                {source === "squad" ? "Armed patrol squad engaging in firefight" : "Opposing ambush force"}
              </span>
            )}
          </div>
          <span class="sp-vs-badge" aria-hidden="true">VS</span>
          <div class="sp-combat-side" data-role={defOps[0]?.role ?? "neutral"}>
            <header class="sp-combat-side-head">
              <span class="sp-combat-tag">Defender</span>
              <strong>{roleLabel(defOps[0]?.role)}</strong>
            </header>
            {defOps.length > 0 ? (
              defOps.map(op => <OperativeFighterRow key={op.id} op={op} catalog={catalog} assetMap={assetMap} />)
            ) : (
              <span class="sp-muted">Defending team</span>
            )}
          </div>
        </div>
      </section>
    );
  }

  // --- 3. Search ---
  const searcherIds = asStrArr(ctx["searcherIds"]);
  const searchType = asStr(ctx["searchType"]);
  const searcherRole: Role = prompt.kind === "search.declare" ? prompt.role : (prompt.role === "insurgent" ? "hegemony" : "insurgent");
  const targetRole: Role = searcherRole === "insurgent" ? "hegemony" : "insurgent";
  const searchers = searcherIds.length > 0
    ? env.operatives.filter(op => searcherIds.includes(op.id))
    : env.operatives.filter(op => op.role === searcherRole && (op.lane === "mission_stack" || op.lane === "military_stack"));
  const targets = env.operatives.filter(op => op.role === targetRole && op.lane === "mission_stack");

  return (
    <section class="sp-combat-stage" data-testid="combat-stage" aria-label="Search engagement overview">
      <header class="sp-combat-stage-head">
        <span class="sp-combat-kicker">
          {searchType === "military" ? "Military Sweep" : "Operative Search"}
        </span>
        <strong>{locationLabel}</strong>
      </header>
      <div class="sp-combat-vs">
        <div class="sp-combat-side" data-role={searcherRole}>
          <header class="sp-combat-side-head">
            <span class="sp-combat-tag">Searching</span>
            <strong>{roleLabel(searcherRole)}</strong>
          </header>
          {searchers.length > 0
            ? searchers.map(op => <OperativeFighterRow key={op.id} op={op} catalog={catalog} assetMap={assetMap} />)
            : <span class="sp-muted">Garrison sweep units</span>}
        </div>
        <span class="sp-vs-badge" aria-hidden="true">VS</span>
        <div class="sp-combat-side" data-role={targetRole}>
          <header class="sp-combat-side-head">
            <span class="sp-combat-tag">Hiding</span>
            <strong>{roleLabel(targetRole)}</strong>
          </header>
          {targets.length > 0
            ? targets.map(op => <OperativeFighterRow key={op.id} op={op} catalog={catalog} assetMap={assetMap} />)
            : <span class="sp-muted">Hidden target team</span>}
        </div>
      </div>
    </section>
  );
}

// --- Non-blocking Resolution Card for the center map stage ---

const DRAMATIC_KINDS = new Set([
  "military_combat.rolled",
  "combat.resolved",
  "military_combat.mutual_elimination",
  "opcombat.round_resolved",
  "opcombat.rolled",
  "search.resolved",
  "detection.resolved",
  "defense_fire.resolved",
  "mission.bonus_draw_resolved",
  "mission.action_card_drawn",
]);

export function findLatestDramaticBeat(
  recentBeats: readonly PlaybackLogEntry[],
  drawerOpen: boolean,
): PlaybackLogEntry | null {
  for (let i = recentBeats.length - 1; i >= 0; i--) {
    const beat = recentBeats[i]!;
    if (!DRAMATIC_KINDS.has(beat.kind)) continue;
    // When the Mission Console is open, it already renders the Action Card stage directly;
    // don't fall back to a stale earlier beat from before the card draw.
    if (drawerOpen && beat.kind === "mission.action_card_drawn") return null;
    return beat;
  }
  return null;
}

export function ResolutionCard({
  beat,
  catalog,
  extraCount,
  onOpenLog,
  onDismiss,
}: {
  readonly beat: PlaybackLogEntry;
  readonly catalog: PublicCatalog;
  readonly extraCount: number;
  readonly onOpenLog: (trigger: HTMLButtonElement) => void;
  readonly onDismiss: () => void;
}) {
  const d = beat.detail;
  const envLabel = lookupEnvironLabel(catalog, asStr(d["environId"]));
  const planetLabel = lookupPlanetLabel(catalog, asStr(d["planetId"]));
  const place = envLabel || planetLabel;

  let kicker = "Resolution";
  let title = place;
  let dice: { value: number; tone: "neutral" | "hit" | "danger"; label?: string }[] = [];
  let chips: { text: string; tone?: "hit" | "danger" | "warn" | "neutral" }[] = [];

  if (beat.kind === "military_combat.rolled" || beat.kind === "combat.resolved") {
    const die = asNum(d["die"]) ?? asNum(d["combatRoll"]);
    const col = asStr(d["column"]) ?? asStr(d["columnKey"]);
    const attLoss = asNum(d["attackerLoss"]) ?? asNum(d["attackerLossPoints"]) ?? 0;
    const defLoss = asNum(d["defenderLoss"]) ?? asNum(d["defenderLossPoints"]) ?? 0;
    kicker = "Military Combat";
    if (die !== null) dice = [{ value: die, tone: defLoss >= attLoss ? "hit" : "danger", label: "CRT" }];
    if (col) chips.push({ text: `Col ${col}` });
    chips.push({ text: `Attacker −${attLoss} SP`, tone: attLoss > 0 ? "danger" : "neutral" });
    chips.push({ text: `Defender −${defLoss} SP`, tone: defLoss > 0 ? "hit" : "neutral" });
  } else if (beat.kind === "military_combat.mutual_elimination") {
    kicker = "Military Combat";
    chips.push({ text: "Mutual Elimination", tone: "danger" });
  } else if (beat.kind === "opcombat.round_resolved" || beat.kind === "opcombat.rolled") {
    const round = asNum(d["round"]);
    const col = asStr(d["column"]);
    const attRoll = asNum(d["attackerRoll"]);
    const defRoll = asNum(d["defenderRoll"]);
    const defW = asNum(d["defenderWounds"]) ?? 0;
    const attW = asNum(d["attackerWounds"]) ?? 0;
    const captures = asNum(d["captures"]) ?? 0;
    kicker = `Operative Combat${round !== null ? ` · Round ${round}` : ""}`;
    if (attRoll !== null) dice.push({ value: attRoll, tone: "danger", label: "Att" });
    if (defRoll !== null) dice.push({ value: defRoll, tone: "hit", label: "Def" });
    if (col) chips.push({ text: `Col ${col}` });
    chips.push({ text: `Defender ${defW}W`, tone: defW > 0 ? "danger" : "neutral" });
    chips.push({ text: `Attacker ${attW}W`, tone: attW > 0 ? "hit" : "neutral" });
    if (captures > 0) chips.push({ text: `${captures} Captured`, tone: "warn" });
  } else if (beat.kind === "search.resolved") {
    const die = asNum(d["die"]);
    const sVal = asNum(d["searchValue"]);
    const hVal = asNum(d["hidingValue"]);
    const found = d["found"] === true;
    kicker = asStr(d["searchType"]) === "military" ? "Military Search" : "Operative Search";
    if (die !== null) dice = [{ value: die, tone: found ? "danger" : "hit" }];
    if (sVal !== null && hVal !== null) chips.push({ text: `Search ${sVal} vs Hide ${hVal}` });
    chips.push({ text: found ? "FOUND!" : "EVADED", tone: found ? "danger" : "hit" });
  } else if (beat.kind === "detection.resolved") {
    const die = asNum(d["die"]);
    const col = asStr(d["column"]) ?? asStr(d["columnKey"]);
    const out = asStr(d["outcome"]) ?? "";
    kicker = "Orbital Detection";
    if (die !== null) dice = [{ value: die, tone: out === "U" ? "hit" : "danger" }];
    if (col) chips.push({ text: `Col ${col}` });
    const outLabel =
      out === "U" ? "UNDETECTED" :
      out === "D" ? "DETECTED" :
      out === "Dd" ? "DETECTED & DAMAGED" :
      out === "E" ? "ELIMINATED" : out || "RESOLVED";
    chips.push({ text: outLabel, tone: out === "U" ? "hit" : out === "D" ? "warn" : "danger" });
  } else if (beat.kind === "defense_fire.resolved") {
    const die = asNum(d["die"]);
    const col = asStr(d["column"]) ?? asStr(d["columnKey"]);
    const losses = asNum(d["movingUnitLosses"]) ?? 0;
    const baseDmg = asStr(d["returnBaseDamage"]);
    kicker = "Defense Base Fire";
    if (die !== null) dice = [{ value: die, tone: losses > 0 ? "danger" : "hit" }];
    if (col) chips.push({ text: col });
    chips.push({ text: losses > 0 ? `Moving −${losses} SP` : "No Losses", tone: losses > 0 ? "danger" : "hit" });
    if (baseDmg && baseDmg !== "none") chips.push({ text: `Base ${baseDmg}`, tone: "warn" });
  } else if (beat.kind === "mission.bonus_draw_resolved") {
    const code = asStr(d["missionCode"]) ?? "?";
    const cards = asStrArr(d["cardIds"]).length;
    const matched = asNum(d["matchedCount"]) ?? 0;
    const blocked = d["blockedByLoyalty"] === true;
    const missionName = catalog.missions.find(
      m => m.code === code && (!beat.actorRole || m.role === beat.actorRole),
    )?.name ?? code;
    kicker = "Bonus Draws";
    title = `${missionName} · ${place}`;
    chips.push({ text: `${cards} card${cards === 1 ? "" : "s"}` });
    chips.push(
      blocked
        ? { text: "Blocked until Unrest", tone: "warn" }
        : { text: `+${matched} match${matched === 1 ? "" : "es"}`, tone: matched > 0 ? "hit" : "neutral" },
    );
  } else if (beat.kind === "mission.action_card_drawn") {
    const num = asNum(d["cardNumber"]);
    const letters = asStrArr(d["letters"]);
    const eventTitle = formatEventTitle(asStr(d["eventId"]));
    kicker = `Action Card${num !== null ? ` #${num}` : ""}`;
    title = `${eventTitle} · ${place}`;
    chips.push({ text: letters.length > 0 ? `Letters: ${letters.join(" · ")}` : "No letters", tone: "neutral" });
  }

  return (
    <section
      class="sp-battle-report"
      data-testid="resolution-card"
      data-event-kind={beat.kind}
      aria-label={`${kicker} result`}
    >
      {dice.length > 0 && (
        <div class="sp-battle-dice">
          {dice.map((item, idx) => (
            <DieFace key={idx} value={item.value} tone={item.tone} label={item.label} size={32} />
          ))}
        </div>
      )}
      <div class="sp-battle-body">
        <div class="sp-battle-head">
          <span class="sp-battle-kicker">{kicker}</span>
          {title && <strong>{title}</strong>}
          {extraCount > 0 && <span class="sp-battle-extra">+{extraCount} more</span>}
        </div>
        <div class="sp-combat-badges">
          {chips.map((chip, idx) => (
            <span key={idx} class="sp-outcome-chip" data-tone={chip.tone ?? "neutral"}>
              {chip.text}
            </span>
          ))}
        </div>
      </div>
      <div class="sp-telemetry-actions">
        <button type="button" class="sp-btn-xs" onClick={e => onOpenLog(e.currentTarget)}>
          View log →
        </button>
        <button type="button" class="sp-btn-xs" aria-label="Dismiss resolution card" onClick={onDismiss}>
          ×
        </button>
      </div>
    </section>
  );
}
