import type {
  DecisionKind,
  GameAction,
  ObservedState,
  PublicCatalog,
  VisiblePrompt,
} from "../../core/client.js";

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

function listAllEnvironOptions(view: ObservedState): DecisionOptionEntry[] {
  const entries: DecisionOptionEntry[] = [];
  for (const p of view.planets ?? []) {
    for (const e of p.environs) {
      entries.push({
        id: e.id,
        label: `${p.id} / ${e.id}`,
        enabled: true,
        data: { planetId: p.id, environId: e.id },
      });
    }
  }
  return entries;
}

function findObservedEnviron(
  view: ObservedState,
  environId: string,
): { readonly planet: ObservedPlanet; readonly environ: ObservedEnviron } | null {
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

/**
 * Collects viewer-owned possessions on active operatives in `environId` (or planetId)
 * that have at least one mode matching `allowedTriggers`.
 */
function listEligibleViewerItems(
  view: ObservedState,
  catalog: PublicCatalog,
  role: string,
  allowedTriggers: readonly string[],
  scope: {
    readonly environId?: string | null;
    readonly planetId?: string | null;
    readonly eventTags?: readonly string[];
    readonly missionCode?: string | null;
    readonly currentPhase?: "movement" | "search" | "mission";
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
  const resolvedPhase: "movement" | "search" | "mission" =
    scope.currentPhase ??
    (view.phase === "mission"
      ? "mission"
      : view.phase === "search"
        ? "search"
        : "movement");

  for (const p of view.planets ?? []) {
    if (scope.planetId !== undefined && scope.planetId !== null && p.id !== scope.planetId) {
      continue;
    }
    const hasDetectedEnemyOnPlanet = p.environs.some((env) =>
      env.operatives.some(
        (o) =>
          o.role !== role &&
          (o.lane === "military_stack" || (o.lane === "mission_stack" && o.detected)),
      ),
    );
    for (const e of p.environs) {
      if (scope.environId !== undefined && scope.environId !== null && e.id !== scope.environId) {
        continue;
      }
      for (const op of e.operatives) {
        if (
          op.role !== role ||
          op.disabledThisPhase ||
          (op.lane !== "mission_stack" && op.lane !== "military_stack") ||
          op.ownedPossessionIds === null
        ) {
          continue;
        }
        for (const posId of op.ownedPossessionIds) {
          const def = catalog.possessions.find((d) => d.id === posId);
          if (def === undefined) continue;
          for (const mode of def.modes) {
            if (!allowedTriggers.includes(mode.trigger)) continue;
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

/**
 * Unified IntentKernel covering all 39 Star System DecisionKinds (v5 §5.3).
 * Zero hotseat constructs (`PublicState`, `PublicClient`, privacy curtains).
 * Browser-safe: depends only on `ObservedState`, `VisiblePrompt`, and `PublicCatalog`.
 */
export function createIntentKernel(): IntentKernel {
  return {
    legalFor(view: ObservedState, prompt: VisiblePrompt, catalog: PublicCatalog): LegalActionSet {
      const ctx = prompt.context;

      switch (prompt.kind) {
        // --- Enumerated compact choices ---
        case "base.detect":
          return {
            mode: "enumerated",
            actions: [
              { kind: "base.detect", payload: { conduct: true } },
              ...(catalog.ruleset.corrections.detectionDeclineMode ===
              "optional_decline_clears_on_departure"
                ? [{ kind: "base.detect" as const, payload: { conduct: false } }]
                : []),
            ],
          };

        case "base.fire":
          return {
            mode: "enumerated",
            actions: [
              { kind: "base.fire", payload: { fire: true } },
              { kind: "base.fire", payload: { fire: false } },
            ],
          };

        case "combat.declare":
          return {
            mode: "enumerated",
            actions: [
              { kind: "combat.declare", payload: { attack: true } },
              { kind: "combat.declare", payload: { attack: false } },
            ],
          };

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
          const actions: GameAction[] = [{ kind: "combat.nameLeader", payload: { leaderId: null } }];
          if (envId !== null) {
            for (const p of view.planets ?? []) {
              const e = p.environs.find((x) => x.id === envId);
              if (e === undefined) continue;
              for (const op of e.operatives) {
                if (op.role === prompt.role && !op.disabledThisPhase) {
                  const c = catalog.characters.find((x) => x.id === op.id);
                  if (c !== undefined && c.leadership >= 1) {
                    actions.push({ kind: "combat.nameLeader", payload: { leaderId: op.id } });
                  }
                }
              }
            }
          }
          return { mode: "enumerated", actions };
        }

        case "opcombat.engage": {
          const passAllowed = ctx["passAllowed"] === true;
          const allowedModes = Array.isArray(ctx["allowedModes"])
            ? (ctx["allowedModes"] as readonly string[])
            : ["hand_to_hand", "firefight"];
          const actions: GameAction[] = [];
          if (passAllowed) {
            actions.push({ kind: "opcombat.engage", payload: { pass: true } });
          }
          for (const mode of allowedModes) {
            actions.push({ kind: "opcombat.engage", payload: { mode, objective: "kill" } });
            actions.push({ kind: "opcombat.engage", payload: { mode, objective: "capture" } });
          }
          return { mode: "enumerated", actions };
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
          const envIds = Array.isArray(ctx["eligibleCombatEnvironIds"])
            ? (ctx["eligibleCombatEnvironIds"] as readonly string[])
            : [];
          return {
            mode: "enumerated",
            actions: [
              { kind: "rebellion.attack", payload: { pass: true } },
              ...envIds.map((environId) => ({
                kind: "rebellion.attack" as const,
                payload: { environId, pass: false },
              })),
            ],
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
          const allEnvOpts = listAllEnvironOptions(view);
          const controlledPlanets = new Set(
            (view.planets ?? [])
              .filter((p) => p.actualController === prompt.role)
              .map((p) => p.id),
          );
          return makeSimpleBuilder(
            "setup.placeForces",
            "place_starting_forces",
            allEnvOpts,
            (draft) => {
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
                for (const p of unitPlacements) {
                  if (
                    typeof p !== "object" ||
                    p === null ||
                    typeof (p as Record<string, unknown>)["unitId"] !== "string" ||
                    typeof (p as Record<string, unknown>)["environId"] !== "string"
                  ) {
                    return "Invalid unit placement entry.";
                  }
                  const eid = (p as Record<string, unknown>)["environId"] as string;
                  const found = findObservedEnviron(view, eid);
                  if (found === null) return `Unknown placement environ "${eid}".`;
                  if (controlledPlanets.size > 0 && !controlledPlanets.has(found.planet.id)) {
                    return `Cannot place starting forces on uncontrolled planet "${found.planet.id}".`;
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
            : [];
          const options: DecisionOptionEntry[] = [
            { id: "keep_defaults", label: "Keep Starting Possession Assignments", enabled: true, data: { assignments: {} } },
          ];
          return makeSimpleBuilder("setup.assignPossessions", "assign_possessions", options, (draft) => {
            const assignments = draft["assignments"];
            if (assignments !== undefined) {
              if (typeof assignments !== "object" || assignments === null || Array.isArray(assignments)) {
                return "assignments must be a map of possessionId -> operativeId.";
              }
              if (opIds.length > 0) {
                for (const targetOpId of Object.values(assignments as Record<string, unknown>)) {
                  if (typeof targetOpId !== "string" || !opIds.includes(targetOpId)) {
                    return `Invalid possession recipient "${String(targetOpId)}".`;
                  }
                }
              }
            }
            return null;
          });
        }

        case "turn.heal": {
          const options: DecisionOptionEntry[] = [
            { id: "pass", label: "Skip Active Healing", enabled: true, data: { pass: true } },
          ];
          const validMedicIds = new Set<string>();
          const validMedikitIds = new Set<string>();
          for (const p of view.planets ?? []) {
            for (const e of p.environs) {
              for (const op of e.operatives) {
                if (op.role !== prompt.role || (op.lane !== "mission_stack" && op.lane !== "military_stack")) {
                  continue;
                }
                const hasWoundedInStack = e.operatives.some(
                  (o) => o.role === prompt.role && o.lane === op.lane && o.wounds > 0,
                );
                if (!hasWoundedInStack) continue;
                const charDef = catalog.characters.find((c) => c.id === op.id);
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
          }
          return makeSimpleBuilder("turn.heal", "select_healer", options, (draft) => {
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

        case "ops.begin_movement":
          return makeSimpleBuilder(
            "ops.begin_movement",
            "begin_movement_composite",
            listAllEnvironOptions(view),
            (draft) => {
              const repairBaseId = draft["repairBaseId"];
              if (repairBaseId !== undefined && repairBaseId !== null) {
                if (typeof repairBaseId !== "string") return "repairBaseId must be a planetId or null.";
                const planet = (view.planets ?? []).find((p) => p.id === repairBaseId);
                if (planet === undefined) return `Unknown planet "${repairBaseId}".`;
                if (planet.pdbStatus !== "down") return `Defense base on "${repairBaseId}" is not down.`;
                const isOdd = view.turn % 2 === 1;
                if (prompt.role === "insurgent" && !isOdd) {
                  return "Insurgent may only repair defense bases on odd turns.";
                }
                if (prompt.role === "hegemony" && isOdd) {
                  return "Hegemony may only repair defense bases on even turns.";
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
                  if (lvl < 0 || lvl >= planet.pdbLevel) {
                    return `Invalid voluntary reduction level ${lvl} for base level ${planet.pdbLevel}.`;
                  }
                }
              }
              return null;
            },
          );

        case "ops.prisoners":
          return makeSimpleBuilder(
            "ops.prisoners",
            "reassign_prisoners",
            [{ id: "done", label: "Confirm Prisoner Guards", enabled: true, data: { assignments: [] } }],
            (draft) => {
              const assignments = draft["assignments"];
              if (assignments === undefined) return null;
              if (!Array.isArray(assignments)) return "assignments must be an array.";
              for (const a of assignments) {
                const rec = a as Record<string, unknown>;
                const prisonerId = typeof rec?.["prisonerId"] === "string" ? rec["prisonerId"] : null;
                const guardId = typeof rec?.["guardId"] === "string" ? rec["guardId"] : null;
                if (prisonerId === null || guardId === null) return "Invalid prisoner assignment.";
                const found = findObservedOperative(view, prisonerId);
                if (found === null || found.op.lane !== "prisoner" || found.op.role === prompt.role) {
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
            },
          );

        case "ops.move": {
          const allEnvOpts = listAllEnvironOptions(view);
          const hasInTransit = (view.planets ?? []).length > 0 && view.turn === 1;
          const movedEntityIds = new Set<string>(
            Array.isArray(ctx["movedEntityIds"]) ? (ctx["movedEntityIds"] as readonly string[]) : [],
          );
          const feasibleDestIds = new Set<string>();

          // Determine destinations that actually have a feasible unmoved same-planet mover
          for (const p of view.planets ?? []) {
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
              const hasSamePlanetMover = p.environs.some((orig) => {
                if (orig.id === dest.id) return false;
                // R2-P2-10: Only unmoved mobile units can move!
                const hasUnit =
                  destUnitCount < destSize &&
                  orig.military.some(
                    (m) =>
                      m.kind === "revealed_unit" &&
                      m.role === prompt.role &&
                      m.mobile &&
                      !movedEntityIds.has(m.unitId),
                  );
                const hasOp = orig.operatives.some(
                  (o) =>
                    o.role === prompt.role &&
                    o.lane === "mission_stack" &&
                    !o.disabledThisPhase &&
                    !movedEntityIds.has(o.id),
                );
                return hasUnit || hasOp;
              });
              if (hasSamePlanetMover || hasInTransit) {
                feasibleDestIds.add(dest.id);
              }
            }
          }

          const interPlanetTransportOpts: DecisionOptionEntry[] = [];
          for (const origPlanet of view.planets ?? []) {
            for (const orig of origPlanet.environs) {
              for (const op of orig.operatives) {
                if (
                  op.role !== prompt.role ||
                  op.lane !== "mission_stack" ||
                  op.transportId === null ||
                  op.disabledThisPhase ||
                  op.actedThisTurn ||
                  movedEntityIds.has(op.id)
                ) {
                  continue;
                }
                const charDef = catalog.characters.find((c) => c.id === op.id);
                if (charDef === undefined || charDef.navigation < 1) {
                  continue;
                }
                const trDef = catalog.transports.find((t) => t.id === op.transportId);
                const maxPassengers = trDef?.passengers ?? 4;
                const coLocatedPassengers = orig.operatives
                  .filter(
                    (other) =>
                      other.id !== op.id &&
                      other.role === prompt.role &&
                      other.lane === "mission_stack" &&
                      !other.disabledThisPhase &&
                      !other.actedThisTurn &&
                      !movedEntityIds.has(other.id) &&
                      other.transportId === null,
                  )
                  .slice(0, Math.max(0, maxPassengers - 1))
                  .map((other) => other.id);
                const fullParty = [op.id, ...coLocatedPassengers];
                for (const destPlanet of view.planets ?? []) {
                  if (destPlanet.id === origPlanet.id) continue;
                  for (const dest of destPlanet.environs) {
                    interPlanetTransportOpts.push({
                      id: `transport_${op.id}_to_${dest.id}`,
                      label: `Fly ${op.id} (${fullParty.length} ops) to ${destPlanet.id} / ${dest.id}`,
                      enabled: true,
                      data: {
                        planetId: destPlanet.id,
                        environId: dest.id,
                        originEnvironId: orig.id,
                        destinationEnvironId: dest.id,
                        transportId: op.transportId,
                        pilotId: op.id,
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
            [
              { id: "end_movement", label: "End Movement", enabled: true, data: { done: true } },
              ...allEnvOpts
                .filter((opt) => feasibleDestIds.has(opt.id))
                .map((opt) => ({
                  ...opt,
                  data: { ...(opt.data ?? {}), destinationEnvironId: opt.id },
                })),
              ...interPlanetTransportOpts,
            ],
            (draft) => {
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
                  }
                }
              }

              // R2-P1-1 & R2-P2-10: Validate explicit escort units (ownership, origin, mobile flag)
              if (escortUnitIds.length > 0) {
                for (const uId of escortUnitIds) {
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

              // If transport mode, verify pilot navigation >= 1 and ownership
              if (mode === "transport") {
                const trId = typeof draft["transportId"] === "string" ? draft["transportId"] : null;
                if (trId === null) return "transportId is required for transport movement.";
                const pilotId =
                  typeof draft["pilotId"] === "string" ? draft["pilotId"] : passengerIds[0] ?? null;
                if (pilotId !== null) {
                  const charDef = catalog.characters.find((c) => c.id === pilotId);
                  if (charDef !== undefined && charDef.navigation < 1) {
                    return `Pilot "${pilotId}" requires navigation >= 1.`;
                  }
                }
              }

              return null;
            },
          );
        }

        case "ops.reorganize": {
          const eligibleEnvs = Array.isArray(ctx["eligibleEnvironIds"])
            ? (ctx["eligibleEnvironIds"] as readonly string[])
            : listAllEnvironOptions(view).map((o) => o.id);
          return makeSimpleBuilder(
            "ops.reorganize",
            "reorganize_stacks",
            [
              { id: "keep_stacks", label: "Keep Current Stacks", enabled: true, data: {} },
              ...listAllEnvironOptions(view).filter((o) => eligibleEnvs.includes(o.id)),
            ],
            (draft) => {
              const envId = typeof draft["environId"] === "string" ? draft["environId"] : null;
              if (envId !== null && findObservedEnviron(view, envId) === null) {
                return `Unknown environ "${envId}".`;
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
                if (envId !== null && found.environ.id !== envId) {
                  return `Operative "${id}" is not in environ "${envId}".`;
                }
              }
              return null;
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
          const contextKind =
            typeof ctx["context"] === "string"
              ? ctx["context"]
              : prompt.kind === "stack.overflow"
                ? "stack_overflow"
                : prompt.kind === "loss.allocateTransit"
                  ? "defense_fire"
                  : "military_combat";

          if (eligibleUnitIds.length > 0 && maxFeasible > 0) {
            const weights = new Map<string, number>();
            for (const uid of eligibleUnitIds) {
              weights.set(uid, findUnitLossWeight(view, catalog, uid, contextKind));
            }
            const subsets = enumerateLossSubsets(eligibleUnitIds, weights, maxFeasible);
            if (subsets.length > 0) {
              return {
                mode: "enumerated",
                actions: subsets.map((unitIds) => ({
                  kind: prompt.kind,
                  payload: { unitIds },
                })),
              };
            }
          }

          return makeSimpleBuilder(
            prompt.kind,
            "allocate_unit_losses",
            [{ id: "none", label: "Allocate 0 Losses", enabled: maxFeasible === 0, data: { unitIds: [] } }],
            (draft) => {
              const selected = draft["unitIds"];
              if (selected !== undefined && !Array.isArray(selected)) {
                return "unitIds must be an array of unit IDs.";
              }
              if (ceiling < 0) return "Invalid loss ceiling.";
              if (Array.isArray(selected) && eligibleUnitIds.length > 0) {
                for (const id of selected) {
                  if (typeof id !== "string" || !eligibleUnitIds.includes(id)) {
                    return `Unit "${String(id)}" is not eligible for loss allocation.`;
                  }
                }
              }
              return null;
            },
          );
        }

        case "reaction.move": {
          const remainingDestinations = Array.isArray(ctx["eligibleDestinationIds"])
            ? (ctx["eligibleDestinationIds"] as readonly string[])
            : Array.isArray(ctx["remainingDestinations"])
              ? (ctx["remainingDestinations"] as readonly string[])
              : [];
          const usedMoverIds = new Set<string>(
            Array.isArray(ctx["usedMoverIds"]) ? (ctx["usedMoverIds"] as readonly string[]) : [],
          );
          const actions: GameAction[] = [{ kind: "reaction.move", payload: { pass: true } }];

          for (const destId of remainingDestinations) {
            const destFound = findObservedEnviron(view, destId);
            if (destFound === null) continue;
            const destDef = getEnvironDef(catalog, destId);
            const destSize = destDef?.size ?? 1;
            const destUnitCount = destFound.environ.military.reduce(
              (sum, m) =>
                m.role === prompt.role ? sum + (m.kind === "revealed_unit" ? 1 : m.count) : sum,
              0,
            );

            for (const env of destFound.planet.environs) {
              if (env.id === destId) continue;
              if (destUnitCount < destSize) {
                for (const m of env.military) {
                  // R2-P2-10: Only mobile units may react!
                  if (
                    m.kind === "revealed_unit" &&
                    m.role === prompt.role &&
                    m.mobile &&
                    !usedMoverIds.has(m.unitId)
                  ) {
                    actions.push({
                      kind: "reaction.move",
                      payload: { destinationEnvironId: destId, unitId: m.unitId },
                    });
                    if (actions.length >= 24) break;
                  }
                }
              }
              if (actions.length >= 24) break;
            }
            if (actions.length >= 24) break;
          }
          return { mode: "enumerated", actions };
        }

        // R3-P1-1: Search builder exposes clean Pass / Military (+ eligible leaderId) / Operative (excl. consumedSearcherIds)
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
          const searcherOpIds: string[] = [];
          const eligibleLeaderIds: string[] = [];
          if (envId !== null) {
            const found = findObservedEnviron(view, envId);
            if (found !== null) {
              for (const op of found.environ.operatives) {
                if (
                  op.role === prompt.role &&
                  (op.lane === "mission_stack" || op.lane === "military_stack") &&
                  !op.disabledThisPhase &&
                  !consumed.has(op.id)
                ) {
                  searcherOpIds.push(op.id);
                  const charDef = catalog.characters.find((c) => c.id === op.id);
                  if (charDef !== undefined && charDef.leadership >= 1) {
                    eligibleLeaderIds.push(op.id);
                  }
                }
              }
            }
          }
          const options: DecisionOptionEntry[] = [
            { id: "pass", label: "Pass Search", enabled: true, data: { pass: true } },
            {
              id: "military",
              label: "Military Search (commits all units)",
              enabled: remaining.includes("military"),
              data: { searchType: "military", leaderId: eligibleLeaderIds[0] ?? null },
              ...(!remaining.includes("military")
                ? { disabledReason: "Military search already conducted in this Environ." }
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
            if (draft["pass"] === true) return null;
            const st = draft["searchType"];
            if (typeof st !== "string" || !remaining.includes(st)) {
              return "Select an available search type or pass.";
            }
            if (st === "operative") {
              const sIds = Array.isArray(draft["searcherIds"])
                ? (draft["searcherIds"] as readonly string[])
                : [];
              for (const id of sIds) {
                if (consumed.has(id)) {
                  return `Operative "${id}" was already used in a previous search in this Environ.`;
                }
              }
            }
            if (st === "military") {
              const leaderId = draft["leaderId"];
              if (leaderId !== undefined && leaderId !== null) {
                if (typeof leaderId !== "string" || consumed.has(leaderId)) {
                  return `Leader "${String(leaderId)}" is not eligible for Military Search.`;
                }
              }
            }
            return null;
          });
        }

        // R3-P1-1: search.respond exposes eligible declaredItemIds for the hiding role!
        case "search.respond": {
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const eligibleItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_search_attempt", "passive"],
            { environId: envId },
          );
          const uniqueItemIds = [...new Set(eligibleItems.map((i) => i.possessionId))];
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
            const items = draft["declaredItemIds"];
            if (items === undefined) return null;
            if (!Array.isArray(items)) return "declaredItemIds must be an array.";
            for (const id of items) {
              if (typeof id !== "string" || !uniqueItemIds.includes(id)) {
                return `Item "${String(id)}" is not an eligible search possession in this Environ.`;
              }
            }
            return null;
          });
        }

        case "opcombat.posture": {
          const breakPolicy =
            typeof ctx["breakOffPolicy"] === "string" ? ctx["breakOffPolicy"] : "normal";
          const round = typeof ctx["round"] === "number" ? ctx["round"] : 1;
          const defenderIds = Array.isArray(ctx["defenderIds"])
            ? (ctx["defenderIds"] as readonly string[])
            : [];
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const breakAllowed =
            breakPolicy === "never" ? false : breakPolicy === "not_first_round" ? round > 1 : true;
          const eligibleCombatItems = listEligibleViewerItems(
            view,
            catalog,
            prompt.role,
            ["on_character_combat", "passive"],
            { environId: envId },
          );
          const validItemIds = new Set(eligibleCombatItems.map((i) => i.possessionId));

          const options: DecisionOptionEntry[] = [
            { id: "none", label: "Stand & Fight", enabled: true, data: { breakOff: "none" } },
            {
              id: "inactive_only",
              label: "Break Off Inactive Only",
              enabled: breakAllowed,
              data: { breakOff: "inactive_only" },
              ...(!breakAllowed ? { disabledReason: "Break-off is prohibited this round." } : {}),
            },
            {
              id: "all",
              label: "Break Off All (Active + Inactive)",
              enabled: breakAllowed,
              data: { breakOff: "all" },
              ...(!breakAllowed ? { disabledReason: "Break-off is prohibited this round." } : {}),
            },
          ];
          return makeSimpleBuilder("opcombat.posture", "set_combat_posture", options, (draft) => {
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
            if (draft["declaredItemIds"] !== undefined) {
              if (!Array.isArray(draft["declaredItemIds"])) {
                return "declaredItemIds must be an array.";
              }
              for (const id of draft["declaredItemIds"]) {
                if (typeof id !== "string" || !validItemIds.has(id)) {
                  return `Item "${String(id)}" is not an eligible combat possession.`;
                }
              }
            }
            return null;
          });
        }

        // R2-P1-9: Wire opcombat.allocateWounds builder with real sum validation
        case "opcombat.allocateWounds": {
          const targets = Array.isArray(ctx["targetOperativeIds"])
            ? (ctx["targetOperativeIds"] as readonly string[])
            : [];
          const requiredWounds = typeof ctx["requiredWounds"] === "number" ? ctx["requiredWounds"] : 0;
          const options: DecisionOptionEntry[] = [];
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
                label: `Assign all ${requiredWounds} wound(s) to ${tid}`,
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

          const eligibleItems = listEligibleViewerItems(view, catalog, prompt.role, allowedTriggers, {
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

          return makeSimpleBuilder("item.respond", "respond_with_item", options, (draft) => {
            if (draft["pass"] === true) return null;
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

        case "missions.rearrange":
          return makeSimpleBuilder(
            "missions.rearrange",
            "rearrange_equipment",
            [
              {
                id: "done",
                label: "Confirm Equipment",
                enabled: true,
                data: { possessionAssignments: {}, transportAssignments: {} },
              },
            ],
            (draft) => {
              const posMap = draft["possessionAssignments"];
              if (posMap !== undefined) {
                if (typeof posMap !== "object" || posMap === null || Array.isArray(posMap)) {
                  return "possessionAssignments must be a map.";
                }
                if (prompt.role === "hegemony" && Object.keys(posMap).length > 0) {
                  return "Hegemony cannot rearrange possession cards.";
                }
              }
              const trMap = draft["transportAssignments"];
              if (trMap !== undefined) {
                if (typeof trMap !== "object" || trMap === null || Array.isArray(trMap)) {
                  return "transportAssignments must be a map.";
                }
              }
              return null;
            },
          );

        case "missions.assign": {
          const validCodes = new Set(
            catalog.missions.filter((m) => m.role === prompt.role).map((m) => m.code),
          );
          return makeSimpleBuilder(
            "missions.assign",
            "assign_missions",
            [
              { id: "skip", label: "Skip Missions", enabled: true, data: { assignments: [] } },
              ...listAllEnvironOptions(view),
            ],
            (draft) => {
              const assignments = draft["assignments"];
              if (assignments !== undefined) {
                if (!Array.isArray(assignments)) return "assignments must be an array.";
                const usedCodePerEnv = new Set<string>();
                const usedOps = new Set<string>();
                for (const asgn of assignments) {
                  const rec = asgn as Record<string, unknown>;
                  const eid = typeof rec?.["environId"] === "string" ? rec["environId"] : null;
                  const code = typeof rec?.["missionCode"] === "string" ? rec["missionCode"] : null;
                  if (eid === null || code === null) return "Each assignment requires environId and missionCode.";
                  if (findObservedEnviron(view, eid) === null) return `Unknown environ "${eid}".`;
                  if (!validCodes.has(code as never)) {
                    return `Mission code "${code}" is not valid for ${prompt.role}.`;
                  }
                  const envCode = `${eid}:${code}`;
                  if (usedCodePerEnv.has(envCode)) {
                    return `Duplicate mission code "${code}" in environ "${eid}".`;
                  }
                  usedCodePerEnv.add(envCode);
                  if (rec["isCamp"] !== true) {
                    const memberIds = Array.isArray(rec["memberIds"])
                      ? (rec["memberIds"] as readonly string[])
                      : [];
                    if (memberIds.length === 0) {
                      return `Mission "${code}" requires at least one operative.`;
                    }
                    for (const opId of memberIds) {
                      if (usedOps.has(opId)) {
                        return `Operative "${opId}" cannot be assigned to multiple missions.`;
                      }
                      usedOps.add(opId);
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
                }
              }
              return null;
            },
          );
        }

        case "reward.assign": {
          const eligibleOps = Array.isArray(ctx["eligibleOperativeIds"])
            ? (ctx["eligibleOperativeIds"] as readonly string[])
            : [];
          const options: DecisionOptionEntry[] = eligibleOps.map((opId) => ({
            id: opId,
            label: `Assign to ${opId}`,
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
                label: `Sweep camp in ${eid} (${hegUnitIds.length} units)`,
                enabled: true,
                data: { environId: eid, revealedUnitIds: hegUnitIds },
              });
            }
          }
          return makeSimpleBuilder("camp.sweep", "reveal_units_for_camp_sweep", options, (draft) => {
            if (draft["pass"] === true) return null;
            if (Object.keys(draft).length === 0) return null;
            const eid = draft["environId"];
            if (typeof eid !== "string" || (eligibleEnvs.length > 0 && !eligibleEnvs.includes(eid))) {
              return "Select a valid environ with an insurgent camp or pass.";
            }
            return null;
          });
        }

        case "missions.chooseEnviron": {
          const eligibleEnvs = Array.isArray(ctx["eligibleEnvironIds"])
            ? (ctx["eligibleEnvironIds"] as readonly string[])
            : listAllEnvironOptions(view).map((o) => o.id);
          const options = listAllEnvironOptions(view).filter((o) => eligibleEnvs.includes(o.id));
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
          const options: DecisionOptionEntry[] = eligibleTargets.map((tid) => ({
            id: tid,
            label: `Target ${tid}`,
            enabled: true,
            data: { targetId: tid },
          }));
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
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const availableFp = typeof ctx["availableFp"] === "number" ? ctx["availableFp"] : 0;
          const envDef = envId !== null ? getEnvironDef(catalog, envId) : undefined;
          const envType = envDef?.environType ?? null;

          const legalTpls = catalog.units
            .filter(
              (u) =>
                u.role === "insurgent" &&
                u.availableTiers.includes(catalog.ruleset.tier) &&
                (u.environAffinity === undefined || envType === null || u.environAffinity === envType) &&
                u.forcePointCost > 0 &&
                u.forcePointCost <= availableFp,
            )
            .sort((a, b) => b.environCombat - a.environCombat || a.forcePointCost - b.forcePointCost);

          const options: DecisionOptionEntry[] = [];
          if (envId !== null && availableFp > 0 && legalTpls.length > 0) {
            let rem = availableFp;
            const strongIds: string[] = [];
            for (const tpl of legalTpls) {
              while (rem >= tpl.forcePointCost) {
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
            const cheapCount = Math.floor(availableFp / cheapest.forcePointCost);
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

          return makeSimpleBuilder("rebellion.purchase", "purchase_rebellion_units", options, (draft) => {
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
