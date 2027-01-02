import type { CharacterDef } from "./campaign.js";
import type { OperativeId } from "./ids.js";

export interface CharacterCatalog {
  readonly characters: readonly CharacterDef[];
  readonly substituteTemplates?: readonly CharacterDef[];
  readonly allCharacterDefsById?: Readonly<Record<OperativeId, CharacterDef>>;
}

export function resolveCharacterDefById(catalog: CharacterCatalog, instanceId: OperativeId): CharacterDef | undefined {
  const match = /^(?:vh_)?sub_(.+)_([0-9]+)$/.exec(instanceId);
  const id = match?.[1] ?? instanceId;
  const index = catalog.allCharacterDefsById;
  if (index && Object.hasOwn(index, id)) return index[id];
  return catalog.characters.find(c => c.id === id) ?? catalog.substituteTemplates?.find(c => c.id === id);
}

export function resolveCharacterDef(
  catalog: CharacterCatalog, op: { readonly id: OperativeId; readonly characterDefId?: OperativeId },
): CharacterDef | undefined {
  return resolveCharacterDefById(catalog, op.characterDefId ?? op.id);
}
