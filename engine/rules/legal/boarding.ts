import type { ObservedState, PublicCatalog, VisiblePrompt } from "../../core/client.js";

type ObservedOperative = NonNullable<ObservedState["planets"]>[number]["environs"][number]["operatives"][number];

/** Pilot first, then eligible co-located passengers in projection order. */
export function listBoardingCandidates(
  view: ObservedState,
  catalog: PublicCatalog,
  prompt: VisiblePrompt,
  pilotId: string,
): readonly { readonly id: string; readonly name: string; readonly seats: number }[] {
  if (prompt.kind !== "ops.move" || prompt.role !== view.viewerRole) return [];
  const area = view.planets?.flatMap(p => p.environs).find(e => e.operatives.some(op => op.id === pilotId));
  const pilot = area?.operatives.find(op => op.id === pilotId);
  if (!area || !pilot?.transportId || (catalog.characters.find(c => c.id === pilotId)?.navigation ?? 0) < 1) return [];
  const moved = new Set(Array.isArray(prompt.context["movedEntityIds"]) ? prompt.context["movedEntityIds"] : []);
  const eligible = (op: ObservedOperative) => op.role === prompt.role && op.lane === "mission_stack" &&
    !op.disabledThisPhase && !op.actedThisTurn && !moved.has(op.id);
  if (!eligible(pilot)) return [];
  const profile = catalog.ruleset.corrections.possessionClassification;
  const companionIds = new Set(catalog.possessions.filter(item =>
    item.classificationByProfile[profile].countsAsPassenger).map(item => item.id));
  return [pilot, ...area.operatives.filter(op => eligible(op) && op.transportId === null)]
    .map(op => ({
      id: op.id,
      name: catalog.characters.find(c => c.id === op.id)?.name ?? op.id,
      seats: 1 + (op.ownedPossessionIds ?? []).filter(id => companionIds.has(id)).length,
    }));
}
