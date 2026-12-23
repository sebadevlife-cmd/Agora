/**
 * Primera pasada del centinela de bloqueos.
 *
 *   npm run centinela:pasada                 → simulación sobre el fixture local (22 avisos reales)
 *   npm run centinela:pasada -- --real       → idem, aplicando cambios
 *   npm run centinela:pasada -- --db         → sobre la base configurada (DATABASE_URL o PGlite), simulación
 *   npm run centinela:pasada -- --db --real  → sobre la base configurada, aplicando cambios
 */
import { loadConfig, loadDotEnv } from "../lib/config.ts";
import { createDb } from "../lib/db.ts";
import { migrate } from "../lib/migrate.ts";
import type { Actor } from "../lib/principal.ts";
import { buildApp } from "../app.ts";
import { seedCentinelaFixture } from "../modules/centinela/fixture.ts";
import { runPass } from "../modules/centinela/service.ts";
import { runtimeOf } from "../modules/jobs/runtime.ts";

const args = new Set(process.argv.slice(2));
const useDb = args.has("--db");
const real = args.has("--real");
const mode = real ? "real" : "simulacion";

loadDotEnv();
const overrides = useDb ? {} : { pgliteDir: "memory://", logLevel: "silent" as const };
const env = { ...process.env };
if (!useDb) delete env.DATABASE_URL;
const config = loadConfig(env, overrides);
const db = await createDb(config);

let app: Awaited<ReturnType<typeof buildApp>> | null = null;
try {
  await migrate(db);
  if (!useDb) config.logLevel = "silent";
  app = await buildApp({ config, db });
  await app.ready();
  let actor: Actor;
  if (useDb) {
    // Elige la administración de la organización con más avisos abiertos (si hay varias).
    const admin = await db.query<{ id: string; org_id: string }>(
      `SELECT u.id, u.org_id FROM app_user u
        WHERE u.org_role = 'admin' AND u.disabled_at IS NULL
        ORDER BY (SELECT count(*) FROM alert a WHERE a.org_id = u.org_id AND a.status = 'open') DESC, u.created_at ASC
        LIMIT 1`);
    if (!admin[0]) throw new Error("No hay una persona administradora en la base para disparar la pasada.");
    actor = { orgId: admin[0].org_id, principal: { type: "human", id: admin[0].id } };
  } else {
    const fixture = await seedCentinelaFixture(db);
    actor = { orgId: fixture.orgId, principal: { type: "human", id: fixture.adminId } };
  }

  const runtime = runtimeOf(app.agora);

  const report = await runPass(runtime, actor, { mode, trigger: "primera_pasada" });

  // Resumen legible. Nada de valores de la bóveda.
  const porDecision: Record<string, number> = {};
  for (const item of report.items) porDecision[item.decision] = (porDecision[item.decision] ?? 0) + 1;
  const lines: string[] = [];
  lines.push(`Centinela de bloqueos · modo ${report.mode}${report.applied ? "" : " (sin aplicar cambios)"} · ${report.alertsSeen} avisos abiertos vistos`);
  lines.push(`Acciones: ${report.actions} · omitidas por tope: ${report.skipped} · costo: US$ ${report.costUsd}`);
  lines.push(`Resueltos solos: ${report.resolved} · asignados: ${report.assigned} · cerrados: ${report.closed} · agrupados: ${report.grouped} · pedidos a persona: ${report.humanRequests}`);
  lines.push(`Detalle por decisión: ${JSON.stringify(porDecision)}`);
  lines.push("");
  lines.push("Detalle por aviso:");
  for (const item of report.items) {
    lines.push(`- [${item.roomName ?? "?"}] ${item.title} → ${item.cause} · ${item.decision}`);
    lines.push(`    ${item.summary}`);
    if (item.actions.length) lines.push(`    Hecho: ${item.actions.join("; ")}`);
  }
  console.log(lines.join("\n"));
} finally {
  if (app) await app.close();
  await db.close();
}
