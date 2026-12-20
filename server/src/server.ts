import { resolve } from "node:path";
import { buildApp } from "./app.ts";
import { startLogicalBackups } from "./lib/backup.ts";
import { loadConfig, loadDotEnv, serverRoot } from "./lib/config.ts";
import { createDb } from "./lib/db.ts";
import { migrate } from "./lib/migrate.ts";
import { setAwsTransport } from "./modules/aws/transport.ts";

loadDotEnv();
const config = loadConfig();
const db = await createDb(config);

// Desarrollo sin AWS: AWS_TRANSPORT=double instala el doble local y
// AWS_TRANSPORT=none deja el conector sin transporte para ver el error limpio.
let awsDouble = false;
if (config.env !== "production" && process.env.AWS_TRANSPORT === "double") {
  const { createAwsDouble } = await import("./modules/aws/double.ts");
  setAwsTransport(createAwsDouble());
  awsDouble = true;
}

// En desarrollo migramos al arrancar; en producción se corre npm run migrate antes del deploy.
// Los ensure* son idempotentes: en prod también constituyen especialistas faltantes al levantar.
let factorySpecialists = 0;
let marketingSpecialists = 0;
let roomSkills = 0;
if (config.env !== "production") await migrate(db);
{
  const { ensureFactorySpecialists } = await import("./packs/ai-factory/seed.ts");
  const placed = await ensureFactorySpecialists(db);
  factorySpecialists = placed.reduce((sum, item) => sum + item.agents, 0);
  const { ensureMarketingSpecialists } = await import("./packs/marketing/seed.ts");
  const marketing = await ensureMarketingSpecialists(db);
  marketingSpecialists = marketing.reduce((sum, item) => sum + item.agents, 0);
  const { ensureAllRoomDefaultSkills } = await import("./modules/skills/assignments.ts");
  roomSkills = await ensureAllRoomDefaultSkills(db);
}

const app = await buildApp({ config, db });
const backups = startLogicalBackups(db, {
  directory: resolve(serverRoot, ".data/backups"),
  intervalMs: Number(process.env.BACKUP_INTERVAL_MS),
  disabled: process.env.BACKUP_DISABLED === "1",
  log: (line) => app.log.info(line)
});
if (!config.databaseUrl) app.log.info(`Sin DATABASE_URL: usando PGlite en ${config.pgliteDir}`);
if (factorySpecialists) app.log.info(`Especialistas de AI Factory listos: ${factorySpecialists}.`);
if (marketingSpecialists) app.log.info(`Especialistas de Marketing listos: ${marketingSpecialists}.`);
if (awsDouble) app.log.info("Conector AWS con doble local: no llama a AWS.");
if (roomSkills) app.log.info(`Skills por defecto asignadas en ${roomSkills} sala(s).`);
if (config.env !== "production") {
  const { ensureFactoryRepoAccess } = await import("./packs/ai-factory/repo.ts");
  const repoAccess = await ensureFactoryRepoAccess(db);
  if (repoAccess) app.log.info(repoAccess.summary);
}

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  app.log.info(`${signal} recibido, cerrando la API.`);
  await app.close();
  await backups.stop();
  await db.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error(error);
  await backups.stop();
  await db.close();
  process.exit(1);
}
