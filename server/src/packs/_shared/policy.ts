import { requireRoomAccess } from "../../lib/access.ts";
import type { Db, Queryable } from "../../lib/db.ts";
import { forbidden } from "../../lib/errors.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { registerContextProvider } from "../../modules/packs/index.ts";

export type DataResidency = "standard" | "strict";

export interface DataPolicy {
  roomId: string;
  dataResidency: DataResidency;
  region: string;
  updatedAt: string | null;
}

interface PolicyRow {
  room_id: string;
  data_residency: DataResidency;
  region: string;
  updated_at: Date;
}

export async function getDataPolicy(q: Queryable, roomId: string): Promise<DataPolicy> {
  const [row] = await q.query<PolicyRow>("SELECT * FROM room_data_policy WHERE room_id = $1", [roomId]);
  return {
    roomId,
    dataResidency: row?.data_residency ?? "standard",
    region: row?.region ?? "eu",
    updatedAt: row ? new Date(row.updated_at).toISOString() : null
  };
}

export async function strictRooms(q: Queryable, roomIds: readonly string[]): Promise<Set<string>> {
  if (!roomIds.length) return new Set();
  const rows = await q.query<{ room_id: string }>(
    "SELECT room_id FROM room_data_policy WHERE room_id = ANY($1::uuid[]) AND data_residency = 'strict'",
    [[...roomIds]]
  );
  return new Set(rows.map((row) => row.room_id));
}

export async function writeDataPolicy(
  q: Queryable,
  input: { orgId: string; roomId: string; dataResidency: DataResidency; region?: string; by: Principal }
): Promise<void> {
  await q.query(
    `INSERT INTO room_data_policy (room_id, org_id, data_residency, region, updated_by_type, updated_by_id)
     VALUES ($1, $2, $3, coalesce($4, 'eu'), $5, $6)
     ON CONFLICT (room_id) DO UPDATE SET data_residency = EXCLUDED.data_residency,
       region = coalesce($4, room_data_policy.region), updated_by_type = EXCLUDED.updated_by_type,
       updated_by_id = EXCLUDED.updated_by_id, updated_at = now()`,
    [input.roomId, input.orgId, input.dataResidency, input.region ?? null, input.by.type, input.by.id]
  );
}

/** Cambiar la política de datos de una sala: persona con rol owner. */
export async function updateDataPolicy(db: Db, actor: Actor, roomId: string, input: { dataResidency: DataResidency; region?: string }) {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede cambiar la política de datos de la sala.");
  return db.tx(async (q) => {
    const { room } = await requireRoomAccess(q, actor, roomId, "manage");
    await writeDataPolicy(q, { orgId: actor.orgId, roomId: room.id, ...input, by: actor.principal });
    return getDataPolicy(q, room.id);
  });
}

// --- Nombres sensibles en las piezas -----------------------------------------

/** Contenedores de personas dentro de las piezas (partes, candidaturas, contactos...). */
const PERSON_LISTS = new Set(["parties", "candidates", "contacts", "people", "interviewees", "stakeholders", "requester", "dataSubject"]);
const PERSON_STRINGS = new Set(["counterparty", "counterpartyName", "requesterName", "candidateName", "employeeName", "contactName", "newHire"]);

export function personNames(content: unknown, out = new Set<string>(), depth = 0): Set<string> {
  if (!content || typeof content !== "object" || depth > 6) return out;
  if (Array.isArray(content)) {
    for (const item of content) personNames(item, out, depth + 1);
    return out;
  }
  for (const [key, value] of Object.entries(content as Record<string, unknown>)) {
    if (PERSON_STRINGS.has(key) && typeof value === "string" && value.trim().length >= 3) out.add(value.trim());
    if (PERSON_LISTS.has(key)) {
      const items = Array.isArray(value) ? value : [value];
      for (const item of items) {
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          for (const field of ["name", "fullName", "representative", "contact"]) {
            if (typeof record[field] === "string" && (record[field] as string).trim().length >= 3) out.add((record[field] as string).trim());
          }
        }
      }
    }
    if (value && typeof value === "object") personNames(value, out, depth + 1);
  }
  return out;
}

async function roomPersonNames(q: Queryable, roomId: string): Promise<string[]> {
  const rows = await q.query<{ content: unknown }>(
    `SELECT r.content FROM artifact a JOIN artifact_revision r ON r.id = a.current_revision_id
      WHERE a.room_id = $1 AND a.archived_at IS NULL`,
    [roomId]
  );
  const names = new Set<string>();
  for (const row of rows) personNames(row.content, names);
  return [...names].slice(0, 500);
}

/**
 * Salas con residencia estricta (Legal, Talento): el runtime seudonimiza todo lo que va a
 * un modelo externo aunque la seudonimización global esté apagada, y suma como nombres
 * sensibles a las partes, candidaturas y contactos que figuran en las piezas de la sala.
 */
registerContextProvider({
  name: "data-policy",
  order: 5,
  async provide({ db, room }) {
    const policy = await getDataPolicy(db, room.id);
    if (policy.dataResidency !== "strict") return null;
    return {
      key: "data-policy",
      title: "Política de datos",
      content:
        `Sala con residencia de datos estricta (${policy.region.toUpperCase()}). Los datos personales salen seudonimizados (⟦NOMBRE_n⟧, ⟦EMAIL_n⟧, ⟦DNI_n⟧...). ` +
        "No intentes reconstruirlos ni pidas que te los den en claro; si una respuesta necesita el dato real, dejá el marcador y una persona lo completa.",
      requirePseudonymization: true,
      sensitiveNames: await roomPersonNames(db, room.id)
    };
  }
});
