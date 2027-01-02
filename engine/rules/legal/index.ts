import { resolveCharacterDef, resolveCharacterDefById } from "../../core/character-resolve.js";
import { TIER2_DECISION_KINDS } from "../../core/decisions.js";
import { resolveEffectiveProvincePoolLimit, resolveEffectiveUnitTemplate, templateSupportsEnvironType } from "../../core/unit-resolve.js";
import { activationPhaseOf } from "../queries/province-phases.js";
import { legalForProvince, onlyKeys, provinceObservation, provinceSovereigns, provinceStacks } from "./province.js";
import { listBoardingCandidates } from "./boarding.js";
import type {
  DecisionKind,
  GameAction,
  ObservedState,
  PublicCatalog,
  VisiblePrompt,
} from "../../core/client.js";
import type { MissionCode } from "../../core/ids.js";
import { classifyReorganizePayload } from "../effects/helpers.js";
import { oppositeRole } from "../queries/tables.js";
import { evaluateObservedCondition, evaluateObservedMissionPrerequisites, normalizeMissionAssignDeclarations } from "./mission-prerequisites.js";

type ObservedPlanet = NonNullable<ObservedState["planets"]>[number];
type ObservedEnviron = ObservedPlanet["environs"][number];
type ObservedOperative = ObservedEnviron["operatives"][number];
import type {
  ActionBuilder,
  DecisionOptionEntry,
  DecisionOptions,
  IntentKernel,
  IntentValidation,
  LegalActionSet,
} from "./types.js";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function makeComposedBuilder(
  kind: DecisionKind,
  describeFn: (draft: Readonly<Record<string, unknown>>) => DecisionOptions,
  buildFn: (draft: Readonly<Record<string, unknown>>) => GameAction | null,
): LegalActionSet {
  const builder: ActionBuilder = {
    kind,
    describe: describeFn,
    build: buildFn,
  };
  return { mode: "composed", builder };
}

function makeSimpleBuilder(
  kind: DecisionKind,
  step: string,
  options: readonly DecisionOptionEntry[],
  validateDraft?: (draft: Readonly<Record<string, unknown>>) => string | null,
): LegalActionSet {
  return makeComposedBuilder(
    kind,
    (draft) => {
      const err = validateDraft?.(draft) ?? null;
      return {
        step,
        canCommit: err === null,
        ...(err !== null ? { commitDisabledReason: err } : {}),
        options: draft[step] !== undefined ? [] : options,
      };
    },
    (draft) => {
      const err = validateDraft?.(draft) ?? null;
      if (err !== null) return null;
      return { kind, payload: { ...draft } };
    },
  );
}

function resolvePlanetName(catalog: PublicCatalog, planetId: string): string {
  for (const sys of catalog.systems) {
    const p = sys.planets.find((x) => x.id === planetId);
    if (p !== undefined) return p.name;
  }
  return planetId;
}

function resolveEnvironDef(
  catalog: PublicCatalog,
  environId: string,
): PublicCatalog["systems"][number]["planets"][number]["environs"][number] | undefined {
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      const e = p.environs.find((x) => x.id === environId);
      if (e !== undefined) return e;
    }
  }
  return undefined;
}

function resolveEnvironName(catalog: PublicCatalog, environId: string): string {
  return resolveEnvironDef(catalog, environId)?.name ?? environId;
}

function resolveEnvironLabel(catalog: PublicCatalog, planetId: string, environId: string): string {
  return `${resolvePlanetName(catalog, planetId)} — ${resolveEnvironName(catalog, environId)}`;
}

function resolveOperativeName(catalog: PublicCatalog, operative: string | { id: string; characterDefId?: string }): string {
  const op = typeof operative === "string" ? { id: operative } : operative;
  return resolveCharacterDef(catalog, op)?.name ?? op.id;
}

function resolveUnitTemplateName(catalog: PublicCatalog, templateId: string): string {
  return catalog.units.find((u) => u.id === templateId)?.name ?? templateId;
}

function resolveUnitLabel(catalog: PublicCatalog, view: ObservedState, unitId: string): string {
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      for (const m of e.military) {
        if (m.kind === "revealed_unit" && m.unitId === unitId) {
          return `${resolveUnitTemplateName(catalog, m.templateId)} (${unitId})`;
        }
      }
    }
  }
  return unitId;
}

function resolvePossessionName(catalog: PublicCatalog, possessionId: string): string {
  return catalog.possessions.find((p) => p.id === possessionId)?.name ?? possessionId;
}

/** Validate the final equipment layout, including gear that didn't change hands. */
function checkCarryingLimits(
  catalog: PublicCatalog,
  owners: ReadonlyMap<string, string>,
  changes: Readonly<Record<string, string>>,
): string | null {
  const profile = catalog.ruleset.corrections.possessionClassification;
  const recipients = new Set(Object.values(changes));
  for (const id of recipients) {
    const carried = catalog.possessions.filter(item =>
      (Object.hasOwn(changes, item.id) ? changes[item.id] : owners.get(item.id)) === id);
    for (const item of carried) {
      const { kind, maxPerOperative } = item.classificationByProfile[profile];
      if (maxPerOperative === null) continue;
      if (carried.filter(i => i.classificationByProfile[profile].kind === kind).length > maxPerOperative) {
        return `${resolveOperativeName(catalog, id)} can carry at most ${maxPerOperative} ${kind}${maxPerOperative === 1 ? "" : "s"}.`;
      }
    }
  }
  return null;
}

function resolveTransportName(catalog: PublicCatalog, transportId: string): string {
  return catalog.transports.find((t) => t.id === transportId)?.name ?? transportId;
}

function stripInternalDraftKeys(
  draft: Readonly<Record<string, unknown>>,
  extraStripKeys: readonly string[] = [],
): Record<string, unknown> {
  const stripSet = new Set<string>(extraStripKeys);
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(draft)) {
    if (k.startsWith("_") || stripSet.has(k) || v === undefined) continue;
    clean[k] = v;
  }
  return clean;
}

function listAllEnvironOptions(view: ObservedState, catalog?: PublicCatalog): DecisionOptionEntry[] {
  const entries: DecisionOptionEntry[] = [];
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      entries.push({
        id: e.id,
        label: catalog !== undefined ? resolveEnvironLabel(catalog, p.id, e.id) : `${p.id} / ${e.id}`,
        enabled: true,
        data: { planetId: p.id, environId: e.id },
      });
    }
  }
  return entries;
}

function findObservedEnviron<P extends Pick<ObservedPlanet, "environs">>(
  view: { readonly planets?: readonly P[] },
  environId: string,
): { readonly planet: P; readonly environ: ObservedEnviron } | null {
  for (const p of view.planets ?? []) {
    const e = p.environs.find((x) => x.id === environId);
    if (e !== undefined) return { planet: p, environ: e };
  }
  return null;
}

function findObservedOperative(
  view: ObservedState,
  operativeId: string,
): { readonly planet: ObservedPlanet; readonly environ: ObservedEnviron; readonly op: ObservedOperative } | null {
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      const op = e.operatives.find((o) => o.id === operativeId);
      if (op !== undefined) return { planet: p, environ: e, op };
    }
  }
  return null;
}

function getEnvironDef(catalog: PublicCatalog, environId: string) {
  for (const sys of catalog.systems) {
    for (const p of sys.planets) {
      const e = p.environs.find((x) => x.id === environId);
      if (e !== undefined) return e;
    }
  }
  return undefined;
}

export function buildCampSweepOptions(view: Pick<ItemView, "planets">, ctx: Readonly<Record<string, unknown>>, catalog: PublicCatalog) {
  const eligibleEnvs = Array.isArray(ctx["eligibleEnvironIds"])
    ? (ctx["eligibleEnvironIds"] as readonly string[])
    : [];
  const options: DecisionOptionEntry[] = [
    { id: "pass", label: "Skip Camp Sweep", enabled: true, data: { pass: true } },
  ];
  for (const eid of eligibleEnvs) {
    const found = findObservedEnviron(view, eid);
    if (found === null) continue;
    const hegUnitIds = found.environ.military
      .filter((m) => m.kind === "revealed_unit" && m.role === "hegemony")
      .map((m) => (m.kind === "revealed_unit" ? m.unitId : ""))
      .filter((id) => id.length > 0);
    if (hegUnitIds.length > 0) {
      options.push({
        id: `sweep_${eid}`,
        label: `Sweep camp in ${resolveEnvironLabel(catalog, found.environ.planetId, eid)} (${hegUnitIds.length} units)`,
        enabled: true,
        data: { environId: eid, revealedUnitIds: hegUnitIds },
      });
    }
  }
  return { eligibleEnvs, options };
}

export function rebellionAttackChoices(ctx: Readonly<Record<string, unknown>>) {
  const ids = typeof ctx["environId"] === "string" ? [ctx["environId"]]
    : Array.isArray(ctx["eligibleCombatEnvironIds"])
      ? ctx["eligibleCombatEnvironIds"].filter((id): id is string => typeof id === "string") : [];
  return [{ pass: true }, ...ids.map(environId => ({ environId, pass: false, attack: true }))];
}

export function buildRebellionPurchaseOptions(
  catalog: PublicCatalog,
  ctx: Readonly<Record<string, unknown>>,
) {
  const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
  const availableFp = typeof ctx["availableFp"] === "number" && Number.isSafeInteger(ctx["availableFp"])
    ? ctx["availableFp"] : 0;
  const envDef = envId !== null ? getEnvironDef(catalog, envId) : undefined;
  const envType = envDef?.environType ?? null;

  const province = catalog.ruleset.tier === "province";
  const starred = envDef?.resourceStarred || ctx["resourceStarred"] === true;
  const legalTpls = (province ? catalog.units.map(t => resolveEffectiveUnitTemplate(t, "province")) : catalog.units)
    .filter(
      (u) =>
        u.role === "insurgent" &&
        u.availableTiers.includes(catalog.ruleset.tier) &&
        (province ? envType !== null && templateSupportsEnvironType(u, envType) && u.unitClass !== "elite" &&
          (!u.recruitmentSources?.length || u.recruitmentSources.includes("local_rebellion")) &&
          ((u.environCombat === 1 && u.spaceCombat === 0) || (u.environCombat === 2 && u.spaceCombat === 1) ||
            (starred && u.spaceCombat === 3 && (u.environCombat === 2 || u.environCombat === 4))) :
          u.environAffinity === undefined || envType === null || u.environAffinity === envType) &&
        u.forcePointCost > 0 &&
        u.forcePointCost <= availableFp,
    )
    .sort((a, b) => b.environCombat - a.environCombat || a.forcePointCost - b.forcePointCost);

  const limit = (key: string) => province ? Math.min(250, resolveEffectiveProvincePoolLimit(catalog, "insurgent", key) ?? 0) : Infinity;
  const options: DecisionOptionEntry[] = [];
  if (envId !== null && availableFp > 0 && legalTpls.length > 0) {
    let rem = availableFp;
    const strongIds: string[] = [];
    for (const tpl of legalTpls) {
      let left = limit(tpl.id);
      while (rem >= tpl.forcePointCost && left-- > 0 && (!province || strongIds.length < 250)) {
        strongIds.push(tpl.id);
        rem -= tpl.forcePointCost;
      }
    }
    if (strongIds.length > 0) {
      options.push({
        id: "max_strength",
        label: `Spawn ${strongIds.length} unit(s)`,
        enabled: true,
        data: { environId: envId, unitTemplateIds: strongIds },
      });
    }
    const cheapest = [...legalTpls].sort((a, b) => a.forcePointCost - b.forcePointCost)[0]!;
    const cheapCount = Math.min(limit(cheapest.id), Math.floor(availableFp / cheapest.forcePointCost));
    const cheapIds = Array.from({ length: cheapCount }, () => cheapest.id);
    if (cheapIds.length > 0 && cheapIds.join(",") !== strongIds.join(",")) {
      options.push({
        id: "max_count",
        label: `Spawn ${cheapIds.length} garrison(s)`,
        enabled: true,
        data: { environId: envId, unitTemplateIds: cheapIds },
      });
    }
  }
  options.push({
    id: "skip_purchase",
    label: "Spawn 0 units",
    enabled: true,
    data: { ...(envId !== null ? { environId: envId } : {}), unitTemplateIds: [] },
  });

  return { envId, envType, availableFp, legalTpls, options };
}

export function buildReactionOptions(
  view: Pick<ObservedState, "viewerRole"> & { readonly planets?: readonly Pick<ObservedPlanet, "environs">[] },
  catalog: PublicCatalog,
  ctx: Readonly<Record<string, unknown>>,
) {
  const remainingDestinations = Array.isArray(ctx["eligibleDestinationIds"])
    ? (ctx["eligibleDestinationIds"] as readonly string[])
    : Array.isArray(ctx["remainingDestinations"])
      ? (ctx["remainingDestinations"] as readonly string[])
      : [];
  const destSet = new Set(remainingDestinations);
  const usedMoverIds = new Set<string>(
    Array.isArray(ctx["usedMoverIds"]) ? (ctx["usedMoverIds"] as readonly string[]) : [],
  );
  const options: DecisionOptionEntry[] = [
    { id: "pass", label: "Pass Reaction", enabled: true, data: { pass: true } },
  ];

  for (const destId of remainingDestinations) {
    const destFound = findObservedEnviron(view, destId);
    if (destFound === null) continue;
    const destDef = getEnvironDef(catalog, destId);
    const destSize = destDef?.size ?? 1;
    const destUnitCount = destFound.environ.military.reduce(
      (sum, m) =>
        m.role === view.viewerRole ? sum + (m.kind === "revealed_unit" ? 1 : m.count) : sum,
      0,
    );

    for (const env of destFound.planet.environs) {
      if (env.id === destId) continue;
      if (destUnitCount < destSize) {
        for (const m of env.military) {
          if (
            m.kind === "revealed_unit" &&
            m.role === view.viewerRole &&
            m.mobile &&
            !usedMoverIds.has(m.unitId)
          ) {
            options.push({
              id: `react_unit_${m.unitId}_to_${destId}`,
              label: `React ${resolveUnitTemplateName(catalog, m.templateId)} -> ${resolveEnvironLabel(catalog, destFound.environ.planetId, destId)}`,
              enabled: true,
              data: { destinationEnvironId: destId, unitId: m.unitId },
            });
          }
        }
      }
      for (const op of env.operatives) {
        if (
          op.role === view.viewerRole &&
          (op.lane === "mission_stack" || op.lane === "military_stack") &&
          !op.disabledThisPhase &&
          !usedMoverIds.has(op.id)
        ) {
          options.push({
            id: `react_op_${op.id}_to_${destId}`,
            label: `React ${resolveOperativeName(catalog, op)} (foot) -> ${resolveEnvironLabel(catalog, destFound.environ.planetId, destId)}`,
            enabled: true,
            data: { destinationEnvironId: destId, operativeId: op.id, targetLane: "mission_stack" },
          });
        }
      }
    }
  }

  return { options, destSet, usedMoverIds };
}

function findUnitLossWeight(
  view: ObservedState,
  catalog: PublicCatalog,
  unitId: string,
  contextKind: string,
): number {
  if (contextKind === "stack_overflow") return 1;
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      for (const m of e.military) {
        if (m.kind === "revealed_unit" && m.unitId === unitId) {
          if (typeof m.environCombat === "number") return m.environCombat;
          const tpl = catalog.units.find((t) => t.id === m.templateId);
          if (tpl !== undefined) return tpl.environCombat;
        }
      }
    }
  }
  return 1;
}

function enumerateLossSubsets(
  eligibleUnitIds: readonly string[],
  weights: ReadonlyMap<string, number>,
  targetSum: number,
  maxSubsets = 16,
): readonly (readonly string[])[] {
  if (targetSum <= 0) return [[]];
  const results: (readonly string[])[] = [];
  const chosen: string[] = [];

  function dfs(index: number, currentSum: number): void {
    if (results.length >= maxSubsets) return;
    if (currentSum === targetSum) {
      results.push([...chosen]);
      return;
    }
    if (currentSum > targetSum || index >= eligibleUnitIds.length) return;
    const id = eligibleUnitIds[index]!;
    const w = weights.get(id) ?? 1;
    chosen.push(id);
    dfs(index + 1, currentSum + w);
    chosen.pop();
    dfs(index + 1, currentSum);
  }

  dfs(0, 0);
  return results;
}

interface ItemView {
  readonly phase: string;
  readonly turnContext?: { readonly activeTurnRole: string };
  readonly planets?: readonly (Pick<ObservedPlanet, "id" | "environs"> & {
    readonly pdbStatus: string;
    readonly actualController: string;
  })[];
}

export function buildItemResponseOptions(
  view: ItemView,
  catalog: PublicCatalog,
  role: string,
  ctx: Readonly<Record<string, unknown>>,
) {
  const triggerKey = typeof ctx["triggerKey"] === "string" ? ctx["triggerKey"] : "generic";
  const trigger =
    typeof ctx["trigger"] === "string" ? ctx["trigger"] : "on_action_card_drawn";
  const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
  const planetId = typeof ctx["planetId"] === "string" ? ctx["planetId"] : null;
  const eventTags = Array.isArray(ctx["eventTags"])
    ? (ctx["eventTags"] as readonly string[])
    : undefined;
  const missionCode = typeof ctx["missionCode"] === "string" ? ctx["missionCode"] : null;
  const allowedTriggers =
    trigger === "on_action_card_drawn"
      ? ["on_action_card_drawn", "passive"]
      : trigger === "on_opponent_mission_success"
        ? ["on_opponent_mission_success"]
        : [trigger, "on_activated_use"];

  const eligibleItems = listEligibleViewerItems(view, catalog, role, allowedTriggers, {
    ...(trigger === "on_activated_use" && planetId !== null
      ? { planetId }
      : { environId: envId }),
    ...(eventTags !== undefined ? { eventTags } : {}),
    ...(missionCode !== null ? { missionCode } : {}),
  });

  const options: DecisionOptionEntry[] = [
    { id: "pass", label: "Pass", enabled: true, data: { pass: true } },
    {
      id: "pass_opt_out",
      label: "Pass & Don't Ask Again This Turn",
      enabled: true,
      data: { pass: true, optOut: true, optOutTriggerKey: triggerKey },
    },
    ...eligibleItems.map((item) => ({
      id: `use_${item.possessionId}_${item.modeId}`,
      label: `Activate ${item.label}`,
      enabled: true,
      data: { possessionId: item.possessionId, modeId: item.modeId },
    })),
  ];

  return { options: catalog.ruleset.tier === "province" && typeof ctx["triggerKey"] !== "string"
    ? options.filter(o => o.id !== "pass_opt_out") : options, eligibleItems };
}

export function provinceSearchOwners(
  env: Pick<ObservedEnviron, "operatives" | "missionGroups"> | undefined,
  role: VisiblePrompt["role"],
  targetGroupId: unknown,
): ReadonlySet<string> {
  // Live ungrouped searches send null. Partial prompts can omit the target entirely.
  const members = typeof targetGroupId === "string"
    ? new Set(env?.missionGroups.find(g => g.id === targetGroupId)?.memberIds ?? [])
    : null;
  return new Set(env?.operatives.filter(o => o.role === role && o.lane === "mission_stack" &&
    !o.disabledThisPhase && (members ? members.has(o.id) : targetGroupId === undefined || o.detected === true)).map(o => o.id));
}

/**
 * Collects viewer-owned possessions on active operatives in `environId` (or planetId)
 * that have at least one mode matching `allowedTriggers`.
 */
export function listEligibleViewerItems(
  view: ItemView,
  catalog: PublicCatalog,
  role: string,
  allowedTriggers: readonly string[],
  scope: {
    readonly environId?: string | null;
    readonly planetId?: string | null;
    readonly eventTags?: readonly string[];
    readonly missionCode?: string | null;
    readonly assignmentCode?: MissionCode;
    readonly members?: readonly string[];
    readonly currentPhase?: "movement" | "search" | "mission";
    readonly allowedLanes?: readonly ("mission_stack" | "military_stack")[];
    readonly ownerOperativeIds?: ReadonlySet<string>;
  },
): readonly {
  readonly possessionId: string;
  readonly modeId: string;
  readonly label: string;
  readonly ownerOperativeId: string;
}[] {
  const results: {
    readonly possessionId: string;
    readonly modeId: string;
    readonly label: string;
    readonly ownerOperativeId: string;
  }[] = [];

  const activeTurnRole = view.turnContext?.activeTurnRole ?? role;
  const province = catalog.ruleset.tier === "province";
  const resolvedPhase = scope.currentPhase ?? (province ? activationPhaseOf(view.phase) :
    view.phase === "mission" || view.phase === "search" ? view.phase : "movement");
  const orbital = province ? provinceStacks(view).filter(a => a.kind === "orbit") : [];
  const inactive = new Set(province ? provinceObservation(view).inoperativePossessionIds : []);
  const allowedLanes = scope.allowedLanes ?? ["mission_stack", "military_stack"];

  for (const p of view.planets ?? []) {
    if (scope.planetId !== undefined && scope.planetId !== null && p.id !== scope.planetId) {
      continue;
    }
    const areas = [...p.environs, ...orbital.filter(a => a.id === p.id).map(a => ({ id: null, ...a.stack }))];
    const hasDetectedEnemyOnPlanet = areas.some((env) =>
      env.operatives.some(
        (o) =>
          o.role !== role &&
          (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)),
      ),
    );
    for (const e of areas) {
      if (scope.environId !== undefined && scope.environId !== null && e.id !== scope.environId) {
        continue;
      }
      for (const op of e.operatives) {
        if (
          op.role !== role ||
          op.disabledThisPhase ||
          !allowedLanes.includes(op.lane as "mission_stack" | "military_stack") ||
          op.ownedPossessionIds === null
        ) {
          continue;
        }
        if (scope.ownerOperativeIds !== undefined && !scope.ownerOperativeIds.has(op.id)) {
          continue;
        }
        for (const posId of op.ownedPossessionIds) {
          if (inactive.has(posId)) continue;
          const def = catalog.possessions.find((d) => d.id === posId);
          if (def === undefined) continue;
          for (const mode of def.modes) {
            if (!allowedTriggers.includes(mode.trigger)) continue;
            if (province) {
              const limit = mode.durability?.usesPerPhase;
              if (limit !== undefined && (op.possessionModeUsesThisPhase?.[posId]?.[mode.id] ?? 0) >= limit) continue;
              if (mode.when && evaluateObservedCondition(mode.when, view as ObservedState, catalog,
                p as ObservedPlanet, { missionGroups: [], hasInsurgentCamp: false, ...e }, {
                  role: op.role, memberIds: scope.members ?? [op.id], isCamp: false, environId: e.id ?? "",
                  missionCode: (scope.assignmentCode ?? scope.missionCode ?? "") as MissionCode,
                }) === false) continue;
            }
            // Respect activationWindows (turn & phase)
            if (mode.activationWindows !== undefined && mode.activationWindows.length > 0) {
              const windowOk = mode.activationWindows.some((w) => {
                const turnMatch =
                  w.turn === "any" ||
                  (w.turn === "actor" && role === activeTurnRole) ||
                  (w.turn === "opponent" && role !== activeTurnRole);
                return turnMatch && w.phase === resolvedPhase;
              });
              if (!windowOk) continue;
            }
            if (scope.eventTags !== undefined && scope.eventTags.length > 0) {
              const matchesTag = mode.effects.some(
                (eff) =>
                  eff.kind === "ignore_event" &&
                  eff.eventTags.some((t) => scope.eventTags!.includes(t)),
              );
              if (!matchesTag) continue;
            }
            if (scope.missionCode !== undefined && scope.missionCode !== null) {
              const matchesMission = mode.effects.some(
                (eff) =>
                  eff.kind === "negate_mission" &&
                  eff.codes.includes(scope.missionCode as never),
              );
              if (!matchesMission) continue;
            }
            // Check basic preconditions for activated modes (e.g. disable_enemy_operative, claim_transport, base_state)
            if (mode.trigger === "on_activated_use") {
              const isDisable = mode.effects.some((ef) => ef.kind === "disable_enemy_operative");
              if (isDisable && !hasDetectedEnemyOnPlanet) continue;
              const isClaimShip = mode.effects.some((ef) => ef.kind === "claim_transport");
              if (isClaimShip && op.transportId !== null) continue;
              const isBaseDown = mode.effects.some((ef) => ef.kind === "set_pdb_status");
              if (isBaseDown && (p.pdbStatus !== "up" || p.actualController === role || p.actualController === "neither")) {
                continue;
              }
            }
            results.push({
              possessionId: posId,
              modeId: mode.id,
              label: `${def.name}: ${mode.label}`,
              ownerOperativeId: op.id,
            });
          }
        }
      }
    }
  }
  return results;
}

function validateDeclaredItemIds(
  raw: unknown,
  eligibleItemIds: ReadonlySet<string>,
  label = "declaredItemIds",
): string | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) return `${label} must be an array.`;
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id !== "string" || id.length === 0) {
      return `Invalid item ID in ${label}.`;
    }
    if (seen.has(id)) {
      return `Duplicate item ID "${id}" in ${label}.`;
    }
    seen.add(id);
    if (!eligibleItemIds.has(id)) {
      return `Item "${id}" is not eligible for this action.`;
    }
  }
  return null;
}

/**
 * Unified IntentKernel covering all 39 Star System DecisionKinds (v5 §5.3).
 * Zero hotseat constructs (`PublicState`, `PublicClient`, privacy curtains).
 * Browser-safe: depends only on `ObservedState`, `VisiblePrompt`, and `PublicCatalog`.
 */
function validateModes(draft: Readonly<Record<string, unknown>>, eligible: ReturnType<typeof listEligibleViewerItems>) {
  const modes = draft["declaredItemModes"];
  if (modes === undefined) return null;
  const items = draft["declaredItemIds"];
  if (!modes || typeof modes !== "object" || Array.isArray(modes) ||
      Object.entries(modes).some(([id, mode]) => !Array.isArray(items) || !items.includes(id) ||
        !eligible.some(i => i.possessionId === id && i.modeId === mode))) return "Invalid declared item mode.";
  return null;
}

export function createIntentKernel(): IntentKernel {
  return {
    legalFor(view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog): LegalActionSet {
      const ctx = prompt.context;

      const province = catalog.ruleset.tier === "province";
      if (province && (TIER2_DECISION_KINDS.some(k => k === prompt.kind) || prompt.kind === "ops.move"))
        return legalForProvince(view, prompt, catalog, (environId, owners) =>
          listEligibleViewerItems(view, catalog, prompt.role, ["on_search_attempt", "passive"],
            { environId, ownerOperativeIds: new Set(owners) }).map(i => i.possessionId));
      switch (prompt.kind) {
        // --- Enumerated compact choices ---
        case "base.detect": {
          const allowDecline =
            catalog.ruleset.corrections.detectionDeclineMode ===
            "optional_decline_clears_on_departure";
          return makeSimpleBuilder(
            "base.detect",
            "attempt_detection",
            [
              { id: "attempt", label: "Attempt Detection", enabled: true, data: { attempt: true } },
              ...(allowDecline
                ? [
                    {
                      id: "decline",
                      label: "Decline Detection",
                      enabled: true,
                      data: { attempt: false },
                    },
                  ]
                : []),
            ],
            (draft) => {
              const declined = draft["attempt"] === false || draft["conduct"] === false;
              if (declined && !allowDecline) {
                return "Detection decline is not allowed under current ruleset.";
              }
              if (
                draft["attempt"] === undefined &&
                draft["conduct"] === undefined
              ) {
                return "Specify attempt: true or false.";
              }
              return null;
            },
          );
        }

        case "base.fire":
          return {
            mode: "enumerated",
            actions: [
              { kind: "base.fire", payload: { fire: true } },
              { kind: "base.fire", payload: { fire: false } },
            ],
          };

        case "combat.declare": {
          if (province && ctx["stage"] === "determined_assault")
            return legalForProvince(view, prompt, catalog);
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const eligibleItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_military_combat", "passive"],
            { environId: envId },
          );
          const validItemIds = new Set(eligibleItems.map((i) => i.possessionId));
          return makeSimpleBuilder(
            "combat.declare",
            "declare_military_combat",
            [
              { id: "attack", label: "Declare Attack", enabled: true, data: { attack: true } },
              { id: "pass", label: "Do Not Attack", enabled: true, data: { attack: false } },
            ],
            (draft) => {
              if (province && !onlyKeys(draft, "attack", "declaredItemIds")) return "Invalid combat declaration.";
              if (province && draft["attack"] === true && envId) {
                const own = findObservedEnviron(view, envId)?.environ.military.filter(m => m.role === prompt.role);
                if (own?.length && !own.some(m => m.kind === "revealed_unit" && m.status !== "loaded_cargo" &&
                    catalog.units.some(t => t.id === m.templateId && resolveEffectiveUnitTemplate(t, "province").unitClass !== "specialist_ambush")))
                  return "An ordinary unit is required to attack.";
              }
              if (typeof draft["attack"] !== "boolean") {
                return "Specify attack: true or false.";
              }
              return validateDeclaredItemIds(draft["declaredItemIds"], validItemIds);
            },
          );
        }

        case "combat.order": {
          const envIds = Array.isArray(ctx["eligibleEnvironIds"])
            ? (ctx["eligibleEnvironIds"] as readonly string[])
            : Array.isArray(ctx["remainingEnvironIds"])
              ? (ctx["remainingEnvironIds"] as readonly string[])
              : listAllEnvironOptions(view).map((o) => o.id);
          return {
            mode: "enumerated",
            actions: envIds.map((environId) => ({
              kind: "combat.order",
              payload: { environId },
            })),
          };
        }

        case "combat.nameLeader": {
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const eligibleLeaderIds = new Set<string>();
          const options: DecisionOptionEntry[] = [
            { id: "none", label: "No Leader", enabled: true, data: { leaderId: null } },
          ];
          if (envId !== null) {
            for (const p of view.planets ?? []) {
              const e = p.environs.find((x) => x.id === envId);
              if (e === undefined) continue;
              for (const op of e.operatives) {
                if (
                  op.role === prompt.role &&
                  (op.lane === "mission_stack" || op.lane === "military_stack") &&
                  !op.disabledThisPhase
                ) {
                  const c = resolveCharacterDef(catalog, op);
                  if (c !== undefined && (province ? c.groundLeadership ?? c.leadership : c.leadership) >= 1) {
                    eligibleLeaderIds.add(op.id);
                    options.push({
                      id: op.id,
                      label: c.name,
                      enabled: true,
                      data: { leaderId: op.id },
                    });
                  }
                }
              }
            }
          }
          if (province && envId) for (const s of provinceSovereigns(view, prompt.role)) {
            const def = catalog.sovereigns?.find(t => t.id === s.id);
            if (s.environId !== envId || !def || (def.groundLeadership ?? 0) < 1) continue;
            eligibleLeaderIds.add(s.id);
            options.push({ id: s.id, label: def.name, enabled: true, data: { leaderId: s.id } });
          }
          const eligibleItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_military_combat", "passive"],
            { environId: envId },
          );
          const validItemIds = new Set(eligibleItems.map((i) => i.possessionId));
          return makeSimpleBuilder("combat.nameLeader", "name_combat_leader", options, (draft) => {
            if (province && (!onlyKeys(draft, "leaderId", "declaredItemIds") || draft["leaderId"] === undefined))
              return "Choose a leader or explicitly decline.";
            const lid = draft["leaderId"];
            if (lid !== null && lid !== undefined) {
              if (typeof lid !== "string" || !eligibleLeaderIds.has(lid)) {
                return `Operative "${String(lid)}" is not an eligible combat leader.`;
              }
            }
            return validateDeclaredItemIds(draft["declaredItemIds"], validItemIds);
          });
        }

        case "opcombat.engage": {
          const passAllowed = ctx["passAllowed"] === true;
          const allowedModes = Array.isArray(ctx["allowedModes"])
            ? (ctx["allowedModes"] as readonly string[])
            : ["hand_to_hand", "firefight"];
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const attackerIds = Array.isArray(ctx["attackerIds"])
            ? new Set(ctx["attackerIds"] as readonly string[])
            : null;
          const eligibleItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_character_combat", "passive"],
            { environId: envId },
          ).filter((i) => attackerIds === null || attackerIds.size === 0 || attackerIds.has(i.ownerOperativeId));
          const validItemIds = new Set(eligibleItems.map((i) => i.possessionId));

          const options: DecisionOptionEntry[] = [];
          if (passAllowed) {
            options.push({ id: "pass", label: "Pass (Do Not Engage)", enabled: true, data: { pass: true } });
          }
          for (const mode of allowedModes) {
            options.push({
              id: `${mode}_kill`,
              label: `${mode} (Kill)`,
              enabled: true,
              data: { mode, objective: "kill" },
            });
            options.push({
              id: `${mode}_capture`,
              label: `${mode} (Capture)`,
              enabled: true,
              data: { mode, objective: "capture" },
            });
          }
          return makeSimpleBuilder("opcombat.engage", "engage_operative_combat", options, (draft) => {
            if (draft["pass"] === true) {
              if (!passAllowed || (province && !onlyKeys(draft, "pass"))) return "Passing is not allowed for this engagement.";
              return null;
            }
            const mode = draft["mode"];
            const objective = draft["objective"];
            if (province) {
              if (!onlyKeys(draft, "mode", "objective", "declaredItemIds", "declaredItemModes") ||
                  validateModes(draft, eligibleItems)) return "Invalid combat declaration.";
              const defenders = ctx["defenderIds"];
              const env = envId && findObservedEnviron(view, envId);
              if (Array.isArray(defenders) && !defenders.some(id =>
                  (env && env.environ.operatives.some(o => o.id === id && o.role !== prompt.role &&
                    !o.disabledThisPhase && (o.lane === "mission_stack" || o.lane === "military_stack"))) ||
                  provinceSovereigns(view, oppositeRole(prompt.role)).some(s => s.id === id && s.environId === envId)))
                return "No active defender.";
              if (ctx["source"] === "squad" && (mode !== "firefight" ||
                  (Array.isArray(draft["declaredItemIds"]) && draft["declaredItemIds"].length)))
                return "Squads cannot declare items or engage in hand-to-hand combat.";
            }
            if (typeof mode !== "string" || !allowedModes.includes(mode)) {
              return `Combat mode "${String(mode)}" is not allowed.`;
            }
            if (objective !== "kill" && objective !== "capture") {
              return `Invalid combat objective "${String(objective)}".`;
            }
            return validateDeclaredItemIds(draft["declaredItemIds"], validItemIds);
          });
        }

        case "opcombat.resolveDisabled":
          return {
            mode: "enumerated",
            actions: [
              { kind: "opcombat.resolveDisabled", payload: { choice: "capture" } },
              { kind: "opcombat.resolveDisabled", payload: { choice: "kill" } },
            ],
          };

        case "missions.drawOrStop": {
          const canStop = ctx["canStopEarly"] === true;
          return {
            mode: "enumerated",
            actions: [
              { kind: "missions.drawOrStop", payload: { decision: "draw" } },
              ...(canStop
                ? [{ kind: "missions.drawOrStop" as const, payload: { decision: "stop" } }]
                : []),
            ],
          };
        }

        case "missions.bankOrContinue":
          return {
            mode: "enumerated",
            actions: [
              { kind: "missions.bankOrContinue", payload: { decision: "bank" } },
              { kind: "missions.bankOrContinue", payload: { decision: "continue" } },
            ],
          };

        case "event.chooseForce":
          return {
            mode: "enumerated",
            actions: [
              { kind: "event.chooseForce", payload: { force: "squad" } },
              { kind: "event.chooseForce", payload: { force: "operatives" } },
            ],
          };

        case "event.chooseOption": {
          const rawOpts = Array.isArray(ctx["options"])
            ? (ctx["options"] as readonly string[])
            : ["default"];
          return {
            mode: "enumerated",
            actions: rawOpts.map((optionId) => ({
              kind: "event.chooseOption",
              payload: { optionId },
            })),
          };
        }

        case "rebellion.attack": {
          return {
            mode: "enumerated",
            actions: rebellionAttackChoices(ctx).map(payload => ({ kind: "rebellion.attack" as const, payload })),
          };
        }

        case "turn.replaceTransport": {
          const ops = Array.isArray(ctx["eligibleOperativeIds"])
            ? (ctx["eligibleOperativeIds"] as readonly string[])
            : [];
          return {
            mode: "enumerated",
            actions: [
              { kind: "turn.replaceTransport", payload: { operativeId: null } },
              ...ops.map((operativeId) => ({
                kind: "turn.replaceTransport" as const,
                payload: { operativeId },
              })),
            ],
          };
        }

        // --- Composed ActionBuilders with real domain validators (R2-P1-1) ---
        case "setup.placeForces": {
          const allEnvOpts = listAllEnvironOptions(view, catalog);
          const controlledPlanets = new Set(
            (view.planets ?? [])
              .filter((p) => p.actualController === prompt.role)
              .map((p) => p.id),
          );
          const stagingUnitTemplateById = new Map<string, string>();
          if (Array.isArray(ctx["stagingUnits"])) {
            for (const item of ctx["stagingUnits"]) {
              if (
                item !== null &&
                typeof item === "object" &&
                typeof (item as Record<string, unknown>)["unitId"] === "string" &&
                typeof (item as Record<string, unknown>)["templateId"] === "string"
              ) {
                const rec = item as Record<string, unknown>;
                stagingUnitTemplateById.set(
                  rec["unitId"] as string,
                  rec["templateId"] as string,
                );
              }
            }
          }
          const unitTplById = new Map(catalog.units.map((u) => [u.id, u]));
          return makeSimpleBuilder(
            "setup.placeForces",
            "place_starting_forces",
            allEnvOpts,
            (draft) => {
              if (draft["reviewPossessions"] !== undefined &&
                (typeof draft["reviewPossessions"] !== "boolean" ||
                  (draft["reviewPossessions"] && prompt.role !== "insurgent"))) {
                return "Only the insurgent may review starting possessions.";
              }
              const opEnvId =
                (typeof draft["operativeEnvironId"] === "string" ? draft["operativeEnvironId"] : null) ??
                (typeof draft["environId"] === "string" ? draft["environId"] : null);
              if (opEnvId !== null) {
                const found = findObservedEnviron(view, opEnvId);
                if (found === null) return `Unknown environ "${opEnvId}".`;
                if (controlledPlanets.size > 0 && !controlledPlanets.has(found.planet.id)) {
                  // Allow setup environ selection if no controlled planets; otherwise must be controlled
                  if (draft["place_starting_forces"] === undefined) {
                    return `Environ "${opEnvId}" is not on a planet controlled by ${prompt.role}.`;
                  }
                }
              }
              const unitPlacements = draft["unitPlacements"];
              if (unitPlacements !== undefined) {
                if (!Array.isArray(unitPlacements)) {
                  return "unitPlacements must be an array.";
                }
                const seenUnits = new Set<string>();
                const milCountByEnv = new Map<string, number>();
                for (const p of unitPlacements) {
                  if (
                    typeof p !== "object" ||
                    p === null ||
                    typeof (p as Record<string, unknown>)["unitId"] !== "string" ||
                    typeof (p as Record<string, unknown>)["environId"] !== "string"
                  ) {
                    return "Invalid unit placement entry.";
                  }
                  const rec = p as Record<string, unknown>;
                  const uid = rec["unitId"] as string;
                  const eid = rec["environId"] as string;
                  if (seenUnits.has(uid)) {
                    return `Duplicate placement for unit "${uid}".`;
                  }
                  seenUnits.add(uid);
                  const found = findObservedEnviron(view, eid);
                  if (found === null) return `Unknown placement environ "${eid}".`;
                  if (controlledPlanets.size > 0 && !controlledPlanets.has(found.planet.id)) {
                    return `Cannot place starting forces on uncontrolled planet "${found.planet.id}".`;
                  }
                  const envDef = resolveEnvironDef(catalog, eid);
                  const tplId = stagingUnitTemplateById.get(uid);
                  const tpl = tplId !== undefined ? unitTplById.get(tplId) : undefined;
                  if (
                    tpl !== undefined &&
                    tpl.environAffinity !== undefined &&
                    envDef !== undefined &&
                    tpl.environAffinity !== envDef.environType
                  ) {
                    return `Unit "${tpl.name}" requires a ${tpl.environAffinity} environ (cannot deploy to ${envDef.environType} environ "${envDef.name}").`;
                  }
                  let count = milCountByEnv.get(eid);
                  if (count === undefined) {
                    count = 0;
                    for (const entry of found.environ.military) {
                      if (entry.role === prompt.role) {
                        count += entry.kind === "concealed_stack" ? entry.count : 1;
                      }
                    }
                  }
                  count += 1;
                  milCountByEnv.set(eid, count);
                  if (envDef !== undefined && count > envDef.size) {
                    return `Military stacking cap exceeded in "${envDef.name}" (${count}/${envDef.size} military units).`;
                  }
                }
              }
              // Operatives have NO environ stacking cap — validate structure, uniqueness, and control only.
              const operativePlacements = draft["operativePlacements"];
              if (operativePlacements !== undefined) {
                if (!Array.isArray(operativePlacements)) {
                  return "operativePlacements must be an array.";
                }
                const seenOps = new Set<string>();
                for (const p of operativePlacements) {
                  if (
                    typeof p !== "object" ||
                    p === null ||
                    typeof (p as Record<string, unknown>)["operativeId"] !== "string" ||
                    typeof (p as Record<string, unknown>)["environId"] !== "string"
                  ) {
                    return "Invalid operative placement entry.";
                  }
                  const rec = p as Record<string, unknown>;
                  const oid = rec["operativeId"] as string;
                  const eid = rec["environId"] as string;
                  if (seenOps.has(oid)) {
                    return `Duplicate placement for operative "${oid}".`;
                  }
                  seenOps.add(oid);
                  const found = findObservedEnviron(view, eid);
                  if (found === null) return `Unknown operative placement environ "${eid}".`;
                  if (controlledPlanets.size > 0 && !controlledPlanets.has(found.planet.id)) {
                    return `Cannot place starting operatives on uncontrolled planet "${found.planet.id}".`;
                  }
                }
              }
              return null;
            },
          );
        }

        case "setup.assignPossessions": {
          const opIds = Array.isArray(ctx["operativeIds"])
            ? (ctx["operativeIds"] as readonly string[])
            : (view.planets ?? []).flatMap((p) =>
                p.environs.flatMap((e) =>
                  e.operatives
                    .filter((o) => o.role === prompt.role && (o.lane === "mission_stack" || o.lane === "in_transit"))
                    .map((o) => o.id),
                ),
              );
          const posIds = Array.isArray(ctx["possessionIds"])
            ? (ctx["possessionIds"] as readonly string[])
            : [
                ...new Set(
                  (view.planets ?? []).flatMap((p) =>
                    p.environs.flatMap((e) =>
                      e.operatives
                        .filter((o) => o.role === prompt.role)
                        .flatMap((o) => o.ownedPossessionIds ?? []),
                    ),
                  ),
                ),
              ];
          const owners = new Map(Object.entries(
            (ctx["initialAssignments"] ?? {}) as Readonly<Record<string, string>>,
          ));
          const validateAssignPoss = (draft: Readonly<Record<string, unknown>>): string | null => {
            const assignments = draft["assignments"];
            if (assignments !== undefined) {
              if (typeof assignments !== "object" || assignments === null || Array.isArray(assignments)) {
                return "assignments must be a map of possessionId -> operativeId.";
              }
              for (const [pid, targetOpId] of Object.entries(assignments as Record<string, unknown>)) {
                if (!posIds.includes(pid)) {
                  return `Unknown starting possession "${pid}".`;
                }
                if (typeof targetOpId !== "string" || !opIds.includes(targetOpId)) {
                  return `Invalid possession recipient "${String(targetOpId)}".`;
                }
              }
              return checkCarryingLimits(catalog, owners, assignments as Record<string, string>);
            }
            return null;
          };
          return makeComposedBuilder(
            "setup.assignPossessions",
            (draft) => {
              const err = validateAssignPoss(draft);
              const existing =
                typeof draft["assignments"] === "object" &&
                draft["assignments"] !== null &&
                !Array.isArray(draft["assignments"])
                  ? (draft["assignments"] as Readonly<Record<string, string>>)
                  : {};
              const options: DecisionOptionEntry[] = [];
              if (draft["_done"] !== true) {
                options.push({
                  id: "confirm",
                  label:
                    Object.keys(existing).length === 0
                      ? "Keep Starting Possession Assignments"
                      : `Confirm ${Object.keys(existing).length} Possession Assignment(s)`,
                  enabled: true,
                  data: { assignments: existing, _done: true },
                });
                for (const pid of posIds) {
                  if (existing[pid] !== undefined) continue;
                  const posLabel = resolvePossessionName(catalog, pid);
                  for (const opId of opIds) {
                    options.push({
                      id: `assign_${pid}_to_${opId}`,
                      label: `Assign ${posLabel} to ${resolveOperativeName(catalog, opId)}`,
                      enabled: true,
                      data: { assignments: { ...existing, [pid]: opId } },
                    });
                  }
                }
              }
              return {
                step: "assign_possessions",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options,
              };
            },
            (draft) => {
              if (validateAssignPoss(draft) !== null) return null;
              const clean = stripInternalDraftKeys(draft, ["assign_possessions"]);
              return { kind: "setup.assignPossessions", payload: clean };
            },
          );
        }

        case "turn.heal": {
          const options: DecisionOptionEntry[] = [
            { id: "pass", label: "Skip Active Healing", enabled: true, data: { pass: true } },
          ];
          const validMedicIds = new Set<string>();
          const validMedikitIds = new Set<string>();
          const healingAreas = [...(view.planets ?? []).flatMap(p => p.environs),
            ...(province ? provinceStacks(view).filter(a => a.kind === "orbit" ||
              catalog.ruleset.corrections.driftAllowsMaintenanceActions === true).map(a => a.stack) : [])];
          for (const e of healingAreas) {
              for (const op of e.operatives) {
                if (op.role !== prompt.role || (op.lane !== "mission_stack" && op.lane !== "military_stack")) {
                  continue;
                }
                const hasWoundedInStack = e.operatives.some(
                  (o) => o.role === prompt.role && o.lane === op.lane && o.wounds > 0,
                );
                if (!hasWoundedInStack) continue;
                const charDef = resolveCharacterDef(catalog, op);
                if (
                  charDef?.traits?.some(
                    (t) => t.trigger === "turn_start" && t.effects.some((ef) => ef.kind === "heal_operatives"),
                  )
                ) {
                  validMedicIds.add(op.id);
                  options.push({
                    id: `medic_${op.id}`,
                    label: `Heal stack with ${charDef.name}`,
                    enabled: true,
                    data: { medicOperativeId: op.id },
                  });
                }
                for (const posId of op.ownedPossessionIds ?? []) {
                  if (province && provinceObservation(view).inoperativePossessionIds?.includes(posId)) continue;
                  const pDef = catalog.possessions.find((d) => d.id === posId);
                  const healMode = pDef?.modes.find(
                    (m) => m.trigger === "turn_start" && m.effects.some((ef) => ef.kind === "heal_operatives"),
                  );
                  if (healMode !== undefined) {
                    validMedikitIds.add(posId);
                    options.push({
                      id: `medikit_${posId}`,
                      label: `Heal stack with ${pDef!.name}`,
                      enabled: true,
                      data: { possessionId: posId, modeId: healMode.id },
                    });
                  }
                }
              }
          }
          return makeSimpleBuilder("turn.heal", "select_healer", options, (draft) => {
            if (province && !options.some(o => canonicalJson(o.data) === canonicalJson(draft)))
              return "Select one eligible healer or pass.";
            if (draft["pass"] === true) return null;
            if (Object.keys(draft).length === 0) return null;
            if (typeof draft["medicOperativeId"] === "string") {
              if (!validMedicIds.has(draft["medicOperativeId"])) {
                return `Operative "${draft["medicOperativeId"]}" cannot perform active healing here.`;
              }
              return null;
            }
            if (typeof draft["possessionId"] === "string") {
              if (!validMedikitIds.has(draft["possessionId"])) {
                return `Possession "${draft["possessionId"]}" cannot perform active healing here.`;
              }
              return null;
            }
            return "Specify pass, medicOperativeId, or possessionId.";
          });
        }

        case "ops.begin_movement": {
          interface DueReinfEntry {
            readonly id: string;
            readonly unitTemplateId: string;
            readonly count: number;
            readonly alternateIfPdbRepairedUnitTemplateId?: string;
            readonly source?: string;
          }
          const rawDue = Array.isArray(ctx["dueReinforcements"])
            ? (ctx["dueReinforcements"] as readonly Record<string, unknown>[])
            : [];
          const dueReinforcements: DueReinfEntry[] = rawDue
            .filter(
              (r) =>
                r !== null &&
                typeof r === "object" &&
                typeof r["id"] === "string" &&
                typeof r["unitTemplateId"] === "string" &&
                typeof r["count"] === "number" &&
                r["count"] > 0,
            )
            .map((r) => ({
              id: r["id"] as string,
              unitTemplateId: r["unitTemplateId"] as string,
              count: r["count"] as number,
              ...(typeof r["alternateIfPdbRepairedUnitTemplateId"] === "string"
                ? { alternateIfPdbRepairedUnitTemplateId: r["alternateIfPdbRepairedUnitTemplateId"] as string }
                : {}),
              ...(typeof r["source"] === "string" ? { source: r["source"] as string } : {}),
            }));

          const enemyRole = oppositeRole(prompt.role);
          const legalDestEnvIds = new Set<string>();
          if (Array.isArray(ctx["eligibleDestinationIds"])) {
            for (const eid of ctx["eligibleDestinationIds"] as readonly unknown[]) {
              if (typeof eid === "string") legalDestEnvIds.add(eid);
            }
          } else {
            for (const p of view.planets ?? []) {
              if (p.actualController === "neither") continue;
              for (const e of p.environs) {
                const envDef = getEnvironDef(catalog, e.id);
                const size = envDef?.size ?? 1;
                if (p.actualController === enemyRole) {
                  const hasEnemyMil = e.military.some(
                    (m) => m.role === enemyRole && (m.kind === "revealed_unit" || m.count > 0),
                  );
                  if (hasEnemyMil) continue;
                }
                const friendlyCount = e.military.reduce(
                  (sum, m) =>
                    m.role === prompt.role ? sum + (m.kind === "revealed_unit" ? 1 : m.count) : sum,
                  0,
                );
                if (friendlyCount < size) legalDestEnvIds.add(e.id);
              }
            }
          }

          const isOddTurn = view.turn % 2 === 1;
          const eligibleRepairPlanetIds = new Set<string>();
          if (Array.isArray(ctx["eligiblePdbPlanetIds"])) {
            for (const pid of ctx["eligiblePdbPlanetIds"] as readonly unknown[]) {
              if (typeof pid === "string") eligibleRepairPlanetIds.add(pid);
            }
          } else {
            for (const p of view.planets ?? []) {
              if (p.pdbStatus !== "down") continue;
              if (prompt.role === "insurgent" && isOddTurn) {
                const hasHegMil = p.environs.some((e) =>
                  e.military.some((m) => m.role === "hegemony" && (m.kind === "revealed_unit" || m.count > 0)),
                );
                if (p.controlState === "insurgent_controlled" || (p.controlState === "rebellion" && !hasHegMil)) {
                  eligibleRepairPlanetIds.add(p.id);
                }
              } else if (prompt.role === "hegemony" && !isOddTurn && p.actualController === "hegemony") {
                eligibleRepairPlanetIds.add(p.id);
              }
            }
          }

          if (province) eligibleRepairPlanetIds.clear();

          const validateBeginMovement = (draft: Readonly<Record<string, unknown>>): string | null => {
            const repairBaseId = draft["repairBaseId"];
            if (repairBaseId !== undefined && repairBaseId !== null) {
              if (typeof repairBaseId !== "string") return "repairBaseId must be a planetId or null.";
              const planet = (view.planets ?? []).find((p) => p.id === repairBaseId);
              if (planet === undefined) return `Unknown planet "${repairBaseId}".`;
              if (planet.pdbStatus !== "down") return `Defense base on "${repairBaseId}" is not down.`;
              if (prompt.role === "insurgent" && !isOddTurn) {
                return "Insurgent may only repair defense bases on odd turns.";
              }
              if (prompt.role === "hegemony" && isOddTurn) {
                return "Hegemony may only repair defense bases on even turns.";
              }
              if (!eligibleRepairPlanetIds.has(repairBaseId)) {
                return `Defense base on "${repairBaseId}" is not eligible for repair by ${prompt.role}.`;
              }
            }
            const reductions = draft["voluntaryReductions"];
            if (reductions !== undefined) {
              if (!Array.isArray(reductions)) return "voluntaryReductions must be an array.";
              for (const r of reductions) {
                const rec = r as Record<string, unknown>;
                const pid = typeof rec?.["planetId"] === "string" ? rec["planetId"] : null;
                const lvl = typeof rec?.["newLevel"] === "number" ? rec["newLevel"] : null;
                const planet = pid !== null ? (view.planets ?? []).find((p) => p.id === pid) : undefined;
                if (planet === undefined || lvl === null) return "Invalid voluntary reduction entry.";
                if (planet.actualController !== prompt.role) {
                  return `Role "${prompt.role}" does not control "${pid}".`;
                }
                if (!Number.isInteger(lvl) || lvl < 0 || lvl >= planet.pdbLevel) {
                  return `Invalid voluntary reduction level ${lvl} for base level ${planet.pdbLevel}.`;
                }
              }
            }
            const placements = draft["placements"];
            if (placements !== undefined) {
              if (!Array.isArray(placements)) return "placements must be an array.";
              const usedByReinf = new Map<string, number>();
              const addedByEnv = new Map<string, number>();
              for (const pl of placements) {
                const rec = pl as Record<string, unknown>;
                const rid = typeof rec?.["reinforcementId"] === "string" ? rec["reinforcementId"] : null;
                const eid = typeof rec?.["environId"] === "string" ? rec["environId"] : null;
                if (rid === null || eid === null) return "Each placement requires reinforcementId and environId.";
                if (!legalDestEnvIds.has(eid)) {
                  return `Environ "${eid}" is not a legal reinforcement destination.`;
                }
                const envFound = findObservedEnviron(view, eid);
                const envDef = getEnvironDef(catalog, eid);
                if (envFound === null || envDef === undefined) return `Unknown environ "${eid}".`;
                const curFriendly = envFound.environ.military.reduce(
                  (sum, m) =>
                    m.role === prompt.role ? sum + (m.kind === "revealed_unit" ? 1 : m.count) : sum,
                  0,
                );
                const nextAdded = (addedByEnv.get(eid) ?? 0) + 1;
                if (curFriendly + nextAdded > envDef.size) {
                  return `Placement in "${eid}" exceeds stacking limit (${envDef.size}).`;
                }
                addedByEnv.set(eid, nextAdded);
                if (dueReinforcements.length > 0) {
                  const def = dueReinforcements.find((d) => d.id === rid);
                  if (def === undefined) return `Reinforcement "${rid}" is not due this turn.`;
                  const nextUsed = (usedByReinf.get(rid) ?? 0) + 1;
                  if (nextUsed > def.count) {
                    return `Reinforcement "${rid}" placed ${nextUsed} times (max ${def.count}).`;
                  }
                  usedByReinf.set(rid, nextUsed);
                }
              }
            }
            return null;
          };

          return makeComposedBuilder(
            "ops.begin_movement",
            (draft) => {
              const err = validateBeginMovement(draft);
              const existingPlacements = Array.isArray(draft["placements"])
                ? (draft["placements"] as readonly { readonly reinforcementId: string; readonly environId: string }[])
                : [];
              const existingReductions = Array.isArray(draft["voluntaryReductions"])
                ? (draft["voluntaryReductions"] as readonly { readonly planetId: string; readonly newLevel: number }[])
                : [];
              const repairBaseId =
                typeof draft["repairBaseId"] === "string" ? draft["repairBaseId"] : null;
              const options: DecisionOptionEntry[] = [];

              if (draft["_done"] !== true) {
                options.push({
                  id: "confirm",
                  label:
                    existingPlacements.length > 0 || repairBaseId !== null || existingReductions.length > 0
                      ? "Confirm Base & Reinforcement Orders"
                      : "Confirm Movement Start (No Changes)",
                  enabled: err === null,
                  data: { _done: true },
                });

                // 1. Reinforcement placement options (remaining slots -> legal destinations with stacking room)
                const placedByReinf = new Map<string, number>();
                const addedByEnv = new Map<string, number>();
                for (const pl of existingPlacements) {
                  placedByReinf.set(pl.reinforcementId, (placedByReinf.get(pl.reinforcementId) ?? 0) + 1);
                  addedByEnv.set(pl.environId, (addedByEnv.get(pl.environId) ?? 0) + 1);
                }
                const nextDue = dueReinforcements.find(
                  (d) => (placedByReinf.get(d.id) ?? 0) < d.count,
                );
                if (nextDue !== undefined) {
                  const effTplId =
                    repairBaseId !== null && nextDue.alternateIfPdbRepairedUnitTemplateId !== undefined
                      ? nextDue.alternateIfPdbRepairedUnitTemplateId
                      : nextDue.unitTemplateId;
                  const unitName = resolveUnitTemplateName(catalog, effTplId);
                  for (const eid of [...legalDestEnvIds].sort()) {
                    const envFound = findObservedEnviron(view, eid);
                    const envDef = getEnvironDef(catalog, eid);
                    if (envFound === null || envDef === undefined) continue;
                    const curFriendly = envFound.environ.military.reduce(
                      (sum, m) =>
                        m.role === prompt.role ? sum + (m.kind === "revealed_unit" ? 1 : m.count) : sum,
                      0,
                    );
                    if (curFriendly + (addedByEnv.get(eid) ?? 0) >= envDef.size) continue;
                    options.push({
                      id: `place_${nextDue.id}_in_${eid}`,
                      label: `Place ${unitName} in ${resolveEnvironLabel(catalog, envFound.planet.id, eid)}`,
                      enabled: true,
                      data: {
                        placements: [...existingPlacements, { reinforcementId: nextDue.id, environId: eid }],
                      },
                    });
                  }
                }

                // 2. PDB repair options
                if (repairBaseId === null) {
                  for (const pid of [...eligibleRepairPlanetIds].sort()) {
                    options.push({
                      id: `repair_${pid}`,
                      label: `Repair Defense Base on ${resolvePlanetName(catalog, pid)}`,
                      enabled: true,
                      data: { repairBaseId: pid },
                    });
                  }
                }

                // 3. Voluntary PDB level reduction options (RUL-10)
                const reducedPlanets = new Set(existingReductions.map((r) => r.planetId));
                for (const p of view.planets ?? []) {
                  if (p.actualController !== prompt.role || p.pdbLevel <= 0 || reducedPlanets.has(p.id)) {
                    continue;
                  }
                  const targetLvl = p.pdbLevel - 1;
                  options.push({
                    id: `reduce_${p.id}_to_${targetLvl}`,
                    label: `Voluntarily Reduce ${resolvePlanetName(catalog, p.id)} PDB (${p.pdbLevel} -> ${targetLvl})`,
                    enabled: true,
                    data: {
                      voluntaryReductions: [...existingReductions, { planetId: p.id, newLevel: targetLvl }],
                    },
                  });
                }
              }

              return {
                step: "begin_movement_composite",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options,
              };
            },
            (draft) => {
              if (validateBeginMovement(draft) !== null) return null;
              const clean = stripInternalDraftKeys(draft, ["begin_movement_composite"]);
              return { kind: "ops.begin_movement", payload: clean };
            },
          );
        }

        case "ops.prisoners": {
          const locations = [
            ...(view.planets ?? []).flatMap(p => p.environs.map(environ => ({
              environ, label: resolveEnvironLabel(catalog, p.id, environ.id),
            }))),
            ...(province ? provinceStacks(view).map(a => ({ environ: a.stack, label: a.id })) : []),
          ];
          const locate = (key: string) => locations.find(a => a.environ.operatives.some(o =>
            o.id === key && o.lane === "prisoner" && o.role !== prompt.role));
          const prisonerIds = Array.isArray(ctx["prisonerIds"])
            ? (ctx["prisonerIds"] as readonly string[])
            : locations.flatMap(a => a.environ.operatives.filter(o =>
                o.lane === "prisoner" && o.role !== prompt.role).map(o => o.id));
          const validatePrisoners = (draft: Readonly<Record<string, unknown>>): string | null => {
            if (province && (!onlyKeys(draft, "assignments", "_done") || draft["assignments"] === undefined))
              return "Provide a list of guard assignments.";
            const seen = new Set<string>();
            const assignments = draft["assignments"];
            if (assignments === undefined) return null;
            if (!Array.isArray(assignments)) return "assignments must be an array.";
            for (const a of assignments) {
              const rec = a as Record<string, unknown>;
              const prisonerId = typeof rec?.["prisonerId"] === "string" ? rec["prisonerId"] : null;
              const guardId = typeof rec?.["guardId"] === "string" ? rec["guardId"] : null;
              if (prisonerId === null || guardId === null) return "Invalid prisoner assignment.";
              if (province && (!onlyKeys(rec, "prisonerId", "guardId") || seen.has(prisonerId) ||
                  !prisonerIds.includes(prisonerId))) return "Select each offered prisoner at most once.";
              seen.add(prisonerId);
              const found = locate(prisonerId);
              if (!found) {
                return `Invalid prisoner "${prisonerId}".`;
              }
              const validOpGuard = found.environ.operatives.some(
                (o) =>
                  o.id === guardId &&
                  o.role === prompt.role &&
                  (o.lane === "mission_stack" || o.lane === "military_stack"),
              );
              const validUnitGuard = found.environ.military.some(
                (m) => m.kind === "revealed_unit" && m.unitId === guardId && m.role === prompt.role,
              );
              if (!validOpGuard && !validUnitGuard) {
                return `Guard "${guardId}" is not a valid co-located guard.`;
              }
            }
            return null;
          };

          return makeComposedBuilder(
            "ops.prisoners",
            (draft) => {
              const err = validatePrisoners(draft);
              const existing = Array.isArray(draft["assignments"])
                ? (draft["assignments"] as readonly { readonly prisonerId: string; readonly guardId: string }[])
                : [];
              const assignedPrisoners = new Set(existing.map((a) => a?.prisonerId));
              const options: DecisionOptionEntry[] = [];
              if (draft["_done"] !== true) {
                options.push({
                  id: "done",
                  label:
                    existing.length === 0
                      ? "Keep Current Prisoner Guards"
                      : `Confirm ${existing.length} Guard Reassignment(s)`,
                  enabled: true,
                  data: { assignments: existing, _done: true },
                });
                for (const pid of prisonerIds) {
                  if (assignedPrisoners.has(pid)) continue;
                  const found = locate(pid);
                  if (!found) continue;
                  const pName = resolveOperativeName(catalog, pid);
                  const envLabel = found.label;
                  for (const op of found.environ.operatives) {
                    if (
                      op.role === prompt.role &&
                      (op.lane === "mission_stack" || op.lane === "military_stack")
                    ) {
                      options.push({
                        id: `guard_${pid}_by_${op.id}`,
                        label: `Assign ${resolveOperativeName(catalog, op)} to guard ${pName} (${envLabel})`,
                        enabled: true,
                        data: {
                          assignments: [...existing, { prisonerId: pid, guardId: op.id }],
                        },
                      });
                    }
                  }
                  for (const m of found.environ.military) {
                    if (m.kind === "revealed_unit" && m.role === prompt.role) {
                      options.push({
                        id: `guard_${pid}_by_${m.unitId}`,
                        label: `Assign ${resolveUnitTemplateName(catalog, m.templateId)} to guard ${pName} (${envLabel})`,
                        enabled: true,
                        data: {
                          assignments: [...existing, { prisonerId: pid, guardId: m.unitId }],
                        },
                      });
                    }
                  }
                }
              }
              return {
                step: "reassign_prisoners",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options,
              };
            },
            (draft) => {
              if (validatePrisoners(draft) !== null) return null;
              const clean = stripInternalDraftKeys(draft, ["reassign_prisoners"]);
              return { kind: "ops.prisoners", payload: clean };
            },
          );
        }

        case "ops.move": {
          const allEnvOpts = listAllEnvironOptions(view, catalog);
          const hasInTransit =
            ctx["hasInTransitOperatives"] === true ||
            (ctx["hasInTransitOperatives"] === undefined &&
              view.turn === 1 &&
              prompt.role === "insurgent" &&
              (view.planets ?? []).every((p) =>
                p.environs.every((e) => !e.operatives.some((o) => o.role === "insurgent")),
              ));
          const movedEntityIds = new Set<string>(
            Array.isArray(ctx["movedEntityIds"]) ? (ctx["movedEntityIds"] as readonly string[]) : [],
          );
          // During entry the player picks one landing site. Afterwards identify
          // each moving piece explicitly instead of silently picking the first.
          const surfaceMoves: DecisionOptionEntry[] = [];
          for (const p of hasInTransit ? [] : view.planets ?? []) {
            for (const dest of p.environs) {
              const destDef = getEnvironDef(catalog, dest.id);
              const destSize = destDef?.size ?? 1;
              const destUnitCount = dest.military.reduce(
                (sum, m) =>
                  m.role === prompt.role
                    ? sum + (m.kind === "revealed_unit" ? 1 : m.count)
                    : sum,
                0,
              );
              for (const orig of p.environs) {
                if (orig.id === dest.id) continue;
                const route = { planetId: p.id, environId: dest.id, originEnvironId: orig.id, destinationEnvironId: dest.id };
                const leg = `${resolveEnvironName(catalog, orig.id)} → ${resolveEnvironName(catalog, dest.id)}`;
                for (const op of orig.operatives) {
                  if (op.role !== prompt.role || op.lane !== "mission_stack" ||
                      op.disabledThisPhase || movedEntityIds.has(op.id)) continue;
                  const ship = catalog.transports.find(t => t.id === op.transportId);
                  const warning = !ship ? "" : ship.exclusivePilotId
                    ? ` · Lose ${ship.name}` : ` · Leave ${ship.name} behind`;
                  surfaceMoves.push({
                    id: `walk_${op.id}_to_${dest.id}`,
                    label: `Walk ${resolveOperativeName(catalog, op)} · ${leg}${warning}`,
                    enabled: true,
                    data: { ...route, mode: "foot", passengerIds: [op.id] },
                  });
                }
                if (destUnitCount >= destSize) continue;
                for (const unit of orig.military) {
                  if (unit.kind !== "revealed_unit" || unit.role !== prompt.role ||
                      !unit.mobile || movedEntityIds.has(unit.unitId)) continue;
                  surfaceMoves.push({
                    id: `march_${unit.unitId}_to_${dest.id}`,
                    label: `Move ${resolveUnitTemplateName(catalog, unit.templateId)} · ${leg}`,
                    enabled: true,
                    data: { ...route, mode: "military_escort", cohortIds: [unit.unitId], escortUnitIds: [unit.unitId] },
                  });
                }
              }
            }
          }

          const flights: DecisionOptionEntry[] = [];
          for (const origPlanet of hasInTransit ? [] : view.planets ?? []) {
            for (const orig of origPlanet.environs) {
              for (const op of orig.operatives) {
                if (op.role !== prompt.role || op.transportId === null) continue;
                const trDef = catalog.transports.find((t) => t.id === op.transportId);
                const crew = listBoardingCandidates(view, catalog, prompt, op.id);
                if (!trDef || !crew[0] || crew[0].seats > trDef.passengers) continue;
                let remaining = trDef.passengers;
                const fullParty: string[] = [];
                for (const candidate of crew) {
                  if (candidate.seats > remaining) continue;
                  remaining -= candidate.seats;
                  fullParty.push(candidate.id);
                }
                for (const destPlanet of view.planets ?? []) {
                  for (const dest of destPlanet.environs) {
                    if (dest.id === orig.id) continue;
                    flights.push({
                      id: `transport_${op.id}_to_${dest.id}`,
                      label: `Fly ${trDef.name} · ${crew[0].name} → ${resolveEnvironLabel(catalog, destPlanet.id, dest.id)}`,
                      enabled: true,
                      data: {
                        planetId: destPlanet.id,
                        environId: dest.id,
                        originEnvironId: orig.id,
                        destinationEnvironId: dest.id,
                        transportId: op.transportId,
                        pilotId: op.id,
                        boarding: true,
                        passengerIds: fullParty,
                        cohortIds: fullParty,
                        mode: "transport",
                      },
                    });
                  }
                }
              }
            }
          }

          return makeSimpleBuilder(
            "ops.move",
            "select_move",
            hasInTransit ? allEnvOpts.map(opt => ({
              ...opt,
              data: { ...opt.data, destinationEnvironId: opt.id, sharedLanding: true },
            })) : [
              { id: "end_movement", label: "End Movement", enabled: true, data: { done: true } },
              ...flights,
              ...surfaceMoves,
            ],
            (draft) => {
              if (draft["sharedLanding"] !== undefined && (
                draft["sharedLanding"] !== true || !hasInTransit || view.turn !== 1 ||
                draft["originEnvironId"] != null || draft["mode"] !== undefined ||
                draft["passengerIds"] !== undefined || draft["cohortIds"] !== undefined ||
                draft["escortUnitIds"] !== undefined || draft["pilotId"] !== undefined ||
                draft["transportId"] !== undefined || draft["done"] === true ||
                draft["pass"] === true || draft["select_move"] === "end_movement"
              )) return "Choose one landing site for all arriving operatives.";
              if (draft["boarding"] !== undefined && (draft["boarding"] !== true ||
                draft["mode"] !== "transport" || hasInTransit || draft["done"] === true ||
                draft["pass"] === true || draft["select_move"] === "end_movement")) {
                return "Boarding requires a flight from an occupied site.";
              }
              if (
                draft["done"] === true ||
                draft["pass"] === true ||
                draft["select_move"] === "end_movement"
              ) {
                return null;
              }
              if (Object.keys(draft).length === 0) {
                return "Select a destination or end movement.";
              }
              const destEnvId =
                (typeof draft["destinationEnvironId"] === "string"
                  ? draft["destinationEnvironId"]
                  : null) ??
                (typeof draft["environId"] === "string" ? draft["environId"] : null);
              if (destEnvId === null) {
                return "destinationEnvironId is required.";
              }
              const destFound = findObservedEnviron(view, destEnvId);
              if (destFound === null) {
                return `Unknown destination environ "${destEnvId}".`;
              }

              const mode =
                typeof draft["mode"] === "string"
                  ? (draft["mode"] as "foot" | "transport" | "military_escort")
                  : "foot";
              const originEnvId =
                typeof draft["originEnvironId"] === "string" ? draft["originEnvironId"] : null;
              const passengerIds = Array.isArray(draft["passengerIds"])
                ? (draft["passengerIds"] as readonly string[])
                : [];
              const escortUnitIds = Array.isArray(draft["escortUnitIds"])
                ? (draft["escortUnitIds"] as readonly string[])
                : [];

              // R2-P1-1: Validate explicit passenger ownership, lane, origin, and same-planet foot adjacency!
              if (passengerIds.length > 0) {
                for (const opId of passengerIds) {
                  const opFound = findObservedOperative(view, opId);
                  if (opFound === null) {
                    // May be Turn 1 in_transit (not on a planet environ yet)
                    if (view.turn === 1 && originEnvId === null) continue;
                    return `Operative "${opId}" not found on map.`;
                  }
                  if (opFound.op.role !== prompt.role) {
                    return `Operative "${opId}" does not belong to ${prompt.role}.`;
                  }
                  if (movedEntityIds.has(opId)) return "This operative has already moved.";
                  if (opFound.op.disabledThisPhase) {
                    return `Operative "${opId}" is disabled this phase.`;
                  }
                  if (mode === "foot") {
                    if (opFound.op.lane !== "mission_stack") {
                      return `Operative "${opId}" must be in mission_stack to move on foot.`;
                    }
                    if (opFound.planet.id !== destFound.planet.id) {
                      return `Foot movement cannot cross planets (${opFound.planet.id} -> ${destFound.planet.id}).`;
                    }
                    if (originEnvId !== null && opFound.environ.id !== originEnvId) {
                      return `Operative "${opId}" is not in origin environ "${originEnvId}".`;
                    }
                  } else if (mode === "transport") {
                    if (opFound.op.lane !== "mission_stack") {
                      return `Operative "${opId}" must be in mission_stack to board transport.`;
                    }
                    if (originEnvId !== null && opFound.environ.id !== originEnvId) {
                      return `Operative "${opId}" is not in origin environ "${originEnvId}".`;
                    }
                  } else if (mode === "military_escort") {
                    // RC2-P1-3: Reject prisoners/eliminated/reserve passengers in military_escort
                    if (opFound.op.lane !== "mission_stack" && opFound.op.lane !== "military_stack") {
                      return `Operative "${opId}" in lane "${opFound.op.lane}" cannot travel with military escort.`;
                    }
                    if (originEnvId !== null && opFound.environ.id !== originEnvId) {
                      return `Operative "${opId}" is not in origin environ "${originEnvId}".`;
                    }
                  }
                }
              }

              // RC2-P1-3: Require valid non-null originEnvironId for military_escort (never skip departure defense fire)
              if (mode === "military_escort") {
                if (originEnvId === null || findObservedEnviron(view, originEnvId) === null) {
                  return "Valid originEnvironId is required for military_escort movement.";
                }
                if (escortUnitIds.length === 0) {
                  return "military_escort requires at least one mobile escort unit.";
                }
                const trId = typeof draft["transportId"] === "string" ? draft["transportId"] : null;
                if (trId !== null) {
                  const origFound = findObservedEnviron(view, originEnvId);
                  const friendlyOwnsTransport =
                    origFound !== null &&
                    origFound.environ.operatives.some(
                      (o) =>
                        o.role === prompt.role &&
                        (o.lane === "mission_stack" || o.lane === "military_stack") &&
                        o.transportId === trId,
                    );
                  if (!friendlyOwnsTransport) {
                    return `Transport "${trId}" is not a friendly transport in origin environ "${originEnvId}".`;
                  }
                }
              }

              // R2-P1-1 & R2-P2-10: Validate explicit escort units (ownership, origin, mobile flag)
              if (escortUnitIds.length > 0) {
                for (const uId of escortUnitIds) {
                  if (movedEntityIds.has(uId)) return "This unit has already moved.";
                  let foundUnit: { readonly environId: string; readonly mobile: boolean; readonly role: string } | null = null;
                  for (const p of view.planets ?? []) {
                    for (const e of p.environs) {
                      for (const m of e.military) {
                        if (m.kind === "revealed_unit" && m.unitId === uId) {
                          foundUnit = { environId: e.id, mobile: m.mobile, role: m.role };
                        }
                      }
                    }
                  }
                  if (foundUnit === null) {
                    return `Military unit "${uId}" not found.`;
                  }
                  if (foundUnit.role !== prompt.role) {
                    return `Military unit "${uId}" does not belong to ${prompt.role}.`;
                  }
                  if (!foundUnit.mobile) {
                    return `Static military unit "${uId}" cannot move.`;
                  }
                  if (originEnvId !== null && foundUnit.environId !== originEnvId) {
                    return `Military unit "${uId}" is not in origin environ "${originEnvId}".`;
                  }
                }
              }

              // If foot mode with explicit originEnvironId, verify same planet
              if (mode === "foot" && originEnvId !== null) {
                const origFound = findObservedEnviron(view, originEnvId);
                if (origFound === null) return `Unknown origin environ "${originEnvId}".`;
                if (origFound.planet.id !== destFound.planet.id) {
                  return `Foot movement cannot cross planets (${origFound.planet.id} -> ${destFound.planet.id}).`;
                }
              }

              // If transport mode, verify pilot navigation >= 1, ownership, and passenger capacity (RC2-P2-5)
              if (mode === "transport") {
                const trId = typeof draft["transportId"] === "string" ? draft["transportId"] : null;
                if (trId === null) return "transportId is required for transport movement.";
                const trDef = catalog.transports.find((t) => t.id === trId);
                if (trDef === undefined) return `Unknown transport "${trId}".`;
                const pilotId =
                  typeof draft["pilotId"] === "string" ? draft["pilotId"] : passengerIds[0] ?? null;
                const pilot = pilotId ? findObservedOperative(view, pilotId) : null;
                if (draft["boarding"] === true) {
                  if (!pilot || pilot.op.transportId !== trId || originEnvId !== pilot.environ.id ||
                      pilot.environ.id === destFound.environ.id || passengerIds[0] !== pilotId ||
                      new Set(passengerIds).size !== passengerIds.length ||
                      escortUnitIds.length > 0 || canonicalJson(draft["cohortIds"]) !== canonicalJson(passengerIds)) {
                    return "Choose a valid pilot and a single passenger list for this flight.";
                  }
                  const candidates = listBoardingCandidates(view, catalog, prompt, pilot.op.id);
                  const selected = candidates.filter(c => passengerIds.includes(c.id));
                  if (selected.length !== passengerIds.length) return "A selected passenger cannot board this flight.";
                  if (selected.reduce((n, c) => n + c.seats, 0) > trDef.passengers) {
                    return `${trDef.name} has ${trDef.passengers} seats, including the pilot and companions.`;
                  }
                }
                if (pilotId !== null) {
                  const charDef = resolveCharacterDefById(catalog, pilot?.op.characterDefId ?? pilotId);
                  if (charDef !== undefined && charDef.navigation < 1) {
                    return `Pilot "${pilotId}" requires navigation >= 1.`;
                  }
                }
                const partySet = new Set<string>(passengerIds);
                if (pilotId !== null) partySet.add(pilotId);
                if (partySet.size > trDef.passengers) {
                  return `Party size (${partySet.size}) exceeds transport "${trId}" capacity (${trDef.passengers}).`;
                }
              }

              // RC2-P2-6 & RC3-P1-1: Validate declaredItemIds in ops.move (no duplicates, owner aboard/participating)
              if (draft["declaredItemIds"] !== undefined) {
                const aboardSet = new Set<string>(passengerIds);
                if (typeof draft["pilotId"] === "string") aboardSet.add(draft["pilotId"]);
                const eligibleMoveItems = listEligibleViewerItems(
                  view,
                  catalog,
                  prompt.role,
                  ["on_detection_check", "passive"],
                  { environId: originEnvId },
                ).filter((i) => aboardSet.size === 0 || aboardSet.has(i.ownerOperativeId));
                const err = validateDeclaredItemIds(
                  draft["declaredItemIds"],
                  new Set(eligibleMoveItems.map((i) => i.possessionId)),
                );
                if (err !== null) return err;
              }

              return null;
            },
          );
        }

        case "ops.reorganize": {
          const promptEnvId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const eligibleEnvs = Array.isArray(ctx["eligibleEnvironIds"])
            ? (ctx["eligibleEnvironIds"] as readonly string[])
            : promptEnvId !== null
              ? [promptEnvId]
              : listAllEnvironOptions(view, catalog).map((o) => o.id);
          const targetEnvId = promptEnvId ?? eligibleEnvs[0] ?? null;
          const targetFound = targetEnvId !== null ? findObservedEnviron(view, targetEnvId) : null;
          const options: DecisionOptionEntry[] = [];

          if (targetFound !== null) {
            const envLabel = resolveEnvironLabel(catalog, targetFound.planet.id, targetFound.environ.id);
            const friendlyOps = targetFound.environ.operatives.filter(
              (o) => o.role === prompt.role && (o.lane === "mission_stack" || o.lane === "military_stack"),
            );
            const curMission = friendlyOps.filter((o) => o.lane === "mission_stack").map((o) => o.id);
            const curMilitary = friendlyOps.filter((o) => o.lane === "military_stack").map((o) => o.id);

            options.push({
              id: "keep_env",
              label: `Keep Current Stacks in ${envLabel}`,
              enabled: true,
              data: {
                environId: targetFound.environ.id,
                missionStackOperativeIds: curMission,
                militaryStackOperativeIds: curMilitary,
              },
            });
            for (const op of friendlyOps) {
              const opName = resolveOperativeName(catalog, op);
              if (op.lane === "military_stack") {
                options.push({
                  id: `to_mission_${op.id}`,
                  label: `Move ${opName} to Mission-Ready in ${envLabel}`,
                  enabled: true,
                  data: {
                    environId: targetFound.environ.id,
                    missionStackOperativeIds: [...curMission, op.id],
                    militaryStackOperativeIds: curMilitary.filter((id) => id !== op.id),
                  },
                });
              } else {
                options.push({
                  id: `to_military_${op.id}`,
                  label: `Attach ${opName} to Military Stack in ${envLabel}`,
                  enabled: true,
                  data: {
                    environId: targetFound.environ.id,
                    missionStackOperativeIds: curMission.filter((id) => id !== op.id),
                    militaryStackOperativeIds: [...curMilitary, op.id],
                  },
                });
              }
            }
            if (friendlyOps.length > 1) {
              if (curMilitary.length > 0) {
                options.push({
                  id: "all_to_mission",
                  label: `Move All Operatives to Mission-Ready in ${envLabel}`,
                  enabled: true,
                  data: {
                    environId: targetFound.environ.id,
                    missionStackOperativeIds: friendlyOps.map((o) => o.id),
                    militaryStackOperativeIds: [],
                  },
                });
              }
              if (curMission.length > 0) {
                options.push({
                  id: "all_to_military",
                  label: `Attach All Operatives to Military Stack in ${envLabel}`,
                  enabled: true,
                  data: {
                    environId: targetFound.environ.id,
                    missionStackOperativeIds: [],
                    militaryStackOperativeIds: friendlyOps.map((o) => o.id),
                  },
                });
              }
            }
          }
          options.push({
            id: "confirm_all",
            label: "Confirm All Remaining Stacks",
            enabled: true,
            data: { pass: true },
          });

          const validateReorg = (draft: Readonly<Record<string, unknown>>): string | null => {
            const reorgClass = classifyReorganizePayload(draft);
            if (reorgClass.kind === "invalid") return reorgClass.reason;
            if (reorgClass.kind === "pass") return null;
            const promptedEnvId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
            const eligibleReorgEnvIds = Array.isArray(ctx["eligibleEnvironIds"])
              ? (ctx["eligibleEnvironIds"] as readonly unknown[]).filter(
                  (eid): eid is string => typeof eid === "string",
                )
              : null;
            const envId = typeof draft["environId"] === "string" ? draft["environId"] : null;
            if (envId === null || envId.length === 0) {
              return "Reorganize requires the prompted environId or pass: true.";
            }
            if (findObservedEnviron(view, envId) === null) {
              return `Unknown environ "${envId}".`;
            }
            if (promptedEnvId !== null && envId !== promptedEnvId) {
              return `Reorganize must target the prompted environ "${promptedEnvId}".`;
            }
            if (eligibleReorgEnvIds !== null && !eligibleReorgEnvIds.includes(envId)) {
              return `Environ "${envId}" is no longer eligible for reorganization.`;
            }
            const mis = Array.isArray(draft["missionStackOperativeIds"])
              ? (draft["missionStackOperativeIds"] as readonly string[])
              : [];
            const mil = Array.isArray(draft["militaryStackOperativeIds"])
              ? (draft["militaryStackOperativeIds"] as readonly string[])
              : [];
            const misSet = new Set(mis);
            for (const id of mil) {
              if (misSet.has(id)) {
                return `Operative "${id}" cannot be in both mission_stack and military_stack.`;
              }
            }
            for (const id of [...mis, ...mil]) {
              const found = findObservedOperative(view, id);
              if (found === null || found.op.role !== prompt.role) {
                return `Operative "${id}" is not a friendly operative.`;
              }
              if (found.environ.id !== envId) {
                return `Operative "${id}" is not in environ "${envId}".`;
              }
            }
            return null;
          };

          return makeComposedBuilder(
            "ops.reorganize",
            (draft) => {
              const err = validateReorg(draft);
              return {
                step: "reorganize_stacks",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options: draft["reorganize_stacks"] !== undefined ? [] : options,
              };
            },
            (draft) => {
              if (validateReorg(draft) !== null) return null;
              return { kind: "ops.reorganize", payload: stripInternalDraftKeys(draft, ["reorganize_stacks"]) };
            },
          );
        }

        case "stack.overflow":
        case "loss.allocateTransit":
        case "loss.allocate": {
          const ceiling = typeof ctx["lossCeiling"] === "number" ? ctx["lossCeiling"] : 0;
          const maxFeasible =
            typeof ctx["maxFeasibleRemoval"] === "number" ? ctx["maxFeasibleRemoval"] : 0;
          const eligibleUnitIds = Array.isArray(ctx["eligibleUnitIds"])
            ? (ctx["eligibleUnitIds"] as readonly string[])
            : [];
          const eligibleSet = new Set(eligibleUnitIds);
          const contextKind =
            typeof ctx["context"] === "string"
              ? ctx["context"]
              : prompt.kind === "stack.overflow"
                ? "stack_overflow"
                : prompt.kind === "loss.allocateTransit"
                  ? "defense_fire"
                  : "military_combat";

          const ctxStrengths =
            (ctx["eligibleUnitStrengths"] !== null &&
            typeof ctx["eligibleUnitStrengths"] === "object"
              ? (ctx["eligibleUnitStrengths"] as Readonly<Record<string, unknown>>)
              : undefined) ??
            (ctx["unitStrengthById"] !== null && typeof ctx["unitStrengthById"] === "object"
              ? (ctx["unitStrengthById"] as Readonly<Record<string, unknown>>)
              : undefined);
          const weights = new Map<string, number>();
          for (const uid of eligibleUnitIds) {
            if (contextKind !== "stack_overflow" && ctxStrengths !== undefined && typeof ctxStrengths[uid] === "number") {
              weights.set(uid, ctxStrengths[uid] as number);
            } else {
              weights.set(uid, findUnitLossWeight(view, catalog, uid, contextKind));
            }
          }

          const options: DecisionOptionEntry[] = [];
          if (eligibleUnitIds.length > 0 && maxFeasible > 0) {
            const subsets = enumerateLossSubsets(eligibleUnitIds, weights, maxFeasible, 16);
            for (let i = 0; i < subsets.length; i += 1) {
              const sub = subsets[i]!;
              options.push({
                id: `loss_opt_${i}`,
                label: `Remove ${sub.join(", ")}`,
                enabled: true,
                data: { unitIds: sub },
              });
            }
          } else {
            options.push({
              id: "none",
              label: "Allocate 0 Losses",
              enabled: maxFeasible === 0,
              data: { unitIds: [] },
            });
          }

          // RC2-P3: Validate `unitIds` order-independently without a 16-subset cap!
          return makeSimpleBuilder(prompt.kind, "allocate_unit_losses", options, (draft) => {
            const selected = draft["unitIds"];
            if (!Array.isArray(selected)) {
              return "unitIds must be an array of unit IDs.";
            }
            if (ceiling < 0) return "Invalid loss ceiling.";
            const seen = new Set<string>();
            let sumWeight = 0;
            for (const id of selected) {
              if (typeof id !== "string" || !eligibleSet.has(id)) {
                return `Unit "${String(id)}" is not eligible for loss allocation.`;
              }
              if (seen.has(id)) {
                return `Duplicate unit "${id}" in loss allocation.`;
              }
              seen.add(id);
              sumWeight += weights.get(id) ?? 1;
            }
            if (eligibleUnitIds.length > 0 && sumWeight !== maxFeasible) {
              return `Selected unit weight (${sumWeight}) must equal required removal (${maxFeasible}).`;
            }
            return null;
          });
        }

        // RC2-P2-3: Structural composed builder for reaction.move (unit, unit+leader, op-on-foot, own-transport, uncapped)
        case "reaction.move": {
          const { options, destSet, usedMoverIds } = buildReactionOptions(view, catalog, ctx);
          return makeSimpleBuilder("reaction.move", "select_reaction", options, (draft) => {
            if (draft["pass"] === true) return null;
            const destId = draft["destinationEnvironId"];
            if (typeof destId !== "string" || !destSet.has(destId)) {
              return `Destination "${String(destId)}" is not an eligible reaction destination.`;
            }
            const destFound = findObservedEnviron(view, destId);
            if (destFound === null) return `Unknown destination environ "${destId}".`;
            const destDef = getEnvironDef(catalog, destId);
            const destSize = destDef?.size ?? 1;
            const destUnitCount = destFound.environ.military.reduce(
              (sum, m) =>
                m.role === prompt.role ? sum + (m.kind === "revealed_unit" ? 1 : m.count) : sum,
              0,
            );

            const unitId = typeof draft["unitId"] === "string" ? draft["unitId"] : null;
            const operativeId = typeof draft["operativeId"] === "string" ? draft["operativeId"] : null;
            const transportId = typeof draft["transportId"] === "string" ? draft["transportId"] : null;
            const targetLane = draft["targetLane"];

            if (targetLane !== undefined && targetLane !== "mission_stack" && targetLane !== "military_stack") {
              return `Invalid targetLane "${String(targetLane)}".`;
            }

            const passengers = draft["passengerIds"] === undefined ? [] : draft["passengerIds"];
            const provinceReaction = catalog.ruleset.tier === "province";
            if (provinceReaction && (!Array.isArray(passengers) || (unitId !== null && passengers.length)))
              return "Passengers require an orbital transport.";
            if (unitId !== null) {
              if (usedMoverIds.has(unitId)) return `Unit "${unitId}" already reacted.`;
              if (destUnitCount >= destSize) return `Destination "${destId}" is at stacking limit.`;
              let foundUnit: { readonly environId: string; readonly planetId: string; readonly mobile: boolean } | null = null;
              for (const p of view.planets ?? []) {
                for (const e of p.environs) {
                  for (const m of e.military) {
                    if (m.kind === "revealed_unit" && m.unitId === unitId && m.role === prompt.role) {
                      foundUnit = { environId: e.id, planetId: p.id, mobile: m.mobile };
                    }
                  }
                }
              }
              if (foundUnit === null) return `Friendly unit "${unitId}" not found.`;
              if (!foundUnit.mobile) return `Static unit "${unitId}" cannot react.`;
              if (foundUnit.planetId !== destFound.planet.id || foundUnit.environId === destId) {
                return `Unit "${unitId}" must react from another environ on the same planet.`;
              }
              if (operativeId !== null) {
                if (usedMoverIds.has(operativeId)) return `Leader "${operativeId}" already reacted.`;
                const opFound = findObservedOperative(view, operativeId);
                const charDef = opFound ? resolveCharacterDef(catalog, opFound.op) : undefined;
                if (
                  opFound === null ||
                  opFound.op.role !== prompt.role ||
                  opFound.op.disabledThisPhase ||
                  (opFound.op.lane !== "mission_stack" && opFound.op.lane !== "military_stack") ||
                  opFound.environ.id !== foundUnit.environId ||
                  charDef === undefined ||
                  charDef.leadership < 1
                ) {
                  return `Operative "${operativeId}" is not an eligible co-located leader.`;
                }
              }
              return null;
            }

            if (operativeId !== null) {
              if (usedMoverIds.has(operativeId)) return `Operative "${operativeId}" already reacted.`;
              const opFound = findObservedOperative(view, operativeId);
              if (provinceReaction && Array.isArray(passengers)) {
                if (opFound && passengers.length) return "Surface reactions cannot carry passengers.";
                if (!opFound) {
                  const planetId = destFound.planet.id;
                  const orbit = provinceStacks(view).find(a => a.kind === "orbit" && !a.intercepted && a.id === planetId)?.stack;
                  const party = [operativeId, ...passengers];
                  const ship = catalog.transports.find(t => t.id === transportId);
                  const transport = orbit?.transports?.find(t => (t.id ?? t.transportId) === transportId);
                  if (!orbit || !ship || !transport || transport.ownerOperativeId !== operativeId ||
                      transport.role !== prompt.role || (transport.damaged && !catalog.ruleset.corrections.damagedShipCanDescendOrbitToEnviron) ||
                      new Set(party).size !== party.length) return "Invalid orbital transport or party.";
                  let seats = 0;
                  for (const id of party) {
                    const op = orbit.operatives.find(o => o.id === id);
                    if (!op || op.role !== prompt.role || op.disabledThisPhase || usedMoverIds.has(id) ||
                        (op.lane !== "mission_stack" && op.lane !== "military_stack") ||
                        op.transportId !== (id === operativeId ? transportId : null) ||
                        (id === operativeId && (resolveCharacterDef(catalog, op)?.navigation ?? 0) < 1)) return "Invalid orbital crew.";
                    seats += 1 + (op.ownedPossessionIds ?? []).filter(k => catalog.possessions.find(p => p.id === k)
                      ?.classificationByProfile?.[catalog.ruleset.corrections.possessionClassification]?.countsAsPassenger).length;
                  }
                  if (seats > ship.passengers) return "Transport capacity exceeded.";
                  if (draft["declaredItemIds"] === undefined) return null;
                  const items = listEligibleViewerItems(view, catalog, prompt.role, ["on_detection_check", "passive"],
                    { planetId, ownerOperativeIds: new Set(party) });
                  return validateDeclaredItemIds(draft["declaredItemIds"], new Set(items.map(i => i.possessionId)));
                }
              }
              if (
                opFound === null ||
                opFound.op.role !== prompt.role ||
                opFound.op.disabledThisPhase ||
                (opFound.op.lane !== "mission_stack" && opFound.op.lane !== "military_stack")
              ) {
                return `Operative "${operativeId}" is not eligible to react.`;
              }
              if (opFound.planet.id !== destFound.planet.id || opFound.environ.id === destId) {
                return `Operative "${operativeId}" must react from another environ on the same planet.`;
              }
              if (transportId !== null) {
                const charDef = resolveCharacterDef(catalog, opFound.op);
                if (opFound.op.transportId !== transportId) {
                  return `Operative "${operativeId}" does not own transport "${transportId}".`;
                }
                if (charDef === undefined || charDef.navigation < 1) {
                  return `Operative "${operativeId}" requires navigation >= 1 to pilot transport.`;
                }
              }
              if (draft["declaredItemIds"] !== undefined) {
                const eligibleItems = listEligibleViewerItems(
                  view,
                  catalog,
                  prompt.role,
                  ["on_detection_check", "passive"],
                  { environId: opFound.environ.id },
                ).filter((i) => i.ownerOperativeId === operativeId);
                const err = validateDeclaredItemIds(
                  draft["declaredItemIds"],
                  new Set(eligibleItems.map((i) => i.possessionId)),
                );
                if (err !== null) return err;
              }
              return null;
            }

            return "Reaction move requires pass: true, unitId, or operativeId.";
          });
        }

        // RC2-P1-2 & RC3-P1-1: Search builder validates role, same Environ, non-prisoner lane, non-disabled, and declaredItemIds
        case "search.declare": {
          const remaining = Array.isArray(ctx["remainingSearchTypes"])
            ? (ctx["remainingSearchTypes"] as readonly string[])
            : ["military", "operative"];
          const consumed = new Set<string>(
            Array.isArray(ctx["consumedSearcherIds"])
              ? (ctx["consumedSearcherIds"] as readonly string[])
              : [],
          );
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          if (province) for (const id of provinceObservation(view).searchersConsumedThisPhase ?? []) consumed.add(id);
          const searcherOpIds: string[] = [];
          const eligibleLeaderIds: string[] = [];
          let hasFriendlyMilitary = envId === null;
          if (envId !== null) {
            const found = findObservedEnviron(view, envId);
            if (found !== null) {
              hasFriendlyMilitary = found.environ.military.some(
                (m) => m.role === prompt.role && (m.kind === "revealed_unit" || m.count > 0),
              );
              for (const op of found.environ.operatives) {
                if (
                  op.role === prompt.role &&
                  (op.lane === "mission_stack" || op.lane === "military_stack") &&
                  !op.disabledThisPhase &&
                  !consumed.has(op.id)
                ) {
                  searcherOpIds.push(op.id);
                  const charDef = resolveCharacterDef(catalog, op);
                  if (charDef !== undefined && charDef.leadership >= 1) {
                    eligibleLeaderIds.push(op.id);
                  }
                }
              }
            }
          }
          const searcherSet = new Set(searcherOpIds);
          const leaderSet = new Set(eligibleLeaderIds);
          const eligibleSearchItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_search_attempt", "passive"],
            { environId: envId },
          );
          const options: DecisionOptionEntry[] = [
            { id: "pass", label: "Pass Search", enabled: true, data: { pass: true } },
            {
              id: "military",
              label: "Military Search (commits all units)",
              enabled: remaining.includes("military") && hasFriendlyMilitary,
              data: { searchType: "military", leaderId: eligibleLeaderIds[0] ?? null },
              ...(!remaining.includes("military")
                ? { disabledReason: "Military search already conducted in this Environ." }
                : !hasFriendlyMilitary
                  ? { disabledReason: "No friendly military units available in this Environ." }
                  : {}),
            },
            {
              id: "operative",
              label: "Operative Search",
              enabled: remaining.includes("operative") && searcherOpIds.length > 0,
              data: { searchType: "operative", searcherIds: searcherOpIds },
              ...(!remaining.includes("operative")
                ? { disabledReason: "Operative search already conducted in this Environ." }
                : searcherOpIds.length === 0
                  ? { disabledReason: "No eligible non-consumed operatives available to search." }
                  : {}),
            },
          ];
          return makeSimpleBuilder("search.declare", "declare_search", options, (draft) => {
            if (draft["pass"] === true) return !province || onlyKeys(draft, "pass") ? null : "Invalid search pass.";
            if (province && (validateModes(draft, eligibleSearchItems) || "declaredSearcherItemIds" in draft ||
                "declaredSearcherSelections" in draft)) return "Invalid search declaration.";
            const st = draft["searchType"];
            if (typeof st !== "string" || !remaining.includes(st)) {
              return "Select an available search type or pass.";
            }
            const participatingOpIds = new Set<string>();
            if (st === "operative") {
              const sIds = draft["searcherIds"];
              if (!Array.isArray(sIds) || sIds.length === 0) {
                return "Operative search requires at least one eligible searcher.";
              }
              const seen = new Set<string>();
              for (const id of sIds) {
                if (typeof id !== "string" || seen.has(id)) {
                  return `Invalid or duplicate searcher "${String(id)}".`;
                }
                seen.add(id);
                if (consumed.has(id) || !searcherSet.has(id)) {
                  return `Operative "${id}" is not an eligible searcher in this Environ.`;
                }
                participatingOpIds.add(id);
              }
            }
            if (st === "military") {
              if (!hasFriendlyMilitary) {
                return "Military search requires at least one friendly military unit in this Environ.";
              }
              const leaderId = draft["leaderId"];
              if (leaderId !== undefined && leaderId !== null) {
                if (typeof leaderId !== "string" || consumed.has(leaderId) || !leaderSet.has(leaderId)) {
                  return `Leader "${String(leaderId)}" is not eligible for Military Search in this Environ.`;
                }
                participatingOpIds.add(leaderId);
              }
            }
            if (draft["declaredItemIds"] !== undefined) {
              const validForSearchers = new Set(
                eligibleSearchItems
                  .filter((i) => participatingOpIds.has(i.ownerOperativeId))
                  .map((i) => i.possessionId),
              );
              const err = validateDeclaredItemIds(draft["declaredItemIds"], validForSearchers);
              if (err !== null) return err;
            }
            return null;
          });
        }

        // R3-P1-1, RC2-P2-6 & FS3-P1-1: search.respond exposes ONLY hiding (mission_stack) operatives' eligible items & rejects duplicates
        case "search.respond": {
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const targetGroupId = typeof ctx["targetGroupId"] === "string" ? ctx["targetGroupId"] : null;
          const env = envId === null ? undefined : findObservedEnviron(view, envId)?.environ;
          const ownerOperativeIds = province && envId !== null
            ? provinceSearchOwners(env, prompt.role, ctx["targetGroupId"])
            : targetGroupId === null ? undefined
            : new Set(env?.missionGroups.find(g => g.id === targetGroupId)?.memberIds ?? []);
          const eligibleItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_search_attempt", "passive"],
            {
              environId: envId,
              allowedLanes: ["mission_stack"],
              ...(ownerOperativeIds !== undefined ? { ownerOperativeIds } : {}),
            },
          );
          // Searcher selections are frozen prompt data. They cannot be reused as hiding items.
          const committed = new Set<string>();
          if (province) {
            const ids = ctx["declaredSearcherItemIds"], selections = ctx["declaredSearcherSelections"];
            if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") committed.add(id);
            if (Array.isArray(selections)) for (const selection of selections)
              if (typeof selection?.possessionId === "string") committed.add(selection.possessionId);
          }
          const uniqueItemIds = [...new Set(eligibleItems.map((i) => i.possessionId).filter(id => !committed.has(id)))];
          const uniqueSet = new Set(uniqueItemIds);
          const options: DecisionOptionEntry[] = [
            { id: "none", label: "Declare No Items", enabled: true, data: { declaredItemIds: [] } },
            ...uniqueItemIds.map((posId) => {
              const def = catalog.possessions.find((d) => d.id === posId);
              return {
                id: `declare_${posId}`,
                label: `Declare ${def?.name ?? posId}`,
                enabled: true,
                data: { declaredItemIds: [posId] },
              };
            }),
          ];
          return makeSimpleBuilder("search.respond", "declare_hiding_items", options, (draft) => {
            if (province && (!onlyKeys(draft, "declaredItemIds", "declaredItemModes") ||
                validateModes(draft, eligibleItems))) return "Invalid hiding declaration.";
            return validateDeclaredItemIds(draft["declaredItemIds"], uniqueSet);
          });
        }

        case "opcombat.posture": {
          const breakPolicy =
            typeof ctx["breakOffPolicy"] === "string" ? ctx["breakOffPolicy"] : "normal";
          const round = typeof ctx["round"] === "number" ? ctx["round"] : 1;
          const defenderIds = Array.isArray(ctx["defenderIds"])
            ? (ctx["defenderIds"] as readonly string[])
            : [];
          const defenderSet = new Set(defenderIds);
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const breakAllowed =
            breakPolicy === "never" ? false : breakPolicy === "not_first_round" ? round > 1 : true;
          const eligibleCombatItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_character_combat", "passive"],
            { environId: envId },
          ).filter((i) => defenderSet.size === 0 || defenderSet.has(i.ownerOperativeId));
          const uniqueCombatItemIds = [...new Set(eligibleCombatItems.map((i) => i.possessionId))];
          const validItemIds = new Set(uniqueCombatItemIds);

          const validatePosture = (draft: Readonly<Record<string, unknown>>): string | null => {
            const bo = draft["breakOff"];
            if (bo !== undefined && bo !== "none" && bo !== "inactive_only" && bo !== "all") {
              return `Invalid breakOff value "${String(bo)}".`;
            }
            if (bo !== undefined && bo !== "none" && !breakAllowed) {
              return "Break-off is not allowed in this round.";
            }
            if (draft["activeDefenderIds"] !== undefined) {
              if (!Array.isArray(draft["activeDefenderIds"])) {
                return "activeDefenderIds must be an array.";
              }
              if (defenderIds.length > 0) {
                for (const id of draft["activeDefenderIds"]) {
                  if (typeof id !== "string" || !defenderIds.includes(id)) {
                    return `Operative "${String(id)}" is not a defending combatant.`;
                  }
                }
              }
            }
            return validateDeclaredItemIds(draft["declaredItemIds"], validItemIds);
          };

          const options: DecisionOptionEntry[] = [
            {
              id: "stand_all_active",
              label: "Stand & Fight (All Active)",
              enabled: true,
              data: {
                breakOff: "none",
                ...(defenderIds.length > 0 ? { activeDefenderIds: defenderIds } : {}),
              },
            },
            {
              id: "break_inactive_only",
              label: "Break Off Inactive Only",
              enabled: breakAllowed,
              data: { breakOff: "inactive_only" },
              ...(!breakAllowed ? { disabledReason: "Break-off is prohibited this round." } : {}),
            },
            {
              id: "break_all",
              label: "Break Off All (Active + Inactive)",
              enabled: breakAllowed,
              data: { breakOff: "all" },
              ...(!breakAllowed ? { disabledReason: "Break-off is prohibited this round." } : {}),
            },
          ];

          // Real Active/Inactive split options when multiple defenders are present
          if (defenderIds.length > 1) {
            for (const inactiveId of defenderIds) {
              const remainingActive = defenderIds.filter((id) => id !== inactiveId);
              const inactiveName = resolveOperativeName(catalog, inactiveId);
              options.push({
                id: `inactive_${inactiveId}`,
                label: `Keep ${inactiveName} Inactive (${remainingActive.map((id) => resolveOperativeName(catalog, id)).join(", ")} Active)`,
                enabled: true,
                data: {
                  activeDefenderIds: remainingActive,
                  breakOff: breakAllowed ? "inactive_only" : "none",
                },
              });
            }
          }

          // Real combat item declaration options
          for (const posId of uniqueCombatItemIds) {
            options.push({
              id: `stand_with_${posId}`,
              label: `Stand & Fight with ${resolvePossessionName(catalog, posId)}`,
              enabled: true,
              data: {
                breakOff: "none",
                ...(defenderIds.length > 0 ? { activeDefenderIds: defenderIds } : {}),
                declaredItemIds: [posId],
              },
            });
          }

          return makeComposedBuilder(
            "opcombat.posture",
            (draft) => {
              const err = validatePosture(draft);
              return {
                step: "set_combat_posture",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options: draft["set_combat_posture"] !== undefined ? [] : options,
              };
            },
            (draft) => {
              if (validatePosture(draft) !== null) return null;
              return {
                kind: "opcombat.posture",
                payload: stripInternalDraftKeys(draft, ["set_combat_posture"]),
              };
            },
          );
        }

        // RC1-P1-4 & R2-P1-9: Safe bounded integer validation on requiredWounds (0..100) before iterating!
        case "opcombat.allocateWounds": {
          const targets = Array.isArray(ctx["targetOperativeIds"])
            ? (ctx["targetOperativeIds"] as readonly string[])
            : [];
          const rawWounds = ctx["requiredWounds"];
          const validRequiredWounds =
            typeof rawWounds === "number" &&
            Number.isSafeInteger(rawWounds) &&
            rawWounds >= 0 &&
            rawWounds <= 100;
          const requiredWounds = validRequiredWounds ? rawWounds : -1;
          const options: DecisionOptionEntry[] = [];
          if (!validRequiredWounds) {
            return makeSimpleBuilder("opcombat.allocateWounds", "allocate_operative_wounds", [], () =>
              "Invalid requiredWounds value in prompt context.",
            );
          }
          if (targets.length > 0 && requiredWounds > 0) {
            // Even spread option
            const evenMap: Record<string, number> = {};
            for (const id of targets) evenMap[id] = 0;
            for (let i = 0; i < requiredWounds; i += 1) {
              const tid = targets[i % targets.length]!;
              evenMap[tid] = (evenMap[tid] ?? 0) + 1;
            }
            options.push({
              id: "spread_even",
              label: `Distribute ${requiredWounds} wound(s) evenly`,
              enabled: true,
              data: { allocations: evenMap },
            });
            // Concentrate on each target
            for (const tid of targets) {
              options.push({
                id: `focus_${tid}`,
                label: `Assign all ${requiredWounds} wound(s) to ${resolveOperativeName(catalog, tid)}`,
                enabled: true,
                data: { allocations: { [tid]: requiredWounds } },
              });
            }
          } else {
            options.push({
              id: "none",
              label: "No Wounds to Allocate",
              enabled: true,
              data: { allocations: {} },
            });
          }
          return makeSimpleBuilder("opcombat.allocateWounds", "allocate_operative_wounds", options, (draft) => {
            const alloc = draft["allocations"];
            if (requiredWounds === 0) return null;
            if (typeof alloc !== "object" || alloc === null || Array.isArray(alloc)) {
              return "allocations map is required.";
            }
            let total = 0;
            for (const [opId, w] of Object.entries(alloc as Record<string, unknown>)) {
              if (targets.length > 0 && !targets.includes(opId)) {
                return `Operative "${opId}" is not an active combatant target.`;
              }
              if (typeof w !== "number" || !Number.isInteger(w) || w < 0) {
                return `Invalid wound count for "${opId}".`;
              }
              total += w;
            }
            if (total !== requiredWounds) {
              return `Must allocate exactly ${requiredWounds} wound(s) (got ${total}).`;
            }
            return null;
          });
        }

        // R2-P1-6 & R3-P1-2: item.respond exposes Pass, Pass+OptOut, AND real eligible item declarations!
        case "item.respond": {
          const { options, eligibleItems } = buildItemResponseOptions(view, catalog, prompt.role, ctx);
          return makeSimpleBuilder("item.respond", "respond_with_item", options, (draft) => {
            if (draft["pass"] === true) {
              if (province && !onlyKeys(draft, "pass") && !(onlyKeys(draft, "pass", "optOut", "optOutTriggerKey") &&
                  draft["optOut"] === true && typeof ctx["triggerKey"] === "string" &&
                  draft["optOutTriggerKey"] === ctx["triggerKey"])) return "Invalid response trigger.";
              return null;
            }
            if (province && (!onlyKeys(draft, "possessionId", "modeId") ||
                ("modeId" in draft && typeof draft["modeId"] !== "string"))) return "Invalid item response.";
            const posId = draft["possessionId"];
            if (typeof posId !== "string" || posId.length === 0) {
              return "Non-pass item.respond requires a valid possessionId.";
            }
            const modeId = typeof draft["modeId"] === "string" ? draft["modeId"] : undefined;
            const match = eligibleItems.find(
              (item) =>
                item.possessionId === posId && (modeId === undefined || item.modeId === modeId),
            );
            if (match === undefined) {
              return `Possession "${posId}" is not eligible to respond to this trigger.`;
            }
            return null;
          });
        }

        case "custody.assignGuard": {
          const prisonerId = typeof ctx["prisonerId"] === "string" ? ctx["prisonerId"] : undefined;
          const eligibleGuardIds = Array.isArray(ctx["eligibleGuardIds"])
            ? (ctx["eligibleGuardIds"] as readonly string[])
            : [];
          if (prisonerId !== undefined && eligibleGuardIds.length > 0) {
            return {
              mode: "enumerated",
              actions: eligibleGuardIds.map((guardId) => ({
                kind: "custody.assignGuard",
                payload: { prisonerId, guardId },
              })),
            };
          }
          return makeSimpleBuilder("custody.assignGuard", "assign_prisoner_guard", [], (draft) => {
            if (typeof draft["prisonerId"] !== "string" || typeof draft["guardId"] !== "string") {
              return "prisonerId and guardId are required.";
            }
            return null;
          });
        }

        case "custody.reassignTransport": {
          const transportId = typeof ctx["transportId"] === "string" ? ctx["transportId"] : undefined;
          const eligibleOwnerIds = Array.isArray(ctx["eligibleOwnerIds"])
            ? (ctx["eligibleOwnerIds"] as readonly string[])
            : [];
          if (transportId !== undefined) {
            return {
              mode: "enumerated",
              actions: [
                {
                  kind: "custody.reassignTransport",
                  payload: { transportId, ownerOperativeId: null },
                },
                ...eligibleOwnerIds.map((ownerOperativeId) => ({
                  kind: "custody.reassignTransport" as const,
                  payload: { transportId, ownerOperativeId },
                })),
              ],
            };
          }
          return makeSimpleBuilder("custody.reassignTransport", "reassign_transport", [], (draft) => {
            if (typeof draft["transportId"] !== "string") {
              return "transportId is required.";
            }
            return null;
          });
        }

        case "missions.rearrange": {
          const computeEffectiveTransportCounts = (
            trMap: Readonly<Record<string, string>>,
          ): Map<string, number> => {
            const ownerByTransport = new Map<string, string>();
            for (const p of view.planets ?? []) {
              for (const e of p.environs) {
                for (const o of e.operatives) {
                  if (o.role === prompt.role && o.transportId !== null) {
                    ownerByTransport.set(o.transportId, o.id);
                  }
                }
              }
            }
            for (const [trId, targetOpId] of Object.entries(trMap)) {
              ownerByTransport.set(trId, targetOpId);
            }
            const counts = new Map<string, number>();
            for (const ownerId of ownerByTransport.values()) {
              counts.set(ownerId, (counts.get(ownerId) ?? 0) + 1);
            }
            return counts;
          };

          const validateRearrange = (draft: Readonly<Record<string, unknown>>): string | null => {
            const posMap = draft["possessionAssignments"];
            if (posMap !== undefined) {
              if (typeof posMap !== "object" || posMap === null || Array.isArray(posMap)) {
                return "possessionAssignments must be a map.";
              }
              if (prompt.role === "hegemony" && Object.keys(posMap).length > 0) {
                return "Hegemony cannot rearrange possession cards.";
              }
              for (const [posId, targetOpId] of Object.entries(posMap as Record<string, unknown>)) {
                if (typeof targetOpId !== "string") return `Invalid recipient for possession "${posId}".`;
                const target = findObservedOperative(view, targetOpId);
                if (
                  target === null ||
                  target.op.role !== prompt.role ||
                  (target.op.lane !== "mission_stack" && target.op.lane !== "military_stack")
                ) {
                  return `Operative "${targetOpId}" cannot receive possession "${posId}".`;
                }
                const ownerHere = target.environ.operatives.some(
                  (o) =>
                    o.role === prompt.role &&
                    (o.lane === "mission_stack" || o.lane === "military_stack") &&
                    (o.ownedPossessionIds ?? []).includes(posId),
                );
                if (!ownerHere) {
                  return `Possession "${posId}" is not owned by a co-located friendly operative.`;
                }
              }
            }
            if (posMap && Object.keys(posMap).length > 0) {
              const owners = new Map<string, string>();
              for (const planet of view.planets ?? []) {
                for (const area of planet.environs) {
                  for (const op of area.operatives) {
                    if (op.role !== prompt.role) continue;
                    for (const id of op.ownedPossessionIds ?? []) owners.set(id, op.id);
                  }
                }
              }
              const err = checkCarryingLimits(catalog, owners, posMap as Record<string, string>);
              if (err) return err;
            }
            const trMap = draft["transportAssignments"];
            if (trMap !== undefined) {
              if (typeof trMap !== "object" || trMap === null || Array.isArray(trMap)) {
                return "transportAssignments must be a map.";
              }
              const validatedTrMap: Record<string, string> = {};
              for (const [trId, targetOpId] of Object.entries(trMap as Record<string, unknown>)) {
                if (typeof targetOpId !== "string") return `Invalid recipient for transport "${trId}".`;
                const trDef = catalog.transports.find((t) => t.id === trId);
                if (trDef?.exclusivePilotId !== undefined && trDef.exclusivePilotId !== targetOpId) {
                  return `Exclusive transport "${trId}" cannot be reassigned.`;
                }
                const target = findObservedOperative(view, targetOpId);
                if (
                  target === null ||
                  target.op.role !== prompt.role ||
                  (target.op.lane !== "mission_stack" && target.op.lane !== "military_stack")
                ) {
                  return `Operative "${targetOpId}" cannot receive transport "${trId}".`;
                }
                const ownerHere = target.environ.operatives.some(
                  (o) =>
                    o.role === prompt.role &&
                    (o.lane === "mission_stack" || o.lane === "military_stack") &&
                    o.transportId === trId,
                );
                if (!ownerHere) {
                  return `Transport "${trId}" is not owned by a co-located friendly operative.`;
                }
                validatedTrMap[trId] = targetOpId;
              }
              const effectiveCounts = computeEffectiveTransportCounts(validatedTrMap);
              for (const [opId, count] of effectiveCounts.entries()) {
                if (count > 1) {
                  return `Operative "${opId}" cannot own more than 1 transport.`;
                }
              }
            }
            return null;
          };

          return makeComposedBuilder(
            "missions.rearrange",
            (draft) => {
              const err = validateRearrange(draft);
              const posMap =
                typeof draft["possessionAssignments"] === "object" &&
                draft["possessionAssignments"] !== null &&
                !Array.isArray(draft["possessionAssignments"])
                  ? (draft["possessionAssignments"] as Readonly<Record<string, string>>)
                  : {};
              const trMap =
                typeof draft["transportAssignments"] === "object" &&
                draft["transportAssignments"] !== null &&
                !Array.isArray(draft["transportAssignments"])
                  ? (draft["transportAssignments"] as Readonly<Record<string, string>>)
                  : {};
              const effectiveTransportCounts = computeEffectiveTransportCounts(trMap);
              const options: DecisionOptionEntry[] = [];

              if (draft["_done"] !== true) {
                options.push({
                  id: "done",
                  label:
                    Object.keys(posMap).length === 0 && Object.keys(trMap).length === 0
                      ? "Keep Current Equipment"
                      : "Confirm Equipment Rearrangement",
                  enabled: true,
                  data: { possessionAssignments: posMap, transportAssignments: trMap, _done: true },
                });

                for (const p of view.planets ?? []) {
                  for (const e of p.environs) {
                    const ops = e.operatives.filter(
                      (o) => o.role === prompt.role && (o.lane === "mission_stack" || o.lane === "military_stack"),
                    );
                    if (ops.length < 2) continue;
                    for (const owner of ops) {
                      if (prompt.role === "insurgent") {
                        for (const posId of owner.ownedPossessionIds ?? []) {
                          if (posMap[posId] !== undefined) continue;
                          const posName = resolvePossessionName(catalog, posId);
                          for (const recipient of ops) {
                            if (recipient.id === owner.id) continue;
                            options.push({
                              id: `xfer_pos_${posId}_to_${recipient.id}`,
                              label: `Transfer ${posName} from ${resolveOperativeName(catalog, owner)} to ${resolveOperativeName(catalog, recipient)}`,
                              enabled: true,
                              data: {
                                possessionAssignments: { ...posMap, [posId]: recipient.id },
                                transportAssignments: trMap,
                              },
                            });
                          }
                        }
                      }
                      if (owner.transportId !== null && trMap[owner.transportId] === undefined) {
                        const trDef = catalog.transports.find((t) => t.id === owner.transportId);
                        if (trDef !== undefined && trDef.exclusivePilotId === undefined) {
                          const trName = resolveTransportName(catalog, owner.transportId);
                          for (const recipient of ops) {
                            if (
                              recipient.id === owner.id ||
                              (effectiveTransportCounts.get(recipient.id) ?? 0) > 0
                            ) {
                              continue;
                            }
                            options.push({
                              id: `xfer_tr_${owner.transportId}_to_${recipient.id}`,
                              label: `Transfer ${trName} from ${resolveOperativeName(catalog, owner)} to ${resolveOperativeName(catalog, recipient)}`,
                              enabled: true,
                              data: {
                                possessionAssignments: posMap,
                                transportAssignments: { ...trMap, [owner.transportId]: recipient.id },
                              },
                            });
                          }
                        }
                      }
                    }
                  }
                }
              }

              return {
                step: "rearrange_equipment",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options,
              };
            },
            (draft) => {
              if (validateRearrange(draft) !== null) return null;
              return {
                kind: "missions.rearrange",
                payload: stripInternalDraftKeys(draft, ["rearrange_equipment"]),
              };
            },
          );
        }

        case "missions.assign": {
          const normalize = (draft: Readonly<Record<string, unknown>>) =>
            normalizeMissionAssignDeclarations(draft, catalog.possessions, id =>
              [...view.planets?.flatMap(p => p.environs) ?? [], ...provinceStacks(view).map(a => a.stack)]
                .flatMap(e => e.operatives).find(o => o.role === prompt.role && o.ownedPossessionIds?.includes(id))?.id);
          const tierMissions = catalog.missions
            .filter((m) => m.role === prompt.role && m.availableTiers.includes(catalog.ruleset.tier) &&
              (!province || (!["H", "Q"].includes(m.code) && (m.locationScope ?? "environ") === "environ")))
            .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
          const validCodes = new Set(tierMissions.map((m) => m.code));
          const defaultCode: MissionCode =
            prompt.role === "insurgent"
              ? (validCodes.has("D") ? "D" : tierMissions[0]?.code ?? "D")
              : (validCodes.has("I") ? "I" : tierMissions[0]?.code ?? "I");

          const scopedEnvId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const promptEligibleEnvIds = Array.isArray(ctx["eligibleEnvironIds"])
            ? (ctx["eligibleEnvironIds"] as readonly string[])
            : scopedEnvId !== null
              ? [scopedEnvId]
              : null;
          const hostReservePoolNonEmpty =
            typeof ctx["reservePoolNonEmpty"] === "boolean" ? ctx["reservePoolNonEmpty"] : undefined;
          const hostPossessionDeckNonEmpty = province && prompt.role === "hegemony" ? undefined :
            typeof ctx["possessionDeckNonEmpty"] === "boolean" ? ctx["possessionDeckNonEmpty"] : undefined;
          const hostActiveOpsLteStarting =
            typeof ctx["activeOperativesLteStartingCount"] === "boolean"
              ? ctx["activeOperativesLteStartingCount"]
              : undefined;
          const hostExcludedMissionCodes = Array.isArray(ctx["excludedMissionCodes"])
            ? (ctx["excludedMissionCodes"] as readonly MissionCode[])
            : undefined;
          const hostPrereqFlags = {
            ...(hostReservePoolNonEmpty !== undefined
              ? { reservePoolNonEmpty: hostReservePoolNonEmpty }
              : {}),
            ...(hostPossessionDeckNonEmpty !== undefined
              ? { possessionDeckNonEmpty: hostPossessionDeckNonEmpty }
              : {}),
            ...(hostActiveOpsLteStarting !== undefined
              ? { activeOperativesLteStartingCount: hostActiveOpsLteStarting }
              : {}),
            ...(hostExcludedMissionCodes !== undefined
              ? { excludedMissionCodes: hostExcludedMissionCodes }
              : {}),
          };

          const eligibleEnvEntries: {
            readonly planetId: string;
            readonly environId: string;
            readonly opIds: readonly string[];
            readonly campUsable: boolean;
          }[] = [];
          for (const p of view.planets ?? []) {
            for (const e of p.environs) {
              if (promptEligibleEnvIds !== null && !promptEligibleEnvIds.includes(e.id)) {
                continue;
              }
              const opIds = e.operatives
                .filter(
                  (o) =>
                    o.role === prompt.role &&
                    o.lane === "mission_stack" &&
                    !o.disabledThisPhase,
                )
                .map((o) => o.id);
              const usableCampList = Array.isArray(ctx["usableCampEnvironIds"])
                ? (ctx["usableCampEnvironIds"] as readonly string[])
                : null;
              const campUsable =
                prompt.role === "insurgent" &&
                e.hasInsurgentCamp &&
                (usableCampList === null || usableCampList.includes(e.id));
              if (opIds.length > 0 || campUsable) {
                eligibleEnvEntries.push({
                  planetId: p.id,
                  environId: e.id,
                  opIds,
                  campUsable,
                });
              }
            }
          }

          interface MissionAssignmentDraft {
            readonly environId: string;
            readonly missionCode: MissionCode;
            readonly memberIds: readonly string[];
            readonly isCamp?: boolean;
            readonly targetOperativeId?: string | null;
            readonly declaredPossessionIds?: readonly string[];
          }

          const validateSingleMissionAssignment = (
            eid: string,
            code: string,
            isCamp: boolean,
            memberIds: readonly string[],
            targetOpId: unknown,
            rawItems: unknown,
            usedOps: Set<string>,
            coAssignedCodesInEnviron: readonly MissionCode[],
          ): string | null => {
            if (scopedEnvId !== null && eid !== scopedEnvId) {
              return `Mission assignment must target environ "${scopedEnvId}".`;
            }
            const offeredCodes = ctx[isCamp ? "eligibleCampMissionCodes" : "eligibleMissionCodes"];
            if (province && code === "P" && prompt.role === "insurgent" && Array.isArray(offeredCodes) &&
                !offeredCodes.includes(code)) return "Possession mission unavailable.";
            if (province && ((promptEligibleEnvIds && !promptEligibleEnvIds.includes(eid)) ||
                (isCamp && Array.isArray(ctx["usableCampEnvironIds"]) && !ctx["usableCampEnvironIds"].includes(eid))))
              return "Mission site unavailable.";
            const envFound = findObservedEnviron(view, eid);
            if (envFound === null) return `Unknown environ "${eid}".`;
            if (!validCodes.has(code as MissionCode)) {
              return `Mission code "${code}" is not valid for ${prompt.role}.`;
            }
            const memberSet = new Set<string>();
            if (!isCamp) {
              if (memberIds.length === 0) {
                return `Mission "${code}" requires at least one operative.`;
              }
              for (const opId of memberIds) {
                if (typeof opId !== "string") return "Invalid operative ID in memberIds.";
                if (usedOps.has(opId)) {
                  return `Operative "${opId}" cannot be assigned to multiple missions.`;
                }
                usedOps.add(opId);
                memberSet.add(opId);
                const found = findObservedOperative(view, opId);
                if (
                  found === null ||
                  found.op.role !== prompt.role ||
                  found.environ.id !== eid ||
                  found.op.lane !== "mission_stack" ||
                  found.op.disabledThisPhase
                ) {
                  return `Operative "${opId}" is not eligible for a mission in "${eid}".`;
                }
              }
            }
            if (code === "A" && targetOpId !== undefined && targetOpId !== null) {
              if (typeof targetOpId !== "string") return "Invalid targetOperativeId.";
            }
            if (rawItems !== undefined) {
              if (isCamp && Array.isArray(rawItems) && rawItems.length > 0) {
                return "Insurgent camp cannot declare operative possessions.";
              }
              const eligibleItems = listEligibleViewerItems(
                view,
                catalog,
                prompt.role,
                ["on_declare_mission", "passive"],
                { environId: eid, ...(province && { assignmentCode: code as MissionCode, members: memberIds }) },
              ).filter((i) => memberSet.size === 0 || memberSet.has(i.ownerOperativeId));
              const err = validateDeclaredItemIds(
                rawItems,
                new Set(eligibleItems.map((i) => i.possessionId)),
              );
              if (err !== null) return err;
            }
            // R-P2-3 / U-P1-1: Shared prerequisite evaluation!
            const prereq = evaluateObservedMissionPrerequisites(view, catalog, {
              environId: eid,
              missionCode: code as MissionCode,
              role: prompt.role,
              memberIds,
              isCamp,
              targetOperativeId: typeof targetOpId === "string" ? targetOpId : null,
              coAssignedCodesInEnviron,
              ...hostPrereqFlags,
            });
            if (!prereq.eligible) {
              return prereq.reasons[0] ?? `Mission "${code}" prerequisites are not met.`;
            }
            return null;
          };

          const cleanAssignment = (draft: Readonly<Record<string, unknown>>) => stripInternalDraftKeys(draft,
            ["select_environ", "select_mission", "select_members", "select_target", "confirm_or_add", "assign_missions"]);
          const validateMissionAssignDraft = (draft: Readonly<Record<string, unknown>>): string | null => {
            if (draft["pass"] === true) return !province || onlyKeys(draft, "pass") ? null : "Invalid pass.";
            if (
              draft["_stage"] === "select_mission" ||
              draft["_stage"] === "select_members" ||
              draft["_stage"] === "select_target"
            ) {
              return "Finish configuring the current mission group or skip.";
            }
            const assignments = province ? normalize(cleanAssignment(draft)) : draft["assignments"];
            const usedSovereigns = new Set<string>();
            const usedCodePerEnv = new Set<string>();
            const usedCampPerEnv = new Set<string>();
            const usedOps = new Set<string>();
            if (assignments !== undefined) {
              if (!Array.isArray(assignments)) return "assignments must be an array.";
              // Pre-collect co-assigned codes per environ (e.g. D/C paired with R)
              const codesByEnv = new Map<string, MissionCode[]>();
              for (const asgn of assignments) {
                const rec = asgn as Record<string, unknown>;
                const eid = typeof rec?.["environId"] === "string" ? rec["environId"] : null;
                const code = typeof rec?.["missionCode"] === "string" ? (rec["missionCode"] as MissionCode) : null;
                if (eid !== null && code !== null) {
                  const arr = codesByEnv.get(eid) ?? [];
                  arr.push(code);
                  codesByEnv.set(eid, arr);
                }
              }
              for (const asgn of assignments) {
                const rec = asgn as Record<string, unknown>;
                const eid = typeof rec?.["environId"] === "string" ? rec["environId"] : null;
                const code = typeof rec?.["missionCode"] === "string" ? rec["missionCode"] : null;
                if (province) {
                  if (!onlyKeys(rec, "environId", "missionCode", "memberIds", "isCamp", "targetOperativeId",
                      "declaredPossessionIds", "sovereignIds", "location") ||
                      ("isCamp" in rec && typeof rec["isCamp"] !== "boolean")) return "Invalid mission fields.";
                  const sovereignIds = "sovereignIds" in rec ? rec["sovereignIds"] : [];
                  if (!Array.isArray(sovereignIds) || new Set(sovereignIds).size !== sovereignIds.length ||
                      sovereignIds.some(id => typeof id !== "string" || usedSovereigns.has(id) || rec["isCamp"] ||
                      !provinceSovereigns(view, prompt.role).some(s => s.id === id && s.environId === eid && !s.host) ||
                      !catalog.sovereigns?.some(s => s.id === id && s.homeEnvironId === eid) ||
                      view.planets?.some(p => p.environs.some(e => e.missionGroups.some(g =>
                        !g.aborted && g.sovereignIds?.includes(id)))))) return "Invalid mission sovereign.";
                  for (const id of sovereignIds) usedSovereigns.add(id);
                  const location = rec["location"];
                  if (location !== undefined) {
                    if (!onlyKeys(location, "kind", "planetId") || location["kind"] !== "orbit" ||
                        typeof location["planetId"] !== "string" || code !== "J" || rec["isCamp"] ||
                        sovereignIds.length || eid !== null || !Array.isArray(rec["memberIds"]) ||
                        (ctx["planetId"] && ctx["planetId"] !== location["planetId"])) return "Invalid orbital assignment.";
                    const planetId = location["planetId"], memberIds = rec["memberIds"] as string[];
                    if (memberIds.some(id => usedOps.has(id)) ||
                        (catalog.ruleset.corrections.enforceSingleOrbitalRescuePerOrbit &&
                          usedCodePerEnv.has("orbit:" + planetId))) return "Duplicate rescue.";
                    for (const id of memberIds) usedOps.add(id);
                    usedCodePerEnv.add("orbit:" + planetId);
                    const eligible = listEligibleViewerItems(view, catalog, prompt.role, ["on_declare_mission", "passive"],
                      { planetId, assignmentCode: "J", members: memberIds, ownerOperativeIds: new Set(memberIds) });
                    const err = validateDeclaredItemIds(rec["declaredPossessionIds"], new Set(eligible.map(i => i.possessionId)));
                    if (err) return err;
                    const result = evaluateObservedMissionPrerequisites(view, catalog, { role: prompt.role,
                      memberIds, isCamp: false, missionCode: "J", location: { kind: "orbit", planetId },
                      coAssignedCodesInEnviron: [], ...hostPrereqFlags });
                    if (!result.eligible) return result.reasons[0] ?? "Invalid rescue.";
                    continue;
                  }
                }
                if (eid === null || code === null) {
                  return "Each assignment requires environId and missionCode.";
                }
                const envCode = `${eid}:${code}`;
                if (usedCodePerEnv.has(envCode)) {
                  return `Duplicate mission code "${code}" in environ "${eid}".`;
                }
                usedCodePerEnv.add(envCode);
                const isCamp = rec["isCamp"] === true;
                if (isCamp) {
                  if (usedCampPerEnv.has(eid)) {
                    return `Insurgent camp in "${eid}" can only perform one mission.`;
                  }
                  usedCampPerEnv.add(eid);
                }
                const memberIds = Array.isArray(rec["memberIds"])
                  ? (rec["memberIds"] as readonly string[])
                  : [];
                const rawItems = rec["declaredItemIds"] ?? rec["declaredPossessionIds"];
                const coCodes = (codesByEnv.get(eid) ?? []).filter((c) => c !== code);
                const err = validateSingleMissionAssignment(
                  eid,
                  code,
                  isCamp,
                  memberIds,
                  rec["targetOperativeId"],
                  rawItems,
                  usedOps,
                  coCodes,
                );
                if (err !== null) return err;
              }
              return null;
            }

            // Direct single-assignment fallback payload compatibility
            const eid = typeof draft["environId"] === "string" ? draft["environId"] : null;
            if (eid === null) {
              return "Select an environ and mission or skip missions.";
            }
            const envFound = findObservedEnviron(view, eid);
            if (envFound === null) return `Unknown environ "${eid}".`;
            const code =
              typeof draft["missionCode"] === "string" ? draft["missionCode"] : defaultCode;
            const isCamp = draft["isCamp"] === true;
            const memberIds = Array.isArray(draft["memberIds"])
              ? (draft["memberIds"] as readonly string[])
              : envFound.environ.operatives
                  .filter(
                    (o) =>
                      o.role === prompt.role &&
                      o.lane === "mission_stack" &&
                      !o.disabledThisPhase,
                  )
                  .map((o) => o.id);
            const rawItems = draft["declaredItemIds"] ?? draft["declaredPossessionIds"];
            return validateSingleMissionAssignment(
              eid,
              code,
              isCamp,
              memberIds,
              draft["targetOperativeId"],
              rawItems,
              usedOps,
              [],
            );
          };

          const orbitalOptions: DecisionOptionEntry[] = [];
          if (province) for (const a of provinceStacks(view)) {
            if (a.kind !== "orbit" || a.intercepted || (ctx["planetId"] && a.id !== ctx["planetId"])) continue;
            for (const op of a.stack.operatives) {
              if (op.role !== prompt.role || !op.transportId) continue;
              const data = { assignments: [{ missionCode: "J", memberIds: [op.id],
                location: { kind: "orbit", planetId: a.id } }], _stage: "done" };
              if (validateMissionAssignDraft(data) === null) orbitalOptions.push({
                id: "rescue_" + op.id, label: "Orbital rescue with " + resolveOperativeName(catalog, op), enabled: true, data });
            }
          }
          const autoEnvId =
            scopedEnvId ?? (eligibleEnvEntries.length === 1 ? eligibleEnvEntries[0]!.environId : null);

          return makeComposedBuilder(
            "missions.assign",
            (draft) => {
              const existingAssignments = Array.isArray(draft["assignments"])
                ? (draft["assignments"] as readonly MissionAssignmentDraft[])
                : [];
              const stage =
                typeof draft["_stage"] === "string"
                  ? draft["_stage"]
                  : Array.isArray(draft["assignments"]) ||
                      typeof draft["environId"] === "string" || (province && draft["location"] !== undefined) ||
                      draft["pass"] === true
                    ? "done"
                    : autoEnvId !== null
                      ? "select_mission"
                      : "select_environ";

              if (stage === "done") {
                const err = validateMissionAssignDraft(draft);
                return {
                  step: "confirm_or_add",
                  canCommit: err === null,
                  ...(err !== null ? { commitDisabledReason: err } : {}),
                  options: [],
                };
              }

              // Step 1: Select Environ (skipped automatically when scoped to 1 environ)
              if (stage === "select_environ") {
                const envOpts: DecisionOptionEntry[] = [
                  ...orbitalOptions,
                  {
                    id: "skip",
                    label: "Skip Missions",
                    enabled: true,
                    data: { assignments: [], _stage: "done" },
                  },
                  ...eligibleEnvEntries.map((entry) => ({
                    id: `env_${entry.environId}`,
                    label: `${resolveEnvironLabel(catalog, entry.planetId, entry.environId)} (${entry.opIds.length} op${entry.opIds.length === 1 ? "" : "s"}${entry.campUsable ? " + Camp" : ""})`,
                    enabled: true,
                    data: { _envId: entry.environId, _stage: "select_mission" },
                  })),
                ];
                return {
                  step: "select_environ",
                  canCommit: false,
                  commitDisabledReason: "Select an environ or skip missions.",
                  options: envOpts,
                };
              }

              const curEnvId =
                (typeof draft["_envId"] === "string" ? draft["_envId"] : null) ?? autoEnvId;
              const envEntry =
                curEnvId !== null
                  ? eligibleEnvEntries.find((e) => e.environId === curEnvId)
                  : undefined;

              if (curEnvId === null || envEntry === undefined) {
                const err = validateMissionAssignDraft(draft);
                return {
                  step: "assign_missions",
                  canCommit: err === null,
                  ...(err !== null ? { commitDisabledReason: err } : {}),
                  options: [
                    {
                      id: "skip",
                      label: "Skip Missions",
                      enabled: true,
                      data: { assignments: [], _stage: "done" },
                    },
                  ],
                };
              }

              const assignedOpIds = new Set(existingAssignments.flatMap((a) => a.memberIds));
              const assignedCodesHere = new Set(
                existingAssignments.filter((a) => a.environId === curEnvId).map((a) => a.missionCode),
              );
              const campAssignedHere = existingAssignments.some(
                (a) => a.environId === curEnvId && a.isCamp === true,
              );
              const remainingOpIds = envEntry.opIds.filter((id) => !assignedOpIds.has(id));
              const campRemainingHere = envEntry.campUsable && !campAssignedHere;
              const coAssignedCodesHere = [...assignedCodesHere];

              // Step 2: Select Mission Code (shows EVERY tier-filtered mission code + disabledReason + camp option)
              if (stage === "select_mission") {
                const options: DecisionOptionEntry[] = [
                  ...(existingAssignments.length === 0 ? orbitalOptions : []),
                  {
                    id: existingAssignments.length > 0 ? "commit" : "skip",
                    label:
                      existingAssignments.length > 0
                        ? `Commit ${existingAssignments.length} Mission Group(s)`
                        : "Skip Missions in This Environ",
                    enabled: true,
                    data: { assignments: existingAssignments, _stage: "done" },
                  },
                ];

                for (const mDef of tierMissions) {
                  const alreadyUsed = assignedCodesHere.has(mDef.code);
                  let evalOp = alreadyUsed
                    ? {
                        eligible: false,
                        reasons: [`Mission "${mDef.code}" is already assigned in this Environ.`],
                      }
                    : evaluateObservedMissionPrerequisites(view, catalog, {
                        environId: curEnvId,
                        missionCode: mDef.code,
                        role: prompt.role,
                        memberIds: remainingOpIds,
                        isCamp: false,
                        coAssignedCodesInEnviron: coAssignedCodesHere,
                        ...hostPrereqFlags,
                      });
                  if (!alreadyUsed && !evalOp.eligible && remainingOpIds.length > 0) {
                    for (const opId of remainingOpIds) {
                      const soloEval = evaluateObservedMissionPrerequisites(view, catalog, {
                        environId: curEnvId,
                        missionCode: mDef.code,
                        role: prompt.role,
                        memberIds: [opId],
                        isCamp: false,
                        coAssignedCodesInEnviron: coAssignedCodesHere,
                        ...hostPrereqFlags,
                      });
                      if (soloEval.eligible) {
                        evalOp = soloEval;
                        break;
                      }
                      if (remainingOpIds.length > 1) {
                        const reordered = [opId, ...remainingOpIds.filter((id) => id !== opId)];
                        const reorderedEval = evaluateObservedMissionPrerequisites(view, catalog, {
                          environId: curEnvId,
                          missionCode: mDef.code,
                          role: prompt.role,
                          memberIds: reordered,
                          isCamp: false,
                          coAssignedCodesInEnviron: coAssignedCodesHere,
                          ...hostPrereqFlags,
                        });
                        if (reorderedEval.eligible) {
                          evalOp = reorderedEval;
                          break;
                        }
                      }
                    }
                  }

                  options.push({
                    id: `mission_${mDef.code}`,
                    label: `${mDef.code} — ${mDef.name}`,
                    enabled: evalOp.eligible && remainingOpIds.length > 0,
                    data: {
                      _envId: curEnvId,
                      _code: mDef.code,
                      _isCamp: false,
                      _stage: "select_members",
                    },
                    ...(!evalOp.eligible || remainingOpIds.length === 0
                      ? {
                          disabledReason:
                            remainingOpIds.length === 0
                              ? "No unassigned operatives remain in this Environ."
                              : evalOp.reasons.join(" "),
                        }
                      : {}),
                  });

                  if (campRemainingHere && mDef.allowedForCamp) {
                    const evalCamp = alreadyUsed
                      ? {
                          eligible: false,
                          reasons: [`Mission "${mDef.code}" is already assigned in this Environ.`],
                        }
                      : evaluateObservedMissionPrerequisites(view, catalog, {
                          environId: curEnvId,
                          missionCode: mDef.code,
                          role: prompt.role,
                          memberIds: [],
                          isCamp: true,
                          coAssignedCodesInEnviron: coAssignedCodesHere,
                          ...hostPrereqFlags,
                        });
                    const campAssignment: MissionAssignmentDraft = {
                      environId: curEnvId,
                      missionCode: mDef.code,
                      memberIds: [],
                      isCamp: true,
                    };
                    options.push({
                      id: `camp_${mDef.code}`,
                      label: `${mDef.code} — ${mDef.name} (Insurgent Camp)`,
                      enabled: evalCamp.eligible,
                      data: {
                        assignments: [...existingAssignments, campAssignment],
                        _envId: curEnvId,
                        _stage: "confirm_or_add",
                      },
                      ...(!evalCamp.eligible ? { disabledReason: evalCamp.reasons.join(" ") } : {}),
                    });
                  }
                }

                return {
                  step: "select_mission",
                  canCommit: existingAssignments.length > 0 && validateMissionAssignDraft({ assignments: existingAssignments }) === null,
                  ...(existingAssignments.length === 0
                    ? { commitDisabledReason: "Select a mission or skip missions." }
                    : {}),
                  options,
                };
              }

              // Step 3: Select Members
              if (stage === "select_members") {
                const chosenCode = draft["_code"] as MissionCode;
                const memberCandidates: { readonly id: string; readonly label: string; readonly ids: readonly string[] }[] = [];
                if (remainingOpIds.length > 0) {
                  memberCandidates.push({
                    id: "all_remaining",
                    label:
                      remainingOpIds.length === 1
                        ? resolveOperativeName(catalog, remainingOpIds[0]!)
                        : `All Remaining (${remainingOpIds.map((id) => resolveOperativeName(catalog, id)).join(", ")})`,
                    ids: remainingOpIds,
                  });
                }
                if (remainingOpIds.length > 1) {
                  for (const opId of remainingOpIds) {
                    memberCandidates.push({
                      id: `solo_${opId}`,
                      label: `${resolveOperativeName(catalog, opId)} only`,
                      ids: [opId],
                    });
                  }
                }

                const options: DecisionOptionEntry[] = memberCandidates.map((cand) => {
                  let candIds = cand.ids;
                  let evalCand = evaluateObservedMissionPrerequisites(view, catalog, {
                    environId: curEnvId,
                    missionCode: chosenCode,
                    role: prompt.role,
                    memberIds: candIds,
                    isCamp: false,
                    coAssignedCodesInEnviron: coAssignedCodesHere,
                    ...hostPrereqFlags,
                  });
                  if (cand.id === "all_remaining" && !evalCand.eligible && remainingOpIds.length > 1) {
                    for (const leadId of remainingOpIds) {
                      if (leadId === remainingOpIds[0]) continue;
                      const reordered = [leadId, ...remainingOpIds.filter((id) => id !== leadId)];
                      const reorderedEval = evaluateObservedMissionPrerequisites(view, catalog, {
                        environId: curEnvId,
                        missionCode: chosenCode,
                        role: prompt.role,
                        memberIds: reordered,
                        isCamp: false,
                        coAssignedCodesInEnviron: coAssignedCodesHere,
                        ...hostPrereqFlags,
                      });
                      if (reorderedEval.eligible) {
                        candIds = reordered;
                        evalCand = reorderedEval;
                        break;
                      }
                    }
                  }
                  if (chosenCode === "A") {
                    return {
                      id: cand.id,
                      label: cand.label,
                      enabled: evalCand.eligible,
                      data: {
                        _envId: curEnvId,
                        _code: chosenCode,
                        _memberIds: candIds,
                        _stage: "select_target",
                      },
                      ...(!evalCand.eligible ? { disabledReason: evalCand.reasons.join(" ") } : {}),
                    };
                  }
                  const nextAsgn: MissionAssignmentDraft = {
                    environId: curEnvId,
                    missionCode: chosenCode,
                    memberIds: candIds,
                  };
                  return {
                    id: cand.id,
                    label: cand.label,
                    enabled: evalCand.eligible,
                    data: {
                      assignments: [...existingAssignments, nextAsgn],
                      _envId: curEnvId,
                      _stage: "confirm_or_add",
                    },
                    ...(!evalCand.eligible ? { disabledReason: evalCand.reasons.join(" ") } : {}),
                  };
                });

                return {
                  step: "select_members",
                  canCommit: false,
                  commitDisabledReason: "Select operative group members for this mission.",
                  options,
                };
              }

              // Step 4: Select Assassination Target (`A`)
              if (stage === "select_target") {
                const chosenCode = draft["_code"] as MissionCode;
                const chosenMembers = Array.isArray(draft["_memberIds"])
                  ? (draft["_memberIds"] as readonly string[])
                  : remainingOpIds;
                const envFound = findObservedEnviron(view, curEnvId);
                const enemyRole = oppositeRole(prompt.role);
                const detectedEnemies =
                  envFound?.environ.operatives.filter(
                    (o) =>
                      o.role === enemyRole &&
                      (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)),
                  ) ?? [];
                const options: DecisionOptionEntry[] = detectedEnemies.map((enemy) => {
                  const nextAsgn: MissionAssignmentDraft = {
                    environId: curEnvId,
                    missionCode: chosenCode,
                    memberIds: chosenMembers,
                    targetOperativeId: enemy.id,
                  };
                  return {
                    id: `target_${enemy.id}`,
                    label: `Target ${resolveOperativeName(catalog, enemy)}`,
                    enabled: true,
                    data: {
                      assignments: [...existingAssignments, nextAsgn],
                      _envId: curEnvId,
                      _stage: "confirm_or_add",
                    },
                  };
                });
                return {
                  step: "select_target",
                  canCommit: false,
                  commitDisabledReason: "Select a detected enemy operative target.",
                  options,
                };
              }

              // Step 5: Confirm or Add Another Mission Group
              const err = validateMissionAssignDraft({ assignments: existingAssignments });
              const options: DecisionOptionEntry[] = [
                {
                  id: "commit",
                  label: `Commit ${existingAssignments.length} Mission Assignment(s)`,
                  enabled: err === null,
                  data: { assignments: existingAssignments, _stage: "done" },
                },
              ];
              if (remainingOpIds.length > 0 || campRemainingHere) {
                options.push({
                  id: "add_another",
                  label: "Add Another Mission Group",
                  enabled: true,
                  data: {
                    assignments: existingAssignments,
                    _envId: curEnvId,
                    _stage: "select_mission",
                  },
                });
              }
              return {
                step: "confirm_or_add",
                canCommit: err === null,
                ...(err !== null ? { commitDisabledReason: err } : {}),
                options,
              };
            },
            (draft) => {
              if (validateMissionAssignDraft(draft) !== null) return null;
              const clean = cleanAssignment(draft);
              if (province && clean["pass"] !== true) {
                const assignments = normalize(clean);
                return assignments ? { kind: "missions.assign", payload: { assignments } } : null;
              }
              return { kind: "missions.assign", payload: clean };
            },
          );
        }

        case "reward.assign": {
          const eligibleOps = Array.isArray(ctx["eligibleOperativeIds"])
            ? (ctx["eligibleOperativeIds"] as readonly string[])
            : [];
          const options: DecisionOptionEntry[] = eligibleOps.map((opId) => ({
            id: opId,
            label: `Assign to ${resolveOperativeName(catalog, opId)}`,
            enabled: true,
            data: { recipientOperativeId: opId },
          }));
          return makeSimpleBuilder("reward.assign", "assign_reward", options, (draft) => {
            const recId = draft["recipientOperativeId"];
            if (typeof recId !== "string" || (eligibleOps.length > 0 && !eligibleOps.includes(recId))) {
              return "Select an eligible operative to receive the reward.";
            }
            return null;
          });
        }

        case "camp.sweep": {
          const { eligibleEnvs, options } = buildCampSweepOptions(view, ctx, catalog);
          return makeSimpleBuilder("camp.sweep", "reveal_units_for_camp_sweep", options, (draft) => {
            if (draft["pass"] === true) return null;
            if (Object.keys(draft).length === 0) return null;
            const eid = draft["environId"];
            if (typeof eid !== "string" || !eligibleEnvs.includes(eid)) {
              return "Select a valid environ with an insurgent camp or pass.";
            }
            return null;
          });
        }

        case "missions.chooseEnviron": {
          const eligibleEnvs = Array.isArray(ctx["eligibleEnvironIds"])
            ? (ctx["eligibleEnvironIds"] as readonly string[])
            : listAllEnvironOptions(view, catalog).map((o) => o.id);
          const options = listAllEnvironOptions(view, catalog).filter((o) => eligibleEnvs.includes(o.id));
          return makeSimpleBuilder("missions.chooseEnviron", "choose_mission_environ", options, (draft) => {
            const eid = draft["environId"];
            if (typeof eid !== "string" || !eligibleEnvs.includes(eid)) {
              return "Select an eligible mission environ.";
            }
            return null;
          });
        }

        // R2-P3: Reject unknown missions.bonusOrder group ID cleanly as INVALID_ACTION!
        case "missions.bonusOrder": {
          const groupIds = Array.isArray(ctx["groupIds"])
            ? (ctx["groupIds"] as readonly string[])
            : [];
          return makeSimpleBuilder(
            "missions.bonusOrder",
            "order_bonus_draws",
            groupIds.length > 0
              ? [
                  {
                    id: "default_order",
                    label: `Resolve in order (${groupIds.join(", ")})`,
                    enabled: true,
                    data: { groupIds },
                  },
                  ...groupIds.map((id) => ({
                    id,
                    label: `Start with ${id}`,
                    enabled: true,
                    data: { groupIds: [id, ...groupIds.filter((x) => x !== id)] },
                  })),
                ]
              : [],
            (draft) => {
              const submitted = draft["groupIds"];
              if (province && (!onlyKeys(draft, "groupIds") || !Array.isArray(submitted) ||
                  submitted.length !== groupIds.length || new Set(submitted).size !== groupIds.length))
                return "Order every group exactly once.";
              if (submitted === undefined) return null;
              if (!Array.isArray(submitted)) return "groupIds must be an array.";
              for (const gid of submitted) {
                if (typeof gid !== "string" || !groupIds.includes(gid)) {
                  return `Unknown mission group ID "${String(gid)}" in bonusOrder.`;
                }
              }
              return null;
            },
          );
        }

        case "missions.chooseTarget": {
          const eligibleTargets = Array.isArray(ctx["eligibleTargetIds"])
            ? (ctx["eligibleTargetIds"] as readonly string[])
            : [];
          if (province && (ctx["targetKind"] === "domino_targets" || ctx["targetKind"] === "sovereign_assassination")) {
            const choices: Record<string, unknown>[] = [];
            if (ctx["targetKind"] === "sovereign_assassination") {
              for (const targetId of eligibleTargets) choices.push({ targetId });
            } else {
              if (ctx["canPass"] === true) choices.push({ pass: true });
              const system = catalog.systems.find(s => s.planets.some(p => p.id === ctx["sourcePlanetId"]));
              if (Number(ctx["systemTargetsRemaining"]) > 0) for (const targetId of eligibleTargets)
                if (!system || system.planets.some(p => p.id === targetId)) choices.push({ targetId, quotaSource: "system" });
              const pops = ctx["homeworldSubstitutionEligiblePopIds"];
              for (const [populationId, quota] of Object.entries(ctx["colonyQuotasByPopulation"] ?? {})) {
                if (quota !== "all" && !(Number(quota) > 0)) continue;
                const homes = catalog.populationHomeworlds?.[populationId] ?? [];
                for (const targetId of eligibleTargets) {
                  const planet = catalog.systems.flatMap(s => s.planets).find(p => p.id === targetId);
                  if (!homes.includes(targetId) && planet?.starFaringPopulations?.includes(populationId))
                    choices.push({ targetId, quotaSource: { populationId } });
                }
                if (Array.isArray(pops) && pops.includes(populationId) && (quota === "all" || Number(quota) >= 2))
                  for (const homeworldPlanetId of homes) choices.push({ homeworldSubstitution: { populationId, homeworldPlanetId } });
              }
            }
            return makeSimpleBuilder(prompt.kind, "choose_mission_target", choices.map((data, i) =>
              ({ id: String(i), label: String(data["targetId"] ?? (data["pass"] ? "Pass" : "Homeworld")), enabled: true, data })),
              d => choices.some(c => canonicalJson(c) === canonicalJson(d)) ? null : "Invalid mission target.");
          }
          const required = province && Array.isArray(ctx["subvertOptions"]) ? undefined : ctx["requiredCount"];
          if (typeof required === "number" || Array.isArray(ctx["subvertOptions"])) {
            const targetKind = ctx["targetKind"];
            const field = typeof required === "number" && targetKind !== "unit" ? "operativeIds" : "unitIds";
            const groups = typeof required === "number"
              ? [{ count: required, unitIds: eligibleTargets }]
              : ctx["subvertOptions"] as readonly { count: number; unitIds: readonly string[] }[];
            // A complete subset identifies its option by membership and count.
            const describe = (draft: Readonly<Record<string, unknown>>): DecisionOptions => {
              // Preserve single-target actions recorded before counted casualty prompts.
              if (province && typeof required === "number" && (!Number.isSafeInteger(required) || required < 1 || required > 250))
                return { step: field, options: [], canCommit: false };
              if (required === 1 && (!province || onlyKeys(draft, "targetId")) && typeof draft["targetId"] === "string" &&
                  Object.keys(draft).every((key) => key === "targetId" ||
                    (key === "choose_mission_target" && draft[key] === draft["targetId"]))) {
                return { step: field, options: [], canCommit: eligibleTargets.includes(draft["targetId"]) };
              }
              const raw = draft[field];
              const ids: readonly string[] = Array.isArray(raw) ? Array.from(raw) : [];
              const valid = (!province || raw === undefined || Array.isArray(raw)) && Object.keys(draft).every((key) => key === field) &&
                new Set(ids).size === ids.length && ids.every((id) => eligibleTargets.includes(id));
              const matching = valid ? groups.filter((group) =>
                ids.length <= group.count && ids.every((id) => group.unitIds.includes(id)),
              ) : [];
              const canCommit = matching.some((group) => ids.length === group.count);
              const options: DecisionOptionEntry[] = [];
              for (const id of eligibleTargets) {
                if (ids.includes(id)) continue;
                const counts = matching.filter((g) => ids.length < g.count && g.unitIds.includes(id))
                  .map((g) => g.count);
                if (counts.length === 0) continue;
                const operativeVerb =
                  targetKind === "wound_operative" || ctx["targetEffect"] === "wound"
                    ? "Wound"
                    : targetKind === "operative" || targetKind === "kill_operatives"
                      ? "Eliminate"
                      : "Free";
                const target = field === "operativeIds"
                  ? `${operativeVerb} ${resolveCharacterDefById(catalog, findObservedOperative(view, id)?.op.characterDefId ?? id)?.name ?? id}`
                  : `Remove ${resolveUnitLabel(catalog, view, id)}`;
                options.push({
                  id,
                  label: `${target} (${ids.length + 1} of ${counts.join(" or ")})`,
                  enabled: true,
                  data: { [field]: [...ids, id] },
                });
              }
              return {
                step: field, options, canCommit,
                ...(!canCommit ? { commitDisabledReason: "Select a complete group of eligible targets." } : {}),
              };
            };
            return makeComposedBuilder("missions.chooseTarget", describe, (draft) =>
              describe(draft).canCommit ? { kind: "missions.chooseTarget", payload: { ...draft } } : null,
            );
          }
          const options: DecisionOptionEntry[] = eligibleTargets.map((tid) => {
            const opName = resolveCharacterDefById(catalog, findObservedOperative(view, tid)?.op.characterDefId ?? tid)?.name;
            const label =
              opName !== undefined ? `Target ${opName}` : `Target ${resolveUnitLabel(catalog, view, tid)}`;
            return {
              id: tid,
              label,
              enabled: true,
              data: { targetId: tid },
            };
          });
          return makeSimpleBuilder("missions.chooseTarget", "choose_mission_target", options, (draft) => {
            const tid = draft["targetId"];
            if (typeof tid === "string") {
              if (eligibleTargets.length > 0 && !eligibleTargets.includes(tid)) {
                return `Target "${tid}" is not eligible.`;
              }
              return null;
            }
            if (Array.isArray(draft["unitIds"]) && draft["unitIds"].length > 0) {
              for (const id of draft["unitIds"]) {
                if (typeof id !== "string" || (eligibleTargets.length > 0 && !eligibleTargets.includes(id))) {
                  return `Unit target "${String(id)}" is not eligible.`;
                }
              }
              return null;
            }
            if (eligibleTargets.length === 0) return null;
            return "Select an eligible target.";
          });
        }

        // R2-P1-2: Composed builder for rebellion.purchase that strictly validates unitTemplateIds & rejects inflated availableFp!
        case "rebellion.purchase": {
          const surge = province && view.planets?.some(p => p.popularSurgeEnvironId === ctx["environId"]);
          const { envId, envType, availableFp, options, legalTpls } = buildRebellionPurchaseOptions(catalog,
            surge ? { ...ctx, resourceStarred: true } : ctx);
          return makeSimpleBuilder("rebellion.purchase", "purchase_rebellion_units", options, (draft) => {
            if (province) {
              const keys = draft["unitTemplateIds"];
              if (!onlyKeys(draft, "environId", "unitTemplateIds") || draft["environId"] !== envId ||
                  !Array.isArray(keys) || keys.length > 250) return "Invalid local purchase.";
              const economy = provinceObservation(view).economy;
              const pool = economy?.unitPoolRemaining ?? economy?.poolRemainingByTemplate;
              const counts = new Map<string, number>();
              let remaining = availableFp;
              for (const key of keys) {
                const t = legalTpls.find(u => u.id === key);
                if (!t) return "Unit is unavailable for local recruitment.";
                const count = (counts.get(key) ?? 0) + 1;
                const available = pool ? pool[key] ?? 0 : resolveEffectiveProvincePoolLimit(catalog, "insurgent", key) ?? 0;
                if (count > available || t.forcePointCost > remaining) return "Local purchase exceeds available resources.";
                counts.set(key, count);
                remaining -= t.forcePointCost;
              }
              return null;
            }
            if (typeof draft["availableFp"] === "number" && draft["availableFp"] > availableFp) {
              return `Supplied availableFp (${draft["availableFp"]}) exceeds authorized ${availableFp}.`;
            }
            const tpls = draft["unitTemplateIds"];
            if (tpls === undefined) {
              return Object.keys(draft).length === 0 ? "Select rebellion units to purchase." : null;
            }
            if (!Array.isArray(tpls)) return "unitTemplateIds must be an array.";
            let spent = 0;
            for (const tplId of tpls) {
              if (typeof tplId !== "string") return "Invalid unit template ID.";
              const tpl = catalog.units.find((u) => u.id === tplId);
              if (
                tpl === undefined ||
                tpl.role !== "insurgent" ||
                (tpl.environAffinity !== undefined && envType !== null && tpl.environAffinity !== envType)
              ) {
                return `Unit template "${tplId}" is not legal in environ "${envId}".`;
              }
              spent += tpl.forcePointCost;
            }
            if (spent > availableFp) {
              return `Total cost (${spent} FP) exceeds authorized ${availableFp} FP.`;
            }
            return null;
          });
        }
        default: {
          return makeSimpleBuilder(
            prompt.kind,
            "unsupported_tier_decision",
            [
              {
                id: "unsupported",
                label: `Unsupported in Star System intent kernel: ${prompt.kind}`,
                enabled: false,
                disabledReason: `Decision "${prompt.kind}" must be resolved by its Tier 2/3 rules handler.`,
                data: {},
              },
            ],
            () => `Decision "${prompt.kind}" is not supported by the Star System intent kernel.`,
          );
        }
      }
    },

    validateIntent(
      view: ObservedState,
      prompt: VisiblePrompt,
      action: GameAction,
      catalog: PublicCatalog,
    ): IntentValidation {
      if (prompt.role !== view.viewerRole) {
        return { valid: false, reason: "Prompt does not belong to the viewing role." };
      }
      if (catalog.ruleset.tier === "province") {
        if (!onlyKeys(action, "kind", "payload") || !action.payload || typeof action.payload !== "object" ||
            Array.isArray(action.payload) || Object.keys(action.payload).some(k => k.startsWith("_")))
          return { valid: false, reason: "Invalid action fields." };
        if (action.kind !== prompt.kind && Array.isArray(prompt.context["availableKinds"]) &&
            prompt.context["availableKinds"].includes(action.kind)) prompt = { ...prompt, kind: action.kind };
      }
      if (action.kind !== prompt.kind) {
        return {
          valid: false,
          reason: `Action kind "${action.kind}" does not match prompt kind "${prompt.kind}".`,
        };
      }
      const legal = this.legalFor(view, prompt, catalog);
      if (legal.mode === "enumerated") {
        if (legal.actions.length === 0) {
          return { valid: false, reason: "No legal actions available for this prompt." };
        }
        // R2-P1-1: Verify enumerated actions by canonical equality against the legal list!
        const submittedCanonical = canonicalJson(action);
        const matches = legal.actions.some((cand) => canonicalJson(cand) === submittedCanonical);
        if (!matches) {
          return {
            valid: false,
            reason: `Action payload for "${action.kind}" is not in the legal enumerated actions.`,
          };
        }
        return { valid: true };
      }
      const desc = legal.builder.describe(action.payload);
      if (!desc.canCommit) {
        return {
          valid: false,
          reason: desc.commitDisabledReason ?? "Draft action is not valid for this prompt.",
        };
      }
      return { valid: true };
    },
  };
}

export * from "./types.js";
