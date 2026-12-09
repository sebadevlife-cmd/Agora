import type { Db, Queryable } from "../../lib/db.ts";
import { forbidden, notFound } from "../../lib/errors.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor } from "../../lib/principal.ts";
import type { RuntimeEnv } from "../jobs/env.ts";
import { masterKey, open, seal } from "./crypto.ts";

export const SECRET_NAME = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

interface SecretRow {
  id: string;
  name: string;
  description: string;
  ciphertext: string;
  created_at: Date;
  updated_at: Date;
  last_used_at: Date | null;
}

/** Lo único que sale de la bóveda hacia la API: nunca el valor. */
export interface SecretDto {
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
}

const toDto = (row: SecretRow): SecretDto => ({
  name: row.name,
  description: row.description,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString(),
  lastUsedAt: row.last_used_at ? new Date(row.last_used_at).toISOString() : null
});

async function requireAdmin(q: Queryable, actor: Actor) {
  if (actor.principal.type !== "human") throw forbidden("Sólo una persona administradora puede gestionar secretos.");
  const [row] = await q.query<{ org_role: string }>(
    "SELECT org_role FROM app_user WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL",
    [actor.principal.id, actor.orgId]
  );
  if (row?.org_role !== "admin") throw forbidden("Sólo la administración de la organización puede gestionar secretos.");
}

/** Quién quiere enterarse de que se guardó un secreto (p. ej. para destrabar tareas que lo esperaban). */
export type SecretStoredHook = (db: Db, actor: Actor, name: string) => Promise<unknown>;
const secretStoredHooks: SecretStoredHook[] = [];
export function onSecretStored(hook: SecretStoredHook): void {
  if (!secretStoredHooks.includes(hook)) secretStoredHooks.push(hook);
}

export class Vault {
  constructor(private readonly env: Pick<RuntimeEnv, "vaultMasterKey" | "production">) {}

  private key() {
    return masterKey(this.env.vaultMasterKey, this.env.production);
  }

  async list(q: Queryable, actor: Actor): Promise<SecretDto[]> {
    await requireAdmin(q, actor);
    const rows = await q.query<SecretRow>("SELECT * FROM vault_secret WHERE org_id = $1 ORDER BY name", [actor.orgId]);
    return rows.map(toDto);
  }

  async put(db: Db, actor: Actor, name: string, value: string, description = ""): Promise<{ secret: SecretDto; created: boolean }> {
    const result = await this.store(db, actor, name, value, description);
    for (const hook of secretStoredHooks) {
      try {
        await hook(db, actor, name);
      } catch {
        // Un aviso que no se pudo destrabar no debe impedir guardar el secreto.
      }
    }
    return result;
  }

  private async store(db: Db, actor: Actor, name: string, value: string, description: string): Promise<{ secret: SecretDto; created: boolean }> {
    const sealed = seal(this.key(), actor.orgId, name, value);
    return db.tx(async (q) => {
      await requireAdmin(q, actor);
      const [row] = await q.query<SecretRow & { inserted: boolean }>(
        `INSERT INTO vault_secret (id, org_id, name, description, ciphertext, created_by_type, created_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, name) DO UPDATE
           SET ciphertext = EXCLUDED.ciphertext, description = EXCLUDED.description, updated_at = now()
         RETURNING *, (xmax = 0) AS inserted`,
        [newId(), actor.orgId, name, description, sealed, actor.principal.type, actor.principal.id]
      );
      return { secret: toDto(row!), created: Boolean(row!.inserted) };
    });
  }

  async remove(db: Db, actor: Actor, name: string): Promise<void> {
    await db.tx(async (q) => {
      await requireAdmin(q, actor);
      const rows = await q.query("DELETE FROM vault_secret WHERE org_id = $1 AND name = $2 RETURNING id", [actor.orgId, name]);
      if (!rows.length) throw notFound("No encontramos ese secreto.");
    });
  }

  /** Sólo para uso interno (tools/conectores). Nunca exponer por la API ni loguear. */
  async reveal(q: Queryable, orgId: string, name: string): Promise<string> {
    const [row] = await q.query<SecretRow>(
      "UPDATE vault_secret SET last_used_at = now() WHERE org_id = $1 AND name = $2 RETURNING *",
      [orgId, name]
    );
    if (!row) throw notFound(`No hay un secreto llamado «${name}» en la organización.`);
    return open(this.key(), orgId, name, row.ciphertext);
  }
}
