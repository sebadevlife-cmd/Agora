import { createHash, randomBytes } from "node:crypto";
import type { Queryable } from "../../lib/db.ts";
import { AppError, badRequest, forbidden } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import { emit } from "../../lib/outbox.ts";
import type { Actor } from "../../lib/principal.ts";
import { masterKey, open, seal } from "../../modules/vault/crypto.ts";
import { Vault } from "../../modules/vault/service.ts";
import type { RuntimeEnv } from "../../modules/jobs/env.ts";
import { GoogleApiError, type GoogleApi, type ServiceAccountKey } from "./api.ts";
import { GoogleEvents } from "./events.ts";
import { featureLabels, grantedFeatures, scopesFor, type GoogleFeature } from "./scopes.ts";
import type { GoogleSettings } from "./settings.ts";

export const OAUTH_STATE_TTL_MS = 10 * 60_000;
const STATE_AAD = "google.oauth_state";
const SA_SECRET = "google.service_account";

export interface ConnectionRow {
  id: string;
  org_id: string;
  kind: "oauth_user" | "service_account";
  user_id: string | null;
  google_email: string;
  google_subject: string;
  domain: string;
  scopes: string[];
  secret_name: string;
  status: "active" | "error" | "revoked";
  last_error: string | null;
  created_by_id: string | null;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Lo único que sale hacia la API y los eventos: nunca tokens ni nombres de secretos. */
export interface ConnectionDto {
  id: string;
  kind: ConnectionRow["kind"];
  userId: string | null;
  email: string;
  domain: string | null;
  features: GoogleFeature[];
  status: ConnectionRow["status"];
  lastError: string | null;
  connectedAt: string;
  lastUsedAt: string | null;
}

export const toConnectionDto = (row: ConnectionRow): ConnectionDto => ({
  id: row.id,
  kind: row.kind,
  userId: row.user_id,
  email: row.google_email,
  domain: row.kind === "service_account" ? row.domain : null,
  features: grantedFeatures(row.scopes),
  status: row.status,
  lastError: row.last_error,
  connectedAt: new Date(row.created_at).toISOString(),
  lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null
});

export const connectUrl = (features: readonly GoogleFeature[]) =>
  `/api/v1/integrations/google/oauth/start?features=${features.join(",")}`;

export function scopeMissing(features: readonly GoogleFeature[]): AppError {
  return new AppError(409, "google_scope_missing",
    `Falta darle permiso a Ágora para ${features.map((f) => featureLabels[f]).join(" y ")}. Volvé a conectar Google para sumarlo.`,
    { features: [...features], connectUrl: connectUrl(features) });
}

export function notConnected(features: readonly GoogleFeature[], who = "Tu cuenta"): AppError {
  return new AppError(409, "google_not_connected", `${who} todavía no está conectada a Google.`,
    { features: [...features], connectUrl: connectUrl(features) });
}

const reconnect = () => new AppError(409, "google_reconnect_required",
  "La conexión con Google venció o fue revocada. Volvé a conectar la cuenta.", { connectUrl: connectUrl([]) });

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function safeRedirect(value: string | undefined): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\") || value.length > 500) return "/";
  return value;
}

export interface GoogleAccess {
  token: string;
  connection: ConnectionRow;
  actingUserId: string;
  email: string;
}

/**
 * Conexiones Google de una instancia de la app. Los access tokens viven sólo en memoria
 * (vencen en una hora); los refresh tokens y la clave de la cuenta de servicio, sellados en la bóveda.
 */
export class GoogleConnections {
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();
  private readonly vault: Vault;

  constructor(
    private readonly env: RuntimeEnv,
    private readonly settings: GoogleSettings,
    readonly api: GoogleApi
  ) {
    this.vault = new Vault(env);
  }

  private key() {
    return masterKey(this.env.vaultMasterKey, this.env.production);
  }

  private async writeSecret(q: Queryable, orgId: string, name: string, value: string, description: string, by: string) {
    await q.query(
      `INSERT INTO vault_secret (id, org_id, name, description, ciphertext, created_by_type, created_by_id)
       VALUES ($1, $2, $3, $4, $5, 'human', $6)
       ON CONFLICT (org_id, name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, description = EXCLUDED.description, updated_at = now()`,
      [newId(), orgId, name, description.slice(0, 300), seal(this.key(), orgId, name, value), by]
    );
  }

  configured(): { oauth: boolean; mode: "mock" | "live" } {
    return { oauth: this.settings.mode === "mock" || Boolean(this.settings.oauth), mode: this.settings.mode };
  }

  // --- OAuth con PKCE ---------------------------------------------------------

  async startOAuth(q: Queryable, actor: Actor, input: { features: GoogleFeature[]; redirectTo?: string }) {
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona puede conectar su cuenta de Google.");
    if (!this.configured().oauth) {
      throw new AppError(503, "google_unconfigured", "La integración con Google no está configurada (faltan GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET).");
    }
    const [user] = await q.query<{ email: string }>("SELECT email FROM app_user WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId]);
    const existing = await this.userConnection(q, actor.orgId, actor.principal.id);
    // Permisos incrementales: lo ya otorgado + lo nuevo (Google además suma con include_granted_scopes).
    const features = [...new Set([...(existing?.status === "active" ? grantedFeatures(existing.scopes) : []), ...input.features])];
    const scopes = scopesFor(features);
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(48).toString("base64url");
    await q.query("DELETE FROM google_oauth_state WHERE expires_at < now() - interval '1 day'");
    await q.query(
      `INSERT INTO google_oauth_state (state_hash, org_id, user_id, verifier_sealed, scopes, redirect_to, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [sha256(state), actor.orgId, actor.principal.id, seal(this.key(), actor.orgId, STATE_AAD, verifier), scopes,
        safeRedirect(input.redirectTo), new Date(Date.now() + OAUTH_STATE_TTL_MS)]
    );
    const url = this.api.authorizeUrl({ scopes, state, codeChallenge: pkceChallenge(verifier), loginHint: user?.email, redirectUri: this.settings.redirectUri });
    return { url, features, expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS).toISOString() };
  }

  /**
   * El state es de un solo uso, vence a los 10 minutos y queda atado a la persona y la
   * organización de la sesión que lo pidió. El code_verifier nunca sale del servidor.
   */
  async finishOAuth(q: Queryable, actor: Actor, input: { state?: string; code?: string; error?: string }) {
    const invalid = () => badRequest("invalid_oauth_state", "El inicio de sesión con Google no es válido o venció. Probá conectar de nuevo.");
    if (!input.state || input.state.length > 200) throw invalid();
    const [row] = await q.query<{ org_id: string; user_id: string; verifier_sealed: string; scopes: string[]; redirect_to: string; expires_at: Date; used_at: Date | null }>(
      "SELECT * FROM google_oauth_state WHERE state_hash = $1 FOR UPDATE", [sha256(input.state)]
    );
    if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) throw invalid();
    if (row.org_id !== actor.orgId || actor.principal.type !== "human" || row.user_id !== actor.principal.id) throw invalid();
    await q.query("UPDATE google_oauth_state SET used_at = now() WHERE state_hash = $1", [sha256(input.state)]);
    if (input.error || !input.code) return { redirectTo: row.redirect_to, connection: null, denied: true };

    const verifier = open(this.key(), actor.orgId, STATE_AAD, row.verifier_sealed);
    const tokens = await this.api.exchangeCode({ code: input.code, codeVerifier: verifier, redirectUri: this.settings.redirectUri });
    const info = await this.api.userInfo(tokens.accessToken);
    const existing = await this.userConnection(q, actor.orgId, actor.principal.id);
    const id = existing?.id ?? newId();
    const secretName = `google.oauth.${id.replace(/-/g, "")}`;
    if (tokens.refreshToken) {
      await this.writeSecret(q, actor.orgId, secretName, tokens.refreshToken, `Conexión de Google (${info.email})`, actor.principal.id);
    } else if (!existing || existing.status !== "active") {
      throw new AppError(502, "google_no_refresh_token", "Google no entregó un permiso duradero. Volvé a conectar y aceptá todos los permisos.");
    }
    const scopes = [...new Set([...(tokens.scopes.length ? tokens.scopes : row.scopes), ...(existing?.status === "active" ? existing.scopes : [])])];
    const [saved] = await q.query<ConnectionRow>(
      `INSERT INTO google_connection (id, org_id, kind, user_id, google_email, google_subject, scopes, secret_name, status, created_by_id)
       VALUES ($1, $2, 'oauth_user', $3, $4, $5, $6, $7, 'active', $3)
       ON CONFLICT (org_id, user_id) WHERE kind = 'oauth_user' DO UPDATE SET
         google_email = EXCLUDED.google_email, google_subject = EXCLUDED.google_subject, scopes = EXCLUDED.scopes,
         status = 'active', last_error = NULL, updated_at = now()
       RETURNING *`,
      [id, actor.orgId, actor.principal.id, info.email, info.sub, scopes, secretName]
    );
    this.cache.set(`${saved!.id}:${actor.principal.id}`, { token: tokens.accessToken, expiresAt: Date.now() + (tokens.expiresIn - 60) * 1000 });
    const dto = toConnectionDto(saved!);
    await emit(q, { orgId: actor.orgId, roomId: null, type: GoogleEvents.connected, payload: { connection: dto }, actor: actor.principal });
    return { redirectTo: row.redirect_to, connection: dto, denied: false };
  }

  // --- Cuenta de servicio con delegación de dominio ---------------------------

  async connectServiceAccount(q: Queryable, actor: Actor, input: { key: ServiceAccountKey; domain: string; features: GoogleFeature[] }) {
    await this.requireAdmin(q, actor);
    if (!input.key.client_email || (this.settings.mode === "live" && !input.key.private_key?.includes("PRIVATE KEY"))) {
      throw badRequest("invalid_service_account", "La clave de la cuenta de servicio no es válida (faltan client_email o private_key).");
    }
    const domain = input.domain.trim().toLowerCase();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw badRequest("invalid_domain", "Indicá el dominio de Google Workspace (por ejemplo, empresa.com).");
    await this.writeSecret(q, actor.orgId, SA_SECRET, JSON.stringify({ client_email: input.key.client_email, private_key: input.key.private_key ?? "", token_uri: input.key.token_uri }),
      `Cuenta de servicio de Google (${input.key.client_email})`, actor.principal.id);
    const [saved] = await q.query<ConnectionRow>(
      `INSERT INTO google_connection (id, org_id, kind, google_email, domain, scopes, secret_name, status, created_by_id)
       VALUES ($1, $2, 'service_account', $3, $4, $5, $6, 'active', $7)
       ON CONFLICT (org_id) WHERE kind = 'service_account' DO UPDATE SET
         google_email = EXCLUDED.google_email, domain = EXCLUDED.domain, scopes = EXCLUDED.scopes,
         status = 'active', last_error = NULL, updated_at = now()
       RETURNING *`,
      [newId(), actor.orgId, input.key.client_email, domain, scopesFor(input.features), SA_SECRET, actor.principal.id]
    );
    for (const key of this.cache.keys()) if (key.startsWith(`${saved!.id}:`)) this.cache.delete(key);
    const dto = toConnectionDto(saved!);
    await emit(q, { orgId: actor.orgId, roomId: null, type: GoogleEvents.connected, payload: { connection: dto }, actor: actor.principal });
    return dto;
  }

  async requireAdmin(q: Queryable, actor: Actor) {
    if (actor.principal.type !== "human") throw forbidden("Sólo una persona administradora puede hacer esto.");
    const [row] = await q.query<{ org_role: string }>("SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL", [actor.principal.id, actor.orgId]);
    if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede configurar la cuenta de servicio de Google.");
  }

  // --- Lectura ------------------------------------------------------------------

  async userConnection(q: Queryable, orgId: string, userId: string): Promise<ConnectionRow | undefined> {
    const [row] = await q.query<ConnectionRow>("SELECT * FROM google_connection WHERE org_id = $1 AND user_id = $2 AND kind = 'oauth_user'", [orgId, userId]);
    return row;
  }

  async serviceAccount(q: Queryable, orgId: string): Promise<ConnectionRow | undefined> {
    const [row] = await q.query<ConnectionRow>("SELECT * FROM google_connection WHERE org_id = $1 AND kind = 'service_account'", [orgId]);
    return row;
  }

  async status(q: Queryable, actor: Actor) {
    const me = actor.principal.type === "human" ? await this.userConnection(q, actor.orgId, actor.principal.id) : undefined;
    const sa = await this.serviceAccount(q, actor.orgId);
    const [role] = await q.query<{ org_role: string }>("SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId]);
    const admin = role?.org_role === "admin";
    const all = admin
      ? await q.query<ConnectionRow>("SELECT * FROM google_connection WHERE org_id = $1 AND kind = 'oauth_user' AND status <> 'revoked' ORDER BY created_at", [actor.orgId])
      : [];
    return {
      mode: this.settings.mode,
      configured: this.configured().oauth,
      features: Object.entries(featureLabels).map(([key, label]) => ({ key, label })),
      me: me && me.status !== "revoked" ? toConnectionDto(me) : null,
      serviceAccount: sa && sa.status !== "revoked" ? toConnectionDto(sa) : null,
      ...(admin ? { connections: all.map(toConnectionDto) } : {}),
      webhooks: { drive: Boolean(this.settings.webhookUrl) }
    };
  }

  // --- Tokens -------------------------------------------------------------------

  /**
   * Token para actuar como una persona: su conexión OAuth o, si no tiene, la cuenta de
   * servicio de la organización impersonándola (sólo dentro del dominio configurado).
   */
  async accessForUser(q: Queryable, orgId: string, userId: string, features: readonly GoogleFeature[], who?: string): Promise<GoogleAccess> {
    const own = await this.userConnection(q, orgId, userId);
    if (own && own.status !== "revoked") return this.accessFor(q, own, userId, features);
    const sa = await this.serviceAccount(q, orgId);
    if (sa && sa.status !== "revoked") return this.accessFor(q, sa, userId, features);
    throw notConnected(features, who);
  }

  async accessFor(q: Queryable, connection: ConnectionRow, actingUserId: string, features: readonly GoogleFeature[]): Promise<GoogleAccess> {
    if (connection.status === "revoked") throw reconnect();
    const missing = features.filter((feature) => !grantedFeatures(connection.scopes).includes(feature));
    if (missing.length) throw scopeMissing(missing);
    const [user] = await q.query<{ email: string }>("SELECT email FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL", [actingUserId, connection.org_id]);
    if (!user) throw forbidden("La persona en cuyo nombre se actuaría ya no está en la organización.");
    let email = connection.google_email;
    if (connection.kind === "service_account") {
      email = user.email.toLowerCase();
      if (!email.endsWith(`@${connection.domain}`)) throw notConnected(features, "Esa persona no es del dominio de Workspace y");
    } else if (connection.user_id !== actingUserId) {
      throw forbidden("Una conexión de Google personal sólo actúa en nombre de su dueña.");
    }
    const cacheKey = `${connection.id}:${actingUserId}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return { token: cached.token, connection, actingUserId, email };
    try {
      const secret = await this.vault.reveal(q, connection.org_id, connection.secret_name);
      const tokens = connection.kind === "service_account"
        ? await this.api.serviceAccountToken(JSON.parse(secret) as ServiceAccountKey, email, scopesFor(grantedFeatures(connection.scopes)).filter((s) => s.startsWith("https://")))
        : await this.api.refresh(secret);
      if (tokens.refreshToken && connection.kind === "oauth_user") {
        await this.writeSecret(q, connection.org_id, connection.secret_name, tokens.refreshToken, `Conexión de Google (${email})`, actingUserId);
      }
      this.cache.set(cacheKey, { token: tokens.accessToken, expiresAt: Date.now() + (tokens.expiresIn - 60) * 1000 });
      await q.query("UPDATE google_connection SET last_used_at = now(), status = 'active', last_error = NULL WHERE id = $1", [connection.id]);
      return { token: tokens.accessToken, connection, actingUserId, email };
    } catch (error) {
      if (error instanceof GoogleApiError && (error.code === "google_invalid_grant" || error.code === "google_auth_expired")) {
        await q.query("UPDATE google_connection SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1", [connection.id, error.message]);
        throw reconnect();
      }
      if (error instanceof AppError && error.code === "not_found") throw reconnect();
      throw error;
    }
  }

  /** Si Google responde 401 con un token en caché, lo descartamos para que el próximo intento refresque. */
  forget(connectionId: string, actingUserId: string) {
    this.cache.delete(`${connectionId}:${actingUserId}`);
  }

  // --- Desconexión ----------------------------------------------------------------

  async disconnectUser(q: Queryable, actor: Actor): Promise<ConnectionRow | undefined> {
    if (actor.principal.type !== "human") throw forbidden();
    const row = await this.userConnection(q, actor.orgId, actor.principal.id);
    if (!row || row.status === "revoked") return undefined;
    await this.revokeRow(q, row);
    return row;
  }

  async disconnectServiceAccount(q: Queryable, actor: Actor): Promise<ConnectionRow | undefined> {
    await this.requireAdmin(q, actor);
    const row = await this.serviceAccount(q, actor.orgId);
    if (!row || row.status === "revoked") return undefined;
    await this.revokeRow(q, row);
    return row;
  }

  private async revokeRow(q: Queryable, row: ConnectionRow) {
    if (row.kind === "oauth_user") {
      const secret = await this.vault.reveal(q, row.org_id, row.secret_name).catch(() => null);
      if (secret) await this.api.revoke(secret).catch(() => undefined);
    }
    await q.query("DELETE FROM vault_secret WHERE org_id = $1 AND name = $2", [row.org_id, row.secret_name]);
    await q.query("UPDATE google_connection SET status = 'revoked', scopes = '{}', updated_at = now() WHERE id = $1", [row.id]);
    for (const key of this.cache.keys()) if (key.startsWith(`${row.id}:`)) this.cache.delete(key);
  }
}
