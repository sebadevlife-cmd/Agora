import { z } from "zod";
import type { Db, Queryable } from "../../lib/db.ts";
import { badRequest } from "../../lib/errors.ts";
import type { Actor } from "../../lib/principal.ts";
import { listAgentTemplates } from "../agents/config.ts";
import { CATALOG } from "./catalog.ts";

export type Locale = "es" | "en";

export const localeSchema = z.object({ locale: z.enum(["es", "en"]) });

export function asLocale(value: unknown): Locale {
  return value === "en" ? "en" : "es";
}

/** Deja el catálogo en la tabla. El cliente lee la tabla, no el archivo. */
export async function ensureCopy(db: Db): Promise<void> {
  await db.tx(async (q) => {
    for (const row of CATALOG) {
      await q.query(
        `INSERT INTO ui_copy (key, es, en) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET es = EXCLUDED.es, en = EXCLUDED.en`,
        [row.key, row.es, row.en]
      );
    }
  });
}

export async function stringsFor(q: Queryable, locale: Locale): Promise<Record<string, string>> {
  const rows = await q.query<{ key: string; es: string; en: string }>("SELECT key, es, en FROM ui_copy ORDER BY key");
  const strings: Record<string, string> = {};
  for (const row of rows) strings[row.key] = locale === "en" ? row.en : row.es;
  return strings;
}

export async function setLocale(q: Queryable, actor: Actor, locale: Locale): Promise<void> {
  if (actor.principal.type !== "human") throw badRequest("invalid_locale", "El idioma de la interfaz es de cada persona.");
  await q.query("UPDATE app_user SET locale = $3 WHERE id = $1 AND org_id = $2", [actor.principal.id, actor.orgId, locale]);
}

/** Nombre, rol y descripción visibles de cada plantilla. El prompt de trabajo no se traduce. */
export async function localizedTemplates(q: Queryable, locale: Locale) {
  const rows = await q.query<{ key: string; es: string; en: string }>(
    "SELECT key, es, en FROM ui_copy WHERE key LIKE 'agent.template.%'"
  );
  const table = new Map(rows.map((row) => [row.key, locale === "en" ? row.en : row.es]));
  const pick = (key: string, fallback: string) => table.get(key) || fallback;
  return listAgentTemplates().map((template) => ({
    key: template.key,
    name: pick(`agent.template.${template.key}.name`, template.name),
    role: pick(`agent.template.${template.key}.role`, template.role),
    department: pick(`agent.template.${template.key}.department`, template.department ?? ""),
    description: pick(`agent.template.${template.key}.description`, template.description ?? "")
  }));
}
