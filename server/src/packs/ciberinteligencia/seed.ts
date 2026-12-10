import type { DemoSeed } from "../../modules/packs/index.ts";
import { registerPackSeed } from "../../modules/packs/index.ts";
import { saveBaseline, snapshotRoom } from "./service.ts";

/**
 * Deja una línea base aprobada de la sala de Tecnología (AI Factory) para el piloto.
 * Es la foto que después se compara: no aplica migraciones ni cambia permisos.
 */
registerPackSeed("ciberinteligencia.baseline", async (db, seed: DemoSeed) => {
  const sebaId = seed.users.seba;
  const tech = seed.rooms.tecnologia;
  if (!sebaId || !tech) return;
  const [room] = await db.query<{ id: string; name: string }>("SELECT id, name FROM room WHERE id = $1", [tech]);
  if (!room) return;
  const snapshot = await snapshotRoom(db, room.id);
  await saveBaseline(db, { orgId: seed.orgId, roomId: room.id, snapshot, by: { type: "human", id: sebaId } });
});
