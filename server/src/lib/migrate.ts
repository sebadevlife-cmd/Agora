import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Db } from "./db.ts";

export const migrationsDir = fileURLToPath(new URL("../../migrations/", import.meta.url));

const FILE_PATTERN = /^\d{4}_[a-z0-9_]+\.sql$/;
const MIGRATION_LOCK = 7_216_001;

export interface MigrationResult {
  applied: string[];
  skipped: number;
}

/**
 * Aplica server/migrations/NNNN_<modulo>_<descripcion>.sql en orden lexicográfico,
 * cada archivo en su transacción. Un archivo ya aplicado no se puede modificar.
 */
export async function migrate(db: Db, dir = migrationsDir): Promise<MigrationResult> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name        text PRIMARY KEY,
      checksum    text NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )
  `);
  const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
  const invalid = files.filter((file) => !FILE_PATTERN.test(file));
  if (invalid.length) {
    throw new Error(`Nombres de migración inválidos (usá NNNN_modulo_descripcion.sql): ${invalid.join(", ")}`);
  }
  const prefixes = new Map<string, string>();
  for (const file of files) {
    const prefix = file.slice(0, 4);
    const other = prefixes.get(prefix);
    if (other) throw new Error(`Dos migraciones comparten el número ${prefix}: ${other} y ${file}`);
    prefixes.set(prefix, file);
  }

  const result: MigrationResult = { applied: [], skipped: 0 };
  for (const file of files) {
    const sql = await readFile(`${dir}/${file}`, "utf8");
    const checksum = createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
    const applied = await db.tx(async (q) => {
      await q.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
      const [existing] = await q.query<{ checksum: string }>(
        "SELECT checksum FROM schema_migrations WHERE name = $1",
        [file]
      );
      if (existing) {
        if (existing.checksum !== checksum) {
          throw new Error(`La migración ${file} cambió después de aplicarse. Creá una migración nueva.`);
        }
        return false;
      }
      await q.exec(sql);
      await q.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [file, checksum]);
      return true;
    });
    if (applied) result.applied.push(file);
    else result.skipped += 1;
  }
  return result;
}
