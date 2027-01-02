import { Portrait } from "./Artwork.js";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { resolveCharacterDefById } from "../../../core/character-resolve.js";
import type { StatKey } from "../../../core/campaign.js";
import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../../core/client.js";
import type { ActionBuilder, DecisionOptions } from "../../../rules/legal/types.js";
import { listBoardingCandidates } from "../../../rules/legal/boarding.js";
import { buildMissionDossier } from "../../view-model/mission-dossier.js";
import { dragSource, dropTarget } from "./drag.js";
import { MissionDossierCard } from "./MissionConsole.js";
import { ShipPilotSummary } from "./MovementBoard.js";
import { buildPossessionTooltip, buildTransportTooltip } from "../../view-model/rules-glossary.js";
import { Tooltip } from "./Tooltip.js";
import "../../styles/assignments.css";

type Draft = Readonly<Record<string, unknown>>;
type Assignments = Readonly<Record<string, string>>;
interface Common {
  catalog: PublicCatalog;
  assetMap: Readonly<Record<string, string>>;
  draft: Draft;
  locked: boolean;
  choose: (id: string, label: string, data: Draft) => void;
}

function names(catalog: PublicCatalog, ids: readonly string[]) {
  return ids.map(id => resolveCharacterDefById(catalog, id)?.name ?? "Operative").join(", ");
}

function place(catalog: PublicCatalog, id: unknown) {
  for (const system of catalog.systems) {
    for (const world of system.planets) {
      const env = world.environs.find(e => e.id === id);
      if (env) return world.name + " · " + env.name;
    }
  }
  return "";
}

function Operative({
  id,
  catalog,
  assetMap,
  highlightStats,
}: Pick<Common, "catalog" | "assetMap"> & { id: string; highlightStats?: readonly StatKey[] | undefined }) {
  const op = resolveCharacterDefById(catalog, id);
  if (!op) return <>Operative</>;
  const portrait = op.assetRefs?.portrait && assetMap[op.assetRefs.portrait];
  const stats: readonly (readonly [StatKey, string, number])[] = [
    ["combat", "CMB", op.combat],
    ["intelligence", "INT", op.intelligence],
    ["diplomacy", "DIP", op.diplomacy],
    ["leadership", "LDR", op.leadership],
    ["navigation", "NAV", op.navigation],
  ];
  return (
    <span class="sp-assignment-id">
      {portrait && <Portrait src={portrait} size={36} />}
      <span>
        <strong>{op.name}</strong>
        <small>
          {stats.map(([key, label, val], idx) => (
            <span key={key}>
              {idx > 0 ? " · " : ""}
              <span class={highlightStats?.includes(key) ? "sp-op-stat-hi" : undefined}>
                {label} {val}
              </span>
            </span>
          ))}
        </small>
      </span>
    </span>
  );
}

interface LaneProps extends Pick<Common, "catalog" | "assetMap" | "locked"> {
  scope: string;
  labels: readonly [string, string];
  left: readonly string[];
  right: readonly string[];
  move: (id: string, right: boolean) => void;
  lead?: (id: string) => void;
  block?: (id: string) => string | null;
  seats?: (id: string) => number;
  highlightStats?: readonly StatKey[] | undefined;
}

// Both lanes have real buttons. Clicking a member does the same thing as
// dragging them to the opposite lane, including on touch-only displays.
function Lanes({ scope, labels, left, right, move, lead, block, seats, ...props }: LaneProps) {
  const root = useRef<HTMLDivElement>(null);
  const moved = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!moved.current) return;
    const items = root.current?.querySelectorAll<HTMLButtonElement>("button[data-member]");
    Array.from(items ?? []).find(b => b.dataset["member"] === moved.current)?.focus({ preventScroll: true });
    moved.current = null;
  }, [left, right]);
  function toggle(id: string, toRight: boolean) {
    if (props.locked) return;
    moved.current = id;
    move(id, toRight);
  }
  return (
    <div class="sp-team-lanes" ref={root}>
      {[left, right].map((members, i) => (
        <section key={i} class="sp-team-lane" aria-label={labels[i]}
          data-testid={i ? "team-assigned" : "team-available"}
          {...dropTarget(scope, id => !props.locked && !block?.(id) && (i ? left : right).includes(id), id => toggle(id, i === 1))}>
          <h4>{labels[i]} <span>{members.length}</span></h4>
          {members.length === 0 && <small class="sp-team-empty">Drop operatives here</small>}
          {members.map((id, index) => {
            const name = names(props.catalog, [id]);
            const reason = block?.(id);
            return (
              <div key={id} class="sp-member-card">
                <button type="button" data-member={id} disabled={props.locked || !!reason}
                  {...dragSource(scope, id, name, !props.locked && !reason)}
                  aria-label={`${name} · Move to ${labels[1 - i]}`}
                  onClick={() => toggle(id, i === 0)}>
                  <Operative {...props} id={id} highlightStats={props.highlightStats} />
                  <span aria-hidden="true">{i ? "−" : "+"}</span>
                </button>
                {seats && <small>{seats(id)} seat{seats(id) > 1 && "s"}{reason && " · " + reason}</small>}
                {i === 1 && lead && (index === 0
                  ? <span class="sp-team-lead">Team lead</span>
                  : <button type="button" class="sp-make-lead" disabled={props.locked}
                      aria-label={`Make ${name} team lead`} onClick={() => lead(id)}>Make lead</button>)}
              </div>
            );
          })}
        </section>
      ))}
    </div>
  );
}

export function StackBoard(props: Common & { builder: ActionBuilder }) {
  const { builder, draft, catalog, choose } = props;
  const initial = builder.describe({}).options.find(o => o.id === "keep_env")?.data;
  if (!initial || draft["pass"] === true) return null;
  const current = draft["environId"] ? draft : initial;
  const ready = current["missionStackOperativeIds"] as readonly string[];
  const military = current["militaryStackOperativeIds"] as readonly string[];
  if (!ready.length && !military.length) return null;
  return (
    <div class="sp-assignment" data-testid="stack-board">
      <strong>{place(catalog, current["environId"])}</strong>
      <p>Drag or tap an operative to switch duties. Only mission-ready operatives can form teams.</p>
      <Lanes {...props} scope="stacks" labels={["Mission-ready", "With military"]} left={ready} right={military}
        move={(id, attach) => {
          const missionStackOperativeIds = attach ? ready.filter(m => m !== id) : [...ready, id];
          const militaryStackOperativeIds = attach ? [...military, id] : military.filter(m => m !== id);
          choose("custom_stacks", `${missionStackOperativeIds.length} mission-ready · ${militaryStackOperativeIds.length} with military`,
            { environId: current["environId"], missionStackOperativeIds, militaryStackOperativeIds });
        }} />
    </div>
  );
}

export function BoardingParty(props: Common & { observed: ObservedState; prompt: VisiblePrompt }) {
  const { observed, prompt, draft, catalog, assetMap } = props;
  const ship = catalog.transports.find(t => t.id === draft["transportId"]);
  const pilot = draft["pilotId"];
  if (!ship || typeof pilot !== "string") return null;
  const pilotDef = resolveCharacterDefById(catalog, pilot);
  const originEnv = typeof draft["originEnvironId"] === "string"
    ? observed.planets?.flatMap(p => p.environs).find(e => e.id === draft["originEnvironId"])
    : undefined;
  const pilotObs = originEnv?.operatives.find(o => o.id === pilot);
  const candidates = listBoardingCandidates(observed, catalog, prompt, pilot);
  const aboard = draft["passengerIds"] as readonly string[];
  const seats = (id: string) => candidates.find(op => op.id === id)?.seats ?? 1;
  const used = aboard.reduce((total, id) => total + seats(id), 0);
  const destination = place(catalog, draft["destinationEnvironId"]);
  return (
    <div class="sp-assignment" data-testid="boarding-party">
      <ShipPilotSummary
        ship={ship}
        pilot={pilotDef}
        observedOp={pilotObs}
        assetMap={assetMap}
        seatsText={`${used}/${ship.passengers} seats`}
        damaged={pilotObs?.transportDamaged === true}
      />
      <p>
        Pilot takes {seats(pilot)} seat{seats(pilot) > 1 && "s"}. Drag or tap passengers for <strong>{destination}</strong>. Companions may need extra seats.
      </p>
      <Lanes {...props} scope="passengers" labels={["Staying", "Flying"]}
        left={candidates.map(c => c.id).filter(id => !aboard.includes(id))}
        right={aboard.filter(id => id !== pilot)}
        seats={seats}
        block={id => !aboard.includes(id) && used + seats(id) > ship.passengers ? "No room" : null}
        move={(id, add) => {
          const passengerIds = add ? [...aboard, id] : aboard.filter(p => p !== id);
          props.choose("boarding", `${names(catalog, passengerIds)} → ${destination}`,
            { passengerIds, cohortIds: passengerIds });
        }} />
    </div>
  );
}

export function MissionTeam(props: Common & {
  builder: ActionBuilder;
  desc: DecisionOptions;
  role: VisiblePrompt["role"];
  team: readonly string[];
  setTeam: (ids: string[]) => void;
}) {
  const { builder, draft, catalog, choose, desc, role, team, setTeam } = props;
  const template = desc.options.find(option => option.id === "all_remaining")?.data;
  if (!template) return null;
  const targetStep = template["_stage"] === "select_target";
  const previous = (draft["assignments"] ?? []) as readonly Draft[];
  const pool = (targetStep ? template["_memberIds"] : (template["assignments"] as Draft[]).at(-1)?.["memberIds"]) as string[];
  const mission = catalog.missions.find(m => m.code === draft["_code"] && m.role === role);
  const envId = typeof draft["_envId"] === "string" ? draft["_envId"] : null;
  const keyStats = mission ? buildMissionDossier(mission, catalog, envId).keyStats : [];
  const assignments = [...previous, { environId: draft["_envId"], missionCode: draft["_code"], memberIds: team }];
  // Ask the same builder that validates submission. This checks the actual
  // leader, teammates and co-assigned missions, even for a custom subset.
  const result = builder.describe({ ...draft, assignments, _stage: "confirm_or_add" });
  const ready = team.length > 0 && result.canCommit;
  return (
    <div class="sp-assignment" data-testid="mission-team">
      <strong>{mission?.name} · {place(catalog, draft["_envId"])}</strong>
      {mission && <MissionDossierCard mission={mission} catalog={catalog} environId={envId} />}
      <p>Drag or tap to build your team. The first operative leads.</p>
      <Lanes {...props} scope="mission" labels={["Available", "On mission"]}
        left={pool.filter(id => !team.includes(id))} right={team}
        highlightStats={keyStats}
        move={(id, add) => setTeam(add ? [...team, id] : team.filter(m => m !== id))}
        lead={id => setTeam([id, ...team.filter(m => m !== id)])} />
      <div role="status">
        {team.length > 0 && !ready && (
          <p class="sp-assignment-warning">
            <span class="sp-alert-icon" aria-hidden="true">!</span>{" "}
            <span>{result.commitDisabledReason ?? "Select an eligible mission team before continuing."}</span>
          </p>
        )}
      </div>
      <button type="button" class="sp-add-team" disabled={props.locked || !ready}
        onClick={() => choose("custom_team", names(catalog, team),
          targetStep ? { ...template, _memberIds: team } : { ...template, assignments })}>
        {targetStep ? "Choose target" : "Add team"}{team.length > 0 && ` · ${team.length}`}
      </button>
      <small>Quick picks</small>
    </div>
  );
}

export function MissionSummary({
  draft,
  catalog,
  role,
  locked = false,
  selectedIndex,
  onSelect,
  onEdit,
  onDelete,
}: Pick<Common, "draft" | "catalog"> & {
  role: VisiblePrompt["role"];
  locked?: boolean;
  selectedIndex?: number | undefined;
  onSelect?: ((index: number) => void) | undefined;
  onEdit?: (index: number) => void;
  onDelete?: (index: number) => void;
}) {
  const assignments = draft["assignments"] as readonly Draft[];
  const envId = draft["_envId"] ?? assignments[0]?.["environId"];
  const location = place(catalog, envId);
  return (
    <div class="sp-mission-review-block">
      {location && (
        <div class="sp-mission-review-meta">
          <strong>{location}</strong>
          <span>
            {assignments.length} {assignments.length === 1 ? "mission" : "missions"}
            {onSelect && assignments.length > 1 ? " · Click to preview" : ""}
          </span>
        </div>
      )}
      <ol class="sp-orders-history sp-mission-orders-list" data-testid="composed-draft-summary">
        {assignments.map((group, index) => {
          const code = typeof group["missionCode"] === "string" ? group["missionCode"] : "";
          const mission = catalog.missions.find(m => m.code === code && m.role === role);
          const missionName = mission?.name ?? "Mission";
          const target = group["targetOperativeId"];
          const memberIds = Array.isArray(group["memberIds"]) ? (group["memberIds"] as string[]) : [];
          const isCamp = group["isCamp"] === true;
          const isSelected = selectedIndex === index;
          const bodyContent = (
            <>
              <span class="sp-mission-order-head">
                {code && <b class="sp-mission-code-badge">{code}</b>}
                <strong>{missionName}</strong>
                {isSelected && assignments.length > 1 && (
                  <span class="sp-mission-preview-tag">Previewing</span>
                )}
              </span>
              <span class="sp-mission-order-team">
                {isCamp ? "Camp" : names(catalog, memberIds)}
                {typeof target === "string" && " → " + names(catalog, [target])}
              </span>
              {!isCamp && memberIds.length > 0 && (
                <small class="sp-mission-order-lead">
                  Lead: {names(catalog, [memberIds[0]!])}
                </small>
              )}
            </>
          );
          return (
            <li
              key={index}
              class="sp-mission-order-card"
              data-mission-index={index}
              data-selected={isSelected || undefined}
            >
              {onSelect ? (
                <button
                  type="button"
                  class="sp-mission-order-select"
                  aria-pressed={isSelected}
                  onClick={() => onSelect(index)}
                >
                  {bodyContent}
                </button>
              ) : (
                <div class="sp-mission-order-body">{bodyContent}</div>
              )}
              {(onEdit || onDelete) && (
                <div class="sp-mission-order-actions">
                  {onEdit && (
                    <button
                      type="button"
                      class="sp-btn-xs"
                      disabled={locked}
                      aria-label={`Edit ${missionName} mission`}
                      onClick={() => onEdit(index)}
                    >
                      Edit
                    </button>
                  )}
                  {onDelete && (
                    <button
                      type="button"
                      class="sp-btn-xs sp-btn-danger-subtle"
                      disabled={locked}
                      aria-label={`Delete ${missionName} mission`}
                      onClick={() => onDelete(index)}
                    >
                      Delete
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

type Gear = { id: string; ship: boolean; owner: string | undefined };
type Group = { location: string; ops: readonly string[]; gear: Gear[] };

function gearGroups(prompt: VisiblePrompt, view: ObservedState, catalog: PublicCatalog): Group[] {
  if (prompt.kind === "setup.assignPossessions") {
    const initial = (prompt.context["initialAssignments"] ?? {}) as Assignments;
    return [{
      location: "Starting equipment",
      ops: prompt.context["operativeIds"] as string[],
      gear: (prompt.context["possessionIds"] as string[]).map(id => ({ id, ship: false, owner: initial[id] })),
    }];
  }
  const groups: Group[] = [];
  for (const planet of view.planets ?? []) {
    for (const env of planet.environs) {
      const ops = env.operatives.filter(op => op.role === view.viewerRole &&
        (op.lane === "mission_stack" || op.lane === "military_stack"));
      if (ops.length < 2) continue;
      const gear: Gear[] = [];
      for (const op of ops) {
        if (view.viewerRole === "insurgent") {
          for (const id of op.ownedPossessionIds ?? []) gear.push({ id, ship: false, owner: op.id });
        }
        if (op.transportId) gear.push({ id: op.transportId, ship: true, owner: op.id });
      }
      if (gear.length) groups.push({ location: place(catalog, env.id), ops: ops.map(o => o.id), gear });
    }
  }
  return groups;
}

function GearIcon({ kind }: { kind: string }) {
  const symbol = kind === "ship" ? "M12 2 2 20l10-4 10 4Z M12 9v7"
    : kind === "companion" ? "M5 8h14v10H5z M9 12v2 M15 12v2 M12 4v4 M10 4h4 M2 11v4 M22 11v4"
    : kind === "weapon" ? "M12 2v5m0 10v5M2 12h5m10 0h5 M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0Z"
    : "M2 7l10-5 10 5v10l-10 5-10-5Z M2 7l10 5 10-5M12 12v10M7 5l10 5";
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
      aria-hidden="true" stroke-linejoin="round" stroke-linecap="round">
      <path d={symbol} />
    </svg>
  );
}

export function GearBoard(props: Common & { builder: ActionBuilder; prompt: VisiblePrompt; observed: ObservedState; tooltips: boolean }) {
  const { catalog, draft, prompt, observed, choose, locked } = props;
  const [picked, setPicked] = useState<string | null>(null);

  const tipGroup = useRef<(() => void) | null>(null);
  const board = useRef<HTMLElement>(null);
  const moved = useRef<string | null>(null);
  useLayoutEffect(() => {
    setPicked(null);
    const id = moved.current;
    moved.current = null;
    if (id) {
      const tokens = board.current?.querySelectorAll<HTMLButtonElement>("button[data-gear]");
      Array.from(tokens ?? []).find(button => button.dataset["gear"] === id)?.focus({ preventScroll: true });
    }
  }, [draft]);
  const setup = prompt.kind === "setup.assignPossessions";
  const groups = gearGroups(prompt, observed, catalog);
  const field = setup ? "assignments" : "possessionAssignments";
  const pos = (draft[field] ?? {}) as Assignments;
  const ships = (draft["transportAssignments"] ?? {}) as Assignments;
  const owner = (g: Gear) => (g.ship ? ships : pos)[g.id] ?? g.owner;
  const key = (g: Gear) => (g.ship ? "ship-" : "item-") + g.id;
  const item = (g: Gear) => catalog.possessions.find(p => p.id === g.id);
  const ship = (g: Gear) => catalog.transports.find(t => t.id === g.id);
  const label = (g: Gear) => (g.ship ? ship(g) : item(g))?.name ?? "Equipment";
  const profile = catalog.ruleset.corrections.possessionClassification;
  const classification = (g: Gear) => item(g)?.classificationByProfile[profile];
  const selected = groups.flatMap(group => group.gear).find(g => key(g) === picked);

  function exchange(g: Gear, id: string | undefined) {
    if (!id || !owner(g)) return;
    return groups.flatMap(group => group.gear).find(other => {
      if (other === g || owner(other) !== id || g.ship !== other.ship) return false;
      if (g.ship) return true;
      const profile = classification(g);
      return profile?.maxPerOperative === 1 && classification(other)?.kind === profile.kind;
    });
  }

  function transfer(g: Gear, id: string | undefined) {
    const changes = { ...(g.ship ? ships : pos) };
    const swap = exchange(g, id);
    const from = owner(g);
    if (swap && from) {
      if (from === swap.owner) delete changes[swap.id];
      else changes[swap.id] = from;
    }
    if (id === g.owner || !id) delete changes[g.id];
    else changes[g.id] = id;
    return { [g.ship ? "transportAssignments" : field]: changes, _done: false };
  }

  // Only check each prospective transfer once per render, even during a long drag.
  const blocked = new Map<string, string | null>();
  function reason(group: Group, g: Gear, id: string) {
    if (!group.gear.includes(g)) return "Different location";
    if (owner(g) === id) return "Current owner";
    const swap = exchange(g, id);
    if (swap?.ship && ship(swap)?.exclusivePilotId !== undefined) return "Exclusive ship";
    const move = key(g) + ":" + id;
    if (!blocked.has(move)) {
      const outcome = props.builder.describe({ ...draft, ...transfer(g, id) });
      blocked.set(move, outcome.canCommit ? null : outcome.commitDisabledReason ?? "Unavailable");
    }
    return blocked.get(move);
  }

  function assign(g: Gear, id: string | undefined) {
    const summary = id ? `${label(g)} → ${names(catalog, [id])}` : `Returned ${label(g)}`;
    if (picked) moved.current = key(g);
    choose(key(g), summary, transfer(g, id));
    setPicked(null);
  }

  function token(g: Gear) {
    const tr = g.ship ? ship(g) : undefined;
    const def = g.ship ? undefined : item(g);
    const icon = (tr ?? def)?.assetRefs?.icon;
    const fixed = tr?.exclusivePilotId !== undefined;
    const active = selected === g;
    return (
      <Tooltip key={key(g)} group={tipGroup} enabled={props.tooltips && !active}
        content={tr ? buildTransportTooltip(tr) : def ? buildPossessionTooltip({
          ...def, classificationByProfile: { ...def.classificationByProfile, faq: def.classificationByProfile[profile] },
        }) : null}>
        <button type="button" class="sp-gear-token" data-gear={key(g)} disabled={locked || fixed}
          aria-pressed={active} onClick={() => { setPicked(active ? null : key(g)); }}
          {...dragSource("gear", key(g), label(g), !locked && !fixed)}>
          {icon && props.assetMap[icon]
            ? <img src={props.assetMap[icon]} alt="" draggable={false} width="20" height="20" />
            : <GearIcon kind={g.ship ? "ship" : classification(g)?.kind ?? "object"} />}
          <span>{label(g)}<small>{fixed ? "Exclusive ship" : g.ship ? "Transport" : classification(g)?.kind}</small></span>
        </button>
      </Tooltip>
    );
  }

  return (
    <section ref={board} class="sp-assignment" data-testid="assign-possessions-board" aria-label="Equipment assignments">
      <div class="sp-gear-help" role="status">
        {selected ? `Give ${label(selected)} to…` : "Drag gear to an operative, or tap the gear and then the recipient. Matching limited items swap places."}
      </div>
      {!groups.length && <p>No equipment can change hands here. Keep the current loadouts to continue.</p>}
      {groups.map(group => {
        const unassigned = group.gear.filter(g => !owner(g));
        return (
          <section key={group.ops[0]} class="sp-gear-group">
            <h4>{group.location}</h4>
            {setup && group.gear.some(g => !g.owner) && (
              <div class="sp-gear-supply" {...dropTarget("gear",
                tokenId => !locked && group.gear.some(g => key(g) === tokenId && !g.owner && !!owner(g)),
                tokenId => assign(group.gear.find(g => key(g) === tokenId)!, undefined))}>
                <small>Unassigned · {unassigned.length}</small>
                <div class="sp-gear-items">{unassigned.map(token)}</div>
                {selected && !selected.owner && owner(selected) && (
                  <button type="button" disabled={locked} onClick={() => assign(selected, undefined)}>Unassign {label(selected)}</button>
                )}
              </div>
            )}
            {group.ops.map(id => {
              const held = group.gear.filter(g => owner(g) === id);
              const warning = selected && reason(group, selected, id);
              return (
                <div key={id} class="sp-gear-owner" data-recipient={id}
                  data-eligible={!!selected && !warning}
                  {...dropTarget("gear", tokenId => !locked && group.gear.some(g =>
                    key(g) === tokenId && !reason(group, g, id)),
                    tokenId => assign(group.gear.find(g => key(g) === tokenId)!, id))}>
                  <button type="button" disabled={locked || !selected || !!warning}
                    onClick={() => selected && assign(selected, id)}>
                    <Operative {...props} id={id} />
                    {selected && <small>{warning ?? (exchange(selected, id) ? "Swap gear" : "Give here")}</small>}
                  </button>
                  <div class="sp-gear-items">
                    {held.length ? held.map(token) : <small>Drop gear here</small>}
                  </div>
                </div>
              );
            })}
          </section>
        );
      })}
    </section>
  );
}
