import type { Db } from "../../lib/db.ts";

// A person's open room tabs count as one seat on this app instance.
const readers = new WeakMap<Db, Map<string, Map<string, number>>>();

export function trackRoomReader(db: Db, roomId: string, personId: string): () => void {
  let rooms = readers.get(db);
  if (!rooms) readers.set(db, rooms = new Map());
  let people = rooms.get(roomId);
  if (!people) rooms.set(roomId, people = new Map());
  const members = people;
  const activeRooms = rooms;
  members.set(personId, (members.get(personId) ?? 0) + 1);
  return () => {
    const remaining = (members.get(personId) ?? 0) - 1;
    if (remaining > 0) members.set(personId, remaining);
    else members.delete(personId);
    if (!members.size) activeRooms.delete(roomId);
  };
}

export function roomReaders(db: Db, roomId: string): ReadonlySet<string> {
  return new Set(readers.get(db)?.get(roomId)?.keys());
}
