import { isUuid, json, type Db, type Queryable } from "../../lib/db.ts";
import { AppError } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { ToolContext } from "../../modules/tools/registry.ts";
import type { GoogleAccess } from "./connections.ts";
import { googleFor } from "./integration.ts";
import type { GoogleFeature } from "./scopes.ts";

async function humanMember(q: Queryable, roomId: string, userId: unknown): Promise<string | null> {
  if (!isUuid(userId)) return null;
  const rows = await q.query("SELECT 1 FROM room_membership WHERE room_id = $1 AND principal_type = 'human' AND principal_id = $2", [roomId, userId]);
  return rows.length ? userId : null;
}

/**
 * ¿En nombre de qué persona actúa una tool de Google? Una persona actúa por sí misma. Un
 * agente actúa por: (1) config.actAsUserId de la tool en la sala (lo fija el owner), (2) la
 * persona que encargó el trabajo, (3) la autora del mensaje que lo disparó. Siempre alguien
 * que sigue siendo miembro de la sala; nunca "el admin" por defecto.
 */
export async function delegateFor(ctx: ToolContext): Promise<string> {
  const { db, roomId, actor } = ctx;
  if (actor.principal.type === "human") return actor.principal.id;
  const configured = await humanMember(db, roomId, ctx.config.actAsUserId);
  if (configured) return configured;
  if (ctx.job) {
    const [job] = await db.query<{ created_by_type: string | null; created_by_id: string | null; payload: { messageId?: string } }>(
      "SELECT created_by_type, created_by_id, payload FROM job WHERE id = $1", [ctx.job.id]
    );
    if (job?.created_by_type === "human") {
      const creator = await humanMember(db, roomId, job.created_by_id);
      if (creator) return creator;
    }
    if (isUuid(job?.payload?.messageId)) {
      const [message] = await db.query<{ author_type: string; author_id: string }>(
        "SELECT author_type, author_id FROM message WHERE id = $1 AND room_id = $2", [job.payload.messageId, roomId]
      );
      if (message?.author_type === "human") {
        const author = await humanMember(db, roomId, message.author_id);
        if (author) return author;
      }
    }
  }
  throw new AppError(409, "google_delegate_missing",
    "Ninguna persona de la sala autorizó a actuar en Google en su nombre. Pedíselo a alguien de la sala o configurá actAsUserId en la herramienta.");
}

export async function toolAccess(ctx: ToolContext, features: readonly GoogleFeature[]): Promise<GoogleAccess> {
  const userId = await delegateFor(ctx);
  const who = userId === ctx.actor.principal.id ? undefined : "La cuenta de la persona en cuyo nombre actúa el agente";
  return googleFor(ctx.env).connections.accessForUser(ctx.db, ctx.actor.orgId, userId, features, who);
}

/**
 * Efecto externo una sola vez por clave de paso: se registra antes de llamar a Google. Si
 * un intento anterior quedó a medias (pending) no se repite a ciegas.
 */
export async function onceExternal<T>(
  db: Db,
  input: { orgId: string; roomId: string; kind: string; key: string; actor: { type: string; id: string }; onBehalfOf: string },
  effect: () => Promise<T>
): Promise<T> {
  const [existing] = await db.query<{ id: string; status: string; result: T | null }>(
    "SELECT id, status, result FROM google_action WHERE org_id = $1 AND kind = $2 AND idempotency_key = $3", [input.orgId, input.kind, input.key]
  );
  if (existing?.status === "done") return existing.result as T;
  if (existing?.status === "pending") {
    throw new AppError(409, "google_action_uncertain", "Un intento anterior de esta acción quedó sin confirmar. Revisá en Google antes de repetirla.");
  }
  const id = existing?.id ?? newId();
  await db.query(
    `INSERT INTO google_action (id, org_id, room_id, kind, idempotency_key, status, actor_type, actor_id, on_behalf_of)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8)
     ON CONFLICT (org_id, kind, idempotency_key) DO UPDATE SET status = 'pending', updated_at = now()`,
    [id, input.orgId, input.roomId, input.kind, input.key, input.actor.type, input.actor.id, input.onBehalfOf]
  );
  try {
    const result = await effect();
    await db.query("UPDATE google_action SET status = 'done', result = $2::jsonb, updated_at = now() WHERE org_id = $1 AND kind = $3 AND idempotency_key = $4",
      [input.orgId, json(result ?? null), input.kind, input.key]);
    return result;
  } catch (error) {
    await db.query("UPDATE google_action SET status = 'failed', updated_at = now() WHERE org_id = $1 AND kind = $2 AND idempotency_key = $3", [input.orgId, input.kind, input.key]);
    throw error;
  }
}
