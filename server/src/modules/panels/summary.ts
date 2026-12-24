import { requireRoomAccess } from "../../lib/access.ts";
import type { Db } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";

/** Lista liviana de widgets de la sala, para resúmenes de la tool room.panel. */
export async function listToolWidgets(db: Db, actor: Actor, roomId: string) {
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "read");
    const rows = await q.query<{ id: string; kind: string; title: string; size: string; position: number }>(
      "SELECT id, kind, title, size, position FROM room_panel_widget WHERE room_id = $1 ORDER BY position, created_at",
      [room.id]
    );
    return rows;
  });
}
