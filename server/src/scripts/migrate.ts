import { loadConfig, loadDotEnv } from "../lib/config.ts";
import { createDb } from "../lib/db.ts";
import { migrate } from "../lib/migrate.ts";

loadDotEnv();
const config = loadConfig();
const db = await createDb(config);
try {
  const result = await migrate(db);
  const target = config.databaseUrl ? "Postgres (DATABASE_URL)" : `PGlite en ${config.pgliteDir}`;
  console.log(`Migraciones en ${target}: ${result.applied.length} aplicadas, ${result.skipped} ya estaban.`);
  for (const name of result.applied) console.log(`  + ${name}`);
} finally {
  await db.close();
}
