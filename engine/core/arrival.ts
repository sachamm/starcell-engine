import type { PublicCatalog } from "./catalog.js";
import { compareOrdinal } from "./canonical.js";
import { resolveCharacterDef, type CharacterCatalog } from "./character-resolve.js";
import type { Role } from "./ids.js";
import type { StarSystemBoardState } from "./state.js";

type FlightData = Pick<PublicCatalog, "characters" | "transports" | "possessions" | "substituteTemplates"> &
  Pick<CharacterCatalog, "allCharacterDefsById">;

// The private projected manifest and the movement frame must allocate exactly
// the same seats. Only historical command prompts omit the equipment profile.
export function planOrbitalArrival(
  board: StarSystemBoardState,
  role: Role,
  data: FlightData,
  profile?: PublicCatalog["ruleset"]["corrections"]["possessionClassification"],
) {
  const isProvince = board.province !== undefined;
  const waiting = Object.values(board.operatives)
    .filter(op => op.role === role && op.lane === "in_transit" && !op.movedThisSegment)
    .sort((a, b) =>
      isProvince
        ? (a.creationOrdinal ?? 0) - (b.creationOrdinal ?? 0) || compareOrdinal(a.id, b.id)
        : compareOrdinal(a.id, b.id),
    );
  const first = waiting[0];
  if (!first) return null;
  const extraSeats = new Map<string, number>();
  if (profile !== undefined) {
    for (const item of data.possessions) {
      const held = board.possessions[item.id];
      if (held?.zone !== "owned" || !held.ownerOperativeId ||
          board.operatives[held.ownerOperativeId]?.role !== role ||
          !item.classificationByProfile[profile].countsAsPassenger) continue;
      const owner = held.ownerOperativeId;
      extraSeats.set(owner, (extraSeats.get(owner) ?? 0) + 1);
    }
  }
  const seats = (id: string) => 1 + (extraSeats.get(id) ?? 0);
  const grounded: string[] = [];
  const flights = waiting.flatMap(pilot => {
    const trId = pilot.transportId;
    if (!trId) return [];
    const available = (data.transports.find(t => t.id === trId)?.passengers ?? 2) - seats(pilot.id);
    const charDef = isProvince
      ? resolveCharacterDef(data, pilot)
      : data.characters.find(c => c.id === pilot.id);
    const navigation = charDef?.navigation ?? 0;
    if (available < 0 || navigation < 1) {
      if (profile !== undefined) grounded.push(trId);
      return [];
    }
    return [{ pilot, trId, available }];
  });
  if (flights[0]) {
    const { pilot, trId } = flights[0];
    let available = flights[0].available;
    const paxIds = [pilot.id];
    for (const op of waiting) {
      if (op.id === pilot.id || (op.transportId !== null && op.transportId !== trId)) continue;
      if (seats(op.id) > available) continue;
      paxIds.push(op.id);
      available -= seats(op.id);
    }
    return { trId, paxIds, pilotId: pilot.id, mvMode: "transport" as const, grounded };
  }
  return { trId: null, paxIds: [first.id], pilotId: undefined, mvMode: "foot" as const, grounded };
}
