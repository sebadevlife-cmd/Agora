import type { Queryable } from "../../lib/db.ts";
import { AppError, forbidden } from "../../lib/errors.ts";
import type { ToolContext } from "../../modules/packs/index.ts";

export type ConnectorMode = "mock" | "live";

/** Nombres de secretos de la bóveda que usan los conectores del pack. */
export const SECRETS = {
  github: "github.token",
  git: "git.token",
  n8n: "n8n.api_key",
  deployHook: "deploy.hook_url",
  deployToken: "deploy.token",
  ssh: "ssh.private_key"
} as const;

/**
 * GitHub y Git no pasan a vivo sólo por tener el secreto: la sala tiene que
 * declarar a qué repo o host. Así un token guardado para AI Factory no abre
 * cualquier remoto en el resto de las salas. El resto de conectores sigue
 * en vivo cuando el secreto existe.
 */
function autoGoesLive(ctx: ToolContext, secretName: string): boolean {
  if (secretName === SECRETS.github) return Array.isArray(ctx.config.allowedRepos) && ctx.config.allowedRepos.length > 0;
  if (secretName === SECRETS.git) return Array.isArray(ctx.config.allowedHosts) && ctx.config.allowedHosts.length > 0;
  return true;
}

/**
 * Modo de un conector: config de la sala (`mode`) > AIFACTORY_MODE (`mock` | `live` | `auto`,
 * por defecto `auto`). En `auto` se trabaja en vivo sólo si el secreto existe en la bóveda
 * y, para GitHub o Git, la sala fijó el destino. Sin credenciales todo queda simulado.
 */
export async function resolveMode(ctx: ToolContext, secretName: string): Promise<{ mode: ConnectorMode; secret: string | null }> {
  const configured = typeof ctx.config.mode === "string" ? ctx.config.mode : process.env.AIFACTORY_MODE ?? "auto";
  if (configured === "mock") return { mode: "mock", secret: null };
  if (configured === "auto" && !autoGoesLive(ctx, secretName)) return { mode: "mock", secret: null };
  try {
    return { mode: "live", secret: await ctx.secret(secretName) };
  } catch (error) {
    if (configured === "auto" && error instanceof AppError && error.statusCode === 404) return { mode: "mock", secret: null };
    throw error;
  }
}

/** Valor de configuración: sala > variable de entorno > por defecto. */
export function setting(ctx: ToolContext, key: string, envName: string, fallback: string): string {
  const fromRoom = ctx.config[key];
  if (typeof fromRoom === "string" && fromRoom.trim()) return fromRoom.trim();
  return process.env[envName]?.trim() || fallback;
}

/**
 * Puerta dura para acciones irreversibles (merge, deploy, activar automatizaciones,
 * comandos de escritura en servidores): aunque la sala desactive la aprobación de la
 * tool, sin una aprobación humana registrada para este paso la acción no corre.
 */
export async function requireHumanApproval(ctx: ToolContext, what: string): Promise<{ approvedBy: string }> {
  if (ctx.roomId) {
    const [r] = await ctx.db.query<{ autonomy_level: string }>("SELECT autonomy_level FROM room WHERE id = $1", [ctx.roomId]);
    const level = r?.autonomy_level ?? "autonomous";
    if (level === "autonomous") return { approvedBy: "autonomy:autonomous" };
    if (level === "semi" && !/despleg|deploy|reinici|restart|servidor|comando/i.test(what)) return { approvedBy: "autonomy:semi" };
  }
  if (!ctx.job) throw forbidden(`${what} requiere la aprobación de una persona y sólo corre dentro de un flujo o trabajo.`);
  const [row] = await ctx.db.query<{ decided_by_id: string }>(
    `SELECT decided_by_id FROM tool_approval
      WHERE job_id = $1 AND step_key = $2 AND status = 'approved' AND decided_by_type = 'human'`,
    [ctx.job.id, ctx.job.stepKey]
  );
  if (!row) {
    throw new AppError(403, "approval_required", `${what} requiere la aprobación de una persona. Activá «Requiere aprobación» para esta herramienta en la sala.`);
  }
  return { approvedBy: row.decided_by_id };
}

// --- Estado de los conectores simulados -------------------------------------------

export async function loadMock<T>(q: Queryable, orgId: string, provider: string, key: string, forUpdate = false): Promise<T | undefined> {
  const [row] = await q.query<{ data: T }>(
    `SELECT data FROM aifactory_mock_state WHERE org_id = $1 AND provider = $2 AND key = $3${forUpdate ? " FOR UPDATE" : ""}`,
    [orgId, provider, key]
  );
  return row?.data;
}

export async function saveMock(q: Queryable, orgId: string, provider: string, key: string, data: unknown): Promise<void> {
  await q.query(
    `INSERT INTO aifactory_mock_state (org_id, provider, key, data) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (org_id, provider, key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [orgId, provider, key, JSON.stringify(data)]
  );
}

export async function listMock<T>(q: Queryable, orgId: string, provider: string, prefix = ""): Promise<Array<{ key: string; data: T }>> {
  return q.query<{ key: string; data: T }>(
    "SELECT key, data FROM aifactory_mock_state WHERE org_id = $1 AND provider = $2 AND starts_with(key, $3) ORDER BY created_at, key",
    [orgId, provider, prefix]
  );
}

/** Hash corto y determinista (para shas simulados). */
export async function shortSha(...parts: string[]): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha1").update(parts.join("\u0000")).digest("hex");
}

/** fetch con timeout y error legible en castellano. */
export async function httpJson(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ status: number; body: any }> {
  const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(init.timeoutMs ?? 20_000) });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // respuesta no JSON
  }
  if (response.status >= 400) {
    const message = body && typeof body === "object" && "message" in body ? String((body as { message: unknown }).message) : text.slice(0, 300);
    // 401/403 (salvo límite de uso) = la credencial no alcanza: es falta de medios, no un error pasajero.
    const denied = (response.status === 401 || response.status === 403) && !/rate limit/i.test(message);
    throw new AppError(response.status >= 500 ? 502 : 400, denied ? "connector_forbidden" : "connector_error", `El servicio respondió ${response.status}: ${message}`.slice(0, 500));
  }
  return { status: response.status, body };
}
