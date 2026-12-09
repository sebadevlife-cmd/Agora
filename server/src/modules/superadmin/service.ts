import { createHash, randomBytes } from "node:crypto";
import { verifyPassword } from "../../lib/auth.ts";
import type { Db } from "../../lib/db.ts";
import { forbidden, unauthorized } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import { masterKey, open, seal } from "../vault/crypto.ts";
import { buildOtpAuthUrl, generateTotpSecret, verifyTotp } from "./totp.ts";

export const SUPERADMIN_COOKIE = "rooms_sa";
const SESSION_TTL_MINUTES = 30;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

interface PersonAuthRow {
  id: string;
  org_id: string;
  email: string;
  name: string;
  org_role: string;
  password_hash: string | null;
  disabled_at: Date | null;
}

interface TotpRow {
  person_id: string;
  secret_enc: string;
  enabled: boolean;
  failed_attempts: number;
  locked_until: Date | null;
}

function vaultKey(): Buffer {
  return masterKey(process.env.VAULT_MASTER_KEY, process.env.NODE_ENV === "production");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function requireOrgOwner(db: Db, actor: Actor): Promise<PersonAuthRow> {
  if (actor.principal.type !== "human") throw forbidden("Sólo el administrador humano puede acceder a la consola superadmin.");
  const [person] = await db.query<PersonAuthRow>(
    "SELECT id, org_id, email, name, org_role, password_hash, disabled_at FROM app_user WHERE id = $1 AND org_id = $2",
    [actor.principal.id, actor.orgId]
  );
  if (!person || person.disabled_at || person.org_role !== "admin") {
    throw forbidden("Sólo el administrador principal de la organización tiene acceso superadmin.");
  }
  return person;
}

export async function getSuperadminRoomId(db: Db, orgId: string): Promise<string | null> {
  const [row] = await db.query<{ id: string }>(
    "SELECT id FROM room WHERE org_id = $1 AND is_superadmin = true LIMIT 1",
    [orgId]
  );
  return row?.id ?? null;
}

export async function getOrCreateSuperadminRoom(db: Db, actor: Actor): Promise<string> {
  const owner = await requireOrgOwner(db, actor);
  const existing = await getSuperadminRoomId(db, actor.orgId);
  if (existing) return existing;

  return db.tx(async (q) => {
    const [again] = await q.query<{ id: string }>(
      "SELECT id FROM room WHERE org_id = $1 AND is_superadmin = true LIMIT 1",
      [actor.orgId]
    );
    if (again) return again.id;

    const [space] = await q.query<{ id: string }>("SELECT id FROM space WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1", [actor.orgId]);
    if (!space) throw forbidden("No hay un espacio disponible para la sala superadmin.");

    const roomId = newId();
    await q.query(
      `INSERT INTO room (id, org_id, space_id, slug, kind, name, icon, description, created_by_type, created_by_id, is_superadmin)
       VALUES ($1, $2, $3, $4, 'project', 'Consola Superadmin', '🛡️', 'Sala privada de administración global protegida con contraseña + 2FA.', 'human', $5, true)`,
      [roomId, actor.orgId, space.id, `superadmin-${roomId.slice(0, 8)}`, owner.id]
    );
    await q.query(
      `INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id)
       VALUES ($1, 'human', $2, 'owner', 'human', $2)`,
      [roomId, owner.id]
    );

    let [masterAgent] = await q.query<{ id: string }>(
      "SELECT id FROM agent WHERE org_id = $1 AND slug = 'master-admin' LIMIT 1",
      [actor.orgId]
    );
    if (!masterAgent) {
      const agentId = newId();
      await q.query(
        `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color)
         VALUES ($1, $2, 'master-admin', 'Agente Maestro', 'Superadmin & Arquitecto del Sistema', 'Administración', 'AM', '#1E293B')`,
        [agentId, actor.orgId]
      );
      masterAgent = { id: agentId };
    }
    await q.query(
      `INSERT INTO room_membership (room_id, principal_type, principal_id, role, added_by_type, added_by_id)
       VALUES ($1, 'agent', $2, 'agent', 'human', $3) ON CONFLICT DO NOTHING`,
      [roomId, masterAgent.id, owner.id]
    );
    await q.query(
      `INSERT INTO room_agent_config (agent_id, room_id, template_key, config, updated_by_type, updated_by_id)
       VALUES ($1, $2, 'superadmin.master', '{}'::jsonb, 'human', $3)
       ON CONFLICT (agent_id, room_id) DO UPDATE SET template_key = 'superadmin.master'`,
      [masterAgent.id, roomId, owner.id]
    );
    return roomId;
  });
}

export async function getSuperadminStatus(db: Db, actor: Actor, token: string | undefined) {
  const owner = await requireOrgOwner(db, actor);
  const [totp] = await db.query<TotpRow>("SELECT * FROM superadmin_totp WHERE person_id = $1", [owner.id]);
  const unlockedUntil = token ? await sessionExpiresAt(db, owner.id, token) : null;
  const roomId = await getSuperadminRoomId(db, actor.orgId);
  return {
    isOwner: true,
    totpEnabled: Boolean(totp?.enabled),
    unlocked: Boolean(unlockedUntil),
    unlockedUntil,
    roomId
  };
}

export async function setupTotp(db: Db, actor: Actor, password: string) {
  const owner = await requireOrgOwner(db, actor);
  if (owner.password_hash && !(await verifyPassword(password, owner.password_hash))) {
    throw unauthorized("Contraseña incorrecta.");
  }
  const secret = generateTotpSecret();
  const sealed = seal(vaultKey(), owner.org_id, `superadmin.totp.${owner.id}`, secret);
  await db.query(
    `INSERT INTO superadmin_totp (person_id, secret_enc, enabled, failed_attempts, locked_until)
     VALUES ($1, $2, false, 0, NULL)
     ON CONFLICT (person_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, enabled = false, failed_attempts = 0, locked_until = NULL`,
    [owner.id, sealed]
  );
  return { secret, otpauthUrl: buildOtpAuthUrl(secret, owner.email) };
}

export async function enableTotp(db: Db, actor: Actor, password: string, code: string) {
  const owner = await requireOrgOwner(db, actor);
  if (owner.password_hash && !(await verifyPassword(password, owner.password_hash))) {
    throw unauthorized("Contraseña incorrecta.");
  }
  const [totp] = await db.query<TotpRow>("SELECT * FROM superadmin_totp WHERE person_id = $1", [owner.id]);
  if (!totp) throw forbidden("Primero generá la clave 2FA.");
  const secret = open(vaultKey(), owner.org_id, `superadmin.totp.${owner.id}`, totp.secret_enc);
  if (!verifyTotp(secret, code)) throw unauthorized("Código 2FA inválido.");

  await db.query("UPDATE superadmin_totp SET enabled = true, failed_attempts = 0, locked_until = NULL, verified_at = now() WHERE person_id = $1", [owner.id]);
  const roomId = await getOrCreateSuperadminRoom(db, actor);
  const session = await issueSession(db, owner.id);
  return { enabled: true, roomId, ...session };
}

export async function unlockSuperadmin(db: Db, actor: Actor, password: string, code: string) {
  const owner = await requireOrgOwner(db, actor);
  const [totp] = await db.query<TotpRow>("SELECT * FROM superadmin_totp WHERE person_id = $1", [owner.id]);
  if (!totp || !totp.enabled) throw forbidden("2FA no configurado. Activalo primero.");
  if (totp.locked_until && new Date(totp.locked_until) > new Date()) {
    throw forbidden("Demasiados intentos fallidos. Esperá unos minutos.");
  }

  const pwdOk = !owner.password_hash || (await verifyPassword(password, owner.password_hash));
  const secret = open(vaultKey(), owner.org_id, `superadmin.totp.${owner.id}`, totp.secret_enc);
  const totpOk = verifyTotp(secret, code);

  if (!pwdOk || !totpOk) {
    const attempts = totp.failed_attempts + 1;
    const lockedUntil = attempts >= MAX_FAILED_ATTEMPTS ? new Date(Date.now() + LOCK_MINUTES * 60_000) : null;
    await db.query("UPDATE superadmin_totp SET failed_attempts = $2, locked_until = $3 WHERE person_id = $1", [owner.id, attempts, lockedUntil]);
    throw unauthorized("Contraseña o código 2FA incorrectos.");
  }

  await db.query("UPDATE superadmin_totp SET failed_attempts = 0, locked_until = NULL WHERE person_id = $1", [owner.id]);
  const roomId = await getOrCreateSuperadminRoom(db, actor);
  const session = await issueSession(db, owner.id);
  return { roomId, ...session };
}

async function issueSession(db: Db, personId: string) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MINUTES * 60_000);
  await db.query("DELETE FROM superadmin_session WHERE person_id = $1 AND expires_at <= now()", [personId]);
  await db.query(
    "INSERT INTO superadmin_session (id, person_id, token_hash, expires_at) VALUES ($1, $2, $3, $4)",
    [newId(), personId, hashToken(token), expiresAt]
  );
  return { token, expiresAt: expiresAt.toISOString() };
}

export async function sessionExpiresAt(db: Db, personId: string, token: string): Promise<string | null> {
  const [row] = await db.query<{ expires_at: Date }>(
    "SELECT expires_at FROM superadmin_session WHERE person_id = $1 AND token_hash = $2 AND expires_at > now()",
    [personId, hashToken(token)]
  );
  return row ? new Date(row.expires_at).toISOString() : null;
}

export async function lockSuperadmin(db: Db, personId: string, token: string | undefined) {
  if (!token) return;
  await db.query("DELETE FROM superadmin_session WHERE person_id = $1 AND token_hash = $2", [personId, hashToken(token)]);
}
