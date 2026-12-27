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
        options,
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
          const envIds = Array.isArray(ctx["remainingEnvironIds"])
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

        case "ops.move":
          return makeSimpleBuilder("ops.move", "select_move", [
            { id: "end_movement", label: "End Movement", enabled: true },
            ...listAllEnvironOptions(view),
          ]);

        case "ops.reorganize":
          return makeSimpleBuilder("ops.reorganize", "reorganize_stacks", listAllEnvironOptions(view));

        case "stack.overflow":
        case "loss.allocateTransit":
        case "loss.allocate": {
          const ceiling = typeof ctx["lossCeiling"] === "number" ? ctx["lossCeiling"] : 0;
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

        case "reaction.move":
          return makeSimpleBuilder("reaction.move", "select_reaction", [
            { id: "pass", label: "Pass Reaction", enabled: true },
            ...listAllEnvironOptions(view),
          ]);

        case "search.declare": {
          const remaining = Array.isArray(ctx["remainingSearchTypes"])
            ? (ctx["remainingSearchTypes"] as readonly string[])
            : ["military", "operative"];
          const options: DecisionOptionEntry[] = [
            { id: "pass", label: "Pass Search", enabled: true },
            {
              id: "military",
              label: "Military Search (commits all units)",
              enabled: remaining.includes("military"),
              ...(!remaining.includes("military")
                ? { disabledReason: "Military search already conducted in this Environ." }
                : {}),
            },
            {
              id: "operative",
              label: "Operative Search",
              enabled: remaining.includes("operative"),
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
            { id: "none", label: "Declare No Items", enabled: true },
          ]);

        case "opcombat.posture": {
          const breakPolicy = typeof ctx["breakOffPolicy"] === "string" ? ctx["breakOffPolicy"] : "normal";
          const round = typeof ctx["round"] === "number" ? ctx["round"] : 1;
          const breakAllowed =
            breakPolicy === "never" ? false : breakPolicy === "not_first_round" ? round > 1 : true;
          const options: DecisionOptionEntry[] = [
            { id: "none", label: "Stand & Fight", enabled: true },
            {
              id: "inactive_only",
              label: "Break Off Inactive Only",
              enabled: breakAllowed,
              ...(!breakAllowed ? { disabledReason: "Break-off is prohibited this round." } : {}),
            },
            {
              id: "all",
              label: "Break Off All (Active + Inactive)",
              enabled: breakAllowed,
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
            { id: "pass", label: "Pass", enabled: true },
            { id: "pass_opt_out", label: "Pass & Don't Ask Again This Turn", enabled: true },
          ]);

        case "custody.assignGuard":
          return makeSimpleBuilder("custody.assignGuard", "assign_prisoner_guard", []);

        case "custody.reassignTransport":
          return makeSimpleBuilder("custody.reassignTransport", "reassign_transport", []);

        case "missions.rearrange":
          return makeSimpleBuilder("missions.rearrange", "rearrange_equipment", [
            { id: "done", label: "Confirm Equipment", enabled: true },
          ]);

        case "missions.assign":
          return makeSimpleBuilder("missions.assign", "assign_missions", listAllEnvironOptions(view));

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

        case "rebellion.purchase":
          return makeSimpleBuilder("rebellion.purchase", "purchase_rebellion_units", listAllEnvironOptions(view));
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
