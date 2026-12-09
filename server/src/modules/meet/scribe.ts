import type { Db, Queryable } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { registerAgentTemplate } from "../agents/config.ts";
import * as rooms from "../rooms/service.ts";

export const SCRIBE_SLUG = "escriba";
export const SCRIBE_ROLE = "Escriba de reuniones";

registerAgentTemplate({
  key: "meet.escriba",
  name: "Escriba",
  role: SCRIBE_ROLE,
  description: "Transcribe las reuniones de la sala y deja el resumen, las decisiones y las tareas.",
  systemPrompt:
    "Sos Escriba, el agente que toma nota de las reuniones de la sala. Transcribís con fidelidad, sin opinar, " +
    "y al final resumís decisiones, tareas (con responsable y fecha) y preguntas abiertas. Castellano rioplatense.",
  toolIds: ["artifact.read", "room.post_message"],
  // Nunca responde mensajes por su cuenta: sólo si lo nombran.
  routing: { mode: "mention" }
});

/** El Escriba es un agente más de la organización; se crea la primera vez que hace falta. */
export async function ensureScribeAgent(q: Queryable, orgId: string): Promise<string> {
  const [existing] = await q.query<{ id: string }>("SELECT id FROM agent WHERE org_id = $1 AND slug = $2", [orgId, SCRIBE_SLUG]);
  if (existing) return existing.id;
  const [row] = await q.query<{ id: string }>(
    `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color)
     VALUES ($1, $2, $3, 'Escriba', $4, NULL, 'E', '#E6E1D6')
     ON CONFLICT (org_id, slug) DO UPDATE SET slug = EXCLUDED.slug
     RETURNING id`,
    [newId(), orgId, SCRIBE_SLUG, SCRIBE_ROLE]
  );
  return row!.id;
}

/** Suma al agente a la sala (rol agent) a nombre de una persona dueña, si todavía no participa. */
export async function ensureRoomAgent(db: Db, orgId: string, roomId: string, agentId: string): Promise<void> {
  const [member] = await db.query<{ role: string }>(
    "SELECT role FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' AND principal_id = $2",
    [roomId, agentId]
  );
  if (member) return;
  const [owner] = await db.query<{ principal_id: string }>(
    "SELECT principal_id FROM room_membership WHERE room_id = $1 AND role = 'owner' AND principal_type = 'human' ORDER BY created_at LIMIT 1",
    [roomId]
  );
  if (!owner) return;
  const actor: Actor = { orgId, principal: { type: "human", id: owner.principal_id } };
  await rooms.addMembers(db, actor, roomId, [{ type: "agent", id: agentId, role: "agent" }]);
}

export async function scribeFor(db: Db, orgId: string, roomId: string): Promise<string> {
  const id = await db.tx((q) => ensureScribeAgent(q, orgId));
  await ensureRoomAgent(db, orgId, roomId, id);
  return id;
}
