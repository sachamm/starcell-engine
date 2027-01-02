import type { RulesTier } from "./config.js";
import {
  RNG_ALGORITHM,
  createRng,
  getTotalDraws,
  nextInt,
  nextUint32,
  restoreRng,
  rollDie,
  type RngStreamName,
  type SeededRngState,
} from "./rng.js";
import {
  RNG_V2_ALGORITHM,
  createRngV2,
  drawHqSubstreamUint32,
  getTotalDrawsV2,
  nextHqSubstreamInt,
  nextIntV2,
  nextUint32V2,
  restoreRngV2,
  rollDieV2,
  rollHqSubstreamDie,
  type HqSubStream,
  type RngV2Domain,
  type SeededRngV2State,
} from "./rng-v2.js";

export type GameRngState = SeededRngState | SeededRngV2State;

export interface RngRoute {
  readonly legacyStream: RngStreamName;
  readonly v3Domain: RngV2Domain;
  readonly hqSubStream?: HqSubStream;
}

export interface RoutedDraw<T, R extends GameRngState = GameRngState> {
  readonly value: T;
  readonly next: R;
}

export function isRngV2State(rng: GameRngState): rng is SeededRngV2State {
  return rng.algorithm === RNG_V2_ALGORITHM;
}

export function createRngForTier(tier: RulesTier, seed: string | number): GameRngState {
  return tier === "province" ? createRngV2(seed) : createRng(seed);
}

export function restoreAnyRng(raw: unknown): GameRngState {
  if (raw === null || typeof raw !== "object" || !("algorithm" in raw)) {
    throw new TypeError("Missing RNG algorithm.");
  }
  switch (raw.algorithm) {
    case RNG_ALGORITHM: return restoreRng(raw);
    case RNG_V2_ALGORITHM: return restoreRngV2(raw);
    default: throw new RangeError("Unsupported RNG algorithm.");
  }
}

export function getTotalDrawsAny(rng: GameRngState): number {
  return isRngV2State(rng) ? getTotalDrawsV2(rng) : getTotalDraws(rng);
}

export function nextUint32Routed<R extends GameRngState>(
  rng: R,
  route: RngRoute,
): RoutedDraw<number, R> {
  if (!isRngV2State(rng)) return nextUint32(rng, route.legacyStream) as RoutedDraw<number, R>;
  return (route.v3Domain === "hq" && route.hqSubStream !== undefined
    ? drawHqSubstreamUint32(rng, route.hqSubStream)
    : nextUint32V2(rng, route.v3Domain)) as RoutedDraw<number, R>;
}

export function nextIntRouted<R extends GameRngState>(
  rng: R,
  minInclusive: number,
  maxInclusive: number,
  route: RngRoute,
): RoutedDraw<number, R> {
  if (!isRngV2State(rng)) {
    return nextInt(rng, minInclusive, maxInclusive, route.legacyStream) as RoutedDraw<number, R>;
  }
  return (route.v3Domain === "hq" && route.hqSubStream !== undefined
    ? nextHqSubstreamInt(rng, minInclusive, maxInclusive, route.hqSubStream)
    : nextIntV2(rng, minInclusive, maxInclusive, route.v3Domain)) as RoutedDraw<number, R>;
}

export function rollDieRouted<R extends GameRngState>(
  rng: R,
  sides: number,
  route: RngRoute,
): RoutedDraw<number, R> {
  if (!isRngV2State(rng)) return rollDie(rng, sides, route.legacyStream) as RoutedDraw<number, R>;
  return (route.v3Domain === "hq" && route.hqSubStream !== undefined
    ? rollHqSubstreamDie(rng, sides, route.hqSubStream)
    : rollDieV2(rng, sides, route.v3Domain)) as RoutedDraw<number, R>;
}

export function shuffleRouted<T, R extends GameRngState>(
  rng: R,
  items: readonly T[],
  route: RngRoute,
): RoutedDraw<T[], R> {
  const value = [...items];
  let next: R = rng;
  for (let i = value.length - 1; i > 0; i -= 1) {
    const draw = nextIntRouted(next, 0, i, route);
    next = draw.next;
    const j = draw.value;
    [value[i], value[j]] = [value[j]!, value[i]!];
  }
  return { value, next };
}
