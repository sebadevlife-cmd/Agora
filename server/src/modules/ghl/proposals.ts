import type { Queryable } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import { conflict } from "../../lib/errors.ts";

export async function proposeContact(
  db: Queryable,
  org: string,
  room: string,
  actor: string,
  name: string,
  email: string,
) {
  const [card] = await db.query<{ id: string }>(
    `INSERT INTO ghl_contact_proposal(id,org_id,room_id,location_id,generation,name,email,created_by)
 SELECT $1,org_id,$2,location_id,generation,$3,$4,$5 FROM ghl_connection WHERE org_id=$6 RETURNING id`,
    [newId(), room, name, email, actor, org],
  );
  if (!card) throw conflict("ghl_disconnected", "Conectá primero una subcuenta.");
  return card;
}
