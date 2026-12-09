import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

// Postgres en memoria expuesto por protocolo de red, para probar el adaptador pg sin Docker:
//   npm run db:wire
//   $env:TEST_DATABASE_URL='postgres://postgres:postgres@127.0.0.1:54329/postgres'; npm test -- --no-file-parallelism
// Es una sola sesión de PGlite multiplexada: sirve para compatibilidad, no para medir concurrencia.
const port = Number(process.env.PGWIRE_PORT ?? 54329);
const db = await PGlite.create();
const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 50 });
await server.start();
console.log(`PGlite escucha en postgres://postgres:postgres@127.0.0.1:${port}/postgres (Ctrl+C para salir)`);

process.on("SIGINT", async () => {
  await server.stop();
  await db.close();
  process.exit(0);
});
