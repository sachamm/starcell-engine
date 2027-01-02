import type { SpecialPurchaseCaps, SpecialPurchaseTag } from "../../core/campaign.js";
import type { Role } from "../../core/ids.js";
import type { EffectiveUnitTemplate } from "../../core/unit-resolve.js";

export function applyProvinceFpDelta(balance: number, delta: number, cap: number): number {
  const sum = BigInt(balance) + BigInt(delta);
  return sum <= 0n ? 0 : sum >= BigInt(cap) ? cap : Number(sum);
}

export interface ProvincePurchaseInput {
  readonly template: EffectiveUnitTemplate;
  readonly role: Role;
  readonly source: "setup_fp" | "turn_fp" | "off_map_fp";
  readonly count: number;
  readonly poolRemaining: number;
  readonly balance: number;
  readonly caps?: SpecialPurchaseCaps;
  readonly purchasedCaps?: Readonly<Partial<Record<SpecialPurchaseTag, number>>>;
}

export function canPurchaseProvinceTemplateCount(input: ProvincePurchaseInput): boolean {
  const { template: t, role, source, count, poolRemaining, balance, caps, purchasedCaps } = input;
  if (role !== t.role || !t.availableTiers.includes("province") ||
      !Number.isSafeInteger(count) || count < 1 || count > poolRemaining ||
      BigInt(t.forcePointCost) * BigInt(count) > BigInt(balance)) return false;
  const required = source === "setup_fp" ? "setup" : source === "off_map_fp" ? "off_map_reinforcement" : "turn_fp";
  if (t.recruitmentSources?.length && !t.recruitmentSources.includes(required)) return false;
  const tags: SpecialPurchaseTag[] = [];
  if (t.unitClass === "elite" || t.unitClass === "specialist_ambush") tags.push(t.unitClass);
  if (t.atrocityCapabilities?.length) tags.push("atrocity");
  return tags.every(tag => {
    const cap = caps?.[tag] === undefined && tag === "atrocity" ? 0 : caps?.[tag];
    return cap == null || (purchasedCaps?.[tag] ?? 0) + count <= cap;
  });
}
