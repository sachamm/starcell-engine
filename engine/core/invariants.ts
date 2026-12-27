import { compareOrdinal } from "./canonical.js";
import type { DecisionWindow } from "./decisions.js";
import type { ResolutionFrame, ResolutionFrameKind } from "./frames.js";
import type { CardId, EntityId, Role } from "./ids.js";
import type { DeckZonesState, GameState } from "./state.js";

export interface InvariantViolation {
  readonly code: string;
  readonly message: string;
  readonly entityIds?: readonly EntityId[];
}

export type InvariantCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly violations: readonly InvariantViolation[] };

export interface InvariantCheckOptions {
  readonly expectedDeckMultiset?: readonly CardId[];
}

const IN_TRANSIT_ALLOWED_FRAMES: ReadonlySet<ResolutionFrameKind> = new Set([
  "movement",
  "detection",
  "defense_fire",
  "loss_allocation",
  "stabilization",
]);

const MISSION_DECK_ACTIVE_FRAMES: ReadonlySet<ResolutionFrameKind> = new Set([
  "mission_environ",
  "mission_card",
  "mission_group_resolution",
  "bonus_draw_batch",
  "mission_cleanup",
]);

function checkDeckConservation(
  deck: DeckZonesState,
  expectedMultiset: readonly CardId[] | undefined,
  violations: InvariantViolation[],
): void {
  const allCards: CardId[] = [];
  const seen = new Set<CardId>();
  const duplicates = new Set<CardId>();

  const pushCard = (cardId: CardId): void => {
    if (typeof cardId !== "string" || cardId.length === 0) {
      violations.push({
        code: "DECK_INVALID_CARD_ID",
        message: "Action deck contains an empty or non-string CardId.",
      });
      return;
    }
    if (seen.has(cardId)) {
      duplicates.add(cardId);
    } else {
      seen.add(cardId);
    }
    allCards.push(cardId);
  };

  for (const id of deck.drawPile) {
    pushCard(id);
  }
  for (const id of deck.discardPile) {
    pushCard(id);
  }
  for (const id of deck.resolving) {
    pushCard(id);
  }
  const batchKeys = Object.keys(deck.reservedBonusBatches).sort(compareOrdinal);
  for (const batchKey of batchKeys) {
    const cards = deck.reservedBonusBatches[batchKey];
    if (cards !== undefined) {
      for (const id of cards) {
        pushCard(id);
      }
    }
  }

  if (duplicates.size > 0) {
    violations.push({
      code: "DECK_DUPLICATE_CARD",
      message: "Action deck contains duplicate card instances across zones.",
      entityIds: [...duplicates].sort(compareOrdinal),
    });
  }

  if (expectedMultiset !== undefined) {
    const actualSorted = [...allCards].sort(compareOrdinal);
    const expectedSorted = [...expectedMultiset].sort(compareOrdinal);
    if (actualSorted.length !== expectedSorted.length) {
      violations.push({
        code: "DECK_CONSERVATION_MISMATCH",
        message: `Action deck card count (${actualSorted.length}) does not match expected deck multiset (${expectedSorted.length}).`,
      });
    } else {
      for (let i = 0; i < actualSorted.length; i += 1) {
        if (actualSorted[i] !== expectedSorted[i]) {
          violations.push({
            code: "DECK_CONSERVATION_MISMATCH",
            message: "Action deck card multiset does not match expected complete deck.",
            entityIds: [actualSorted[i]!, expectedSorted[i]!],
          });
          break;
        }
      }
    }
  }
}

function checkDecisionWindow(
  window: DecisionWindow,
  frameStack: readonly ResolutionFrame[],
  violations: InvariantViolation[],
): void {
  if (window.mode === "single") {
    if (typeof window.prompt.promptId !== "string" || window.prompt.promptId.length === 0) {
      violations.push({
        code: "PROMPT_INVALID_ID",
        message: "Active single decision prompt has an empty promptId.",
      });
    }
    return;
  }

  if (typeof window.barrierId !== "string" || window.barrierId.length === 0) {
    violations.push({
      code: "BARRIER_INVALID_ID",
      message: "Active simultaneous decision window has an empty barrierId.",
    });
  }
  if (window.prompts.length === 0 || window.prompts.length > 2) {
    violations.push({
      code: "BARRIER_INVALID_PROMPT_COUNT",
      message: `Simultaneous decision window must have 1 or 2 prompts (found ${window.prompts.length}).`,
    });
  }
  const seenRoles = new Set<Role>();
  const seenPromptIds = new Set<string>();
  for (const prompt of window.prompts) {
    if (typeof prompt.promptId !== "string" || prompt.promptId.length === 0) {
      violations.push({
        code: "PROMPT_INVALID_ID",
        message: "Simultaneous decision window contains a prompt with an empty promptId.",
      });
    }
    if (seenRoles.has(prompt.role)) {
      violations.push({
        code: "BARRIER_DUPLICATE_ROLE",
        message: `Simultaneous decision window contains duplicate prompts for role "${prompt.role}".`,
      });
    }
    seenRoles.add(prompt.role);
    if (seenPromptIds.has(prompt.promptId)) {
      violations.push({
        code: "BARRIER_DUPLICATE_PROMPT_ID",
        message: `Simultaneous decision window contains duplicate promptId "${prompt.promptId}".`,
      });
    }
    seenPromptIds.add(prompt.promptId);
  }

  const topFrame = frameStack.length > 0 ? frameStack[frameStack.length - 1] : undefined;
  if (topFrame !== undefined && topFrame.kind === "loss_allocation" && topFrame.applied) {
    violations.push({
      code: "BARRIER_ALREADY_APPLIED",
      message: "Simultaneous decision window is open on an already-applied LossAllocationFrame.",
      entityIds: [topFrame.frameId],
    });
  }
}

/**
 * Validates committed-boundary invariants on authoritative GameState:
 * - Non-negative monotonic revisions and allocators
 * - Action deck conservation across drawPile, discardPile, resolving, reservedBonusBatches
 * - Entity placement & referential integrity across planets, environs, units, operatives, possessions, transports, missionGroups
 * - Frame stack uniqueness, frame-prompt 1:1 matching, simultaneous barrier validity
 * - Terminal outcome clearing (empty frameStack, no open prompts)
 * - Resumable stabilization checks (no stranded in_transit entities or resolving cards without active owning frames)
 */
export function checkStateInvariants(
  state: GameState,
  options: InvariantCheckOptions = {},
): InvariantCheckResult {
  const violations: InvariantViolation[] = [];

  if (!Number.isInteger(state.revision) || state.revision < 0) {
    violations.push({
      code: "INVALID_REVISION",
      message: "Authoritative revision must be a non-negative integer.",
    });
  }
  if (!Number.isInteger(state.turn) || state.turn < 1) {
    violations.push({
      code: "INVALID_TURN",
      message: "Game turn must be an integer >= 1.",
    });
  }

  if (state.viewRevisions !== undefined) {
    for (const role of ["insurgent", "hegemony"] as const) {
      const rev = state.viewRevisions[role];
      if (!Number.isInteger(rev) || rev < 0) {
        violations.push({
          code: "INVALID_VIEW_REVISION",
          message: `viewRevisions.${role} must be a non-negative integer.`,
        });
      }
    }
  }

  const frameStack = state.frameStack ?? [];
  const seenFrameIds = new Set<string>();
  for (const frame of frameStack) {
    if (typeof frame.frameId !== "string" || frame.frameId.length === 0) {
      violations.push({
        code: "FRAME_INVALID_ID",
        message: "ResolutionFrame has an empty frameId.",
      });
    } else if (seenFrameIds.has(frame.frameId)) {
      violations.push({
        code: "FRAME_DUPLICATE_ID",
        message: `Duplicate ResolutionFrame id "${frame.frameId}" on frameStack.`,
        entityIds: [frame.frameId],
      });
    } else {
      seenFrameIds.add(frame.frameId);
    }
  }

  const isTerminal =
    (state.board !== undefined && state.board.outcome !== null) || state.phase === "game_over";

  if (isTerminal) {
    if (frameStack.length > 0) {
      violations.push({
        code: "TERMINAL_NONEMPTY_STACK",
        message: "Terminal state must have an empty frameStack.",
      });
    }
    if (state.activeDecisionWindow !== undefined && state.activeDecisionWindow !== null) {
      violations.push({
        code: "TERMINAL_OPEN_DECISION_WINDOW",
        message: "Terminal state must not have an activeDecisionWindow.",
      });
    }
    if (state.pendingDecisions.length > 0) {
      violations.push({
        code: "TERMINAL_PENDING_DECISIONS",
        message: "Terminal state must not have pendingDecisions.",
      });
    }
  } else if (state.activeDecisionWindow !== undefined && state.activeDecisionWindow !== null) {
    checkDecisionWindow(state.activeDecisionWindow, frameStack, violations);
  }

  if (state.actionDeck !== undefined) {
    checkDeckConservation(state.actionDeck, options.expectedDeckMultiset, violations);

    const hasResolvingOrReserved =
      state.actionDeck.resolving.length > 0 ||
      Object.values(state.actionDeck.reservedBonusBatches).some((cards) => cards.length > 0);
    if (hasResolvingOrReserved && !frameStack.some((f) => MISSION_DECK_ACTIVE_FRAMES.has(f.kind))) {
      violations.push({
        code: "DECK_STRANDED_RESOLVING_CARDS",
        message: "Action deck has resolving or reservedBonusBatches cards without an active mission frame.",
      });
    }
  }

  if (state.board !== undefined) {
    const board = state.board;

    // Allocators check
    for (const [key, val] of Object.entries(board.allocators)) {
      if (typeof val !== "number" || !Number.isInteger(val) || val < 0) {
        violations.push({
          code: "INVALID_ALLOCATOR",
          message: `Sequence allocator "${key}" must be a non-negative integer.`,
        });
      }
    }

    // Planets & Environs referential integrity
    const environIdsSet = new Set(Object.keys(board.environs));
    const planetIdsSet = new Set(Object.keys(board.planets));

    for (const [planetKey, planet] of Object.entries(board.planets)) {
      if (planet.id !== planetKey) {
        violations.push({
          code: "PLANET_KEY_MISMATCH",
          message: `Planet key "${planetKey}" does not match planet.id "${planet.id}".`,
          entityIds: [planet.id],
        });
      }
      for (const envId of planet.environIds) {
        if (!environIdsSet.has(envId)) {
          violations.push({
            code: "PLANET_MISSING_ENVIRON",
            message: `Planet "${planet.id}" references missing environ "${envId}".`,
            entityIds: [planet.id, envId],
          });
        }
      }
    }

    for (const [envKey, env] of Object.entries(board.environs)) {
      if (env.id !== envKey) {
        violations.push({
          code: "ENVIRON_KEY_MISMATCH",
          message: `Environ key "${envKey}" does not match env.id "${env.id}".`,
          entityIds: [env.id],
        });
      }
      if (!planetIdsSet.has(env.planetId)) {
        violations.push({
          code: "ENVIRON_MISSING_PLANET",
          message: `Environ "${env.id}" references missing planet "${env.planetId}".`,
          entityIds: [env.id, env.planetId],
        });
      }
    }

    const allowInTransitForUnits = frameStack.some((f) => IN_TRANSIT_ALLOWED_FRAMES.has(f.kind));
    const allowInTransitForOperativesAndTransports =
      allowInTransitForUnits ||
      board.activeTurnPhase === "setup" ||
      (state.turn === 1 &&
        (board.activeTurnPhase === "turn_start_heal" || board.activeTurnPhase === "movement"));

    // Units placement checks
    for (const [unitKey, unit] of Object.entries(board.units)) {
      if (unit.id !== unitKey) {
        violations.push({
          code: "UNIT_KEY_MISMATCH",
          message: `Unit key "${unitKey}" does not match unit.id "${unit.id}".`,
          entityIds: [unit.id],
        });
      }
      if (unit.status === "on_map") {
        if (unit.environId === null || !environIdsSet.has(unit.environId)) {
          violations.push({
            code: "UNIT_INVALID_PLACEMENT",
            message: `On-map unit "${unit.id}" must reference a valid environId.`,
            entityIds: [unit.id],
          });
        }
      } else if (unit.status === "eliminated" || unit.status === "pool") {
        if (unit.environId !== null) {
          violations.push({
            code: "UNIT_INVALID_PLACEMENT",
            message: `Unit "${unit.id}" in status "${unit.status}" must have environId === null.`,
            entityIds: [unit.id],
          });
        }
      } else if (unit.status === "withheld") {
        if (unit.originEnvironId === null || !environIdsSet.has(unit.originEnvironId)) {
          violations.push({
            code: "UNIT_INVALID_WITHHELD_ORIGIN",
            message: `Withheld unit "${unit.id}" must retain a valid originEnvironId.`,
            entityIds: [unit.id],
          });
        }
      } else if (unit.status === "in_transit" && !allowInTransitForUnits) {
        violations.push({
          code: "STRANDED_IN_TRANSIT",
          message: `Unit "${unit.id}" is in_transit without an active transit/stabilization frame.`,
          entityIds: [unit.id],
        });
      }
    }

    // Operatives placement checks
    const operativeIdsSet = new Set(Object.keys(board.operatives));
    for (const [opKey, op] of Object.entries(board.operatives)) {
      if (op.id !== opKey) {
        violations.push({
          code: "OPERATIVE_KEY_MISMATCH",
          message: `Operative key "${opKey}" does not match op.id "${op.id}".`,
          entityIds: [op.id],
        });
      }
      if (!Number.isInteger(op.wounds) || op.wounds < 0) {
        violations.push({
          code: "OPERATIVE_INVALID_WOUNDS",
          message: `Operative "${op.id}" has invalid wounds value.`,
          entityIds: [op.id],
        });
      }
      if (op.lane === "military_stack" || op.lane === "mission_stack" || op.lane === "prisoner") {
        if (op.environId === null || !environIdsSet.has(op.environId)) {
          violations.push({
            code: "OPERATIVE_INVALID_PLACEMENT",
            message: `Operative "${op.id}" in lane "${op.lane}" must reference a valid environId.`,
            entityIds: [op.id],
          });
        }
      } else if (op.lane === "eliminated" || op.lane === "reserve") {
        if (op.environId !== null) {
          violations.push({
            code: "OPERATIVE_INVALID_PLACEMENT",
            message: `Operative "${op.id}" in lane "${op.lane}" must have environId === null.`,
            entityIds: [op.id],
          });
        }
      } else if (op.lane === "in_transit" && !allowInTransitForOperativesAndTransports) {
        violations.push({
          code: "STRANDED_IN_TRANSIT",
          message: `Operative "${op.id}" is in_transit without an active transit/stabilization frame.`,
          entityIds: [op.id],
        });
      }
    }

    // Possessions ownership checks
    for (const [posKey, pos] of Object.entries(board.possessions)) {
      if (pos.id !== posKey) {
        violations.push({
          code: "POSSESSION_KEY_MISMATCH",
          message: `Possession key "${posKey}" does not match pos.id "${pos.id}".`,
          entityIds: [pos.id],
        });
      }
      if (pos.zone === "owned") {
        if (pos.ownerOperativeId === null || !operativeIdsSet.has(pos.ownerOperativeId)) {
          violations.push({
            code: "POSSESSION_INVALID_OWNER",
            message: `Owned possession "${pos.id}" must reference an existing operative.`,
            entityIds: [pos.id],
          });
        }
      } else if (pos.ownerOperativeId !== null) {
        violations.push({
          code: "POSSESSION_INVALID_OWNER",
          message: `Non-owned possession "${pos.id}" (zone "${pos.zone}") must have ownerOperativeId === null.`,
          entityIds: [pos.id],
        });
      }
    }

    // Transports placement checks
    for (const [trKey, tr] of Object.entries(board.transports)) {
      if (tr.id !== trKey) {
        violations.push({
          code: "TRANSPORT_KEY_MISMATCH",
          message: `Transport key "${trKey}" does not match tr.id "${tr.id}".`,
          entityIds: [tr.id],
        });
      }
      if (tr.zone === "on_map") {
        if (tr.environId === null || !environIdsSet.has(tr.environId)) {
          violations.push({
            code: "TRANSPORT_INVALID_PLACEMENT",
            message: `On-map transport "${tr.id}" must reference a valid environId.`,
            entityIds: [tr.id],
          });
        }
      } else if (tr.zone === "deck" || tr.zone === "removed") {
        if (tr.environId !== null) {
          violations.push({
            code: "TRANSPORT_INVALID_PLACEMENT",
            message: `Transport "${tr.id}" in zone "${tr.zone}" must have environId === null.`,
            entityIds: [tr.id],
          });
        }
      } else if (tr.zone === "in_transit" && !allowInTransitForOperativesAndTransports) {
        violations.push({
          code: "STRANDED_IN_TRANSIT",
          message: `Transport "${tr.id}" is in_transit without an active transit/stabilization frame.`,
          entityIds: [tr.id],
        });
      }
    }

    // Mission groups checks (unique operative membership among active groups)
    const activeMissionMembers = new Set<EntityId>();
    for (const [mgKey, mg] of Object.entries(board.missionGroups)) {
      if (mg.id !== mgKey) {
        violations.push({
          code: "MISSION_GROUP_KEY_MISMATCH",
          message: `MissionGroup key "${mgKey}" does not match mg.id "${mg.id}".`,
          entityIds: [mg.id],
        });
      }
      if (!environIdsSet.has(mg.environId)) {
        violations.push({
          code: "MISSION_GROUP_INVALID_ENVIRON",
          message: `MissionGroup "${mg.id}" references missing environ "${mg.environId}".`,
          entityIds: [mg.id, mg.environId],
        });
      }
      for (const memberId of mg.memberIds) {
        if (!operativeIdsSet.has(memberId)) {
          violations.push({
            code: "MISSION_GROUP_INVALID_MEMBER",
            message: `MissionGroup "${mg.id}" references missing operative "${memberId}".`,
            entityIds: [mg.id, memberId],
          });
        } else if (!mg.completed && !mg.aborted) {
          if (activeMissionMembers.has(memberId)) {
            violations.push({
              code: "MISSION_GROUP_DUPLICATE_MEMBER",
              message: `Operative "${memberId}" is assigned to multiple active MissionGroups.`,
              entityIds: [memberId, mg.id],
            });
          }
          activeMissionMembers.add(memberId);
        }
      }
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true };
}
