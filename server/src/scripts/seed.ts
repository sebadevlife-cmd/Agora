import { loadConfig, loadDotEnv } from "../lib/config.ts";
import { createDb } from "../lib/db.ts";
import { migrate } from "../lib/migrate.ts";
import { seedDemo } from "../seed/demo.ts";

loadDotEnv();
const config = loadConfig();
if (config.env === "production") {
  console.error("El seed de demostración no se ejecuta en producción.");
  process.exit(1);
}
const password = process.env.SEED_PASSWORD || "agora-dev-2026";
const db = await createDb(config);
try {
  await migrate(db);
  const samples = process.argv.includes("--demo");
  const result = await seedDemo(db, { password, samples });
  if (!result.created) {
    console.log("La base ya tiene los datos de demostración. Usá npm run db:reset para empezar de cero.");
  } else {
    console.log(samples ? "Datos de demostración cargados: ÁGORA y Taller Sur." : "Espacios y salas creados con mesas vacías.");
    console.log(`Usuarios: ${Object.values(result.emails).join(", ")} (contraseña: ${password})`);
  }
} finally {
  await db.close();
}
