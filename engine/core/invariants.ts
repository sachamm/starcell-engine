import { compareOrdinal } from "./canonical.js";
import { ALL_DECISION_KINDS, type DecisionWindow } from "./decisions.js";
import { ALL_FRAME_KINDS, type ResolutionFrame, type ResolutionFrameKind } from "./frames.js";
import type { CardId, EntityId, Role } from "./ids.js";
import { ALLOWED_LAST_KNOWN_FACT_KEYS, countVisibleEventsForRole } from "./projection/events.js";
import { restoreRng } from "./rng.js";
import type { DeckZonesState, GameState, StarSystemBoardState } from "./state.js";

const VALID_DECISION_KINDS: ReadonlySet<string> = new Set(ALL_DECISION_KINDS);
const VALID_FRAME_KINDS: ReadonlySet<string> = new Set(ALL_FRAME_KINDS);
const VALID_ROLES: ReadonlySet<string> = new Set(["insurgent", "hegemony"]);
const VALID_STAR_SYSTEM_PHASES: ReadonlySet<string> = new Set([
  "setup",
  "turn_start_heal",
  "movement",
  "reaction",
  "military_combat",
  "search",
  "mission",
  "turn_end_heal",
  "interphase",
  "game_over",
]);
const VALID_PLANET_CONTROL_STATES: ReadonlySet<string> = new Set([
  "hegemony_controlled",
  "rebellion",
  "insurgent_controlled",
  "rebellion_stopped",
]);
const VALID_LOYALTY_LEVELS: ReadonlySet<number> = new Set([-2, -1, 0, 1, 2]);
const VALID_PDB_LEVELS: ReadonlySet<number> = new Set([0, 1, 2]);
const VALID_PDB_STATUSES: ReadonlySet<string> = new Set(["up", "down"]);
const VALID_UNIT_STATUSES: ReadonlySet<string> = new Set([
  "on_map",
  "withheld",
  "in_transit",
  "eliminated",
  "pool",
]);
const VALID_OPERATIVE_LANES: ReadonlySet<string> = new Set([
  "military_stack",
  "mission_stack",
  "prisoner",
  "in_transit",
  "eliminated",
  "reserve",
]);
const VALID_POSSESSION_ZONES: ReadonlySet<string> = new Set([
  "deck",
  "owned",
  "removed",
  "confiscated",
]);
const VALID_TRANSPORT_ZONES: ReadonlySet<string> = new Set([
  "deck",
  "on_map",
  "in_transit",
  "removed",
]);
const VALID_MISSION_CODES: ReadonlySet<string> = new Set([
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
  "J",
  "P",
  "Q",
  "R",
  "S",
  "T",
]);
const REQUIRED_ALLOCATOR_KEYS = [
  "nextPromptSeq",
  "nextEventSeq",
  "nextFrameSeq",
  "nextGrantSeq",
  "nextEntitySeq",
] as const;

function parseAllocatedSuffix(id: string, regex: RegExp): number | null {
  const m = regex.exec(id);
  if (m === null) {
    return null;
  }
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

function isKnownBoardEntityId(board: StarSystemBoardState, entityId: EntityId): boolean {
  return (
    board.units[entityId] !== undefined ||
    board.operatives[entityId] !== undefined ||
    board.possessions[entityId] !== undefined ||
    board.transports[entityId] !== undefined ||
    board.missionGroups[entityId] !== undefined ||
    board.environs[entityId] !== undefined ||
    board.planets[entityId] !== undefined
  );
}

function isBoundedWoundCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 100;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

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
): boolean {
  if (
    !isPlainRecord(deck) ||
    !Array.isArray(deck.drawPile) ||
    !Array.isArray(deck.discardPile) ||
    !Array.isArray(deck.resolving) ||
    !isPlainRecord(deck.reservedBonusBatches)
  ) {
    violations.push({
      code: "DECK_MALFORMED",
      message: "Action deck must be a plain object with array zones and reservedBonusBatches map.",
    });
    return false;
  }

  for (const [batchKey, cards] of Object.entries(deck.reservedBonusBatches)) {
    if (!Array.isArray(cards)) {
      violations.push({
        code: "DECK_MALFORMED",
        message: `Action deck reservedBonusBatches["${batchKey}"] must be an array.`,
      });
      return false;
    }
  }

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

  return true;
}

function checkDecisionWindow(
  window: DecisionWindow,
  frameStack: readonly ResolutionFrame[],
  violations: InvariantViolation[],
): void {
  if (!isPlainRecord(window) || (window.mode !== "single" && window.mode !== "simultaneous")) {
    violations.push({
      code: "DECISION_WINDOW_INVALID_MODE",
      message: "Active decision window must have mode 'single' or 'simultaneous'.",
    });
    return;
  }

  if (window.mode === "single") {
    if (!isPlainRecord(window.prompt)) {
      violations.push({
        code: "PROMPT_INVALID_SHAPE",
        message: "Active single decision window is missing a valid prompt object.",
      });
      return;
    }
    if (typeof window.prompt.promptId !== "string" || window.prompt.promptId.length === 0) {
      violations.push({
        code: "PROMPT_INVALID_ID",
        message: "Active single decision prompt has an empty promptId.",
      });
    }
    if (!VALID_ROLES.has(window.prompt.role)) {
      violations.push({
        code: "PROMPT_INVALID_ROLE",
        message: `Active single decision prompt has invalid role "${String(window.prompt.role)}".`,
      });
    }
    if (!VALID_DECISION_KINDS.has(window.prompt.kind)) {
      violations.push({
        code: "PROMPT_INVALID_KIND",
        message: `Active single decision prompt has unknown DecisionKind "${String(window.prompt.kind)}".`,
      });
    }
    if (!isPlainRecord(window.prompt.context)) {
      violations.push({
        code: "PROMPT_INVALID_CONTEXT",
        message: "Active single decision prompt context must be a plain object.",
      });
    } else {
      if (
        window.prompt.context["requiredWounds"] !== undefined &&
        !isBoundedWoundCount(window.prompt.context["requiredWounds"])
      ) {
        violations.push({
          code: "PROMPT_INVALID_BOUNDED_INT",
          message: "Prompt requiredWounds must be a safe integer in [0, 100].",
        });
      }
      if (
        window.prompt.context["woundsToAllocate"] !== undefined &&
        !isBoundedWoundCount(window.prompt.context["woundsToAllocate"])
      ) {
        violations.push({
          code: "PROMPT_INVALID_BOUNDED_INT",
          message: "Prompt woundsToAllocate must be a safe integer in [0, 100].",
        });
      }
    }
    return;
  }

  if (typeof window.barrierId !== "string" || window.barrierId.length === 0) {
    violations.push({
      code: "BARRIER_INVALID_ID",
      message: "Active simultaneous decision window has an empty barrierId.",
    });
  }
  if (!Array.isArray(window.prompts) || window.prompts.length === 0 || window.prompts.length > 2) {
    violations.push({
      code: "BARRIER_INVALID_PROMPT_COUNT",
      message: `Simultaneous decision window must have 1 or 2 prompts (found ${Array.isArray(window.prompts) ? window.prompts.length : "non-array"}).`,
    });
    return;
  }
  const seenRoles = new Set<Role>();
  const seenPromptIds = new Set<string>();
  for (const rawPrompt of window.prompts) {
    if (!isPlainRecord(rawPrompt)) {
      violations.push({
        code: "PROMPT_INVALID_SHAPE",
        message: "Simultaneous decision window contains a malformed prompt entry.",
      });
      continue;
    }
    const promptId = rawPrompt["promptId"];
    const role = rawPrompt["role"];
    const kind = rawPrompt["kind"];
    const context = rawPrompt["context"];
    if (typeof promptId !== "string" || promptId.length === 0) {
      violations.push({
        code: "PROMPT_INVALID_ID",
        message: "Simultaneous decision window contains a prompt with an empty promptId.",
      });
    }
    if (typeof role !== "string" || !VALID_ROLES.has(role)) {
      violations.push({
        code: "PROMPT_INVALID_ROLE",
        message: `Simultaneous decision window contains prompt with invalid role "${String(role)}".`,
      });
    }
    if (typeof kind !== "string" || !VALID_DECISION_KINDS.has(kind)) {
      violations.push({
        code: "PROMPT_INVALID_KIND",
        message: `Simultaneous decision window contains prompt with unknown DecisionKind "${String(kind)}".`,
      });
    }
    if (!isPlainRecord(context)) {
      violations.push({
        code: "PROMPT_INVALID_CONTEXT",
        message: "Simultaneous decision window prompt context must be a plain object.",
      });
    } else {
      if (
        context["requiredWounds"] !== undefined &&
        !isBoundedWoundCount(context["requiredWounds"])
      ) {
        violations.push({
          code: "PROMPT_INVALID_BOUNDED_INT",
          message: "Simultaneous prompt requiredWounds must be a safe integer in [0, 100].",
        });
      }
      if (
        context["woundsToAllocate"] !== undefined &&
        !isBoundedWoundCount(context["woundsToAllocate"])
      ) {
        violations.push({
          code: "PROMPT_INVALID_BOUNDED_INT",
          message: "Simultaneous prompt woundsToAllocate must be a safe integer in [0, 100].",
        });
      }
    }
    if (typeof role === "string" && VALID_ROLES.has(role)) {
      if (seenRoles.has(role as Role)) {
        violations.push({
          code: "BARRIER_DUPLICATE_ROLE",
          message: `Simultaneous decision window contains duplicate prompts for role "${role}".`,
        });
      }
      seenRoles.add(role as Role);
    }
    if (typeof promptId === "string" && promptId.length > 0) {
      if (seenPromptIds.has(promptId)) {
        violations.push({
          code: "BARRIER_DUPLICATE_PROMPT_ID",
          message: `Simultaneous decision window contains duplicate promptId "${promptId}".`,
        });
      }
      seenPromptIds.add(promptId);
    }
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

  if (typeof state.campaignId !== "string" || state.campaignId.length === 0) {
    violations.push({
      code: "INVALID_CAMPAIGN_ID",
      message: "GameState.campaignId must be a non-empty string.",
    });
  }
  if (typeof state.scenarioId !== "string" || state.scenarioId.length === 0) {
    violations.push({
      code: "INVALID_SCENARIO_ID",
      message: "GameState.scenarioId must be a non-empty string.",
    });
  }
  if (typeof state.phase !== "string" || state.phase.length === 0) {
    violations.push({
      code: "INVALID_PHASE",
      message: "GameState.phase must be a non-empty string.",
    });
  }
  if (!Array.isArray(state.actionLog)) {
    violations.push({
      code: "INVALID_ACTION_LOG",
      message: "GameState.actionLog must be an array.",
    });
  }
  if (!Array.isArray(state.pendingDecisions)) {
    violations.push({
      code: "INVALID_PENDING_DECISIONS",
      message: "GameState.pendingDecisions must be an array.",
    });
  }
  if (!isPlainRecord(state.secretBase) || typeof state.secretBase.revealed !== "boolean") {
    violations.push({
      code: "INVALID_SECRET_BASE",
      message: "GameState.secretBase must be an object with boolean revealed.",
    });
  }
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) {
    violations.push({
      code: "INVALID_REVISION",
      message: "Authoritative revision must be a non-negative safe integer.",
    });
  }
  if (!Number.isSafeInteger(state.turn) || state.turn < 1) {
    violations.push({
      code: "INVALID_TURN",
      message: "Game turn must be a safe integer >= 1.",
    });
  }

  if (
    state.activeTurnRole !== undefined &&
    (typeof state.activeTurnRole !== "string" || !VALID_ROLES.has(state.activeTurnRole))
  ) {
    violations.push({
      code: "INVALID_ACTIVE_TURN_ROLE",
      message: `GameState.activeTurnRole must be a valid Role (got "${String(state.activeTurnRole)}").`,
    });
  }

  try {
    restoreRng(state.rng);
  } catch (err) {
    violations.push({
      code: "INVALID_RNG_STATE",
      message: err instanceof Error ? err.message : "GameState.rng is invalid.",
    });
  }

  if (state.events !== undefined) {
    if (!Array.isArray(state.events)) {
      violations.push({
        code: "INVALID_EVENTS",
        message: "GameState.events must be an array when present.",
      });
    } else {
      let prevSeq = 0;
      for (const rawEvt of state.events) {
        if (!isPlainRecord(rawEvt)) {
          violations.push({
            code: "EVENT_INVALID_SHAPE",
            message: "Each GameState.events entry must be a plain object.",
          });
          break;
        }
        const seq = rawEvt["seq"];
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= prevSeq) {
          violations.push({
            code: "EVENT_SEQ_NOT_MONOTONIC",
            message: `Event sequence numbers must be strictly monotonically increasing positive safe integers (got ${String(seq)} after ${prevSeq}).`,
          });
          break;
        }
        if (
          typeof rawEvt["id"] !== "string" ||
          rawEvt["id"].length === 0 ||
          typeof rawEvt["kind"] !== "string" ||
          rawEvt["kind"].length === 0 ||
          typeof rawEvt["phase"] !== "string" ||
          rawEvt["phase"].length === 0 ||
          typeof rawEvt["turn"] !== "number" ||
          !Number.isSafeInteger(rawEvt["turn"]) ||
          rawEvt["turn"] < 1 ||
          (rawEvt["actorRole"] !== null &&
            (typeof rawEvt["actorRole"] !== "string" || !VALID_ROLES.has(rawEvt["actorRole"]))) ||
          (rawEvt["visibility"] !== "public" &&
            (typeof rawEvt["visibility"] !== "string" || !VALID_ROLES.has(rawEvt["visibility"]))) ||
          !isPlainRecord(rawEvt["payload"])
        ) {
          violations.push({
            code: "EVENT_INVALID_SHAPE",
            message: `Event at seq ${seq} has invalid metadata or non-object payload.`,
          });
          break;
        }
        prevSeq = seq;
      }
    }
  }

  if (state.viewRevisions !== undefined) {
    if (!isPlainRecord(state.viewRevisions)) {
      violations.push({
        code: "INVALID_VIEW_REVISION",
        message: "viewRevisions must be an object.",
      });
    } else {
      for (const role of ["insurgent", "hegemony"] as const) {
        const rev = state.viewRevisions[role];
        if (!Number.isSafeInteger(rev) || rev < 0) {
          violations.push({
            code: "INVALID_VIEW_REVISION",
            message: `viewRevisions.${role} must be a non-negative safe integer.`,
          });
        }
      }
    }
  }

  if (state.frameStack !== undefined && !Array.isArray(state.frameStack)) {
    violations.push({
      code: "FRAME_INVALID_STACK",
      message: "GameState.frameStack must be an array when present.",
    });
  }
  const frameStack = Array.isArray(state.frameStack) ? state.frameStack : [];
  const seenFrameIds = new Set<string>();
  for (const frame of frameStack) {
    const rawFrame: unknown = frame;
    if (!isPlainRecord(rawFrame)) {
      violations.push({
        code: "FRAME_INVALID_SHAPE",
        message: "ResolutionFrame entry must be a plain object.",
      });
      continue;
    }
    if (typeof frame.kind !== "string" || !VALID_FRAME_KINDS.has(frame.kind)) {
      violations.push({
        code: "FRAME_UNKNOWN_KIND",
        message: `ResolutionFrame has unknown kind "${String(frame.kind)}".`,
      });
    }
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
    if (frame.kind === "operative_combat" && isPlainRecord(frame.pendingWoundAllocations)) {
      for (const [k, v] of Object.entries(frame.pendingWoundAllocations)) {
        if (!isBoundedWoundCount(v)) {
          violations.push({
            code: "FRAME_INVALID_BOUNDED_INT",
            message: `OperativeCombatFrame.pendingWoundAllocations["${k}"] must be a safe integer in [0, 100].`,
            entityIds: [frame.frameId],
          });
        }
      }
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
    if (Array.isArray(state.pendingDecisions)) {
      const windowPrompts =
        state.activeDecisionWindow.mode === "single"
          ? isPlainRecord(state.activeDecisionWindow.prompt)
            ? [state.activeDecisionWindow.prompt]
            : []
          : Array.isArray(state.activeDecisionWindow.prompts)
            ? state.activeDecisionWindow.prompts
            : [];
      if (state.pendingDecisions.length === 0) {
        violations.push({
          code: "DECISION_WINDOW_PENDING_MISMATCH",
          message: "Active decision window requires non-empty pendingDecisions.",
        });
      } else if (state.pendingDecisions.length !== windowPrompts.length) {
        violations.push({
          code: "DECISION_WINDOW_PENDING_MISMATCH",
          message: "pendingDecisions count does not match activeDecisionWindow prompts.",
        });
      } else {
        const consumedWindowIndices = new Set<number>();
        for (let i = 0; i < state.pendingDecisions.length; i += 1) {
          const pd: unknown = state.pendingDecisions[i];
          if (
            !isPlainRecord(pd) ||
            typeof pd["role"] !== "string" ||
            typeof pd["kind"] !== "string" ||
            typeof pd["promptId"] !== "string"
          ) {
            violations.push({
              code: "DECISION_WINDOW_PENDING_MISMATCH",
              message: `pendingDecisions[${i}] must be a valid decision object.`,
            });
            continue;
          }
          const matchIdx = windowPrompts.findIndex(
            (p, idx) =>
              !consumedWindowIndices.has(idx) &&
              isPlainRecord(p) &&
              p["role"] === pd["role"] &&
              p["kind"] === pd["kind"] &&
              p["promptId"] === pd["promptId"],
          );
          if (matchIdx === -1) {
            violations.push({
              code: "DECISION_WINDOW_PENDING_MISMATCH",
              message: `pendingDecision (${String(pd["role"])}:${String(pd["kind"])}:${String(pd["promptId"])}) does not match an unmatched prompt in activeDecisionWindow.`,
            });
          } else {
            consumedWindowIndices.add(matchIdx);
          }
        }
      }
    }
  } else if (state.board !== undefined && Array.isArray(state.pendingDecisions) && state.pendingDecisions.length > 0) {
    violations.push({
      code: "PHASE1_MISSING_DECISION_WINDOW",
      message: "Phase 1 state has pendingDecisions without an activeDecisionWindow.",
    });
  }

  if (state.actionDeck !== undefined) {
    const deckWellFormed = checkDeckConservation(
      state.actionDeck,
      options.expectedDeckMultiset,
      violations,
    );

    if (deckWellFormed) {
      const hasResolvingOrReserved =
        state.actionDeck.resolving.length > 0 ||
        Object.values(state.actionDeck.reservedBonusBatches).some((cards) => cards.length > 0);
      if (hasResolvingOrReserved && !frameStack.some((f) => MISSION_DECK_ACTIVE_FRAMES.has(f.kind))) {
        violations.push({
          code: "DECK_STRANDED_RESOLVING_CARDS",
          message:
            "Action deck has resolving or reservedBonusBatches cards without an active mission frame.",
        });
      }
    }
  } else if (state.board !== undefined || options.expectedDeckMultiset !== undefined) {
    violations.push({
      code: "MISSING_ACTION_DECK",
      message: "GameState.actionDeck is required whenever board or expectedDeckMultiset is present.",
    });
  }

  if (state.revealGrants !== undefined) {
    if (!Array.isArray(state.revealGrants)) {
      violations.push({
        code: "REVEAL_GRANT_INVALID",
        message: "GameState.revealGrants must be an array when present.",
      });
    } else {
      const seenGrantIds = new Set<string>();
      for (const rawGrant of state.revealGrants) {
        if (!isPlainRecord(rawGrant)) {
          violations.push({
            code: "REVEAL_GRANT_INVALID",
            message: "Each RevealGrant must be a plain object.",
          });
          continue;
        }
        const id = rawGrant["id"];
        const targetEntityId = rawGrant["targetEntityId"];
        const viewerRole = rawGrant["viewerRole"];
        const expiry = rawGrant["expiry"];
        if (typeof id !== "string" || id.length === 0) {
          violations.push({
            code: "REVEAL_GRANT_INVALID",
            message: "RevealGrant.id must be a non-empty string.",
          });
        } else if (seenGrantIds.has(id)) {
          violations.push({
            code: "REVEAL_GRANT_DUPLICATE_ID",
            message: `Duplicate RevealGrant id "${id}".`,
            entityIds: [id],
          });
        } else {
          seenGrantIds.add(id);
        }
        if (typeof targetEntityId !== "string" || targetEntityId.length === 0) {
          violations.push({
            code: "REVEAL_GRANT_INVALID_TARGET",
            message: "RevealGrant.targetEntityId must be a non-empty string.",
          });
        }
        if (typeof viewerRole !== "string" || !VALID_ROLES.has(viewerRole)) {
          violations.push({
            code: "REVEAL_GRANT_INVALID",
            message: `RevealGrant.viewerRole is invalid: "${String(viewerRole)}".`,
          });
        }
        if (!isPlainRecord(expiry) || typeof expiry["kind"] !== "string") {
          violations.push({
            code: "REVEAL_GRANT_INVALID",
            message: "RevealGrant.expiry must be a plain object with a valid kind.",
          });
        } else {
          const kind = expiry["kind"];
          if (kind === "permanent") {
            // valid
          } else if (kind === "end_of_combat") {
            if (typeof expiry["combatId"] !== "string" || expiry["combatId"].length === 0) {
              violations.push({
                code: "REVEAL_GRANT_INVALID",
                message: "end_of_combat RevealGrant must specify a non-empty combatId.",
              });
            }
          } else if (kind === "end_of_search") {
            if (typeof expiry["searchId"] !== "string" || expiry["searchId"].length === 0) {
              violations.push({
                code: "REVEAL_GRANT_INVALID",
                message: "end_of_search RevealGrant must specify a non-empty searchId.",
              });
            }
          } else if (kind === "end_of_turn") {
            if (
              typeof expiry["turn"] !== "number" ||
              !Number.isSafeInteger(expiry["turn"]) ||
              expiry["turn"] < 1
            ) {
              violations.push({
                code: "REVEAL_GRANT_INVALID",
                message: "end_of_turn RevealGrant must specify a safe integer turn >= 1.",
              });
            }
          } else {
            violations.push({
              code: "REVEAL_GRANT_INVALID",
              message: `Unknown RevealGrant expiry kind "${kind}".`,
            });
          }
        }
      }
    }
  }

  if (state.lastKnownByRole !== undefined) {
    if (!isPlainRecord(state.lastKnownByRole)) {
      violations.push({
        code: "LAST_KNOWN_INVALID",
        message: "GameState.lastKnownByRole must be a plain object when present.",
      });
    } else {
      for (const k of Object.keys(state.lastKnownByRole)) {
        if (!VALID_ROLES.has(k)) {
          violations.push({
            code: "LAST_KNOWN_INVALID",
            message: `GameState.lastKnownByRole contains unknown role key "${k}".`,
          });
        }
      }
      for (const role of ["insurgent", "hegemony"] as const) {
        const list = state.lastKnownByRole[role];
        if (!Array.isArray(list)) {
          violations.push({
            code: "LAST_KNOWN_INVALID",
            message: `GameState.lastKnownByRole.${role} must be an array.`,
          });
          continue;
        }
        const maxViewerSeq = countVisibleEventsForRole(state.events, role);
        const hiddenBaseLoc =
          isPlainRecord(state.secretBase) &&
          !state.secretBase.revealed &&
          role !== "insurgent" &&
          typeof state.secretBase.locationId === "string" &&
          state.secretBase.locationId.length > 0
            ? state.secretBase.locationId
            : null;
        const seenEntities = new Set<string>();
        for (const rawSnap of list) {
          if (!isPlainRecord(rawSnap)) {
            violations.push({
              code: "LAST_KNOWN_INVALID",
              message: `lastKnownByRole.${role} contains a non-object snapshot.`,
            });
            continue;
          }
          const entityId = rawSnap["entityId"];
          const observedTurn = rawSnap["observedTurn"];
          const observedSeq = rawSnap["observedSeq"];
          const observedEnviron = rawSnap["observedEnviron"];
          const disclosedFacts = rawSnap["disclosedFacts"];
          if (typeof entityId !== "string" || entityId.length === 0) {
            violations.push({
              code: "LAST_KNOWN_INVALID_ENTITY",
              message: `lastKnownByRole.${role} snapshot missing valid entityId.`,
            });
          } else if (seenEntities.has(entityId)) {
            violations.push({
              code: "LAST_KNOWN_DUPLICATE_ENTITY",
              message: `lastKnownByRole.${role} has duplicate snapshot for entity "${entityId}".`,
              entityIds: [entityId],
            });
          } else {
            seenEntities.add(entityId);
          }
          if (
            typeof observedTurn !== "number" ||
            !Number.isSafeInteger(observedTurn) ||
            observedTurn < 1 ||
            (Number.isSafeInteger(state.turn) && observedTurn > state.turn)
          ) {
            violations.push({
              code: "LAST_KNOWN_INVALID_TURN",
              message: `lastKnownByRole.${role} snapshot has out-of-bounds observedTurn (${String(observedTurn)}).`,
            });
          }
          if (
            typeof observedSeq !== "number" ||
            !Number.isSafeInteger(observedSeq) ||
            observedSeq < 0 ||
            observedSeq > maxViewerSeq
          ) {
            violations.push({
              code: "LAST_KNOWN_SEQ_OUT_OF_BOUNDS",
              message: `lastKnownByRole.${role} snapshot observedSeq (${String(observedSeq)}) exceeds viewer event count (${maxViewerSeq}).`,
            });
          }
          if (
            observedEnviron !== null &&
            (typeof observedEnviron !== "string" || observedEnviron.length === 0)
          ) {
            violations.push({
              code: "LAST_KNOWN_INVALID_ENVIRON",
              message: `lastKnownByRole.${role} snapshot has invalid observedEnviron.`,
            });
          }
          if (!isPlainRecord(disclosedFacts)) {
            violations.push({
              code: "LAST_KNOWN_INVALID_FACTS",
              message: `lastKnownByRole.${role} snapshot disclosedFacts must be a plain object.`,
            });
          } else {
            for (const [fk, fv] of Object.entries(disclosedFacts)) {
              if (!ALLOWED_LAST_KNOWN_FACT_KEYS.has(fk)) {
                violations.push({
                  code: "LAST_KNOWN_UNAUTHORIZED_FACT",
                  message: `lastKnownByRole.${role} snapshot contains unauthorized disclosedFact key "${fk}".`,
                });
              }
              if (
                fv !== null &&
                typeof fv !== "boolean" &&
                typeof fv !== "number" &&
                typeof fv !== "string"
              ) {
                violations.push({
                  code: "LAST_KNOWN_INVALID_FACTS",
                  message: `lastKnownByRole.${role} snapshot disclosedFact "${fk}" must be a primitive value.`,
                });
              } else if (typeof fv === "number" && !Number.isFinite(fv)) {
                violations.push({
                  code: "LAST_KNOWN_INVALID_FACTS",
                  message: `lastKnownByRole.${role} snapshot disclosedFact "${fk}" must be finite.`,
                });
              } else if (
                typeof fv === "string" &&
                hiddenBaseLoc !== null &&
                (fv === hiddenBaseLoc ||
                  new RegExp(`(?<![A-Za-z0-9_-])${hiddenBaseLoc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_-])`).test(fv))
              ) {
                violations.push({
                  code: "LAST_KNOWN_UNAUTHORIZED_FACT",
                  message: `lastKnownByRole.${role} snapshot disclosedFact "${fk}" leaks unrevealed secret base location.`,
                });
              }
            }
          }
        }
      }
    }
  }

  if (state.board !== undefined) {
    const board = state.board;

    if (
      !isPlainRecord(board) ||
      !isPlainRecord(board.allocators) ||
      !isPlainRecord(board.planets) ||
      !isPlainRecord(board.environs) ||
      !isPlainRecord(board.units) ||
      !isPlainRecord(board.operatives) ||
      !isPlainRecord(board.possessions) ||
      !isPlainRecord(board.transports) ||
      !isPlainRecord(board.missionGroups) ||
      !isPlainRecord(board.intelObjective) ||
      !Number.isInteger(board.turnLimit) ||
      board.turnLimit < 1
    ) {
      violations.push({
        code: "BOARD_MALFORMED",
        message: "GameState.board is missing required Phase 1 structures.",
      });
      return { ok: false, violations };
    }

    if (!VALID_STAR_SYSTEM_PHASES.has(board.activeTurnPhase)) {
      violations.push({
        code: "BOARD_INVALID_PHASE",
        message: `board.activeTurnPhase has invalid value "${String(board.activeTurnPhase)}".`,
      });
    }

    // Allocators check (all 5 required sequence allocators must exist and be non-negative safe integers)
    for (const key of REQUIRED_ALLOCATOR_KEYS) {
      const val = (board.allocators as unknown as Record<string, unknown>)[key];
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
        violations.push({
          code: "INVALID_ALLOCATOR",
          message: `Required sequence allocator "${key}" must be a non-negative safe integer.`,
        });
      }
    }
    for (const [key, val] of Object.entries(board.allocators)) {
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0) {
        violations.push({
          code: "INVALID_ALLOCATOR",
          message: `Sequence allocator "${key}" must be a non-negative safe integer.`,
        });
      }
    }

    // Validate allocator bounds against existing events, prompts, frames, revealGrants, and allocated entity IDs
    if (Array.isArray(state.events)) {
      for (const evt of state.events) {
        if (isPlainRecord(evt)) {
          if (
            typeof evt["seq"] === "number" &&
            Number.isSafeInteger(evt["seq"]) &&
            board.allocators.nextEventSeq <= evt["seq"]
          ) {
            violations.push({
              code: "ALLOCATOR_BOUND_VIOLATION",
              message: `board.allocators.nextEventSeq (${board.allocators.nextEventSeq}) must exceed existing event seq ${evt["seq"]}.`,
            });
            break;
          }
          if (typeof evt["id"] === "string") {
            const parsedEvt = parseAllocatedSuffix(evt["id"], /^evt_(?:undo_)?([0-9]+)$/);
            if (parsedEvt !== null && board.allocators.nextEventSeq <= parsedEvt) {
              violations.push({
                code: "ALLOCATOR_BOUND_VIOLATION",
                message: `board.allocators.nextEventSeq (${board.allocators.nextEventSeq}) must exceed allocated event id "${evt["id"]}".`,
              });
              break;
            }
          }
        }
      }
    }

    if (state.activeDecisionWindow !== undefined && state.activeDecisionWindow !== null) {
      const activePrompts =
        state.activeDecisionWindow.mode === "single"
          ? isPlainRecord(state.activeDecisionWindow.prompt)
            ? [state.activeDecisionWindow.prompt]
            : []
          : Array.isArray(state.activeDecisionWindow.prompts)
            ? state.activeDecisionWindow.prompts
            : [];
      for (const p of activePrompts) {
        if (isPlainRecord(p) && typeof p["promptId"] === "string") {
          const parsedPrompt = parseAllocatedSuffix(
            p["promptId"],
            /^prompt_(?:undo_)?([0-9]+)$/,
          );
          if (parsedPrompt !== null && board.allocators.nextPromptSeq <= parsedPrompt) {
            violations.push({
              code: "ALLOCATOR_BOUND_VIOLATION",
              message: `board.allocators.nextPromptSeq (${board.allocators.nextPromptSeq}) must exceed allocated promptId "${p["promptId"]}".`,
            });
          }
        }
      }
    }

    for (const frame of frameStack) {
      if (isPlainRecord(frame) && typeof frame["frameId"] === "string") {
        const parsedFrame = parseAllocatedSuffix(
          frame["frameId"],
          /^(?:frame|phase_prompt)_([0-9]+)$/,
        );
        if (parsedFrame !== null && board.allocators.nextFrameSeq <= parsedFrame) {
          violations.push({
            code: "ALLOCATOR_BOUND_VIOLATION",
            message: `board.allocators.nextFrameSeq (${board.allocators.nextFrameSeq}) must exceed allocated frameId "${frame["frameId"]}".`,
          });
        }
      }
    }

    if (Array.isArray(state.revealGrants)) {
      for (const grant of state.revealGrants) {
        if (isPlainRecord(grant)) {
          if (typeof grant["id"] === "string") {
            const parsedGrant = parseAllocatedSuffix(grant["id"], /^grant_([0-9]+)$/);
            if (parsedGrant !== null && board.allocators.nextGrantSeq <= parsedGrant) {
              violations.push({
                code: "ALLOCATOR_BOUND_VIOLATION",
                message: `board.allocators.nextGrantSeq (${board.allocators.nextGrantSeq}) must exceed allocated grant id "${grant["id"]}".`,
              });
            }
          }
          if (
            typeof grant["targetEntityId"] === "string" &&
            grant["targetEntityId"].length > 0 &&
            !isKnownBoardEntityId(board, grant["targetEntityId"])
          ) {
            violations.push({
              code: "REVEAL_GRANT_INVALID_TARGET",
              message: `RevealGrant targetEntityId "${grant["targetEntityId"]}" does not exist on board.`,
              entityIds: [grant["targetEntityId"]],
            });
          }
        }
      }
    }

    // Validate lastKnownByRole board references
    if (isPlainRecord(state.lastKnownByRole)) {
      const lastKnownMap = state.lastKnownByRole as Record<string, unknown>;
      for (const role of ["insurgent", "hegemony"] as const) {
        const snaps: unknown = lastKnownMap[role];
        if (!Array.isArray(snaps)) {
          continue;
        }
        for (const snap of snaps as unknown[]) {
          if (!isPlainRecord(snap)) {
            continue;
          }
          const eid = snap["entityId"];
          if (typeof eid === "string" && eid.length > 0 && !isKnownBoardEntityId(board, eid)) {
            violations.push({
              code: "LAST_KNOWN_INVALID_ENTITY",
              message: `lastKnownByRole.${role} references unknown entity "${eid}".`,
              entityIds: [eid],
            });
          }
          const envId = snap["observedEnviron"];
          if (typeof envId === "string" && board.environs[envId] === undefined) {
            violations.push({
              code: "LAST_KNOWN_INVALID_ENVIRON",
              message: `lastKnownByRole.${role} references unknown environ "${envId}".`,
              entityIds: [envId],
            });
          }
          if (
            typeof eid === "string" &&
            isPlainRecord(snap["disclosedFacts"]) &&
            snap["disclosedFacts"]["templateId"] !== undefined
          ) {
            const unit = board.units[eid];
            if (unit === undefined || snap["disclosedFacts"]["templateId"] !== unit.templateId) {
              violations.push({
                code: "LAST_KNOWN_UNAUTHORIZED_FACT",
                message: `lastKnownByRole.${role} templateId fact for "${eid}" does not match authoritative unit template.`,
                entityIds: [eid],
              });
            }
          }
        }
      }
    }

    // Check nextEntitySeq bounds across allocated dynamic entities
    const checkEntityAllocatorId = (id: string): void => {
      const parsed = parseAllocatedSuffix(id, /^(?:unit|mg|reinf|mod)_([0-9]+)$/);
      if (parsed !== null && board.allocators.nextEntitySeq <= parsed) {
        violations.push({
          code: "ALLOCATOR_BOUND_VIOLATION",
          message: `board.allocators.nextEntitySeq (${board.allocators.nextEntitySeq}) must exceed allocated entity id "${id}".`,
          entityIds: [id],
        });
      }
    };
    for (const id of Object.keys(board.units)) checkEntityAllocatorId(id);
    for (const id of Object.keys(board.missionGroups)) checkEntityAllocatorId(id);
    if (Array.isArray(board.queuedReinforcements)) {
      for (const qr of board.queuedReinforcements) {
        if (isPlainRecord(qr) && typeof qr["id"] === "string") {
          checkEntityAllocatorId(qr["id"]);
        }
      }
    }

    // Reinforcement queue & auxiliary Phase 1 board collections check
    if (!Array.isArray(board.queuedReinforcements)) {
      violations.push({
        code: "INVALID_REINFORCEMENT_QUEUE",
        message: "board.queuedReinforcements must be an array.",
      });
    } else {
      for (const qr of board.queuedReinforcements) {
        if (
          !isPlainRecord(qr) ||
          typeof qr["id"] !== "string" ||
          qr["id"].length === 0 ||
          typeof qr["role"] !== "string" ||
          !VALID_ROLES.has(qr["role"]) ||
          typeof qr["unitTemplateId"] !== "string" ||
          qr["unitTemplateId"].length === 0 ||
          typeof qr["count"] !== "number" ||
          !Number.isSafeInteger(qr["count"]) ||
          qr["count"] < 1 ||
          (qr["source"] !== "turn" && qr["source"] !== "rebellion")
        ) {
          violations.push({
            code: "INVALID_REINFORCEMENT_QUEUE",
            message: "board.queuedReinforcements contains a malformed entry.",
          });
          break;
        }
      }
    }

    if (!Array.isArray(board.oncePerGameCreaturesUsed)) {
      violations.push({
        code: "BOARD_MALFORMED",
        message: "board.oncePerGameCreaturesUsed must be an array.",
      });
    }
    if (
      !isPlainRecord(board.itemRespondOptOutsByRole) ||
      !Array.isArray(board.itemRespondOptOutsByRole["insurgent"]) ||
      !Array.isArray(board.itemRespondOptOutsByRole["hegemony"])
    ) {
      violations.push({
        code: "BOARD_MALFORMED",
        message: "board.itemRespondOptOutsByRole must map both roles to string arrays.",
      });
    }
    if (
      !isPlainRecord(board.startingOperativeCountByRole) ||
      typeof board.startingOperativeCountByRole["insurgent"] !== "number" ||
      !Number.isSafeInteger(board.startingOperativeCountByRole["insurgent"]) ||
      board.startingOperativeCountByRole["insurgent"] < 0 ||
      typeof board.startingOperativeCountByRole["hegemony"] !== "number" ||
      !Number.isSafeInteger(board.startingOperativeCountByRole["hegemony"]) ||
      board.startingOperativeCountByRole["hegemony"] < 0
    ) {
      violations.push({
        code: "BOARD_MALFORMED",
        message: "board.startingOperativeCountByRole must map both roles to non-negative safe integers.",
      });
    }

    // Planets & Environs referential integrity, enum membership, and reciprocal ownership
    const environIdsSet = new Set(Object.keys(board.environs));
    const planetIdsSet = new Set(Object.keys(board.planets));
    const environOwnerPlanet = new Map<string, string>();

    for (const [planetKey, planet] of Object.entries(board.planets)) {
      if (!isPlainRecord(planet)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Planet entry "${planetKey}" must be a plain object.`,
        });
        continue;
      }
      if (planet.id !== planetKey) {
        violations.push({
          code: "PLANET_KEY_MISMATCH",
          message: `Planet key "${planetKey}" does not match planet.id "${planet.id}".`,
          entityIds: [planet.id],
        });
      }
      if (!VALID_PLANET_CONTROL_STATES.has(planet.controlState)) {
        violations.push({
          code: "PLANET_INVALID_ENUM",
          message: `Planet "${planet.id}" has invalid controlState "${String(planet.controlState)}".`,
          entityIds: [planet.id],
        });
      }
      if (!VALID_LOYALTY_LEVELS.has(planet.loyalty)) {
        violations.push({
          code: "PLANET_INVALID_ENUM",
          message: `Planet "${planet.id}" has invalid loyalty "${String(planet.loyalty)}".`,
          entityIds: [planet.id],
        });
      }
      if (!VALID_PDB_LEVELS.has(planet.pdbLevel)) {
        violations.push({
          code: "PLANET_INVALID_ENUM",
          message: `Planet "${planet.id}" has invalid pdbLevel "${String(planet.pdbLevel)}".`,
          entityIds: [planet.id],
        });
      }
      if (!VALID_PDB_STATUSES.has(planet.pdbStatus)) {
        violations.push({
          code: "PLANET_INVALID_ENUM",
          message: `Planet "${planet.id}" has invalid pdbStatus "${String(planet.pdbStatus)}".`,
          entityIds: [planet.id],
        });
      }
      if (typeof planet.coupMarker !== "boolean") {
        violations.push({
          code: "PLANET_INVALID_ENUM",
          message: `Planet "${planet.id}" coupMarker must be boolean.`,
          entityIds: [planet.id],
        });
      }
      if (!Array.isArray(planet.environIds)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Planet "${planet.id}" environIds must be an array.`,
          entityIds: [planet.id],
        });
        continue;
      }
      const seenPlanetEnvs = new Set<string>();
      for (const envId of planet.environIds) {
        if (!environIdsSet.has(envId)) {
          violations.push({
            code: "PLANET_MISSING_ENVIRON",
            message: `Planet "${planet.id}" references missing environ "${envId}".`,
            entityIds: [planet.id, envId],
          });
          continue;
        }
        if (seenPlanetEnvs.has(envId)) {
          violations.push({
            code: "PLANET_DUPLICATE_ENVIRON",
            message: `Planet "${planet.id}" lists duplicate environ "${envId}".`,
            entityIds: [planet.id, envId],
          });
        }
        seenPlanetEnvs.add(envId);
        const existingOwner = environOwnerPlanet.get(envId);
        if (existingOwner !== undefined && existingOwner !== planet.id) {
          violations.push({
            code: "ENVIRON_MULTIPLE_PLANETS",
            message: `Environ "${envId}" is claimed by multiple planets ("${existingOwner}" and "${planet.id}").`,
            entityIds: [envId, existingOwner, planet.id],
          });
        } else {
          environOwnerPlanet.set(envId, planet.id);
        }
        const envObj = board.environs[envId];
        if (envObj !== undefined && envObj.planetId !== planet.id) {
          violations.push({
            code: "PLANET_ENVIRON_OWNERSHIP_MISMATCH",
            message: `Planet "${planet.id}" lists environ "${envId}", but environ.planetId is "${envObj.planetId}".`,
            entityIds: [planet.id, envId],
          });
        }
      }
      if (
        planet.popularSurgeEnvironId !== null &&
        !seenPlanetEnvs.has(planet.popularSurgeEnvironId)
      ) {
        violations.push({
          code: "PLANET_INVALID_POPULAR_SURGE",
          message: `Planet "${planet.id}" popularSurgeEnvironId "${planet.popularSurgeEnvironId}" does not belong to this planet.`,
          entityIds: [planet.id, planet.popularSurgeEnvironId],
        });
      }
    }

    for (const [envKey, env] of Object.entries(board.environs)) {
      if (!isPlainRecord(env)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Environ entry "${envKey}" must be a plain object.`,
        });
        continue;
      }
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
      } else if (environOwnerPlanet.get(env.id) !== env.planetId) {
        violations.push({
          code: "PLANET_ENVIRON_OWNERSHIP_MISMATCH",
          message: `Environ "${env.id}" references planet "${env.planetId}", which does not list it in environIds.`,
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

    // Units placement & enum checks
    for (const [unitKey, unit] of Object.entries(board.units)) {
      if (!isPlainRecord(unit)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Unit entry "${unitKey}" must be a plain object.`,
        });
        continue;
      }
      if (unit.id !== unitKey) {
        violations.push({
          code: "UNIT_KEY_MISMATCH",
          message: `Unit key "${unitKey}" does not match unit.id "${unit.id}".`,
          entityIds: [unit.id],
        });
      }
      if (!VALID_ROLES.has(unit.role)) {
        violations.push({
          code: "UNIT_INVALID_ENUM",
          message: `Unit "${unit.id}" has invalid role "${String(unit.role)}".`,
          entityIds: [unit.id],
        });
      }
      if (!VALID_UNIT_STATUSES.has(unit.status)) {
        violations.push({
          code: "UNIT_INVALID_ENUM",
          message: `Unit "${unit.id}" has invalid status "${String(unit.status)}".`,
          entityIds: [unit.id],
        });
      }
      if (typeof unit.revealed !== "boolean") {
        violations.push({
          code: "UNIT_INVALID_ENUM",
          message: `Unit "${unit.id}" revealed must be boolean.`,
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

    // Operatives placement, enum, transport, and guard checks
    const operativeIdsSet = new Set(Object.keys(board.operatives));
    const transportIdsSet = new Set(Object.keys(board.transports));
    for (const [opKey, op] of Object.entries(board.operatives)) {
      if (!isPlainRecord(op)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Operative entry "${opKey}" must be a plain object.`,
        });
        continue;
      }
      if (op.id !== opKey) {
        violations.push({
          code: "OPERATIVE_KEY_MISMATCH",
          message: `Operative key "${opKey}" does not match op.id "${op.id}".`,
          entityIds: [op.id],
        });
      }
      if (!VALID_ROLES.has(op.role)) {
        violations.push({
          code: "OPERATIVE_INVALID_ENUM",
          message: `Operative "${op.id}" has invalid role "${String(op.role)}".`,
          entityIds: [op.id],
        });
      }
      if (!VALID_OPERATIVE_LANES.has(op.lane)) {
        violations.push({
          code: "OPERATIVE_INVALID_ENUM",
          message: `Operative "${op.id}" has invalid lane "${String(op.lane)}".`,
          entityIds: [op.id],
        });
      }
      if (!Number.isSafeInteger(op.wounds) || op.wounds < 0) {
        violations.push({
          code: "OPERATIVE_INVALID_WOUNDS",
          message: `Operative "${op.id}" has invalid wounds value.`,
          entityIds: [op.id],
        });
      }
      if (Array.isArray(op.activeModifiers)) {
        for (const mod of op.activeModifiers) {
          if (isPlainRecord(mod) && typeof mod["id"] === "string") {
            checkEntityAllocatorId(mod["id"]);
          }
        }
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

      // Transport reference validation
      if (op.transportId !== null) {
        if (!transportIdsSet.has(op.transportId)) {
          violations.push({
            code: "OPERATIVE_INVALID_TRANSPORT",
            message: `Operative "${op.id}" references missing transport "${op.transportId}".`,
            entityIds: [op.id, op.transportId],
          });
        } else {
          const tr = board.transports[op.transportId]!;
          if (op.lane === "eliminated" || op.lane === "reserve") {
            violations.push({
              code: "OPERATIVE_INVALID_TRANSPORT",
              message: `Operative "${op.id}" in lane "${op.lane}" must not hold transport "${op.transportId}".`,
              entityIds: [op.id, op.transportId],
            });
          } else if (tr.zone === "deck" || tr.zone === "removed") {
            violations.push({
              code: "OPERATIVE_INVALID_TRANSPORT",
              message: `Operative "${op.id}" references transport "${op.transportId}" in zone "${tr.zone}".`,
              entityIds: [op.id, op.transportId],
            });
          }
        }
      }

      // Prisoner guard reference validation
      if (op.guardedById !== null) {
        if (op.lane !== "prisoner" && op.lane !== "in_transit") {
          violations.push({
            code: "OPERATIVE_INVALID_GUARD",
            message: `Non-prisoner operative "${op.id}" (lane "${op.lane}") must have guardedById === null.`,
            entityIds: [op.id, op.guardedById],
          });
        } else {
          const guardOp = board.operatives[op.guardedById];
          const guardUnit = board.units[op.guardedById];
          if (guardOp === undefined && guardUnit === undefined) {
            violations.push({
              code: "OPERATIVE_INVALID_GUARD",
              message: `Prisoner "${op.id}" references missing guard "${op.guardedById}".`,
              entityIds: [op.id, op.guardedById],
            });
          } else if (guardOp !== undefined) {
            const validGuardLane =
              guardOp.lane === "military_stack" ||
              guardOp.lane === "mission_stack" ||
              guardOp.lane === "in_transit";
            if (
              guardOp.role === op.role ||
              !validGuardLane ||
              (op.lane === "prisoner" &&
                guardOp.lane !== "in_transit" &&
                guardOp.environId !== op.environId)
            ) {
              violations.push({
                code: "OPERATIVE_INVALID_GUARD",
                message: `Prisoner "${op.id}" has invalid operative guard "${op.guardedById}".`,
                entityIds: [op.id, op.guardedById],
              });
            }
          } else if (guardUnit !== undefined) {
            const validUnitStatus =
              guardUnit.status === "on_map" || guardUnit.status === "in_transit";
            if (
              guardUnit.role === op.role ||
              !validUnitStatus ||
              (op.lane === "prisoner" &&
                guardUnit.status === "on_map" &&
                guardUnit.environId !== op.environId)
            ) {
              violations.push({
                code: "OPERATIVE_INVALID_GUARD",
                message: `Prisoner "${op.id}" has invalid military unit guard "${op.guardedById}".`,
                entityIds: [op.id, op.guardedById],
              });
            }
          }
        }
      }
    }

    // Possessions ownership & enum checks
    for (const [posKey, pos] of Object.entries(board.possessions)) {
      if (!isPlainRecord(pos)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Possession entry "${posKey}" must be a plain object.`,
        });
        continue;
      }
      if (pos.id !== posKey) {
        violations.push({
          code: "POSSESSION_KEY_MISMATCH",
          message: `Possession key "${posKey}" does not match pos.id "${pos.id}".`,
          entityIds: [pos.id],
        });
      }
      if (!VALID_POSSESSION_ZONES.has(pos.zone)) {
        violations.push({
          code: "POSSESSION_INVALID_ENUM",
          message: `Possession "${pos.id}" has invalid zone "${String(pos.zone)}".`,
          entityIds: [pos.id],
        });
      }
      if (pos.zone === "confiscated") {
        if (pos.confiscatedByRole === null || !VALID_ROLES.has(pos.confiscatedByRole)) {
          violations.push({
            code: "POSSESSION_INVALID_ENUM",
            message: `Confiscated possession "${pos.id}" must have a valid confiscatedByRole.`,
            entityIds: [pos.id],
          });
        }
      } else if (pos.confiscatedByRole !== null && !VALID_ROLES.has(pos.confiscatedByRole)) {
        violations.push({
          code: "POSSESSION_INVALID_ENUM",
          message: `Possession "${pos.id}" has invalid confiscatedByRole "${String(pos.confiscatedByRole)}".`,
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

    // Transports placement, enum, and owner checks
    for (const [trKey, tr] of Object.entries(board.transports)) {
      if (!isPlainRecord(tr)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `Transport entry "${trKey}" must be a plain object.`,
        });
        continue;
      }
      if (tr.id !== trKey) {
        violations.push({
          code: "TRANSPORT_KEY_MISMATCH",
          message: `Transport key "${trKey}" does not match tr.id "${tr.id}".`,
          entityIds: [tr.id],
        });
      }
      if (!VALID_ROLES.has(tr.role)) {
        violations.push({
          code: "TRANSPORT_INVALID_ENUM",
          message: `Transport "${tr.id}" has invalid role "${String(tr.role)}".`,
          entityIds: [tr.id],
        });
      }
      if (!VALID_TRANSPORT_ZONES.has(tr.zone)) {
        violations.push({
          code: "TRANSPORT_INVALID_ENUM",
          message: `Transport "${tr.id}" has invalid zone "${String(tr.zone)}".`,
          entityIds: [tr.id],
        });
      }
      if (tr.ownerOperativeId !== null && !operativeIdsSet.has(tr.ownerOperativeId)) {
        violations.push({
          code: "TRANSPORT_INVALID_OWNER",
          message: `Transport "${tr.id}" references missing ownerOperativeId "${tr.ownerOperativeId}".`,
          entityIds: [tr.id, tr.ownerOperativeId],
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

    // Mission groups checks (unique operative membership among active groups + enum/target refs)
    const activeMissionMembers = new Set<EntityId>();
    for (const [mgKey, mg] of Object.entries(board.missionGroups)) {
      if (!isPlainRecord(mg)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `MissionGroup entry "${mgKey}" must be a plain object.`,
        });
        continue;
      }
      if (mg.id !== mgKey) {
        violations.push({
          code: "MISSION_GROUP_KEY_MISMATCH",
          message: `MissionGroup key "${mgKey}" does not match mg.id "${mg.id}".`,
          entityIds: [mg.id],
        });
      }
      if (!VALID_ROLES.has(mg.role)) {
        violations.push({
          code: "MISSION_GROUP_INVALID_ENUM",
          message: `MissionGroup "${mg.id}" has invalid role "${String(mg.role)}".`,
          entityIds: [mg.id],
        });
      }
      if (!VALID_MISSION_CODES.has(mg.missionCode)) {
        violations.push({
          code: "MISSION_GROUP_INVALID_ENUM",
          message: `MissionGroup "${mg.id}" has invalid missionCode "${String(mg.missionCode)}".`,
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
      if (mg.targetOperativeId !== null && !operativeIdsSet.has(mg.targetOperativeId)) {
        violations.push({
          code: "MISSION_GROUP_INVALID_TARGET",
          message: `MissionGroup "${mg.id}" references missing targetOperativeId "${mg.targetOperativeId}".`,
          entityIds: [mg.id, mg.targetOperativeId],
        });
      }
      if (!Array.isArray(mg.memberIds)) {
        violations.push({
          code: "BOARD_MALFORMED",
          message: `MissionGroup "${mg.id}" memberIds must be an array.`,
          entityIds: [mg.id],
        });
        continue;
      }
      const groupMembers = new Set<EntityId>();
      for (const memberId of mg.memberIds) {
        if (!operativeIdsSet.has(memberId)) {
          violations.push({
            code: "MISSION_GROUP_INVALID_MEMBER",
            message: `MissionGroup "${mg.id}" references missing operative "${memberId}".`,
            entityIds: [mg.id, memberId],
          });
        } else {
          if (groupMembers.has(memberId)) {
            violations.push({
              code: "MISSION_GROUP_DUPLICATE_MEMBER",
              message: `Operative "${memberId}" is listed multiple times in MissionGroup "${mg.id}".`,
              entityIds: [memberId, mg.id],
            });
          }
          groupMembers.add(memberId);
          if (!mg.completed && !mg.aborted) {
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
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true };
}
