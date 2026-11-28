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
const password = process.env.SEED_PASSWORD || "SEED_PASSWORD_REPLACE_ME";
const db = await createDb(config);
try {
  await migrate(db);
  const result = await seedDemo(db, { password });
  if (!result.created) {
    console.log("La base ya tiene los datos de demostración. Usá npm run db:reset para empezar de cero.");
  } else {
    console.log("Datos de demostración cargados: Estudio Norte y Taller Sur.");
    console.log(`Usuarios: ${Object.values(result.emails).join(", ")} (contraseña: ${password})`);
  }
} finally {
  await db.close();
}
