import type { CardId } from "../../core/ids.js";
import { shuffleRouted } from "../../core/rng-adapter.js";
import type { DeckZonesState, GameState } from "../../core/state.js";

function requireDeck(state: GameState): DeckZonesState {
  if (state.actionDeck === undefined) {
    throw new Error("GameState.actionDeck is required for Mission Action Deck operations.");
  }
  return state.actionDeck;
}

/**
 * Draws 1 Action Card from `drawPile` into `resolving`.
 * If `drawPile` is empty, reshuffles `discardPile` via `"deck"` stream (RUL-03).
 */
export function drawActionCard(
  state: GameState,
): { readonly state: GameState; readonly cardId: CardId | null } {
  const deck = requireDeck(state);
  let drawPile = [...deck.drawPile];
  let discardPile = [...deck.discardPile];
  let rng = state.rng;

  if (drawPile.length === 0 && discardPile.length > 0) {
    const shuffled = shuffleRouted(rng, discardPile, { legacyStream: "deck", v3Domain: "action_deck" });
    rng = shuffled.next;
    drawPile = shuffled.value;
    discardPile = [];
  }

  if (drawPile.length === 0) {
    return { state, cardId: null };
  }

  const cardId = drawPile.shift()!;
  return {
    cardId,
    state: {
      ...state,
      rng,
      actionDeck: {
        ...deck,
        drawPile,
        discardPile,
        resolving: [...deck.resolving, cardId],
      },
    },
  };
}

/**
 * Moves a resolved card from `resolving` to `discardPile`.
 */
export function discardResolvingCard(state: GameState, cardId: CardId): GameState {
  const deck = requireDeck(state);
  const idx = deck.resolving.indexOf(cardId);
  if (idx < 0) return state;
  const nextResolving = [...deck.resolving];
  nextResolving.splice(idx, 1);
  return {
    ...state,
    actionDeck: {
      ...deck,
      resolving: nextResolving,
      discardPile: [...deck.discardPile, cardId],
    },
  };
}

/**
 * Reserves `count` cards for a C3 Bonus Draw batch (RUL-03):
 * Reshuffles non-resolving cards (`discardPile`) if `drawPile` runs low;
 * if requested count still exceeds total non-resolving cards, caps at available cards.
 */
export function reserveBonusDrawBatch(
  state: GameState,
  batchKey: string,
  count: number,
): { readonly state: GameState; readonly reservedCardIds: readonly CardId[] } {
  if (count <= 0) {
    return { state, reservedCardIds: [] };
  }
  const deck = requireDeck(state);
  let drawPile = [...deck.drawPile];
  let discardPile = [...deck.discardPile];
  let rng = state.rng;
  const reserved: CardId[] = [];

  while (reserved.length < count) {
    if (drawPile.length === 0) {
      if (discardPile.length === 0) {
        break; // RUL-03: cap at available non-resolving cards
      }
      const shuffled = shuffleRouted(rng, discardPile, { legacyStream: "deck", v3Domain: "action_deck" });
      rng = shuffled.next;
      drawPile = shuffled.value;
      discardPile = [];
    }
    const nextCard = drawPile.shift();
    if (nextCard === undefined) break;
    reserved.push(nextCard);
  }

  return {
    reservedCardIds: reserved,
    state: {
      ...state,
      rng,
      actionDeck: {
        ...deck,
        drawPile,
        discardPile,
        reservedBonusBatches: {
          ...deck.reservedBonusBatches,
          [batchKey]: reserved,
        },
      },
    },
  };
}

/**
 * Releases a reserved bonus draw batch back into `discardPile`.
 */
export function releaseBonusDrawBatch(state: GameState, batchKey: string): GameState {
  const deck = requireDeck(state);
  const batch = deck.reservedBonusBatches[batchKey];
  if (batch === undefined) return state;
  const nextReserved = { ...deck.reservedBonusBatches };
  delete nextReserved[batchKey];
  return {
    ...state,
    actionDeck: {
      ...deck,
      discardPile: [...deck.discardPile, ...batch],
      reservedBonusBatches: nextReserved,
    },
  };
}

/**
 * Restores all resolving, discard, and reserved cards into `drawPile` and performs
 * exactly ONE final Environ reshuffle on the `"deck"` RNG stream.
 */
export function restoreAndReshuffleEnvironDeck(state: GameState): GameState {
  const deck = requireDeck(state);
  const allCards: CardId[] = [
    ...deck.drawPile,
    ...deck.discardPile,
    ...deck.resolving,
  ];
  for (const key of Object.keys(deck.reservedBonusBatches).sort()) {
    const batch = deck.reservedBonusBatches[key];
    if (batch !== undefined) {
      allCards.push(...batch);
    }
  }
  const shuffled = shuffleRouted(state.rng, allCards, { legacyStream: "deck", v3Domain: "action_deck" });
  return {
    ...state,
    rng: shuffled.next,
    actionDeck: {
      drawPile: shuffled.value,
      discardPile: [],
      resolving: [],
      reservedBonusBatches: {},
    },
  };
}
