import { rm } from "node:fs/promises";
import { loadConfig, loadDotEnv } from "../lib/config.ts";
import { createDb } from "../lib/db.ts";
import { migrate } from "../lib/migrate.ts";
import { seedDemo } from "../seed/demo.ts";

loadDotEnv();
const config = loadConfig();
if (config.env === "production") {
  console.error("db:reset borra todos los datos y no se ejecuta en producción.");
  process.exit(1);
}

if (!config.databaseUrl && !config.pgliteDir.startsWith("memory://")) {
  await rm(config.pgliteDir, { recursive: true, force: true });
}
const db = await createDb(config);
try {
  if (config.databaseUrl) await db.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  const migrations = await migrate(db);
  const result = await seedDemo(db, { password: process.env.SEED_PASSWORD || "agora-dev-2026", samples: process.argv.includes("--demo") });
  console.log(`Base reiniciada: ${migrations.applied.length} migraciones, datos de demostración ${result.created ? "cargados" : "ya presentes"}.`);
} finally {
  await db.close();
}
