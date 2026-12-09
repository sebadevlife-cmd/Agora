import type { Queryable } from "../../lib/db.ts";
import { forbidden } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";

export async function requireOrgAdmin(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona administradora puede gestionar modelos.");
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL", [actor.principal.id, actor.orgId]
  );
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede gestionar proveedores de modelos.");
}
