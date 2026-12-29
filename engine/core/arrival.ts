import type { PublicCatalog } from "./catalog.js";
import { compareOrdinal } from "./canonical.js";
import type { Role } from "./ids.js";
import type { StarSystemBoardState } from "./state.js";

type FlightData = Pick<PublicCatalog, "characters" | "transports" | "possessions">;

// The private projected manifest and the movement frame must allocate exactly
// the same seats. Only historical command prompts omit the equipment profile.
export function planOrbitalArrival(
  board: StarSystemBoardState,
  role: Role,
  data: FlightData,
  profile?: PublicCatalog["ruleset"]["corrections"]["possessionClassification"],
) {
  const waiting = Object.values(board.operatives)
    .filter(op => op.role === role && op.lane === "in_transit" && !op.movedThisSegment)
    .sort((a, b) => compareOrdinal(a.id, b.id));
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
  for (const pilot of waiting) {
    const trId = pilot.transportId;
    if (!trId || (data.characters.find(c => c.id === pilot.id)?.navigation ?? 0) < 1) continue;
    let available = (data.transports.find(t => t.id === trId)?.passengers ?? 2) - seats(pilot.id);
    if (available < 0) continue;
    const paxIds = [pilot.id];
    for (const op of waiting) {
      if (op.id === pilot.id || (op.transportId !== null && op.transportId !== trId)) continue;
      if (seats(op.id) > available) continue;
      paxIds.push(op.id);
      available -= seats(op.id);
    }
    return { trId, paxIds, pilotId: pilot.id, mvMode: "transport" as const };
  }
  return { trId: null, paxIds: [first.id], pilotId: undefined, mvMode: "foot" as const };
}
