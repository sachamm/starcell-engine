import type { DeckZonesState } from "../state.js";
import type { ObservedDeckSummary } from "./types.js";

/**
 * Projects Action Deck zone counts without ever exposing card IDs or draw order.
 */
export function projectDeckSummary(deck: DeckZonesState): ObservedDeckSummary {
  let reservedBonusCount = 0;
  for (const batch of Object.values(deck.reservedBonusBatches)) {
    reservedBonusCount += batch.length;
  }

  return {
    drawPileCount: deck.drawPile.length,
    discardPileCount: deck.discardPile.length,
    resolvingCount: deck.resolving.length,
    reservedBonusCount,
  };
}
