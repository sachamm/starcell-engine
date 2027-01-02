import type { LoyaltyLevel, PlanetControlState, Role } from "./ids.js";

export function clampLoyalty(value: number): LoyaltyLevel {
  if (value <= -2) return -2;
  if (value >= 2) return 2;
  return Math.trunc(value) as LoyaltyLevel;
}

export function isLoyaltyLocked(controlState: PlanetControlState): boolean {
  return controlState === "rebellion" || controlState === "insurgent_controlled";
}

export function oppositeRole(role: Role): Role {
  return role === "insurgent" ? "hegemony" : "insurgent";
}

/**
 * Hegemony-signed loyalty relative to actor:
 * Hegemony: +signedLoyalty; Insurgent: -signedLoyalty.
 */
export function actorRelativeLoyalty(loyalty: LoyaltyLevel, role: Role): number {
  return role === "hegemony" ? loyalty : -loyalty;
}

export function shiftLoyaltyValue(
  current: LoyaltyLevel,
  delta: number,
  direction: "toward_actor" | "toward_opponent" | "toward_insurgent" | "toward_hegemony",
  actorRole: Role,
): LoyaltyLevel {
  let sign: number;
  switch (direction) {
    case "toward_hegemony":
      sign = 1;
      break;
    case "toward_insurgent":
      sign = -1;
      break;
    case "toward_actor":
      sign = actorRole === "hegemony" ? 1 : -1;
      break;
    case "toward_opponent":
      sign = actorRole === "hegemony" ? -1 : 1;
      break;
  }
  return clampLoyalty(current + sign * delta);
}
