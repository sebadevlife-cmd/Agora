import { buildApp } from "./app.ts";
import { loadConfig, loadDotEnv } from "./lib/config.ts";
import { createDb } from "./lib/db.ts";
import { migrate } from "./lib/migrate.ts";

loadDotEnv();
const config = loadConfig();
const db = await createDb(config);

// En desarrollo migramos al arrancar; en producción se corre npm run migrate antes del deploy.
if (config.env !== "production") await migrate(db);

const app = await buildApp({ config, db });
if (!config.databaseUrl) app.log.info(`Sin DATABASE_URL: usando PGlite en ${config.pgliteDir}`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info(`${signal} recibido, cerrando la API.`);
  await app.close();
  await db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error(error);
  await db.close();
  process.exit(1);
}
