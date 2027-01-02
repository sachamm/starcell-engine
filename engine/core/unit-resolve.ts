import type { FactionDef, FactionsDef, ProvinceUnitTemplateDef } from "./campaign.js";
import type { RulesTier } from "./config.js";
import type { EnvironType, Role, UnitTemplateId } from "./ids.js";

export type EffectiveUnitTemplate = ProvinceUnitTemplateDef & {
  readonly purchasableEnvironTypes?: readonly EnvironType[];
};

export function resolveEffectiveUnitTemplate(tpl: ProvinceUnitTemplateDef, tier: RulesTier): EffectiveUnitTemplate {
  if (tier !== "province") return tpl;
  const effective = { ...tpl, ...tpl.provinceOverrides };
  return { ...effective, spaceCapable: effective.spaceCapable ?? (effective.mobile && effective.spaceCombat > 0) };
}

export function effectiveUnitEnvironAffinity(
  unit: { readonly environAffinity?: EnvironType | null }, template: Pick<EffectiveUnitTemplate, "environAffinity">,
): EnvironType | undefined {
  return unit.environAffinity ?? template.environAffinity;
}

export function templateSupportsEnvironType(
  template: Pick<EffectiveUnitTemplate, "purchasableEnvironTypes" | "environAffinity">, terrain: EnvironType,
): boolean {
  return template.purchasableEnvironTypes?.includes(terrain)
    ?? (template.environAffinity === undefined || template.environAffinity === terrain);
}

export function selectSubversionSpawnTemplate(
  templates: readonly EffectiveUnitTemplate[], actorRole: Role,
  spawnUnitCategory: "insurgent_garrison" | "insurgent_mobile", terrain: EnvironType,
  unitPoolRemaining: Readonly<Record<UnitTemplateId, number>>,
): EffectiveUnitTemplate | undefined {
  const unitClass = spawnUnitCategory === "insurgent_garrison" ? "garrison" : "detachment";
  return templates.find(t => t.role === actorRole && t.category === spawnUnitCategory &&
    t.availableTiers.includes("province") && t.unitClass === unitClass &&
    t.recruitmentSources?.includes("local_rebellion") && templateSupportsEnvironType(t, terrain) &&
    (unitPoolRemaining[t.id] ?? 0) > 0);
}

export function unitCanOccupySurface(t: Pick<EffectiveUnitTemplate, "environCombat" | "unitClass">): boolean {
  return t.environCombat >= 1 || t.unitClass === "specialist_ambush";
}

export function unitCanDescendFromOrbitToSurface(
  unit: { readonly status: string; readonly orbitalStackKind?: string | null },
  t: Pick<EffectiveUnitTemplate, "mobile" | "environCombat" | "unitClass">,
): boolean {
  return unit.status === "in_orbit" && unit.orbitalStackKind === "unintercepted" && t.mobile && unitCanOccupySurface(t);
}

export function resolveEffectiveProvincePoolLimit(
  catalog: { readonly factions: readonly FactionDef[] | FactionsDef }, role: Role, tplId: UnitTemplateId,
): number | undefined {
  const factions = "factions" in catalog.factions ? catalog.factions.factions : catalog.factions;
  const faction = factions.find(f => f.role === role);
  return faction?.provinceUnitPoolLimits?.[tplId] ?? faction?.unitPoolLimits[tplId];
}

export function isFpPurchasable(t: Pick<EffectiveUnitTemplate, "recruitmentSources">): boolean {
  return !t.recruitmentSources?.length || t.recruitmentSources.some(
    source => source === "setup" || source === "turn_fp" || source === "off_map_reinforcement",
  );
}
