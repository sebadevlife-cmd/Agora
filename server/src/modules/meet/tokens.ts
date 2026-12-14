import { createHash, randomBytes } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Queryable } from "../../lib/db.ts";
import { AppError, unauthorized } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";

const PREFIX = "agsvc_";
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface ServiceTokenScope {
  tokenId: string;
  orgId: string;
  roomId: string | null;
  agentId: string | null;
  dispatchId: string | null;
  scopes: string[];
  expiresAt: string;
}

export interface IssueInput {
  orgId: string;
  roomId: string | null;
  agentId: string | null;
  dispatchId: string | null;
  scopes: string[];
  ttlMinutes: number;
  rotatedFrom?: string | null;
}

/**
 * Token de servicio para el worker de voz: actúa sólo como ese agente, en esa sala y con
 * esos permisos. Se guarda hasheado; el valor sale una única vez (en la metadata del dispatch).
 */
export async function issueServiceToken(q: Queryable, input: IssueInput): Promise<{ token: string; id: string; expiresAt: string }> {
  const id = newId();
  const token = `${PREFIX}${id.replace(/-/g, "")}_${randomBytes(24).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await q.query(
    `INSERT INTO service_token (id, org_id, room_id, agent_id, dispatch_id, scopes, token_hash, expires_at, rotated_from)
     VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9)`,
    [id, input.orgId, input.roomId, input.agentId, input.dispatchId, input.scopes, hashToken(token), expiresAt, input.rotatedFrom ?? null]
  );
  return { token, id, expiresAt: expiresAt.toISOString() };
}

export async function resolveServiceToken(q: Queryable, token: string): Promise<ServiceTokenScope | null> {
  if (!token.startsWith(PREFIX) || token.length > 200) return null;
  const [row] = await q.query<{ id: string; org_id: string; room_id: string | null; agent_id: string | null; dispatch_id: string | null; scopes: string[]; expires_at: Date }>(
    `UPDATE service_token SET last_used_at = now()
      WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
      RETURNING id, org_id, room_id, agent_id, dispatch_id, scopes, expires_at`,
    [hashToken(token)]
  );
  if (!row) return null;
  return {
    tokenId: row.id, orgId: row.org_id, roomId: row.room_id, agentId: row.agent_id, dispatchId: row.dispatch_id,
    scopes: row.scopes, expiresAt: new Date(row.expires_at).toISOString()
  };
}

/** Exige "Authorization: Bearer agsvc_..." con el permiso pedido. */
export async function requireServiceToken(q: Queryable, request: FastifyRequest, scope: string): Promise<ServiceTokenScope> {
  const header = request.headers.authorization ?? "";
  const token = header.replace(/^Bearer\s+/i, "").trim();
  const resolved = token ? await resolveServiceToken(q, token) : null;
  if (!resolved) throw unauthorized("El token de servicio no es válido o venció.");
  if (!resolved.scopes.includes(scope)) throw new AppError(403, "forbidden", "El token de servicio no tiene ese permiso.");
  return resolved;
}

/** Emite uno nuevo con el mismo alcance; el anterior sigue válido unos minutos para no cortar pedidos en curso. */
export async function rotateServiceToken(q: Queryable, current: ServiceTokenScope, ttlMinutes: number, graceSeconds = 120) {
  const next = await issueServiceToken(q, {
    orgId: current.orgId, roomId: current.roomId, agentId: current.agentId, dispatchId: current.dispatchId,
    scopes: current.scopes, ttlMinutes, rotatedFrom: current.tokenId
  });
  await q.query(
    "UPDATE service_token SET expires_at = least(expires_at, now() + $2 * interval '1 second') WHERE id = $1",
    [current.tokenId, graceSeconds]
  );
  return next;
}

export async function revokeDispatchTokens(q: Queryable, dispatchId: string): Promise<void> {
  await q.query("UPDATE service_token SET revoked_at = now() WHERE dispatch_id = $1 AND revoked_at IS NULL", [dispatchId]);
}
