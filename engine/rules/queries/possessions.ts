import type { ModeDurability, PossessionDef } from "../../core/campaign.js";

export function resolveProvincePossessionDurability(
  possessionDef: Pick<PossessionDef, "nonRepairable">, modeDurability: ModeDurability, brokeDown: boolean,
): { readonly zone: "owned" | "removed" | "deck"; readonly inoperative: boolean } {
  if (modeDurability.kind === "single_use" ||
      (modeDurability.kind === "breakdown" && brokeDown && possessionDef.nonRepairable)) {
    return { zone: modeDurability.returnToDeck ? "deck" : "removed", inoperative: false };
  }
  return { zone: "owned", inoperative: modeDurability.kind === "breakdown" && brokeDown };
}

export function isOperableOwnedPossession(pos: {
  readonly zone: string; readonly ownerOperativeId: string | null; readonly inoperative?: boolean;
}): boolean {
  return pos.zone === "owned" && pos.ownerOperativeId !== null && pos.inoperative !== true;
}
