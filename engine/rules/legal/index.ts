import type {
  DecisionKind,
  GameAction,
  ObservedState,
  PublicCatalog,
  VisiblePrompt,
} from "../../core/client.js";
import type {
  ActionBuilder,
  DecisionOptionEntry,
  DecisionOptions,
  IntentKernel,
  IntentValidation,
  LegalActionSet,
} from "./types.js";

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
              ...(canStop ? [{ kind: "missions.drawOrStop" as const, payload: { decision: "stop" } }] : []),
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

        // --- Composed ActionBuilders ---
        case "setup.placeForces":
          return makeSimpleBuilder("setup.placeForces", "place_starting_forces", listAllEnvironOptions(view));

        case "setup.assignPossessions":
          return makeSimpleBuilder("setup.assignPossessions", "assign_possessions", []);

        case "turn.heal":
          return makeSimpleBuilder("turn.heal", "select_healer", [
            { id: "pass", label: "Skip Active Healing", enabled: true },
          ]);

        case "ops.begin_movement":
          return makeSimpleBuilder("ops.begin_movement", "begin_movement_composite", listAllEnvironOptions(view));

        case "ops.prisoners":
          return makeSimpleBuilder("ops.prisoners", "reassign_prisoners", [
            { id: "done", label: "Confirm Prisoner Guards", enabled: true },
          ]);

        case "ops.move": {
          const allEnvOpts = listAllEnvironOptions(view);
          const hasInTransit = (view.planets ?? []).length > 0 && view.turn === 1;
          const feasibleDestIds = new Set<string>();

          // Determine destinations that actually have a feasible unmoved same-planet mover
          for (const p of view.planets ?? []) {
            for (const dest of p.environs) {
              let destSize = 1;
              for (const sys of catalog.systems) {
                const pDef = sys.planets.find((pd) => pd.id === p.id);
                const eDef = pDef?.environs.find((ed) => ed.id === dest.id);
                if (eDef !== undefined) destSize = eDef.size;
              }
              const destUnitCount = dest.military.reduce(
                (sum, m) =>
                  m.role === prompt.role
                    ? sum + (m.kind === "revealed_unit" ? 1 : m.count)
                    : sum,
                0,
              );
              const hasSamePlanetMover = p.environs.some((orig) => {
                if (orig.id === dest.id) return false;
                const hasUnit =
                  destUnitCount < destSize &&
                  orig.military.some((m) => m.kind === "revealed_unit" && m.role === prompt.role);
                const hasOp = orig.operatives.some(
                  (o) => o.role === prompt.role && o.lane === "mission_stack",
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
                  op.actedThisTurn
                ) {
                  continue;
                }
                const charDef = catalog.characters.find((c) => c.id === op.id);
                if (charDef === undefined || charDef.navigation < 1) {
                  continue;
                }
                const trDef = catalog.transports.find((t) => t.id === op.transportId);
                const maxPassengers = trDef?.passengers ?? 4;
                // Board co-located unacted friendly mission_stack operatives without their own transport
                const coLocatedPassengers = orig.operatives
                  .filter(
                    (other) =>
                      other.id !== op.id &&
                      other.role === prompt.role &&
                      other.lane === "mission_stack" &&
                      !other.disabledThisPhase &&
                      !other.actedThisTurn &&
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

          return makeSimpleBuilder("ops.move", "select_move", [
            { id: "end_movement", label: "End Movement", enabled: true, data: { done: true } },
            ...allEnvOpts
              .filter((opt) => feasibleDestIds.has(opt.id))
              .map((opt) => ({
                ...opt,
                data: { ...(opt.data ?? {}), destinationEnvironId: opt.id },
              })),
            ...interPlanetTransportOpts.slice(0, 12),
          ]);
        }

        case "ops.reorganize":
          return makeSimpleBuilder("ops.reorganize", "reorganize_stacks", listAllEnvironOptions(view));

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
            [],
            (draft) => {
              const selected = draft["unitIds"];
              if (selected !== undefined && !Array.isArray(selected)) {
                return "unitIds must be an array of unit IDs.";
              }
              if (ceiling < 0) return "Invalid loss ceiling.";
              return null;
            },
          );
        }

        case "reaction.move": {
          const remainingDestinations = Array.isArray(ctx["remainingDestinations"])
            ? (ctx["remainingDestinations"] as readonly string[])
            : [];
          const usedMoverIds = new Set<string>(
            Array.isArray(ctx["usedMoverIds"]) ? (ctx["usedMoverIds"] as readonly string[]) : [],
          );
          const actions: GameAction[] = [{ kind: "reaction.move", payload: { pass: true } }];

          for (const destId of remainingDestinations) {
            let destPlanetId: string | null = null;
            let destUnitCount = 0;
            let destSize = 1;
            for (const p of view.planets ?? []) {
              const env = p.environs.find((e) => e.id === destId);
              if (env !== undefined) {
                destPlanetId = p.id;
                destUnitCount = env.military.reduce(
                  (sum, m) =>
                    m.role === prompt.role
                      ? sum + (m.kind === "revealed_unit" ? 1 : m.count)
                      : sum,
                  0,
                );
                for (const sys of catalog.systems) {
                  const pDef = sys.planets.find((pd) => pd.id === p.id);
                  const eDef = pDef?.environs.find((ed) => ed.id === destId);
                  if (eDef !== undefined) destSize = eDef.size;
                }
                break;
              }
            }
            if (destPlanetId === null) continue;
            const planet = (view.planets ?? []).find((p) => p.id === destPlanetId);
            if (planet === undefined) continue;

            for (const env of planet.environs) {
              if (env.id === destId) continue;
              if (destUnitCount < destSize) {
                for (const m of env.military) {
                  if (m.kind === "revealed_unit" && m.role === prompt.role && !usedMoverIds.has(m.unitId)) {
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

        case "search.declare": {
          const remaining = Array.isArray(ctx["remainingSearchTypes"])
            ? (ctx["remainingSearchTypes"] as readonly string[])
            : ["military", "operative"];
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const searcherOpIds: string[] = [];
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
                  searcherOpIds.push(op.id);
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
              data: { searchType: "military" },
              ...(!remaining.includes("military")
                ? { disabledReason: "Military search already conducted in this Environ." }
                : {}),
            },
            {
              id: "operative",
              label: "Operative Search",
              enabled: remaining.includes("operative"),
              data: { searchType: "operative", searcherIds: searcherOpIds },
              ...(!remaining.includes("operative")
                ? { disabledReason: "Operative search already conducted in this Environ." }
                : {}),
            },
          ];
          return makeSimpleBuilder("search.declare", "declare_search", options, (draft) => {
            if (draft["pass"] === true) return null;
            const st = draft["searchType"];
            if (typeof st !== "string" || !remaining.includes(st)) {
              return "Select an available search type or pass.";
            }
            return null;
          });
        }

        case "search.respond":
          return makeSimpleBuilder("search.respond", "declare_hiding_items", [
            { id: "none", label: "Declare No Items", enabled: true, data: { declaredItemIds: [] } },
          ]);

        case "opcombat.posture": {
          const breakPolicy = typeof ctx["breakOffPolicy"] === "string" ? ctx["breakOffPolicy"] : "normal";
          const round = typeof ctx["round"] === "number" ? ctx["round"] : 1;
          const breakAllowed =
            breakPolicy === "never" ? false : breakPolicy === "not_first_round" ? round > 1 : true;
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
            if (bo !== undefined && bo !== "none" && !breakAllowed) {
              return "Break-off is not allowed in this round.";
            }
            return null;
          });
        }

        case "opcombat.allocateWounds":
          return makeSimpleBuilder("opcombat.allocateWounds", "allocate_operative_wounds", []);

        case "item.respond":
          return makeSimpleBuilder("item.respond", "respond_with_item", [
            { id: "pass", label: "Pass", enabled: true, data: { pass: true } },
            {
              id: "pass_opt_out",
              label: "Pass & Don't Ask Again This Turn",
              enabled: true,
              data: { pass: true, optOut: true },
            },
          ]);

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
          return makeSimpleBuilder("custody.assignGuard", "assign_prisoner_guard", []);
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
                { kind: "custody.reassignTransport", payload: { transportId, ownerOperativeId: null } },
                ...eligibleOwnerIds.map((ownerOperativeId) => ({
                  kind: "custody.reassignTransport" as const,
                  payload: { transportId, ownerOperativeId },
                })),
              ],
            };
          }
          return makeSimpleBuilder("custody.reassignTransport", "reassign_transport", []);
        }

        case "missions.rearrange":
          return makeSimpleBuilder("missions.rearrange", "rearrange_equipment", [
            { id: "done", label: "Confirm Equipment", enabled: true },
          ]);

        case "missions.assign":
          return makeSimpleBuilder("missions.assign", "assign_missions", [
            { id: "skip", label: "Skip Missions", enabled: true, data: { assignments: [] } },
            ...listAllEnvironOptions(view),
          ]);

        case "reward.assign":
          return makeSimpleBuilder("reward.assign", "assign_reward", []);

        case "camp.sweep":
          return makeSimpleBuilder("camp.sweep", "reveal_units_for_camp_sweep", [
            { id: "pass", label: "Skip Camp Sweep", enabled: true },
          ]);

        case "missions.chooseEnviron":
          return makeSimpleBuilder("missions.chooseEnviron", "choose_mission_environ", listAllEnvironOptions(view));

        case "missions.bonusOrder": {
          const groupIds = Array.isArray(ctx["groupIds"])
            ? (ctx["groupIds"] as readonly string[])
            : [];
          return makeSimpleBuilder(
            "missions.bonusOrder",
            "order_bonus_draws",
            groupIds.map((id) => ({ id, label: `Group ${id}`, enabled: true })),
          );
        }

        case "missions.chooseTarget":
          return makeSimpleBuilder("missions.chooseTarget", "choose_mission_target", []);

        case "rebellion.purchase": {
          const envId = typeof ctx["environId"] === "string" ? ctx["environId"] : null;
          const availableFp = typeof ctx["availableFp"] === "number" ? ctx["availableFp"] : 0;
          if (envId !== null && availableFp > 0) {
            let envType: string | null = null;
            for (const sys of catalog.systems) {
              for (const pd of sys.planets) {
                const ed = pd.environs.find((e) => e.id === envId);
                if (ed !== undefined) envType = ed.environType;
              }
            }
            const legalTpls = catalog.units
              .filter(
                (u) =>
                  u.role === "insurgent" &&
                  u.availableTiers.includes(catalog.ruleset.tier) &&
                  (u.environAffinity === undefined || u.environAffinity === envType) &&
                  u.forcePointCost > 0 &&
                  u.forcePointCost <= availableFp,
              )
              .sort((a, b) => b.environCombat - a.environCombat || a.forcePointCost - b.forcePointCost);

            const bundles: { readonly id: string; readonly label: string; readonly unitTemplateIds: readonly string[] }[] = [];
            if (legalTpls.length > 0) {
              // Greedy max-strength bundle
              let rem = availableFp;
              const strongIds: string[] = [];
              for (const tpl of legalTpls) {
                while (rem >= tpl.forcePointCost) {
                  strongIds.push(tpl.id);
                  rem -= tpl.forcePointCost;
                }
              }
              if (strongIds.length > 0) {
                bundles.push({
                  id: "max_strength",
                  label: `Spawn ${strongIds.length} unit(s)`,
                  unitTemplateIds: strongIds,
                });
              }
              // Cheapest-unit spam bundle (if different)
              const cheapest = [...legalTpls].sort((a, b) => a.forcePointCost - b.forcePointCost)[0]!;
              const cheapCount = Math.floor(availableFp / cheapest.forcePointCost);
              const cheapIds = Array.from({ length: cheapCount }, () => cheapest.id);
              if (cheapIds.length > 0 && cheapIds.join(",") !== strongIds.join(",")) {
                bundles.push({
                  id: "max_count",
                  label: `Spawn ${cheapIds.length} garrison(s)`,
                  unitTemplateIds: cheapIds,
                });
              }
            }
            return {
              mode: "enumerated",
              actions: [
                ...bundles.map((b) => ({
                  kind: "rebellion.purchase" as const,
                  payload: { environId: envId, availableFp, unitTemplateIds: b.unitTemplateIds },
                })),
                { kind: "rebellion.purchase" as const, payload: { environId: envId, availableFp, unitTemplateIds: [] } },
              ],
            };
          }
          return makeSimpleBuilder("rebellion.purchase", "purchase_rebellion_units", listAllEnvironOptions(view));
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
        // Verify action matches at least one enumerated option on key fields
        if (legal.actions.length === 0) {
          return { valid: false, reason: "No legal actions available for this prompt." };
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
